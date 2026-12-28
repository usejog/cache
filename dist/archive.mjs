import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { VALID_COMPRESSIONS } from "./runtime.mjs";

const MAX_STDERR_BYTES = 8192;

// Fixed 16-byte prefix describing how archive member paths are rooted. It is
// written before the (optionally compressed) tar stream and stripped before
// decompression so legacy archives without a prefix remain readable.
const ARCHIVE_MAGIC = Buffer.from([0x00, 0x4a, 0x4f, 0x47, 0x43, 0x41, 0x43, 0x48, 0x45]); // "\0JOGCACHE"
const ARCHIVE_HEADER_VERSION = 1;
export const ARCHIVE_HEADER_BYTES = 16;
export const ARCHIVE_ROOT_WORKSPACE = "workspace";
export const ARCHIVE_ROOT_FILESYSTEM = "filesystem";

let cachedZstdAvailable = null;

export function hasZstd() {
  if (cachedZstdAvailable !== null) return cachedZstdAvailable;
  const probe = spawnSync("zstd", ["--version"], { stdio: "ignore" });
  cachedZstdAvailable = probe.status === 0;
  return cachedZstdAvailable;
}

/**
 * Resolves effective compression algorithm. Falls back to `none` only if `zstd`
 * is unavailable on the host so minimal test environments still work.
 */
export function resolveCompression(requested) {
  assert.ok(VALID_COMPRESSIONS.has(requested), `unsupported requested compression: ${requested}`);
  if (requested === "none") return "none";
  return hasZstd() ? requested : "none";
}

function zstdCompressArgs(compression) {
  if (compression === "zstd-fast") {
    return ["-T0", "-1", "--fast=3", "-c"];
  }
  return ["-T0", "-3", "-c"];
}

function spawnTool(cmd, args, stdio) {
  const proc = spawn(cmd, args, { stdio });
  let stderr = "";
  if (proc.stderr) {
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk) => {
      if (stderr.length < MAX_STDERR_BYTES) {
        stderr += chunk.slice(0, MAX_STDERR_BYTES - stderr.length);
      }
    });
  }
  return { name: cmd, proc, getStderr: () => stderr };
}

function killChildren(children) {
  for (const { proc } of children) {
    if (!proc.killed) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Ignore already exited
      }
    }
  }
}

function waitForChildren(children) {
  return Promise.all(
    children.map(
      ({ name, proc, getStderr }) =>
        new Promise((resolve, reject) => {
          const fail = (err) => {
            killChildren(children);
            reject(err);
          };
          proc.on("error", (err) => fail(new Error(`${name} failed to start: ${err.message}`)));
          proc.on("close", (code, signal) => {
            if (code === 0) {
              resolve();
            } else {
              const detail = getStderr().trim();
              fail(
                new Error(
                  `${name} exited with ${signal ? `signal ${signal}` : `code ${code}`}${detail ? `: ${detail}` : ""}`,
                ),
              );
            }
          });
        }),
    ),
  );
}

function encodeArchiveHeader(rootMode) {
  assert.ok(
    rootMode === ARCHIVE_ROOT_WORKSPACE || rootMode === ARCHIVE_ROOT_FILESYSTEM,
    `unsupported archive root mode: ${rootMode}`,
  );
  const header = Buffer.alloc(ARCHIVE_HEADER_BYTES);
  ARCHIVE_MAGIC.copy(header, 0);
  header[9] = ARCHIVE_HEADER_VERSION;
  header[10] = rootMode === ARCHIVE_ROOT_WORKSPACE ? 0x57 : 0x46;
  return header;
}

/**
 * Peeks the optional archive root header without consuming the payload.
 *
 * Returns `{ rootMode, headerBytes, stream }` where `rootMode` is null for
 * legacy archives and `stream` replays the peeked bytes followed by the rest
 * of `inputStream`. The returned stream forwards original stream errors and
 * premature close as errors, and tears down the source when the consumer stops
 * reading early.
 */
export function readArchiveMetadata(inputStream) {
  assert.ok(inputStream && typeof inputStream.on === "function", "inputStream is required");
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bufferedBytes = 0;
    let settled = false;
    let inputEnded = false;

    const removeProbeListeners = () => {
      inputStream.removeListener("data", onData);
      inputStream.removeListener("end", onEnd);
      inputStream.removeListener("error", onError);
      inputStream.removeListener("close", onClose);
    };

    const fail = (err, destroyInput) => {
      if (settled) return;
      settled = true;
      removeProbeListeners();
      if (destroyInput) {
        inputStream.on("error", () => {});
        inputStream.destroy();
      }
      reject(err);
    };

    const handoff = (rootMode, headerBytes) => {
      if (settled) return;
      settled = true;
      removeProbeListeners();
      inputStream.pause();

      const rest = new PassThrough();
      const prefix = Buffer.concat(chunks, bufferedBytes);
      const replay = headerBytes > 0 ? prefix.subarray(headerBytes) : prefix;
      let sourceEnded = inputEnded;

      const onSourceEnd = () => {
        sourceEnded = true;
      };
      const onSourceError = (err) => {
        if (!rest.destroyed) rest.destroy(err);
      };
      const onSourceClose = () => {
        if (!sourceEnded && !rest.destroyed) {
          rest.destroy(new Error("Cache download stream closed prematurely before EOF"));
        }
      };
      const cleanupHandoff = () => {
        inputStream.removeListener("end", onSourceEnd);
        inputStream.removeListener("error", onSourceError);
        inputStream.removeListener("close", onSourceClose);
      };

      inputStream.on("end", onSourceEnd);
      inputStream.on("error", onSourceError);
      inputStream.on("close", onSourceClose);
      rest.on("close", () => {
        cleanupHandoff();
        if (!sourceEnded && !inputStream.destroyed) {
          inputStream.on("error", () => {});
          inputStream.destroy();
        }
      });

      if (replay.length > 0) rest.write(replay);
      if (inputEnded) {
        rest.end();
      } else {
        inputStream.pipe(rest);
      }
      resolve({ rootMode: rootMode ?? null, headerBytes, stream: rest });
    };

    const matchesMagicPrefix = (prefix) => {
      const length = Math.min(prefix.length, ARCHIVE_MAGIC.length);
      return prefix.subarray(0, length).equals(ARCHIVE_MAGIC.subarray(0, length));
    };

    const inspect = () => {
      const prefix = Buffer.concat(chunks, bufferedBytes);
      if (!matchesMagicPrefix(prefix)) {
        handoff(null, 0);
        return;
      }
      if (prefix.length < ARCHIVE_HEADER_BYTES) {
        if (!inputEnded) return;
        if (prefix.length >= ARCHIVE_MAGIC.length) {
          fail(new Error("Truncated Jog cache archive header"), true);
          return;
        }
        handoff(null, 0);
        return;
      }
      const version = prefix[9];
      if (version !== ARCHIVE_HEADER_VERSION) {
        fail(new Error(`Unsupported Jog cache archive header version ${version}`), true);
        return;
      }
      const modeByte = prefix[10];
      if (modeByte === 0x57) {
        handoff(ARCHIVE_ROOT_WORKSPACE, ARCHIVE_HEADER_BYTES);
      } else if (modeByte === 0x46) {
        handoff(ARCHIVE_ROOT_FILESYSTEM, ARCHIVE_HEADER_BYTES);
      } else {
        fail(new Error("Invalid Jog cache archive root mode"), true);
      }
    };

    const onData = (chunk) => {
      if (settled) return;
      chunks.push(chunk);
      bufferedBytes += chunk.length;
      inspect();
    };
    const onEnd = () => {
      if (settled) return;
      inputEnded = true;
      inspect();
    };
    const onError = (err) => fail(err, false);
    const onClose = () => {
      if (settled) return;
      if (!inputEnded) {
        fail(new Error("Cache download stream closed prematurely before EOF"), false);
      }
    };

    inputStream.on("data", onData);
    inputStream.on("end", onEnd);
    inputStream.on("error", onError);
    inputStream.on("close", onClose);
  });
}

/**
 * Streams a tar archive (optionally piped through `zstd -T0`) directly into a
 * readable Node stream with zero intermediate archive temp file.
 *
 * Uses a tiny NUL-separated path list file passed to `tar --null -T <list>`
 * so arbitrarily many paths and paths with spaces/quotes never touch a shell
 * or hit argv length limits.
 *
 * When `rootMode` is provided, a fixed 16-byte metadata prefix is emitted
 * before the tar stream so restores can pick the same extraction root without
 * depending on the restore step's `path` patterns.
 *
 * Returns `{ stream, compression, done, abort }` where `done` resolves once every
 * child process exits 0 and cleans up the manifest file.
 */
export function createArchiveStream({ rootDir, relativePaths, compression, rootMode }) {
  assert.ok(typeof rootDir === "string" && rootDir.length > 0, "rootDir is required");
  if (!Array.isArray(relativePaths) || relativePaths.length === 0) {
    throw new Error("createArchiveStream requires at least one path");
  }
  const effectiveCompression = resolveCompression(compression);
  const header = rootMode === undefined ? null : encodeArchiveHeader(rootMode);
  const manifestPath = path.resolve(
    os.tmpdir(),
    `jog-cache-manifest-${process.pid}-${crypto.randomBytes(8).toString("hex")}.lst`,
  );
  // Prefix `-`-leading filenames with `./` so no tar implementation parses them as options.
  const safePaths = relativePaths.map((p) => (p.startsWith("-") ? `./${p}` : p));
  fs.writeFileSync(manifestPath, `${safePaths.join("\0")}\0`, { flag: "wx", mode: 0o600 });

  const cleanupManifest = () => {
    try {
      fs.unlinkSync(manifestPath);
    } catch {
      // Best-effort cleanup
    }
  };

  const tar = spawnTool(
    "tar",
    ["-C", rootDir, "--null", "-T", manifestPath, "-cf", "-"],
    ["ignore", "pipe", "pipe"],
  );
  const children = [tar];
  let outputStream = tar.proc.stdout;

  if (effectiveCompression !== "none") {
    const zstd = spawnTool("zstd", zstdCompressArgs(effectiveCompression), ["pipe", "pipe", "pipe"]);
    tar.proc.stdout.pipe(zstd.proc.stdin);
    zstd.proc.stdin.on("error", () => {
      // Upstream close handled by exit status check.
    });
    children.push(zstd);
    outputStream = zstd.proc.stdout;
  }

  const out = new PassThrough();
  if (header) out.write(header);
  // Hold back clean EOF on `out` until BOTH outputStream ends AND every child
  // exits 0. If `tar` or `zstd` fails mid-stream, `out.destroy(err)` aborts the
  // HTTP upload before EOF so a corrupt partial archive can never be committed.
  outputStream.pipe(out, { end: false });
  outputStream.on("error", (err) => out.destroy(err));

  const streamEnded = new Promise((resolve) => {
    outputStream.on("end", resolve);
  });

  const done = waitForChildren(children).finally(cleanupManifest);

  Promise.all([streamEnded, done]).then(
    () => {
      if (!out.destroyed) out.end();
    },
    (err) => {
      if (!out.destroyed) out.destroy(err);
    },
  );

  const abort = () => {
    killChildren(children);
    if (!out.destroyed) out.destroy();
    cleanupManifest();
  };

  return { stream: out, compression: effectiveCompression, done, abort };
}

/**
 * Extracts a compressed (or raw) tar stream directly into `extractRoot` with
 * zero intermediate archive temp file.
 *
 * Security: never passes `-P` / `--absolute-names`, so both GNU tar and BSD
 * tar refuse `..` path traversal and leading `/` escapes.
 */
export async function extractArchiveStream({ inputStream, extractRoot, compression }) {
  assert.ok(typeof extractRoot === "string" && extractRoot.length > 0, "extractRoot is required");
  const codec = compression || "none";
  if (!VALID_COMPRESSIONS.has(codec)) {
    if (!inputStream.destroyed) inputStream.destroy();
    throw new Error(`Unsupported cache archive compression '${codec}'`);
  }
  if (codec !== "none" && !hasZstd()) {
    if (!inputStream.destroyed) inputStream.destroy();
    throw new Error(`Cannot decompress '${codec}' cache archive: 'zstd' is not installed`);
  }

  fs.mkdirSync(extractRoot, { recursive: true });

  // GNU tar and BSD tar both refuse `..` traversal without `-P`.
  // `--no-same-owner` avoids root-chown surprises while preserving executable modes.
  const tar = spawnTool(
    "tar",
    ["-C", extractRoot, "--no-same-owner", "-xf", "-"],
    ["pipe", "ignore", "pipe"],
  );
  const children = [tar];
  let writerStream = tar.proc.stdin;

  if (codec !== "none") {
    const zstd = spawnTool("zstd", ["-d", "-T0", "-c"], ["pipe", "pipe", "pipe"]);
    zstd.proc.stdout.pipe(tar.proc.stdin);
    tar.proc.stdin.on("error", () => {
      // Handled by exit status check.
    });
    children.push(zstd);
    writerStream = zstd.proc.stdin;
  }

  writerStream.on("error", () => {
    // Handled by process close / stream error.
  });

  let streamedBytes = 0;
  let streamEndedCleanly = false;

  const pipeDone = new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      if (!writerStream.destroyed) writerStream.destroy(err);
      killChildren(children);
      reject(err);
    };
    inputStream.on("error", (err) => fail(new Error(`Cache download stream broke: ${err.message}`)));
    inputStream.on("end", () => {
      streamEndedCleanly = true;
      writerStream.end();
      if (!settled) {
        settled = true;
        resolve();
      }
    });
    inputStream.on("close", () => {
      if (!streamEndedCleanly) {
        fail(new Error("Cache download stream closed prematurely before EOF"));
      }
    });
    inputStream.pipe(writerStream, { end: false });
    inputStream.on("data", (chunk) => {
      streamedBytes += chunk.length;
    });
  });

  const procsDone = waitForChildren(children);

  try {
    await Promise.all([pipeDone, procsDone]);
  } catch (err) {
    inputStream.unpipe(writerStream);
    if (!inputStream.destroyed) inputStream.destroy();
    if (!writerStream.destroyed) writerStream.destroy();
    killChildren(children);
    throw err;
  }
  return { streamedBytes };
}
