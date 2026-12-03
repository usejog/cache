# `@usejog/cache`

Drop-in GitHub Actions caching built specifically for Jog runners. Restores hit
local host NVMe first, same-datacenter peer hosts second (chunk-verified over
WireGuard), and durable R2 storage third.

## Usage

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

The action saves a missing key when the job succeeds. Set `save-always: true`
to save it after a failed job as well.

### Opt-in cross-branch sharing

To let other feature branches reuse an exact-key build cache without ever
allowing feature branches to poison `main` or protected release branches:

```yaml
- uses: usejog/cache@v1
  with:
    path: target
    key: rust-${{ runner.os }}-${{ hashFiles('**/Cargo.lock') }}
    share: shared         # branch (default) | shared | private
    cross-branch: exact   # exact (default)  | all    | none
```

- `Protected` branches (`main` and configured protected branch patterns) never
  read `Internal` or `Untrusted` entries even if `cross-branch: all` is set.
- `Untrusted` runs (fork PRs, `pull_request_target`, `workflow_run`,
  `workflow_dispatch`) never publish to `shared` and read only their own scope
  and the default branch.

### Separate restore & save

Use `usejog/cache/restore@v1` and `usejog/cache/save@v1` when you want explicit
control over when the cache is saved.

## Per-organization rollout

`@usejog/cache` is gated by a per-organization feature flag (disabled by
default). When disabled for an organization or run on a non-Jog runner, the
action logs a clear message and exits cleanly as a cache miss unless
`fail-on-cache-miss: true` is set.
