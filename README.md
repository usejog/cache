# `usejog/cache`

Build caching for [Jog](https://usejog.com) GitHub Actions runners. Restores read from local host NVMe first, same-datacenter peer hosts second (16 MiB chunk-verified over WireGuard), and Cloudflare R2 third. Archives stream directly through `tar | zstd -T0` with no intermediate archive temp files and zero npm dependencies.

## Stock `actions/cache` vs `usejog/cache@v1`

If Jog Cache is enabled for your organization, existing workflows using stock `actions/cache` (such as `actions/cache@v5`) already store and restore entries through Jog with no workflow changes; misses fall back to GitHub's cache service.

Use `usejog/cache@v1` when you want:

- **Safe PR-to-PR and cross-branch sharing** (`share: shared`, `cross-branch: exact | all`) across same-repo pull requests and feature branches without leaking to or accepting writes from fork PRs.
- **Separate, opt-in PR-to-protected sharing** (`share-with-protected: true`, `protected-read-pr: exact | all`) gated by organization/repository policy (`off` default, `merged_only` exact merged-commit verification, or `internal` trusted-team opt-in).
- **Compression control** (`zstd`, `zstd-fast`, or `none`).
- **Source and scope visibility** via `cache-source`, `cache-matched-scope`, and `cache-size-bytes` outputs.

`usejog/cache@v1` uses its own archive namespace, separate from stock `actions/cache`.

## Quick start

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

When the primary `key` misses, `usejog/cache@v1` saves a new cache entry in its post-job step if the job succeeds. Set `save-always: true` to save after a failed job as well.

### Separate restore and save

Use `usejog/cache/restore@v1` and `usejog/cache/save@v1` when you want explicit control over when the cache is saved:

```yaml
- name: Restore build cache
  id: cache
  uses: usejog/cache/restore@v1
  with:
    path: target
    key: cargo-${{ runner.os }}-${{ hashFiles('**/Cargo.lock') }}
    restore-keys: |
      cargo-${{ runner.os }}-

- name: Build
  run: cargo build --release

- name: Save build cache
  if: steps.cache.outputs.cache-hit != 'true'
  uses: usejog/cache/save@v1
  with:
    path: target
    key: ${{ steps.cache.outputs.cache-primary-key }}
```

## Cross-branch sharing, PR-to-PR sharing, and PR-to-protected promotion

`usejog/cache` separates **PR-to-PR sharing** from **PR-to-protected (`main` / release branch) sharing** with independent workflow opt-ins and organization/repository policies.

### PR-to-PR and internal branch sharing

By default, entries saved on a PR or feature branch stay in that scope (`share: branch`). To let other same-repo PRs and internal branches reuse build artifacts, opt in with `share: shared`:

```yaml
- uses: usejog/cache@v1
  with:
    path: target
    key: rust-${{ runner.os }}-${{ hashFiles('**/Cargo.lock') }}
    share: shared         # branch (default) | shared | private
    cross-branch: exact   # exact (default)  | all    | none
```

### PR-to-main / protected branch sharing (separate opt-in)

By default, `Protected` branches (`main` and configured protected patterns) **never** read entries written by PRs. Organizations that want PRs to warm `main` or protected branches enable a separate **PR to protected** policy in Jog settings (`off` default, `merged_only`, or `internal`) and opt in on the cache step:

```yaml
- uses: usejog/cache@v1
  with:
    path: ~/.cargo/registry
    key: cargo-deps-${{ runner.os }}-${{ hashFiles('**/Cargo.lock') }}
    share: shared                # optional: also share across sibling PRs
    share-with-protected: true   # PR writer opt-in (default: false)
    protected-read-pr: exact     # protected reader opt-in: none (default) | exact | all
```

- **`off` (default):** `Protected` branches never read PR entries; `share-with-protected: true` is clamped with a notice.
- **`merged_only`:** Only cryptographically non-retargetable same-repo runs (`push` on a feature branch `refs/heads/<branch>` or `merge_group` `refs/heads/<base>:merge-queue`) can publish `share-with-protected: true` entries under `merged_only`. Steps with `share-with-protected: true` automatically run in clean-restore mode (restoring only `Protected` or same-commit entries), and the host daemon tracks per-VM cache taint so a job that restored an unverified sibling PR, earlier commit, or GitHub fallback cache cannot launder it into `main`. When the commit merges into a protected branch, Control verifies the exact merged commit via GitHub (`commits/{sha}/pulls`) and allows the protected branch to restore and atomically promote only that exact commit's entries. Mutable `pull_request` merge-ref runs, unmerged PRs, earlier unreviewed commits, and fork PRs are rejected.
- **`internal`:** For trusted-team private repositories, owners may opt in to allow protected branches with `protected-read-pr: exact | all` to read `share-with-protected: true` entries from same-repo `Internal` PRs before merge (preferring the protected branch's own entries first, then exact merged commits, then opted-in internal PRs). Unmerged entries are never promoted to `Protected`, and fork PRs remain strictly blocked.

Jog derives each job's trust tier, write scope, commit provenance, and read chain on the control plane from GitHub's run metadata. Workflows cannot override their trust tier or bypass org/repo policy.

| Run provenance | Trust tier | Default read chain | Sharing behavior |
| --- | --- | --- | --- |
| Push or schedule on default branch or configured protected pattern | `Protected` | Own branch | Reads `Protected` entries first; reads `Internal` `share-with-protected: true` PR entries only when org/repo `pr_to_protected` is `merged_only` (exact merged commit) or `internal` AND `protected-read-pr` is `exact` or `all`. Never reads `Untrusted`. |
| Same-repo branch push, same-repo `pull_request` (including multi-PR/unlinked), or `merge_group` | `Internal` | Own scope, PR head/base (for PRs), default branch | Shares with other `Internal` PRs/branches via `share: shared` + `cross-branch` (per `cross_branch_enabled`). May mark entries `share-with-protected: true` when org/repo `pr_to_protected != off`. |
| Fork PR, `pull_request_target`, `workflow_run`, `workflow_dispatch`, unverified ref | `Untrusted` | Own scope, default branch | Cannot publish `share: shared` or `share-with-protected: true` (clamped with a notice); never reads other PRs or internal feature branches. |

Lookup precedence:

1. Exact `key` in the job's default read chain.
2. Exact `key` in permitted same-or-higher `Shared` entries (`cross-branch: exact | all`, when org/repo `cross_branch_enabled` is on).
3. Exact `key` in eligible PR-to-protected entries (`Protected` jobs only, when org/repo `pr_to_protected != off` and `protected-read-pr: exact | all`; verified merged PR commits checked before pre-merge `internal` entries).
4. `restore-keys` prefixes (in workflow order, newest entry first) in the default read chain.
5. `restore-keys` prefixes in permitted same-or-higher `Shared` entries (`cross-branch: all`).
6. `restore-keys` prefixes in eligible PR-to-protected entries (`Protected` jobs only, when `pr_to_protected != off` and `protected-read-pr: all`).

Organization owners can independently configure PR/cross-branch sharing, PR-to-protected mode (`off` / `merged_only` / `internal`), and additional protected branch patterns (such as `release/*`) in Jog settings, with per-repository narrowing overrides. Narrowed (read-only) jobs can still restore caches; saves are skipped cleanly.

## Inputs

| Input | Entrypoints | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `path` | root, `restore`, `save` | Yes | — | Multiline list of files, directories, and glob patterns to cache or restore. Supports `~` and ordered `!` exclusions. |
| `key` | root, `restore`, `save` | Yes | — | Primary cache key (up to 512 UTF-8 bytes; no commas or ASCII control characters). |
| `restore-keys` | root, `restore` | No | `""` | Ordered multiline list of up to 16 prefix keys used when `key` has no exact match. |
| `share` | root, `save` | No | `branch` | Who may read entries saved by this step: `branch`, `shared` (PR-to-PR / cross-branch), or `private` (exact scope only). |
| `cross-branch` | root, `restore` | No | `exact` | Whether restore consults other internal PRs' and branches' `shared` entries: `exact`, `all` (exact + `restore-keys`), or `none`. |
| `share-with-protected` | root, `restore`, `save` | No | `false` | Mark entries saved by a same-repo branch push or merge queue (or same-repo PR under `internal` policy) as eligible for `main` / protected branches (requires org/repo `pr_to_protected` policy; cannot combine with `share: private`). Also enables clean-restore mode under `merged_only`. |
| `protected-read-pr` | root, `restore` | No | `none` | Whether a protected branch may restore eligible `share-with-protected: true` PR entries: `none` (default), `exact`, or `all`. |
| `compression` | root, `save` | No | `zstd` | Archive compression: `zstd` (`zstd -T0 -3`), `zstd-fast` (`zstd -T0 -1 --fast=3`), or `none`. Falls back to `none` if `zstd` is not installed. |
| `lookup-only` | root, `restore` | No | `false` | Check for a matching cache entry without downloading it. On the root action, also skips the post-job save step. |
| `fail-on-cache-miss` | root, `restore` | No | `false` | Fail the step if neither `key` nor any `restore-keys` entry matches (or if restore cannot run). |
| `save-always` | root | No | `false` | Run the post-job save step even if an earlier step in the job failed. |

> `action.yml` also defines an internal `job-status` input (`default: ${{ job.status }}`) so the post-job step can enforce `save-always`. Do not set it manually.

## Outputs

### `usejog/cache@v1` and `usejog/cache/restore@v1`

| Output | Description |
| --- | --- |
| `cache-hit` | `'true'` on an exact match for `key`; `'false'` on a `restore-keys` prefix match or miss. |
| `cache-primary-key` | The primary `key` evaluated during restore. |
| `cache-matched-key` | The key of the restored or matched cache entry, or `""` on a miss. |
| `cache-matched-scope` | The verified branch or scope of the matched entry, or `""` on a miss. |
| `cache-source` | Where the entry came from: `host` (local NVMe), `peer` (same-DC peer), `r2`, `lookup`, or `none`. |
| `cache-size-bytes` | Compressed size in bytes of the matched or restored entry (`0` on a miss). |

### `usejog/cache/save@v1`

| Output | Description |
| --- | --- |
| `cache-saved` | `'true'` if a new entry was committed; `'false'` if skipped (already exists, in progress, empty paths, narrowed, disabled, or non-Jog runner). |

## Path patterns and key limits

- **Wildcards:** `*` matches within one path segment, `**` matches across directories, and `?` matches a single character.
- **Exclusions:** Prefix a line with `!` to exclude a file, directory, or glob. Patterns are evaluated top to bottom, so a later pattern can re-include a path excluded earlier.
- **Home expansion and portability:** Leading `~` and `~/` expand to `$HOME`. When every non-excluded pattern resolves inside `$GITHUB_WORKSPACE`, paths are archived relative to the workspace so entries restore across checkout directories. When any pattern points outside the workspace (such as `~/.cargo/registry`), paths are archived relative to `/`.
- **Limits:** Keys and `restore-keys` entries are capped at 512 UTF-8 bytes with no commas or ASCII control characters. Up to 16 `restore-keys` prefixes are accepted per restore. Single cache entries are capped at 16 GiB compressed.

## Non-Jog runners and rollout behavior

Jog Cache is gated by a per-organization feature flag (disabled by default). When a workflow runs on a non-Jog runner (for example, in a mixed GitHub/Jog matrix) or in an organization where Jog Cache is disabled:

- Restore logs a single message and reports a cache miss (`cache-hit: false`, `cache-source: none`) so the job continues normally, unless `fail-on-cache-miss: true` is set.
- Save skips cleanly with `cache-saved: false`.

## Pricing and quotas

- **100 GB free** shared across all repositories in an organization (decimal GB = 1,000,000,000 bytes), metered on compressed bytes in committed entries.
- **$0.04 per GB-month** (30-day month, metered per second) for stored data above 100 GB.
- **$0 transaction fees** for saving, replacing, or restoring entries.
- **Defaults:** 100 GB organization storage cap and 7-day idle retention (configurable from 1 to 90 days in Jog settings, with LRU eviction when space is needed).

## License

[MIT](LICENSE)
