# Peregrine

A local-first, keyboard-first email client on the Mailspring-Sync engine. Personal build for the owner. The name is provisional.

The product requirements are in [docs/prd/Peregrine-PRD-v0.4.md](docs/prd/Peregrine-PRD-v0.4.md).

## Status

Milestone M0 (engine spike) is in progress. See [docs/m0-spike.md](docs/m0-spike.md) for what was verified, what was not, and the steps to close M0 on the owner's Mac. The M0 exit test is not yet met: no live sync of either mailbox has run.

## Documents

| Path | Contents |
|---|---|
| `docs/m0-spike.md` | M0 report: results, PRD section 13 answers, exit-test status, steps to close M0 |
| `docs/engine-protocol.md` | Wire contract for Mailspring-Sync: stdin tasks, stdout change stream, SQLite schema, token handling |
| `docs/m0/notes/protocol.md` | Source notes: launch, stdin, task lifecycle, stdout, database |
| `docs/m0/notes/build.md` | Source notes and Linux build attempt for the engine |
| `docs/m0/notes/identity.md` | Source notes: whether the engine needs an identity server |
| `docs/m0/notes/driver.md` | Source notes: how the Mailspring app spawns and drives the engine |
| `docs/m0/notes/bodies-auth.md` | Source notes: three-month body window, OAuth and IMAP/SMTP auth |
| `docs/prd/Peregrine-PRD-v0.4.md` | Product requirements, version 0.4 draft |

## Pinned upstream

- Mailspring-Sync: commit `e735c44bc1e92325aed8d54f77a86f0274460048` (2026-11-26). Source: https://github.com/Foundry376/Mailspring-Sync
- Mailspring app (used as the reference for client behaviour): commit `aefbe602e25d3493f4d3d72614d80c8db3b19395` (2026-11-30). Source: https://github.com/Foundry376/Mailspring

The notes cite `file:line` in those checkouts. They were made against a scratch clone, not this repository, so re-clone at the pinned commits to check a citation.

## Notes on the notes

- The notes refer to the scratch paths `scratchpad/notes/` and `scratchpad/engine-src`. Those paths existed only in the session that wrote them.
- Build output, the Python virtualenv and the run-check database were left out of the repository. They can be regenerated.
- Items marked UNVERIFIED have not been checked against source or a live run.
