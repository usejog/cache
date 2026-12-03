import http from "node:http";
import https from "node:https";

const HEADER_RUNNER = "X-Jog-Runner";

function transportFor(url) {
  return url.protocol === "https:" ? https : http;
}

function readJsonBody(res, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    res.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        res.destroy(new Error("JSON response exceeded limit"));
        return;
      }
      chunks.push(chunk);
    });
    res.on("error", reject);
    res.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        resolve({ raw: text });
      }
    });
  });
}

function classifyError(status, headers, body) {
  if (status === 403 && headers["jog-narrowed"] === "refused") {
    return { kind: "narrowed", status, code: "narrowed" };
  }
  if (status === 403 && body?.error === "blob_cache_disabled") {
    return { kind: "disabled", status, code: "blob_cache_disabled" };
  }
  if (status === 503 && body?.error === "blob_cache_not_configured") {
    return { kind: "not_configured", status, code: "blob_cache_not_configured" };
  }
  return {
    kind: "error",
    status,
    code: body?.error || `http_${status}`,
    message: body?.message || body?.error || `HTTP ${status}`,
  };
}

/**
 * Calls `POST <origin>/jog-cache/v1/restore`.
 * Returns:
 * - `{ kind: "miss", skippedLowerTiersForProtected }`
 * - `{ kind: "lookup_hit", matchedKey, matchedScope, matchedBranch, exactMatch, viaShared, compression, compressedBytes, source }`
 * - `{ kind: "stream_hit", stream, matchedKey, matchedScope, matchedBranch, exactMatch, viaShared, compression, compressedBytes, source }`
 * - `{ kind: "disabled" | "not_configured" | "error", ... }`
 */
export function requestRestore({ origin, runnerName, key, restoreKeys, crossBranch, lookupOnly }) {
  const url = new URL("/jog-cache/v1/restore", origin);
  const payload = Buffer.from(
    JSON.stringify({
      key,
      restore_keys: restoreKeys,
      cross_branch: crossBranch,
      lookup_only: Boolean(lookupOnly),
    }),
    "utf8",
  );

  return new Promise((resolve, reject) => {
    const req = transportFor(url).request(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(payload.length),
          [HEADER_RUNNER]: runnerName,
        },
      },
      async (res) => {
        try {
          const status = res.statusCode || 0;
          const contentType = (res.headers["content-type"] || "").toLowerCase();
          if (status !== 200) {
            const body = await readJsonBody(res);
            resolve(classifyError(status, res.headers, body));
            return;
          }
          if (contentType.includes("application/json")) {
            const body = await readJsonBody(res);
            if (!body.hit) {
              resolve({
                kind: "miss",
                skippedLowerTiersForProtected: Boolean(body.skipped_lower_tiers_for_protected),
              });
              return;
            }
            resolve({
              kind: "lookup_hit",
              matchedKey: body.matched_key || "",
              matchedScope: body.matched_scope || "",
              matchedBranch: body.matched_branch || "",
              exactMatch: Boolean(body.is_exact),
              viaShared: Boolean(body.matched_via_shared),
              compression: body.compression || "zstd",
              compressedBytes: Number(body.compressed_bytes || 0),
              source: body.source || "lookup",
              skippedLowerTiersForProtected: Boolean(body.skipped_lower_tiers_for_protected),
            });
            return;
          }

          // Binary archive hit stream (`application/octet-stream`)
          let matchedKey = String(res.headers["x-jog-cache-key"] || "");
          if (String(res.headers["x-jog-cache-key-encoding"] || "").toLowerCase() === "percent") {
            try {
              matchedKey = decodeURIComponent(matchedKey);
            } catch {
              // Keep raw header if malformed
            }
          }
          resolve({
            kind: "stream_hit",
            stream: res,
            matchedKey,
            matchedScope: String(res.headers["x-jog-cache-scope"] || ""),
            matchedBranch: String(res.headers["x-jog-cache-branch"] || ""),
            exactMatch: res.headers["x-jog-cache-exact"] === "true",
            viaShared: res.headers["x-jog-cache-shared"] === "true",
            compression: String(res.headers["x-jog-cache-compression"] || "zstd"),
            compressedBytes: Number(res.headers["content-length"] || 0),
            source: String(res.headers["x-jog-cache-source"] || "r2"),
          });
        } catch (err) {
          reject(err);
        }
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

/**
 * Calls `POST <origin>/jog-cache/v1/save/check` before tarring paths so duplicate
 * or in-progress saves skip archive creation completely.
 */
export function requestSaveCheck({ origin, runnerName, key, share }) {
  const url = new URL("/jog-cache/v1/save/check", origin);
  const payload = Buffer.from(JSON.stringify({ key, share }), "utf8");

  return new Promise((resolve, reject) => {
    const req = transportFor(url).request(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(payload.length),
          [HEADER_RUNNER]: runnerName,
        },
      },
      async (res) => {
        try {
          const status = res.statusCode || 0;
          const body = await readJsonBody(res);
          if (status !== 200) {
            resolve(classifyError(status, res.headers, body));
            return;
          }
          resolve({ kind: "ok", body });
        } catch (err) {
          reject(err);
        }
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

/**
 * Streams a compressed archive directly into `POST <origin>/jog-cache/v1/save`.
 */
export function requestSaveStream({
  origin,
  runnerName,
  key,
  share,
  compression,
  uncompressedBytes,
  archiveStream,
  onEarlyResponse,
}) {
  const url = new URL("/jog-cache/v1/save", origin);

  return new Promise((resolve, reject) => {
    let settled = false;
    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const req = transportFor(url).request(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          [HEADER_RUNNER]: runnerName,
          "X-Jog-Cache-Key": encodeURIComponent(key),
          "X-Jog-Cache-Key-Encoding": "percent",
          "X-Jog-Cache-Share": share,
          "X-Jog-Cache-Compression": compression,
          "X-Jog-Cache-Uncompressed-Bytes": String(uncompressedBytes || 0),
        },
      },
      async (res) => {
        try {
          const status = res.statusCode || 0;
          if (status !== 200) {
            archiveStream.unpipe(req);
            if (onEarlyResponse) onEarlyResponse();
          }
          const body = await readJsonBody(res);
          if (status !== 200) {
            finishResolve(classifyError(status, res.headers, body));
            if (!req.writableEnded && !req.destroyed) req.destroy();
            return;
          }
          finishResolve({ kind: "ok", body });
        } catch (err) {
          if (!req.writableEnded && !req.destroyed) req.destroy();
          finishReject(err);
        }
      },
    );
    req.on("error", finishReject);
    archiveStream.on("error", (err) => {
      if (settled) return;
      req.destroy(err);
      finishReject(err);
    });
    archiveStream.pipe(req);
  });
}
