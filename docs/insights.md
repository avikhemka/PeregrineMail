# Insights

Status: built (branch `insights`, unreleased). Owner's decisions on §12: `G Y` with no sidebar
row, no current streak (the rolling window plus a Best run record), no percentile (Records).
Where the build differs: "Received share by split" counts received mail whose conversation is in
the inbox now (split membership is kept for the inbox only); the AI write-up uses the
Summarise job's model and is logged under `ai_usage.kind = insights`.

Insights is one page you open on some days, not every day. It shows the long view of what
`docs/delight-and-focus.md` (called **D&F** here) already counts: time bought back, what you
handled, your inbox going down. It adds what D&F has no data for (reply time, your writing, the
shape of your mail) from your own mail, read locally. It is there for delight. It must never cost
the mail client anything.

This spec depends on D&F being built first (its ledger, time model, copy rules and settings
section). Where the two disagree, D&F wins and this file is wrong.

---

## 0. Rules

1. **One ledger, one time model.** Every count of what you did comes from D&F's `activity_count`,
   `activity_day` and `activity.start`. Every time figure comes from `timeModel.ts`
   (`TIME_MODEL_V`) under the user's `delight.baseline`. Insights adds kinds and one rollup to that
   ledger. It never keeps a second count of the same fact.
2. **Honest numbers.** Every card has "How we count" one key away. Estimates say "~" and round
   down. Every comparison has a minimum sample; below it the card says what it needs, never a noisy
   number. No percentile, no claim about other people: nothing on one Mac can support one.
3. **Never in the way.** No sidebar row, no banner, no notification, no toast. Nothing is computed
   at launch or on a key path. Mail history is only read once the page has been opened. If you never
   open Insights it costs nothing beyond D&F's own ledger.
4. **Local.** App DB and read-only mail DB only. The one network request is an AI write-up the user
   asks for by pressing a button and confirming, and it carries numbers only.
5. **No guilt, not tacky.** D&F §5 and §13 apply: no streak that resets, no red, no "you missed", no
   badges, confetti, emoji, sound, praise words or exclamation marks. Records never go down.
6. **General.** No sender, split name, account or threshold is tuned to one person. Every threshold
   is a named constant with a test.

### What Wispr Flow's Insights maps to

| Flow | Here | |
|---|---|---|
| Words per minute vs global typing speed | Time bought back vs a mouse-driven web client (card 1) | kept |
| "Top 0.8%" | Records: your own bests, each dated (card 7) | replaced; a percentile would be invented |
| Fixes made by Flow | "Caught before sending" (card 5) | kept |
| Total words, "6 entire books" | Words you wrote in Peregrine, in pages and books (card 4) | kept |
| "840% growth this month" | This month and last month, both numbers, no percentage (card 1) | changed; a percentage off a small base misleads |
| Desktop vs mobile | Keyboard vs mouse (card 1) | changed; Mac only |
| Apps used most | Who fills your inbox, by sender and split (card 6) | changed |
| 16-day streak | "Active 22 of the last 30 days" and "Best run: 16 days", a record (cards 2, 7) | changed; no counter that resets |
| GitHub-style map | Your year (card 2) | kept |
| "Your Voice" profile | Your mail and how you handle it, a new chapter every 2,500 decisions (card 6) | kept |
| Leaderboard | none | dropped; one user, no network |

---

## 1. Where it lives

A view in the main sheet, like Scheduled: it replaces list and reader, the sidebar stays. **No
sidebar row.**

| Entry | Detail |
|---|---|
| `G Y` | Command `go.insights`, title "Insights", palette group "Go to", rebindable. `g y` is free in `tests/e2e-shortcuts/inventory.json` (in use: `g ! # a d f h i l o s t`). Works in list, thread, split, search, think-later, Reminders, scheduled, drafts, sidebar and Focus's end card. Inert inside a Focus walk, while typing, in the composer, Settings, the palette, a confirm dialog and every chip context. |
| Palette | "Insights". Aliases: "stats", "progress", "time saved". |
| D&F "Your week" popover | Last row "All insights `G Y`" (`data-cmd="go.insights"`). The sidebar Today line still opens Your week, as D&F says. |
| Settings › Reading › Progress and celebration | Link "Open Insights". |

`Esc`, `G Y` again, or any other `G` key leaves. The previous view comes back with its selection and
scroll, from memory, with no request.

With `insights.enabled` off, the command, the palette entry and the popover row are gone.

---

## 2. Page

- Content centred, max 880 px, 40 px top padding, 32 px side gutters (16 px under 640 px).
- **Header.** Left: "Insights" in the display face, 28 px. Right: range switch **7 days · 30 days ·
  12 months · All** (rolling ranges, named so: card 1's month line is calendar months), default 30 days, remembered in prefs. Under the title, muted 12 px: "Since 2 Dec 2026 ·
  Everything here is counted on this Mac". The date is `activity.start.day`. While the first mail
  read runs the line ends "· Reading your mail history, back to Mar 2025".
- **Recap line.** On the first open in a new week (locale first weekday), if last week had 20 or
  more decisions, one muted line above the cards: "**Last week** 412 handled · ~18 min back · Inbox
  2,051 → 1,870". Same numbers and wording as D&F §11.1. It is gone after the first range change or
  when the page closes. `insights.recap` turns it off.
- **Grid.** 900 px and wider: card 1 full width, card 2 full width, then cards 3 to 7 in two
  columns (card 6 spans both). 640 to 900 px: cards 3 to 7 in one column. Under 640 px: one column,
  and the map scrolls sideways inside its card.
- **Cards.** `--surface` fill, 1 px `--line`, radius `--r-3`, 20 px padding, no shadow. Label 11 px
  `--muted`, sentence case. Main figure in the display face with tabular numbers: 56 px on card 1,
  32 px elsewhere. Support lines 13 px. Each card is `role="region"`, `tabindex=0`,
  `aria-labelledby` its label.
- **Colour.** The design system keeps `--accent` for "you are here", so charts use an ink ramp
  (`--ink` at 12 / 30 / 55 / 85 % over `--surface`, tokens `--ins-1`…`--ins-4`, the darkest step at
  3:1 contrast or better in both themes). Accent appears only on the focused card's outline and
  today's cell. No red, no colour for "down".
- **Motion.** None on entry: numbers appear at their final value, no count-up. A range change swaps
  numbers with a 120 ms opacity fade on `var(--dl-dur)`, so reduced motion and `delight.level !=
  full` remove it.
- **Charts.** Hand-written inline SVG, no chart library. Each has `<title>` and an `aria-label`
  sentence carrying its headline numbers. Tooltips use `data-tip`, never `title=`.
- **Footer.** "How we count · Counted on this Mac from your mail and what you do in Peregrine.
  Nothing is sent anywhere unless you ask for an AI write-up, and then only the numbers shown."

---

## 3. Cards

Notation: **AC** = `activity_count`, **AD** = `activity_day`, **MD** = `mail_day` (§5.3).
**Decisions** = AC kinds `done, trash, spam, moved, muted, snoozed, thinking` (`snoozed` is Remind
me's stored kind: a reminder that took the conversation out of the inbox). "R" = follows the
range switch. Days are local.

### Card 1. Time bought back (hero, R)

| Line | Definition | Copy |
|---|---|---|
| Main | `timeModel(AC rows in range, delight.baseline)`. For All, the same function over `activity_rollup` (§5.2), so the total survives the 400-day prune. D&F display rules. | "**~3 h 40 min** bought back" ⓘ |
| 2 | Clicks from the same model; decisions = Σ n over decision kinds | "4,102 clicks you didn't make · 2,051 decisions" |
| 3 | Σ n where `via='key'` ÷ Σ n where `via in (key, click)`, over decisions and `replied`. Bulk is left out: it is neither. | "94% from the keyboard" |
| 4 | This calendar month and the previous one. Month and Year ranges only, and only when the previous month has 5 or more active days. Never a percentage. | "This month ~1 h 10 min · last month ~40 min" |
| 5 | One equivalence, only when true. 8 h or more: floor(hours ÷ 8) working days. Else decisions since start ≥ `activity.start.inbox` (and that is 200 or more): the inbox line. Else nothing. | "About 1 working day" / "Since 2 Dec you've made more decisions than your inbox held that day (2,051)." (lifetime, so it says "Since") |
| Tip | Only when some decision kind has 10 or more `via='click'` in range; the kind with the most. Key glyph from the live keymap. "Got it" (or `↵` on the card) adds the kind to `insight_state.tips_dismissed`; that tip never returns. | "You moved 42 conversations with the mouse. `L` does it from the keyboard." |

- Baseline `none`: the main figure becomes the decisions count; lines 1 and 4 and the working-day
  equivalence are hidden. Baseline `shortcuts`: no clicks (D&F §7).
- Empty (fewer than 10 decisions ever): "Nothing to count yet." / "Decide a few conversations from
  the keyboard: `E`, `H`, `T`. Peregrine counts the clicks and seconds you didn't spend." No zeros.

### Card 2. Your year (fixed: 53 weeks ending today)

- **Grid.** 53 columns (weeks, locale first weekday) × 7 rows. Cells 11 px, gap 3 px, radius 2.
  Month labels on top. Today's cell has a 1.5 px accent outline. One SVG, 371 `<rect>`s.
- **Switch** inside the card: **Handled** · **Mail**.
  - Handled = decisions + `replied` per day (AC). Days before `activity.start` are blank, with one
    label: "Before counting began" (the ledger's start, not a first-use date: someone upgrading used
    Peregrine before it).
  - Mail = `MD.recv + MD.sent` per day. This is real history, so a new user has a full map on day
    one. Default is Handled once 14 ledger days exist, else Mail.
- **Shade.** 0 = `--line` outline only. Non-zero = 4 steps at the quartiles of the shown year's
  non-zero days, so a light user still sees contrast. Legend "Less ▢▢▢▢ More".
- **Marks (Handled only).** `AD.inbox_low = 0`: a 3 px dot, legend "inbox zero". `AD.caught_up = 1`:
  cell outline at ink 85 %, legend "caught up".
- **Line above.** "1,920 handled in the last year · active on 212 days". Active day = a day with at
  least one decision or reply.
- **Line below.** "Active 22 of the last 30 days · Caught up 5 of the last 7 · Inbox zero on 3
  days". A part is left out at 0. No current streak anywhere.
- **Read-out** (hover, or the day cursor): "Tue 3 Dec · 84 decided · 5 replied · Focus 22 min ·
  caught up" (`AD.focus_ms`). In Mail: "Tue 3 Dec · 41 received · 4 sent". The read-out node is
  `aria-live="polite"`.
- Empty (fewer than 3 active days, Handled): the grid, today outlined, "Each day you use Peregrine
  fills a square."

### Card 3. Your inbox, going down (R)

- **Main.** "**2,051 → 1,740**", muted "since 2 Dec": `activity.start.inbox`, then today's
  `AD.inbox_close`.
- **Chart.** `inbox_close` per day, 1.5 px ink line, area at ink 8 %; `backlog_close` as a lighter
  line. Today's point filled. Lowest point labelled "lowest 1,702 · 4 Dec". Days with no sample are
  breaks in the line, never interpolated.
- **In and out.** `MD.recv` and decisions over the same days: every day in range with mail, since
  counting began (mail on a day off still counts). The same "a day" as card 6. Shown from 7 active
  days. "36 arrive a day (9 from people) · 41 decided a day". When decided ≥ arrived over the range:
  "You're ahead of your mail."
- **Projection.** D&F §9.2.5 unchanged, same gates (3 or more active days in 7, never past 12
  weeks): "At this week's pace: about 25 min a day for 2 weeks".
- **Waiting on you.** D&F's `focus_counts` "needs" count, idle read, cached per `data_version`:
  "**12 people are waiting on you.** `↵` Start Focus". `↵` on the card runs `focus.toggle`. At 0:
  "Nobody is waiting on you." No names, no warning colour.
- **Once ever.** When `backlog_close` first reaches 0 after a start of 200 or more: "Backlog gone ·
  19 Jan" stays (also a record, card 7).
- Start inbox under 200: the card is titled "Inbox zero days", main figure = days in range with
  `inbox_low = 0`. Fewer than 2 samples: "Your inbox count is sampled while Peregrine is open. The
  line starts tomorrow."

### Card 4. Replies (reply time fixed at 12 weeks; words R)

**Reply time.** Needs no AI and no ledger; it comes from mail history.

- **A reply** is a message you sent (from any of your identities, not a draft, not a `deleted-`
  stub) that answers a message from a person. The answered message is the reply-to header's
  message, else the newest earlier message in the thread that is not from you. It must have arrived
  after your previous message in that thread: a follow-up with no new inbound is not a reply. One
  reply per inbound. "A person" = no list or precedence header and not a bulk or no-reply address
  (the same classifier splits use, §5.3).
- **Latency** = your send time − the answered message's time, bucketed into `MD.reply_hist` on the
  send day. The median is interpolated inside its bucket, so it is always shown with "~": to 5 min
  under an hour, to the hour under a day, else to half a day.
- **Main.** "**~19 h** typical reply", then "62% within a day". Window: the trailing 28 days; if
  that has fewer than 10 replies, the trailing 12 weeks.
- **Before and after.** "Before 2 Dec ~58 h · last 4 weeks ~19 h" (the date counting began). "Before" = the 90 days
  before `activity.start.day`. Shown only with 10 or more replies in each window. Faster or slower,
  it is stated the same way, with no adjective and no colour.
- **Sparkline.** Weekly medians over 12 weeks, 240 × 32. Weeks with fewer than 3 replies are gaps.
- Fewer than 5 replies in 12 weeks: "Reply times appear after you've answered a few people."

**Words.** AC kind `words_sent` (§5.1): words in your own part of each message sent from Peregrine,
quote and signature stripped, counted when the send is confirmed.

- "**18,420 words** written in Peregrine". From 500 words: "about 73 pages" (250 words a page,
  floor). From 90,000: "about 1 book" (90,000 words, floor). Both constants are in How we count.
- Words carry no time credit (D&F §7).
- Empty: "Every word you send from Peregrine counts here."

No reply rate ("you replied to 9%") is shown anywhere. Most mail needs a decision, not a reply, and
the number only reads as guilt.

### Card 5. Done for you (R; hidden until any of its counts is above 0)

All counted at the confirmed send (after the undo window), so a discarded draft counts nothing.

| Line | Definition | Copy |
|---|---|---|
| Chips | `chip_sent` = replies sent that began from an answer chip. `chip_words` = the chip draft's words that are still in the sent text (token-level longest common subsequence of draft and sent; deleted words are not "written for you"). | "**84** replies started from a chip · **3,920** of its words you kept" |
| Caught | Verifier results that survive in the sent text: `fix_fact` (contradicted, corrected), `fix_unsupported` (not in the thread, replaced then filled), `fix_style` (phrase or tone fix kept), `fix_promise` (a new commitment, flagged: told apart, it went out as written). A fix you reverted before sending is not counted; a silent rewrite counts only when what was sent is closer to it than to the draft. | "Peregrine caught **18** things before they went out: 9 facts corrected to match the thread, 6 details that weren't in the thread, 3 phrasing fixes." "It flagged 5 new promises in what you sent." |
| Summaries | `summary_shown` = a thread summary on screen for 1.5 s or more, once per thread per day (one-line row summaries never count). `summary_msgs` = messages those threads held. | "**312** summaries shown, covering 1,840 messages" |

A line is left out at 0. None of this earns time. How we count says so: "Not counted as time bought
back: writing and reading time have no honest local measure."

### Card 6. Your mail, and how you handle it (fixed: last 90 days; spans both columns)

**Your mail.** Up to four sentences, each only when its gate holds, in this order:

1. "You receive about **36** messages a day and send **3**." Medians of `MD.recv` and `MD.sent` over
   days with mail. Gate: 14 days of mail.
2. "**20** senders bring **54%** of it." The fewest senders that make up half of received messages,
   capped at 20 (then: the top 20's share); left out when that share is under 30%. Computed live
   (§6).
3. "**55%** comes with attachments." `MD.recv_attach ÷ MD.recv`, gate 40%.
4. "You write most between **10 and 11 am**." The modal hour of `MD.sent_hours`, gate 30 sent.

**How you handle it.** Up to three traits, strongest first (margin past the threshold, normalised),
each shown as its number, not a label. Gate: 300 decisions in the window. Thresholds live in
`insights/traits.ts`.

| Trait | Rule | Line |
|---|---|---|
| Keyboard | key share ≥ 90% | "97% of your decisions are from the keyboard." |
| Focus | ≥ 60% of decisions with `surface='focus'` | "64% of your decisions happen in Focus." |
| Decider | done + trash ≥ 80% of decisions and Think later < 5% | "You decide on first read: 86% done or trashed." |
| Thinker | Think later ≥ 8% of decisions | "You put 9% of what you decide on Think later." |
| Brief | `words_replied ÷ replied` ≤ 40, 20 or more sent | "Your replies average 28 words." |
| Thorough | same ≥ 120 | "Your replies average 140 words." |
| Quick | reply median ≤ 2 h (card 4's gate) | "You usually answer people within ~2 h." |
| Steady | active ≥ 24 of the last 30 days | "Active 26 of the last 30 days." |

**Chapters** (the "Your Voice" analogue). The sentences and traits, with their numbers, are saved
as a chapter at 500 decisions and then at every further 2,500 (lifetime, from `activity_rollup`).
The card shows the latest, "Chapter 3 · Jan 2027", and `←` / `→` page back through earlier ones.
Between chapters the card shows live numbers under "So far".

**Who fills your inbox** and **Who you write to** (two short lists under the profile). Computed
when the page opens, held in memory only, never stored, logged or exported. Hidden by
`insights.people` = off.

- Top 8 senders of received mail in 90 days: name, count, share, "person" or "automated". `↵` on a
  row opens search `from:` that address. "Make a split" on a row opens `splits.new` prefilled with a
  from rule.
- Under it, received share by split, by the splits module's own rules: "Approvals 31% · Invoices
  22% · Other 47%". Left out with no splits.
- Top 5 people you replied to: "Priya · 48 replies · usually within ~3 h" (the latency only with 5
  or more). `↵` opens search `to:` that address. No "slowest" ranking.

**AI write-up** (optional). Button "Write it up with AI…", present only with AI on and a key set.

- A confirm sheet shows the exact payload under "What gets sent": the chapter's numbers and trait
  ids. No names, addresses, subjects or mail text; the people lists are never part of it. It names
  the provider and the estimated cost. Send / Cancel.
- One request, logged in `ai_usage` under kind `insights` (so it shows in Settings › AI › Usage),
  cached in `ai_cache` (kind `insights_profile`, thread id `_insights`).
- Prompt: at most 120 words, second person, must cite the given numbers, no praise words, no emoji.
- Local check: every number in the output must be in the payload, otherwise the text is discarded
  and the card stays as it was.
- Shown in display italics with "Written by {model} from these numbers · {date}" and Remove.
- Never automatic. Offered again only for a new chapter.

Empty: "Your profile needs two weeks of mail." Traits: "How you handle mail appears after 300
decisions (you're at 112)."

### Card 7. Records (all time)

Your own bests and firsts, each with its date. Kept in `insight_state.records`, updated when a
refresh finds a better value, so they survive the 400-day prune and never go down. `Z` on the same
day can lower that day's value before the day closes; after that a record stands.

| Record | Source |
|---|---|
| Most handled in a day | max per-day decisions + replied (AC) |
| Longest day in Focus | max `AD.focus_ms` |
| Best run | longest run of consecutive active days; a day with nothing recorded because `delight.level` was off does not break it |
| Lowest inbox | min `AD.inbox_low` |
| First inbox zero · Backlog gone | first day `inbox_low = 0`; first day `backlog_close = 0` after a start ≥ 200 |
| Fastest reply week | lowest median of a whole calendar week (locale) after counting began, 5 or more replies (MD); never the week under way. Id `fastestWeek` |
| Decisions | 100, 500, 1,000, 2,500, 5,000, 10,000, then every 10,000 (`activity_rollup`); the date each was crossed |

Copy: "**Most handled in a day: 412** · Sat 14 Dec". "**1,000th decision** · 21 Dec". A record set
in the current range has a small dot, read out as "new". One muted last row: "Next: 2,500 decisions
· 449 to go". Rows appear as they become defined; with none, only the "Next" row.

### Not built

| Left out | Why |
|---|---|
| Percentiles, "top X%", global comparisons, leaderboards | No population data on one Mac and none may leave it |
| A current streak, daily goals | D&F §5.6; the rolling window and a best-run record replace them |
| Reply rate; "slowest to reply to" | Guilt, and they push replying for the number |
| Pace ("seconds per decision") | It is mostly reading and thinking time, so it rewards deciding carelessly |
| Time credit for chips, summaries or writing; "words you didn't have to read" | D&F §7: no honest local measure |
| Per-command counts, "shortcuts you use", time per split | Each needs a new dimension written on every key or decision; low value |
| Hour-by-weekday heat grid | One sentence in card 6 says it |
| Weekly notification, recap banner | D&F §17; the recap is a line inside the page |
| Whole-page image export, CSV export | Names could leak into an image; nobody asked for a CSV |
| Per-account breakdown | Wait for demand; `mail_day` has no account column on purpose |
| Automatic AI profile | It would send data without a click |

---

## 4. Keys

All local to the Insights view (`localKeys`, scope `insights`, new e2e context `insights`). Only
`go.insights` is a keymap command.

| Key | Effect |
|---|---|
| `G Y` | Open Insights; inside it, leave |
| `J` / `↓`, `K` / `↑`, `Tab` / `⇧Tab` | Next / previous card. Focus ring = 2 px accent outline. `scrollIntoView({block:'nearest'})`, no animation |
| `[` / `]` | Previous / next range. Same sense as in Focus (previous / next section); scopes differ, so no clash |
| `I` | Open or close the focused card's How we count |
| `↵` | The focused card's one action: card 1 dismisses the tip; card 2 enters the map; card 3 starts Focus; card 6 moves into its lists (then `↵` on a row searches). None elsewhere |
| Arrows in the map | Move the day cursor; the read-out follows. In card 6, `←` / `→` page chapters |
| `⌘C` | Copy the focused card as plain text (people lists excluded) |
| `⌘⇧C` | Copy card 1 as an image (§7). `mod+shift+c` is unused |
| `Esc` | Close a popover, else leave the map or list, else leave Insights |
| `⌘K`, `?` | As everywhere |

Every triage, compose and chip key (`E`, `#`, `R`, `C`, `H`, `T`, `Z`, `S`, digits…) is inert here.
The inventory annotations say so and the e2e proves it.

---

## 5. Data

App DB only. The mail DB is opened read-only, as always.

### 5.1 Reused from D&F, unchanged

`activity_count`, `activity_day`, `activity.start`, `activity_summary` (`caughtUpDays7`,
`lowestSince`, `pace7`), `focus_counts`, `timeModel.ts`, `copy.ts` rules, `delight.level`,
`delight.baseline`, the 400-day prune and "Clear activity history".

New `activity_count` kinds, written by D&F's `ledger.ts` through the same in-memory bump and 5 s
flush. They use a new `via` value `auto`, so they can never enter the keyboard share:

| Kind | surface | n | When |
|---|---|---|---|
| `words_sent` | compose | own words | confirmed send |
| `words_replied` | compose | own words | confirmed send of a reply (the Brief / Thorough traits divide it by `replied`) |
| `chip_sent`, `chip_words` | compose | 1 / kept words | confirmed send of a chip reply |
| `fix_fact`, `fix_unsupported`, `fix_style`, `fix_promise` | compose | count | confirmed send, from the draft's verify record |
| `summary_shown`, `summary_msgs` | thread | 1 / message count | a 1.5 s timer, never a key handler |

`timeModel.ts` must use a whitelist of kinds: anything else earns 0 seconds and 0 clicks (a unit
test, so no future kind can inflate time). These kinds obey level Off, retention and Clear exactly
as the others do.

New read `activity_range { from, to }` in `appdb/activity.rs`, beside `activity_summary` and
sharing its query code: per-day totals, per-(kind, surface, via) sums, and the `activity_day`
columns for the range.

### 5.2 Lifetime rollup (so "since 2 Dec" survives the prune)

```sql
CREATE TABLE IF NOT EXISTS activity_rollup (
  kind TEXT NOT NULL, surface TEXT NOT NULL, via TEXT NOT NULL,
  n INTEGER NOT NULL, first_day TEXT NOT NULL,
  PRIMARY KEY (kind, surface, via));
```

Updated in the same transaction as `activity_bump` (the `ai_usage_rollup` pattern), negative deltas
clamped at 0. Cleared by "Clear activity history". This is the one change inside D&F's own write
path; it belongs in `appdb/activity.rs`.

### 5.3 Mail history (derived, rebuildable at any time)

```sql
CREATE TABLE IF NOT EXISTS mail_day (
  day TEXT PRIMARY KEY,                    -- local date, all accounts together
  recv INTEGER NOT NULL, recv_person INTEGER NOT NULL, recv_attach INTEGER NOT NULL,
  sent INTEGER NOT NULL,
  replies INTEGER NOT NULL,
  reply_hist TEXT NOT NULL,                -- JSON[16] counts; edges 15m 30m 1h 2h 4h 8h 12h 24h 36h 48h 72h 4d 7d 14d 30d ∞
  sent_hours TEXT NOT NULL,                -- JSON[24], local hour of sends
  updated_at INTEGER NOT NULL);
```

- Received = messages not from you, not in Spam or Trash, not drafts. Sent = messages from one of
  your identities, not drafts or `deleted-` stubs. Duplicate copies count once.
- "Person" uses one shared `classify_message` factored out of `splits/features.rs` (list headers,
  precedence, bulk and no-reply addresses), so Insights and splits can never disagree. The reply
  pairing is one function shared with answer chips' reply memory (`docs/answer-chips.md` §6.1).
- No ids, addresses, subjects or account ids. Removing an account marks the table for a rebuild.
- Covers at most 24 months. Pruned with activity in `purge.rs`.

### 5.4 Insights' own state

```sql
CREATE TABLE IF NOT EXISTS insight_snapshot (   -- last computed page, painted first
  key TEXT PRIMARY KEY,                         -- 'page' (one copy, written at most every 15 s while the first read runs)
  json TEXT NOT NULL,
  inputs TEXT NOT NULL,                         -- activity max(updated_at), mail data_version, TIME_MODEL_V, baseline, tz
  computed_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS insight_chapter (    -- numbers and trait ids only
  id INTEGER PRIMARY KEY, at INTEGER NOT NULL, decisions INTEGER NOT NULL,
  json TEXT NOT NULL, ai_text TEXT, ai_model TEXT);
CREATE TABLE IF NOT EXISTS insight_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- records, tips_dismissed, mail_hw (high-water message date + rebuild version), tz, recap_week
```

One idempotent migration after D&F's (`IF NOT EXISTS` throughout), code in `appdb/insights.rs`.
Snapshots never hold the people lists.

### 5.5 Settings (rows in D&F's Settings › Reading › Progress and celebration, sub-heading "Insights")

| Key | Default | Effect |
|---|---|---|
| `insights.enabled` | on | Off: no `G Y`, palette entry or popover row; no mail read; `mail_day`, snapshots, chapters and state are deleted. Help: "Turns off the Insights page and stops reading your mail history for it." |
| `insights.people` | on | The two people lists in card 6 |
| `insights.recap` | on | The "Last week" line inside the page |
| button "Rebuild mail history" | | Empties `mail_day` and reads it again |
| D&F "Clear activity history" | | Also clears `activity_rollup`, snapshots, chapters and records. Confirm: "This clears your Insights history too. It can't be undone." |

`delight.level = off`: nothing is recorded (D&F). Insights still opens and shows the mail-derived
parts (card 2 in Mail, card 4's reply time, card 6's mail sentences and lists), with one line in
place of the rest: "Progress counting is off. Turn it on in Settings › Reading."

---

## 6. Speed

- **Key paths.** Insights adds nothing to any key handler outside its own view. The new ledger
  kinds fire at send confirmation or on a timer. `ui.delight_overhead` stays at 3 ms.
- **Open.** One bridge read returns `insight_snapshot['page']` (one copy: the data is not range-specific) and the view paints all
  cards from it in the same frame. Then `insights_refresh` runs and swaps changed numbers in. With
  no snapshot yet, a card shows one muted "Counting…" line; no shimmer.
- **Refresh** (Rust, `spawn_blocking`, its own read-only connection so list and reader queries
  never queue behind it; cancelled when the page closes; skipped when `inputs` match):
  1. Ledger: `activity_range`, records, chapter check.
  2. `mail_day`, incremental: recompute days from `mail_hw − 3 days` (catches late sync) by
     `MessageListDateIndex`, one delete-and-insert transaction per day, so re-running is harmless.
  3. First read: month by month, newest first, slices of at most 40 ms with 10 ms yields, paused
     while a Focus session is active. It resumes from `mail_hw` after a quit. Cards render with what
     exists so far (the Mail map shows days not read yet apart from days with no mail). Older mail
     that syncs later (an account still in its initial sync, a new account) is noticed by the
     incremental pass: `mail_hw` keeps the mail DB's account count, oldest date and the count of
     messages before its cutoff (no account id), and a material change sends the first read back
     to the start.
  4. People lists: on demand, one 90-day pass, capped at 60,000 messages (then the card says "From
     your most recent 60,000 messages"), in-memory LRU keyed by `data_version`.
- **Range switch.** Pure TypeScript over the cached daily rows, no bridge call.
- **Bundle.** `src/features/insights/` is a lazy chunk; nothing in the boot bundle.
- **Map.** Built once per data change and memoised; one tooltip node, event delegation by `data-i`,
  no layout reads on hover.

Budgets for `bench/budgets.json`. Measure first, set each max at 1.6–2× the measurement, record the
measurement in `why` (D&F §14).

| Key | p95 max (ms) | What |
|---|---|---|
| `insights.snapshot_read` | 5 | One snapshot from the app DB |
| `insights.activity_range` | 10 | 400 days, aggregated in SQL |
| `insights.refresh_incremental` | 60 | 4 days of `mail_day`, 100k fixture |
| `insights.backfill_slice` | 40 | One slice of the first read |
| `insights.people_90d` | 800 | Sender and recipient pass, 100k fixture (48.5k messages in 90 days), background, on demand; measured 411 ms p95 warm |
| `ui.insights_open` | 50 | `G Y` → every card painted from the snapshot |
| `ui.insights_range` | 16 | `]` → numbers swapped |
| `ui.insights_map_hover` | 4 | Read-out move |
| `ui.insights_back` | 16 | `Esc` → previous view painted, no request |
| `ui.focus_decide`, `ui.sidebar_count_change`, `ui.delight_overhead` | unchanged | Re-run with the first mail read in progress |

---

## 7. Copying out

- **`⌘⇧C`, or "Copy image" on card 1.** Drawn on an offscreen canvas from card 1's numbers only
  (not a DOM capture, so nothing else can get in): 1200 × 630, light theme, the figure, the clicks
  and decisions line, a small "Peregrine" wordmark, and "Estimated against a mouse-driven web mail
  client · counted on this Mac". To the clipboard. Toast: "Copied an image of your time bought
  back".
- **`⌘C`** on any card copies its lines as plain text. People lists and AI text are never included.
- No upload, no link, nothing else leaves.

---

## 8. Copy and "How we count"

All strings live in `src/features/delight/copy.ts` under an `insights` block, under D&F §13.
Tests assert exact strings. Each card's popover renders from code:

- Card 1: D&F's table and `TIME_MODEL_V`, unchanged.
- Card 2: "Decisions and replies per day, counted on this Mac. Mail is what you received and sent.
  Shades are quartiles of your own active days."
- Card 3: "Your unified inbox, sampled at most once a minute while Peregrine runs. Backlog = last
  received more than 7 days ago. Waiting on you uses the same rule as Focus."
- Card 4: "A reply is your message answering a person's message in the same conversation.
  Follow-ups and replies to automated mail aren't counted. Times are grouped into ranges, so the
  typical time is approximate. Words are your own part of what you sent from Peregrine; 250 words
  to a page, 90,000 to a book."
- Card 5: "Counted when a reply is actually sent. Kept words are the chip's words still in what you
  sent. Caught means the checker's change was still there when you sent. Not counted as time bought
  back."
- Card 6: each sentence's window and gate, then "Computed from your mail on this Mac. Names are
  shown here only and are never saved."
- Card 7: "Your own bests since you started. They don't reset."

---

## 9. Tests

**Rust** (`insights/tests.rs`, appdb tests; temp DBs and the fixture only)

- Migration runs twice cleanly and repairs a missing table.
- `activity_rollup` equals the sum of daily rows after random bump and undo sequences (property
  test), clamps at 0, survives the prune, is cleared by Clear.
- `activity_range` over 7 days equals `activity_summary` for the same days.
- `mail_day`: received, person, attachment, sent and hour counts on a hand-built fixture; drafts,
  stubs, Spam and Trash excluded; own identities across accounts count as sent; duplicates once;
  `classify_message` gives the same verdict as splits on the same messages.
- Replies: header pairing; fallback to the newest earlier non-self message; a follow-up is not a
  reply; one reply per inbound; automated senders excluded; equals the answer-chips pairing on the
  same fixture; bucket edges; interpolated median on even and odd counts.
- Incremental equals a full rebuild (randomised insert and re-date); re-running changes nothing; a
  late-synced old message updates its day; the first read resumes after an interruption; account
  removal triggers a rebuild.
- Time zone passed in, never read from the machine; 23:30 on 31 Dec lands on 31 Dec; a zone change
  invalidates snapshots.
- Records only improve, survive the prune, and a level-off day does not break the best run.
- Chapters at 500, then every 2,500. No `@` in `mail_day`, snapshots, chapters or state after a
  fixture run.
- AI write-up: a fake provider receives only numbers and trait ids (no `@`, no fixture name or
  subject); `ai_usage` logs kind `insights`; output with a number not in the payload is rejected;
  nothing is sent without the confirm.
- `insights.enabled = false` deletes the derived tables and reads no mail.
- §6 budgets as timed tests on the 100k fixture.

**Vitest** (`src/features/insights/insights.test.ts`)

- `timeModel` gives 0 to every non-whitelisted kind; card 1 never includes them; keyboard share
  excludes `bulk` and `auto`.
- Month line hidden under 5 previous active days, never a percentage. Equivalences at exact
  thresholds (7 h 59 min none, 8 h one). Tip only at 10 or more clicks, gone after dismissal, shows
  a rebound key.
- Map: quartiles with 1, 2 and many active days; pre-start days blank in Handled and filled in
  Mail; default mode by ledger days; 53 weeks across a year boundary and a Monday-first locale.
- Card 3: projection gates as D&F; "ahead of your mail" only when true; under-200 fallback.
- Card 4: 10-reply gates, 28-day to 12-week fallback, rounding steps, pages and books floors.
- Card 5: kept words by LCS (deleted words not counted); a reverted fix not counted; an undo-send
  cancel adds nothing; the card hidden at all zeros.
- Card 6: each sentence and trait at, just under and just over its threshold; strongest-three order
  is deterministic; chapter paging.
- Card 7: each record's rule; the "new" dot; the "Next" row.
- Baselines `none` and `shortcuts`; level Off view; `insights.enabled = false` removes the command.
- The share canvas receives card 1 fields only; no fixture name reaches a draw call or `⌘C` text.
- Every empty state's exact copy; no "!" or emoji in the `insights` block; the CHANGELOG
  Unreleased case passes.

**e2e** (`tests/e2e-shortcuts`, Chromium and WebKit, mock; wait on `data-insights-ready` and visible
text, never a fixed sleep)

- `G Y` opens from list, thread, split, search, think-later, sidebar and Focus's end card; `Esc`
  and `G Y` return to the same view, selection and scroll. Inert in a Focus walk, typing, composer,
  Settings, palette, confirm dialog and chip contexts.
- In `insights`: `J/K/↑/↓/Tab` move the ring; `[` `]` change the range label and numbers; `I` opens
  and closes How we count; map arrows move the read-out; `↵` on card 3 enters Focus; `↵` on a sender
  row opens the search; `Esc` unwinds popover, map, page in that order; `⌘K` and `?` work.
- `E # R C H T Z S 1–4` do nothing there: no call in the mock's log, view unchanged.
- `E` ×3 in the list, then `G Y`: decisions are 3 higher (opening forces a ledger flush). `Z`,
  reopen: 2 higher.
- `⌘⇧C` shows the toast and the mock clipboard holds a PNG.
- Reduced motion: `document.getAnimations()` is empty on open and after a range change.
- The "All insights" row in Your week opens the page.
- `node tests/e2e-shortcuts/inventory.mjs`: only `go.insights`, the `insights` context and its
  local keys change.
- Mock: `insights/mockInsights.ts` with 120 days of ledger and mail rows, plus a day-0 variant, so
  `pnpm dev`, e2e and the UI bench reach every card.

---

## 10. CHANGELOG (under `## Unreleased`; add the PR reference when it ships)

### New
- Insights (`G Y`): a page of what Peregrine has done for you. The time and clicks it bought back, a year of your mail at a glance, your inbox going down, and how quickly you reply now compared with before Peregrine started counting. Everything is counted on your Mac, and every number explains how it was worked out.
- Insights shows what was done for you: replies started from answer chips, the facts and phrasing Peregrine caught before you sent, and the new promises it flagged.
- Insights describes your mail and how you handle it, in a few plain lines with the numbers behind them, and adds a new chapter as you go. You can ask AI to write it up, sending only those numbers.
- Your records, each with its date: your busiest day, your best run, your lowest inbox.
- Copy your time bought back as an image with `⌘⇧C`.

### Improved
- "Your week" links to the full Insights page.
- If you still reach for the mouse for something a key does, Insights tells you which key.

---

## 11. Build order

After D&F's ledger and time model land.

1. Migration; `activity_rollup` in the bump transaction; `activity_range`; the timeModel whitelist.
   Tests and benches.
2. `mail_day` builder: shared `classify_message`, shared reply pairing, incremental and first read.
3. New ledger kinds at the send hook and the summary timer.
4. `insights_snapshot` / `insights_refresh` / `insights_people`; records and chapters; mock.
5. View: shell, `go.insights`, local keys, range switch, cards 1 to 3, inventory, e2e.
6. Cards 4 to 7, How we count, empty states.
7. AI write-up, settings rows, copy image and text.
8. Benches, `docs/m1-design.md` contracts, `docs/STATUS.md`, a pointer from D&F §11.3, CHANGELOG.

New: `src/features/insights/*` (view, one file per card, `YearMap`, `traits.ts`, `metrics.ts`,
`shareImage.ts`, `mockInsights.ts`, css, tests); `src-tauri/src/insights/{mod,mail_day,people,
profile,tests}.rs`; `src-tauri/src/appdb/insights.rs`.

Changed: `src/lib/keys.ts`; `src/app/Shell.tsx`; `src/features/delight/{ledger,timeModel,copy}.ts`,
the week popover and settings; `appdb/{migrations,purge,activity}.rs`; `splits/features.rs`; the
answer-chips reply pairing; `ai/spend.rs`; `bench/budgets.json`; `bench/ui/run.mjs`;
`tests/e2e-shortcuts/*`.

---

## 12. For the owner to confirm

1. **`G Y`** as the default key, with no sidebar row. The alternative is palette only.
2. **No current streak.** "Active 22 of the last 30 days" plus a "Best run" record stand in for
   Flow's 16-day streak, to keep D&F's no-reset rule.
3. **No percentile.** Records stand in for "top 0.8%".
