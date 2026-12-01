# Peregrine status — 1 December 2026

Branch `peregrine-dev`. Everything below is built and tested locally against a
local Dovecot server, the engine's fake IMAP server, and a synthetic 100k-thread
mailbox. **Nothing has yet run against the owner's real Gmail or Microsoft 365
accounts** — that needs the owner's OAuth clients (see "Your steps").

## Milestones

| Milestone | State | Notes |
|---|---|---|
| M0 Spike | Done, except real-mailbox sync | Engine built from source (arm64), pinned to Mailspring 2.0.0's engine `beea1db` + 6 patches. Runs with no Mailspring account. `docs/engine-protocol.md`, `docs/m0-findings.md`. |
| M1 Read-only client | Done | Supervisor, OAuth onboarding, unified list, thread view, live updates, design tokens. |
| M2 Actions and compose | Done | Optimistic actions + undo, composer, From rules, signatures, attachments, drafts synced to server (engine patch 0004), outbox with send confirmation. |
| M3 Speed layer | Done | Full keymap, ⌘K palette, local search with operators, preloading, perf budgets as tests (`scripts/bench.sh`), CI workflow written (not pushed). |
| M4 Workflow | Done | Split inbox, snooze, follow-up, send later, undo send, late-send hold, menu-bar helper, Dock badge. |
| M5 AI | Done (untested with a real key) | OpenRouter key in Keychain, model picker, ⌘J draft/edit, ⇧S summary, context preview. |
| M6 Settings and polish | Settings done | All settings screens, remappable shortcuts, `settings.json`. "Two weeks of daily use" is yours. |

Also built (P1): remote-image load once / always for sender, attachments with
Quick Look, one-key unsubscribe, notifications per split, mute, snippets.

## Performance (100k-thread fixture, under load)

All gated budgets pass (`scripts/bench.sh`, `--ui`, `--app`). Highlights:
keypress → paint p95 16–22 ms, palette 23 ms, composer 4 ms, autocomplete 5 ms,
search keystroke p95 26 ms (core), 0/600 dropped scroll frames, launch 0.5–1.0 s,
idle CPU < 0.2 %, RSS 350–420 MB without engines (mostly mmapped DB).

## Your steps (only you can do these)

1. Google Cloud: OAuth client type **Desktop app** (Workspace: consent screen Internal).
2. Entra ID: public client, platform "Mobile and desktop" with redirect `http://localhost`,
   delegated `IMAP.AccessAsUser.All`, `SMTP.Send`, `offline_access`, Graph `Mail.Send`,
   `Mail.ReadWrite`, admin consent; tenant IMAP enabled. `SMTP.Send` is required even
   when sending via Graph.
3. Run the app:
   ```bash
   scripts/build-engine.sh
   pnpm install && pnpm tauri dev
   ```
   Paste the client ids in onboarding and sign in to both mailboxes. (Or run the M0
   command-line exit test first: `docs/m0-runbook.md`.)
4. Optional: add an OpenRouter key in Settings → AI.
5. Server search (SRC-4) needs **no extra scopes**: it runs inside the engine over IMAP with the
   scopes above (Google `https://mail.google.com/`, Microsoft `IMAP.AccessAsUser.All`). It needs
   an engine built with patch 0006 (`scripts/build-engine.sh`) to find mail a first sync has not
   stored yet; an older binary still finds mail whose body isn't downloaded.

## Known gaps and risks

- Real Gmail/M365 behaviour unverified: OAuth, Graph send, draft upload on real Gmail,
  snooze label/folder creation, refresh-token rotation, memory with two engines.
- The engine adds `User-Agent: Mailspring` to outgoing mail (upstream behaviour).
- Remote-image proxy does not defend against DNS rebinding.
- Patch 0003 removes upstream's "binary must be called mailspring" check — fine for
  a personal build; revisit before any public release (GPLv3 also applies then).
- Engine pin bump to upstream `e735c44` is recommended (patches apply and build).
- First query on a cold disk takes ~165 ms (inside launch time).
- Server search (SRC-4) is built (engine `search-remote` + patch 0006, docs/m1-design.md "Server
  search") but untested against real Gmail X-GM-RAW / Exchange IMAP SEARCH; M365 can't search
  non-ASCII text or `has:attachment` on the server.
- Not built: ask-your-inbox (AI-7, P1), launch at login.
