import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";

const HEADER_RUNNER = "X-Jog-Runner";

// Socket idle timeouts derived from host cache limits:
// - 30s control-plane RPC timeout -> 45s client metadata ceiling
// - 2m streaming idle ceiling between verified 16 MiB chunks
// - 10m R2 upload ceiling + reserve/commit -> 12m save idle ceiling
const MAX_JSON_RESPONSE_BYTES = 1024 * 1024;
const DEFAULT_METADATA_TIMEOUT_MS = 45_000;
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 120_000;
const DEFAULT_SAVE_IDLE_TIMEOUT_MS = 12 * 60 * 1000;
// Bounded retry policy for transient 502/503/504 and socket errors:
// - jog-cache holds a runner for 5-10s (controlHoldShortest..controlHoldLongest)
//   after Control returns 503 unavailable, so 1 + 2 + 4 + 6 = 13s base backoff
//   spans past a full hold.
// - Retry-After is honored up to MAX_RETRY_AFTER_MS (12s) per attempt.
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_RETRY_DELAYS_MS = [1000, 2000, 4000, 6000];
const MAX_RETRY_AFTER_MS = 12_000;

// RFC 9110 §5.6.7 HTTP-date formats (IMF-fixdate, obsolete RFC 850, and asctime).
// Matching explicitly avoids V8's permissive Date.parse accepting bare numbers like "-2099".
const HTTP_DATE_IMF_OR_RFC850 =
  /^(?:[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4}|[A-Za-z]+, \d{2}-[A-Za-z]{3}-\d{2}) \d{2}:\d{2}:\d{2} GMT$/;
const HTTP_DATE_ASCTIME =
  /^[A-Za-z]{3} [A-Za-z]{3} (?:\d{2}| \d) \d{2}:\d{2}:\d{2} \d{4}$/;

class TimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = "TimeoutError";
  }
}

function transportFor(url) {
  return url.protocol === "https:" ? https : http;
}

function readJsonBody(res, maxBytes = MAX_JSON_RESPONSE_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const doneResolve = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const doneReject = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    res.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        const err = new Error("JSON response exceeded limit");
        res.destroy(err);
        doneReject(err);
        return;
      }
      chunks.push(chunk);
    });
    res.on("error", doneReject);
    res.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text) return doneResolve({});
      try {
        doneResolve(JSON.parse(text));
      } catch {
        doneResolve({ raw: text });
      }
    });
    res.on("close", () => {
      doneReject(new Error("Cache response stream closed before completion"));
    });
  });
}

function parseRetryAfterMs(headers, nowMs = Date.now()) {
  const raw = headers?.["retry-after"];
  if (typeof raw !== "string") return undefined;
  const value = raw.trim();
  if (!value) return undefined;

  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    return Math.min(MAX_RETRY_AFTER_MS, seconds * 1000);
  }

  let parsedMs = Number.NaN;
  if (HTTP_DATE_IMF_OR_RFC850.test(value)) {
    parsedMs = Date.parse(value);
  } else if (HTTP_DATE_ASCTIME.test(value)) {
    parsedMs = Date.parse(`${value} GMT`);
  }
  if (!Number.isFinite(parsedMs) || !Number.isFinite(nowMs)) return undefined;

  const deltaMs = parsedMs - nowMs;
  if (deltaMs < 0) return undefined;
  return Math.min(MAX_RETRY_AFTER_MS, deltaMs);
}

function classifyError(status, headers, body, nowMs = Date.now()) {
  if (status === 403 && headers["jog-narrowed"] === "refused") {
    return { kind: "narrowed", status, code: "narrowed" };
  }
  if (status === 403 && body?.error === "blob_cache_disabled") {
    return { kind: "disabled", status, code: "blob_cache_disabled" };
  }
  if (status === 503 && body?.error === "blob_cache_not_configured") {
    return { kind: "not_configured", status, code: "blob_cache_not_configured" };
  }
  const retryAfterMs = parseRetryAfterMs(headers, nowMs);
  return {
    kind: "error",
    status,
    code: body?.error || `http_${status}`,
    message: body?.message || body?.error || `HTTP ${status}`,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

function isRetryableResult(result) {
  if (result.kind !== "error") return false;
  return result.status === 502 || result.status === 503 || result.status === 504;
}

function sleep(ms) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withBoundedRetry(
  fn,
  {
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
    sleepFn = sleep,
  } = {},
) {
  assert.ok(Number.isInteger(maxAttempts) && maxAttempts >= 1 && maxAttempts <= 6, "maxAttempts out of range");
  assert.ok(typeof sleepFn === "function", "sleepFn must be a function");
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let retryAfterMs;
    try {
      const result = await fn();
      if (!isRetryableResult(result) || attempt + 1 === maxAttempts) {
        return result;
      }
      retryAfterMs = result.retryAfterMs;
    } catch (err) {
      if (err instanceof TimeoutError || err instanceof assert.AssertionError || attempt + 1 === maxAttempts) {
        throw err;
      }
    }
    const baseDelayMs = retryDelaysMs[attempt] ?? retryDelaysMs[retryDelaysMs.length - 1] ?? 0;
    const delayMs =
      retryAfterMs !== undefined && retryAfterMs > 0
        ? Math.max(baseDelayMs, Math.min(MAX_RETRY_AFTER_MS, retryAfterMs))
        : baseDelayMs;
    await sleepFn(delayMs);
  }
  assert.fail("unreachable: withBoundedRetry always returns or throws");
}

function requestRestoreOnce({
  origin,
  runnerName,
  key,
  restoreKeys,
  crossBranch,
  protectedReadPr = "none",
  shareWithProtected = false,
  lookupOnly,
  metadataTimeoutMs,
  streamIdleTimeoutMs,
  nowFn = Date.now,
}) {
  const url = new URL("/jog-cache/v1/restore", origin);
  const payload = Buffer.from(
    JSON.stringify({
      key,
      restore_keys: restoreKeys,
      cross_branch: crossBranch,
      protected_read_pr: protectedReadPr,
      share_with_protected: Boolean(shareWithProtected),
      lookup_only: Boolean(lookupOnly),
    }),
    "utf8",
  );

  return new Promise((resolve, reject) => {
    let settled = false;
    let activeStream = null;
    let currentTimeoutMs = metadataTimeoutMs;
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
            req.setTimeout(0);
            finishResolve(classifyError(status, res.headers, body, nowFn()));
            return;
          }
          if (contentType.includes("application/json")) {
            const body = await readJsonBody(res);
            req.setTimeout(0);
            if (!body.hit) {
              finishResolve({
                kind: "miss",
                skippedLowerTiersForProtected: Boolean(body.skipped_lower_tiers_for_protected),
              });
              return;
            }
            finishResolve({
              kind: "lookup_hit",
              matchedKey: body.matched_key || "",
              matchedScope: body.matched_scope || "",
              matchedBranch: body.matched_branch || "",
              exactMatch: Boolean(body.is_exact),
              viaShared: Boolean(body.matched_via_shared),
              matchedViaPrToProtected: Boolean(body.matched_via_pr_to_protected),
              compression: body.compression || "zstd",
              compressedBytes: Number(body.compressed_bytes || 0),
              source: body.source || "lookup",
              skippedLowerTiersForProtected: Boolean(body.skipped_lower_tiers_for_protected),
            });
            return;
          }

          if (res.headers["x-jog-cache-hit"] !== "true") {
            res.destroy();
            req.setTimeout(0);
            finishResolve({
              kind: "error",
              status,
              code: "unexpected_response",
              message: `unexpected non-cache 200 response (${contentType || "no content-type"})`,
            });
            return;
          }

          // Binary archive hit stream (`application/octet-stream`).
          // Switch from the pre-header metadata timeout to the streaming idle timeout.
          let matchedKey = String(res.headers["x-jog-cache-key"] || "");
          if (String(res.headers["x-jog-cache-key-encoding"] || "").toLowerCase() === "percent") {
            try {
              matchedKey = decodeURIComponent(matchedKey);
            } catch {
              // Keep raw header if malformed
            }
          }
          activeStream = res;
          currentTimeoutMs = streamIdleTimeoutMs;
          req.setTimeout(streamIdleTimeoutMs);
          res.once("end", () => req.setTimeout(0));
          res.once("close", () => req.setTimeout(0));
          finishResolve({
            kind: "stream_hit",
            stream: res,
            matchedKey,
            matchedScope: String(res.headers["x-jog-cache-scope"] || ""),
            matchedBranch: String(res.headers["x-jog-cache-branch"] || ""),
            exactMatch: res.headers["x-jog-cache-exact"] === "true",
            viaShared: res.headers["x-jog-cache-shared"] === "true",
            matchedViaPrToProtected: res.headers["x-jog-cache-pr-to-protected"] === "true",
            compression: String(res.headers["x-jog-cache-compression"] || "zstd"),
            compressedBytes: Number(res.headers["content-length"] || 0),
            source: String(res.headers["x-jog-cache-source"] || "r2"),
          });
        } catch (err) {
          req.setTimeout(0);
          finishReject(err);
        }
      },
    );

    req.on("timeout", () => {
      const timeoutErr = new TimeoutError(`Cache restore timed out after ${currentTimeoutMs}ms`);
      if (activeStream && !activeStream.destroyed) {
        activeStream.destroy(timeoutErr);
      } else {
        req.destroy(timeoutErr);
      }
    });
    req.setTimeout(metadataTimeoutMs);
    req.on("error", (err) => {
      if (!settled) finishReject(err);
    });
    req.end(payload);
  });
}

/**
 * Calls `POST <origin>/jog-cache/v1/restore` with bounded retries for transient
 * connection or gateway errors before archive streaming begins.
 */
export function requestRestore({
  origin,
  runnerName,
  key,
  restoreKeys,
  crossBranch,
  protectedReadPr = "none",
  shareWithProtected = false,
  lookupOnly,
  metadataTimeoutMs = DEFAULT_METADATA_TIMEOUT_MS,
  streamIdleTimeoutMs = DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
  sleepFn = sleep,
  nowFn = Date.now,
}) {
  assert.ok(typeof origin === "string" && origin.length > 0, "origin is required");
  assert.ok(typeof runnerName === "string" && runnerName.length > 0, "runnerName is required");
  assert.ok(typeof key === "string" && key.length > 0, "key is required");
  assert.ok(Number.isFinite(metadataTimeoutMs) && metadataTimeoutMs > 0, "metadataTimeoutMs must be positive");
  assert.ok(Number.isFinite(streamIdleTimeoutMs) && streamIdleTimeoutMs > 0, "streamIdleTimeoutMs must be positive");
  assert.ok(typeof nowFn === "function", "nowFn must be a function");
  return withBoundedRetry(
    () =>
      requestRestoreOnce({
        origin,
        runnerName,
        key,
        restoreKeys,
        crossBranch,
        protectedReadPr,
        shareWithProtected,
        lookupOnly,
        metadataTimeoutMs,
        streamIdleTimeoutMs,
        nowFn,
      }),
    { maxAttempts, retryDelaysMs, sleepFn },
  );
}

function requestSaveCheckOnce({ origin, runnerName, key, share, shareWithProtected = false, timeoutMs, nowFn = Date.now }) {
  const url = new URL("/jog-cache/v1/save/check", origin);
  const payload = Buffer.from(
    JSON.stringify({ key, share, share_with_protected: Boolean(shareWithProtected) }),
    "utf8",
  );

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
          "Content-Type": "application/json",
          "Content-Length": String(payload.length),
          [HEADER_RUNNER]: runnerName,
        },
      },
      async (res) => {
        try {
          const status = res.statusCode || 0;
          const body = await readJsonBody(res);
          req.setTimeout(0);
          if (status !== 200) {
            finishResolve(classifyError(status, res.headers, body, nowFn()));
            return;
          }
          finishResolve({ kind: "ok", body });
        } catch (err) {
          req.setTimeout(0);
          finishReject(err);
        }
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new TimeoutError(`Cache save pre-check timed out after ${timeoutMs}ms`));
    });
    req.on("error", finishReject);
    req.end(payload);
  });
}

/**
 * Calls `POST <origin>/jog-cache/v1/save/check` before tarring paths so duplicate
 * or in-progress saves skip archive creation completely.
 */
export function requestSaveCheck({
  origin,
  runnerName,
  key,
  share,
  shareWithProtected = false,
  timeoutMs = DEFAULT_METADATA_TIMEOUT_MS,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
  sleepFn = sleep,
  nowFn = Date.now,
}) {
  assert.ok(typeof origin === "string" && origin.length > 0, "origin is required");
  assert.ok(typeof runnerName === "string" && runnerName.length > 0, "runnerName is required");
  assert.ok(typeof key === "string" && key.length > 0, "key is required");
  assert.ok(Number.isFinite(timeoutMs) && timeoutMs > 0, "timeoutMs must be positive");
  assert.ok(typeof nowFn === "function", "nowFn must be a function");
  return withBoundedRetry(
    () => requestSaveCheckOnce({ origin, runnerName, key, share, shareWithProtected, timeoutMs, nowFn }),
    { maxAttempts, retryDelaysMs, sleepFn },
  );
}

/**
 * Streams a compressed archive directly into `POST <origin>/jog-cache/v1/save`.
 */
export function requestSaveStream({
  origin,
  runnerName,
  key,
  share,
  shareWithProtected = false,
  compression,
  uncompressedBytes,
  archiveStream,
  onEarlyResponse,
  timeoutMs = DEFAULT_SAVE_IDLE_TIMEOUT_MS,
}) {
  assert.ok(typeof origin === "string" && origin.length > 0, "origin is required");
  assert.ok(typeof runnerName === "string" && runnerName.length > 0, "runnerName is required");
  assert.ok(typeof key === "string" && key.length > 0, "key is required");
  assert.ok(Number.isFinite(timeoutMs) && timeoutMs > 0, "timeoutMs must be positive");

  const url = new URL("/jog-cache/v1/save", origin);
  const safeUncompressed = Number.isFinite(Number(uncompressedBytes))
    ? Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(Number(uncompressedBytes))))
    : 0;

  return new Promise((resolve, reject) => {
    let settled = false;
    let gotResponse = false;
    let activeRes = null;
    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      archiveStream.unpipe(req);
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
          ...(shareWithProtected ? { "X-Jog-Cache-Share-With-Protected": "true" } : {}),
          "X-Jog-Cache-Compression": compression,
          "X-Jog-Cache-Uncompressed-Bytes": String(safeUncompressed),
        },
      },
      async (res) => {
        gotResponse = true;
        activeRes = res;
        try {
          const status = res.statusCode || 0;
          // A response received before the request stream has ended means the
          // server answered without consuming the full upload. Stop streaming
          // immediately for any status, including 200, so the archive pipeline
          // can never stall waiting for a dead request to drain.
          const responseBeforeUploadComplete = status !== 200 || !req.writableEnded;
          if (responseBeforeUploadComplete) {
            archiveStream.unpipe(req);
            if (onEarlyResponse) onEarlyResponse();
          }
          const body = await readJsonBody(res);
          req.setTimeout(0);
          if (status !== 200) {
            finishResolve(classifyError(status, res.headers, body));
            if (!req.writableEnded && !req.destroyed) req.destroy();
            return;
          }
          if (responseBeforeUploadComplete && !req.destroyed) req.destroy();
          finishResolve({ kind: "ok", body });
        } catch (err) {
          req.setTimeout(0);
          if (!req.writableEnded && !req.destroyed) req.destroy();
          finishReject(err);
        }
      },
    );

    req.setTimeout(timeoutMs, () => {
      const timeoutErr = new TimeoutError(`Cache save timed out after ${timeoutMs}ms`);
      archiveStream.unpipe(req);
      if (onEarlyResponse) onEarlyResponse();
      if (activeRes && !activeRes.destroyed) activeRes.destroy(timeoutErr);
      req.destroy(timeoutErr);
      finishReject(timeoutErr);
    });
    req.on("error", (err) => {
      // After response headers arrive (e.g. early 413/403), write-side EPIPE/ECONNRESET
      // is expected while `readJsonBody(res)` finishes reading the structured error body.
      if (gotResponse) return;
      finishReject(err);
    });
    archiveStream.on("error", (err) => {
      if (settled) return;
      req.destroy(err);
      finishReject(err);
    });
    archiveStream.pipe(req);
  });
}
