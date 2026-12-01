# Peregrine (working name)

A keyboard-first, local-first email client for macOS. A fast React/Tauri shell
over the open-source [Mailspring-Sync](https://github.com/Foundry376/Mailspring-Sync)
engine, which syncs Gmail and Microsoft 365 over IMAP/SMTP into local SQLite.

Personal build. The spec is `docs/prd/Peregrine-PRD-v0.4.md`
(`docs/Peregrine-PRD-v0.4.docx`).

## Status

Milestones M0 to M6 are built and tested against local fakes; nothing has yet run
against real Gmail or Microsoft 365 accounts. Current state and known limits:
[`docs/STATUS.md`](docs/STATUS.md).

## Setup

One-time, about an hour (PRD §10). You need a Mac on Apple Silicon with Xcode
command-line tools, Rust (rustup), Node and pnpm. Detailed console click-paths are in
[`docs/m0-runbook.md`](docs/m0-runbook.md) §1 (Google) and §2 (Microsoft).

1. **Google.** In the Google Cloud console, create a project and an OAuth client of
   type **Desktop app** (no redirect URI to register; it uses `http://127.0.0.1:<port>`).
   Copy the client ID and secret. For a Google Workspace domain, set the consent
   screen's user type (Audience) to **Internal**: no Google verification is needed and
   tokens do not expire weekly. Scopes: `https://mail.google.com/`, `openid`, `email`,
   `profile` (plus `contacts` and `calendar`, which the engine also uses). IMAP must be
   enabled for the domain (Workspace admin → Gmail → End User Access).

   > **Personal Gmail / External apps:** an External app left in **Testing** mode has
   > its refresh tokens expired by Google after **seven days**. You then have to sign in
   > again every week (Settings → Accounts), or publish the app (In production), which
   > for the restricted `mail.google.com` scope means going through Google's verification.

2. **Microsoft 365.** In Entra ID, register an app as a **public client**
   (platform "Mobile and desktop", redirect `http://localhost`, "Allow public client
   flows" = Yes; no secret). Add the delegated permissions `IMAP.AccessAsUser.All`,
   `SMTP.Send` and `offline_access` (plus `User.Read`, and `Mail.ReadWrite` / `Mail.Send`
   for sending through Graph, and the calendar/contacts scopes in the runbook). The
   tenant must allow IMAP for the mailbox (`Set-CASMailbox … -ImapEnabled $true`), and an
   administrator may need to **grant admin consent**. Copy the Application (client) ID
   and, for a single-tenant app, the Directory (tenant) ID.

3. **OpenRouter** (optional). Create a key at openrouter.ai and paste it into
   Settings → AI. It is stored in the macOS Keychain. Without it, the AI features stay off.

4. **Run.** Build from source:

   ```bash
   scripts/fetch-engine.sh          # engine at the pinned SHA + patches/engine
   scripts/build-engine.sh          # -> build/engine/mailsync (arm64)
   pnpm install && pnpm tauri dev   # the app
   ```

   Onboarding opens on first launch: paste the Google client ID and secret and the
   Microsoft client ID (and tenant ID), then sign in to each account. Client IDs go to
   Peregrine's settings; the Google secret and all tokens go only to the Keychain.
   Signed downloads come later.

## Development

```bash
pnpm typecheck && pnpm test                    # UI tests
(cd src-tauri && cargo test --lib)             # core tests (includes the command allow-list guard)
/usr/bin/python3 -m unittest discover tools/m0 # M0 tooling
scripts/bench.sh [--ui] [--app]                # performance budgets
pnpm dev                                       # UI only, in a browser, against src/lib/mock.ts
```

Developing without engines against a synthetic mailbox: `tools/fixtures/README.md`.
Agent and contributor rules: `CLAUDE.md`. Contracts: `docs/m1-design.md`.

## Licence

The engine is GPLv3. This project is private for now; licensing is decided
before any public release (PRD §15).
