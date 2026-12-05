# How long the automated steps take

Measured 6 Dec 2026. This page covers the scripted processes only: CI, builds and test scripts. Agent work is not included.

- **CI figures** come from the GitHub Actions API: every green run for the job totals (46 runs), and the last 8 green runs for the per-step breakdown.
- **Local figures** were taken on the owner's M-series Mac.

Re-measure when a number looks off; the commands are at the end of this page.

## The whole release path (`ship.sh <PR> <version>`)

| Stage | Typical | Notes |
|---|---|---|
| Wait for CI to start | ~1 min | |
| CI, all jobs (they run in parallel) | **~25–30 min** | The longest job, performance budgets, decides this. |
| Merge and pull main | <1 min | |
| `scripts/build-app.sh --install` | **~6 min** | Release build, then quit, replace and reopen /Applications/Peregrine.app. |
| **PR green to installed** | **~32–37 min** | A red CI adds a fix, a push and a new full CI run. |

## CI (`.github/workflows/ci.yml`), per job

Wall clock for the job:

| Job | Mean | Median | Range | Runs |
|---|---|---|---|---|
| typecheck + vitest + cargo test | 2.3 min | 2.3 min | 1.3–3.6 | 46 |
| shortcuts end-to-end (WebKit, then Chromium) | 15.5 min | 15.6 min | 3.8–26.1 | 28 |
| performance budgets (Rust core + UI) | 20.4 min | 25.2 min | 6.3–30.2 | 46 |
| app budgets (cold launch, RSS, idle CPU) | 9.2 min | 9.3 min | 5.5–12.2 | 21 (only on some runs; usually skipped on PRs) |
| **Whole run** | 20.6 min | **25.3 min** | 8.1–30.3 | 46 |

The early runs had fewer tests, so the medians and the last 8 runs are the better guide today. The suite only grows, so expect the long end of each range.

### CI steps worth knowing (last 8 green runs)

| Step | Mean | Max |
|---|---|---|
| `pnpm typecheck` | 0.2 min | 0.2 |
| `pnpm test` (vitest) | 0.3 min | 0.3 |
| `cargo test --lib` (with rust-cache) | 1.5 min | 2.0 |
| Shortcuts in WebKit (`run.mjs --jobs 3 --retries 1 --coverage`) | 15.3 min | 17.1 |
| Shortcuts in Chromium (same) | 7.7 min | 8.8 |
| `scripts/bench.sh --ui --no-gate` | 26.5 min | 29.3 |
| `scripts/bench-launch.sh` | 8.5 min | 8.6 |
| rust-cache restore and save, fixture cache, installs | under 1 min each | |

**Failure rate.** Of the last 71 completed runs, 46 passed, 16 failed and 9 were cancelled by a newer push. Most failures were timing-sensitive WebKit e2e cases on the slow runner, not product bugs. Tests must wait for the UI to settle.

## Local (owner's Mac)

| Command | Time | Notes |
|---|---|---|
| `pnpm typecheck` | 6 s | |
| `pnpm test` (vitest, ~2,450 tests) | 9 s | |
| `node tests/e2e-shortcuts/inventory.mjs --check` | 1 s | |
| `pnpm e2e:shortcuts -- --jobs 3 --coverage --build`, Chromium | ~6.5 min | Measured on a busy machine (other builds running) |
| Same, WebKit | ~9 min | Same |
| Same, both engines | ~16 min | |
| `scripts/build-app.sh --install` | ~6 min | Warm cargo cache |
| `cargo test --lib` | not measured | Depends on the cargo cache; on CI it is 1.5 min with the cache |
| `scripts/bench.sh` (Rust + UI) | not measured | On CI the UI part alone is ~26 min |
| `scripts/fetch-engine.sh`, `scripts/build-engine.sh` | not measured | Only when the pinned engine changes |

## Re-measuring

```bash
# CI: job durations over the last green runs
gh run list -L 100 --json databaseId,conclusion -q '.[]|select(.conclusion=="success")|.databaseId' \
  | head -20 | xargs -I{} gh api repos/avikhemka/PeregrineMail/actions/runs/{}/jobs \
      -q '.jobs[]|[.name,.started_at,.completed_at]|@tsv'
```

```bash
# Local: time any script
time pnpm test
```
