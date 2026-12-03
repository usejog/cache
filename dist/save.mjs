import { pathToFileURL } from "node:url";

import { createArchiveStream } from "./archive.mjs";
import { requestSaveCheck, requestSaveStream } from "./client.mjs";
import { resolveCachePaths } from "./paths.mjs";
import {
  STATE_COMPRESSION,
  STATE_EXACT_HIT,
  STATE_PATHS,
  STATE_PRIMARY_KEY,
  STATE_SHARE,
  STATE_SKIP_SAVE,
  VALID_COMPRESSIONS,
  VALID_SHARES,
  error,
  formatBytes,
  formatDuration,
  formatThroughput,
  getBooleanInput,
  getInput,
  getMultilineInput,
  getState,
  info,
  notice,
  resolveJogCacheEndpoint,
  resolveWorkspace,
  setOutput,
  warning,
} from "./runtime.mjs";

function explainClamp(clamp) {
  if (clamp === "untrusted_run_clamped") {
    return " (requested share=shared was clamped to branch for untrusted run safety)";
  }
  if (clamp === "cross_branch_disabled_by_policy") {
    return " (requested share=shared was clamped to branch by repository/organization policy)";
  }
  return "";
}

export async function runSave(env = process.env) {
  // When running as the post-step of `@usejog/cache`, restore.mjs saved state.
  // When invoked standalone via `@usejog/cache/save`, read inputs directly.
  // The runner evaluates action input defaults again at post time. Its
  // post-if expression has workflow inputs, so check this step's input here.
  if (getInput("job-status", {}, env) === "failure" && !getBooleanInput("save-always", {}, env)) {
    setOutput("cache-saved", "false", env);
    info("Skipping cache save after the job failed.");
    return { saved: false, reason: "job_failed" };
  }
  if (getState(STATE_SKIP_SAVE, env) === "true") {
    setOutput("cache-saved", "false", env);
    info("Skipping cache save.");
    return { saved: false, reason: "skipped" };
  }

  const statePrimaryKey = getState(STATE_PRIMARY_KEY, env);
  const primaryKey = statePrimaryKey || getInput("key", { required: true }, env);

  if (getState(STATE_EXACT_HIT, env) === "true") {
    setOutput("cache-saved", "false", env);
    info(`Cache hit occurred on primary key "${primaryKey}", not saving cache.`);
    return { saved: false, reason: "exact_hit" };
  }

  const statePaths = getState(STATE_PATHS, env);
  const pathPatterns = statePaths
    ? statePaths.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    : getMultilineInput("path", { required: true }, env);
  const share = getState(STATE_SHARE, env) || getInput("share", { defaultValue: "branch" }, env);
  const compression =
    getState(STATE_COMPRESSION, env) || getInput("compression", { defaultValue: "zstd" }, env);

  if (!VALID_SHARES.has(share)) {
    throw new Error(`Invalid input 'share': '${share}'. Expected one of: branch, shared, private.`);
  }
  if (!VALID_COMPRESSIONS.has(compression)) {
    throw new Error(`Invalid input 'compression': '${compression}'. Expected one of: zstd, zstd-fast, none.`);
  }

  const endpoint = resolveJogCacheEndpoint(env);
  if (!endpoint) {
    setOutput("cache-saved", "false", env);
    info("@usejog/cache: Jog host cache endpoint not detected (non-Jog runner); skipping save.");
    return { saved: false, reason: "no_endpoint" };
  }

  // 1. Fast pre-tar duplicate & quota check so parallel matrix jobs don't waste CPU tarring.
  let check;
  try {
    check = await requestSaveCheck({
      origin: endpoint.origin,
      runnerName: endpoint.runnerName,
      key: primaryKey,
      share,
    });
  } catch (err) {
    setOutput("cache-saved", "false", env);
    warning(`@usejog/cache save pre-check unavailable (${err.message}); skipping save.`);
    return { saved: false, reason: "transport_error" };
  }

  if (check.kind === "disabled") {
    setOutput("cache-saved", "false", env);
    info("@usejog/cache: blob cache is not enabled for this organization; skipping save.");
    return { saved: false, reason: "disabled" };
  }
  if (check.kind === "not_configured") {
    setOutput("cache-saved", "false", env);
    info("@usejog/cache: blob cache service is not configured on this host; skipping save.");
    return { saved: false, reason: "not_configured" };
  }
  if (check.kind === "narrowed") {
    setOutput("cache-saved", "false", env);
    info("@usejog/cache: skipping cache save because this job is narrowed (read-only).");
    return { saved: false, reason: "narrowed" };
  }
  if (check.kind === "error") {
    setOutput("cache-saved", "false", env);
    warning(`@usejog/cache save pre-check failed (${check.code}): ${check.message}; skipping save.`);
    return { saved: false, reason: check.code };
  }

  if (check.body.status === "already_exists") {
    setOutput("cache-saved", "false", env);
    info(`Cache already exists for key "${primaryKey}", not saving again.`);
    return { saved: false, reason: "already_exists" };
  }
  if (check.body.status === "in_progress") {
    setOutput("cache-saved", "false", env);
    info(`Another job is already saving cache key "${primaryKey}", skipping duplicate upload.`);
    return { saved: false, reason: "in_progress" };
  }

  // 2. Resolve paths & skip cleanly if nothing exists to archive.
  const workspace = resolveWorkspace(env);
  const { rootDir, relativePaths, uncompressedBytes } = resolveCachePaths(pathPatterns, workspace);
  if (relativePaths.length === 0) {
    setOutput("cache-saved", "false", env);
    warning(`Path validation failed: no files matched cache path(s) for key "${primaryKey}"; skipping save.`);
    return { saved: false, reason: "no_paths" };
  }

  // 3. Stream `tar | zstd` directly to host `jog-cache` with zero local archive temp file.
  const startedAt = Date.now();
  const archive = createArchiveStream({ rootDir, relativePaths, compression });
  // Prevent unhandled rejection if an early non-200 HTTP response aborts the archive pipeline.
  archive.done.catch(() => {});
  let abortedEarly = false;
  let upload;
  try {
    upload = await requestSaveStream({
      origin: endpoint.origin,
      runnerName: endpoint.runnerName,
      key: primaryKey,
      share,
      compression: archive.compression,
      uncompressedBytes,
      archiveStream: archive.stream,
      onEarlyResponse: () => {
        abortedEarly = true;
        archive.abort();
      },
    });
    if (!abortedEarly) {
      await archive.done;
    }
  } catch (err) {
    archive.abort();
    setOutput("cache-saved", "false", env);
    warning(`@usejog/cache save failed (${err.message}); continuing.`);
    return { saved: false, reason: "upload_error" };
  }

  if (upload.kind === "narrowed") {
    setOutput("cache-saved", "false", env);
    info("@usejog/cache: skipping cache save because this job is narrowed (read-only).");
    return { saved: false, reason: "narrowed" };
  }
  if (upload.kind === "disabled") {
    setOutput("cache-saved", "false", env);
    info("@usejog/cache: blob cache is not enabled for this organization; skipping save.");
    return { saved: false, reason: "disabled" };
  }
  if (upload.kind === "error") {
    setOutput("cache-saved", "false", env);
    warning(`@usejog/cache save failed (${upload.code}): ${upload.message}; continuing.`);
    return { saved: false, reason: upload.code };
  }

  const body = upload.body || {};
  if (body.status === "already_exists") {
    setOutput("cache-saved", "false", env);
    info(`Cache already exists for key "${primaryKey}".`);
    return { saved: false, reason: "already_exists" };
  }
  if (body.status === "in_progress") {
    setOutput("cache-saved", "false", env);
    info(`Another job is already saving cache key "${primaryKey}".`);
    return { saved: false, reason: "in_progress" };
  }
  if (body.status === "exceeds_repo_limit") {
    setOutput("cache-saved", "false", env);
    warning(
      `Cache entry "${primaryKey}" (${formatBytes(body.entry_bytes)}) exceeds repository cache limit (${formatBytes(body.repo_max_bytes)}); not saved.`,
    );
    return { saved: false, reason: "exceeds_repo_limit" };
  }
  if (body.status !== "committed") {
    setOutput("cache-saved", "false", env);
    warning(`@usejog/cache save returned unexpected status '${body.status || "unknown"}'.`);
    return { saved: false, reason: "unexpected_status" };
  }

  const elapsedMs = Math.max(1, Date.now() - startedAt);
  const compressedBytes = Number(body.compressed_bytes || 0);
  const speed = formatThroughput(compressedBytes, elapsedMs);
  const clampNote = explainClamp(body.visibility_clamp);
  const quotaNote =
    body.repo_max_bytes
      ? `, repo quota: ${formatBytes(body.repo_bytes)} / ${formatBytes(body.repo_max_bytes)}`
      : "";
  const evictNote = body.evicted_entries > 0 ? `, evicted ${body.evicted_entries} LRU` : "";

  setOutput("cache-saved", "true", env);
  if (clampNote) {
    notice(`@usejog/cache: ${clampNote.trim().replace(/^\(|\)$/g, "")}`);
  }
  info(
    `Saved cache "${primaryKey}" (${formatBytes(compressedBytes)} compressed / ${formatBytes(uncompressedBytes)} raw, ${archive.compression}) in ${formatDuration(elapsedMs)}${speed ? ` (${speed})` : ""} [visibility: ${body.visibility || share}${quotaNote}${evictNote}]${clampNote}.`,
  );

  return {
    saved: true,
    compressedBytes,
    uncompressedBytes,
    visibility: body.visibility || share,
    visibilityClamp: body.visibility_clamp || "none",
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runSave().catch((err) => {
    error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
