# CLAUDE.md

Guidance for AI coding agents working in this repository.

## What this is

Peregrine is a keyboard-first, local-first macOS email client: a Superhuman-style
shell over the Mailspring-Sync engine. It is built for one user (the owner) and
two mailboxes (Google Workspace and Microsoft 365). The product spec is
`docs/Peregrine-PRD-v0.4.docx` (convert with `pandoc -t markdown`).

## Architecture (target)

- **UI**: React + TypeScript in the Tauri 2 webview. Views, shortcut engine,
  command palette, virtualised lists, composer, optimistic overlay.
- **Core**: Rust, inside the Tauri process. Supervises one `mailsync` process per
  account, parses its stdout change stream, serves read-only SQL over the mail
  DB, owns the app DB, scheduler, OAuth, Keychain, AI clients (OpenRouter and the Claude API).
- **Mail engine**: Mailspring-Sync (C++, GPLv3), pinned to an exact upstream SHA,
  fetched into `third_party/` by `scripts/fetch-engine.sh`, with any local
  patches in `patches/engine/`. Only the engine writes the mail DB.

The engine contract (args, env, stdin tasks, stdout deltas, schema) is in
`docs/engine-protocol.md`. Treat it as the source of truth and update it when
the pinned engine changes.

## Milestones

M0 spike (engine build, protocol doc, open questions) → M1 read-only client →
M2 actions and compose → M3 speed layer → M4 workflow → M5 AI → M6 polish.
Status of M0 is in `docs/m0-findings.md`.

## Layout

- `docs/` — PRD, engine protocol, build notes, M0 findings and runbook
- `src-tauri/src/` — Rust core (engine, accounts, oauth, db, compose, search, splits, snooze, ai, reading, settings, appdb)
- `src/` — React UI (app shell, features/*, lib/overlay, lib/keys.ts, lib/mock.ts)
- `scripts/` — `fetch-engine.sh`, `build-engine.sh`, `bench.sh`
- `patches/engine/` — patches applied to the pinned engine
- `tools/m0/` — M0 command-line tooling (OAuth sign-in, run engine, DB status)
- `tests/fixtures/engine/` — recorded engine sessions for contract tests
- `third_party/`, `build/` — gitignored

## Commands

```bash
scripts/fetch-engine.sh          # clone engine at pinned SHA, apply patches
scripts/build-engine.sh          # build build/engine/mailsync (arm64)
scripts/build-app.sh [--install] # release Peregrine.app (build/app); --install also puts it in /Applications
scripts/install-app.sh           # quit Peregrine, replace /Applications/Peregrine.app with build/app, reopen
scripts/debug-app.sh [--dev]     # run with debug logs -> ~/Library/Logs/Peregrine/latest.log
/usr/bin/python3 -m unittest discover tools/m0
pnpm install && pnpm tauri dev   # run the app
pnpm typecheck && pnpm test      # UI tests
(cd src-tauri && cargo test --lib)
scripts/bench.sh [--ui] [--app]  # performance budgets (fail on breach)
pnpm e2e:shortcuts   # every shortcut, every context (must stay green)
python3 tools/fixtures/gen_mailbox.py   # 100k synthetic mailbox
```

Dev against the fixture without engines: see tools/fixtures/README.md
(`PEREGRINE_HOME=... PEREGRINE_NO_ENGINE=1`). UI-only dev in a browser:
`pnpm dev` (uses src/lib/mock.ts). Parallel agents: use separate
CARGO_TARGET_DIRs. Homebrew python3 on this machine prints nothing; use /usr/bin/python3.

Status and hand-off: docs/STATUS.md. How long CI, builds and test scripts take: docs/automation-timings.md. Contracts: docs/m1-design.md.

## Shipping (never let a release sit)

A green PR to an installed app takes about 35 minutes (docs/automation-timings.md), so lost
time comes from waiting, not from work. These rules exist because a release queue once sat
failed for hours while only the head of the queue was watched.

- Watch the CI of every open PR, not only the next one to merge. Check all of them at least
  every 15 minutes while any is running (`gh pr checks <N>` for each). A failure on any PR is
  worked on at once, even if that PR is not next in line.
- A cancelled CI run counts as a failure: re-run it at once (`gh run rerun <id>`) and find out
  why it was cancelled.
- Stacked PRs: when a later branch already contains the earlier ones, ship the top PR as one
  release (its CHANGELOG keeps every version's section) instead of merging them one by one,
  unless each needs to reach the owner separately. One CI cycle beats three.
- Before pushing a merge, run the full e2e (`pnpm e2e:shortcuts -- --jobs 3 --coverage --build`)
  in both engines on the exact merged tree, plus tsc, vitest and `cargo test --lib`.
- A CI-only failure that passes locally is a timing bug in the test (or a real race): fix it
  for good (wait for the UI to settle, widen timing windows) in the same pass. Never just re-run.
- Two branches must not fix the same test in two different ways; when merging, keep one fix.
- When reporting status, say what is blocked and since when. If something has been red for
  more than 15 minutes without a fix in progress, say so first.

## Rules

- Speed is the product: every common action under 50 ms (PRD §8). Budgets are tests.
- The UI never waits on the network. Optimistic overlay, reconcile on the engine's
  delta stream, roll back on failure.
- Never write to the mail DB; open it read-only.
- Tokens and keys live only in the macOS Keychain. Never in files, logs, test
  fixtures or commit messages. Scrub engine output before saving it.
- No telemetry. Nothing leaves the machine except provider mail traffic and
  user-triggered requests to the chosen AI provider (OpenRouter or the Claude API).
- Do not depend on Mailspring's identity server (id.getmailspring.com).
- After every app build, install it: `scripts/build-app.sh --install` (quits the running
  Peregrine, replaces /Applications/Peregrine.app, reopens it). The build stays in build/app too.
- Every version bump adds a dated `## X — D Mon YYYY` section to `CHANGELOG.md` in the
  documented format (`### New` / `### Improved` / `### Fixed` / `### Under the hood`, each
  bullet in plain user terms ending in `(#N)`). Rename `## Unreleased (X)` when X ships and drop
  anything not in it. Settings → What's New shows this file; a vitest case fails without it.
- Keep upstream engine changes as small, documented patches; don't edit
  `third_party/` directly.
