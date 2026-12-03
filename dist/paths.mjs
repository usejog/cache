import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Maximum filesystem entries visited during glob expansion so huge trees stay bounded. */
const MAX_WALK_ENTRIES = 1_000_000;

/**
 * Expands leading `~` or `~/` to the current home directory.
 */
export function expandTilde(rawPath, homeDir = os.homedir()) {
  if (rawPath === "~") return homeDir;
  if (rawPath.startsWith("~/")) return path.join(homeDir, rawPath.slice(2));
  return rawPath;
}

function hasGlobMeta(p) {
  return /[*?]/.test(p);
}

/**
 * Converts a glob pattern (`*`, `**`, `?`) into a RegExp.
 */
export function globToRegExp(pattern) {
  const norm = pattern.split(path.sep).join("/");
  let out = "^";
  for (let i = 0; i < norm.length; i += 1) {
    const ch = norm[i];
    if (ch === "*") {
      if (norm[i + 1] === "*") {
        if (norm[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += "$";
  return new RegExp(out);
}

function staticPrefixDir(absPattern) {
  const parts = absPattern.split(path.sep);
  const kept = [];
  for (const part of parts) {
    if (hasGlobMeta(part)) break;
    kept.push(part);
  }
  if (kept.length === 0) return path.sep;
  if (kept.length === 1 && kept[0] === "") return path.sep;
  return kept.join(path.sep);
}

/**
 * Iterative (zero-recursion) bounded glob matcher.
 */
function expandGlobPattern(absPattern) {
  const rootDir = staticPrefixDir(absPattern);
  if (!fs.existsSync(rootDir)) return [];

  const matcher = globToRegExp(absPattern);
  const matches = [];
  const stack = [rootDir];
  let visited = 0;

  while (stack.length > 0) {
    const current = stack.pop();
    visited += 1;
    if (visited > MAX_WALK_ENTRIES) {
      throw new Error(`Cache path expansion exceeded ${MAX_WALK_ENTRIES} entries at ${current}`);
    }

    const normCurrent = current.split(path.sep).join("/");
    if (matcher.test(normCurrent)) {
      matches.push(current);
    }

    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;

    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      stack.push(path.join(current, entries[i].name));
    }
  }
  return matches;
}

/**
 * Resolves multiline `path` patterns (supporting `~`, globs, and `!exclusions`)
 * into a deduplicated, sorted list of existing paths to archive plus total
 * uncompressed byte count.
 *
 * Returns `{ rootDir, relativePaths, uncompressedBytes }`:
 * - If every matched path lies inside `workspaceDir`, `rootDir = workspaceDir`
 *   and paths are workspace-relative (portable across runner checkout paths).
 * - If any path lies outside `workspaceDir` (e.g. `~/.cargo`), `rootDir = "/"`
 *   and every path is stored relative to `/` with no leading slash.
 */
export function resolveCachePaths(patterns, workspaceDir, homeDir = os.homedir()) {
  const absWorkspace = path.resolve(workspaceDir);
  const included = new Set();
  const exclusions = [];

  for (const rawLine of patterns) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const isExclude = trimmed.startsWith("!");
    const body = expandTilde(isExclude ? trimmed.slice(1).trim() : trimmed, homeDir);
    if (!body) continue;
    const absTarget = path.isAbsolute(body) ? path.normalize(body) : path.resolve(absWorkspace, body);

    if (isExclude) {
      exclusions.push({
        exact: absTarget,
        regex: globToRegExp(absTarget),
      });
      continue;
    }

    if (hasGlobMeta(absTarget)) {
      for (const m of expandGlobPattern(absTarget)) {
        included.add(m);
      }
    } else if (fs.existsSync(absTarget)) {
      included.add(absTarget);
    }
  }

  // Apply `!` exclusions: drop exact matches, regex matches, or children of excluded dirs.
  // If an exclusion targets a subpath inside an included directory, expand that directory
  // iteratively into non-excluded files so tar never packs the excluded subpath.
  const finalPaths = new Set();
  const isExcluded = (p) => {
    const norm = p.split(path.sep).join("/");
    for (const ex of exclusions) {
      if (p === ex.exact || p.startsWith(ex.exact + path.sep) || ex.regex.test(norm)) {
        return true;
      }
    }
    return false;
  };
  const hasExclusionInside = (dirPath) => {
    for (const ex of exclusions) {
      if (ex.exact.startsWith(dirPath + path.sep)) return true;
      // Glob exclusion could match inside this directory; expand safely.
      if (hasGlobMeta(ex.exact)) return true;
    }
    return false;
  };

  for (const item of included) {
    if (isExcluded(item)) continue;
    let stat;
    try {
      stat = fs.lstatSync(item);
    } catch {
      continue;
    }
    if (stat.isDirectory() && exclusions.length > 0 && hasExclusionInside(item)) {
      const stack = [item];
      let visited = 0;
      while (stack.length > 0) {
        const cur = stack.pop();
        visited += 1;
        if (visited > MAX_WALK_ENTRIES) {
          throw new Error(`Cache exclusion walk exceeded ${MAX_WALK_ENTRIES} entries`);
        }
        if (isExcluded(cur)) continue;
        let st;
        try {
          st = fs.lstatSync(cur);
        } catch {
          continue;
        }
        if (!st.isDirectory()) {
          finalPaths.add(cur);
          continue;
        }
        const children = fs.readdirSync(cur);
        if (children.length === 0) {
          finalPaths.add(cur);
          continue;
        }
        for (let i = children.length - 1; i >= 0; i -= 1) {
          stack.push(path.join(cur, children[i]));
        }
      }
    } else {
      finalPaths.add(item);
    }
  }

  const sortedAbs = Array.from(finalPaths).sort();
  if (sortedAbs.length === 0) {
    return { rootDir: absWorkspace, relativePaths: [], uncompressedBytes: 0 };
  }

  // Prune redundant descendants already covered by any ancestor directory in `kept`.
  // Walking `path.dirname` upward handles lexicographically interleaved siblings
  // (`a`, `a-b`, `a/child`) in O(N * tree depth) instead of O(N^2).
  const kept = new Set();
  const minimal = [];
  for (const p of sortedAbs) {
    let cur = path.dirname(p);
    let covered = false;
    while (true) {
      if (kept.has(cur)) {
        covered = true;
        break;
      }
      const next = path.dirname(cur);
      if (next === cur) break;
      cur = next;
    }
    if (covered) continue;
    kept.add(p);
    minimal.push(p);
  }

  // Always derive `rootDir` with the exact same rule as `resolveExtractRoot` so
  // save and restore agree even when one of several workflow paths did not exist at save time.
  const rootDir = resolveExtractRoot(patterns, absWorkspace, homeDir);
  const relativePaths = minimal.map((p) => {
    const rel = path.relative(rootDir, p);
    return rel === "" ? "." : rel;
  });

  const uncompressedBytes = measureUncompressedBytes(minimal);
  return { rootDir, relativePaths, uncompressedBytes };
}

function measureUncompressedBytes(absPaths) {
  let total = 0;
  const stack = [...absPaths];
  let visited = 0;
  while (stack.length > 0) {
    const cur = stack.pop();
    visited += 1;
    if (visited > MAX_WALK_ENTRIES) break;
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch {
      continue;
    }
    if (st.isFile()) {
      total += st.size;
    } else if (st.isDirectory()) {
      let children;
      try {
        children = fs.readdirSync(cur);
      } catch {
        continue;
      }
      for (let i = children.length - 1; i >= 0; i -= 1) {
        stack.push(path.join(cur, children[i]));
      }
    }
  }
  return total;
}

/**
 * Determines extraction root directory from the requested workflow `path:` patterns:
 * - If every non-excluded pattern resolves inside `workspaceDir`, extract under `workspaceDir`.
 * - Otherwise (e.g. `~/.cargo` or `/opt/...`), extract under `/`.
 */
export function resolveExtractRoot(patterns, workspaceDir, homeDir = os.homedir()) {
  const absWorkspace = path.resolve(workspaceDir);
  for (const rawLine of patterns) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("!")) continue;
    const expanded = expandTilde(trimmed, homeDir);
    if (!expanded) continue;
    const abs = path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(absWorkspace, expanded);
    if (abs !== absWorkspace && !abs.startsWith(absWorkspace + path.sep)) {
      return path.sep;
    }
  }
  return absWorkspace;
}
