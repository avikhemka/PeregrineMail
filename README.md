# Peregrine (working name)

A keyboard-first, local-first email client for macOS. A fast React/Tauri shell
over the open-source [Mailspring-Sync](https://github.com/Foundry376/Mailspring-Sync)
engine, which syncs Gmail and Microsoft 365 over IMAP/SMTP into local SQLite.

Personal build. See `docs/Peregrine-PRD-v0.4.docx` for the spec.

## Status

Milestone **M0 (spike)**: build the engine for Apple Silicon, run it from the
command line against real mailboxes, document its protocol.

- Build notes: `docs/engine-build.md`
- Engine contract: `docs/engine-protocol.md`
- Open questions answered: `docs/m0-findings.md`
- How to run the M0 exit test on your own mailboxes: `docs/m0-runbook.md`

## Quick start (M0)

```bash
scripts/fetch-engine.sh
scripts/build-engine.sh
```

Then follow `docs/m0-runbook.md` to sign in and sync.

## Licence

The engine is GPLv3. This project is private for now; licensing is decided
before any public release (PRD §15).
