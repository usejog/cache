import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Maximum filesystem entries visited across a full cache path resolution. */
export const MAX_WALK_ENTRIES = 1_000_000;
/** POSIX PATH_MAX-derived bound on ancestor directory depth during pruning. */
const MAX_PATH_DEPTH = 4096;

/**
 * Expands leading `~` or `~/` to the target home directory.
 */
export function expandTilde(rawPath, homeDir = os.homedir()) {
  if (rawPath === "~") return homeDir;
  if (rawPath.startsWith("~/")) return path.join(homeDir, rawPath.slice(2));
  return rawPath;
}

function hasGlobMeta(p) {
  return /[*?]/.test(p);
}

function toPosix(p) {
  return path.sep === "/" ? p : p.split(path.sep).join("/");
}

function isPathWithin(child, parent) {
  if (child === parent) return true;
  const prefix = parent.endsWith(path.sep) ? parent : parent + path.sep;
  return child.startsWith(prefix);
}

function lstatOrNull(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch {
    return null;
  }
}

function statOrNull(targetPath) {
  try {
    return fs.statSync(targetPath);
  } catch {
    return null;
  }
}

function readdirDirentsOrNull(dirPath) {
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return null;
  }
}

function isRealDirectory(entry, fullPath) {
  if (entry.isDirectory()) return true;
  if (entry.isFile() || entry.isSymbolicLink()) return false;
  // Fallback for filesystems returning DT_UNKNOWN (e.g. FUSE or overlayfs).
  const st = lstatOrNull(fullPath);
  return st !== null && st.isDirectory();
}

function consumeWalkBudget(budget, contextPath) {
  budget.visited += 1;
  if (budget.visited > budget.limit) {
    throw new Error(`Cache path resolution exceeded ${budget.limit} entries at ${contextPath}`);
  }
}

/**
 * Converts a glob pattern (`*`, `**`, `?`) into a RegExp.
 * When `matchDescendants` is true, matching a directory also matches everything beneath it.
 */
export function globToRegExp(pattern, { matchDescendants = false } = {}) {
  // Collapse repeated slash-bounded `**/` segments so crafted patterns cannot backtrack.
  const norm = toPosix(pattern).replace(/(^|\/)(?:\*\*\/){2,}/g, "$1**/");
  let out = "^";
  for (let i = 0; i < norm.length; i += 1) {
    const ch = norm[i];
    if (ch === "*") {
      if (norm[i + 1] === "*") {
        if (norm[i + 2] === "/" && (i === 0 || norm[i - 1] === "/")) {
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
  if (matchDescendants) {
    out += norm === "/" ? ".*$" : "(?:/.*)?$";
  } else {
    out += "$";
  }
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
 * Iterative (zero-recursion), segment-pruned, bounded glob matcher.
 * - Uses `statSync` on `rootDir` so symlinked prefix directories (e.g. `/tmp` on macOS) work.
 * - Never follows child symlinks during traversal so symlink loops cannot hang the walk.
 * - Avoids descending into directories that cannot match non-`**` prefix segments.
 */
function expandGlobPattern(absPattern, budget) {
  const rootDir = staticPrefixDir(absPattern);
  const rootStat = statOrNull(rootDir);
  if (!rootStat || !rootStat.isDirectory()) return [];

  const relPattern = path.relative(rootDir, absPattern);
  const segments = relPattern.split(path.sep).filter(Boolean);
  assert.ok(segments.length > 0, `glob pattern must have segments after static prefix: ${absPattern}`);

  const firstDoubleStar = segments.findIndex((seg) => seg.includes("**"));
  const prefixCount = firstDoubleStar === -1 ? segments.length : firstDoubleStar;
  const prefixRegexes = segments.slice(0, prefixCount).map((seg) => globToRegExp(seg));

  const matches = [];

  // Phase 1: walk single-segment wildcards (`*`, `?`, literals) at exact depth.
  const seedDirs = [];
  if (prefixCount === 0) {
    seedDirs.push(rootDir);
  } else {
    const stack = [{ dir: rootDir, depth: 0 }];
    while (stack.length > 0) {
      const { dir, depth } = stack.pop();
      const entries = readdirDirentsOrNull(dir);
      if (!entries) continue;
      const segRe = prefixRegexes[depth];
      const isLastPrefix = depth === prefixCount - 1;

      for (let i = entries.length - 1; i >= 0; i -= 1) {
        consumeWalkBudget(budget, dir);
        const entry = entries[i];
        if (!segRe.test(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (isLastPrefix) {
          if (firstDoubleStar === -1) {
            matches.push(full);
          } else if (isRealDirectory(entry, full)) {
            seedDirs.push(full);
          }
        } else if (isRealDirectory(entry, full)) {
          stack.push({ dir: full, depth: depth + 1 });
        }
      }
    }
  }

  if (firstDoubleStar === -1) return matches;

  // Phase 2: iterative `**` subtree walk starting only from matched seed directories.
  const matcher = globToRegExp(absPattern);
  const walkStack = [...seedDirs];
  while (walkStack.length > 0) {
    const current = walkStack.pop();
    const entries = readdirDirentsOrNull(current);
    if (!entries) continue;

    for (let i = entries.length - 1; i >= 0; i -= 1) {
      consumeWalkBudget(budget, current);
      const entry = entries[i];
      const full = path.join(current, entry.name);
      if (matcher.test(toPosix(full))) {
        matches.push(full);
      }
      if (isRealDirectory(entry, full)) {
        walkStack.push(full);
      }
    }
  }

  return matches;
}

function isExcludedBy(p, exclusions) {
  if (exclusions.length === 0) return false;
  const norm = toPosix(p);
  for (const ex of exclusions) {
    if (ex.regex.test(norm)) return true;
  }
  return false;
}

function hasExclusionInside(dirPath, exclusions) {
  for (const ex of exclusions) {
    if (!ex.isGlob) {
      if (ex.exact !== dirPath && isPathWithin(ex.exact, dirPath)) {
        return true;
      }
      continue;
    }

    if (isPathWithin(ex.prefixDir, dirPath)) {
      return true;
    }
    if (!isPathWithin(dirPath, ex.prefixDir)) {
      continue;
    }
    if (ex.hasDoubleStar) {
      return true;
    }

    // For non-`**` glob exclusions (e.g. `!target/*.tmp`), only descend while
    // `dirPath` is strictly shallower than the pattern and matches every leading segment.
    const relParts = path.relative(ex.prefixDir, dirPath).split(path.sep).filter(Boolean);
    if (relParts.length >= ex.suffixRegexes.length) {
      continue;
    }
    let prefixMatches = true;
    for (let k = 0; k < relParts.length; k += 1) {
      if (!ex.suffixRegexes[k].test(relParts[k])) {
        prefixMatches = false;
        break;
      }
    }
    if (prefixMatches) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves multiline `path` patterns (supporting `~`, globs, ordered `!exclusions`,
 * and re-inclusions) into a deduplicated, ancestor-pruned list of existing paths
 * to archive plus total uncompressed byte count.
 *
 * Returns `{ rootDir, rootMode, relativePaths, uncompressedBytes }`:
 * - If every resolved path lies inside `workspaceDir`, `rootMode = "workspace"`,
 *   `rootDir = workspaceDir`, and paths are workspace-relative (portable across
 *   runner checkout paths). Patterns for optional external paths that do not
 *   exist at save time do not force root-relative storage.
 * - If any resolved path lies outside `workspaceDir` (e.g. `~/.cargo`),
 *   `rootMode = "filesystem"`, `rootDir = "/"`, and every path is stored
 *   relative to `/` with no leading slash.
 */
export function resolveCachePaths(
  patterns,
  workspaceDir,
  homeDir = os.homedir(),
  { maxWalkEntries = MAX_WALK_ENTRIES } = {},
) {
  assert.ok(Array.isArray(patterns), "patterns must be an array");
  assert.ok(typeof workspaceDir === "string" && workspaceDir.length > 0, "workspaceDir is required");
  assert.ok(Number.isInteger(maxWalkEntries) && maxWalkEntries > 0, "maxWalkEntries must be a positive integer");

  const absWorkspace = path.resolve(workspaceDir);
  const rules = [];
  const allExclusions = [];

  for (const rawLine of patterns) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const isExclude = trimmed.startsWith("!");
    const body = expandTilde(isExclude ? trimmed.slice(1).trim() : trimmed, homeDir);
    if (!body) continue;
    const absTarget = path.resolve(absWorkspace, body);
    const index = rules.length;

    if (isExclude) {
      const isGlob = hasGlobMeta(absTarget);
      const prefixDir = isGlob ? staticPrefixDir(absTarget) : absTarget;
      const hasDoubleStar = isGlob && absTarget.includes("**");
      const suffixRegexes =
        isGlob && !hasDoubleStar
          ? path
              .relative(prefixDir, absTarget)
              .split(path.sep)
              .filter(Boolean)
              .map((seg) => globToRegExp(seg))
          : [];
      const ex = {
        index,
        exact: absTarget,
        isGlob,
        hasDoubleStar,
        prefixDir,
        suffixRegexes,
        regex: globToRegExp(absTarget, { matchDescendants: true }),
      };
      allExclusions.push(ex);
      rules.push({ kind: "exclude", index });
    } else {
      rules.push({ kind: "include", index, absTarget });
    }
  }

  const budget = { visited: 0, limit: maxWalkEntries };
  const finalPaths = new Set();

  for (const rule of rules) {
    if (rule.kind !== "include") continue;
    const exclusions = allExclusions.filter((ex) => ex.index > rule.index);

    const candidates = hasGlobMeta(rule.absTarget)
      ? expandGlobPattern(rule.absTarget, budget)
      : lstatOrNull(rule.absTarget) !== null
        ? [rule.absTarget]
        : [];

    for (const item of candidates) {
      if (isExcludedBy(item, exclusions)) continue;
      const stat = lstatOrNull(item);
      if (!stat) continue;

      if (!stat.isDirectory() || !hasExclusionInside(item, exclusions)) {
        consumeWalkBudget(budget, item);
        finalPaths.add(item);
        continue;
      }

      // Expand only directories whose subtree overlaps a later exclusion;
      // unaffected subdirectories are kept whole instead of flattened to leaf files.
      const stack = [item];
      while (stack.length > 0) {
        const cur = stack.pop();
        consumeWalkBudget(budget, cur);
        if (isExcludedBy(cur, exclusions)) continue;
        if (cur !== item && !hasExclusionInside(cur, exclusions)) {
          finalPaths.add(cur);
          continue;
        }
        const entries = readdirDirentsOrNull(cur);
        if (!entries) continue;
        if (entries.length === 0) {
          finalPaths.add(cur);
          continue;
        }
        for (let i = entries.length - 1; i >= 0; i -= 1) {
          const entry = entries[i];
          const child = path.join(cur, entry.name);
          if (isExcludedBy(child, exclusions)) continue;
          if (isRealDirectory(entry, child)) {
            stack.push(child);
          } else {
            consumeWalkBudget(budget, child);
            finalPaths.add(child);
          }
        }
      }
    }
  }

  const sortedAbs = Array.from(finalPaths).sort();
  if (sortedAbs.length === 0) {
    return { rootDir: absWorkspace, rootMode: "workspace", relativePaths: [], uncompressedBytes: 0 };
  }

  // Prune redundant descendants already covered by any ancestor directory in `kept`.
  // Walking `path.dirname` upward handles lexicographically interleaved siblings
  // (`a`, `a-b`, `a/child`) in O(N * tree depth) instead of O(N^2).
  const kept = new Set();
  const minimal = [];
  for (const p of sortedAbs) {
    let cur = path.dirname(p);
    let covered = false;
    let steps = 0;
    while (steps < MAX_PATH_DEPTH) {
      steps += 1;
      if (kept.has(cur)) {
        covered = true;
        break;
      }
      const next = path.dirname(cur);
      if (next === cur) break;
      cur = next;
    }
    assert.ok(steps < MAX_PATH_DEPTH, `path depth exceeded ${MAX_PATH_DEPTH}: ${p}`);
    if (covered) continue;
    kept.add(p);
    minimal.push(p);
  }

  // Choose the archive root from the paths that actually exist so a missing
  // optional external path cannot force every workspace entry into absolute
  // root-relative storage. The chosen mode is recorded in the archive header.
  const rootMode = minimal.every((p) => isPathWithin(p, absWorkspace)) ? "workspace" : "filesystem";
  const rootDir = rootMode === "workspace" ? absWorkspace : path.sep;
  const relativePaths = minimal.map((p) => {
    const rel = path.relative(rootDir, p);
    return rel === "" ? "." : rel;
  });

  const uncompressedBytes = measureUncompressedBytes(minimal, maxWalkEntries);
  return { rootDir, rootMode, relativePaths, uncompressedBytes };
}

function measureUncompressedBytes(absPaths, maxEntries = MAX_WALK_ENTRIES) {
  let total = 0;
  const stack = [...absPaths];
  let visited = 0;
  while (stack.length > 0) {
    const cur = stack.pop();
    visited += 1;
    if (visited > maxEntries) break;
    const st = lstatOrNull(cur);
    if (!st) continue;
    if (st.isFile()) {
      total += st.size;
    } else if (st.isDirectory()) {
      const entries = readdirDirentsOrNull(cur);
      if (!entries) continue;
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        stack.push(path.join(cur, entries[i].name));
      }
    }
  }
  return total;
}

/**
 * Legacy extraction-root heuristic for archives that do not carry a recorded
 * root mode:
 * - If every non-excluded pattern resolves inside `workspaceDir`, extract under `workspaceDir`.
 * - Otherwise (e.g. `~/.cargo` or `/opt/...`), extract under `/`.
 */
export function resolveExtractRoot(patterns, workspaceDir, homeDir = os.homedir()) {
  assert.ok(Array.isArray(patterns), "patterns must be an array");
  const absWorkspace = path.resolve(workspaceDir);
  for (const rawLine of patterns) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("!")) continue;
    const expanded = expandTilde(trimmed, homeDir);
    if (!expanded) continue;
    const abs = path.resolve(absWorkspace, expanded);
    if (!isPathWithin(abs, absWorkspace)) {
      return path.sep;
    }
  }
  return absWorkspace;
}
