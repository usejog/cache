import assert from "node:assert/strict";

import { createArchiveStream } from "./archive.mjs";
import { requestSaveCheck, requestSaveStream } from "./client.mjs";
import { resolveCachePaths } from "./paths.mjs";
import {
  STATE_COMPRESSION,
  STATE_EXACT_HIT,
  STATE_PATHS,
  STATE_PRIMARY_KEY,
  STATE_SHARE,
  STATE_SHARE_WITH_PROTECTED,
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
  isMainModule,
  notice,
  resolveHomeDir,
  resolveJogCacheEndpoint,
  resolveWorkspace,
  setOutput,
  validateCacheKey,
  warning,
} from "./runtime.mjs";

function explainClamp(clamp) {
  if (clamp === "untrusted_run_clamped") {
    return "requested sharing was clamped to branch for untrusted run safety";
  }
  if (clamp === "cross_branch_disabled_by_policy") {
    return "requested share=shared was clamped to branch by repository/organization policy";
  }
  if (clamp === "protected_share_disabled_by_policy") {
    return "requested share-with-protected=true was disabled by repository/organization policy";
  }
  if (clamp === "cross_branch_and_protected_share_disabled_by_policy") {
    return "requested share=shared and share-with-protected=true were clamped by repository/organization policy";
  }
  if (clamp === "pull_request_run_not_eligible_for_merged_only") {
    return "requested share-with-protected=true requires a branch push or merge_group run under merged_only policy (use push/merge_group or org policy internal)";
  }
  if (clamp === "tainted_by_unverified_cache") {
    return "requested share-with-protected=true was clamped under merged_only policy because this job restored an unverified non-protected cache";
  }
  return "";
}

function handleNonOkSaveResult(stage, result, env) {
  if (result.kind === "ok") return null;
  setOutput("cache-saved", "false", env);
  if (result.kind === "disabled") {
    info("@usejog/cache: blob cache is not enabled for this organization; skipping save.");
    return { saved: false, reason: "disabled" };
  }
  if (result.kind === "not_configured") {
    info("@usejog/cache: blob cache service is not configured on this host; skipping save.");
    return { saved: false, reason: "not_configured" };
  }
  if (result.kind === "narrowed") {
    info("@usejog/cache: skipping cache save because this job is narrowed (read-only).");
    return { saved: false, reason: "narrowed" };
  }
  const suffix = stage === "check" ? "skipping save." : "continuing.";
  const label = stage === "check" ? "save pre-check" : "save";
  warning(`@usejog/cache ${label} failed (${result.code}): ${result.message}; ${suffix}`);
  return { saved: false, reason: result.code };
}

export async function runSave(env = process.env, clientOptions = {}) {
  // When running as the post-step of `@usejog/cache`, restore.mjs saved state.
  // When invoked standalone via `@usejog/cache/save`, read inputs directly.
  // The runner evaluates action input defaults again at post time. Its
  // post-if expression has workflow inputs, so check this step's input here.
  if (getState(STATE_SKIP_SAVE, env) === "true") {
    setOutput("cache-saved", "false", env);
    info("Skipping cache save.");
    return { saved: false, reason: "skipped" };
  }
  const jobStatus = getInput("job-status", {}, env).toLowerCase();
  const saveAlways = getBooleanInput("save-always", { defaultValue: false }, env);
  if (jobStatus && jobStatus !== "success" && !saveAlways) {
    setOutput("cache-saved", "false", env);
    info(`Skipping cache save after the job did not succeed (${jobStatus}).`);
    return { saved: false, reason: "job_failed" };
  }

  const statePrimaryKey = getState(STATE_PRIMARY_KEY, env);
  const primaryKey = statePrimaryKey || getInput("key", { required: true }, env);
  validateCacheKey(primaryKey, "key");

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
  const stateShareWithProtected = getState(STATE_SHARE_WITH_PROTECTED, env);
  const shareWithProtected = stateShareWithProtected
    ? stateShareWithProtected === "true"
    : getBooleanInput("share-with-protected", { defaultValue: false }, env);
  const compression =
    getState(STATE_COMPRESSION, env) || getInput("compression", { defaultValue: "zstd" }, env);

  if (!VALID_SHARES.has(share)) {
    throw new Error(`Invalid input 'share': '${share}'. Expected one of: branch, shared, private.`);
  }
  if (share === "private" && shareWithProtected) {
    throw new Error("Invalid input combination: 'share: private' cannot be combined with 'share-with-protected: true'.");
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
      shareWithProtected,
      ...clientOptions,
    });
  } catch (err) {
    if (err instanceof assert.AssertionError) throw err;
    setOutput("cache-saved", "false", env);
    warning(`@usejog/cache save pre-check unavailable (${err.message}); skipping save.`);
    return { saved: false, reason: "transport_error" };
  }

  const checkStop = handleNonOkSaveResult("check", check, env);
  if (checkStop) return checkStop;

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
  const homeDir = resolveHomeDir(env);
  let resolved;
  try {
    resolved = resolveCachePaths(pathPatterns, workspace, homeDir);
  } catch (err) {
    if (err instanceof assert.AssertionError) throw err;
    setOutput("cache-saved", "false", env);
    warning(`@usejog/cache path resolution failed (${err.message}); skipping save.`);
    return { saved: false, reason: "path_error" };
  }

  const { rootDir, relativePaths, uncompressedBytes } = resolved;
  if (relativePaths.length === 0) {
    setOutput("cache-saved", "false", env);
    warning(`Path validation failed: no files matched cache path(s) for key "${primaryKey}"; skipping save.`);
    return { saved: false, reason: "no_paths" };
  }

  // 3. Stream `tar | zstd` directly to host `jog-cache` with zero local archive temp file.
  const startedAt = Date.now();
  let archive = null;
  let abortedEarly = false;
  let upload;
  try {
    archive = createArchiveStream({ rootDir, relativePaths, compression });
    // Prevent unhandled rejection if an early non-200 HTTP response aborts the archive pipeline.
    archive.done.catch(() => {});
    upload = await requestSaveStream({
      origin: endpoint.origin,
      runnerName: endpoint.runnerName,
      key: primaryKey,
      share,
      shareWithProtected,
      compression: archive.compression,
      uncompressedBytes,
      archiveStream: archive.stream,
      onEarlyResponse: () => {
        abortedEarly = true;
        archive.abort();
      },
      ...clientOptions,
    });
    if (!abortedEarly) {
      await archive.done;
    }
  } catch (err) {
    if (err instanceof assert.AssertionError) throw err;
    archive?.abort();
    setOutput("cache-saved", "false", env);
    warning(`@usejog/cache save failed (${err.message}); continuing.`);
    return { saved: false, reason: "upload_error" };
  }

  const uploadStop = handleNonOkSaveResult("upload", upload, env);
  if (uploadStop) return uploadStop;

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
  if (body.status === "pending_missing") {
    setOutput("cache-saved", "false", env);
    warning(`Cache upload lease for key "${primaryKey}" expired before commit; not saved.`);
    return { saved: false, reason: "pending_missing" };
  }
  if (body.status !== "committed") {
    setOutput("cache-saved", "false", env);
    warning(`@usejog/cache save returned unexpected status '${body.status || "unknown"}'.`);
    return { saved: false, reason: "unexpected_status" };
  }

  const elapsedMs = Math.max(1, Date.now() - startedAt);
  const compressedBytes = Number(body.compressed_bytes || 0);
  const speed = formatThroughput(compressedBytes, elapsedMs);
  const clampReason = explainClamp(body.visibility_clamp);
  const clampNote = clampReason ? ` (${clampReason})` : "";
  const protectedNote = body.allow_protected_read ? ", protected-read: enabled" : "";
  const quotaNote = body.repo_max_bytes
    ? `, repo quota: ${formatBytes(body.repo_bytes)} / ${formatBytes(body.repo_max_bytes)}`
    : "";
  const evictNote = body.evicted_entries > 0 ? `, evicted ${body.evicted_entries} LRU` : "";

  setOutput("cache-saved", "true", env);
  if (clampReason) {
    notice(`@usejog/cache: ${clampReason}`);
  }
  info(
    `Saved cache "${primaryKey}" (${formatBytes(compressedBytes)} compressed / ${formatBytes(uncompressedBytes)} raw, ${archive.compression}) in ${formatDuration(elapsedMs)}${speed ? ` (${speed})` : ""} [visibility: ${body.visibility || share}${protectedNote}${quotaNote}${evictNote}]${clampNote}.`,
  );

  return {
    saved: true,
    compressedBytes,
    uncompressedBytes,
    visibility: body.visibility || share,
    allowProtectedRead: Boolean(body.allow_protected_read),
    visibilityClamp: body.visibility_clamp || "none",
  };
}

if (isMainModule(import.meta.url)) {
  runSave().catch((err) => {
    error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
