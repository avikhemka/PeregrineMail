# Peregrine status — 2 December 2026

Branch `peregrine-dev`. Everything below is built and tested locally against a
local Dovecot server, the engine's fake IMAP server, and a synthetic 100k-thread
mailbox. **Nothing has yet run against the owner's real Gmail or Microsoft 365
accounts** — that needs the owner's OAuth clients (see "Your steps").

## Milestones

| Milestone | State | Notes |
|---|---|---|
| M0 Spike | Done, except real-mailbox sync | Engine built from source (arm64), pinned to upstream `e735c44` (bumped from Mailspring 2.0.0's `beea1db` on 2 Dec) + 7 patches. Runs with no Mailspring account. `docs/engine-protocol.md`, `docs/m0-findings.md`. |
| M1 Read-only client | Done | Supervisor, OAuth onboarding, unified list, thread view, live updates, design tokens. |
| M2 Actions and compose | Done | Optimistic actions + undo, composer, From rules, signatures, attachments, drafts synced to server (engine patch 0004), outbox with send confirmation. |
| M3 Speed layer | Done | Full keymap, ⌘K palette, local search with operators, preloading, perf budgets as tests (`scripts/bench.sh`, the binding gate, run locally); CI runs tests and reports bench numbers (report-only on shared runners). |
| M4 Workflow | Done | Split inbox, snooze, follow-up, send later, undo send, late-send hold, menu-bar helper, Dock badge. |
| M5 AI | Done (untested with a real key) | OpenRouter key in Keychain, model picker, ⌘J draft/edit, ⇧S summary, ⇧A ask your inbox (AI-7), context preview. |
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
   `build-engine.sh` re-fetches and re-patches the engine first when the pin or a patch
   changed, so after the `e735c44` bump it replaces the older `beea1db` build in `build/engine`.
   Paste the client ids in onboarding and sign in to both mailboxes. (Or run the M0
   command-line exit test first: `docs/m0-runbook.md`.)
4. Optional: add an OpenRouter key in Settings → AI.
5. Server search (SRC-4) needs **no extra scopes**: it runs inside the engine over IMAP with the
   scopes above (Google `https://mail.google.com/`, Microsoft `IMAP.AccessAsUser.All`). It needs
   an engine built with patch 0007 (`scripts/build-engine.sh`) to find mail a first sync has not
   stored yet; an older binary still finds mail whose body isn't downloaded.

## Known gaps and risks

- Real Gmail/M365 behaviour unverified: OAuth, Graph send, draft upload on real Gmail,
  snooze label/folder creation, refresh-token rotation, memory with two engines.
- Outgoing mail says `X-Mailer: Peregrine` (engine patch 0006; was `Mailspring`). The IMAP `ID`
  sent only to Coremail servers still names Mailspring.
- Patch 0003 removes upstream's "binary must be called mailspring" check — fine for
  a personal build; revisit before any public release (GPLv3 also applies then).
- Engine pinned to upstream `e735c44` (2 Dec; protocol and schema unchanged from `beea1db`,
  engine-protocol §0). Its one new error key, `folder-has-role-children` (DestroyCategoryTask),
  needs UI text if folder delete is ever added; Peregrine queues no DestroyCategoryTask today.
- First query on a cold disk takes ~165 ms (inside launch time).
- Launch at login is a hand-written LaunchAgent (not SMAppService); untested in a signed,
  installed bundle. If the user switches it off in System Settings › Login Items, the app's
  toggle still reads on (macOS keeps that override; the app cannot see it). A login launch
  hides the window but still shows the Dock icon (activation policy unchanged).
- AI-7 ask your inbox (⇧A) is built and tested against a fake OpenRouter and the small
  fixture DB; not yet tried with a real key or model. Retrieval is keyword-based (no LLM
  query rewrite), so questions phrased without words that appear in the mail find little.
- Server search (SRC-4) is built (engine `search-remote` + patch 0007, docs/m1-design.md "Server
  search") but untested against real Gmail X-GM-RAW / Exchange IMAP SEARCH; M365 can't search
  non-ASCII text or `has:attachment` on the server.
- Remote-image proxy and one-click unsubscribe now pin a validated public IP (DNS-rebinding
  guard) and bypass any system HTTP proxy, so a mandatory corporate proxy would break both.
- The engine harness's `search-remote-noop-refused[fake:dovecot]` fails on upstream `e735c44`
  itself (unpatched too); every other scenario passes (286 passed, 61 skipped).
- Not built: nothing from the PRD's P0/P1 lists is left unbuilt; everything remaining is
  real-account verification and daily use.
- Triage gaps closed on `w1/triage` (CMP-6, ACT-4, SND-3, §7.3.3), with these limits:
  - The list now holds at most 400 rows (100-row pages, 4 kept, 50-row lookahead). Fast J/K
    across a page boundary is covered by the lookahead; not yet felt in the real WKWebView.
  - ⌘A on a huge view loads every row as light refs (`thread_refs`) outside the list cache;
    on the 100k fixture: inbox 31k rows 85 ms / 9.6 MB, All Mail 91k rows 243 ms / 27 MB of JSON. An action pressed before the refs arrive waits for them (no optimistic paint until
    then). A select-all archive is sent as 500-thread engine tasks; not yet run against a real
    engine at that size. Search select-all pages the query 1,000 rows at a time.
  - Paste-to-attach sends bytes over the raw IPC body (no JSON array); paperclip uses the
    native Open dialog from Rust. Neither is exercised by a DOM/UI test (the repo has no DOM
    test environment); the logic is unit-tested in `composer/attachments.test.ts`.
  - Editing a scheduled send keeps its time and follow-up; a time that passed while editing
    sends now (with the undo window) rather than re-asking with the late prompt. The kept time
    lives only in the open composer: closing it without sending leaves a plain draft (a red
    toast says it is no longer scheduled), and a crash while editing does the same silently.
  - Review pass on `w1/triage` fixed: Z after a list mute now unmutes too; a select-all action
    skips rows a pending action or snooze already removed; a second key press while the refs
    load no longer runs the action twice; pasted file names with control characters are
    refused. M inside an open thread (ThreadView) still has the older behaviour: its toast's
    Undo unmutes, a bare Z only undoes the archive.
  - A whole-view action costs, in the webview (node, M-series): 31k rows about 40 ms to build
    and apply, 91k about 100 ms (over the 50 ms budget, once, for an uncommon action). After
    it, the list pages through the not-yet-archived rows until the engine catches up; this was
    not watched in the real app.
  - After a select-all action, a cancelled move / snooze picker does not give the selection
    back (⌘A again).
