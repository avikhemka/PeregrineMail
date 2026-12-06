# Peregrine status — 4 December 2026

Branch `peregrine-dev`. Everything below is built and tested locally against a
local Dovecot server, the engine's fake IMAP server, and a synthetic 100k-thread
mailbox. **Nothing has yet run against the owner's real Gmail or Microsoft 365
accounts** — that needs the owner's OAuth clients (see "Your steps").

Roadmap (what comes next and why): [docs/ROADMAP.md](ROADMAP.md).

## Milestones

| Milestone | State | Notes |
|---|---|---|
| M0 Spike | Done, except real-mailbox sync | Engine built from source (arm64), pinned to upstream `e735c44` (bumped from Mailspring 2.0.0's `beea1db` on 2 Dec) + 15 patches. Runs with no Mailspring account. `docs/engine-protocol.md`, `docs/m0-findings.md`. |
| M1 Read-only client | Done | Supervisor, OAuth onboarding, unified list, thread view, live updates, design tokens. |
| M2 Actions and compose | Done | Optimistic actions + undo, composer, From rules, signatures, attachments, drafts synced to server (engine patch 0004), outbox with send confirmation. |
| M3 Speed layer | Done | Full keymap, ⌘K palette, local search with operators, preloading, perf budgets as tests (`scripts/bench.sh`, the binding gate, run locally); CI runs tests and reports bench numbers (report-only on shared runners). |
| M4 Workflow | Done | Split inbox, snooze, follow-up, send later, undo send, late-send hold, menu-bar helper, Dock badge. |
| M5 AI | Done (untested with a real key) | Two providers, OpenRouter or the Claude API (owner request, 2 Dec 2026), each with its own Keychain key and model picker; ⌘J AI bar v3 (one card: draft, edit a selection or the whole email, refine with free instructions round after round, each round one undo step; ⌘1–⌘4 quick edits; floating quick bar under a selection), ⇧S summary (kept in the app-DB AI cache, PRD §7.4), ⇧A ask your inbox (AI-7). AI surfaces show no model, provider or token details; Settings → AI → Spend logs every request's tokens and cost locally (Claude API estimated at list price). |
| M6 Settings and polish | Settings done | All settings screens, remappable shortcuts, `settings.json`. "Two weeks of daily use" is yours. |

Also built (P1): remote-image load once / always for sender, attachments with
Quick Look, one-key unsubscribe, notifications and Dock badge per chosen split, mute from
the list or the conversation (with unmute, a muted marker and Z undo), snippets.
P2: read-only calendar invitation cards (READ-7); generic IMAP/SMTP accounts with a password
(ACC-9, "Other (IMAP/SMTP)" in Add account; checked with the engine's `--mode test`, password
in the Keychain only; docs/m1-design.md "IMAP/SMTP accounts"); **automatic AI**, off by
default (AI-5): AI-8 one-line summaries of long inbox threads in the list rows, and SPL-6 AI
categories (an "AI category is X" split condition). One background queue with daily request and
token caps, at most 2 requests at once, back-off on 429/5xx/offline and a low-battery pause;
results in the app-DB AI cache. Settings → AI → Automatic AI; docs/m1-design.md "Automatic AI".
**Gmail signature import**: Gmail signatures and verified send-as aliases are imported into
Identities in the background after a Google sign-in and once at launch for accounts never
imported, plus "Refresh from Gmail" in Settings → Identities. Local edits are never
overwritten automatically. Needs the **Gmail API** enabled in the Google Cloud project
(README Setup step 1); untested against a real Gmail account. Microsoft 365 / IMAP accounts get
a paste-your-Outlook-signature hint; signatures over 50 KB get a size warning.

**Natural-language scheduling, reliable Send later and Remind (owner request, 4 Dec 2026,
branch `nl-time-scheduling`, 0.2.11).** Snooze / Send later / Remind read `tom`, `td3p`,
`later`, `2d3pmgmt`, `tom morn sg time`, `tom 10 EDT`, … with time zones and DST (310-row
corpus test: 259 from the spec, 51 from review); the preview shows their clock and yours and flags every guess. ⌘⇧H (⌥⌘R) sets a
reminder in the composer (if no reply / regardless, presets 1d–1w, chip, Remove), H on a thread
with a reminder edits it, G H lists snoozes and reminders. The reminder is written with the send
(no side blob), starts at the confirmed send, waits for a sync pass before firing, and is cancelled
by a reply on any account. Sends: engine-down wait notice and late rule re-applied, stuck-send
timeout, automatic retry of unwritten tasks, failure notifications, quit warning. Settings →
Sending → Scheduling / Reminders. docs/m1-design.md "Send later and Remind (0.2.11)".
Untested against real accounts. Its app-DB migrations are v7 (outbox / follow_ups columns) and v8
(`outbox.remind_started`), after 0.2.10's v6; v6–v8 are idempotent and re-checked on every open.

**Remind me (owner request, 6 Dec 2026, branch `remind-unify`, unreleased).** Snooze and
reminders are one feature: `H` opens one picker everywhere ("if no reply" default from
`remind.defaultMode`, `Tab` / `⌘⇧H` switch to "regardless", `⇧Tab` the options row), one bell,
one Reminders view (`G H`, ⌫ removes either kind), `Z` undoes the last one and restores what it
replaced. Backend: `remind_set` / `remind_edit` / `remind_cancel` / `remind_restore` /
`reminders_list` over both tables (a snooze for a conversation in an inbox, a follow-up for the
rest); App-DB v10 adds `snoozes.if_no_reply` (default 1). Contract: docs/remind-me.md. Not run
against real accounts.

**Focus mode and Think later (owner request, 5 Dec 2026, unreleased).** `G F` walks the Inbox,
a split, a mailbox or the Think later pile one conversation at a time (sidebar and list hidden,
summary and "Action for you" when cached), every conversation one key (`R` reply and the next
opens on send, `E` done, `H` remind me, `T` think later, `J` skip, `K` back, `Z` back to the last
decision, `Esc` leaves), "N left" and why-chips in the bar. Order from the user's own data
(person, To you, waiting on you, AI asks, written to before; Smart / Newest / Oldest).
`T` parks a conversation on the Think later pile (`G L`, sidebar count): out of Peregrine's
inbox views, never moved on the server; `⌥T` picks a gentle resurfacing time; a reply brings it
back at once. Nothing is archived or moved in bulk. Design and contract: docs/focus-mode.md,
docs/m1-design.md "Focus mode and Think later". Not run against real accounts; the Dock badge
still counts parked unread conversations. `focus.order` is in Settings › Reading › Focus mode and
in the focus bar.

**Insights (owner request, 6 Dec 2026, branch `insights`, unreleased; spec docs/insights.md).**
`G Y` (palette "Insights", Your week's last row, Settings › Reading › Progress and celebration)
opens a page over the main sheet: time bought back (with a keyboard tip), your year (Handled or
Mail map), your inbox going down, reply time before and since Peregrine and words written, done
for you (chips, caught fixes, summaries), your mail and how you handle it (chapters every 2,500
decisions, people lists in memory only, optional numbers-only AI write-up), and records that never
go down. Ledger: new `auto` kinds (words, chips, fixes, summaries) that never earn time, a
lifetime `activity_rollup`; `mail_day` read from the mail DB on its own read-only connection
(incremental, then a sliced first read back 24 months). Nothing runs at launch or on a key path.
Mock: `?insights=rich` (seasoned) and `?insights=empty` (day 0). Not run against real accounts.

**Delight and Focus (owner request, 6 Dec 2026, branch `delight-focus`, unreleased; spec
docs/delight-and-focus.md).** Smart in Focus is routing, not a score: sections fixed at the
session's start (Needs you, New today, This week, then the backlog month by month; people first,
automated mail in sender batches), a frozen capture per session so reading, replying, an AI
summary or toggling Newest and back never reorder the walk (the §1.3 repros fail on 0.2.17 and
pass now). The bar shows the section and what is left in it, a segmented rail, accurate chips;
`]` / `[` move between sections; a checkpoint card after this week's sections. Delight: an
activity ledger (counts only, app DB migration 10, 400 days), time bought back from a versioned
Keystroke-Level model ("How we count"), the message slot, rolling digits, the end card's
bought back / clicks / inbox line / projection, the Esc summary toast, zero states, inbox
milestones, the sidebar Today line, the inbox "N need you" chip, Your week, Settings › Reading ›
Progress and celebration (Full / Quiet / Off; Off records nothing). Manual check against the
fixture (`PEREGRINE_HOME=<fixture> PEREGRINE_NO_ENGINE=1 pnpm tauri dev`, `G F` on Smart, note
the first conversation, Newest then Smart): not run in this session (headless agent); the Rust
repros and the e2e "Newest then Smart: the same conversation" case cover it. Not run against
real accounts.

**Signature library (owner request, 3 Dec 2026, branch `signature-library`).** Signatures are
saved locally and shared by every identity: Settings → Identities → Saved signatures (New, Edit
with paste of rich HTML / images, Rename, Duplicate, Delete — confirmed when in use, users fall
back to none), and per address two pickers, "New emails" and "Replies & forwards" (default: same
as new). Gmail import writes one entry per send-as signature ("Gmail · <address>", source
`gmail:<address>`), assigned only to an identity that never had a signature choice; the
overwrite rules apply to the entry, and an imported entry deleted here stays deleted. So a
signature pulled from Gmail can sign Microsoft 365 mail. App DB migration 5 moved every
identity signature into the library (identical HTML shared). In the composer ⌥⌘S (palette
"Change signature…") picks the signature for that email only, replacing just the signature
block (⌘Z undoes it). `settings.json` is version 3 (`signatures` list; identities name theirs).
Not checked against a real Gmail account or in the packaged app yet.

**Reading pane and ⌘B (owner request, 6 Dec 2026, branch `pane-view`, unreleased; spec
docs/reading-pane.md).** An optional three-column layout (Settings › General › Reading pane,
View › Reading Pane, ⌘⇧\, palette "Turn reading pane on/off"): the list cursor's conversation
beside the list. `openId` keeps meaning "the conversation has the keyboard"; a new `paneId` is
what the pane shows (`src/features/thread/paneFollow.ts`: at once on a press or click, 90 ms after
a held J stops, once search results settle; keys that act on the pane flush a waiting switch).
↵ / Space / O move the keyboard into the pane, Esc comes back; ThreadView `keyScope`
("full" | "preview" | "none") leaves Space and O to the list while it only previews. A preview
counts as read after `reading.paneMarkReadAfter` seconds on screen (default 2; paused while the
window is hidden; U cancels). Selection card, server-only rows never downloaded on a move,
Reminders' cursor drives the pane, Scheduled and focus mode stay full width, narrow windows (main
area under 780 / 764 px) fall back to one column without changing the setting. Divider: drag
(CSS variable per frame, saved once), ←/→, double-click resets. ⌘B now toggles the sidebar (⌘\
kept; `mod+b` in WEBVIEW_CHORDS so the composer keeps bold), inert in focus mode. Bench:
`ui.pane_*` and `ui.key_e_done_pane` (`bench/ui/run.mjs --pane-only`); e2e
`cases/reading-pane.mjs` (contexts pane-list, pane, pane-selection, pane-narrow; `?pane=right`,
`?panedwell=N`, `?panew=N`). Review fixes: search, Reminders and the composer footer fit the
list column / pane width; moving into the pane by any route (click in the pane or a message
body, ↵ in Reminders) marks read once (Shell region effect); typing a search never starts the
dwell; double-click moves in only on a row; the preview's Reply all shows no ↵; divider Esc
blurs and its aria values follow the width. `sidebar.mjs` runs every ⌘\ case with ⌘B too.

**Attachments (owner request, 6 Dec 2026, branch `attachments`; design and status
docs/attachments.md).** A forward shows the attachments it carries (they were sent but never
shown), keeps body images inline, waits for originals still downloading, offers files on earlier
messages as one chip, and checks size and missing files before the undo window. In a
conversation `A` focuses the attachments, `←` / `→` move, Space previews the focused chip, else
the marked one when it is on screen, else pages (`⇧Space` pages up); Quick Look gets every
attachment of the conversation; `⌘S` / `⇧⌘S` save into Settings → General's folder (default
Downloads, never overwriting); Enter opens a read-only quarantined copy, and programs ask first.
Composer: `⇧⌘A` attach, `⌥⌘A` chips (Space preview, `⌫` remove). Review fixes: a forward of a
not-downloaded message swaps its preview quote for the full original when it arrives (an edited
quote is kept and send asks twice), engine files are copied only once complete, body images are
capped and never silently dropped, the poll re-asks the engine and gives up with Retry, cached
copies go with a removed account and are swept daily. Quick Look: the in-process QLPreviewPanel
(`reading/quicklook.rs`, branch `native-quicklook`, after 0.3.1 dropped the crashing `qlmanage`);
its arrows move the chip cursor (`preview:current`); audio and video open in their app; kill switch
`attachments.quickLook`. Not done: body-image Quick Look. Not run against real accounts or in the
installed app, and not yet checked with the screen unlocked (docs/attachments.md §7).

**Answer chips (owner request, 5 Dec 2026, branch `answer-chips`; spec docs/answer-chips.md).**
Under the summary card's "Action for you", up to four decision chips (`1`–`4`, `0` Other…,
`←` / `→` preview) that write a whole reply in his voice: Reply / Reply all / Forward with the
chip's recipients, at most one question (`ChipQuestion`, ⌘1–⌘3 suggestions with sources), an
"Answer each" sheet for multi-ask mail, and a prepared (pre-written, pre-checked) top reply that
inserts with no request. Rust core in `src-tauri/src/ai/reply/` (chips call with strict JSON +
local validation, thread facts and claims, risk checks, context pack from a local reply memory
built from sent mail, streamed draft with a cited plan, V1 local claim check, conditional judge
and one repair, preparation with attach / cancel, learning and calibration, all in the app DB,
migration 9); commands `ai_chips_request`, `ai_reply_*` and events `ai:chips` / `ai:verify`.
UI in `src/features/chips/` (row states, keys, composer status line, `⌘'` / `⌥↵` flags, two-step
send, Settings › AI › Answer chips with what was learned). New jobs `chips`, `reply-draft`,
`verify` (+ spend kind `reply-prepare`); five `ai.chips.*` settings. Tested against the fake
provider (cargo), the browser mock (`?chips=1|slow|offline|stale|error|lite|loading`) in vitest
and both e2e engines, the recorded 15-case eval (`cargo test --lib chips_eval_recorded`) and the
bench budgets; **not yet with a real key or real mail**. Not done: the 100-case and live evals,
the personal replay, the `reply.memory_build` / `memory_tick` / `draft_prepare` and four UI
bench budgets (§22, §23 of the spec), and the fixture generator's reply-pair patterns.

**AI bar v3 (owner request, 4 Dec 2026, branch `ai-bar-v3`).** ⌘J is one card with one
instruction field in every state. Drafts, selection edits and whole-email edits ("change the
amount to $4,200 everywhere") are all written in place in the body, inside a region the session
owns; after a result the field takes the next instruction, round after round, each round one
undo step (⌘Z / ⇧⌘Z in the card, ⌥⌘Z discards all, ⌘R retries, ↵ on an empty field keeps).
⌘1–⌘4 Shorten · Lengthen · Fix grammar · Tone ▸ (bare digits and letters always type), Tab to
the chip row. The user's selection is kept exactly (shown with a CSS highlight; the old bar
could select the whole composer in WebKit); whole email never includes the signature or quoted
history. Shorten / Lengthen are relative to the current text and verified (one firmer retry,
else "Couldn't shorten this further"). A floating quick bar under any selection in the body
runs the same edits. New backend command `ai_rewrite` (draft refine → draft job and spend,
edits → edit job); Claude API caches the system prompt and the thread. Tested against the fake
provider and the browser mock in Chromium and WebKit; not yet with a real key. Design and
budgets: docs/m1-design.md "AI bar v3".

**Model for each job (owner request, 3 Dec 2026, branch `ai-models`).** Settings → AI → Model
for each job: drafts, edits, summaries, ask your inbox, the writing-style profile, automatic
summaries and automatic categories can each use their own model (per provider: `ai.models`,
`ai.anthropic.models`); unset = the default model. One resolution (`AiService::model_for`), used
by every request and the automatic queue; a chosen model the provider no longer lists falls back
to the default with a quiet warning on its row. Summary caches follow their own job's model.
Tested against fakes and the browser mock (`?aijobs=demo`); not yet with a real key.

**Write in my voice v2 (AI-6, branch `feat-voice-v2`).** The ⌘J "Write in my style" switch (Settings → AI since AI bar v3)
now sends (a) a per-account **writing-style profile** (Settings → AI → Your writing style:
plain text ≤ 2,000 chars in the app DB `ai.styleProfiles`, editable, mirrored to
`settings.json`, dropped with the account; "Generate from my sent mail" streams one from ~36
recent sent emails via `ai_style_generate`, user-triggered, nothing saved until Save) and
(b) up to 12 examples (≤ 800 chars each, ≤ 9,000 in all) of the user's own **sent** mail
(`ai/voice.rs`: Sent folder / Gmail Sent label threads plus an FTS lookup of each recipient,
ranked: to the draft's recipients (labelled `to="<name>"`, at most 8), then same kind
(reply/new), then newest; quotes, signatures, auto-generated, short and near-duplicate mail
skipped; the thread being replied to excluded). Off sends neither. (The "Context sent" line that showed this was removed with
the AI declutter; the request is internal only.) Not yet tried with
real sent mail or a real key; selection timing on the 100k fixture in docs/m1-design.md "AI".
Review fixes: ⌘↵ no longer saves mid-generate; the composer's setup link focuses that
account's box; the recipient lookup only takes this account's sent threads, newest first; an
account with few sent threads no longer walks the whole category index (new gated budget
`ai.voice_samples_few_sent`); wrapped `On … <x@y>` / `wrote:` attributions are cut; the
disclosure now says names inside the emails are sent.

**Conversation buttons, full-width layout, Space opens (owner request, 3 Dec 2026, branch
`ui-view`).** The conversation header has quiet icon buttons for Done / Snooze / Move / Star /
Trash, each open message's header has Reply / Reply all / Forward icons, and a labelled reply
bar sits under the newest message (Reply all leads when more than one other person is on it).
Every button runs the same keymap command as its key (tooltips show the key as bound, remaps
included); an older message's buttons reply to that message (`draft_create` `messageId`).
`src/features/thread/ThreadActions.tsx`. The list and the conversation now use the pane's full
width (`--content-max` and the 780 px column removed; side padding `--pane-x`). Space opens the
cursor row in every list (Inbox, splits, search results, Snoozed, Drafts, Scheduled) as a second
key of `thread.open`; inside a conversation it stays Quick Look / page down.

## Performance (100k-thread fixture, under load)

All gated budgets pass (`scripts/bench.sh`, `--ui`, `--app`). Highlights:
keypress → paint p95 16–22 ms, palette 23 ms, composer 4 ms, autocomplete 5 ms,
search keystroke p95 26 ms (core), 0/600 dropped scroll frames, launch 0.5–1.0 s,
idle CPU < 0.2 %, RSS 350–420 MB without engines (mostly mmapped DB).
Core data path (wave 2): a view's first page is served before its snapshot exists (worst
view 29 → 6-9 ms; the 29 was at 200 rows, the like-for-like pre-B1 number is reported as
`db.threads_page.cold_pre_b1`), refreshes are one `threads_pages` call (no torn pages,
"unchanged" in 0.03 ms), a launch warm-up builds the start view off the window path, and search
keystrokes during sync use the previous base while it is recent, then `search:base` re-runs the
query (p95 ~105 → ~55 ms). docs/m1-design.md "Thread list paging".

**Bulk actions and the sync indicator (wave 2).** ⌘A keeps the selection in Rust
(`src-tauri/src/db/bulk.rs`: `bulk_select` / `bulk_queue` / `bulk_rows`): the bridge
carries a handle and per-account counts (~740 B at 91k threads; `thread_refs` sent 10 MB
for the 31k inbox, 28 MB for All Mail). An action applies at once to the loaded rows and, by
predicate, to rows loaded later (`BulkScope` in the overlay); Rust expands task templates into
engine tasks `id.0`, `id.1`… of ≤ 500 threads, and undo templates filter by each thread's state
at ⌘A (prior flags, labels it had or lacked). E pressed before Rust answers is shown at once
(overlay hold) and runs when the selection is in; Z cancels it. Rapid E E E within 150 ms is
one engine task per kind and account (`TaskBatcher`); Task deltas fan out to each action, so
Z still undoes one at a time. The bottom-right sync indicator (`src/features/sync`) shows
unconfirmed changes, sends and snoozes after 1 s of continuous work, and engine syncing as
soon as `engine:sync-state` reports it (the core already waited 1 s; at once when offline with
changes waiting or on failure: red, with Retry / Undo); the "still
working" toast is gone. Budgets: `ui.bulk_done_100`, `ui.bulk_done_1000`, `ui.select_all_done`
(p95 ≤ 50), `ipc.select_all_bytes` (≤ 1 MB), `db.bulk_select.inbox` (p50 ≤ 100).

## Your steps (only you can do these)

The same steps, written up per PRD §10, are in `README.md` → Setup (onboarding links there).

1. Google Cloud: OAuth client type **Desktop app** (Workspace: consent screen Internal).
   A personal Gmail (External) app left in Testing mode has its refresh token expire after
   seven days: sign in again weekly, or publish the app.
2. Entra ID: public client, platform "Mobile and desktop" with redirect `http://localhost`,
   delegated `IMAP.AccessAsUser.All`, `SMTP.Send`, `offline_access`, Graph `Mail.Send`,
   `Mail.ReadWrite`, admin consent; tenant IMAP enabled. `SMTP.Send` is required even
   when sending via Graph.
3. Build and open the app (release build with the engine inside):
   ```bash
   scripts/build-app.sh --open
   ```
   It writes `build/app/Peregrine.app`; for development use `scripts/build-engine.sh` and
   `pnpm tauri dev` instead.
   `build-engine.sh` re-fetches and re-patches the engine first when the pin or a patch
   changed, so after the `e735c44` bump it replaces the older `beea1db` build in `build/engine`.
   Paste the client ids in onboarding and sign in to both mailboxes. (Or run the M0
   command-line exit test first: `docs/m0-runbook.md`.)
4. Optional: in Settings → AI pick OpenRouter or the Claude API and add that provider’s key
   (a Claude API key, `sk-ant-…`, is checked with Anthropic when you save it).
5. Server search (SRC-4) needs **no extra scopes**: it runs inside the engine over IMAP with the
   scopes above (Google `https://mail.google.com/`, Microsoft `IMAP.AccessAsUser.All`). It needs
   an engine built with patch 0007 (`scripts/build-engine.sh`) to find mail a first sync has not
   stored yet; an older binary still finds mail whose body isn't downloaded.

## Known gaps and risks

- ACC-9 IMAP/SMTP accounts: verified only against the engine harness's fake IMAP (Dovecot
  personality) and fake SMTP in cleartext on 127.0.0.1 (`accounts::imap_it`, ignored test:
  `--mode test` with right / wrong password / closed port, sync to idle from the Keychain
  password, folder roles incl. the `Peregrine/Snoozed` folder, no labels). **Unverified:** any
  real provider (Fastmail, iCloud, a hosted Dovecot/Postfix), SSL/TLS and STARTTLS against a
  real certificate, sending and the Sent copy from the app (the engine's own harness covers
  send + Sent APPEND for `imap` accounts on Dovecot), snooze and archive actions from the app on
  a generic server (a server without an Archive folder makes archive fail with "This account
  has no Archive folder"), and the add / re-auth form in the real Tauri window (checked in the
  browser mock only). Untrusted (self-signed) certificates are refused; there is no "trust
  this certificate" step (the engine supports `*_certificate_sha256` pinning; not wired).
  Changing the servers of an added account means removing and adding it again (the id is
  derived from the servers and user names); adding the same address again with other servers,
  or an address that is already signed in, is refused. So is the reverse (an OAuth sign-in for
  an address already added with a password), after the browser step. A password of a few characters is
  scrubbed wherever it occurs, which makes that account's debug log and task error texts hard
  to read (parsing and exit classification use the raw output and are unaffected). One
  password serves IMAP and SMTP. The engine's
  own log file (`mailsync-<id>.log`) is written by the engine; mailcore marks login commands
  private and the engine drops them, but Peregrine cannot scrub that file.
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
- Claude API provider (owner request, 2 Dec 2026): built over plain HTTP (no Rust SDK) and
  tested only against a local fake
  Anthropic server (streaming, refusal, fallback block, mid-stream error, 401/403/404/413/
  429/529/5xx, model-list pagination, key check, no sampling params). Not yet tried with a
  real key. Limits: the request shape is pinned to API version `2026-10-21` and the
  `server-side-fallback-2026-07-01` beta; prices in the model picker come from a built-in list
  (new models show "—"); Claude API spend is estimated from token usage at list price (the
  price table in `ai/anthropic.rs` must be updated by hand when Anthropic changes prices); a
  429 shows the `retry-after` wait
  but does not retry by itself; a reply cut off at `max_tokens` is shown as it is, without a
  warning; older Claude models from the live list are sent without `output_config.effort` only
  when the list marks effort unsupported, and are otherwise untested; prompt caching only marks the AI-6 voice-sample system prompt
  and only pays off when that prefix reaches the model's minimum cacheable length.
  **Owner to do:** the CLAUDE.md rules still say "Nothing leaves the machine except provider
  mail traffic and user-triggered OpenRouter requests" (and "OpenRouter client" under Core);
  they should name both AI providers. Not changed by the agent: CLAUDE.md edits are yours to
  make. Suggested wording: "…except provider mail traffic and user-triggered requests to the
  chosen AI provider (OpenRouter or the Claude API)." The Tauri CSP needs no change (AI
  requests go from Rust; `connect-src` stays `'self' ipc: http://ipc.localhost`).
- AI spend (Settings → AI → Spend): every request that reached the provider is logged in the
  app DB (`ai_usage`), including failed and cancelled streams; tokens a cut-off stream had not
  reported yet are estimated (~4 characters a token), and an OpenRouter request cut off before
  its last chunk is priced from the model list. Requests from before this change are not in
  the log. "OpenRouter says" is OpenRouter's own total for the key (all apps using it), fetched
  in the background when Settings → AI opens, only while OpenRouter is the chosen provider, and
  never shown for a key that has since been replaced. Claude prices are a hand-kept table keyed
  by alias (a dated snapshot id such as `claude-haiku-4-5-20251001` prices as `claude-haiku-4-5`);
  a model with no known price shows as "—" / "N unpriced", never as $0. Tested against fake
  providers only.
- Automatic AI (AI-8, SPL-6) is tested against a fake provider only: real-model summary quality,
  classification accuracy and real token use per request are unmeasured, and it has not run in
  the bundled app. Choices: "long" = 4+ messages or 6,000+ characters of text; the queue looks
  at the newest 300 inbox threads only; a classification is sticky per thread (new replies
  don't re-classify; editing a category does, 45 s after the last edit); the daily caps reset
  at local midnight and count every attempt that reached the provider (offline attempts do
  not); three rejected requests in a row pause the queue for 6 h; low battery comes from `pmset` (cached 2 min); "offline" is noticed through
  network errors (back-off), not the system's reachability API. Cached summaries stay visible
  for an account whose AI switch is turned off later (nothing new is sent for it). An account
  added while an automatic switch is on starts with its AI switch off (also for ⌘J / ⇧S, which
  then say AI is off for the account) until it is turned on in Settings → AI; the browser mock
  does not model this. A thread whose newest message has no body yet waits up to 10 minutes
  for it before its snippet is summarised or classified. Removing an account deletes its AI
  cache rows.
- AI cache (PRD §7.4) holds finished thread summaries, automatic one-line summaries, AI
  categories and translations (automatic rows pruned after 90 days / 20,000 rows; summaries and
  translations made by hand are kept until their thread's account is removed). A summary made by hand is
  served whatever the model now (the model is metadata) and, after new mail, shown marked
  "Before the latest N messages · Update"; automatic lines and categories stay per model. Draft, edit and ask results are not
  cached, by design. The AI-6 voice-sample toggle is still per-browser `localStorage`, not a
  setting.
- Server search (SRC-4) is built (engine `search-remote` + patch 0007, docs/m1-design.md "Server
  search") but untested against real Gmail X-GM-RAW / Exchange IMAP SEARCH; M365 can't search
  non-ASCII text or `has:attachment` on the server.
- Remote-image proxy and one-click unsubscribe now pin a validated public IP (DNS-rebinding
  guard) and bypass any system HTTP proxy, so a mandatory corporate proxy would break both.
- The engine harness's `search-remote-noop-refused[fake:dovecot]` fails on upstream `e735c44`
  itself (unpatched too); every other scenario passes (286 passed, 61 skipped).
- Accounts (ACC-5/6/7, branch `w1/accounts`): re-auth is now tied to the account (provider
  `login_hint`, wrong mailbox refused with `oauth-wrong-account`) and one click from the sidebar
  alert, the title-bar warning, the command palette or Settings; removal deletes the account's app-DB rows, staged
  copies, attachment files and engine logs as well as its mail rows and Keychain item; Settings ›
  Accounts › Offline mail (`sync.bodyWindowDays`) shortens the body window and restarts sync.
  Limits: `login_hint` and the wrong-account check are unverified against real Google/Entra
  sign-in pages (a Microsoft UPN that differs from `mail` would be refused as "another
  mailbox"); removal waits up to 60 s for a send already on the wire, after that (and for a
  send still in its undo window or scheduled) the send is dropped without confirmation; if
  removal fails after the engine reset (app DB or Keychain error) the account stays listed
  with its engine stopped until removal is retried; shortening the window frees disk only
  gradually (the engine's periodic cache clean-up drops bodies older than the window that
  were fetched more than 14 days ago; nothing is deleted at once); recent search queries
  (`search.recent`) are kept, since they are not tied to an account.
- Tauri command allow-list (SEC-7.5): app commands now go through the ACL (build.rs manifest,
  `permissions/ui.toml`, main-window capability; guard + MockRuntime tests in
  `src-tauri/src/acl_guard.rs`). The capability no longer grants `core:default` or
  `opener:default`: of Tauri's own commands the webview gets events, title-bar drag /
  double-click zoom, the dev-tools toggle, and `openUrl` for http(s)/mailto only. Verified with
  the mock runtime and `cargo build`'s capability validation, not yet clicked through in a
  `pnpm tauri dev` / bundled app; a missed grant would show as a "not allowed" rejection in
  the console (first things to check there: title-bar drag, dropping a file on the composer,
  opening a link). `follow_up_cancel`, `follow_ups_list` and
  `unsubscribe_info` are registered but not granted to the webview (no UI caller); grant them in
  `ui.toml` when the UI starts calling them (the guard test will say so).
- READ-7 invitations are parsed only from the engine's stored calendar file, so they appear
  once the message body (and with it the file) is downloaded; an invitation that exists only
  as an HTML body without a text/calendar part shows no card. Recurrence is described from the
  RRULE alone (EXDATE/RDATE and per-instance changes are ignored). A TZID the file doesn't
  define is resolved by the webview's `Intl` data; an unknown non-IANA name shows the written
  wall time with the zone name. Not yet seen with real Google/Outlook invitations (fixtures are
  hand-written in their formats).
- "Updated" on an invitation means METHOD:REQUEST with SEQUENCE > 0; a first invitation for an
  event its organizer had already edited carries a higher SEQUENCE and is labelled "Updated" too.
- Mute: Z unmutes together with the archive that went with the mute, at any depth of the undo
  history. If the engine refuses that archive, the conversation stays in the inbox and stays
  muted (marker shown; M unmutes). The M / Z key flow has unit tests for its store and undo
  bookkeeping but no Shell-level key-press test, and none of the three features has been
  looked at in the running app.
- The Dock badge follows `notify.splits` and is hidden while notifications are off; it is a
  count of unread conversations (not messages) and, for "inbox", of every account's inbox.
- Shortcut sheet (`feat-shortcut-sheet`): `?` outside a text field opens every command with its
  effective keys (remaps included), grouped, filterable, with a composer section (formatting,
  ⌘J AI card with its ⌘1–⌘4 chips and ⌘4 tone menu, the quick bar) and the search operators; commands that do nothing in the
  current view are dimmed (a snapshot of live keymap handlers when it opens). `help.shortcuts`
  is a normal keymap command (palette, rebindable; the close key and hints follow the binding).
  While open the sheet owns the keyboard (window capture listener), so nothing fires behind it.
  A one-letter filter matches keys only. AI composer rows dim without an AI key.
  Bench `ui.shortcuts_open`, 50 ms budget.
- Not built: nothing from the PRD (P0, P1 or P2) is left unbuilt (audit of 2 Dec 2026); everything remaining is
  real-account verification and daily use.
- Triage gaps closed on `w1/triage` (CMP-6, ACT-4, SND-3, §7.3.3), with these limits:
  - The list now holds at most 400 rows (100-row pages, 4 kept, 50-row lookahead). Fast J/K
    across a page boundary is covered by the lookahead; not yet felt in the real WKWebView.
  - ⌘A keeps the selection in Rust (`bulk_select`, wave 2; it used to load every row as light
    refs, `thread_refs`, 9.6–27 MB of JSON). A select-all archive is sent as 500-thread engine
    tasks; not yet run against a real engine at that size. Search select-all pages the query
    1,000 rows at a time.
  - Paste-to-attach sends bytes over the raw IPC body (no JSON array); paperclip uses the
    native Open dialog from Rust. Neither is exercised by a DOM/UI test (the repo has no DOM
    test environment); the logic is unit-tested in `composer/attachments.test.ts`.
  - Editing a scheduled send keeps its time and follow-up; a time that passed while editing
    sends now (with the undo window) rather than re-asking with the late prompt. The kept time
    lives only in the open composer: closing it without sending leaves a plain draft (a red
    toast says it is no longer scheduled), and a crash while editing does the same silently.
  - Review pass on `w1/triage` fixed: a select-all action skips rows a pending action or
    snooze already removed; a second key press while the refs load no longer runs the action
    twice; pasted file names with control characters are refused.
  - Mute: `w1/reading` and `w1/triage` each built ACT-6 list mute; the merge keeps one
    (`features/thread/mute.ts`: M toggles, `thread.unmute`, optimistic marker, Z unmutes with
    the archive, rollback). Triage's select-all applies to it (M after ⌘A mutes every row of
    the view), and its all-or-nothing multi-account mute was ported into `setMuted`.
  - A whole-view action costs, in the webview (node, M-series): 31k rows about 40 ms to build
    and apply, 91k about 100 ms (over the 50 ms budget, once, for an uncommon action). After
    it, the list pages through the not-yet-archived rows until the engine catches up; this was
    not watched in the real app.
  - After a select-all action, a cancelled move / snooze picker does not give the selection
    back (⌘A again).

## Engine and supervisor speed round (wave 2, engine)

- Engine patches 0008-0014 (docs/engine-build.md §4): foreground deltas within 25 ms;
  need-bodies fetched once per message; no 1-4 s start delay; a queued task interrupts the
  foreground's body batch; the foreground starts before the first folder list (existing
  accounts) and the first pass lists once; initial sync lists headers before prefetching
  bodies; `CALENDAR_CONTACTS_SYNC=0` (left on in the app); 0015: a worker waiting to retry a
  rejected login reports it. The engine is now pin + 15 patches. need-bodies still refetches
  a stored body when an attachment file of it is missing (on-demand attachment download).
- Core: `WORKER_STATE_EVENTS=1` and the `engine:sync-state` event (engine-protocol §4.4);
  need-bodies sent when the foreground comes up, 60 s safety net instead of 15 s; tasks queued
  while an engine starts or restarts are held in memory and flushed in order after the
  handshake (failed `task:update` if the run ends for good); `--mode migrate` skipped when the
  DB is at schema 17 and VACUUM is not due (~360 ms per launch).
- Review fixes: held tasks are decided under one lock (no task stranded or written to a
  dying process during a restart; overlapping restarts counted); `engine_sync_states` command
  returns the last `engine:sync-state` per account (the indicator listens, then reads it); worker-driven
  "syncing" shows only after 1 s; build-engine.sh checks the engine's schema version against
  `ENGINE_SCHEMA_VERSION`.
- Not checked against a real account yet; harness and fake-engine tests only.

## Perceived-speed polish (wave 3, polish: speed plan Q2, P3-P6)

- Q2 search: no 25 ms debounce. A keystroke with nothing in flight goes out at once;
  keystrokes during a query coalesce into one trailing query for the newest text. The search
  base is warmed at idle 1.5 s after launch (and again when `/` opens). Clearing the box puts
  the base view back at once; an in-flight answer is shown only while the newest text extends
  it (otherwise dropped). Budget `ui.search_keystroke` (one key per 180 ms, nothing in flight)
  tightened to p95 ≤ 60 ms; new `ui.search_burst` (a word typed at 30 ms a key, last key ->
  final results painted) gates the trailing path. The honest gain is the removed 25 ms
  debounce; the wave-2 "before" figure was taken at load ~286 and is not comparable.
- P3: overlays (palette, modals, sheets, toasts) enter opacity-only in 40 ms (`--dur-3`; 0 with
  reduced motion). After a keydown the row under a resting pointer is not highlighted until the
  mouse really moves (`lib/hoverIntent.ts`; also stops the palette's hover-select on WebKit's
  synthetic mousemoves). Not done: the snooze WhenPicker's hover-select still follows synthetic
  mousemoves.
- P4 toast diet: compact, bottom-left (top-right while the composer is open), 3 s, at most
  three. No toast for routine E / S / U when the screen shows it (E keeps "Marked done · Z" in
  views the row stays in: All Mail, Starred, Sent, search); their undo is quiet only when the
  row is back on screen. Only the newest toast shows the Z chip. No "Draft saved"; "Sent · Z / Undo" for the undo window instead of a countdown,
  nothing on release or delivery. Errors and non-obvious undos (Trash, Spam, Move, Mute, bulk)
  keep theirs.
- P5: one-click unsubscribe has no confirm dialog; the POST is held 5 s with Undo / Z
  ("Unsubscribing from X": quitting the app inside the hold drops the request).
- P6: window focus after a quiet minute sends `wake-workers`; live list and split refreshes
  run on a timer while the window is hidden.
- Not checked in the real app with real accounts; unit tests and the UI bench only.

## Thread open speed round (wave 3, thread: Q4, B5, B6, P1)

- Q4: the thread cache holds 64; the shell warms the cursor's thread and three ahead in the
  direction of travel (and one behind) on every move, no timers, at most 3 requests in
  flight, latest wins. `mail:changed` marks entries stale (still painted) and re-warms. The
  newest message's missing body is requested as soon as a detail lands (deduplicated for
  30 s; opening a thread asks again). A change during an in-flight fetch chains a refetch.
- B5: `thread_get {expandedOnly, expand}` renders only the bodies the view shows; the rest
  carry `bodyDeferred`. Sanitised bodies are cached in Rust (`db/bodies.rs`) keyed by
  message id, body hash and remote-image mode. The open view takes thread-level star/unread
  from the projected row (S, U, Z, rollback follow). The 100k fixture
  has 50 heavy (10 × 30-300 KB HTML) conversations; the small fixture is unchanged.
  `gen_mailbox.py` now skips the FTS5 shadow-table DDL (SQLite 3.54 refuses it).
- B6: no remount per J; the previous conversation stays until the next is ready; frame
  heights cached per message and width; the next conversation's small bodies are laid out
  hidden (no images) at idle (WebKit: after 400 ms with no key, at most 50 KB; unmeasured).
- P1: a conversation is marked read once it is on screen, from any entry point (optimistic,
  quiet even when refused, not in Z's history; U undoes; J-skipped threads stay unread);
  Settings → Reading → "Mark as read when opened" (`reading.markReadOnOpen`, default on).
- Numbers: re-open of a heavy thread (the UI's `expandedOnly` call, body cache) p95 ~0.6 ms,
  gated ≤ 5; first open (nothing cached) p95 13-19 ms, gated ≤ 30, above the 10 ms target, so
  it relies on the prefetch; all bodies from the cache 1.2 ms (36.7 ms uncached). Rust call
  only, IPC not included; `ui.open_thread_fast_j` 0 skeletons in 20
  (was 20); `ui.thread_open_to_stable` p95 25-28 ms (was 35 ms). The UI mock has small
  bodies, so the layout-shift fix is not exercised on heavy HTML in the bench; not checked
  in the real app (WKWebView) or against real accounts.

## Lists: instant view switching and quieter sync (wave 3, lists)

- B2: per-view first-page cache (8 views) filled by the live list and an idle prefetch of the
  adjacent splits and g targets; Tab, g i/s/t/d and Esc from search swap it in during the
  switching render, then refresh behind it. Pages a change touched are never shown (see
  m1-design "Lists"). Skeleton rows only after 150 ms with nothing to show.
- Q3: `mail:changed` scoped by class (bodies, tasks, folder status no longer refresh every
  list, split and the sidebar); splits throttled to 200 ms while syncing; a hidden list waits
  until shown (a panel or Snoozed; an open thread keeps its list current, E / J advance
  through it); equal rows keep their objects (memoised rows skip no-op refreshes).
- Q8 selection highlight not animated; P2 sidebar and split badges move with the keypress
  (pending patches; a count read that may already include an unconfirmed action is held, at
  most 1 s, so it is not counted twice); P7 hover prefetch (65 ms).
- Review fixes: an open thread no longer pauses its list's refreshes (E past row 100 closed the
  reading view); the overlay collects settled patches only up to the oldest loaded page's
  `asOf`; split edits and snooze undo mark cached pages stale; Esc from search after a miss
  keeps feeding the view cache; after a change the prefetch waits for 1 s without input and
  re-reads only the 3 likeliest stale views.
- Mock UI bench (headless Chromium, load 7-51): view switch → rows p50/p95 30.7/39.6 ms before,
  16.1/27.1 ms after (rows in the keypress frame); a cold switch (cache emptied) is still two
  frames, 32.6/36.2 → 30.4/36.6 ms. Backend reads during a 5 Hz sync storm 15.2/s before,
  7.05/s after (threads 3.5, splits 1.76, mailboxes 1.76). Not checked in the real app or
  against a real account.

## Launch round (wave 3, launch: B4, P8, B10)

- B4: one `bootstrap` command (src-tauri/src/bootstrap.rs) returns accounts, mailboxes,
  settings, splits, the start view (first split when splits are on) and its page 0. The mail-DB
  half is read on the startup warm thread while the webview loads. The UI sends it as the boot
  chunk's first statement (Tauri API imported statically) and mounts React once it is in, with
  everything seeded: no splash, no skeleton, no inbox-then-split double fetch. Contract:
  docs/m1-design.md "Launch". Fallback: no reply in 1 s → the old per-command path (a late
  reply's page 0 is still used).
- Release app, fixture, no engines, 5 runs: exec → first real rows painted (median)
  628 → 518 ms (`app.launch_to_rows_ms`, gate 800); exec → first page served 548 → 463 ms.
  Time line of one launch: Tauri build ~80 ms, AppKit start to `setup` ~250 ms, webview
  navigation ~350 ms, rows painted ~520 ms.
- Last-session row snapshot: not done (mail content stored a second time, and a visible row
  swap after new mail, while the real page 0 is already ready by the time the UI asks).
- P8: Settings, Onboarding / Add account, SplitEditor, AI ask and AI settings are separate
  chunks, preloaded one per idle slot after the first rows paint; once loaded they render with
  no Suspense frame. Boot chunk 659 → 562 KB JS (205 → 179 KB gzip), CSS 118 → 91 KB.
- B10: `scripts/debug-app.sh` sets `PEREGRINE_DEBUG_TIMINGS=1`; the release webview then logs
  `timing: key=… paint_ms=…` and `timing: thread_open via=… head_ms=… body_ms=…` at debug to
  the core log (`grep 'timing:' ~/Library/Logs/Peregrine/latest.log`). Only the "installed"
  line was checked in the real app (no synthetic keystrokes here). Memory is gated on
  `app.footprint_mb` ≤ 300 (138 MB); `app.rss_mb` is report only.
- Open: `app.idle_cpu_pct` measures ~1.2 % (budget 1) on both this branch and the wave-2 base
  at the same time; the app process shows active CVDisplayLink threads while idle, so some
  infinite CSS animation is running with engines disabled (the sync indicator spinner is the
  likely one, src/features/sync/sync.css). Integration fix: the busy glyph is only given
  its spin class while the indicator is visible, and the CSS animation is scoped to
  `.sync-ind.is-visible`, so nothing animates at idle. Not re-measured yet (run
  `scripts/bench.sh --app`).
- Wave-3 integration fixes: search results warm only the top hit after 100 ms quiet (no
  prefetch per keystroke; server-only rows never warmed); hover prefetch needs real pointer
  movement and goes through the capped Q4 queue (`warmExtra`); the B10 thread-open probe keys
  on `article.tv[data-thread-id]` and ignores the hidden B6 pre-render frames; no row
  background transitions under `data-kbd-nav`; outbox attention, Scheduled and Snoozed
  refreshes coalesce on `nextFrame` (run while hidden); one shared idle gate (`lib/idle.ts`:
  input quiet 250 ms, then idle) for the B2 view pass (full passes too; a new target list
  drops the old one), the P8 chunk preload and the Q2 search warm; the launch view pass starts
  after the 300 ms catch-up.
- Review fixes (launch): page 0 no longer waits on split membership. The start view comes
  from the split definitions and page 0 from the B1 inbox head (56-71 ms on the 100k fixture,
  was 114-148 ms behind a full membership build); the counted split list follows, and the
  reply waits at most 120 ms for it. The launch Dock badge count now waits for that read
  (`bootstrap::wait_for_launch_read`): building membership at the same time made the head
  read give up. The UI waits at most 1 s for the reply (was 1.5 s), seeds each part under a
  guard (a throwing seed falls back, the app still mounts), and still uses a late reply's
  page 0. Account state events seen while `accounts_list` is in flight win over its reply.
  The launch mark now waits for a real frame: before, rows reaching the DOM ahead of the
  first frame (the normal fast launch) were logged as "painted", so the earlier 518 ms
  median was mostly DOM time. Runs without a frame log a different line and do not count;
  the median needs a real paint in more than half the runs; `app.cold_launch_to_rows_ms`
  (run 1) is report only. The mark and its bench line are on only with
  `PEREGRINE_DEBUG_TIMINGS=1` (bench/launch.py sets it); one shared watcher also stops on
  the empty list and triggers the P8 preload. Real paints, 5 runs, load 4-5 (build before
  the badge wait): exec → rows
  painted median 549 ms (`app.launch_to_rows_ms`), exec → first page served 460 ms.
  With the screen locked every run is `no_frame` and the gate now reports a breach instead
  of a DOM time; idle CPU is then 0.0-0.1 %, consistent with the idle-CPU cost being a
  running CSS animation.

## Smart remote images (wave 3, images: owner request)

"Don't load everybody's remote images, but load people from my own organisation or people I
email very frequently." Contract: docs/m1-design.md "Reading" → "People you know".

- New default `reading.remoteImages = "trusted"` ("Load for people you know (recommended)";
  also "Block all" / "Load all"). Installs that never chose (no app-DB row) move to it; the
  `settings.json` mirror's old `"block"` is not imported as a choice, once: files older than
  version 2 (`registry::former_default`); a later hand edit to `"block"` imports.
  Anyone who picked Block or Load automatically in the app keeps it.
- People you know = organisation (your account / alias domains + `internalDomains`, subdomains
  match, public mail providers excluded; the domains found are shown in Settings), frequent
  correspondents (sent to ≥ N times across accounts, N = 2, 1-10), the allow list; a new
  "Never load images from" list overrides all of them. Each rule has a toggle.
- The sent-recipient counts (positive Sent evidence only, each send once by Message-ID) are
  built in the background after the launch warm-up (retried on the next change if the mail DB
  was not there yet) and updated incrementally on `mail:changed`; the per-message decision is
  hash lookups (no mail-DB SQL beyond one small Folder-role read per thread; policy inputs are
  cached until a setting / identity / account change).
  100k fixture: build 341 ms p50 (`reading.trust_build`, report only; 50.7k sent messages,
  9.4k addresses), decision p95 0.00018 ms (`reading.image_decision`, gate 0.05 ms).
- The body-cache key holds the decision's outcome; prefetch / hidden pre-layout only cache HTML
  (images are fetched only when shown). A change that can stop images loading drops cached
  renders that loaded them; the `reading:image-trust` listener is installed at app start.
- Thread view: blocked → banner with Load images (⇧I), "Always for <sender>" and a ⋯ menu with
  "Never for <sender>"; never-listed → a one-line note (Load once / Undo); loaded by trust → no
  note, only a faint image mark by the date (tooltip says why; its menu offers Never). Palette:
  "Always / Never load images from this sender".
- Limitation: the engine stores no Authentication-Results / DMARC, so a forged From in your
  domain or of someone you email often is trusted (Settings says so in one line). Guards: never
  for Spam / Trash copies, "from yourself" only with Sent evidence, and a Reply-To that is not
  the sender / your organisation / a frequent correspondent turns both rules off for that
  message. Images still only go through the `remote_image` proxy.
- Not done: the counts are not persisted (rebuilt each launch, ~0.3 s in the background);
  deleted sent mail is only subtracted at the next full build; not tried against real accounts.

## Brand (logo kit)

- The Peregrine logo kit is in `assets/brand/` (SVG masters, README, preview). App icon: `src-tauri/icons/` from the kit's `tauri-light` set (black falcon on white). Menu-bar tray: a monochrome template image (`icons/tray-template@2x.png`) that macOS tints for light, dark and selected. In the UI, `Mark` (src/app/icons.tsx) draws the falcon in the text colour (sidebar, launch splash, onboarding). Dev favicons in `public/`.

## Sync status: header sync apart from the offline body download (wave 3, sync-status)

- Owner report: Settings → Accounts showed Gmail "Syncing · 100%" for hours. Headers were
  current; the engine was draining the "Keep message bodies for: All mail" backlog at ~1 body/s
  and set the folders' `busy` for it, and the background's "running" kept
  `engine:sync-state` syncing.
- Status: `account:state` reads `idle` ("Up to date") once every folder's headers are current;
  the download is a separate `bodies {have, want, fraction}` counted read-only from the mail DB
  (`engine::bodies::progress`, ≤ every 30 s, blocking thread, only while the engine reports a
  backlog). `engine:sync-state` treats a running background as idle once headers are current.
  The UI shows "Downloading for offline · 55%" as a quiet line in Settings → Accounts, the
  sidebar account tooltip and as an info row in the sync popover; no spinner
  (`src/lib/syncStatus.ts`). Contract: engine-protocol §4.4.
- Engine patch 0016 (docs/engine-build.md): background backlog batches of 150, 10 bodies per
  UID FETCH (≤ 2 MB a chunk, ≤ 32 MB / 90 s a pass), no wait between passes, yields up to 5 s
  per chunk while the foreground is busy; `busy` is header work only, body work is
  `peregrineBodiesBusy`. Fake server: 120 bodies in 12 FETCHes, ~0.4 s. After review: a chunk
  is stamped attempted only once its FETCH returns (a quit mid-FETCH no longer loses up to 10
  bodies for good); the pass after markAllFoldersBusy checks all headers before any body
  (launch/wake no longer shows "Syncing" for the sum of the folders' body passes) and reruns
  at once only for folders that still had body work; a stale body
  count can no longer outlive the backlog; a removed folder is dropped from the summary; the
  mock's download simulation is off with `newmail=0` (UI bench) or `offline=0`.
- Not checked against the real accounts: the running app still has the old engine until it is
  rebuilt (`scripts/build-app.sh`); throughput on Gmail is expected to be many times the old
  ~1 body/s but was not measured.

## Shortcut end-to-end suite (wave 3, shortcut-e2e)

- `pnpm e2e:shortcuts` (tests/e2e-shortcuts/) presses every shortcut in every context against
  the UI build and the in-browser mock in headless Chromium: 318 cases over a generated
  inventory of 61 commands, 40 component-local key groups and rebinding (542 command×context
  cells, each "works" or "must do nothing"). The inventory generator reads command ids, keys and
  every `useCommand` / `keymap.on` site from the code and fails when an annotation is missing or
  stale. CI job `e2e-shortcuts` (macos-15) runs it with `--jobs 3 --retries 1 --coverage` as a
  hard gate; a full run with `--coverage` also fails if any inventory cell has no passing test.
  How to run and how to add a case: README "Development", tests/e2e-shortcuts/README.md.
- Shortcut bugs it found, all fixed:
  - Keys reached the view under Settings (focus sits on a button, not a field): G-sequences
    switched the view behind it; ⇧S toasted or started a summary; ⇧U started an unsubscribe,
    ⇧I loaded images, Space opened Quick Look. go.*, ai.summarize (AiHost fallback and
    AiSummary) and the conversation's reading keys are now gated on the shell's modal flag.
  - ⌘K / ⌘J on Settings' section list were taken as K / J (and swallowed). ⌘K over Settings now
    opens the palette in its place. ⌘1 could not be recorded as a shortcut (the ⌘-digit section
    keys took it while recording; ⌘⇧digit also jumped sections).
  - ⌘, over the shortcut sheet did nothing although the sheet advertises it: it now opens
    Settings → Shortcuts. ⌘K over the sheet stays inert by design (the sheet owns the keyboard).
  - C did nothing in Snoozed and Scheduled (gated on the list's keys); it needs no row.
  - Space in a conversation opened with the keyboard did not scroll (focus on <body>): it now
    pages the conversation itself when there is no attachment.
  - Fast repeats flickered or ended wrong: U U U / S S S flipped back and could stick on the
    wrong value, and Z after E E E hid restored rows again. Cause: a mail:changed acked every
    pending change on the thread, including ones still batched (src/lib/overlay/store.ts); it
    now acks only the oldest unsettled one. The mock now applies an account's tasks in order,
    like the engine.
  - E on a search result (or in All mail / Starred / Sent) gave no feedback: the toast policy
    was never told whether the row left the list. Undo of a quiet action is now quiet only
    when the restored row is on screen.
  - Recent searches from the current session never showed under `/` (a cached first load
    overwrote them). ⇧↓ in the search field submitted the search.
  - Dead `src/app/Palette.tsx` (still registering a Back handler) removed.
- Not covered by this suite (mock limits): native menu accelerators and WKWebView key events
  (check ⌘-chords in the real app), engine-only semantics (left to the Rust contract tests),
  and which file Quick Look previews (the mock only counts calls).

## Links in messages and keys after a click into one (WebKit, branch `webkit-links-keys`)

Owner report (3 Dec 2026): clicking a link in an email did nothing. Root cause, proved with a
native WKWebView harness: message HTML renders in `<iframe sandbox>` without `allow-scripts`,
and WebKit never runs event listeners on such a frame, even ones the parent added. The parent's
click and keydown listeners therefore never ran in the app; the click became a new-window
request that Tauri denied. Chromium runs those listeners, so the Chromium-only e2e suite and the
browser mock never saw it. Second symptom of the same cause: after a click into a message body,
no shortcut worked until focus was moved out.

- Links: `src-tauri/src/links.rs`. The main window is built in `setup` from its config entry
  (`create: false`) with `on_navigation` / `on_new_window`: http(s) and mailto open in the
  default browser / mail app (opener plugin, Rust API) and are cancelled in the webview; the
  app origin and the message frames (`about:srcdoc`) load; every other scheme is refused. Pure
  decision functions, unit-tested. Left, ⌘ and middle click all arrive as a navigation for the
  link (checked in a real WKWebView with real mouse events), so each opens exactly once.
- Keys: focus that lands in a message frame moves to the frame's wrapper (`div.mail-frame`,
  tabIndex -1) on the next task; text selected in the message stays selected and ⌘C copies it
  (document `copy` handler reads the frame's selection; it stays out when a field has focus, so
  ⌘C in the palette, recipients or composer copies the field's text). docs/m1-design.md "Sandbox reasoning".
- The shortcut suite now runs in WebKit as well as Chromium (`--browser webkit|chromium|both`,
  default both; CI runs both as hard gates): 344 cases, each engine green with full coverage.
  New cases (`cases/message-body.mjs`): link click opens a new window with the link's URL and
  the app stays put; ⌘-click and middle-click; S / J / K / E / # / Esc after a click on message
  text; drag-select then ⌘C; ⌘C in a field with a message selection; ⌘C after a click
  elsewhere; unsubscribe and invitation Join links.
- Other WebKit-only bugs it found, fixed: links inserted with ⌘K (and anything inserted by
  paste, snippets or AI) carried `style="font-size: var(--text-lg); font-family:
  var(--font-ui)"` into the mail (WebKit copies custom-property CSS into insertHTML; the editor
  now drops `var(--…)` inline styles); the split editor's name field was not focused for a new
  split (a timer raced React's commit).
- Not run in the real app here (it would share the owner's LaunchAgent and support folder);
  the Tauri window and handlers are covered by `cargo test` (build) and the WKWebView harness.

## Stored summaries, English summaries and Translate (branch `summaries-translate`, owner request 4 Dec 2026)

- **Root cause of the lost summaries:** the summary card started hidden on every mount and only
  looked for a stored summary on ⇧S, so leaving a conversation dropped it; and that lookup only
  accepted a row written by the active provider and the *current* Summaries model for the thread
  exactly as it is now, so a per-job model change, a provider switch or one new message made ⇧S
  pay for a new summary. Now the card shows the stored summary as soon as the conversation opens
  (no request, no spend): the newest made by hand by any provider or model, else the automatic
  one-line summary ("Automatic summary · Full summary"); an older one is marked "Before the
  latest N messages · Update". ⇧S on a current summary pulses it and sends nothing; only Update,
  ↻ "Summarise again" (current model) or ⇧S on an older/automatic one asks again. A card that
  opened by itself leaves Esc to the conversation; once summoned, Esc closes it first.
- **English always:** summaries, automatic one-line summaries and Ask-your-inbox answers are
  written in Settings → AI → Languages → Summary language (default English), whatever the
  mail's language (prompt rule tested with Nepali mail).
- **Translate:** each message's language is detected on the Mac (`ai/lang.rs`: script mix, common
  Nepali/Hindi words, `whatlang` (MIT); quoted history, signatures, links and numbers ignored;
  cached per message id; bench `ai.lang_detect`, ~0.2 ms p50 in a debug build). Mail not in
  "Translate to" (default English) shows "Written in Nepali · Translate to English ⇧T" (Offer
  translation, on by default). ⇧T / the palette's "Translate conversation" sends one request per
  foreign message (job and per-job model "Translation", spend kind `translate`), streams the
  translation in place of the body, then ⇧T toggles Show original / Show translation.
  Translations are stored in the app DB per message and language, so a reopened conversation
  shows them with no request, and an AI draft in it gets the English text as context.
- **Review fixes:** a summary being written keeps going when the conversation is left and is
  stored (`summaryRuns.ts`); stored summaries and translations are read with the thread detail
  (`ai_thread_extras`), so they are there on the first frame; hand-made summaries and
  translations are exempt from the cache prune; a summary in another language than Summary
  language (including ones from before the rule, checked locally) is offered "Not in English ·
  Update"; an automatic summary is no longer "out of date" because of a draft; detection
  handles code-mixed Devanagari, romanised Nepali/Hindi and name lists (no "Javanese"); ⇧T
  translates any conversation on request; "Translate again"; incomplete translations (source
  cut, or reply at its limit) are shown with a note and not stored.
- Browser mock: `?langs=1` (default in plain `pnpm dev`) adds a Nepali and a Hindi conversation on
  top of the Inbox; `__peregrineMock.aiLog` lists every request "sent" (the e2e cases assert no
  re-spend); `?trcut=1` makes translations come back incomplete; `resetAiFront()` forgets the
  UI's in-memory AI state, as after a restart. Not tried with a real provider or real Nepali mail.

## Native macOS: ⌘W, menu bar, menu-bar icon, Dock, links, hotkey, notification actions (branch `native-mac`, owner request 4 Dec 2026)

- **⌘W black window, root cause**: closing hid the window with `orderOut:` in place. The
  owner runs Peregrine in full screen; hiding a full-screen window leaves its full-screen Space
  behind, empty and black, with no menu bar, until you swipe away. Now (`native/window.rs`) a
  close in full screen leaves full screen first and hides only when AppKit posts
  `NSWindowDidExitFullScreenNotification` (tao's own flag flips before the exit even starts, so
  it cannot be waited on); a 3 s fallback reads `NSWindow.styleMask` and never orders out a
  window still in full screen. Showing the window again puts it back into full screen (toggling
  the NSWindow directly when AppKit says it is not). Verified in a foreground debug test bundle
  (`com.peregrine.app.test`, `PEREGRINE_SELFTEST=window`, which now asserts on AppKit's style
  mask and that the hide came from the exit notification): 4 of 4 runs entered real full screen,
  stayed visible during the exit animation, hid 714–862 ms after close, and came back in full
  screen. Windowed close still just hides. Dock click /
  opening the app again / "Open Peregrine" / any menu, Dock, link or notification intent bring
  the same window back. Checked in a debug test bundle with `PEREGRINE_SELFTEST=window`
  (close in full screen → hidden and out of full screen; windowed close/show; reopen via
  `open -b`). Re-entering full screen on show could not be confirmed there (the test app runs
  in the background behind another app's full-screen Space, where AppKit refuses full screen);
  manual check below.
- **Menu bar** from `native/menu.json`: Peregrine · File · Edit · View · Message · Window · Help;
  command items run keymap commands, grey out where the shortcut does nothing, show their keys
  (single keys in the title), and the only key equivalents besides AppKit's own are ⌘N (New
  Email, now also a keymap default of `compose.new`). Inventory check: menu keys = keymap
  defaults; no accel on a single key or a webview chord.
- **Menu-bar icon**: Open, New Email, Check Mail Now, Inbox unread, scheduled sends, snoozed
  returning today, Settings…, Quit. No Pause/Resume sync (not cheap to make safe).
- **Dock**: badge unchanged (verified in code and tests); right-click menu New Email / Open Inbox
  / Check Mail Now (`applicationDockMenu:` added to tao's delegate).
- **Global New Email hotkey** (Settings → General → macOS; off by default; recorder).
- **Default mail app** (status + "Make default", only on click) and **mailto: / peregrine://**
  links (Info.plist URL types; strict parsing in `native/urls.rs`).
- **Notification actions**: Mark Done, Mark Read, Reply; click opens the conversation.
  The newest notification always has actions: past 4 unanswered, the oldest is removed from
  Notification Center to end its wait.
- **Fable review fixes**: ⌘W in full screen waits for AppKit's exit notification; Check Mail
  Now from the Dock / menu-bar icon no longer raises the window; New Email / Open Inbox from the
  Dock, menu-bar icon or hotkey close Settings, the palette and other unsaved-free dialogs first;
  a mailto: / peregrine://compose link never replaces an open composer (the new draft waits in
  Drafts with an Open toast); the global hotkey needs two of ⌘/⌃/⌥ and its handler is lock-free.
- Tests: Rust `native::*` (URL parsing, menu spec and accelerators, close state machine, intent
  queue and JSON, hotkey validation, Dock tags, notification answers and the waiting cap),
  `tray::tests::labels`; vitest `nativeBridge.test.ts`, `nativeSettings.test.tsx`; e2e
  `cases/native.mjs` (⌘N, menu commands, Find, mailto composer, notification open/reply, menu
  state) in WebKit and Chromium.
- **Manual checks for the owner** (the test bundle cannot take focus from your full-screen apps
  or press keys without Accessibility access):
  1. Full screen, ⌘W: the Space closes back to the desktop (no black screen); click the Dock
     icon: Peregrine returns in full screen with the same view. Same with the red button.
  2. Windowed ⌘W, then Spotlight "Peregrine": same window, same view. ⌘M minimises; ⌘Q quits.
  3. Menu bar: Message → Reply with a conversation selected; items grey out with nothing to act
     on; Edit → Copy/Paste in the composer; ⌘K / ⌘\ / ⌘, still work inside and outside fields.
  4. Right-click the Dock icon: New Email / Open Inbox / Check Mail Now.
  5. Settings → General → macOS: record ⌃⌥N, press it from another app → new email; Turn off.
     "Make default" once you want mailto: links in Peregrine.
  6. A new-mail notification: hover → Actions → Mark Done / Mark Read / Reply; click opens it.

## Release 0.2.10: one outgoing body format, text size and colour, AI bar v3, Translate (branch `release-0.2.10`)

- **One outgoing format** (`src-tauri/src/compose/body_format.rs` at hand-off to the engine,
  `src/features/composer/bodyFormat.ts` in the editor, shared golden bodies in
  `tests/fixtures/compose/body-format.json`): the user's lines are `<div>`s, a blank line is
  `<div><br></div>`, never a `<p>` (typing, reopened drafts, the quote toggle, AI text, pastes).
  At send the own text is wrapped in `<div data-pg-body style="font-family;font-size;line-height:1.4">`
  (no colour), lists and the user's quote blocks get inline margins, trailing blank lines go, one
  `<div data-pg-gap><br></div>` goes before the signature (wrapped in `data-pg-sigfont`) and one
  before the quote (Gmail's `gmail_quote` container). Signature and quote bytes are untouched.
- **Message font** (Settings → Sending: `compose.font` arial / helvetica / system / verdana /
  georgia / mono, `compose.fontSize` 12–20 px): the editor shows what recipients get.
- **Text size, colour, clear** (`composer/format.ts`): ⌘⇧> / ⌘⇧< step the selection or what is
  typed next (also at a caret answering inline in the quote or in the signature); the Aa menu
  in the toolbar has size −/+, seven colours and Clear formatting; ⌘⇧X (and ⌘\ inside the body)
  clears. A size step on the user's text never rewrites the quoted mail's own size 7 /
  `xxx-large` / colour. Paste keeps bold and links, drops fonts / sizes / colours.
- **AI bar v3**, Stored summaries and **Translate** (⇧T): see their sections above. ⌘Z in the
  body undoes an AI round only while nothing else changed since; after Keep / Discard all the
  caret is at the end of the restored text. Opening a conversation with a key set reads the AI
  extras for the bodies the view has only (bench `ai.thread_extras.heavy_first_open`,
  `ui.open_cached_thread_j_ai`, `ui.open_thread_fast_j_ai`). Spend shows translations as
  "Translation".
- Tested: unit, Rust, the shortcut e2e suite in Chromium and WebKit (100 % coverage), the UI
  bench; not yet in the packaged WKWebView app with real accounts.
## Recipients: move between To / Cc / Bcc, and which address to use (branch `recipients-move-recency`)

Owner requests (4 Dec 2026): chips could not be dragged between To, Cc and Bcc; and for a person
with three or four addresses, autocomplete gave no hint which one is in use.

- Move chips: drag between fields or within one (caret where it lands, ghost chip, Esc cancels;
  with Cc / Bcc hidden the To row offers Cc / Bcc drop targets), or select a chip (← from the
  start of a field, or a click) and press ⌥⌘T / ⌥⌘C / ⌥⌘B, or open its menu (↵ / Space / click on
  the selected chip / right-click: Move to…, Copy address, Edit, Remove). ⌘Z undoes moves. A move
  never duplicates an address. Pointer events, so the drag works the same in WKWebView. Design:
  docs/m1-design.md "Moving recipients".
- Recency: `compose::recency`, an in-memory index of when you last wrote to each address and it
  to you (counts in 90 days, last two threads), built from the mail DB in the background (~1.1 s
  on the 100k fixture) and kept current from `mail:changed`. Autocomplete ranks by match, then real
  two-way use (sending weighs most), and each row says "You emailed 2d ago" / "Wrote to you
  yesterday" / "No mail in 6 months", with a "Recent" badge on the address of a person you
  emailed last (within 180 days) and the last conversations on the highlighted row. Use beats a
  mere prefix match (only the exact address is a hard first place); removing an account empties
  the index at once, and account / identity changes rebuild it. A fully typed address still
  commits as typed. Mock: "Mira Castell" has three addresses with distinct recency.
- Tests: Rust (`compose::recency::tests`: both directions, Sent evidence, spam / drafts / stubs
  skipped, one send stored twice, ranking among one person's addresses, use over a prefix match,
  index-only candidates, incremental and rebuild, the worker, account changes, 100k build
  timing; `compose::tests::removed_account_leaves_autocomplete_at_once`), vitest
  (`recipients-move.test.tsx`), e2e `cases/recipients.mjs` (13 cases, incl. ⌘Z after typing or
  leaving the fields, Tab from a chip, the window losing focus on a folded field; both engines: drag To→Cc→Bcc→To,
  reorder, Esc, no duplicate, hidden Cc/Bcc targets, keys, ⌘Z, the menu, ⌫/Delete/⌘C, recency
  rows, typed address wins).
- Bench: `compose.contacts_search` p95 8.3 ms with the index (budget 15 ms).


## Find in the conversation: ⌘F (branch `find-in-conversation`, owner request 4 Dec 2026)

- **⌘F in an open conversation** opens a find bar over its top right: incremental (no debounce),
  case- and accent-insensitive, Devanagari as written; "3 of 12"; ↵ / ⌘G next, ⇧↵ / ⇧⌘G
  previous, wrapping; Esc closes and clears, and J / K work at once. It searches every message:
  bodies on screen (inside their sandboxed frames, read from the app), collapsed messages (their
  stored bodies, read once in the background when the bar opens; snippet until then), folded
  quoted text and a translation on screen. Stepping onto a collapsed message expands it, onto
  quoted text unfolds it, and scrolls to the match. Highlights use the CSS Custom Highlight API
  in each frame's own registry: the message DOM is never changed, so nothing can reach a reply,
  a draft or the stored HTML. Design: m1-design.md, "⌘F: find in the conversation".
- **⌘F with no conversation open** focuses mail search (as /). In the composer, another field,
  the sheet, Settings or the palette it does nothing.
- Shortcut sheet: "Find in conversation ⌘F", "Next match ⌘G", "Previous match ⇧⌘G"; all
  remappable in Settings → Shortcuts.
- Review fixes: the bar floats over the conversation (out of flow), so opening and closing
  never moves the text; reopening with the last query never scrolls; typing starts at the match
  where the owner is reading, not the top of the conversation; fast ↵ presses end on screen;
  text hidden by the mail's own stylesheet isn't counted, `mso-hide:all` text is; stored bodies
  are parsed in slices into a per-conversation cache (no re-parse per keystroke in long threads).
- Tested: unit (matcher, findDom helpers), the shortcut e2e suite in Chromium and WebKit (100 %
  coverage, new `find` context and cases), UI bench `ui.find_open` / `ui.find_keystroke`. Not yet
  tried in the packaged WKWebView app with real mail.

## Release 0.2.11: recipients, native macOS, ⌘F, scheduling, What's New (branch `release-0.2.11`)

Merged on top of 0.2.10 (main after PR #22): `recipients-move-recency`, `native-mac`,
`find-in-conversation`, `nl-time-scheduling`, `whats-new` (each section above / in CHANGELOG.md).

- **One menu bar.** native-mac's `native/menu.json` + `native::menu` is the only one;
  scheduling's `appmenu.rs` is gone. What it added is kept: Peregrine › Quit ⌘Q is an ordinary
  item (`menu::QUIT_ID`) calling `AppHandle::exit`, so ⌘Q (and the menu-bar icon's Quit) raise
  `ExitRequested` and the R10 warning for sends due within 24 h runs; one `QUITTING` flag in
  `native::window` (`clear_quitting` when the warning stops a quit). Edit gains Find Next ⌘G /
  Find Previous ⇧⌘G (keymap commands, no key equivalent); View's `go.snoozed` is "Go to
  Reminders".
- **App DB.** v6 is 0.2.10's `ai_cache.action`; scheduling's migrations are v7 (outbox /
  follow_ups columns) and v8 (`outbox.remind_started`). v6+ are idempotent (ADD COLUMN only
  when missing, `CREATE INDEX IF NOT EXISTS`, data fix-ups only when their column was added) and
  re-checked on every open, so a DB from a pre-release scheduling build (its own 6 / 7) is
  repaired rather than left without `ai_cache.action`. Tests: upgrade from a 0.2.10 DB, re-run
  safety, the other numbering.
- **Tests:** e2e `cases/release-integration.mjs` (both engines) for the seams; the owner's time
  examples ("tom", "tom morn sg time", "2d3pmgmt", "later", "td3p", "tom 10 EDT") run in Send
  later and Remind (`compose.mjs`) and Snooze (`triage.mjs`). Not run in the packaged app with
  real accounts.
- **Integration review fixes.**
  - The late-send prompt publishes whether it is up (`scheduled/lateShown.ts`). While it is,
    `compose.new` is not live (⌘N, C, File › New Email greyed, Dock / hotkey dropped),
    `openComposer` / `composeTo` (a notification's Reply) show "Answer the held send first", and
    a mailto: / peregrine:// draft waits in Drafts with an Open toast. A composer that opens
    anyway (that toast's Open, a race with the window reopening) sends the prompt back behind it
    as the "held" toast, so ⌘↵ never sends a draft focused under the dialog.
  - The native dismiss list closes the Remind picker like the Snooze picker.
  - The menu-bar icon's third item counts snoozes and reminders due today ("Reminders: N
    today"), matching the Reminders view it opens.
  - Edit › Find… while writing: closing the find bar refocuses the composer (its caret), never
    `<body>`. With a composer open and no conversation, Edit › Find… does nothing (the
    `thread.find` fallback and `runFind`'s mail search both decline).
  - Version 0.2.11; CHANGELOG dated.
