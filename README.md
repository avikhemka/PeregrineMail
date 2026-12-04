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

Snooze (H), Send later (⌘⇧L) and Remind me (⌘⇧H) read natural-language times with time
zones: `tom`, `td3p`, `later`, `2d3pmgmt`, `tom morn sg time`, `tom 10 EDT`; the preview shows
their clock and yours, and every guess it made. Scheduled sends go out only while Peregrine is
running and the Mac is awake.

Remote images load only for people you know by default (your organisation, people you
email often, your allow list), always through a private proxy with trackers removed;
Settings → Reading changes it.

## On the Mac

Peregrine is a native macOS app, not a browser tab:

- **⌘W** (or the red button) hides the window; mail keeps syncing and scheduled sends go out.
  The Dock icon, "Open Peregrine" in the menu-bar menu or opening the app again brings the same
  window back (into full screen if it was closed from there). **⌘Q** quits.
- **Menu bar**: Peregrine, File (New Email ⌘N, Check Mail Now, Close Window ⌘W), Edit (the usual
  editing items, Find… ⌘F), View (sidebar, command palette, search, shortcuts, Go to…, full
  screen), Message (Reply, Reply All, Forward, Mark Done, Snooze, Star, Unread, Move, Trash,
  Spam, Undo, Summarise, Translate), Window, Help. Each item runs the same command as its
  shortcut, is greyed out where the shortcut would do nothing, and shows the shortcut (single
  keys in the title, so they never take a key you type).
- **Menu-bar icon**: Open Peregrine, New Email, Check Mail Now, the Inbox's unread count,
  scheduled sends, snoozes returning today (each opens its view), Settings…, Quit.
- **Dock**: the unread badge (the splits chosen in Settings → Notifications), and a right-click
  menu with New Email, Open Inbox, Check Mail Now.
- **Notifications** for one new message offer Mark Done, Mark Read and Reply; clicking one opens
  the conversation. (Hover a banner for the actions, or choose Alerts for Peregrine in System
  Settings → Notifications to always see them.)
- **Settings → General → macOS**: a global "New Email" shortcut that works from any app (off
  until you record one) and "Make default" to open mailto: links in Peregrine.
- **Links**: `mailto:` links (once Peregrine is the default mail app) and `peregrine://` links
  open a composer, a conversation or a search: `peregrine://compose?to=&cc=&bcc=&subject=&body=`,
  `peregrine://open?thread=<id>`, `peregrine://search?q=<text>`. A link only ever fills in a
  composer for you to review; it never sends, attaches files or runs anything.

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
   enabled for the domain (Workspace admin → Gmail → End User Access). In APIs &
   Services → Library, enable the **Gmail API** (Peregrine imports your Gmail
   signatures and send-as aliases into Settings → Identities), alongside the **People
   API** and **CalDAV API** (contacts and calendar). Mail works without them.
   Imported signatures are saved locally in a signature library, so any address (Microsoft
   365 and IMAP included) can use them; ⌥⌘S in the composer changes it for one email.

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

3. **AI** (optional). In Settings → AI choose **OpenRouter** (key from openrouter.ai) or
   the **Claude API** (key `sk-ant-…` from platform.claude.com → API keys), and paste the
   key. It is stored in the macOS Keychain. Without a key, the AI features stay hidden.
   Then set up **Your writing style** (same screen, per account): write a few notes on how
   you write, or press **Generate from my sent mail** (sends the text of about 36 of your
   recent sent emails to the provider you chose, with quotes and signatures removed; names
   inside the emails are included), review the
   result and **Save**. With **Write in my style** on, ⌘J drafts get these notes
   plus up to 12 of your own sent emails, ones to the same people first.
   In the composer, **⌘J** opens the AI bar: it writes a draft, rewrites what you selected or
   the whole email ("change the amount to $4,200 everywhere"), and keeps taking instructions
   to refine the result (⌘Z undoes one round, ⌥⌘Z all of them). ⌘1–⌘4 shorten, lengthen, fix
   grammar or change the tone, also from the small bar that appears under selected text.
   The model, and what AI has cost (today, this month, all time), are in the same place;
   **Model for each job** there lets drafts, summaries, translation, automatic AI and so on each use their own model.
   Summaries are kept: a conversation you summarised (or that has an automatic summary) shows it
   again when you open it, with no new request; they and Ask answers are always written in English
   (**Summary language**). Mail in another language shows **Translate** (⇧T): the language is
   detected on your Mac, and the translation (sent only when you ask) is kept too. ⇧T also
   translates mail it did not flag (romanised Nepali or Hindi, say) when you ask.

4. **Run.** Build the app (engine included) and open it:

   ```bash
   scripts/build-app.sh --install   # -> build/app/Peregrine.app, then installed in /Applications
   ```

   `--install` quits a running Peregrine, replaces /Applications/Peregrine.app with the new
   build and opens it (`scripts/install-app.sh` does just that step; `--open` instead opens the
   build in place). Builds are signed with your Apple Development certificate when the
   Mac has one (Xcode → Settings → Accounts), so Keychain "Always Allow" lasts across updates;
   otherwise ad-hoc, and macOS asks again after each build. Override with
   `PEREGRINE_SIGN_IDENTITY`. For development instead:

   ```bash
   scripts/build-engine.sh          # -> build/engine/mailsync (arm64)
   pnpm install && pnpm tauri dev   # the app, using build/engine
   ```

   Onboarding opens on first launch: paste the Google client ID and secret and the
   Microsoft client ID (and tenant ID), then sign in to each account. Client IDs go to
   Peregrine's settings; the Google secret and all tokens go only to the Keychain.
   Signed downloads come later.

   **Shortcuts.** Press `?` for all shortcuts (anywhere outside a text field): every
   command with the keys that work now, filterable by name or key (one letter, like `e`,
   finds what that key does). In a conversation `↓`/`↑` (or `J`/`K`) change conversation and
   `⌥↓`/`⌥↑` (or `N`/`P`) move between its messages (`⌘↑`/`⌘↓` first / latest, `O` / `⇧O` expand one / all). `⌘K` is the command
   palette; change any shortcut in Settings → Keyboard shortcuts (`⌘,`).

   **Debugging.** To run with detailed logs (core, engine and UI errors in one file):

   ```bash
   scripts/debug-app.sh             # logs to ~/Library/Logs/Peregrine/latest.log
   ```

   `--dev` runs the development build instead, which also has the web inspector
   (Cmd+Opt+I). Tokens are scrubbed from the log; it may contain addresses and subjects.

## Development

```bash
pnpm typecheck && pnpm test                    # UI tests
(cd src-tauri && cargo test --lib)             # core tests (includes the command allow-list guard)
/usr/bin/python3 -m unittest discover tools/m0 # M0 tooling
scripts/bench.sh [--ui] [--app]                # performance budgets
pnpm e2e:shortcuts                             # every shortcut, every context (must stay green)
pnpm dev                                       # UI only, in a browser, against src/lib/mock.ts
```

`pnpm e2e:shortcuts` presses every keyboard shortcut in every context (list, conversation,
search, selection, Snoozed, Scheduled, composer, each modal) against the UI build and the
in-browser mock, in headless WebKit (the engine the app runs in) and Chromium. Many actions have
no button, so CI treats it as a hard gate (`e2e-shortcuts` job, one step per engine). It needs
bench/ui's browsers once: `cd bench/ui && pnpm install --ignore-workspace && node
node_modules/playwright-core/cli.js install chromium-headless-shell webkit`.
Useful flags (`node tests/e2e-shortcuts/run.mjs …`): `--browser webkit|chromium|both`,
`--grep text`, `--jobs n`, `--retries n`, `--coverage`, `--headed`, `--list`. A new or changed shortcut needs an entry in
`tests/e2e-shortcuts/annotations.mjs` and a case; see `tests/e2e-shortcuts/README.md`.

Developing without engines against a synthetic mailbox: `tools/fixtures/README.md`.
Agent and contributor rules: `CLAUDE.md`. Contracts: `docs/m1-design.md`.

## Licence

The engine is GPLv3. This project is private for now; licensing is decided
before any public release (PRD §15).
