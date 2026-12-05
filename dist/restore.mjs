import assert from "node:assert/strict";

import { extractArchiveStream } from "./archive.mjs";
import { requestRestore } from "./client.mjs";
import { resolveExtractRoot } from "./paths.mjs";
import {
  STATE_COMPRESSION,
  STATE_EXACT_HIT,
  STATE_PATHS,
  STATE_PRIMARY_KEY,
  STATE_SHARE,
  STATE_SHARE_WITH_PROTECTED,
  STATE_SKIP_SAVE,
  VALID_COMPRESSIONS,
  VALID_CROSS_BRANCH,
  VALID_PROTECTED_READ_PR,
  VALID_SHARES,
  error,
  formatBytes,
  formatDuration,
  formatThroughput,
  getBooleanInput,
  getInput,
  getMultilineInput,
  info,
  isMainModule,
  notice,
  resolveHomeDir,
  resolveJogCacheEndpoint,
  resolveWorkspace,
  saveState,
  setOutput,
  validateCacheKey,
  validateRestoreKeys,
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

function parseRestoreInputs(env) {
  const pathPatterns = getMultilineInput("path", { required: true }, env);
  const primaryKey = getInput("key", { required: true }, env);
  const restoreKeys = getMultilineInput("restore-keys", {}, env);
  const share = getInput("share", { defaultValue: "branch" }, env);
  const shareWithProtected = getBooleanInput("share-with-protected", { defaultValue: false }, env);
  const crossBranch = getInput("cross-branch", { defaultValue: "exact" }, env);
  const protectedReadPr = getInput("protected-read-pr", { defaultValue: "none" }, env);
  const compression = getInput("compression", { defaultValue: "zstd" }, env);
  const lookupOnly = getBooleanInput("lookup-only", { defaultValue: false }, env);
  const failOnMiss = getBooleanInput("fail-on-cache-miss", { defaultValue: false }, env);
  // Validate `save-always` eagerly so a typo fails now instead of in the post step.
  getBooleanInput("save-always", { defaultValue: false }, env);

  validateCacheKey(primaryKey, "key");
  validateRestoreKeys(restoreKeys);

  if (!VALID_SHARES.has(share)) {
    throw new Error(`Invalid input 'share': '${share}'. Expected one of: branch, shared, private.`);
  }
  if (share === "private" && shareWithProtected) {
    throw new Error("Invalid input combination: 'share: private' cannot be combined with 'share-with-protected: true'.");
  }
  if (!VALID_CROSS_BRANCH.has(crossBranch)) {
    throw new Error(`Invalid input 'cross-branch': '${crossBranch}'. Expected one of: exact, all, none.`);
  }
  if (!VALID_PROTECTED_READ_PR.has(protectedReadPr)) {
    throw new Error(`Invalid input 'protected-read-pr': '${protectedReadPr}'. Expected one of: none, exact, all.`);
  }
  if (!VALID_COMPRESSIONS.has(compression)) {
    throw new Error(`Invalid input 'compression': '${compression}'. Expected one of: zstd, zstd-fast, none.`);
  }

  return {
    pathPatterns,
    primaryKey,
    restoreKeys,
    share,
    shareWithProtected,
    crossBranch,
    protectedReadPr,
    compression,
    lookupOnly,
    failOnMiss,
  };
}

export async function runRestore(env = process.env, clientOptions = {}) {
  let inputs;
  try {
    inputs = parseRestoreInputs(env);
  } catch (err) {
    if (err instanceof assert.AssertionError) throw err;
    // Prevent a post-step `save-always: true` from running after a restore input error.
    saveState(STATE_SKIP_SAVE, "true", env);
    throw err;
  }

  const {
    pathPatterns,
    primaryKey,
    restoreKeys,
    share,
    shareWithProtected,
    crossBranch,
    protectedReadPr,
    compression,
    lookupOnly,
    failOnMiss,
  } = inputs;

  const persistPostState = ({ skipSave, exactHit = false }) => {
    saveState(STATE_PRIMARY_KEY, primaryKey, env);
    saveState(STATE_PATHS, pathPatterns.join("\n"), env);
    saveState(STATE_SHARE, share, env);
    saveState(STATE_SHARE_WITH_PROTECTED, shareWithProtected ? "true" : "false", env);
    saveState(STATE_COMPRESSION, compression, env);
    saveState(STATE_EXACT_HIT, exactHit ? "true" : "false", env);
    saveState(STATE_SKIP_SAVE, skipSave ? "true" : "false", env);
  };

  const emitOutputs = ({ hit, matchedKey = "", matchedScope = "", source = "none", sizeBytes = 0 }) => {
    const safeBytes = Number.isFinite(Number(sizeBytes)) && Number(sizeBytes) > 0 ? Math.trunc(Number(sizeBytes)) : 0;
    setOutput("cache-hit", hit ? "true" : "false", env);
    setOutput("cache-primary-key", primaryKey, env);
    setOutput("cache-matched-key", matchedKey, env);
    setOutput("cache-matched-scope", matchedScope, env);
    setOutput("cache-source", source, env);
    setOutput("cache-size-bytes", String(safeBytes), env);
  };

  const endpoint = resolveJogCacheEndpoint(env);
  if (!endpoint) {
    emitOutputs({ hit: false });
    persistPostState({ skipSave: true });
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
      protectedReadPr,
      shareWithProtected,
      lookupOnly,
      ...clientOptions,
    });
  } catch (err) {
    if (err instanceof assert.AssertionError) throw err;
    emitOutputs({ hit: false });
    persistPostState({ skipSave: lookupOnly || failOnMiss });
    if (failOnMiss) {
      throw new Error(`@usejog/cache restore failed: ${err.message}`);
    }
    warning(`@usejog/cache restore unavailable (${err.message}); continuing without cache.`);
    return { hit: false, source: "none", reason: "transport_error" };
  }

  if (result.kind === "disabled" || result.kind === "not_configured") {
    emitOutputs({ hit: false });
    persistPostState({ skipSave: true });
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

  if (result.kind === "narrowed") {
    emitOutputs({ hit: false });
    persistPostState({ skipSave: true });
    const msg = "@usejog/cache: restore refused for narrowed job.";
    if (failOnMiss) {
      throw new Error(msg);
    }
    warning(`${msg} Continuing without cache.`);
    return { hit: false, source: "none", reason: "narrowed" };
  }

  if (result.kind === "error") {
    emitOutputs({ hit: false });
    persistPostState({ skipSave: lookupOnly || failOnMiss });
    if (failOnMiss) {
      throw new Error(`@usejog/cache restore failed (${result.code}): ${result.message}`);
    }
    warning(`@usejog/cache restore failed (${result.code}): ${result.message}; continuing without cache.`);
    return { hit: false, source: "none", reason: result.code };
  }

  if (result.kind === "miss") {
    emitOutputs({ hit: false });
    persistPostState({ skipSave: lookupOnly || failOnMiss });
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
    emitOutputs({
      hit: result.exactMatch,
      matchedKey: result.matchedKey,
      matchedScope: result.matchedScope,
      source: "lookup",
      sizeBytes: result.compressedBytes,
    });
    persistPostState({ skipSave: true, exactHit: result.exactMatch });
    const matchKind = result.exactMatch ? "exact match" : "prefix match";
    const sharedNote = result.matchedViaPrToProtected
      ? ", PR-to-protected"
      : result.viaShared
        ? ", shared cross-branch"
        : "";
    info(
      `Cache found (lookup-only) for "${result.matchedKey}" (${formatBytes(result.compressedBytes)}, ${matchKind} on ${result.matchedBranch || result.matchedScope}${sharedNote}).`,
    );
    return {
      hit: result.exactMatch,
      matchedKey: result.matchedKey,
      matchedScope: result.matchedScope,
      matchedViaPrToProtected: Boolean(result.matchedViaPrToProtected),
      source: "lookup",
    };
  }

  assert.equal(result.kind, "stream_hit", `unexpected restore result kind: ${result.kind}`);

  const workspace = resolveWorkspace(env);
  const homeDir = resolveHomeDir(env);
  const extractRoot = resolveExtractRoot(pathPatterns, workspace, homeDir);
  let streamedBytes = 0;
  try {
    ({ streamedBytes } = await extractArchiveStream({
      inputStream: result.stream,
      extractRoot,
      compression: result.compression,
    }));
  } catch (err) {
    if (err instanceof assert.AssertionError) throw err;
    emitOutputs({ hit: false });
    persistPostState({ skipSave: lookupOnly || failOnMiss });
    if (failOnMiss) {
      throw new Error(`@usejog/cache restore extraction failed: ${err.message}`);
    }
    warning(`@usejog/cache restore extraction failed (${err.message}); continuing without cache.`);
    return { hit: false, source: "none", reason: "extract_error" };
  }

  const elapsedMs = Math.max(1, Date.now() - startedAt);
  const bytes = streamedBytes || result.compressedBytes;
  emitOutputs({
    hit: result.exactMatch,
    matchedKey: result.matchedKey,
    matchedScope: result.matchedScope,
    source: result.source,
    sizeBytes: bytes,
  });
  persistPostState({ skipSave: lookupOnly, exactHit: result.exactMatch });

  const matchKind = result.exactMatch ? "exact match" : "prefix match";
  const sharedNote = result.matchedViaPrToProtected
    ? ", PR-to-protected"
    : result.viaShared
      ? ", shared cross-branch"
      : "";
  const speed = formatThroughput(bytes, elapsedMs);
  info(
    `Restored cache "${result.matchedKey}" from ${describeSource(result.source)} (${formatBytes(bytes)}, ${matchKind} on ${result.matchedBranch || result.matchedScope}${sharedNote}) in ${formatDuration(elapsedMs)}${speed ? ` (${speed})` : ""}.`,
  );

  return {
    hit: result.exactMatch,
    matchedKey: result.matchedKey,
    matchedScope: result.matchedScope,
    matchedViaPrToProtected: Boolean(result.matchedViaPrToProtected),
    source: result.source,
    bytes,
  };
}

if (isMainModule(import.meta.url)) {
  runRestore().catch((err) => {
    error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
