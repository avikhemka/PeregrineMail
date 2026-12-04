# Peregrine roadmap

4 Dec 2026

**Guiding rule: we add a feature only if it drives real value for the current user — not because a competitor has it.**

The owner put it this way: "Don't need to add features just because a competitor has it, the main question is that does this drive value to our current user." Every item below names its value to him: time saved, a mistake avoided, money saved, or a pain he has actually hit. Where value is only plausible, the item waits on a cheap check against his own mail or on his answer. Competitor features appear only in the "skipped" and "unverified" lists; none of them justifies an item.

**Basis.** Synthesis of four research reports and one critique pass, checked read-only against `main` (1de5e50, 0.2.9) and `release-0.2.10`. Nothing was built, run or measured for this document.

**How effort is shown.** This repo is built by parallel agents with review, so calendar days are not the cost. The cost is integration risk and the owner's attention. Each item is tagged:

| Tag | Meaning |
|---|---|
| **Keys** | Touches the keystroke path (`Shell.tsx`, keymap, pickers). Needs new inventory rows and the real-app smoke gate. |
| **Engine** | Touches the engine, its patches or its env. Needs a rebuild and real-provider checks. |
| **Owner** | Needs his hands, his answer, or his permission to read his local data. The scarcest input. |
| **Small** | None of the above; low risk. |

---

## 1. Where Peregrine stands

- **The whole PRD is built.** Every P0–P2 requirement has code. Main is 0.2.9, installed.
- **He has used it daily on both real mailboxes with a Claude key since 2 Dec.** `docs/STATUS.md` still says nothing has run against his real accounts. That is stale.
- **Nobody has recorded which paths are proven on real mail.** Many STATUS sections end "not checked against a real account": Graph send on his M365 tenant, snooze folder creation, scheduled send across sleep, token expiry, server search with Nepali text.
- **0.2.10 is in integration.** It carries four of his 4 Dec requests (stored summaries, English-only summaries, translate on ⇧T, the outgoing formatting fix) plus AI bar v3. `release-0.2.10` is 16 commits ahead of main.
- **The shortcut suite tests the mock, not the app.** The inventory lists 64 commands, 51 local keys and 615 test cells on main (65 / 57 / 629 on `release-0.2.10`), all run in Chromium and WebKit against `src/lib/mock.ts`. The last two shortcut regressions (⇧S, keys inside the WebKit message iframe) came from the gap between mock and real app, and both were found by him.
- **Engine latency has no budget.** UI budgets are gated locally and met. No `sync.*` budgets exist, and the CI bench runs with `--no-gate`.
- **The engine's calendar/contacts worker fails on real Google** (HTTP 403 from the People API). No feature uses that data.

What Peregrine lacks is proof on real mail. The next release goes to that, with almost no new features.

---

## 2. What good means for him

| Pillar | Meaning | Measured by |
|---|---|---|
| Speed | Every common action under 50 ms (PRD §8). AI never on the interaction path. | `scripts/bench.sh` budgets, plus gated engine-side budgets for what Peregrine controls (R9) |
| Keyboard | Every action reachable and working in the real app, in every context. | e2e suite green in both browsers, plus the real-app smoke gate (R2) |
| Private and local | Nothing leaves the Mac except mail traffic and AI requests he triggers. | Code rule; network check during the real-account pass |
| Reliability | A send is never lost, an archive sticks, and he can see in one second whether mail is current. | Send-safety kill tests (R5); two weeks of daily use with zero blockers (PRD M6 exit) |
| AI worth its cost | Answers and drafts he uses, at a spend he can see. | Settings → AI → Spend per day; ⇧A on 15 of his real questions (B1) |

Reliability is the weakest pillar today and gets 0.3.

---

## 3. The evidence: his reports and requests

This ledger is the only hard evidence of value in this document. R1 keeps it going.

| Date | Report or request | Status |
|---|---|---|
| 2 Dec | Claude API as an AI provider | Shipped |
| 3 Dec | Signature library | Shipped |
| 3 Dec | Model for each AI job | Shipped |
| 3 Dec | Conversation reply/action buttons, full-width layout, Space opens | Shipped |
| 3 Dec | Smart remote images | Shipped |
| 3 Dec | **Report:** Gmail showed "Syncing · 100%" for hours | Fixed (sync status split from body download) |
| 3 Dec | **Report:** clicking a link in an email did nothing | Fixed (links open externally in WebKit) |
| 4 Dec | Stored summaries | In 0.2.10 |
| 4 Dec | Summaries in English only | In 0.2.10 |
| 4 Dec | Translate (⇧T) with local language detection | In 0.2.10 |
| 4 Dec | Outgoing mail formatting (div lines, default font) | In 0.2.10 |

Sources: `docs/STATUS.md` (lines 17, 37, 50, 76, 476, 518, 583) and the 0.2.10 integration notes. The full list of earlier owner requests should be added to the ledger in R1.

---

## 4. Release 0.2.10 — ship what he asked for

| # | What | Value to him | Tags | Done when |
|---|---|---|---|---|
| S1 | Integration review, e2e and bench green, then `scripts/build-app.sh --install` | Four of his own requests reach his Mac. | Small | /Applications runs 0.2.10 |
| S2 | Check summaries, ⇧T and spend on real Nepali mail | Confirms the features work on the mail he asked for, and that they cost what he expects. | Owner | A stored English summary and a ⇧T translation seen on real Nepali threads; cost per day noted from Settings → AI → Spend |

---

## 5. Release 0.3 — trust on real mail

Ordered. R2 comes first because it guards every later install.

| # | What | Value to him | Tags | Done when |
|---|---|---|---|---|
| R1 | **Owner-report ledger** in STATUS (section 3 above, kept up to date) | Turns his reports into tracked work and tracks the PRD's definition of done. | Small | Every report has a dated line and a fix reference |
| R2 | **Real-app shortcut smoke gate**: scripted pass over the bundled app in fixture mode (`PEREGRINE_NO_ENGINE=1`): native menu accelerators, keys inside the message iframe, M/Z mute, snooze picker | "Every shortcut must work" is his hard rule, and both recent regressions slipped past the mock suite. | Keys | Runs and passes before every install |
| R3 | **Real-account pass, part (a): harvest** what daily use since 2 Dec already proved, from `~/Library/Logs/Peregrine/latest.log`, the app DB and the mail DB (read-only) | Answers most of the checklist in about an hour instead of a week of his time. | Owner (permission to read his local data) | A written list: proven, failed, not yet exercised |
| R4 | **Real-account pass, part (b): a 20-minute owner-run script** for what (a) could not prove. Agents cannot drive his live mailboxes. | He can trust a send, a snooze and a search. | Owner | Checklist below passed on both accounts; STATUS rewritten from the results |
| R5 | **Send-safety kill tests** | "A send is never lost" has no test today. Worth more than any new feature. | Engine, Owner | Kill the app during the undo-send window, during the late-send hold, and with the lid closed at a scheduled time: each send goes out exactly once or is still visibly queued. A Graph send failure on M365 appears in the sync indicator within 30 seconds |
| R6 | **Token expiry and re-auth** as its own item | For a daily driver, the most likely silent failure: mail simply stops arriving. | Keys, Owner | Expired or revoked token shows a visible state in the sync indicator; one key starts re-auth; tested on both accounts |
| R7 | **Sync indicator: the missing pieces only.** Failed tasks, Retry, Dismiss and Undo already exist (`src/features/sync/SyncIndicator.tsx`), as does the outbox with send confirmation. Add: last-sync time per account, a quiet stale dot after 15 minutes without a successful sync, token age, body-download backlog, and "confirmed by server at hh:mm" on sent mail. | Answers "is my mail current, did that go out?" in one second. He already hit this with "Syncing · 100%". | Small | All five shown; never a modal |
| R8 | **Daily local backup of the app DB**, with a tested restore | Snoozes, follow-ups, scheduled sends, the style profile, signatures, stored summaries, splits and From rules live only in the app DB. One corrupt file loses them all. | Small | A dated copy written daily (last 7 kept); restore tested from a copy |
| R9 | **Two keyboard-path bugs**: ⌘A selection lost when a picker is cancelled; snooze picker hover-select following WebKit's synthetic mouse moves | Real defects against his hard rule. | Keys | Selection kept after cancel; keyboard selection wins in the snooze picker; e2e rows added |
| R10 | **Scheduled send keeps its time when edited** (the edit-time half of speed-plan B8) | A scheduled send that silently becomes a draft breaks trust. | Small | Edit a scheduled send, kill the app, relaunch: it keeps its time |
| R11 | **Gated budgets for what Peregrine controls**: `sync.delta_to_event_ms`, `sync.launch_to_first_check_ms`, RSS with both engines under 500 MB (PRD §8). Report, do not gate, network-bound numbers such as action-to-server time. | The lag he feels on real mail is partly ours and is not gated. | Engine, Owner (numbers come from his machine) | Budgets in `bench/budgets.json`, set from his real numbers |
| R12 | **Confirm before removing an account with pending sends** | Today a send in its undo window or schedule is dropped without a word. | Small | Removal with a pending send asks first; e2e row added |
| R13 | **Calendar/contacts worker**: turn it off with patch 0014's env var (`src-tauri/src/engine/process.rs:74–76`), unless he wants RSVP | Removes failing requests and log noise. | Engine, Owner | No People/Calendar calls in the log, **and recipient autocomplete still suggests the same people**. Note: the 403 may only mean the People API is not enabled in his Google Cloud project; if he wants RSVP, enabling it is the fix instead |
| R14 | **Fix stale docs** | The next agent, and two of the four research reports, were misled. | Small | STATUS: real-account lines rewritten; patch count 15 → 16; M5 no longer "untested with a real key"; header no longer names the deleted `peregrine-dev` branch; snippets note in `m1-design.md` corrected |

**R4 checklist** (only the items R3 could not answer):

- M365: send via Graph, and the message is filed in Sent.
- Snooze: folder or label is created on first use, on both providers.
- Scheduled send across sleep (lid closed at the scheduled time).
- Refresh-token expiry and re-auth (see R6).
- `l` → Inbox from All mail on both providers (unarchive). If it fails on M365, that is a bug fix, not a new command.
- A real Google invite and a real Outlook invite render.
- Gmail signature import.
- Devanagari: rendering in the list and thread, typing through the composer IME, and **how the engine's FTS index tokenises Devanagari** (minutes of work; decides whether B5 is small or large).
- Server search with Devanagari text on his M365 tenant (STATUS line 232 says it fails; untested on his tenant).
- Phone: Done shows as archived and snoozed mail sits in a server folder in Gmail and Outlook web. Two lines only, not a release goal.

**Moved out of 0.3:** persisting the held task queue (speed-plan B8, app DB migration, "medium risk: ordering against undo"). In-memory holding already exists. Build it only if he answers yes to question 2 below (has an action ever silently un-happened?), and then after R3–R11.

**0.3 exit:** R2 green; R3–R4 checklist passed on both mailboxes; R5 kill tests pass; R11 budgets gated; STATUS rewritten.

---

## 6. Release 0.4 — only what he has confirmed

| # | What | Value to him | Tags | Condition | Done when |
|---|---|---|---|---|---|
| B1 | **⇧A query rewrite**: send only the question to the model, get back 3–6 search queries (synonyms, likely senders, date range, Nepali and English variants), run them locally | Fixes a verified weakness: `src-tauri/src/ai/ask.rs` is keyword-only, so ⇧A misses mail worded differently from his question. No mail content leaves the Mac for the rewrite. | Small | None; cost is a small fraction of a cent per ask, logged in Spend | Baseline measured first on 15 questions he actually asked; rewrite answers clearly more of them |
| B2 | **Default follow-up reminder**: a setting "remind me if no reply in 3 days", applied to every send to a person, using the existing `follow_ups` table and ⌥⌘R machinery | Catches replies he is waiting on without remembering ⌥⌘R at send time. | Small | His yes to question 1 | Setting on; reminders appear; dismiss works |
| B3 | **"Waiting on" view** (`g w`): last message is his, sent to a person, no reply after 3 days; one key to nudge (opens ⌘J), one key to dismiss for good | The strongest new feature, but it duplicates follow-ups. Only if B2 is not enough. | Keys | B2 used for two weeks and he asks for more | Query under 50 ms on the 100k fixture; inventory rows green in both suites. Scope is M once dismissals, cross-account threading and the nudge draft are included |
| B4 | **Per-domain and per-thread "never send to AI"** | Clear privacy value and matches his rule; no masking, so summaries and ⇧A answers keep amounts and invoice numbers. | Small | None | Marked threads and domains are refused by every AI job with a visible reason |
| B5 | **Split `Shell.tsx` key handling** (1,731 lines; handler order already broke ⇧S once) | Every future shortcut is safer to add. | Keys | Behind the R2 smoke gate | All 615+ cells and the smoke pass green before and after |
| B6 | **Scrubbed Gmail and M365 engine session recordings** in `tests/fixtures/engine/` (only Dovecot exists) | Safe engine bumps and patches. | Engine | Scrubbing per CLAUDE.md: no tokens or keys | Contract tests run on both recordings |

---

## 7. Later — only on evidence from his mail or his word

| # | What | Value to him | Tags | Check first | Build if |
|---|---|---|---|---|---|
| L1 | **Files view** (`g f`) across both accounts, with Quick Look on Space | "Where is that spreadsheet?" without `has:attachment` guesswork. | Keys | Does the engine's File table have usable indexes for a cross-account list by date at 100k threads, and does it hold rows for attachments whose bodies are not yet synced? Today it is only read by id (`src-tauri/src/reading/files.rs:42`). | The check passes and he asks for it. Size is unknown until then |
| L2 | **Cross-script Nepali/Hindi search**: normalise Devanagari, treat ०–९ as 0–9, romanised ↔ Devanagari as OR terms | A search in one script misses mail in the other; digits matter for amounts. | Small or Engine | FTS tokenisation result from R4, and the M365 server-search result | Local search fails on Devanagari, or M365 server search fails on his tenant |
| L3 | **Relevance-ranked results above date order** (`search/compile.rs:61` is date-only) | Finds the right mail first. | Keys, Owner | Local, opt-in click-position log (see section 9) | The result he opens is below row 5 in more than 1 search in 4. Must hold the 26 ms keystroke budget |
| L4 | **Person panel** (one key, hidden by default) | Joins one counterpart across both addresses. | Keys | One query on the mail DB: how many correspondents wrote to both his addresses in 90 days | Real overlap (more than 20 people) |
| L5 | **"Needs reply" AI category** | Spots threads that need him. | Owner | Use the existing AI categories (built, off by default): try one named "Needs reply" for a week | He keeps it on. No pre-drafting on open |
| L6 | **Persist the held task queue** (speed-plan B8) | An archive that un-happens after a crash. | Small (app DB migration) | Question 2 | He has seen it happen |
| L7 | **Local semantic index** (on-device multilingual embeddings) | Meaning-first search with nothing leaving the Mac. | Engine-scale dependency; 40–150 MB on disk | B1's 15-question test | B1 still misses. Not part of 1.0 |

**Demoted to "build on his report"** (no reported pain; competitor-sourced):

| Item | Why it waits |
|---|---|
| Full address for unknown senders | No evidence he faces look-alike domains. `reading/trust.rs` computes trust for image loading, not "never replied to". Check: count first-time external senders whose display name hides a different domain in his last 90 days. Build only if non-zero. |
| Switch reply / reply-all inside the composer | `Enter` = reply all and `r` = reply exist. `composer/model.ts` has no mode switch, so this is real work on recipient recalculation. Build when he reports a wrong-mode reply. |
| Standing AI instructions | His drafts are triggered with an instruction each time (⌘J) and use a style profile. Check 20 of his recent AI drafts for edits that repeat; build only if they do. |
| First-time-sender split | Ask him; build nothing, not even logging, until he says yes. |
| Catch-up brief | Ask him; build nothing until he says yes. |

---

## 8. Cut

| Item | Reason |
|---|---|
| Send and archive (⌘⇧Enter) | Already built and the default: `compose.sendAndMarkDone` is true (`src/features/settings/schema.ts:89`), with a per-message checkbox (`src/features/composer/Composer.tsx:143, 894`) and a Settings toggle. A key for the checkbox only if he asks. |
| Unarchive command | `l` → Inbox already reaches it (`src/features/triage/MovePicker.tsx:74, 143`). Verified in R4. |
| Auto-advance setting after Done | `e` and `j` inside an open thread already advance (`src/app/Shell.tsx:236`, neighbours at 1347). Only question: is advance-to-next what he wants? |
| Instant Intro | Parity item, no pain reported. |
| Draft prepared when a thread opens | Breaks "AI only when he triggers it" and spends money silently. |
| "I promised" chips | False-positive generator in a client whose rule is no clutter. |
| Default masking of digits for AI | Would break summaries and ⇧A answers he asked for (amounts, invoice numbers). B4 covers the privacy need. |
| Local MCP server | New local attack surface, no request; he already has Gmail and Outlook connectors in Claude. |
| Phone parity as a release goal | He has never mentioned phone use. Two checks in R4 only. |

**Popular competitor features deliberately skipped**

| Feature | Why it fails the test for him |
|---|---|
| Read receipts, open tracking | Need a tracking pixel and a server of ours; breaks the no-telemetry rule. |
| Contact enrichment, CRM panels | Sends correspondents' data to third parties. |
| Team comments, shared drafts, team snippets, SSO | One user. |
| Auto-drafts for every incoming mail | Costs money on mail he will never answer; breaks "AI only when he triggers it". |
| AI-sorted inbox as default; auto-archive | His splits already do this under his control. |
| Agents that act or send unprompted | Risky and slow; no stated need. |
| Calendar panel, availability, booking pages | PRD §2 non-goal. Only RSVP is worth asking about (R13). |
| "Get me to zero" command | Already possible with `before:` + ⌘A + `e`; note whole-view bulk at 91k threads takes about 100 ms (section 10). |
| Voice dictation | Keyboard-first client; macOS dictation exists. |
| Multiple windows, pop-out compose | No pain reported; adds key-routing risk. |
| Rebinding keys to match a competitor | ⇧U and ⇧S are already bound. Add a key only when he asks for the action. |

---

## 9. Measurement rules

- **No usage logging before his yes.** Any local counter (search click position, drafts sent unedited, ⇧A recall) is explicit, visible in Settings, off by default, stored only in the app DB, never sent anywhere, and deleted automatically when its check ends. Ask first, then log.
- Metrics with no counter behind them are not used. "Drafts sent unedited" stays out until such a counter exists with his consent.
- Every threshold has a number: stale dot 15 minutes; waiting-on 3 days; ranked search "below row 5 in more than 1 search in 4"; person panel "more than 20 shared correspondents"; send failure visible "within 30 seconds".
- **Standing rule:** nothing new goes on the keystroke path without a bench budget and inventory rows.

---

## 10. Speed and polish backlog

| Item | Target | State | Priority |
|---|---|---|---|
| Gated engine-side budgets (R11) | Set from his real numbers | None exist | High |
| App bench with engines on (speed-plan B10) | Existing UI budgets in real WKWebView | Not done | High |
| Memory with two engines | 500 MB (PRD §8) | Only measured without engines (420 MB) | High |
| `app.idle_cpu_pct` | 1% | Measured 1.2%; fix applied, not re-measured | Medium |
| Images through a custom URI scheme (B11) | No base64 over IPC; size-capped cache | Not done | Medium |
| Heavy HTML mail in WKWebView | Thread-open budget | Never benched | Medium |
| Splits and voice toggle missing from `settings.json` | In settings v4 | Incomplete | Medium (R8 covers the app DB meanwhile) |
| AI: retry on 429; warn when a reply is cut at `max_tokens` | No silent truncation | Not done | Medium |
| Whole-view bulk action at 91k threads | 50 ms | About 100 ms; rare | Low |
| `db.threads_page.first_touch` gate | 60 ms | Report-only | Low |
| Remove `ui.search_keystroke_mock100k` | n/a | Still present | Low |
| ⌘K hint and key table ignore remapped shortcuts | Show the live binding | Bug | Low |
| Last-session row snapshot (B4) | n/a | Rejected: stores mail a second time | Skip |

---

## 11. Platform investments

| Investment | Unblocks | Tags |
|---|---|---|
| Real-app smoke harness (R2), kept as the pre-install gate | The shortcut rule | Keys |
| Real-provider engine fixtures (B6) | Safe engine changes | Engine |
| Engine build, patch harness and `tools/m0` tests in CI (16 patches unchecked per PR) | Same | Engine |
| Binding bench gate: a self-hosted Apple Silicon runner, or a required local bench step before merge | "Speed is the product" stays true | Small |
| `Shell.tsx` key split (B5) | Every new shortcut | Keys |
| Reduce mock drift: generate `src/lib/mock.ts` behaviours from recorded Rust responses where possible | Trustworthy e2e | Small |
| Drop unused OAuth scopes (calendar, contacts) if RSVP is declined | Smaller consent surface. **Cost:** he must re-consent on both accounts | Owner |

---

## 12. Non-goals

- Tracking pixels, read receipts, or any server run by us.
- Contact enrichment or any lookup that sends correspondents' data out.
- Team features, shared inboxes, delegation.
- Agents that send or act without his keypress; background AI over the whole inbox by default.
- A calendar view or availability finding.
- A mobile or Windows app.
- Voice interfaces.
- An AI-sorted inbox as the default view.
- A local MCP server, unless he asks.
- A rules scripting engine; vendor, invoice or approvals workflows unless he describes one he has.
- Generic IMAP accounts: built (STATUS P2); no further work. Public-release work (GPL packaging, patch 0003 rename).
- Shortcut changes made only to match a competitor.

---

## 13. Sequenced plan

| Release | Theme | Contents | Exit criteria |
|---|---|---|---|
| **0.2.10** (this week) | His requests, delivered | S1, S2 | Installed; summaries, ⇧T and daily spend confirmed on real Nepali mail |
| **0.3** | Trust on real mail | R1–R14 | Smoke gate green; checklist passed on both mailboxes; send kill tests pass; engine-side budgets gated; STATUS rewritten |
| **0.4** | Only what he confirmed | B1; B2, then B3 on his yes; B4; B5 behind the smoke gate; B6 | Every new command in the inventory and green in both suites and the smoke pass; B1 beats its 15-question baseline |
| **Later** | On evidence | L1–L7, each when its check passes or he asks | Owner sign-off per item |
| **1.0** | Done by the PRD's definition | No new features | Two consecutive weeks of daily use on both accounts with zero blockers in the ledger; every budget gated and green with engines on; every shortcut green in both suites and the real-app pass |

---

## 14. Three questions for the owner

These three decide the roadmap. Everything else is answered from his mail DB, his logs, or deferred.

1. **Do you chase replies often enough to want a waiting-on list?** (Decides B2 and B3.)
2. **Has anything ever been lost or silently undone** — a send, an archive, a snooze? (Decides L6 and the weight of R5.)
3. **What are the three most annoying things this week?** (Feeds the ledger directly.)

Smaller questions that can wait for a natural moment: Is advance-to-next after Done what you want? Do you get enough meeting invites that Accept/Decline would help (R13)? Do you ever reply in Nepali or Hindi? Would a "catch me up" command or a first-time-sender split help? OK to keep a local, auto-deleting click-position log for two weeks (L3)?

---

## Unverified external claims

Gathered during research and **not verified**. None carries an item; they are listed only so nobody re-researches them.

- Mimestream 1.10 showing the full address for unknown senders ([release notes](https://mimestream.com/blog/1.10-released)).
- Fastmail reply-mode switching in the composer ([blog](https://www.fastmail.com/blog/multi-window-support/)).
- Outlook Copilot follow-up tracking ([Microsoft](https://techcommunity.microsoft.com/blog/outlook/copilot-in-outlook-new-agentic-experiences-for-email-and-calendar/4514601)).
- Superhuman Auto Drafts criticism, dated July 2026 ([TechCrunch](https://techcrunch.com/2026/07/14/superhumans-new-auto-draft-feature-almost-makes-me-like-ai-replies/)).
- Gmail AI Inbox ([TechCrunch](https://techcrunch.com/2026/01/08/gmail-debuts-a-personalized-ai-inbox-ai-overviews-in-search-and-more)).
- "Apple macOS 27" Top Hits in Mail, sourced to an iOS 27 guide ([MacRumors](https://macrumors.com/guide/ios-27-mail)).
- Notion Mail closing in September 2026 ([clean.email](https://clean.email/blog/email-clients/notion-mail-review)).
- Superhuman storing Ask AI queries server-side ([Superhuman help](https://help.superhuman.com/hc/en-us/articles/38456908110227)).
- Superhuman voice being English-only; Apple on-device models lacking Hindi and Nepali ([MacObserver](https://www.macobserver.com/news/apple-intelligence-english-only-features-16-languages/)).
- Superhuman's 100 ms speed bar ([Superhuman blog](https://blog.superhuman.com/superhuman-is-built-for-speed/)).
- Superhuman turning read receipts off by default in 2019 ([TechCrunch](https://techcrunch.com/2019/07/03/superhuman-removes-email-location-logging-will-turn-read-receipts-off-by-default/amp/)).
- HEY Screener ([features](https://hey.com/features/)); "Spark users turn the pop-ups off" (no source).
- No public Graph endpoint for M365 roaming signatures (none was found; that does not prove there is none, so paste-only is not a ceiling).

**Repo files referenced** (read-only): `docs/STATUS.md`, `docs/m1-design.md`, `build/speed-plan.md`, `bench/budgets.json`, `tests/e2e-shortcuts/inventory.json`, `src/lib/mock.ts`, `src/app/Shell.tsx`, `src/features/settings/schema.ts`, `src/features/composer/Composer.tsx`, `src/features/triage/MovePicker.tsx`, `src/features/sync/SyncIndicator.tsx`, `src-tauri/src/search/compile.rs`, `src-tauri/src/ai/ask.rs`, `src-tauri/src/reading/trust.rs`, `src-tauri/src/reading/files.rs`, `src-tauri/src/engine/process.rs`, `src-tauri/src/oauth/providers.rs`, `.github/workflows/ci.yml`, `patches/engine/`.
