import { pathToFileURL } from "node:url";

import { extractArchiveStream } from "./archive.mjs";
import { requestRestore } from "./client.mjs";
import { resolveExtractRoot } from "./paths.mjs";
import {
  STATE_COMPRESSION,
  STATE_EXACT_HIT,
  STATE_MATCHED_KEY,
  STATE_PATHS,
  STATE_PRIMARY_KEY,
  STATE_SHARE,
  STATE_SKIP_SAVE,
  VALID_COMPRESSIONS,
  VALID_CROSS_BRANCH,
  VALID_SHARES,
  error,
  formatBytes,
  formatDuration,
  formatThroughput,
  getBooleanInput,
  getInput,
  getMultilineInput,
  info,
  notice,
  resolveJogCacheEndpoint,
  resolveWorkspace,
  saveState,
  setOutput,
  warning,
} from "./runtime.mjs";

function describeSource(source) {
  switch (source) {
    case "host":
      return "local host NVMe";
    case "peer":
      return "same-DC peer";
    case "r2":
      return "R2";
    case "lookup":
      return "metadata lookup";
    default:
      return source || "cache";
  }
}

export async function runRestore(env = process.env) {
  const pathPatterns = getMultilineInput("path", { required: true }, env);
  const primaryKey = getInput("key", { required: true }, env);
  const restoreKeys = getMultilineInput("restore-keys", {}, env);
  const share = getInput("share", { defaultValue: "branch" }, env);
  const crossBranch = getInput("cross-branch", { defaultValue: "exact" }, env);
  const compression = getInput("compression", { defaultValue: "zstd" }, env);
  const lookupOnly = getBooleanInput("lookup-only", { defaultValue: false }, env);
  const failOnMiss = getBooleanInput("fail-on-cache-miss", { defaultValue: false }, env);

  if (!VALID_SHARES.has(share)) {
    throw new Error(`Invalid input 'share': '${share}'. Expected one of: branch, shared, private.`);
  }
  if (!VALID_CROSS_BRANCH.has(crossBranch)) {
    throw new Error(`Invalid input 'cross-branch': '${crossBranch}'. Expected one of: exact, all, none.`);
  }
  if (!VALID_COMPRESSIONS.has(compression)) {
    throw new Error(`Invalid input 'compression': '${compression}'. Expected one of: zstd, zstd-fast, none.`);
  }

  // Persist inputs for the post-job save step.
  saveState(STATE_PRIMARY_KEY, primaryKey, env);
  saveState(STATE_PATHS, pathPatterns.join("\n"), env);
  saveState(STATE_SHARE, share, env);
  saveState(STATE_COMPRESSION, compression, env);
  saveState(STATE_EXACT_HIT, "false", env);
  saveState(STATE_SKIP_SAVE, lookupOnly ? "true" : "false", env);

  const emitMissOutputs = () => {
    setOutput("cache-hit", "false", env);
    setOutput("cache-primary-key", primaryKey, env);
    setOutput("cache-matched-key", "", env);
    setOutput("cache-matched-scope", "", env);
    setOutput("cache-source", "none", env);
    setOutput("cache-size-bytes", "0", env);
  };

  const endpoint = resolveJogCacheEndpoint(env);
  if (!endpoint) {
    emitMissOutputs();
    saveState(STATE_SKIP_SAVE, "true", env);
    const msg = "@usejog/cache: Jog host cache endpoint not detected (non-Jog runner); treating as cache miss.";
    if (failOnMiss) {
      throw new Error(msg);
    }
    notice(msg);
    return { hit: false, source: "none", reason: "no_endpoint" };
  }

  const startedAt = Date.now();
  let result;
  try {
    result = await requestRestore({
      origin: endpoint.origin,
      runnerName: endpoint.runnerName,
      key: primaryKey,
      restoreKeys,
      crossBranch,
      lookupOnly,
    });
  } catch (err) {
    emitMissOutputs();
    if (failOnMiss) {
      throw new Error(`@usejog/cache restore failed: ${err.message}`);
    }
    warning(`@usejog/cache restore unavailable (${err.message}); continuing without cache.`);
    return { hit: false, source: "none", reason: "transport_error" };
  }

  if (result.kind === "disabled" || result.kind === "not_configured") {
    emitMissOutputs();
    saveState(STATE_SKIP_SAVE, "true", env);
    const msg =
      result.kind === "disabled"
        ? "@usejog/cache: blob cache is not enabled for this organization; skipping."
        : "@usejog/cache: blob cache service is not configured on this host; skipping.";
    if (failOnMiss) {
      throw new Error(msg);
    }
    info(msg);
    return { hit: false, source: "none", reason: result.kind };
  }

  if (result.kind === "error") {
    emitMissOutputs();
    if (failOnMiss) {
      throw new Error(`@usejog/cache restore failed (${result.code}): ${result.message}`);
    }
    warning(`@usejog/cache restore failed (${result.code}): ${result.message}; continuing without cache.`);
    return { hit: false, source: "none", reason: result.code };
  }

  if (result.kind === "miss") {
    emitMissOutputs();
    if (result.skippedLowerTiersForProtected) {
      info(
        `Cache miss for key "${primaryKey}" (protected branch skipped lower-tier cross-branch entries for safety).`,
      );
    } else {
      info(`Cache miss for key "${primaryKey}".`);
    }
    if (failOnMiss) {
      throw new Error(`Cache not found for input keys: ${[primaryKey, ...restoreKeys].join(", ")}`);
    }
    return { hit: false, source: "none", reason: "miss" };
  }

  if (result.kind === "lookup_hit") {
    const exactStr = result.exactMatch ? "true" : "false";
    setOutput("cache-hit", exactStr, env);
    setOutput("cache-primary-key", primaryKey, env);
    setOutput("cache-matched-key", result.matchedKey, env);
    setOutput("cache-matched-scope", result.matchedScope, env);
    setOutput("cache-source", "lookup", env);
    setOutput("cache-size-bytes", String(result.compressedBytes || 0), env);
    saveState(STATE_MATCHED_KEY, result.matchedKey, env);
    saveState(STATE_EXACT_HIT, exactStr, env);
    const matchKind = result.exactMatch ? "exact match" : "prefix match";
    const sharedNote = result.viaShared ? ", shared cross-branch" : "";
    info(
      `Cache found (lookup-only) for "${result.matchedKey}" (${formatBytes(result.compressedBytes)}, ${matchKind} on ${result.matchedBranch || result.matchedScope}${sharedNote}).`,
    );
    return {
      hit: result.exactMatch,
      matchedKey: result.matchedKey,
      matchedScope: result.matchedScope,
      source: "lookup",
    };
  }

  // Streaming restore (`result.kind === "stream_hit"`).
  const workspace = resolveWorkspace(env);
  const extractRoot = resolveExtractRoot(pathPatterns, workspace);
  let streamedBytes = 0;
  try {
    ({ streamedBytes } = await extractArchiveStream({
      inputStream: result.stream,
      extractRoot,
      compression: result.compression,
    }));
  } catch (err) {
    emitMissOutputs();
    if (failOnMiss) {
      throw new Error(`@usejog/cache restore extraction failed: ${err.message}`);
    }
    warning(`@usejog/cache restore extraction failed (${err.message}); continuing without cache.`);
    return { hit: false, source: "none", reason: "extract_error" };
  }

  const elapsedMs = Math.max(1, Date.now() - startedAt);
  const bytes = streamedBytes || result.compressedBytes;
  const exactStr = result.exactMatch ? "true" : "false";
  setOutput("cache-hit", exactStr, env);
  setOutput("cache-primary-key", primaryKey, env);
  setOutput("cache-matched-key", result.matchedKey, env);
  setOutput("cache-matched-scope", result.matchedScope, env);
  setOutput("cache-source", result.source, env);
  setOutput("cache-size-bytes", String(bytes || 0), env);
  saveState(STATE_MATCHED_KEY, result.matchedKey, env);
  saveState(STATE_EXACT_HIT, exactStr, env);

  const matchKind = result.exactMatch ? "exact match" : "prefix match";
  const sharedNote = result.viaShared ? ", shared cross-branch" : "";
  const speed = formatThroughput(bytes, elapsedMs);
  info(
    `Restored cache "${result.matchedKey}" from ${describeSource(result.source)} (${formatBytes(bytes)}, ${matchKind} on ${result.matchedBranch || result.matchedScope}${sharedNote}) in ${formatDuration(elapsedMs)}${speed ? ` (${speed})` : ""}.`,
  );

  return {
    hit: result.exactMatch,
    matchedKey: result.matchedKey,
    matchedScope: result.matchedScope,
    source: result.source,
    bytes,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runRestore().catch((err) => {
    error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
