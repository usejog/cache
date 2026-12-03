import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const VALID_SHARES = new Set(["branch", "shared", "private"]);
export const VALID_CROSS_BRANCH = new Set(["exact", "all", "none"]);
export const VALID_COMPRESSIONS = new Set(["zstd", "zstd-fast", "none"]);

export const STATE_PRIMARY_KEY = "JOG_CACHE_PRIMARY_KEY";
export const STATE_MATCHED_KEY = "JOG_CACHE_MATCHED_KEY";
export const STATE_EXACT_HIT = "JOG_CACHE_EXACT_HIT";
export const STATE_SKIP_SAVE = "JOG_CACHE_SKIP_SAVE";
export const STATE_PATHS = "JOG_CACHE_PATHS";
export const STATE_SHARE = "JOG_CACHE_SHARE";
export const STATE_COMPRESSION = "JOG_CACHE_COMPRESSION";

export function getInput(name, { required = false, defaultValue = "" } = {}, env = process.env) {
  const key = `INPUT_${name.replace(/ /g, "_").toUpperCase()}`;
  const raw = env[key];
  const val = raw === undefined ? defaultValue : raw.trim();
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

function appendFileCommand(filePath, name, value) {
  if (!filePath) return;
  const text = String(value);
  // Use a unique heredoc delimiter so multiline or special values cannot inject commands.
  const delimiter = `JOG_EOF_${process.pid}_${Math.random().toString(16).slice(2)}`;
  fs.appendFileSync(filePath, `${name}<<${delimiter}${os.EOL}${text}${os.EOL}${delimiter}${os.EOL}`, "utf8");
}

export function setOutput(name, value, env = process.env) {
  appendFileCommand(env.GITHUB_OUTPUT, name, value);
}

export function saveState(name, value, env = process.env) {
  appendFileCommand(env.GITHUB_STATE, name, value);
}

export function getState(name, env = process.env) {
  return env[`STATE_${name}`] ?? "";
}

export function info(message) {
  process.stdout.write(`${message}\n`);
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
  if (n < 1024) return `${n} B`;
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

/**
 * Resolves the local Jog host `jog-cache` origin (`http://<gw>:8480`) and runner name.
 * Returns `null` on non-Jog runners so the action degrades gracefully.
 */
export function resolveJogCacheEndpoint(env = process.env) {
  const runnerName = (env.RUNNER_NAME || "").trim();
  let origin = (env.JOG_CACHE_ORIGIN || "").trim();

  if (!origin && env.JOG_CACHE_URL) {
    try {
      const parsed = new URL(env.JOG_CACHE_URL.trim());
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        origin = `${parsed.protocol}//${parsed.host}`;
      }
    } catch {
      // Ignore malformed JOG_CACHE_URL
    }
  }

  for (const candidate of [env.ACTIONS_CACHE_URL, env.ACTIONS_RESULTS_URL]) {
    if (origin || !candidate) continue;
    try {
      const parsed = new URL(candidate.trim());
      if (parsed.port === "8480" && (parsed.protocol === "http:" || parsed.protocol === "https:")) {
        origin = `${parsed.protocol}//${parsed.host}`;
      }
    } catch {
      // Ignore malformed URL
    }
  }

  if (!origin && env.JOG_CACHE_ORIGIN_FILE) {
    try {
      origin = fs.readFileSync(env.JOG_CACHE_ORIGIN_FILE, "utf8").trim();
    } catch {
      // File absent
    }
  }

  if (!origin) {
    try {
      const defaultFile = "/etc/jog/cache-origin";
      if (fs.existsSync(defaultFile)) {
        origin = fs.readFileSync(defaultFile, "utf8").trim();
      }
    } catch {
      // Not a Jog VM
    }
  }

  if (!origin) return null;
  const cleaned = origin.replace(/\/+$/, "");
  if (!runnerName) return null;
  return { origin: cleaned, runnerName };
}

export function resolveWorkspace(env = process.env) {
  return path.resolve(env.GITHUB_WORKSPACE || process.cwd());
}
