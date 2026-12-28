# `usejog/cache`

Fast build caching for [Jog](https://usejog.com) GitHub Actions runners. Restores read from local host NVMe first, same-datacenter peers second (16 MiB chunk-verified over WireGuard), and Cloudflare R2 third. Archives stream directly through `tar | zstd -T0` with zero temp files and zero npm dependencies.

## Quick start

Drop-in replacement for `actions/cache`:

```yaml
- uses: usejog/cache@v1
  with:
    path: |
      ~/.cargo/registry
      target
    key: cargo-${{ runner.os }}-${{ hashFiles('**/Cargo.lock') }}
    restore-keys: |
      cargo-${{ runner.os }}-
```

On a primary `key` miss, `usejog/cache@v1` saves the cache automatically in its post-job step if the job succeeds (set `save-always: true` to save after failures too).

## Sharing & promotion

Jog derives every job's trust tier, branch scope, and commit provenance directly from GitHub—workflows never choose their own trust tier. **Fork PRs do not write to shared, branch, or `main`/protected caches** (and in public repositories, and private repositories Jog has seen public before, Jog refuses fork PRs altogether so they never run on Jog).

Three small, symmetric knobs control sharing:

- **`share`** (`branch` default | `pr` | `private`) — who on your tier can read entries saved here.
- **`cross-branch`** (`exact` default | `prefix` | `off`) — how restore matches `share: pr` entries from other same-repo PRs and branches.
- **`promote`** (`off` default | `exact` | `prefix` on root/`restore`; `false` | `true` on `save`) — let clean builds warm `main` and protected branches.

### Share caches between PRs

Add one line (`share: pr`) so same-repo PRs and internal branches reuse each other's builds without ever exposing them to `main` or fork PRs:

```yaml
- uses: usejog/cache@v1
  with:
    path: target
    key: rust-${{ runner.os }}-${{ hashFiles('**/Cargo.lock') }}
    share: pr            # branch (default) | pr | private
    cross-branch: exact  # exact (default)  | prefix | off
```

Set `cross-branch: prefix` if you also want `restore-keys` prefixes to fall back across sibling PRs.

### Warm `main` and protected branches

Protected branches (`main` and configured protected patterns) never read PR or feature-branch caches by default. Enable a **PR to protected** policy in Jog Cache settings (`merged_only` or `internal`) and add `promote: exact` (or `promote: prefix`) to the cache step in your workflow:

```yaml
- uses: usejog/cache@v1
  with:
    path: ~/.cargo/registry
    key: cargo-deps-${{ runner.os }}-${{ hashFiles('**/Cargo.lock') }}
    promote: exact       # off (default) | exact | prefix
```

That single line works across your whole workflow:

- **On feature branches and merge queues:** keeps restores clean under `merged_only` and marks saved entries eligible for promotion.
- **On `main` and protected branches:** checks the branch's own entries first, then restores and promotes matching entries.
- **Combining `share: pr` and `promote`:** Adding `share: pr` alongside `promote: exact` lets non-promoting PR jobs read the clean entry you save. Under `merged_only`, any step with `promote: exact | prefix` runs its own restore in clean mode (skipping sibling PR caches so it cannot launder unverified artifacts into `main`); under `internal`, sibling PR reads still apply.

How your organization's **PR to protected** policy gates promotion:

- **`off` (default):** Protected branches never read PR or branch caches; non-protected saves with `promote` log a notice and save without promotion.
- **`merged_only`:** Only non-retargetable same-repo runs (`push` on a feature branch or `merge_group`) may publish promotable entries. Steps with `promote: exact | prefix` restore only `Protected` or same-commit clean caches, and the host tracks per-VM cache taint so restoring an unverified sibling PR, earlier commit, or external cache prevents laundering into `main`. When the commit lands on a protected branch, Jog verifies the exact merged commit via GitHub (`commits/{sha}/pulls`) and atomically promotes hits into the protected branch's scope. Mutable `pull_request` merge refs, unmerged PRs, earlier commits, and forks are rejected.
- **`internal`:** For trusted-team private repositories, owners may opt in so protected branches also read opted-in entries from same-repo `pull_request` runs before merge (never promoting unmerged or tainted entries; protected entries always win first). Forks remain strictly blocked.

### Separate restore and save

Use `usejog/cache/restore@v1` and `usejog/cache/save@v1` when you want explicit control over when saving happens:

```yaml
- name: Restore dependencies
  id: cache
  uses: usejog/cache/restore@v1
  with:
    path: ~/.cargo/registry
    key: cargo-deps-${{ runner.os }}-${{ hashFiles('**/Cargo.lock') }}
    restore-keys: |
      cargo-deps-${{ runner.os }}-
    promote: exact

- name: Build
  run: cargo build --release

- name: Save dependencies
  if: steps.cache.outputs.cache-hit != 'true'
  uses: usejog/cache/save@v1
  with:
    path: ~/.cargo/registry
    key: ${{ steps.cache.outputs.cache-primary-key }}
    promote: true
```

## Trust model & lookup order

| Run provenance | Trust tier | Default read chain | Sharing & promotion |
| --- | --- | --- | --- |
| Push or schedule on default branch or configured protected pattern | `Protected` | Own branch | Reads own `Protected` entries first, then eligible promoted entries when org policy is `merged_only` or `internal` and `promote` is `exact` or `prefix`. Never reads `Untrusted`. |
| Same-repo branch push, same-repo `pull_request` (including 0 or >1 linked PRs), or `merge_group` | `Internal` | Own scope, PR head/base (for PRs), default branch | Shares with other `Internal` PRs/branches via `share: pr` + `cross-branch`. Publishes promotable entries via `promote` when org policy allows (`push`/`merge_group` in `merged_only`; also `pull_request` in `internal`). |
| Fork PR, `pull_request_target`, `workflow_run`, `workflow_dispatch`, unverified ref | `Untrusted` | Own scope, default branch | Cannot publish `share: pr` or `promote` (clamped with a notice); never reads other PRs or internal branches. |

Lookup order:

1. Exact `key` in the job's default read chain.
2. Exact `key` in same-or-higher `share: pr` entries (`cross-branch: exact | prefix`, when org allows).
3. Exact `key` in promoted entries (`Protected` jobs with `promote: exact | prefix`; verified merged commits before `internal` pre-merge entries).
4. `restore-keys` prefixes (in workflow order, newest first) in the default read chain.
5. `restore-keys` prefixes in same-or-higher `share: pr` entries (`cross-branch: prefix`).
6. `restore-keys` prefixes in promoted entries (`Protected` jobs with `promote: prefix`).

## Stock `actions/cache` vs `usejog/cache@v1`

When Jog Cache is enabled for your organization, existing workflows using stock `actions/cache` (such as `actions/cache@v5`) automatically store and restore through Jog with no workflow changes (misses fall back to GitHub's cache service).

Use `usejog/cache@v1` when you want PR-to-PR sharing (`share: pr`), protected-branch promotion (`promote: exact | prefix`), compression control (`zstd`, `zstd-fast`, `none`), or tier/scope observability outputs (`cache-source`, `cache-matched-scope`, `cache-size-bytes`). `usejog/cache@v1` keeps its own archive namespace, separate from stock `actions/cache`.

## Inputs

| Input | Entrypoints | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `path` | root, `restore`, `save` | Yes | — | Multiline list of files, directories, and glob patterns to cache or restore. Supports `~` and ordered `!` exclusions. |
| `key` | root, `restore`, `save` | Yes | — | Primary cache key (up to 512 UTF-8 bytes; no commas or ASCII control characters). |
| `restore-keys` | root, `restore` | No | `""` | Ordered multiline list of up to 16 prefix keys used when `key` has no exact match. |
| `share` | root, `save` | No | `branch` | Who on your tier can read saved entries: `branch`, `pr` (same-repo PRs and internal branches), or `private` (exact scope only). |
| `cross-branch` | root, `restore` | No | `exact` | Whether restore reads `share: pr` entries from sibling PRs and branches: `exact`, `prefix` (includes `restore-keys`), or `off`. |
| `promote` | root, `restore`, `save` | No | `off` / `false` | Protected-branch promotion (requires org/repo policy; cannot combine with `share: private`). Root & `restore`: `off`, `exact`, or `prefix`. `save`: `false` or `true`. |
| `compression` | root, `save` | No | `zstd` | Archive compression: `zstd` (`zstd -T0 -3`), `zstd-fast` (`zstd -T0 -1 --fast=3`), or `none`. Falls back to `none` if `zstd` is not installed. |
| `lookup-only` | root, `restore` | No | `false` | Check for a matching cache entry without downloading it. On the root action, also skips the post-job save step. |
| `fail-on-cache-miss` | root, `restore` | No | `false` | Fail the step if neither `key` nor any `restore-keys` prefix matches (or if restore cannot run). |
| `save-always` | root | No | `false` | Run the post-job save step even if an earlier step in the job failed. |

> `action.yml` also defines an internal `job-status` input (`default: ${{ job.status }}`) so the post-job step can enforce `save-always`. Do not set it manually.

## Outputs

### `usejog/cache@v1` and `usejog/cache/restore@v1`

| Output | Description |
| --- | --- |
| `cache-hit` | `'true'` on an exact match for `key`; `'false'` on a `restore-keys` prefix match or miss. |
| `cache-primary-key` | The primary `key` evaluated during restore. |
| `cache-matched-key` | The key of the matched cache entry, or `""` on a miss. |
| `cache-matched-scope` | The verified branch or scope of the matched entry, or `""` on a miss. |
| `cache-source` | Where the entry came from: `host` (local NVMe), `peer` (same-DC peer), `r2`, `lookup`, or `none`. |
| `cache-size-bytes` | Compressed size in bytes of the matched entry (`0` on a miss). |

### `usejog/cache/save@v1`

| Output | Description |
| --- | --- |
| `cache-saved` | `'true'` if a new entry was committed; `'false'` if skipped (already exists, in progress, empty paths, narrowed, disabled, or non-Jog runner). |

## Path patterns and limits

- **Wildcards:** `*` matches within one path segment, `**` matches across directories, and `?` matches a single character.
- **Exclusions:** Prefix a line with `!` to exclude a file, directory, or glob. Patterns evaluate top to bottom, so a later pattern can re-include an excluded path.
- **Home expansion and portability:** Leading `~` and `~/` expand to `$HOME`. When every non-excluded pattern resolves inside `$GITHUB_WORKSPACE`, paths archive relative to the workspace so entries restore across checkout directories. When any pattern points outside the workspace (such as `~/.cargo/registry`), paths archive relative to `/`.
- **Limits:** Keys and `restore-keys` entries are capped at 512 UTF-8 bytes with no commas or ASCII control characters. Up to 16 `restore-keys` prefixes are accepted per restore. Single cache entries are capped at 16 GiB compressed.

## Non-Jog runners and rollout behavior

Jog Cache is enabled by default for every organization with **100 GB of free cache** (more than Blacksmith or GitHub). Organization owners can switch back to GitHub's Actions cache at any time on the Cache page at `https://usejog.com/account`. On a non-Jog runner (for example, in a mixed GitHub/Jog matrix) or when an organization switches to GitHub's Actions cache:

- Restore logs a single message and reports a cache miss (`cache-hit: false`, `cache-source: none`) so the job continues normally, unless `fail-on-cache-miss: true` is set.
- Save skips cleanly with `cache-saved: false`.

## Reliability

Restores, save pre-checks, and streaming save uploads retry transient `502`/`503`/`504` responses and socket errors with bounded backoff: five attempts with 1s, 2s, 4s, and 6s delays, honoring `Retry-After` up to 12s per wait. Save uploads rebuild the archive stream for each retry. Non-retryable responses, timeouts, and local archive errors fail without retrying.

## Pricing and quotas

- **100 GB free** shared across all repositories in an organization — more than Blacksmith or GitHub (decimal GB = 1,000,000,000 bytes), metered on compressed bytes in committed entries.
- **Free host sticky disk caching** across all Jog cache backends (Actions cache, Docker images and BuildKit layers, Ubuntu `apt`, Go build cache, and Bazel's remote cache).
- **$0.04 per GB-month** (30-day month, metered per second) for stored data above 100 GB.
- **$0 transaction fees** for saving, replacing, or restoring entries.
- **Defaults:** 100 GB organization cap and 7-day idle retention (configurable from 1 to 90 days in Jog settings, with LRU eviction when space is needed).

## License

[MIT](LICENSE)
