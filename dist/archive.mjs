import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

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
  if (requested === "none") return "none";
  if (hasZstd()) return requested;
  return "none";
}

function zstdCompressArgs(compression) {
  if (compression === "zstd-fast") {
    return ["-T0", "-1", "--fast=3", "-c"];
  }
  return ["-T0", "-3", "-c"];
}

/**
 * Streams a tar archive (optionally piped through `zstd -T0`) directly into a
 * readable Node stream with zero intermediate archive temp file.
 *
 * Uses a tiny NUL-separated path list file passed to `tar --null -T <list>`
 * so arbitrarily many paths and paths with spaces/quotes never touch a shell
 * or hit argv length limits.
 *
 * Returns `{ stream, done }` where `done` resolves once every child process
 * exits 0 and cleans up the manifest file.
 */
export function createArchiveStream({ rootDir, relativePaths, compression }) {
  if (!relativePaths || relativePaths.length === 0) {
    throw new Error("createArchiveStream requires at least one path");
  }
  const effectiveCompression = resolveCompression(compression);
  const manifestPath = path.join(
    os.tmpdir(),
    `jog-cache-manifest-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.lst`,
  );
  // NUL-delimited manifest: safe for spaces, newlines, quotes, and special chars.
  fs.writeFileSync(manifestPath, `${relativePaths.join("\0")}\0`);

  const cleanupManifest = () => {
    try {
      fs.unlinkSync(manifestPath);
    } catch {
      // Best-effort cleanup
    }
  };

  const tarArgs = ["-C", rootDir, "--null", "-T", manifestPath, "-cf", "-"];
  const tarProc = spawn("tar", tarArgs, { stdio: ["ignore", "pipe", "pipe"] });
  let tarStderr = "";
  tarProc.stderr.setEncoding("utf8");
  tarProc.stderr.on("data", (chunk) => {
    if (tarStderr.length < 8192) tarStderr += chunk;
  });

  const children = [{ name: "tar", proc: tarProc, getStderr: () => tarStderr }];
  let outputStream = tarProc.stdout;

  if (effectiveCompression !== "none") {
    const zstdProc = spawn("zstd", zstdCompressArgs(effectiveCompression), {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let zstdStderr = "";
    zstdProc.stderr.setEncoding("utf8");
    zstdProc.stderr.on("data", (chunk) => {
      if (zstdStderr.length < 8192) zstdStderr += chunk;
    });
    tarProc.stdout.pipe(zstdProc.stdin);
    zstdProc.stdin.on("error", () => {
      // Upstream close handled by exit status check.
    });
    children.push({ name: "zstd", proc: zstdProc, getStderr: () => zstdStderr });
    outputStream = zstdProc.stdout;
  }

  const out = new PassThrough();
  // Hold back clean EOF on `out` until BOTH outputStream ends AND every child
  // exits 0. If `tar` or `zstd` fails mid-stream, `out.destroy(err)` aborts the
  // HTTP upload before EOF so a corrupt partial archive can never be committed.
  outputStream.pipe(out, { end: false });
  outputStream.on("error", (err) => out.destroy(err));

  const streamEnded = new Promise((resolve) => {
    outputStream.on("end", resolve);
  });

  const done = Promise.all(
    children.map(
      ({ name, proc, getStderr }) =>
        new Promise((resolve, reject) => {
          proc.on("error", (err) => reject(new Error(`${name} failed to start: ${err.message}`)));
          proc.on("close", (code, signal) => {
            if (code === 0) {
              resolve();
            } else {
              const detail = getStderr().trim();
              reject(
                new Error(
                  `${name} exited with ${signal ? `signal ${signal}` : `code ${code}`}${detail ? `: ${detail}` : ""}`,
                ),
              );
            }
          });
        }),
    ),
  ).finally(cleanupManifest);

  Promise.all([streamEnded, done]).then(
    () => {
      if (!out.destroyed) out.end();
    },
    (err) => {
      if (!out.destroyed) out.destroy(err);
    },
  );

  const abort = () => {
    for (const { proc } of children) {
      if (!proc.killed) {
        try {
          proc.kill("SIGKILL");
        } catch {
          // Ignore already exited
        }
      }
    }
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
  fs.mkdirSync(extractRoot, { recursive: true });

  // GNU tar and BSD tar both refuse `..` traversal without `-P`.
  // `--no-same-owner` avoids root-chown surprises while preserving executable modes.
  const tarArgs = ["-C", extractRoot, "--no-same-owner", "-xf", "-"];
  const tarProc = spawn("tar", tarArgs, { stdio: ["pipe", "ignore", "pipe"] });
  let tarStderr = "";
  tarProc.stderr.setEncoding("utf8");
  tarProc.stderr.on("data", (chunk) => {
    if (tarStderr.length < 8192) tarStderr += chunk;
  });

  const children = [{ name: "tar", proc: tarProc, getStderr: () => tarStderr }];
  let writerStream = tarProc.stdin;

  if (compression && compression !== "none") {
    if (!hasZstd()) {
      tarProc.kill("SIGKILL");
      throw new Error(`Cannot decompress '${compression}' cache archive: 'zstd' is not installed`);
    }
    const zstdProc = spawn("zstd", ["-d", "-T0", "-c"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let zstdStderr = "";
    zstdProc.stderr.setEncoding("utf8");
    zstdProc.stderr.on("data", (chunk) => {
      if (zstdStderr.length < 8192) zstdStderr += chunk;
    });
    zstdProc.stdout.pipe(tarProc.stdin);
    tarProc.stdin.on("error", () => {
      // Handled by exit status check.
    });
    children.push({ name: "zstd", proc: zstdProc, getStderr: () => zstdStderr });
    writerStream = zstdProc.stdin;
  }

  writerStream.on("error", () => {
    // Handled by process close / stream error.
  });

  const killAll = () => {
    for (const { proc } of children) {
      if (!proc.killed) {
        try {
          proc.kill("SIGKILL");
        } catch {
          // Ignore already exited
        }
      }
    }
  };

  let streamedBytes = 0;
  let streamEndedCleanly = false;

  const pipeDone = new Promise((resolve, reject) => {
    const fail = (err) => {
      if (!writerStream.destroyed) writerStream.destroy(err);
      killAll();
      reject(err);
    };
    inputStream.on("error", (err) => fail(new Error(`Cache download stream broke: ${err.message}`)));
    inputStream.on("end", () => {
      streamEndedCleanly = true;
      writerStream.end();
      resolve();
    });
    inputStream.on("close", () => {
      if (!streamEndedCleanly && inputStream.complete === false) {
        fail(new Error("Cache download stream closed prematurely before EOF"));
      }
    });
    inputStream.pipe(writerStream, { end: false });
    inputStream.on("data", (chunk) => {
      streamedBytes += chunk.length;
    });
  });

  const procsDone = Promise.all(
    children.map(
      ({ name, proc, getStderr }) =>
        new Promise((resolve, reject) => {
          proc.on("error", (err) => reject(new Error(`${name} failed to start: ${err.message}`)));
          proc.on("close", (code, signal) => {
            if (code === 0) {
              resolve();
            } else {
              const detail = getStderr().trim();
              reject(
                new Error(
                  `${name} exited with ${signal ? `signal ${signal}` : `code ${code}`}${detail ? `: ${detail}` : ""}`,
                ),
              );
            }
          });
        }),
    ),
  );

  try {
    await Promise.all([pipeDone, procsDone]);
  } catch (err) {
    inputStream.unpipe(writerStream);
    if (!inputStream.destroyed) inputStream.destroy();
    if (!writerStream.destroyed) writerStream.destroy();
    killAll();
    throw err;
  }
  return { streamedBytes };
}
