import assert from "node:assert/strict";

import { createArchiveStream } from "./archive.mjs";
import { requestSaveCheck, requestSaveStream, withBoundedRetry } from "./client.mjs";
import { resolveCachePaths } from "./paths.mjs";
import {
  STATE_COMPRESSION,
  STATE_EXACT_HIT,
  STATE_PATHS,
  STATE_PRIMARY_KEY,
  STATE_PROMOTE,
  STATE_SHARE,
  STATE_SKIP_SAVE,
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
  shareToWire,
  validateCacheKey,
  validateCompressionInput,
  validateShareInput,
  warning,
  wireToShare,
} from "./runtime.mjs";

function explainClamp(clamp) {
  if (clamp === "untrusted_run_clamped") {
    return "sharing and promotion are disabled for untrusted runs; saved to this run only";
  }
  if (clamp === "cross_branch_disabled_by_policy") {
    return "share: pr is disabled by repository/organization policy; saved as share: branch";
  }
  if (clamp === "protected_share_disabled_by_policy") {
    return "promote is disabled by repository/organization policy; saved without promotion";
  }
  if (clamp === "cross_branch_and_protected_share_disabled_by_policy") {
    return "share: pr and promote are disabled by repository/organization policy; saved as share: branch";
  }
  if (clamp === "pull_request_run_not_eligible_for_merged_only") {
    return "promote requires a branch push or merge_group run under merged_only policy (trigger on push/merge_group or set org policy to internal)";
  }
  if (clamp === "tainted_by_unverified_cache") {
    return "promote was skipped under merged_only policy because this job restored an unverified cache earlier";
  }
  return "";
}

const RETRYABLE_UPLOAD_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "EPIPE",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ERR_SOCKET_CLOSED",
  "ERR_STREAM_PREMATURE_CLOSE",
]);

function isTransientUploadError(err) {
  return Boolean(err && typeof err.code === "string" && RETRYABLE_UPLOAD_ERROR_CODES.has(err.code));
}

function parseSavePromote(env) {
  const statePromote = getState(STATE_PROMOTE, env);
  if (statePromote) {
    return statePromote === "true";
  }
  const raw = getInput("promote", { defaultValue: "false" }, env).toLowerCase();
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(`Invalid input 'promote': '${raw}'. On usejog/cache/save, expected 'true' or 'false'.`);
}

function handleNonOkSaveResult(stage, result, env) {
  if (result.kind === "ok") return null;
  setOutput("cache-saved", "false", env);
  if (result.kind === "disabled") {
    info("usejog/cache: Jog Cache is not enabled for this organization; skipping save.");
    return { saved: false, reason: "disabled" };
  }
  if (result.kind === "not_configured") {
    info("usejog/cache: Jog Cache is not configured on this host; skipping save.");
    return { saved: false, reason: "not_configured" };
  }
  if (result.kind === "narrowed") {
    info("usejog/cache: skipping cache save because this job is narrowed (read-only).");
    return { saved: false, reason: "narrowed" };
  }
  const suffix = stage === "check" ? "skipping save." : "continuing.";
  const label = stage === "check" ? "save pre-check" : "save";
  warning(`usejog/cache ${label} failed (${result.code}): ${result.message}; ${suffix}`);
  return { saved: false, reason: result.code };
}

export async function runSave(env = process.env, clientOptions = {}) {
  // When running as the post-step of `usejog/cache`, restore.mjs saved state.
  // When invoked standalone via `usejog/cache/save`, read inputs directly.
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
  const share = (getState(STATE_SHARE, env) || getInput("share", { defaultValue: "branch" }, env)).toLowerCase();
  const promote = parseSavePromote(env);
  const compression = (
    getState(STATE_COMPRESSION, env) || getInput("compression", { defaultValue: "zstd" }, env)
  ).toLowerCase();

  validateShareInput(share);
  if (share === "private" && promote) {
    throw new Error("Invalid input combination: 'share: private' cannot be combined with 'promote: true'.");
  }
  validateCompressionInput(compression);

  const endpoint = resolveJogCacheEndpoint(env);
  if (!endpoint) {
    setOutput("cache-saved", "false", env);
    info("usejog/cache: Jog host cache endpoint not detected (non-Jog runner); skipping save.");
    return { saved: false, reason: "no_endpoint" };
  }

  const wireShare = shareToWire(share);

  // 1. Fast pre-tar duplicate & quota check so parallel matrix jobs don't waste CPU tarring.
  let check;
  try {
    check = await requestSaveCheck({
      origin: endpoint.origin,
      runnerName: endpoint.runnerName,
      key: primaryKey,
      share: wireShare,
      shareWithProtected: promote,
      ...clientOptions,
    });
  } catch (err) {
    if (err instanceof assert.AssertionError) throw err;
    setOutput("cache-saved", "false", env);
    warning(`usejog/cache save pre-check unavailable (${err.message}); skipping save.`);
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
    warning(`usejog/cache path resolution failed (${err.message}); skipping save.`);
    return { saved: false, reason: "path_error" };
  }

  const { rootDir, relativePaths, uncompressedBytes } = resolved;
  if (relativePaths.length === 0) {
    setOutput("cache-saved", "false", env);
    warning(`Path validation failed: no files matched cache path(s) for key "${primaryKey}"; skipping save.`);
    return { saved: false, reason: "no_paths" };
  }

  // 3. Stream `tar | zstd` directly to host `jog-cache` with zero local archive temp file.
  // A transient 502/503/504 or socket failure rebuilds a fresh archive stream so
  // uploads get the same bounded retry window as restore and the save pre-check.
  const startedAt = Date.now();
  let archive = null;
  let upload;
  try {
    const retryOptions = {
      shouldRetryError: isTransientUploadError,
      ...(clientOptions.maxAttempts !== undefined ? { maxAttempts: clientOptions.maxAttempts } : {}),
      ...(clientOptions.retryDelaysMs !== undefined ? { retryDelaysMs: clientOptions.retryDelaysMs } : {}),
      ...(clientOptions.sleepFn !== undefined ? { sleepFn: clientOptions.sleepFn } : {}),
    };
    upload = await withBoundedRetry(async () => {
      const attemptArchive = createArchiveStream({ rootDir, relativePaths, compression });
      archive = attemptArchive;
      // Prevent unhandled rejection if an early non-200 HTTP response aborts the archive pipeline.
      attemptArchive.done.catch(() => {});
      let abortedEarly = false;
      try {
        const result = await requestSaveStream({
          origin: endpoint.origin,
          runnerName: endpoint.runnerName,
          key: primaryKey,
          share: wireShare,
          shareWithProtected: promote,
          compression: attemptArchive.compression,
          uncompressedBytes,
          archiveStream: attemptArchive.stream,
          onEarlyResponse: () => {
            abortedEarly = true;
            attemptArchive.abort();
          },
          ...clientOptions,
        });
        if (result.kind !== "ok") {
          attemptArchive.abort();
        } else if (!abortedEarly) {
          await attemptArchive.done;
        }
        return result;
      } catch (err) {
        attemptArchive.abort();
        throw err;
      }
    }, retryOptions);
  } catch (err) {
    if (err instanceof assert.AssertionError) throw err;
    archive?.abort();
    setOutput("cache-saved", "false", env);
    warning(`usejog/cache save failed (${err.message}); continuing.`);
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
    warning(`usejog/cache save returned unexpected status '${body.status || "unknown"}'.`);
    return { saved: false, reason: "unexpected_status" };
  }

  const elapsedMs = Math.max(1, Date.now() - startedAt);
  const compressedBytes = Number(body.compressed_bytes || 0);
  const speed = formatThroughput(compressedBytes, elapsedMs);
  const effectiveShare = wireToShare(body.visibility || wireShare);
  const clampReason = explainClamp(body.visibility_clamp);
  const clampNote = clampReason ? ` (${clampReason})` : "";
  const promoteNote = body.allow_protected_read ? ", promote: enabled" : "";
  const quotaNote = body.repo_max_bytes
    ? `, repo quota: ${formatBytes(body.repo_bytes)} / ${formatBytes(body.repo_max_bytes)}`
    : "";
  const evictNote = body.evicted_entries > 0 ? `, evicted ${body.evicted_entries} LRU` : "";

  setOutput("cache-saved", "true", env);
  if (clampReason) {
    notice(`usejog/cache: ${clampReason}`);
  }
  info(
    `Saved cache "${primaryKey}" (${formatBytes(compressedBytes)} compressed / ${formatBytes(uncompressedBytes)} raw, ${archive.compression}) in ${formatDuration(elapsedMs)}${speed ? ` (${speed})` : ""} [share: ${effectiveShare}${promoteNote}${quotaNote}${evictNote}]${clampNote}.`,
  );

  return {
    saved: true,
    compressedBytes,
    uncompressedBytes,
    share: effectiveShare,
    promote: Boolean(body.allow_protected_read),
    visibilityClamp: body.visibility_clamp || "none",
  };
}

if (isMainModule(import.meta.url)) {
  runSave().catch((err) => {
    error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
