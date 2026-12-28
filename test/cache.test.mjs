import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { createArchiveStream, extractArchiveStream } from "../dist/archive.mjs";
import { requestRestore, requestSaveCheck } from "../dist/client.mjs";
import { globToRegExp, resolveCachePaths, resolveExtractRoot } from "../dist/paths.mjs";
import { runRestore } from "../dist/restore.mjs";
import {
  MAX_KEY_BYTES,
  MAX_RESTORE_KEYS,
  STATE_SKIP_SAVE,
  formatBytes,
  formatThroughput,
  info,
  resolveJogCacheEndpoint,
  validateCacheKey,
  validateRestoreKeys,
} from "../dist/runtime.mjs";
import { runSave } from "../dist/save.mjs";

function parseFileCommands(filePath) {
  const values = {};
  const counts = {};
  if (!fs.existsSync(filePath)) return { values, counts };
  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const sep = line.indexOf("<<");
    if (sep === -1) continue;
    const key = line.slice(0, sep);
    const delim = line.slice(sep + 2);
    const valLines = [];
    for (i += 1; i < lines.length && lines[i] !== delim; i += 1) {
      valLines.push(lines[i]);
    }
    values[key] = valLines.join("\n");
    counts[key] = (counts[key] || 0) + 1;
  }
  return { values, counts };
}

function readOutputs(filePath) {
  return parseFileCommands(filePath).values;
}

function stateToEnv(stateFile) {
  const out = {};
  for (const [k, v] of Object.entries(parseFileCommands(stateFile).values)) {
    out[`STATE_${k}`] = v;
  }
  return out;
}

function withTempDir(prefix, fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const cleanup = () => fs.rmSync(tmp, { recursive: true, force: true });
  try {
    const result = fn(tmp);
    if (result && typeof result.finally === "function") {
      return result.finally(cleanup);
    }
    cleanup();
    return result;
  } catch (err) {
    cleanup();
    throw err;
  }
}

async function withMockHostCache(fn) {
  const blobs = new Map();
  const state = {
    disabled: false,
    notConfigured: false,
    narrowed: false,
    narrowedRestore: false,
    notConfiguredOnSaveUpload: false,
    skippedLowerTiersForProtected: false,
    saveStatusOverride: null,
    transientRestoreFailures: 0,
    transientCheckFailures: 0,
    restoreErrorStatus: 0,
    nonCache200: false,
    earlySave413: false,
    oversizedCheckJson: false,
    totalRequests: 0,
    checkCalls: 0,
    saveCalls: 0,
    restoreCalls: 0,
    source: "host",
    visibilityClamp: "none",
    lastCheckShare: "",
    lastCheckShareWithProtected: false,
    lastSaveShare: "",
    lastSaveShareWithProtected: false,
    lastSaveHasShareWithProtectedHeader: false,
    lastRestoreCrossBranch: "",
    lastRestoreProtectedReadPr: "none",
    lastRestoreShareWithProtected: false,
  };

  const server = http.createServer(async (req, res) => {
    state.totalRequests += 1;
    if (req.headers["x-jog-runner"] !== "jog-test-runner") {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_runner" }));
      return;
    }
    if (state.disabled) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "blob_cache_disabled" }));
      return;
    }
    if (state.notConfigured) {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "blob_cache_not_configured" }));
      return;
    }

    if (req.url === "/jog-cache/v1/save/check") {
      state.checkCalls += 1;
      if (state.oversizedCheckJson) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(`{"pad":"${"a".repeat(1024 * 1024 + 64)}"}`);
        return;
      }
      if (state.transientCheckFailures > 0) {
        state.transientCheckFailures -= 1;
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unavailable" }));
        return;
      }
      if (state.narrowed) {
        res.writeHead(403, { "Content-Type": "application/json", "Jog-Narrowed": "refused" });
        res.end(JSON.stringify({ error: "narrowed" }));
        return;
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!["branch", "shared", "private"].includes(body.share)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_share" }));
        return;
      }
      state.lastCheckShare = body.share;
      state.lastCheckShareWithProtected = Boolean(body.share_with_protected);
      res.writeHead(200, { "Content-Type": "application/json" });
      if (state.saveStatusOverride === "in_progress_check") {
        res.end(JSON.stringify({ status: "in_progress", lease_expires_at_secs: 9999999999 }));
      } else if (blobs.has(body.key)) {
        res.end(JSON.stringify({ status: "already_exists", entry_id: "01" }));
      } else {
        res.end(
          JSON.stringify({
            status: "available",
            effective_visibility: body.share,
            clamp: state.visibilityClamp,
            repo_bytes: 0,
            repo_max_bytes: 10 * 1024 * 1024,
            org_bytes: 0,
            org_max_bytes: 50 * 1024 * 1024,
          }),
        );
      }
      return;
    }

    if (req.url === "/jog-cache/v1/save") {
      state.saveCalls += 1;
      if (state.notConfiguredOnSaveUpload) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "blob_cache_not_configured" }));
        return;
      }
      if (state.earlySave413) {
        res.writeHead(413, { "Content-Type": "application/json", Connection: "close" });
        res.end(JSON.stringify({ error: "entry_too_large" }));
        return;
      }
      if (state.narrowed) {
        res.writeHead(403, { "Content-Type": "application/json", "Jog-Narrowed": "refused" });
        res.end(JSON.stringify({ error: "narrowed" }));
        return;
      }
      let key = String(req.headers["x-jog-cache-key"]);
      if (String(req.headers["x-jog-cache-key-encoding"] || "").toLowerCase() === "percent") {
        key = decodeURIComponent(key);
      }
      const share = String(req.headers["x-jog-cache-share"] || "branch");
      if (!["branch", "shared", "private"].includes(share)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_share" }));
        return;
      }
      state.lastSaveShare = share;
      state.lastSaveHasShareWithProtectedHeader = req.headers["x-jog-cache-share-with-protected"] !== undefined;
      const shareWithProtected = String(req.headers["x-jog-cache-share-with-protected"] || "").toLowerCase() === "true";
      state.lastSaveShareWithProtected = shareWithProtected;
      const compression = String(req.headers["x-jog-cache-compression"] || "none");
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const data = Buffer.concat(chunks);

      if (state.saveStatusOverride === "exceeds_repo_limit") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "exceeds_repo_limit", entry_bytes: data.length, repo_max_bytes: 100 }));
        return;
      }
      if (state.saveStatusOverride === "pending_missing") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "pending_missing" }));
        return;
      }

      blobs.set(key, {
        data,
        compression,
        scope: "refs/heads/feature-x",
        branch: "feature-x",
        viaShared: share === "shared",
        allowProtectedRead: shareWithProtected,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "committed",
          entry_id: "0102030405060708090a0b0c0d0e0f10",
          blob_id: "1112131415161718191a1b1c1d1e1f20",
          compressed_bytes: data.length,
          evicted_entries: 0,
          repo_bytes: data.length,
          repo_max_bytes: 10 * 1024 * 1024,
          org_bytes: data.length,
          org_max_bytes: 50 * 1024 * 1024,
          visibility:
            state.visibilityClamp === "none" || state.visibilityClamp === "protected_share_disabled_by_policy"
              ? share
              : "branch",
          allow_protected_read:
            (state.visibilityClamp === "none" || state.visibilityClamp === "cross_branch_disabled_by_policy") &&
            shareWithProtected,
          visibility_clamp: state.visibilityClamp,
        }),
      );
      return;
    }

    if (req.url === "/jog-cache/v1/restore") {
      state.restoreCalls += 1;
      if (state.narrowedRestore) {
        res.writeHead(403, { "Content-Type": "application/json", "Jog-Narrowed": "refused" });
        res.end(JSON.stringify({ error: "narrowed" }));
        return;
      }
      if (state.restoreErrorStatus > 0) {
        res.writeHead(state.restoreErrorStatus, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "server_error", message: "boom" }));
        return;
      }
      if (state.transientRestoreFailures > 0) {
        state.transientRestoreFailures -= 1;
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "metadata_unavailable" }));
        return;
      }
      if (state.nonCache200) {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("<html>not jog cache</html>");
        return;
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!["exact", "all", "none"].includes(body.cross_branch)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_cross_branch" }));
        return;
      }
      if (!["none", "exact", "all"].includes(body.protected_read_pr || "none")) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_protected_read_pr" }));
        return;
      }
      state.lastRestoreCrossBranch = body.cross_branch;
      state.lastRestoreProtectedReadPr = body.protected_read_pr || "none";
      state.lastRestoreShareWithProtected = Boolean(body.share_with_protected);

      let matchedKey = null;
      let isExact = false;
      if (blobs.has(body.key)) {
        matchedKey = body.key;
        isExact = true;
      } else {
        for (const prefix of body.restore_keys || []) {
          for (const k of blobs.keys()) {
            if (k.startsWith(prefix)) {
              matchedKey = k;
              isExact = false;
              break;
            }
          }
          if (matchedKey) break;
        }
      }

      if (!matchedKey) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            hit: false,
            skipped_lower_tiers_for_protected: state.skippedLowerTiersForProtected,
          }),
        );
        return;
      }

      const item = blobs.get(matchedKey);
      if (body.lookup_only) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            hit: true,
            matched_key: matchedKey,
            matched_scope: item.scope,
            matched_branch: item.branch,
            is_exact: isExact,
            matched_via_shared: item.viaShared,
            matched_via_pr_to_protected: Boolean(item.allowProtectedRead && body.protected_read_pr && body.protected_read_pr !== "none"),
            compression: item.compression,
            compressed_bytes: item.data.length,
            source: "lookup",
          }),
        );
        return;
      }

      const isAscii = /^[\x20-\x7e]*$/.test(matchedKey);
      const respHeaders = {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(item.data.length),
        "X-Jog-Cache-Hit": "true",
        "X-Jog-Cache-Key": isAscii ? matchedKey : encodeURIComponent(matchedKey),
        "X-Jog-Cache-Scope": item.scope,
        "X-Jog-Cache-Branch": item.branch,
        "X-Jog-Cache-Exact": String(isExact),
        "X-Jog-Cache-Shared": String(item.viaShared),
        "X-Jog-Cache-Pr-To-Protected": String(Boolean(item.allowProtectedRead && body.protected_read_pr && body.protected_read_pr !== "none")),
        "X-Jog-Cache-Compression": item.compression,
        "X-Jog-Cache-Source": state.source,
      };
      if (!isAscii) {
        respHeaders["X-Jog-Cache-Key-Encoding"] = "percent";
      }
      res.writeHead(200, respHeaders);
      res.end(item.data);
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn({ origin, state, blobs });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("round-trip save and restore preserves files, exec mode, !exclusions, and unique state keys", async () => {
  await withTempDir("jog-roundtrip-", async (tmp) => {
    await withMockHostCache(async ({ origin, state }) => {
      const ws1 = path.join(tmp, "ws1");
      const ws2 = path.join(tmp, "ws2");
      fs.mkdirSync(path.join(ws1, "build", "bin"), { recursive: true });
      fs.mkdirSync(path.join(ws1, "build", "tmp"), { recursive: true });
      fs.mkdirSync(ws2, { recursive: true });

      fs.writeFileSync(path.join(ws1, "build", "artifact.txt"), "hello jog cache!\n");
      const toolPath = path.join(ws1, "build", "bin", "run.sh");
      fs.writeFileSync(toolPath, "#!/bin/sh\necho ok\n");
      fs.chmodSync(toolPath, 0o755);
      fs.writeFileSync(path.join(ws1, "build", "tmp", "scratch.log"), "excluded");

      const out1File = path.join(tmp, "out1.txt");
      const state1File = path.join(tmp, "state1.txt");
      const env1 = {
        GITHUB_WORKSPACE: ws1,
        GITHUB_OUTPUT: out1File,
        GITHUB_STATE: state1File,
        JOG_CACHE_URL: `${origin}/`,
        RUNNER_NAME: "jog-test-runner",
        INPUT_PATH: "build\n!build/tmp",
        INPUT_KEY: "rust-linux-hash1",
        "INPUT_RESTORE-KEYS": "rust-linux-",
        INPUT_SHARE: "pr",
        "INPUT_CROSS-BRANCH": "exact",
        INPUT_COMPRESSION: "zstd",
      };

      const miss = await runRestore(env1);
      assert.equal(miss.hit, false);
      assert.equal(readOutputs(out1File)["cache-hit"], "false");
      assert.equal(readOutputs(out1File)["cache-source"], "none");
      for (const [k, count] of Object.entries(parseFileCommands(state1File).counts)) {
        assert.equal(count, 1, `GITHUB_STATE key ${k} must be written once`);
      }

      const saveRes = await runSave({ ...env1, ...stateToEnv(state1File) });
      assert.equal(saveRes.saved, true);
      assert.equal(state.saveCalls, 1);

      const out2File = path.join(tmp, "out2.txt");
      const state2File = path.join(tmp, "state2.txt");
      const env2 = { ...env1, GITHUB_WORKSPACE: ws2, GITHUB_OUTPUT: out2File, GITHUB_STATE: state2File };
      const hit = await runRestore(env2);
      assert.equal(hit.hit, true);
      assert.equal(hit.matchedKey, "rust-linux-hash1");
      assert.equal(hit.source, "host");

      const out2 = readOutputs(out2File);
      assert.equal(out2["cache-hit"], "true");
      assert.equal(out2["cache-primary-key"], "rust-linux-hash1");
      assert.equal(out2["cache-matched-key"], "rust-linux-hash1");
      assert.equal(out2["cache-matched-scope"], "refs/heads/feature-x");
      assert.ok(Number(out2["cache-size-bytes"]) > 0);
      assert.equal(fs.readFileSync(path.join(ws2, "build", "artifact.txt"), "utf8"), "hello jog cache!\n");
      assert.equal(fs.existsSync(path.join(ws2, "build", "tmp", "scratch.log")), false);
      assert.notEqual(fs.statSync(path.join(ws2, "build", "bin", "run.sh")).mode & 0o111, 0);

      for (const [k, count] of Object.entries(parseFileCommands(state2File).counts)) {
        assert.equal(count, 1, `GITHUB_STATE key ${k} must be written once on hit`);
      }

      // Post-step save after exact hit skips without calling the host.
      const skippedSave = await runSave({ ...env2, ...stateToEnv(state2File) });
      assert.equal(skippedSave.saved, false);
      assert.equal(skippedSave.reason, "exact_hit");
      assert.equal(state.saveCalls, 1);
    });
  });
});

test("archives record root mode so restores ignore mismatched path patterns and legacy archives still restore", async () => {
  await withTempDir("jog-root-provenance-", async (tmp) => {
    await withMockHostCache(async ({ origin, blobs }) => {
      const base = fs.realpathSync(tmp);
      const fakeHome = path.join(base, "home");
      fs.mkdirSync(path.join(fakeHome, ".cache"), { recursive: true });
      fs.writeFileSync(path.join(fakeHome, ".cache", "data.txt"), "external-data");
      const wsA = path.join(base, "ws-a");
      fs.mkdirSync(path.join(wsA, "build"), { recursive: true });
      fs.writeFileSync(path.join(wsA, "build", "tool.txt"), "mixed-v1");

      const baseEnv = {
        JOG_CACHE_URL: origin,
        RUNNER_NAME: "jog-test-runner",
      };

      // 1. Mixed workspace + external path archives with filesystem root mode.
      const saveMixed = await runSave({
        ...baseEnv,
        HOME: fakeHome,
        GITHUB_WORKSPACE: wsA,
        GITHUB_OUTPUT: path.join(tmp, "mixed-save.out"),
        INPUT_PATH: "build\n~/.cache",
        INPUT_KEY: "mixed-root-key",
        INPUT_COMPRESSION: "none",
      });
      assert.equal(saveMixed.saved, true);
      assert.equal(blobs.has("mixed-root-key"), true);

      // Restore with only the workspace pattern: the recorded filesystem root still
      // extracts both members at their original absolute paths instead of nesting
      // them under the checkout directory.
      fs.rmSync(path.join(wsA, "build"), { recursive: true, force: true });
      fs.rmSync(path.join(fakeHome, ".cache"), { recursive: true, force: true });
      const restoredMixed = await runRestore({
        ...baseEnv,
        HOME: fakeHome,
        GITHUB_WORKSPACE: wsA,
        GITHUB_OUTPUT: path.join(tmp, "mixed-restore.out"),
        GITHUB_STATE: path.join(tmp, "mixed-restore.state"),
        INPUT_PATH: "build",
        INPUT_KEY: "mixed-root-key",
      });
      assert.equal(restoredMixed.hit, true);
      assert.equal(fs.readFileSync(path.join(wsA, "build", "tool.txt"), "utf8"), "mixed-v1");
      assert.equal(fs.readFileSync(path.join(fakeHome, ".cache", "data.txt"), "utf8"), "external-data");
      assert.equal(fs.existsSync(path.join(wsA, path.relative(path.sep, wsA))), false);

      // 2. An absent optional external path no longer forces root-relative storage:
      // workspace entries stay portable across checkout directories and restores
      // honor the recorded workspace root even when the restore path patterns
      // include the absent external path.
      const wsSource = path.join(base, "checkout-a");
      const wsDest = path.join(base, "checkout-b");
      fs.mkdirSync(path.join(wsSource, "build"), { recursive: true });
      fs.mkdirSync(wsDest, { recursive: true });
      fs.writeFileSync(path.join(wsSource, "build", "app.txt"), "portable");
      const savedPortable = await runSave({
        ...baseEnv,
        HOME: fakeHome,
        GITHUB_WORKSPACE: wsSource,
        GITHUB_OUTPUT: path.join(tmp, "portable-save.out"),
        INPUT_PATH: "build\n~/.optional-missing",
        INPUT_KEY: "portable-root-key",
        INPUT_COMPRESSION: "none",
      });
      assert.equal(savedPortable.saved, true);

      fs.rmSync(wsSource, { recursive: true, force: true });
      const restoredPortable = await runRestore({
        ...baseEnv,
        HOME: fakeHome,
        GITHUB_WORKSPACE: wsDest,
        GITHUB_OUTPUT: path.join(tmp, "portable-restore.out"),
        GITHUB_STATE: path.join(tmp, "portable-restore.state"),
        INPUT_PATH: "build\n~/.optional-missing",
        INPUT_KEY: "portable-root-key",
      });
      assert.equal(restoredPortable.hit, true);
      assert.equal(fs.readFileSync(path.join(wsDest, "build", "app.txt"), "utf8"), "portable");
      assert.equal(fs.existsSync(wsSource), false);

      // 3. Headerless legacy archives still use the old request-pattern heuristic.
      const legacySource = path.join(base, "legacy-src");
      const legacyDest = path.join(base, "legacy-dst");
      fs.mkdirSync(path.join(legacySource, "target"), { recursive: true });
      fs.mkdirSync(legacyDest, { recursive: true });
      fs.writeFileSync(path.join(legacySource, "target", "old.txt"), "legacy");
      const legacyArchive = createArchiveStream({
        rootDir: legacySource,
        relativePaths: ["target"],
        compression: "none",
      });
      const legacyChunks = [];
      for await (const chunk of legacyArchive.stream) legacyChunks.push(chunk);
      await legacyArchive.done;
      blobs.set("legacy-root-key", {
        data: Buffer.concat(legacyChunks),
        compression: "none",
        scope: "refs/heads/feature-x",
        branch: "feature-x",
        viaShared: false,
      });
      const restoredLegacy = await runRestore({
        ...baseEnv,
        HOME: fakeHome,
        GITHUB_WORKSPACE: legacyDest,
        GITHUB_OUTPUT: path.join(tmp, "legacy-restore.out"),
        GITHUB_STATE: path.join(tmp, "legacy-restore.state"),
        INPUT_PATH: "target",
        INPUT_KEY: "legacy-root-key",
      });
      assert.equal(restoredLegacy.hit, true);
      assert.equal(fs.readFileSync(path.join(legacyDest, "target", "old.txt"), "utf8"), "legacy");

      // 4. Unknown header versions fail cleanly without extracting.
      const rootedArchive = createArchiveStream({
        rootDir: legacySource,
        rootMode: "workspace",
        relativePaths: ["target"],
        compression: "none",
      });
      const rootedChunks = [];
      for await (const chunk of rootedArchive.stream) rootedChunks.push(chunk);
      await rootedArchive.done;
      const badHeader = Buffer.concat(rootedChunks);
      badHeader[9] = 2;
      blobs.set("bad-header-key", {
        data: badHeader,
        compression: "none",
        scope: "refs/heads/feature-x",
        branch: "feature-x",
        viaShared: false,
      });
      const badDest = path.join(base, "bad-header-dest");
      fs.mkdirSync(badDest, { recursive: true });
      const badOut = path.join(tmp, "bad-header.out");
      const badRes = await runRestore({
        ...baseEnv,
        HOME: fakeHome,
        GITHUB_WORKSPACE: badDest,
        GITHUB_OUTPUT: badOut,
        GITHUB_STATE: path.join(tmp, "bad-header.state"),
        INPUT_PATH: "target",
        INPUT_KEY: "bad-header-key",
      });
      assert.equal(badRes.hit, false);
      assert.equal(badRes.reason, "extract_error");
      assert.equal(readOutputs(badOut)["cache-hit"], "false");
      assert.equal(fs.existsSync(path.join(badDest, "target")), false);
    });
  });
});

test("prefix restore-keys match succeeds with fail-on-cache-miss and lookup-only skips extraction and save", async () => {
  await withTempDir("jog-prefix-lookup-", async (tmp) => {
    await withMockHostCache(async ({ origin }) => {
      const wsSave = path.join(tmp, "save");
      fs.mkdirSync(wsSave, { recursive: true });
      fs.writeFileSync(path.join(wsSave, "artifact.txt"), "v1");

      const baseEnv = {
        GITHUB_WORKSPACE: wsSave,
        JOG_CACHE_URL: origin,
        RUNNER_NAME: "jog-test-runner",
        INPUT_PATH: "artifact.txt",
        INPUT_KEY: "cargo-linux-v1",
      };
      assert.equal((await runSave({ ...baseEnv, GITHUB_OUTPUT: path.join(tmp, "save.out") })).saved, true);

      // Prefix match sets cache-hit=false, restores bytes, and succeeds under fail-on-cache-miss.
      const wsPrefix = path.join(tmp, "prefix");
      fs.mkdirSync(wsPrefix, { recursive: true });
      const prefixOut = path.join(tmp, "prefix.out");
      const prefixRes = await runRestore({
        ...baseEnv,
        GITHUB_WORKSPACE: wsPrefix,
        GITHUB_OUTPUT: prefixOut,
        GITHUB_STATE: path.join(tmp, "prefix.state"),
        INPUT_KEY: "cargo-linux-v2",
        "INPUT_RESTORE-KEYS": "cargo-linux-",
        "INPUT_FAIL-ON-CACHE-MISS": "true",
      });
      assert.equal(prefixRes.hit, false);
      assert.equal(prefixRes.matchedKey, "cargo-linux-v1");
      assert.equal(readOutputs(prefixOut)["cache-hit"], "false");
      assert.equal(readOutputs(prefixOut)["cache-matched-key"], "cargo-linux-v1");
      assert.equal(fs.readFileSync(path.join(wsPrefix, "artifact.txt"), "utf8"), "v1");

      // Lookup-only does not extract files and marks STATE_SKIP_SAVE=true.
      const wsLookup = path.join(tmp, "lookup");
      fs.mkdirSync(wsLookup, { recursive: true });
      const lookupState = path.join(tmp, "lookup.state");
      const lookupRes = await runRestore({
        ...baseEnv,
        GITHUB_WORKSPACE: wsLookup,
        GITHUB_OUTPUT: path.join(tmp, "lookup.out"),
        GITHUB_STATE: lookupState,
        "INPUT_LOOKUP-ONLY": "true",
      });
      assert.equal(lookupRes.hit, true);
      assert.equal(lookupRes.source, "lookup");
      assert.equal(fs.existsSync(path.join(wsLookup, "artifact.txt")), false);
      assert.equal(parseFileCommands(lookupState).values[STATE_SKIP_SAVE], "true");
    });
  });
});

test("zstd-fast, none compression, dash-prefixed filenames, and UTF-8 keys round-trip safely", async () => {
  await withTempDir("jog-codecs-utf8-", async (tmp) => {
    await withMockHostCache(async ({ origin }) => {
      const wsSave = path.join(tmp, "save");
      fs.mkdirSync(wsSave, { recursive: true });
      fs.writeFileSync(path.join(wsSave, "-dash-file.txt"), "dash payload");
      fs.writeFileSync(path.join(wsSave, "normal.txt"), "normal payload");

      for (const [compression, key] of [
        ["zstd-fast", "codec-zstd-fast"],
        ["none", "cargo-日本語-café-v1"],
      ]) {
        const saved = await runSave({
          GITHUB_WORKSPACE: wsSave,
          GITHUB_OUTPUT: path.join(tmp, `save-${compression}.out`),
          JOG_CACHE_URL: origin,
          RUNNER_NAME: "jog-test-runner",
          INPUT_PATH: "-dash-file.txt\nnormal.txt",
          INPUT_KEY: key,
          INPUT_COMPRESSION: compression,
        });
        assert.equal(saved.saved, true);

        const wsRestore = path.join(tmp, `restore-${compression}`);
        fs.mkdirSync(wsRestore, { recursive: true });
        const restored = await runRestore({
          GITHUB_WORKSPACE: wsRestore,
          GITHUB_OUTPUT: path.join(tmp, `restore-${compression}.out`),
          GITHUB_STATE: path.join(tmp, `restore-${compression}.state`),
          JOG_CACHE_URL: origin,
          RUNNER_NAME: "jog-test-runner",
          INPUT_PATH: "-dash-file.txt\nnormal.txt",
          INPUT_KEY: key,
        });
        assert.equal(restored.hit, true);
        assert.equal(restored.matchedKey, key);
        assert.equal(fs.readFileSync(path.join(wsRestore, "-dash-file.txt"), "utf8"), "dash payload");
        assert.equal(fs.readFileSync(path.join(wsRestore, "normal.txt"), "utf8"), "normal payload");
      }
    });
  });
});

test("org disabled, not_configured (zero retries), narrowed restore/save, and save-always gating", async () => {
  await withTempDir("jog-guards-", async (tmp) => {
    await withMockHostCache(async ({ origin, state }) => {
      fs.writeFileSync(path.join(tmp, "file.txt"), "data");
      const baseEnv = {
        GITHUB_WORKSPACE: tmp,
        GITHUB_OUTPUT: path.join(tmp, "out.txt"),
        GITHUB_STATE: path.join(tmp, "state.txt"),
        JOG_CACHE_URL: origin,
        RUNNER_NAME: "jog-test-runner",
        INPUT_PATH: "file.txt",
        INPUT_KEY: "k1",
      };

      // Org disabled -> graceful miss & skip save with zero retries.
      state.disabled = true;
      const beforeDisabled = state.totalRequests;
      assert.equal((await runRestore(baseEnv)).reason, "disabled");
      assert.equal((await runSave(baseEnv)).reason, "disabled");
      assert.equal(state.totalRequests - beforeDisabled, 2);

      // Failed or cancelled jobs skip save unless save-always=true.
      assert.equal((await runSave({ ...baseEnv, "INPUT_JOB-STATUS": "failure" })).reason, "job_failed");
      assert.equal((await runSave({ ...baseEnv, "INPUT_JOB-STATUS": "cancelled" })).reason, "job_failed");
      assert.equal(
        (await runSave({ ...baseEnv, "INPUT_JOB-STATUS": "failure", "INPUT_SAVE-ALWAYS": "true" })).reason,
        "disabled",
      );

      // not_configured -> graceful skip on restore, save/check, and save upload with zero retries.
      state.disabled = false;
      state.notConfigured = true;
      const beforeNotCfg = state.totalRequests;
      assert.equal((await runRestore(baseEnv)).reason, "not_configured");
      assert.equal((await runSave(baseEnv)).reason, "not_configured");
      assert.equal(state.totalRequests - beforeNotCfg, 2);
      state.notConfigured = false;

      state.notConfiguredOnSaveUpload = true;
      assert.equal((await runSave(baseEnv)).reason, "not_configured");
      state.notConfiguredOnSaveUpload = false;

      // Narrowed save skips cleanly; narrowed restore skips save and warns (or throws on fail-on-cache-miss).
      state.narrowed = true;
      assert.equal((await runSave(baseEnv)).reason, "narrowed");
      state.narrowed = false;

      state.narrowedRestore = true;
      const narState = path.join(tmp, "nar.state");
      const narRes = await runRestore({ ...baseEnv, GITHUB_STATE: narState });
      assert.equal(narRes.hit, false);
      assert.equal(narRes.reason, "narrowed");
      assert.equal(parseFileCommands(narState).values[STATE_SKIP_SAVE], "true");
      await assert.rejects(
        () => runRestore({ ...baseEnv, "INPUT_FAIL-ON-CACHE-MISS": "true" }),
        /restore refused for narrowed job/,
      );
      state.narrowedRestore = false;

      // Non-Jog runner degrades gracefully on restore and save.
      const nonJogEnv = {
        GITHUB_WORKSPACE: tmp,
        GITHUB_OUTPUT: path.join(tmp, "nj.out"),
        GITHUB_STATE: path.join(tmp, "nj.state"),
        INPUT_PATH: "file.txt",
        INPUT_KEY: "k1",
      };
      assert.equal((await runRestore(nonJogEnv)).reason, "no_endpoint");
      assert.equal((await runSave(nonJogEnv)).reason, "no_endpoint");
    });
  });
});

test("save statuses: already_exists, in_progress, exceeds_repo_limit, pending_missing, visibility clamp, no_paths", async () => {
  await withTempDir("jog-save-statuses-", async (tmp) => {
    await withMockHostCache(async ({ origin, state }) => {
      fs.writeFileSync(path.join(tmp, "file.txt"), "data");
      const baseEnv = {
        GITHUB_WORKSPACE: tmp,
        GITHUB_OUTPUT: path.join(tmp, "out.txt"),
        JOG_CACHE_URL: origin,
        RUNNER_NAME: "jog-test-runner",
        INPUT_PATH: "file.txt",
        INPUT_KEY: "k1",
      };

      state.saveStatusOverride = "in_progress_check";
      assert.equal((await runSave(baseEnv)).reason, "in_progress");
      state.saveStatusOverride = "exceeds_repo_limit";
      assert.equal((await runSave(baseEnv)).reason, "exceeds_repo_limit");
      state.saveStatusOverride = "pending_missing";
      assert.equal((await runSave(baseEnv)).reason, "pending_missing");
      state.saveStatusOverride = null;

      assert.equal((await runSave({ ...baseEnv, INPUT_PATH: "missing-path" })).reason, "no_paths");

      state.visibilityClamp = "untrusted_run_clamped";
      const clamped = await runSave({ ...baseEnv, INPUT_KEY: "k-clamped", INPUT_SHARE: "pr" });
      assert.equal(clamped.saved, true);
      assert.equal(clamped.share, "branch");
      assert.equal(clamped.visibilityClamp, "untrusted_run_clamped");
      state.visibilityClamp = "none";

      // Re-saving same key hits already_exists on pre-check.
      assert.equal((await runSave({ ...baseEnv, INPUT_KEY: "k-clamped" })).reason, "already_exists");
    });
  });
});

test("input validation and fail-on-cache-miss prevent save-always post-save", async () => {
  await withTempDir("jog-fail-skip-save-", async (tmp) => {
    await withMockHostCache(async ({ origin, state, blobs }) => {
      fs.writeFileSync(path.join(tmp, "file.txt"), "data");
      const baseEnv = {
        GITHUB_WORKSPACE: tmp,
        GITHUB_OUTPUT: path.join(tmp, "out.txt"),
        JOG_CACHE_URL: origin,
        RUNNER_NAME: "jog-test-runner",
        INPUT_PATH: "file.txt",
        INPUT_KEY: "missing-key",
        "INPUT_SAVE-ALWAYS": "true",
      };

      // 1. Validation error sets STATE_SKIP_SAVE=true.
      const badState = path.join(tmp, "bad.state");
      await assert.rejects(
        () => runRestore({ ...baseEnv, GITHUB_STATE: badState, INPUT_SHARE: "public-world" }),
        /Invalid input 'share'/,
      );
      assert.equal(parseFileCommands(badState).values[STATE_SKIP_SAVE], "true");
      assert.equal(
        (await runSave({ ...baseEnv, "INPUT_JOB-STATUS": "failure", ...stateToEnv(badState) })).reason,
        "skipped",
      );

      await assert.rejects(
        () => runRestore({ ...baseEnv, "INPUT_SAVE-ALWAYS": "maybe" }),
        /Input 'save-always' must be 'true' or 'false'/,
      );

      // 2. fail-on-cache-miss on miss, server error, and extract error all set STATE_SKIP_SAVE=true.
      const missState = path.join(tmp, "miss.state");
      state.skippedLowerTiersForProtected = true;
      await assert.rejects(
        () => runRestore({ ...baseEnv, GITHUB_STATE: missState, "INPUT_FAIL-ON-CACHE-MISS": "true" }),
        /Cache not found/,
      );
      state.skippedLowerTiersForProtected = false;
      assert.equal(parseFileCommands(missState).values[STATE_SKIP_SAVE], "true");
      assert.equal(
        (await runSave({ ...baseEnv, "INPUT_JOB-STATUS": "failure", ...stateToEnv(missState) })).reason,
        "skipped",
      );

      const errState = path.join(tmp, "err.state");
      state.restoreErrorStatus = 500;
      await assert.rejects(
        () => runRestore({ ...baseEnv, GITHUB_STATE: errState, "INPUT_FAIL-ON-CACHE-MISS": "true" }),
        /restore failed/,
      );
      state.restoreErrorStatus = 0;
      assert.equal(parseFileCommands(errState).values[STATE_SKIP_SAVE], "true");

      const extractState = path.join(tmp, "extract.state");
      blobs.set("corrupt-key", {
        data: Buffer.from("not-valid-zstd"),
        compression: "zstd",
        scope: "refs/heads/main",
        branch: "main",
        viaShared: false,
      });
      await assert.rejects(
        () =>
          runRestore({
            ...baseEnv,
            GITHUB_STATE: extractState,
            INPUT_KEY: "corrupt-key",
            "INPUT_FAIL-ON-CACHE-MISS": "true",
          }),
        /restore extraction failed/,
      );
      assert.equal(parseFileCommands(extractState).values[STATE_SKIP_SAVE], "true");
      assert.equal(
        (await runSave({ ...baseEnv, "INPUT_JOB-STATUS": "failure", ...stateToEnv(extractState) })).reason,
        "skipped",
      );
    });
  });
});

test("key validation, restore-key limits, command injection safety, and throughput formatting", () => {
  validateCacheKey("cargo-linux-abc123");
  validateCacheKey("a".repeat(MAX_KEY_BYTES));
  validateCacheKey("日".repeat(170)); // 510 UTF-8 bytes

  assert.throws(() => validateCacheKey(""), /must not be empty/);
  assert.throws(() => validateCacheKey("a".repeat(MAX_KEY_BYTES + 1)), /exceeding the 512-byte limit/);
  assert.throws(() => validateCacheKey("日".repeat(171)), /exceeding the 512-byte limit/);
  assert.throws(() => validateCacheKey("bad,key"), /commas or ASCII control/);
  assert.throws(() => validateCacheKey("bad\n::error::inject"), /commas or ASCII control/);
  assert.throws(() => validateCacheKey("bad\rkey"), /commas or ASCII control/);
  assert.throws(() => validateCacheKey("bad\x00key"), /commas or ASCII control/);

  validateRestoreKeys(Array.from({ length: MAX_RESTORE_KEYS }, (_, i) => `k-${i}`));
  assert.throws(
    () => validateRestoreKeys(Array.from({ length: MAX_RESTORE_KEYS + 1 }, (_, i) => `k-${i}`)),
    /exceeding the limit of 16/,
  );

  let captured = "";
  const origWrite = process.stdout.write;
  process.stdout.write = (chunk) => {
    captured += String(chunk);
    return true;
  };
  try {
    info("Restored key\n::error::injected\r\n::add-mask::secret");
  } finally {
    process.stdout.write = origWrite;
  }
  assert.equal(captured.trimEnd().includes("\n"), false);
  assert.equal(captured.trimEnd().includes("\r"), false);

  assert.equal(formatBytes(512.7), "513 B");
  assert.equal(formatThroughput(512, 1001), "511 B/s");
});

test("globToRegExp handles foo**/bar boundary without matching foobar", () => {
  const re = globToRegExp("/ws/foo**/bar");
  assert.equal(re.test("/ws/foobar"), false, "foo**/bar must require a slash before bar");
  assert.equal(re.test("/ws/foo/bar"), true);
  assert.equal(re.test("/ws/foo1/bar"), true);
  assert.equal(re.test("/ws/foo1/sub/bar"), true);

  const slashBounded = globToRegExp("/ws/**/bar");
  assert.equal(slashBounded.test("/ws/bar"), true);
  assert.equal(slashBounded.test("/ws/a/b/bar"), true);
  assert.equal(slashBounded.test("/ws/xbar"), false);

  const relDouble = globToRegExp("**/bar");
  assert.equal(relDouble.test("bar"), true);
  assert.equal(relDouble.test("a/bar"), true);
});

test("resolveCachePaths handles globs, trailing slashes, ordered re-inclusions, sibling pruning, and env.HOME", () => {
  withTempDir("jog-paths-rules-", (tmp) => {
    const ws = path.join(tmp, "ws");
    const fakeHome = path.join(tmp, "home");
    fs.mkdirSync(path.join(ws, "pkg", "a"), { recursive: true });
    fs.mkdirSync(path.join(ws, "pkg", "b"), { recursive: true });
    fs.mkdirSync(path.join(ws, "pkg", "keep-whole", "deep"), { recursive: true });
    fs.mkdirSync(path.join(ws, "a", "child"), { recursive: true });
    fs.mkdirSync(path.join(ws, "a-b"), { recursive: true });
    fs.writeFileSync(path.join(ws, "pkg", "a", "keep.o"), "12345");
    fs.writeFileSync(path.join(ws, "pkg", "a", "drop.tmp"), "99999");
    fs.writeFileSync(path.join(ws, "pkg", "b", "keep.o"), "67890");
    fs.writeFileSync(path.join(ws, "pkg", "keep-whole", "deep", "nested.bin"), "abc");
    fs.writeFileSync(path.join(ws, "a", "child", "f.txt"), "1");
    fs.writeFileSync(path.join(ws, "a-b", "g.txt"), "2");

    assert.deepEqual(resolveCachePaths(["pkg/**/*.o", "!pkg/b/**"], ws, fakeHome).relativePaths, [
      path.join("pkg", "a", "keep.o"),
    ]);
    assert.deepEqual(resolveCachePaths(["pkg/**/*.o", "!pkg/**/b"], ws, fakeHome).relativePaths, [
      path.join("pkg", "a", "keep.o"),
    ]);
    assert.deepEqual(resolveCachePaths(["pkg", "!pkg/b", "pkg/b/keep.o"], ws, fakeHome).relativePaths, [
      path.join("pkg", "a"),
      path.join("pkg", "b", "keep.o"),
      path.join("pkg", "keep-whole"),
    ]);
    assert.deepEqual(
      resolveCachePaths([`${path.join(ws, "pkg")}/`, `!${path.join(ws, "pkg", "b")}/`], ws, fakeHome).relativePaths,
      [path.join("pkg", "a"), path.join("pkg", "keep-whole")],
    );
    assert.deepEqual(resolveCachePaths(["pkg/*/keep.o"], ws, fakeHome).relativePaths, [
      path.join("pkg", "a", "keep.o"),
      path.join("pkg", "b", "keep.o"),
    ]);
    assert.deepEqual(resolveCachePaths(["a", "a-b", "a/child"], ws, fakeHome).relativePaths, ["a", "a-b"]);

    // Absent optional external paths must not force workspace paths into root-relative storage.
    const mixedPatterns = ["a", "~/.absent-cargo"];
    const mixedRes = resolveCachePaths(mixedPatterns, ws, fakeHome);
    assert.equal(mixedRes.rootDir, ws);
    assert.equal(mixedRes.rootMode, "workspace");
    assert.deepEqual(mixedRes.relativePaths, ["a"]);
    // Legacy fallback used for headerless archives still derives its root from the request patterns.
    assert.equal(resolveExtractRoot(mixedPatterns, ws, fakeHome), path.sep);

    // Existing home path expands under env.HOME and switches to root-relative storage.
    fs.mkdirSync(path.join(fakeHome, ".cargo"), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, ".cargo", "config.toml"), "[net]\n");
    const homeRes = resolveCachePaths(["~/.cargo"], ws, fakeHome);
    assert.equal(homeRes.rootDir, path.sep);
    assert.equal(homeRes.rootMode, "filesystem");
    assert.deepEqual(homeRes.relativePaths, [path.relative(path.sep, path.join(fakeHome, ".cargo"))]);

    const mixedExisting = resolveCachePaths(["a", "~/.cargo"], ws, fakeHome);
    assert.equal(mixedExisting.rootDir, path.sep);
    assert.equal(mixedExisting.rootMode, "filesystem");
  });
});

test("resolveCachePaths preserves subdirectories whole for single-segment !target/*.tmp exclusions", () => {
  withTempDir("jog-paths-shallow-ex-", (tmp) => {
    const ws = path.join(tmp, "ws");
    fs.mkdirSync(path.join(ws, "target", "debug", "deps", "nested"), { recursive: true });
    fs.mkdirSync(path.join(ws, "target", "release"), { recursive: true });
    fs.writeFileSync(path.join(ws, "target", "scratch.tmp"), "drop");
    fs.writeFileSync(path.join(ws, "target", "keep.txt"), "keep");
    fs.writeFileSync(path.join(ws, "target", "debug", "deps", "nested", "deep.tmp"), "keep deep");
    fs.writeFileSync(path.join(ws, "target", "release", "app"), "bin");

    const res = resolveCachePaths(["target", "!target/*.tmp"], ws, tmp);
    assert.deepEqual(res.relativePaths, [
      path.join("target", "debug"),
      path.join("target", "keep.txt"),
      path.join("target", "release"),
    ]);
  });
});

test("resolveCachePaths handles symlinked prefix dirs, explicit dangling symlinks, and symlink loops", () => {
  withTempDir("jog-paths-symlinks-", (tmp) => {
    const ws = path.join(tmp, "ws");
    const realTarget = path.join(tmp, "real-target");
    fs.mkdirSync(path.join(realTarget, "sub"), { recursive: true });
    fs.writeFileSync(path.join(realTarget, "sub", "hit.o"), "ok");
    fs.mkdirSync(path.join(ws, "loop", "sub"), { recursive: true });
    fs.writeFileSync(path.join(ws, "loop", "sub", "leaf.o"), "ok");
    fs.writeFileSync(path.join(ws, "loop", "drop.tmp"), "drop");

    fs.symlinkSync(realTarget, path.join(ws, "link-dir"));
    fs.symlinkSync("missing-target", path.join(ws, "dangling-link"));
    fs.symlinkSync(path.join(ws, "loop"), path.join(ws, "loop", "sub", "back"));

    const symGlob = resolveCachePaths(["link-dir/**/*.o", "dangling-link"], ws, tmp);
    assert.deepEqual(symGlob.relativePaths, ["dangling-link", path.join("link-dir", "sub", "hit.o")]);

    // Symlink cycle must terminate without looping in both glob and exclusion walks.
    const loopGlob = resolveCachePaths(["loop/**/*.o"], ws, tmp);
    assert.deepEqual(loopGlob.relativePaths, [path.join("loop", "sub", "leaf.o")]);

    const loopEx = resolveCachePaths(["loop", "!loop/*.tmp"], ws, tmp);
    assert.deepEqual(loopEx.relativePaths, [path.join("loop", "sub")]);
  });
});

test("resolveCachePaths enforces MAX_WALK_ENTRIES across rules and finalPaths", () => {
  withTempDir("jog-paths-budget-", (tmp) => {
    const ws = path.join(tmp, "ws");
    fs.mkdirSync(path.join(ws, "dir1"), { recursive: true });
    fs.mkdirSync(path.join(ws, "dir2"), { recursive: true });
    for (let i = 0; i < 6; i += 1) {
      fs.writeFileSync(path.join(ws, "dir1", `f${i}.txt`), "x");
      fs.writeFileSync(path.join(ws, "dir2", `g${i}.txt`), "x");
    }

    // Two separate rules each under 10 entries combine to exceed budget 10.
    assert.throws(
      () => resolveCachePaths(["dir1/*.txt", "dir2/*.txt"], ws, tmp, { maxWalkEntries: 10 }),
      /Cache path resolution exceeded 10 entries/,
    );

    // Direct non-glob finalPaths entries also count toward the walk budget.
    assert.throws(
      () =>
        resolveCachePaths(
          ["dir1/f0.txt", "dir1/f1.txt", "dir1/f2.txt", "dir1/f3.txt"],
          ws,
          tmp,
          { maxWalkEntries: 3 },
        ),
      /Cache path resolution exceeded 3 entries/,
    );
  });
});

test("resolveJogCacheEndpoint validates JOG_CACHE_URL and port-8480 Actions URLs and strips credentials", () => {
  assert.deepEqual(
    resolveJogCacheEndpoint({
      JOG_CACHE_URL: "http://user:secret@172.16.0.1:8480/ignored/path?x=1",
      RUNNER_NAME: "jog-runner-1",
    }),
    { origin: "http://172.16.0.1:8480", runnerName: "jog-runner-1" },
  );
  assert.deepEqual(
    resolveJogCacheEndpoint({
      ACTIONS_CACHE_URL: "http://172.16.0.1:8480/gh/artifactcache/",
      RUNNER_NAME: "jog-runner-1",
    }),
    { origin: "http://172.16.0.1:8480", runnerName: "jog-runner-1" },
  );
  assert.deepEqual(
    resolveJogCacheEndpoint({
      ACTIONS_RESULTS_URL: "http://172.16.0.1:8480/twirp/",
      RUNNER_NAME: "jog-runner-1",
    }),
    { origin: "http://172.16.0.1:8480", runnerName: "jog-runner-1" },
  );
  assert.equal(
    resolveJogCacheEndpoint({
      ACTIONS_RESULTS_URL: "https://results-receiver.actions.githubusercontent.com/",
      RUNNER_NAME: "github-hosted",
    }),
    null,
  );
  assert.equal(
    resolveJogCacheEndpoint({ JOG_CACHE_URL: "file:///etc/passwd", RUNNER_NAME: "jog-runner-1" }),
    null,
  );
  assert.equal(
    resolveJogCacheEndpoint({ JOG_CACHE_URL: "http://172.16.0.1:8480", RUNNER_NAME: "bad\r\nrunner" }),
    null,
  );
});

test("client retries transient 502/503, rejects non-cache 200 HTML, handles early 413, and rejects >1 MiB JSON", async () => {
  await withTempDir("jog-client-edge-", async (tmp) => {
    const ws = path.join(tmp, "ws");
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, "f.txt"), "payload");

    await withMockHostCache(async ({ origin, state }) => {
      const fastRetry = { retryDelaysMs: [0, 0] };

      state.transientCheckFailures = 1;
      const checkOk = await requestSaveCheck({
        origin,
        runnerName: "jog-test-runner",
        key: "retry-key",
        share: "branch",
        ...fastRetry,
      });
      assert.equal(checkOk.kind, "ok");
      assert.equal(state.checkCalls, 2);

      state.transientRestoreFailures = 1;
      const restoreMiss = await requestRestore({
        origin,
        runnerName: "jog-test-runner",
        key: "retry-key",
        restoreKeys: [],
        crossBranch: "exact",
        lookupOnly: false,
        ...fastRetry,
      });
      assert.equal(restoreMiss.kind, "miss");
      assert.equal(state.restoreCalls, 2);

      state.nonCache200 = true;
      const bad200 = await requestRestore({
        origin,
        runnerName: "jog-test-runner",
        key: "retry-key",
        restoreKeys: [],
        crossBranch: "exact",
        lookupOnly: false,
        ...fastRetry,
      });
      assert.equal(bad200.kind, "error");
      assert.equal(bad200.code, "unexpected_response");
      state.nonCache200 = false;

      state.earlySave413 = true;
      const early413 = await runSave(
        {
          GITHUB_WORKSPACE: ws,
          GITHUB_OUTPUT: path.join(tmp, "413.out"),
          JOG_CACHE_URL: origin,
          RUNNER_NAME: "jog-test-runner",
          INPUT_PATH: "f.txt",
          INPUT_KEY: "too-big",
          INPUT_COMPRESSION: "none",
        },
        fastRetry,
      );
      assert.equal(early413.saved, false);
      assert.equal(early413.reason, "entry_too_large");
      state.earlySave413 = false;

      state.oversizedCheckJson = true;
      await assert.rejects(
        () =>
          requestSaveCheck({
            origin,
            runnerName: "jog-test-runner",
            key: "big-json",
            share: "branch",
            maxAttempts: 1,
          }),
        /JSON response exceeded limit/,
      );
      state.oversizedCheckJson = false;
    });
  });
});

test("requestRestore and requestSaveCheck default retry policy spans 4 transient 503s and socket errors", async () => {
  let queue = [];
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests += 1;
    const step = queue.shift();
    assert.ok(step, "unexpected extra request");
    if (step.destroySocket) {
      req.socket.destroy();
      return;
    }
    req.resume();
    res.writeHead(step.status, { "Content-Type": "application/json", ...(step.headers || {}) });
    res.end(JSON.stringify(step.body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. requestRestore retries through 4x 503 unavailable and succeeds on attempt 5 with 13s default base backoff.
    requests = 0;
    queue = [
      { status: 503, body: { error: "unavailable" } },
      { status: 503, body: { error: "unavailable" } },
      { status: 503, body: { error: "unavailable" } },
      { status: 503, body: { error: "unavailable" } },
      { status: 200, body: { hit: false } },
    ];
    const restoreDelays = [];
    const restored = await requestRestore({
      origin,
      runnerName: "jog-test-runner",
      key: "burst-key",
      restoreKeys: [],
      crossBranch: "exact",
      lookupOnly: false,
      sleepFn: (ms) => {
        restoreDelays.push(ms);
      },
    });
    assert.equal(restored.kind, "miss");
    assert.equal(requests, 5);
    assert.deepEqual(restoreDelays, [1000, 2000, 4000, 6000]);
    assert.equal(queue.length, 0);

    // 2. 5 consecutive 503 unavailable exhausts attempts without sleeping after the final attempt.
    requests = 0;
    queue = [
      { status: 503, body: { error: "unavailable" } },
      { status: 503, body: { error: "unavailable" } },
      { status: 503, body: { error: "unavailable" } },
      { status: 503, body: { error: "unavailable" } },
      { status: 503, headers: { "Retry-After": "7" }, body: { error: "unavailable" } },
    ];
    const exhaustedDelays = [];
    const exhausted = await requestRestore({
      origin,
      runnerName: "jog-test-runner",
      key: "burst-key-exhausted",
      restoreKeys: [],
      crossBranch: "exact",
      lookupOnly: false,
      sleepFn: (ms) => {
        exhaustedDelays.push(ms);
      },
    });
    assert.deepEqual(exhausted, {
      kind: "error",
      status: 503,
      code: "unavailable",
      message: "unavailable",
      retryAfterMs: 7000,
    });
    assert.equal(requests, 5);
    assert.deepEqual(exhaustedDelays, [1000, 2000, 4000, 6000]);

    // 3. requestSaveCheck retries through 4x 503 unavailable and 504, succeeding on attempt 5.
    requests = 0;
    queue = [
      { status: 503, body: { error: "unavailable" } },
      { status: 504, body: { error: "gateway_timeout" } },
      { status: 503, body: { error: "unavailable" } },
      { status: 503, body: { error: "unavailable" } },
      { status: 200, body: { status: "available" } },
    ];
    const checkDelays = [];
    const checked = await requestSaveCheck({
      origin,
      runnerName: "jog-test-runner",
      key: "burst-save-key",
      share: "branch",
      sleepFn: (ms) => {
        checkDelays.push(ms);
      },
    });
    assert.equal(checked.kind, "ok");
    assert.equal(checked.body.status, "available");
    assert.equal(requests, 5);
    assert.deepEqual(checkDelays, [1000, 2000, 4000, 6000]);

    // 4. Transient socket resets retry up to default maxAttempts and succeed on attempt 5.
    requests = 0;
    queue = [
      { destroySocket: true },
      { destroySocket: true },
      { destroySocket: true },
      { destroySocket: true },
      { status: 200, body: { hit: false } },
    ];
    const socketDelays = [];
    const recovered = await requestRestore({
      origin,
      runnerName: "jog-test-runner",
      key: "socket-reset-key",
      restoreKeys: [],
      crossBranch: "exact",
      lookupOnly: false,
      sleepFn: (ms) => {
        socketDelays.push(ms);
      },
    });
    assert.equal(recovered.kind, "miss");
    assert.equal(requests, 5);
    assert.deepEqual(socketDelays, [1000, 2000, 4000, 6000]);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Retry-After header is parsed, clamped at 12s, and invalid or negative headers are ignored", async () => {
  let queue = [];
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests += 1;
    const step = queue.shift();
    assert.ok(step, "unexpected extra request");
    req.resume();
    res.writeHead(step.status, { "Content-Type": "application/json", ...(step.headers || {}) });
    res.end(JSON.stringify(step.body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const fixedNowMs = Date.UTC(2026, 0, 1, 0, 0, 0);
  const nowFn = () => fixedNowMs;

  try {
    // 1. Integer delta-seconds: >base uses header, <base keeps base, >12s clamps to 12s, huge overflows clamp to 12s.
    requests = 0;
    queue = [
      { status: 503, headers: { "Retry-After": "7" }, body: { error: "unavailable" } },
      { status: 503, headers: { "Retry-After": "1" }, body: { error: "unavailable" } },
      { status: 503, headers: { "Retry-After": "60" }, body: { error: "unavailable" } },
      { status: 503, headers: { "Retry-After": "9".repeat(400) }, body: { error: "unavailable" } },
      { status: 200, body: { hit: false } },
    ];
    const intDelays = [];
    const res1 = await requestRestore({
      origin,
      runnerName: "jog-test-runner",
      key: "ra-int",
      restoreKeys: [],
      crossBranch: "exact",
      lookupOnly: false,
      sleepFn: (ms) => {
        intDelays.push(ms);
      },
      nowFn,
    });
    assert.equal(res1.kind, "miss");
    assert.equal(requests, 5);
    assert.deepEqual(intDelays, [7000, 2000, 12_000, 12_000]);

    // 2. HTTP-date formats (IMF-fixdate, asctime, future clamped, past ignored).
    requests = 0;
    queue = [
      { status: 503, headers: { "Retry-After": "Thu, 01 Jan 2026 00:00:09 GMT" }, body: { error: "unavailable" } },
      { status: 503, headers: { "Retry-After": "Thu Jan  1 00:00:08 2026" }, body: { error: "unavailable" } },
      { status: 503, headers: { "Retry-After": "Thu, 01 Jan 2026 01:00:00 GMT" }, body: { error: "unavailable" } },
      { status: 503, headers: { "Retry-After": "Wed, 21 Oct 2015 07:28:00 GMT" }, body: { error: "unavailable" } },
      { status: 200, body: { hit: false } },
    ];
    const dateDelays = [];
    const res2 = await requestRestore({
      origin,
      runnerName: "jog-test-runner",
      key: "ra-date",
      restoreKeys: [],
      crossBranch: "exact",
      lookupOnly: false,
      retryDelaysMs: [1000, 2000, 4000, 6000],
      sleepFn: (ms) => {
        dateDelays.push(ms);
      },
      nowFn,
    });
    assert.equal(res2.kind, "miss");
    assert.equal(requests, 5);
    assert.deepEqual(dateDelays, [9000, 8000, 12_000, 6000]);

    // 3. Invalid and negative Retry-After values are ignored (including V8 Date.parse traps like "-2099").
    for (const badHeader of ["-5", "-2099", "+2099", "1.5", "not-a-date", "5, 10", ""]) {
      requests = 0;
      queue = [{ status: 503, headers: { "Retry-After": badHeader }, body: { error: "unavailable" } }];
      const errRes = await requestRestore({
        origin,
        runnerName: "jog-test-runner",
        key: "ra-bad",
        restoreKeys: [],
        crossBranch: "exact",
        lookupOnly: false,
        maxAttempts: 1,
        nowFn,
      });
      assert.equal(errRes.kind, "error");
      assert.equal("retryAfterMs" in errRes, false, `bad Retry-After ${JSON.stringify(badHeader)} must be ignored`);
    }

    // 4. Retry-After: 0 sets retryAfterMs=0 and falls back to baseDelayMs on retry.
    requests = 0;
    queue = [
      { status: 503, headers: { "Retry-After": "0" }, body: { error: "unavailable" } },
      { status: 503, headers: { "Retry-After": "0" }, body: { error: "unavailable" } },
    ];
    const zeroDelays = [];
    const zeroRes = await requestSaveCheck({
      origin,
      runnerName: "jog-test-runner",
      key: "ra-zero",
      share: "branch",
      maxAttempts: 2,
      retryDelaysMs: [1500],
      sleepFn: (ms) => {
        zeroDelays.push(ms);
      },
      nowFn,
    });
    assert.equal(zeroRes.kind, "error");
    assert.equal(zeroRes.retryAfterMs, 0);
    assert.deepEqual(zeroDelays, [1500]);

    // 5. requestSaveCheck honors Retry-After even when retryDelaysMs is [0].
    requests = 0;
    queue = [
      { status: 503, headers: { "Retry-After": "9" }, body: { error: "unavailable" } },
      { status: 200, body: { status: "available" } },
    ];
    const saveRaDelays = [];
    const saveRaOk = await requestSaveCheck({
      origin,
      runnerName: "jog-test-runner",
      key: "ra-save-check",
      share: "branch",
      retryDelaysMs: [0],
      sleepFn: (ms) => {
        saveRaDelays.push(ms);
      },
      nowFn,
    });
    assert.equal(saveRaOk.kind, "ok");
    assert.equal(requests, 2);
    assert.deepEqual(saveRaDelays, [9000]);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("non-retryable statuses (503 blob_cache_not_configured, 403, 400) and invalid maxAttempts never retry", async () => {
  let nextResponse = null;
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests += 1;
    req.resume();
    res.writeHead(nextResponse.status, { "Content-Type": "application/json", ...(nextResponse.headers || {}) });
    res.end(JSON.stringify(nextResponse.body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;

  try {
    const cases = [
      {
        name: "503 blob_cache_not_configured",
        response: { status: 503, headers: { "Retry-After": "5" }, body: { error: "blob_cache_not_configured" } },
        expectedKind: "not_configured",
      },
      {
        name: "403 blob_cache_disabled",
        response: { status: 403, headers: { "Retry-After": "5" }, body: { error: "blob_cache_disabled" } },
        expectedKind: "disabled",
      },
      {
        name: "403 forbidden",
        response: { status: 403, headers: { "Retry-After": "5" }, body: { error: "forbidden" } },
        expectedKind: "error",
      },
      {
        name: "400 bad_request",
        response: { status: 400, headers: { "Retry-After": "5" }, body: { error: "bad_request" } },
        expectedKind: "error",
      },
    ];

    for (const tc of cases) {
      nextResponse = tc.response;
      requests = 0;
      const delays = [];
      const res = await requestRestore({
        origin,
        runnerName: "jog-test-runner",
        key: "no-retry-key",
        restoreKeys: [],
        crossBranch: "exact",
        lookupOnly: false,
        sleepFn: (ms) => {
          delays.push(ms);
        },
      });
      assert.equal(res.kind, tc.expectedKind, `${tc.name} restore kind`);
      assert.equal(requests, 1, `${tc.name} restore must not retry`);
      assert.deepEqual(delays, [], `${tc.name} restore must not sleep`);

      requests = 0;
      const checkRes = await requestSaveCheck({
        origin,
        runnerName: "jog-test-runner",
        key: "no-retry-key",
        share: "branch",
        sleepFn: (ms) => {
          delays.push(ms);
        },
      });
      assert.equal(checkRes.kind, tc.expectedKind, `${tc.name} save/check kind`);
      assert.equal(requests, 1, `${tc.name} save/check must not retry`);
      assert.deepEqual(delays, [], `${tc.name} save/check must not sleep`);
    }

    // maxAttempts upper bound (6) is accepted; out-of-range values fail fast with AssertionError.
    requests = 0;
    nextResponse = { status: 200, body: { hit: false } };
    const sixOk = await requestRestore({
      origin,
      runnerName: "jog-test-runner",
      key: "max-6-key",
      restoreKeys: [],
      crossBranch: "exact",
      lookupOnly: false,
      maxAttempts: 6,
    });
    assert.equal(sixOk.kind, "miss");
    assert.equal(requests, 1);

    for (const badMax of [0, 7, 1.5]) {
      requests = 0;
      await assert.rejects(
        () =>
          requestRestore({
            origin,
            runnerName: "jog-test-runner",
            key: "bad-max-key",
            restoreKeys: [],
            crossBranch: "exact",
            lookupOnly: false,
            maxAttempts: badMax,
          }),
        assert.AssertionError,
      );
      assert.equal(requests, 0);
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("timeouts are non-retryable and restore separates pre-header metadata timeout from mid-stream idle timeout", async () => {
  await withTempDir("jog-timeouts-", async (tmp) => {
    let checkAttempts = 0;
    let restorePreHeaderAttempts = 0;
    const stallServer = http.createServer((req, res) => {
      if (req.url === "/jog-cache/v1/save/check") {
        checkAttempts += 1;
        return; // Intentionally never respond.
      }
      if (req.url === "/jog-cache/v1/restore") {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (body.key === "stall-pre-header") {
            restorePreHeaderAttempts += 1;
            return; // Stall before headers.
          }
          // Send headers immediately, then stall mid-stream.
          res.writeHead(200, {
            "Content-Type": "application/octet-stream",
            "Content-Length": "65536",
            "X-Jog-Cache-Hit": "true",
            "X-Jog-Cache-Key": "stall-stream",
            "X-Jog-Cache-Scope": "refs/heads/main",
            "X-Jog-Cache-Branch": "main",
            "X-Jog-Cache-Exact": "true",
            "X-Jog-Cache-Shared": "false",
            "X-Jog-Cache-Compression": "none",
            "X-Jog-Cache-Source": "r2",
          });
          res.write(Buffer.alloc(16, 0x00));
        });
      }
    });
    await new Promise((resolve) => stallServer.listen(0, "127.0.0.1", resolve));
    const stallOrigin = `http://127.0.0.1:${stallServer.address().port}`;
    try {
      // Save pre-check timeout must NOT retry even with maxAttempts=3.
      await assert.rejects(
        () =>
          requestSaveCheck({
            origin: stallOrigin,
            runnerName: "jog-test-runner",
            key: "stall-key",
            share: "branch",
            timeoutMs: 40,
            maxAttempts: 3,
            retryDelaysMs: [0, 0],
          }),
        /timed out after 40ms/,
      );
      assert.equal(checkAttempts, 1, "timeout must not be retried");

      // Pre-header restore timeout uses metadataTimeoutMs (40ms, not streamIdleTimeoutMs 500ms) and does not retry.
      await assert.rejects(
        () =>
          requestRestore({
            origin: stallOrigin,
            runnerName: "jog-test-runner",
            key: "stall-pre-header",
            restoreKeys: [],
            crossBranch: "exact",
            lookupOnly: false,
            metadataTimeoutMs: 40,
            streamIdleTimeoutMs: 500,
            maxAttempts: 3,
            retryDelaysMs: [0, 0],
          }),
        /timed out after 40ms/,
      );
      assert.equal(restorePreHeaderAttempts, 1, "pre-header restore timeout must not retry");

      // Mid-stream restore stall switches to streamIdleTimeoutMs (40ms, not metadataTimeoutMs 500ms).
      const midStream = await runRestore(
        {
          GITHUB_WORKSPACE: path.join(tmp, "ws-stall"),
          GITHUB_OUTPUT: path.join(tmp, "stall.out"),
          GITHUB_STATE: path.join(tmp, "stall.state"),
          JOG_CACHE_URL: stallOrigin,
          RUNNER_NAME: "jog-test-runner",
          INPUT_PATH: "a",
          INPUT_KEY: "stall-stream",
        },
        { metadataTimeoutMs: 500, streamIdleTimeoutMs: 40, maxAttempts: 1 },
      );
      assert.equal(midStream.hit, false);
      assert.equal(midStream.reason, "extract_error");
    } finally {
      stallServer.closeAllConnections();
      await new Promise((resolve) => stallServer.close(resolve));
    }
  });
});

test("corrupt archive, truncated Readable, unsupported codec, and sync manifest write error fail cleanly", async () => {
  await withTempDir("jog-archive-errors-", async (tmp) => {
    const ws = path.join(tmp, "ws");
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, "a.txt"), "hello");

    await withMockHostCache(async ({ origin, blobs }) => {
      // Corrupt archive on restore emits cache-hit=false cleanly.
      blobs.set("corrupt-key", {
        data: Buffer.from("not-a-valid-zstd-or-tar-stream"),
        compression: "zstd",
        scope: "refs/heads/main",
        branch: "main",
        viaShared: false,
      });
      const outCorrupt = path.join(tmp, "corrupt.out");
      const corruptRes = await runRestore({
        GITHUB_WORKSPACE: path.join(tmp, "ws-corrupt"),
        GITHUB_OUTPUT: outCorrupt,
        GITHUB_STATE: path.join(tmp, "corrupt.state"),
        JOG_CACHE_URL: origin,
        RUNNER_NAME: "jog-test-runner",
        INPUT_PATH: "a.txt",
        INPUT_KEY: "corrupt-key",
      });
      assert.equal(corruptRes.hit, false);
      assert.equal(corruptRes.reason, "extract_error");
      assert.equal(readOutputs(outCorrupt)["cache-hit"], "false");

      // Sync createArchiveStream error (unwritable/missing TMPDIR) warns cleanly instead of crashing the job.
      const prevTmpdir = process.env.TMPDIR;
      process.env.TMPDIR = path.join(tmp, "nonexistent-tmpdir");
      try {
        const syncFailSave = await runSave({
          GITHUB_WORKSPACE: ws,
          GITHUB_OUTPUT: path.join(tmp, "sync-fail.out"),
          JOG_CACHE_URL: origin,
          RUNNER_NAME: "jog-test-runner",
          INPUT_PATH: "a.txt",
          INPUT_KEY: "sync-fail-key",
        });
        assert.equal(syncFailSave.saved, false);
        assert.equal(syncFailSave.reason, "upload_error");
      } finally {
        if (prevTmpdir === undefined) {
          delete process.env.TMPDIR;
        } else {
          process.env.TMPDIR = prevTmpdir;
        }
      }
    });

    // Streaming corrupt body that never EOFs must have its input stream destroyed on early zstd exit.
    const openCorrupt = new Readable({
      read() {
        setTimeout(() => {
          if (!this.destroyed) {
            this.push(Buffer.alloc(64 * 1024, 0x41));
          }
        }, 2);
      },
    });
    const wsExtract = path.join(tmp, "ws-extract");
    fs.mkdirSync(wsExtract, { recursive: true });
    await assert.rejects(
      () => extractArchiveStream({ inputStream: openCorrupt, extractRoot: wsExtract, compression: "zstd" }),
      /exited with/,
    );
    assert.equal(openCorrupt.destroyed, true);

    // Generic Readable closing prematurely before EOF must reject instead of hanging.
    const truncated = new Readable({
      read() {
        this.push(Buffer.from("partial"));
        this.destroy();
      },
    });
    await assert.rejects(
      () => extractArchiveStream({ inputStream: truncated, extractRoot: wsExtract, compression: "none" }),
      /closed prematurely|exited with/,
    );

    // Unsupported codec rejected before spawning tar and destroys input stream.
    const bogusStream = new Readable({ read() {} });
    await assert.rejects(
      () => extractArchiveStream({ inputStream: bogusStream, extractRoot: wsExtract, compression: "lz4" }),
      /Unsupported cache archive compression/,
    );
    assert.equal(bogusStream.destroyed, true);
  });
});

test("hasZstd() === false falls back to none for archive creation and rejects zstd decompression cleanly", () => {
  withTempDir("jog-no-zstd-", (tmp) => {
    // Locate real `tar` and expose ONLY `tar` in an isolated bin directory (no `zstd`).
    const tarWhich = spawnSync("sh", ["-c", "command -v tar"], { encoding: "utf8" });
    assert.equal(tarWhich.status, 0);
    const tarBin = tarWhich.stdout.trim();
    const isolatedBin = path.join(tmp, "bin");
    const ws = path.join(tmp, "ws");
    fs.mkdirSync(isolatedBin, { recursive: true });
    fs.mkdirSync(ws, { recursive: true });
    fs.symlinkSync(tarBin, path.join(isolatedBin, "tar"));
    fs.writeFileSync(path.join(ws, "hello.txt"), "plain tar");

    const archiveUrl = pathToFileURL(path.resolve(import.meta.dirname, "../dist/archive.mjs")).href;
    const script = `
      import assert from "node:assert/strict";
      import { Readable } from "node:stream";
      import { createArchiveStream, extractArchiveStream, hasZstd, resolveCompression } from ${JSON.stringify(archiveUrl)};

      assert.equal(hasZstd(), false);
      assert.equal(resolveCompression("zstd"), "none");

      const archive = createArchiveStream({
        rootDir: ${JSON.stringify(ws)},
        relativePaths: ["hello.txt"],
        compression: "zstd",
      });
      assert.equal(archive.compression, "none");
      const chunks = [];
      for await (const c of archive.stream) chunks.push(c);
      await archive.done;
      assert.ok(Buffer.concat(chunks).length > 0);

      const input = new Readable({ read() {} });
      await assert.rejects(
        () => extractArchiveStream({ inputStream: input, extractRoot: ${JSON.stringify(ws)}, compression: "zstd" }),
        /'zstd' is not installed/,
      );
      assert.equal(input.destroyed, true);
    `;

    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, PATH: isolatedBin },
      encoding: "utf8",
    });
    assert.equal(child.status, 0, `no-zstd child failed: ${child.stderr}`);
  });
});

test("share, cross-branch, and promote validate inputs, map wire fields, persist state, and round-trip headers", async () => {
  await withTempDir("jog-pr-protected-", async (tmp) => {
    await withMockHostCache(async ({ origin, state }) => {
      fs.writeFileSync(path.join(tmp, "artifact.txt"), "built-in-pr");
      const baseEnv = {
        GITHUB_WORKSPACE: tmp,
        GITHUB_OUTPUT: path.join(tmp, "out.txt"),
        JOG_CACHE_URL: origin,
        RUNNER_NAME: "jog-test-runner",
        INPUT_PATH: "artifact.txt",
        INPUT_KEY: "pr-to-prot-k1",
      };

      // 1. Validation gives actionable hints and rejects private + promote.
      await assert.rejects(
        () => runRestore({ ...baseEnv, INPUT_SHARE: "shared" }),
        /Expected one of: branch, pr, private \(use 'pr'/,
      );
      await assert.rejects(
        () => runSave({ ...baseEnv, INPUT_SHARE: "shared" }),
        /Expected one of: branch, pr, private \(use 'pr'/,
      );
      await assert.rejects(
        () => runRestore({ ...baseEnv, "INPUT_CROSS-BRANCH": "all" }),
        /Expected one of: exact, prefix, off \(use 'prefix'/,
      );
      await assert.rejects(
        () => runRestore({ ...baseEnv, "INPUT_CROSS-BRANCH": "none" }),
        /Expected one of: exact, prefix, off \(use 'off'\)/,
      );
      await assert.rejects(
        () => runRestore({ ...baseEnv, INPUT_PROMOTE: "true" }),
        /Expected one of: off, exact, prefix \(use 'exact'/,
      );
      await assert.rejects(
        () => runRestore({ ...baseEnv, INPUT_PROMOTE: "false" }),
        /Expected one of: off, exact, prefix \(use 'off'\)/,
      );
      await assert.rejects(
        () => runSave({ ...baseEnv, INPUT_PROMOTE: "exact" }),
        /On usejog\/cache\/save, expected 'true' or 'false'/,
      );
      await assert.rejects(
        () => runRestore({ ...baseEnv, INPUT_SHARE: "private", INPUT_PROMOTE: "exact" }),
        /'share: private' cannot be combined with 'promote: exact'/,
      );
      await assert.rejects(
        () => runSave({ ...baseEnv, INPUT_SHARE: "private", INPUT_PROMOTE: "true" }),
        /'share: private' cannot be combined with 'promote: true'/,
      );

      // 2. Root restore miss (case-insensitive inputs) maps wire fields and persists post-save state.
      const stateFile = path.join(tmp, "step.state");
      const miss = await runRestore({
        ...baseEnv,
        GITHUB_STATE: stateFile,
        INPUT_SHARE: "PR",
        "INPUT_CROSS-BRANCH": "Prefix",
        INPUT_PROMOTE: "Exact",
      });
      assert.equal(miss.hit, false);
      assert.equal(state.lastRestoreCrossBranch, "all");
      assert.equal(state.lastRestoreProtectedReadPr, "exact");
      assert.equal(state.lastRestoreShareWithProtected, true);

      const saved = await runSave({
        ...baseEnv,
        ...stateToEnv(stateFile),
      });
      assert.equal(saved.saved, true);
      assert.equal(saved.share, "pr");
      assert.equal(saved.promote, true);
      assert.equal(state.lastCheckShare, "shared");
      assert.equal(state.lastCheckShareWithProtected, true);
      assert.equal(state.lastSaveShare, "shared");
      assert.equal(state.lastSaveShareWithProtected, true);
      assert.equal(state.lastSaveHasShareWithProtectedHeader, true);

      // Empty-string optional inputs (reusable workflows / conditional YAML) fall back to defaults cleanly.
      const emptyOpt = await runRestore({
        ...baseEnv,
        INPUT_KEY: "pr-to-prot-empty-opt",
        INPUT_SHARE: "",
        "INPUT_CROSS-BRANCH": "   ",
        INPUT_PROMOTE: "",
        INPUT_COMPRESSION: "",
        "INPUT_SAVE-ALWAYS": "",
      });
      assert.equal(emptyOpt.hit, false);
      assert.equal(state.lastRestoreCrossBranch, "exact");
      assert.equal(state.lastRestoreProtectedReadPr, "none");
      assert.equal(state.lastRestoreShareWithProtected, false);

      // cross-branch: off maps to wire cross_branch="none".
      await runRestore({
        ...baseEnv,
        INPUT_KEY: "pr-to-prot-cb-off",
        "INPUT_CROSS-BRANCH": "off",
      });
      assert.equal(state.lastRestoreCrossBranch, "none");

      // Standalone runSave with share: private and promote: false omits X-Jog-Cache-Share-With-Protected header.
      const privSave = await runSave({
        ...baseEnv,
        INPUT_KEY: "pr-to-prot-private",
        INPUT_SHARE: "private",
        INPUT_PROMOTE: "false",
      });
      assert.equal(privSave.saved, true);
      assert.equal(privSave.share, "private");
      assert.equal(privSave.promote, false);
      assert.equal(state.lastCheckShare, "private");
      assert.equal(state.lastSaveShare, "private");
      assert.equal(state.lastSaveHasShareWithProtectedHeader, false);

      // 3. Protected restore with promote: prefix maps to wire protected_read_pr=all and receives promoted flag.
      const lookup = await runRestore({
        ...baseEnv,
        "INPUT_LOOKUP-ONLY": "true",
        INPUT_PROMOTE: "prefix",
      });
      assert.equal(lookup.hit, true);
      assert.equal(lookup.promoted, true);
      assert.equal(state.lastRestoreProtectedReadPr, "all");

      fs.rmSync(path.join(tmp, "artifact.txt"));
      const restored = await runRestore({
        ...baseEnv,
        INPUT_PROMOTE: "exact",
      });
      assert.equal(restored.hit, true);
      assert.equal(restored.promoted, true);
      assert.equal(fs.readFileSync(path.join(tmp, "artifact.txt"), "utf8"), "built-in-pr");

      // 4. Invalid promote fails restore and persists STATE_SKIP_SAVE=true.
      const badState = path.join(tmp, "bad-promote.state");
      await assert.rejects(
        () => runRestore({ ...baseEnv, GITHUB_STATE: badState, INPUT_PROMOTE: "always" }),
        /Invalid input 'promote'/,
      );
      assert.equal(parseFileCommands(badState).values[STATE_SKIP_SAVE], "true");

      // 5. Persisted STATE_PROMOTE="false" overrides env INPUT_PROMOTE="true".
      const falseState = path.join(tmp, "false.state");
      await runRestore({
        ...baseEnv,
        GITHUB_STATE: falseState,
        INPUT_KEY: "pr-to-prot-false-state",
        INPUT_PROMOTE: "off",
      });
      const savedFalse = await runSave({
        ...baseEnv,
        INPUT_KEY: "pr-to-prot-false-state",
        INPUT_PROMOTE: "true",
        ...stateToEnv(falseState),
      });
      assert.equal(savedFalse.saved, true);
      assert.equal(savedFalse.promote, false);
      assert.equal(state.lastSaveShareWithProtected, false);

      // 6. Policy clamps preserve share=pr when only promote is disabled, and clamp both when both are disabled.
      state.visibilityClamp = "protected_share_disabled_by_policy";
      const clampedProt = await runSave({
        ...baseEnv,
        INPUT_KEY: "pr-to-prot-clamped-prot",
        INPUT_SHARE: "pr",
        INPUT_PROMOTE: "true",
      });
      assert.equal(clampedProt.saved, true);
      assert.equal(clampedProt.share, "pr");
      assert.equal(clampedProt.promote, false);
      assert.equal(clampedProt.visibilityClamp, "protected_share_disabled_by_policy");

      state.visibilityClamp = "cross_branch_and_protected_share_disabled_by_policy";
      const clampedBoth = await runSave({
        ...baseEnv,
        INPUT_KEY: "pr-to-prot-clamped-both",
        INPUT_SHARE: "pr",
        INPUT_PROMOTE: "true",
      });
      assert.equal(clampedBoth.saved, true);
      assert.equal(clampedBoth.share, "branch");
      assert.equal(clampedBoth.promote, false);
      assert.equal(clampedBoth.visibilityClamp, "cross_branch_and_protected_share_disabled_by_policy");

      for (const [key, clamp] of [
        ["pr-to-prot-clamped-cb", "cross_branch_disabled_by_policy"],
        ["pr-to-prot-clamped-pr-ref", "pull_request_run_not_eligible_for_merged_only"],
        ["pr-to-prot-clamped-tainted", "tainted_by_unverified_cache"],
      ]) {
        state.visibilityClamp = clamp;
        const clamped = await runSave({
          ...baseEnv,
          INPUT_KEY: key,
          INPUT_SHARE: clamp === "cross_branch_disabled_by_policy" ? "pr" : "branch",
          INPUT_PROMOTE: "true",
        });
        assert.equal(clamped.saved, true);
        assert.equal(clamped.visibilityClamp, clamp);
      }
      state.visibilityClamp = "none";
    });
  });
});
