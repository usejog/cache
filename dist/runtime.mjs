import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const VALID_SHARES = new Set(["branch", "pr", "private"]);
export const VALID_MATCH_MODES = new Set(["off", "exact", "prefix"]);
export const VALID_COMPRESSIONS = new Set(["zstd", "zstd-fast", "none"]);

export function shareToWire(share) {
  assert.ok(VALID_SHARES.has(share), `invalid share value: ${share}`);
  return share === "pr" ? "shared" : share;
}

export function wireToShare(wire) {
  return wire === "shared" ? "pr" : String(wire);
}

export function matchModeToWire(mode) {
  assert.ok(VALID_MATCH_MODES.has(mode), `invalid match mode: ${mode}`);
  if (mode === "off") return "none";
  if (mode === "prefix") return "all";
  return "exact";
}

export function validateShareInput(share) {
  if (!VALID_SHARES.has(share)) {
    const hint = share === "shared" ? " (use 'pr' to share across same-repo PRs and internal branches)" : "";
    throw new Error(`Invalid input 'share': '${share}'. Expected one of: branch, pr, private${hint}.`);
  }
}

export function validateMatchModeInput(name, value) {
  if (!VALID_MATCH_MODES.has(value)) {
    let hint = "";
    if (name === "cross-branch") {
      hint = value === "all" ? " (use 'prefix' to include restore-keys)" : value === "none" ? " (use 'off')" : "";
    } else if (name === "promote") {
      hint =
        value === "true"
          ? " (use 'exact' to match exact keys or 'prefix' to include restore-keys)"
          : value === "false"
            ? " (use 'off')"
            : "";
    }
    const order = name === "cross-branch" ? "exact, prefix, off" : "off, exact, prefix";
    throw new Error(`Invalid input '${name}': '${value}'. Expected one of: ${order}${hint}.`);
  }
}

export function validateCompressionInput(compression) {
  if (!VALID_COMPRESSIONS.has(compression)) {
    throw new Error(`Invalid input 'compression': '${compression}'. Expected one of: zstd, zstd-fast, none.`);
  }
}

// Jog cache protocol key and restore-key limits.
export const MAX_KEY_BYTES = 512;
export const MAX_RESTORE_KEYS = 16;

const MAX_DELIMITER_ATTEMPTS = 16;

export const STATE_PRIMARY_KEY = "JOG_CACHE_PRIMARY_KEY";
export const STATE_EXACT_HIT = "JOG_CACHE_EXACT_HIT";
export const STATE_SKIP_SAVE = "JOG_CACHE_SKIP_SAVE";
export const STATE_PATHS = "JOG_CACHE_PATHS";
export const STATE_SHARE = "JOG_CACHE_SHARE";
export const STATE_PROMOTE = "JOG_CACHE_PROMOTE";
export const STATE_COMPRESSION = "JOG_CACHE_COMPRESSION";

export function getInput(name, { required = false, defaultValue = "" } = {}, env = process.env) {
  assert.ok(typeof name === "string" && name.length > 0, "input name must be non-empty");
  assert.ok(env && typeof env === "object", "env must be an object");
  const key = `INPUT_${name.replace(/ /g, "_").toUpperCase()}`;
  const raw = env[key];
  const trimmed = raw === undefined ? "" : String(raw).trim();
  const val = trimmed.length === 0 ? defaultValue : trimmed;
  if (required && val.length === 0) {
    throw new Error(`Input required and not supplied: ${name}`);
  }
  return val;
}

export function getMultilineInput(name, options = {}, env = process.env) {
  const raw = getInput(name, options, env);
  if (!raw) return [];
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function getBooleanInput(name, { defaultValue = false } = {}, env = process.env) {
  const raw = getInput(name, { defaultValue: defaultValue ? "true" : "false" }, env).toLowerCase();
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(`Input '${name}' must be 'true' or 'false', got '${raw}'`);
}

function hasControlChars(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validates a cache key or restore-key prefix against Jog's server contract:
 * non-empty, <= 512 UTF-8 bytes, no commas, and no ASCII control characters.
 */
export function validateCacheKey(key, label = "key") {
  if (typeof key !== "string" || key.length === 0) {
    throw new Error(`Invalid input '${label}': cache key must not be empty.`);
  }
  const byteLength = Buffer.byteLength(key, "utf8");
  if (byteLength > MAX_KEY_BYTES) {
    throw new Error(
      `Invalid input '${label}': cache key is ${byteLength} UTF-8 bytes, exceeding the ${MAX_KEY_BYTES}-byte limit.`,
    );
  }
  if (key.includes(",") || hasControlChars(key)) {
    throw new Error(
      `Invalid input '${label}': cache key must not contain commas or ASCII control characters.`,
    );
  }
}

export function validateRestoreKeys(restoreKeys) {
  assert.ok(Array.isArray(restoreKeys), "restoreKeys must be an array");
  if (restoreKeys.length > MAX_RESTORE_KEYS) {
    throw new Error(
      `Invalid input 'restore-keys': received ${restoreKeys.length} entries, exceeding the limit of ${MAX_RESTORE_KEYS}.`,
    );
  }
  for (const prefix of restoreKeys) {
    validateCacheKey(prefix, "restore-keys");
  }
}

function appendFileCommand(filePath, name, value) {
  if (!filePath) return;
  assert.ok(
    typeof name === "string" && name.length > 0 && !/[=<\r\n]/.test(name),
    `invalid GitHub file command name: ${name}`,
  );
  const text = value == null ? "" : String(value);
  // Cryptographic delimiter + collision check prevents injection across multiline values.
  let delimiter = "";
  for (let attempt = 0; attempt < MAX_DELIMITER_ATTEMPTS; attempt += 1) {
    const candidate = `JOG_EOF_${crypto.randomBytes(16).toString("hex")}`;
    if (!text.includes(candidate)) {
      delimiter = candidate;
      break;
    }
  }
  assert.ok(delimiter.length > 0, "failed to generate collision-free heredoc delimiter");
  fs.appendFileSync(filePath, `${name}<<${delimiter}${os.EOL}${text}${os.EOL}${delimiter}${os.EOL}`, "utf8");
}

export function setOutput(name, value, env = process.env) {
  appendFileCommand(env.GITHUB_OUTPUT, name, value);
}

export function saveState(name, value, env = process.env) {
  appendFileCommand(env.GITHUB_STATE, name, value);
}

export function getState(name, env = process.env) {
  assert.ok(typeof name === "string" && name.length > 0, "state name must be non-empty");
  return env[`STATE_${name}`] ?? "";
}

function sanitizeSingleLine(message) {
  return String(message).replace(/[\r\n]+/g, " ");
}

export function info(message) {
  process.stdout.write(`${sanitizeSingleLine(message)}\n`);
}

export function notice(message) {
  process.stdout.write(`::notice::${escapeCommandValue(message)}\n`);
}

export function warning(message) {
  process.stdout.write(`::warning::${escapeCommandValue(message)}\n`);
}

export function error(message) {
  process.stdout.write(`::error::${escapeCommandValue(message)}\n`);
}

function escapeCommandValue(s) {
  return String(s).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return "0 B";
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = n / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[idx]}`;
}

export function formatThroughput(bytes, durationMs) {
  if (durationMs <= 0 || bytes <= 0) return "";
  const bps = (bytes * 1000) / durationMs;
  return `${formatBytes(bps)}/s`;
}

export function formatDuration(ms) {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function parseHttpOrigin(raw, { requirePort8480 = false } = {}) {
  if (!raw || typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "";
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    return "";
  }
  if (requirePort8480 && parsed.port !== "8480") {
    return "";
  }
  // Construct origin from protocol + host only so path, query, and any userinfo are stripped.
  return `${parsed.protocol}//${parsed.host}`;
}

/**
 * Resolves the local Jog host `jog-cache` origin (`http://<gw>:8480`) and runner name.
 * Returns `null` on non-Jog runners so the action degrades gracefully.
 */
export function resolveJogCacheEndpoint(env = process.env) {
  const runnerName = (env.RUNNER_NAME || "").trim();
  if (!runnerName || hasControlChars(runnerName)) return null;

  const origin =
    parseHttpOrigin(env.JOG_CACHE_URL) ||
    parseHttpOrigin(env.ACTIONS_CACHE_URL, { requirePort8480: true }) ||
    parseHttpOrigin(env.ACTIONS_RESULTS_URL, { requirePort8480: true });

  if (!origin) return null;
  return { origin, runnerName };
}

export function resolveWorkspace(env = process.env) {
  return path.resolve(env.GITHUB_WORKSPACE || process.cwd());
}

export function resolveHomeDir(env = process.env) {
  return path.resolve(env.HOME || os.homedir());
}

export function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    const argvReal = fs.realpathSync(process.argv[1]);
    return metaUrl === pathToFileURL(argvReal).href;
  } catch {
    return metaUrl === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}
