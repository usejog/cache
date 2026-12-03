import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import { extractArchiveStream } from "../dist/archive.mjs";
import { runRestore } from "../dist/restore.mjs";
import { runSave } from "../dist/save.mjs";
import { resolveCachePaths, resolveExtractRoot } from "../dist/paths.mjs";
import { resolveJogCacheEndpoint } from "../dist/runtime.mjs";

function parseFileCommands(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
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
    out[key] = valLines.join("\n");
  }
  return out;
}

async function withMockHostCache(fn) {
  const blobs = new Map();
  const state = {
    disabled: false,
    narrowed: false,
    checkCalls: 0,
    saveCalls: 0,
    restoreCalls: 0,
    source: "host",
    visibilityClamp: "none",
  };

  const server = http.createServer(async (req, res) => {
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

    if (req.url === "/jog-cache/v1/save/check") {
      state.checkCalls += 1;
      if (state.narrowed) {
        res.writeHead(403, { "Content-Type": "application/json", "Jog-Narrowed": "refused" });
        res.end(JSON.stringify({ error: "narrowed" }));
        return;
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "Content-Type": "application/json" });
      if (blobs.has(body.key)) {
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
      const compression = String(req.headers["x-jog-cache-compression"] || "none");
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const data = Buffer.concat(chunks);
      blobs.set(key, {
        data,
        compression,
        scope: "refs/heads/feature-x",
        branch: "feature-x",
        viaShared: share === "shared",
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
          visibility: state.visibilityClamp === "none" ? share : "branch",
          visibility_clamp: state.visibilityClamp,
        }),
      );
      return;
    }

    if (req.url === "/jog-cache/v1/restore") {
      state.restoreCalls += 1;
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));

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
        res.end(JSON.stringify({ hit: false, skipped_lower_tiers_for_protected: false }));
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
  const addr = server.address();
  const origin = `http://127.0.0.1:${addr.port}`;
  try {
    await fn({ origin, state, blobs });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("round-trip save and restore preserves files, exec mode, globs, and !exclusions", async () => {
  await withMockHostCache(async ({ origin, state }) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jog-action-test-"));
    const ws1 = path.join(tmp, "ws1");
    const ws2 = path.join(tmp, "ws2");
    fs.mkdirSync(path.join(ws1, "build", "bin"), { recursive: true });
    fs.mkdirSync(path.join(ws1, "build", "tmp"), { recursive: true });
    fs.mkdirSync(ws2, { recursive: true });

    fs.writeFileSync(path.join(ws1, "build", "artifact.txt"), "hello jog cache!\n");
    const toolPath = path.join(ws1, "build", "bin", "run.sh");
    fs.writeFileSync(toolPath, "#!/bin/sh\necho ok\n");
    fs.chmodSync(toolPath, 0o755);
    fs.writeFileSync(path.join(ws1, "build", "tmp", "scratch.log"), "should be excluded");

    const outFile = path.join(tmp, "out.txt");
    const stateFile = path.join(tmp, "state.txt");

    // 1. Restore miss on ws1.
    const env1 = {
      GITHUB_WORKSPACE: ws1,
      GITHUB_OUTPUT: outFile,
      GITHUB_STATE: stateFile,
      JOG_CACHE_ORIGIN: origin,
      RUNNER_NAME: "jog-test-runner",
      INPUT_PATH: "build\n!build/tmp",
      INPUT_KEY: "rust-linux-hash1",
      "INPUT_RESTORE-KEYS": "rust-linux-",
      INPUT_SHARE: "shared",
      "INPUT_CROSS-BRANCH": "exact",
      INPUT_COMPRESSION: "zstd",
    };
    const miss = await runRestore(env1);
    assert.equal(miss.hit, false);
    const out1 = parseFileCommands(outFile);
    assert.equal(out1["cache-hit"], "false");
    assert.equal(out1["cache-source"], "none");

    // 2. Post-step save uploads archive from ws1.
    const savedState = parseFileCommands(stateFile);
    const saveEnv = { ...env1 };
    for (const [k, v] of Object.entries(savedState)) {
      saveEnv[`STATE_${k}`] = v;
    }
    const saveRes = await runSave(saveEnv);
    assert.equal(saveRes.saved, true);
    assert.equal(state.saveCalls, 1);

    // 3. Exact restore into fresh workspace ws2.
    const outFile2 = path.join(tmp, "out2.txt");
    const stateFile2 = path.join(tmp, "state2.txt");
    const env2 = {
      ...env1,
      GITHUB_WORKSPACE: ws2,
      GITHUB_OUTPUT: outFile2,
      GITHUB_STATE: stateFile2,
    };
    const hit = await runRestore(env2);
    assert.equal(hit.hit, true);
    assert.equal(hit.matchedKey, "rust-linux-hash1");
    assert.equal(hit.source, "host");
    const out2 = parseFileCommands(outFile2);
    assert.equal(out2["cache-hit"], "true");
    assert.equal(out2["cache-primary-key"], "rust-linux-hash1");
    assert.equal(out2["cache-matched-key"], "rust-linux-hash1");
    assert.equal(out2["cache-matched-scope"], "refs/heads/feature-x");
    assert.ok(Number(out2["cache-size-bytes"]) > 0, "cache-size-bytes must be positive on hit");

    assert.equal(fs.readFileSync(path.join(ws2, "build", "artifact.txt"), "utf8"), "hello jog cache!\n");
    assert.equal(fs.existsSync(path.join(ws2, "build", "tmp", "scratch.log")), false);
    const restoredMode = fs.statSync(path.join(ws2, "build", "bin", "run.sh")).mode & 0o111;
    assert.notEqual(restoredMode, 0, "executable bit must be preserved");

    // 4. Post-step save after exact hit MUST skip save without calling server!
    const savedState2 = parseFileCommands(stateFile2);
    const saveEnv2 = { ...env2 };
    for (const [k, v] of Object.entries(savedState2)) {
      saveEnv2[`STATE_${k}`] = v;
    }
    const skippedSave = await runSave(saveEnv2);
    assert.equal(skippedSave.saved, false);
    assert.equal(skippedSave.reason, "exact_hit");
    assert.equal(state.saveCalls, 1);

    // 5. Prefix restore (`restore-keys`) sets `cache-hit: false` + `cache-matched-key`.
    const ws3 = path.join(tmp, "ws3");
    fs.mkdirSync(ws3, { recursive: true });
    const outFile3 = path.join(tmp, "out3.txt");
    const env3 = {
      ...env1,
      GITHUB_WORKSPACE: ws3,
      GITHUB_OUTPUT: outFile3,
      GITHUB_STATE: path.join(tmp, "state3.txt"),
      INPUT_KEY: "rust-linux-hash2",
      "INPUT_RESTORE-KEYS": "rust-linux-",
    };
    const prefixHit = await runRestore(env3);
    assert.equal(prefixHit.hit, false);
    assert.equal(prefixHit.matchedKey, "rust-linux-hash1");
    const out3 = parseFileCommands(outFile3);
    assert.equal(out3["cache-hit"], "false");
    assert.equal(out3["cache-matched-key"], "rust-linux-hash1");
    assert.equal(fs.readFileSync(path.join(ws3, "build", "artifact.txt"), "utf8"), "hello jog cache!\n");

    // 6. Lookup-only does NOT extract into ws4.
    const ws4 = path.join(tmp, "ws4");
    fs.mkdirSync(ws4, { recursive: true });
    const env4 = {
      ...env1,
      GITHUB_WORKSPACE: ws4,
      GITHUB_OUTPUT: path.join(tmp, "out4.txt"),
      GITHUB_STATE: path.join(tmp, "state4.txt"),
      "INPUT_LOOKUP-ONLY": "true",
    };
    const lookupRes = await runRestore(env4);
    assert.equal(lookupRes.hit, true);
    assert.equal(lookupRes.source, "lookup");
    assert.equal(fs.existsSync(path.join(ws4, "build", "artifact.txt")), false);

    fs.rmSync(tmp, { recursive: true, force: true });
  });
});

test("org feature flag disabled, narrowed jobs, non-Jog runner, and fail-on-cache-miss", async () => {
  await withMockHostCache(async ({ origin, state }) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jog-action-guard-"));
    fs.writeFileSync(path.join(tmp, "file.txt"), "data");
    const baseEnv = {
      GITHUB_WORKSPACE: tmp,
      GITHUB_OUTPUT: path.join(tmp, "out.txt"),
      GITHUB_STATE: path.join(tmp, "state.txt"),
      JOG_CACHE_ORIGIN: origin,
      RUNNER_NAME: "jog-test-runner",
      INPUT_PATH: "file.txt",
      INPUT_KEY: "k1",
    };

    // Org disabled -> graceful cache miss & skip save.
    state.disabled = true;
    const disRestore = await runRestore(baseEnv);
    assert.equal(disRestore.hit, false);
    assert.equal(disRestore.reason, "disabled");
    const disSave = await runSave(baseEnv);
    assert.equal(disSave.saved, false);
    assert.equal(disSave.reason, "disabled");

    // A failed job contacts the host only if this invocation opted in.
    const failedJob = { ...baseEnv, "INPUT_JOB-STATUS": "failure" };
    assert.equal((await runSave(failedJob)).reason, "job_failed");
    assert.equal((await runSave({ ...failedJob, "INPUT_SAVE-ALWAYS": "true" })).reason, "disabled");

    // Narrowed job -> save skipped cleanly, restore still permitted.
    state.disabled = false;
    state.narrowed = true;
    const narSave = await runSave(baseEnv);
    assert.equal(narSave.saved, false);
    assert.equal(narSave.reason, "narrowed");
    assert.equal(state.saveCalls, 0);

    // fail-on-cache-miss throws on miss.
    state.narrowed = false;
    await assert.rejects(
      () => runRestore({ ...baseEnv, "INPUT_FAIL-ON-CACHE-MISS": "true" }),
      /Cache not found/,
    );

    // Non-Jog runner (no JOG_CACHE_ORIGIN) degrades gracefully.
    const nonJog = await runRestore({
      GITHUB_WORKSPACE: tmp,
      GITHUB_OUTPUT: path.join(tmp, "out-nj.txt"),
      GITHUB_STATE: path.join(tmp, "state-nj.txt"),
      INPUT_PATH: "file.txt",
      INPUT_KEY: "k1",
    });
    assert.equal(nonJog.hit, false);
    assert.equal(nonJog.reason, "no_endpoint");

    // Invalid share value rejected with clear error.
    await assert.rejects(
      () => runRestore({ ...baseEnv, INPUT_SHARE: "public-world" }),
      /Invalid input 'share'/,
    );

    fs.rmSync(tmp, { recursive: true, force: true });
  });
});

test("resolveCachePaths handles globs and nested exclusions iteratively", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jog-paths-test-"));
  fs.mkdirSync(path.join(tmp, "pkg", "a"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "pkg", "b"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "pkg", "a", "keep.o"), "12345");
  fs.writeFileSync(path.join(tmp, "pkg", "a", "drop.tmp"), "99999");
  fs.writeFileSync(path.join(tmp, "pkg", "b", "keep.o"), "67890");

  const resolved = resolveCachePaths(["pkg/**/*.o", "!pkg/b/**"], tmp);
  assert.equal(resolved.rootDir, tmp);
  assert.deepEqual(resolved.relativePaths, [path.join("pkg", "a", "keep.o")]);
  assert.equal(resolved.uncompressedBytes, 5);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("endpoint detection supports JOG_CACHE_URL and ACTIONS_RESULTS_URL, sibling pruning, mixed roots, UTF-8 keys, and corrupt restore fallback", async () => {
  assert.deepEqual(
    resolveJogCacheEndpoint({
      JOG_CACHE_URL: "http://172.16.0.1:8480/",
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

  // Sibling descendant pruning (`a`, `a-b`, `a/child`) + mixed workspace & absent home path root agreement.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jog-paths-edge-"));
  const ws = path.join(tmp, "ws");
  const fakeHome = path.join(tmp, "home");
  fs.mkdirSync(path.join(ws, "a", "child"), { recursive: true });
  fs.mkdirSync(path.join(ws, "a-b"), { recursive: true });
  fs.writeFileSync(path.join(ws, "a", "child", "f.txt"), "1");
  fs.writeFileSync(path.join(ws, "a-b", "g.txt"), "2");

  const pruned = resolveCachePaths(["a", "a-b", "a/child"], ws, fakeHome);
  assert.deepEqual(pruned.relativePaths, ["a", "a-b"]);

  const mixedPatterns = ["a", "~/.absent-cargo"];
  const mixedResolved = resolveCachePaths(mixedPatterns, ws, fakeHome);
  const mixedExtractRoot = resolveExtractRoot(mixedPatterns, ws, fakeHome);
  assert.equal(mixedResolved.rootDir, mixedExtractRoot);
  assert.equal(mixedResolved.rootDir, path.sep);

  // Non-ASCII UTF-8 cache key round-trip & corrupt archive stream handling.
  await withMockHostCache(async ({ origin, blobs }) => {
    const outSave = path.join(tmp, "out-utf8.txt");
    const utf8Key = "cargo-日本語-café-v1";
    const saveEnv = {
      GITHUB_WORKSPACE: ws,
      GITHUB_OUTPUT: outSave,
      GITHUB_STATE: path.join(tmp, "state-utf8.txt"),
      JOG_CACHE_URL: origin,
      RUNNER_NAME: "jog-test-runner",
      INPUT_PATH: "a",
      INPUT_KEY: utf8Key,
      INPUT_COMPRESSION: "none",
    };
    const saved = await runSave(saveEnv);
    assert.equal(saved.saved, true);

    const wsRestore = path.join(tmp, "ws-utf8-restore");
    fs.mkdirSync(wsRestore, { recursive: true });
    const outRestore = path.join(tmp, "out-utf8-restore.txt");
    const restored = await runRestore({
      ...saveEnv,
      GITHUB_WORKSPACE: wsRestore,
      GITHUB_OUTPUT: outRestore,
    });
    assert.equal(restored.hit, true);
    assert.equal(restored.matchedKey, utf8Key);
    assert.equal(fs.readFileSync(path.join(wsRestore, "a", "child", "f.txt"), "utf8"), "1");

    // Corrupt archive payload on restore -> emits cache-hit=false cleanly (or throws on fail-on-cache-miss).
    blobs.set("corrupt-key", {
      data: Buffer.from("not-a-valid-zstd-or-tar-stream"),
      compression: "zstd",
      scope: "refs/heads/main",
      branch: "main",
      viaShared: false,
    });
    const outCorrupt = path.join(tmp, "out-corrupt.txt");
    const corruptRes = await runRestore({
      ...saveEnv,
      GITHUB_WORKSPACE: path.join(tmp, "ws-corrupt"),
      GITHUB_OUTPUT: outCorrupt,
      INPUT_KEY: "corrupt-key",
    });
    assert.equal(corruptRes.hit, false);
    assert.equal(corruptRes.reason, "extract_error");
    assert.equal(parseFileCommands(outCorrupt)["cache-hit"], "false");

    await assert.rejects(
      () =>
        runRestore({
          ...saveEnv,
          GITHUB_WORKSPACE: path.join(tmp, "ws-corrupt-fail"),
          GITHUB_OUTPUT: path.join(tmp, "out-corrupt-fail.txt"),
          INPUT_KEY: "corrupt-key",
          "INPUT_FAIL-ON-CACHE-MISS": "true",
        }),
      /restore extraction failed/,
    );
  });

  // Streaming corrupt body that never EOFs on its own must have its input stream destroyed
  // immediately when zstd exits early so the event loop / HTTP socket cannot leak.
  const openCorrupt = new Readable({
    read() {
      // Asynchronously stream corrupt chunks without ever pushing null (simulates an open TCP socket).
      setTimeout(() => {
        if (!this.destroyed) {
          this.push(Buffer.alloc(64 * 1024, 0x41));
        }
      }, 2);
    },
  });
  const wsStreamCorrupt = path.join(tmp, "ws-stream-corrupt");
  fs.mkdirSync(wsStreamCorrupt, { recursive: true });
  await assert.rejects(
    () =>
      extractArchiveStream({
        inputStream: openCorrupt,
        extractRoot: wsStreamCorrupt,
        compression: "zstd",
      }),
    /exited with/,
  );
  assert.equal(openCorrupt.destroyed, true);

  fs.rmSync(tmp, { recursive: true, force: true });
});
