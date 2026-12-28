import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { VALID_COMPRESSIONS } from "./runtime.mjs";

const MAX_STDERR_BYTES = 8192;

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

/**
 * Streams a tar archive (optionally piped through `zstd -T0`) directly into a
 * readable Node stream with zero intermediate archive temp file.
 *
 * Uses a tiny NUL-separated path list file passed to `tar --null -T <list>`
 * so arbitrarily many paths and paths with spaces/quotes never touch a shell
 * or hit argv length limits.
 *
 * Returns `{ stream, compression, done, abort }` where `done` resolves once every
 * child process exits 0 and cleans up the manifest file.
 */
export function createArchiveStream({ rootDir, relativePaths, compression }) {
  assert.ok(typeof rootDir === "string" && rootDir.length > 0, "rootDir is required");
  if (!Array.isArray(relativePaths) || relativePaths.length === 0) {
    throw new Error("createArchiveStream requires at least one path");
  }
  const effectiveCompression = resolveCompression(compression);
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

function lstatOrNull(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

function createStagingDirectory(extractRoot) {
  let rootStat = null;
  try {
    rootStat = fs.statSync(extractRoot);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  if (rootStat === null) {
    fs.mkdirSync(extractRoot, { recursive: true });
  } else if (!rootStat.isDirectory()) {
    throw new Error(`Cache extraction root is not a directory: ${extractRoot}`);
  }

  try {
    return fs.mkdtempSync(path.join(extractRoot, ".jog-cache-staging-"));
  } catch (err) {
    if (err.code !== "EACCES" && err.code !== "EPERM" && err.code !== "EROFS") throw err;
  }
  return fs.mkdtempSync(path.join(os.tmpdir(), "jog-cache-staging-"));
}

function validateCommitTree(stagingDir, targetDir) {
  for (const name of fs.readdirSync(stagingDir)) {
    const src = path.join(stagingDir, name);
    const dst = path.join(targetDir, name);
    const srcStat = fs.lstatSync(src);
    const dstStat = lstatOrNull(dst);
    if (!dstStat) continue;
    if (srcStat.isDirectory()) {
      if (dstStat.isDirectory()) validateCommitTree(src, dst);
      continue;
    }
    if (dstStat.isDirectory() && fs.readdirSync(dst).length > 0) {
      throw new Error(`Cannot replace non-empty directory '${dst}' with cache entry '${name}'`);
    }
  }
}

function copyAcrossDevices(src, dst) {
  const srcStat = fs.lstatSync(src);
  const existing = lstatOrNull(dst);
  if (srcStat.isDirectory()) {
    if (existing && !existing.isDirectory()) {
      fs.unlinkSync(dst);
    } else if (!existing) {
      fs.mkdirSync(dst, { mode: 0o700 });
    }
    for (const name of fs.readdirSync(src)) {
      copyAcrossDevices(path.join(src, name), path.join(dst, name));
    }
    fs.chmodSync(dst, srcStat.mode & 0o7777);
    try {
      fs.utimesSync(dst, srcStat.atime, srcStat.mtime);
    } catch {
      // Best-effort metadata parity
    }
    return;
  }
  if (existing) {
    if (existing.isDirectory()) fs.rmdirSync(dst);
    else fs.unlinkSync(dst);
  }
  if (srcStat.isSymbolicLink()) {
    fs.symlinkSync(fs.readlinkSync(src), dst);
    return;
  }
  if (srcStat.isFile()) {
    fs.copyFileSync(src, dst);
    fs.chmodSync(dst, srcStat.mode & 0o7777);
    try {
      fs.utimesSync(dst, srcStat.atime, srcStat.mtime);
    } catch {
      // Best-effort metadata parity
    }
    return;
  }
  fs.cpSync(src, dst, { force: true });
}

function renameOrCopy(src, dst) {
  try {
    fs.renameSync(src, dst);
  } catch (err) {
    if (err.code !== "EXDEV") throw err;
    copyAcrossDevices(src, dst);
    fs.rmSync(src, { recursive: true, force: true });
  }
}

function moveEntry(src, dst) {
  const srcStat = fs.lstatSync(src);
  const dstStat = lstatOrNull(dst);
  if (srcStat.isDirectory()) {
    if (dstStat && !dstStat.isDirectory()) fs.unlinkSync(dst);
    if (!dstStat || !dstStat.isDirectory()) {
      renameOrCopy(src, dst);
      return;
    }
    for (const name of fs.readdirSync(src)) {
      moveEntry(path.join(src, name), path.join(dst, name));
    }
    fs.rmdirSync(src);
    return;
  }
  if (dstStat && dstStat.isDirectory()) fs.rmdirSync(dst);
  renameOrCopy(src, dst);
}

function commitStagingTree(stagingRoot, extractRoot) {
  validateCommitTree(stagingRoot, extractRoot);
  for (const name of fs.readdirSync(stagingRoot)) {
    moveEntry(path.join(stagingRoot, name), path.join(extractRoot, name));
  }
}

/**
 * Extracts a compressed (or raw) tar stream into `extractRoot` with zero
 * intermediate archive temp file.
 *
 * Entries are first extracted into a staging directory and merged into
 * `extractRoot` only after the whole stream and every child process complete
 * successfully, so a corrupt or truncated download cannot partially overwrite
 * the workspace or leave cache poisoning behind for a post-step save.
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

  let stagingRoot;
  try {
    stagingRoot = createStagingDirectory(extractRoot);
  } catch (err) {
    if (!inputStream.destroyed) inputStream.destroy();
    throw err;
  }

  // GNU tar and BSD tar both refuse `..` traversal without `-P`.
  // `--no-same-owner` avoids root-chown surprises while preserving executable modes.
  const tar = spawnTool(
    "tar",
    ["-C", stagingRoot, "--no-same-owner", "-xf", "-"],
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
    commitStagingTree(stagingRoot, extractRoot);
    return { streamedBytes };
  } catch (err) {
    inputStream.unpipe(writerStream);
    if (!inputStream.destroyed) inputStream.destroy();
    if (!writerStream.destroyed) writerStream.destroy();
    killChildren(children);
    throw err;
  } finally {
    try {
      fs.rmSync(stagingRoot, { recursive: true, force: true });
    } catch {
      // Best-effort staging cleanup
    }
  }
}
