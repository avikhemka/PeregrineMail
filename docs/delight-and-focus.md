# Delight and Focus: Smart routing, momentum, and time bought back

Status: **final spec, not built.** Merged from three designs (§0). Worktree `delight-focus`, based on
`sidebar-redo` (0.2.17). The root cause in §1 comes from reading the code, not from running it: the
repro tests in §1.3 are the first commit and must fail on today's code before anything is fixed.

Out of scope (other work owns them): the reading pane and `⌘B` (docs/reading-pane.md), Remind me
(docs/remind-me.md, which merged snooze and reminders into one feature). Where this spec touches
it, it hooks "reminder set": a Remind me that takes conversations out of the inbox (or decides
the conversation on screen in Focus) is a decision, ledger kind `snoozed` (the stored name is
kept); one that leaves them where they are, with the bell, is not, and editing a reminder's time
is not counted again. Focus stays full-window with the reading pane on.

Contents: 0 Judgement · 1 The Smart bug · 2 Smart routing · 3 Contract · 4 Focus bar, rail, chips,
keys · 5 Delight principles · 6 Activity data · 7 Time bought back · 8 Momentum in Focus ·
9 Earned ends · 10 Everyday moments · 11 The daily habit · 12 Settings · 13 Copy · 14 Speed ·
15 Tests · 16 CHANGELOG · 17 Left out · 18 Build order

---

## 0. Judgement

Scored 1–10 against the owner's words.

| Criterion | D1 calm craft | D2 lanes + stamps + streak | D3 time bought back |
|---|---|---|---|
| Delivers the feeling (breeze, productive, buying back time) | 8 | 9 | 8 |
| Not tacky | 9 | 7 | 7 |
| Speed never hurt | 9 | 8 | 8 |
| Honesty of numbers | 8 | 9 | 8 |
| Makes Focus a daily habit | 9 | 8 | 7 |
| Fixes Smart properly | 9 | 8 | 7 |
| Generality for other users | 8 | 8 | 8 |
| **Total / 70** | **60** | **57** | **53** |

**D1 wins and is the spine.** It has the most complete root cause (it alone explains why the start
drifted *around August*), clock-based sections anyone can explain, the checkpoint card that gives
the 15–50-a-day reader a real finish while the backlog stays optional, and a rolling "5 of the last
7 days" in place of a streak that can break.

Grafted from **D2**: activity stored as raw counts with a versioned time model (seconds computed at
display, never stored); no time credit for mouse actions; "clicks you didn't make"; the single
message slot with priorities and rate limits; the copy "Nobody is waiting on you."; `]` / `[`;
sender-batch finish line; Think later sections; zero states only after a user decision; idle-time
`focus_counts`; the backlog "since" baseline.

Grafted from **D3**: the invariant list I1–I5; the session anchor sent by the UI (so a restart
resumes deterministically); the comparison baseline setting (mouse / keyboard shortcuts / no
estimate); the measured "your opens take 31 ms" line in How we count; the pace projection
("about 25 min a day for 2 weeks"); the one-time "Backlog gone" line; the reduced-motion
`getAnimations()` test.

Rejected: streaks (D2; a rolling window rewards the habit without a reset to zero), `fresh_since`
lanes (D2; the order would depend on when you last stopped, which is the class of bug being fixed),
needs-you split per period (D3; someone waiting six days would sit behind today's newsletters),
sound (D3), the row-to-sidebar ghost animation (D1; needs a layout read on the key path), time
credit for `J`/`K` in lists (D1; inflates the number), AI drafting time (D3; no honest measure yet),
the weekly banner as a new surface (D3; folded into the sidebar line, §11.1), "Good stretch." (D3;
praise, not fact).

---

## 1. The Smart bug: why July 29, then Aug 7, then Aug 6

### 1.1 How Smart works today

`Signals::scored()` (`src-tauri/src/focus/mod.rs`) packs six flags into one number: person 32,
To you 16, waiting 8, asks you 4, written-to-before 2, unread 1. `rank(Smart)` sorts by that number
and uses newest-first only inside a group of equal scores.

### 1.2 Root causes

| # | Defect | Where | What the owner saw |
|---|---|---|---|
| R1 | **A strict ladder with no idea of time.** Any higher bit beats every date. The queue starts at "the newest conversation in the highest non-empty score group". | `scored`, `rank` | With 2,051 in the inbox, the top group (every bit set, including unread and an AI "asks you") is small and can sit in any month. Recent mail read on the phone, or with no AI line yet, loses to it. Hence July 29. |
| R2 | **Inputs change while you walk.** Opening a conversation marks it read (−1). The background summary queue keeps writing `ai_cache` action rows, read by `ai_cache_asks()` on every compute (+4 on other threads). A reply clears waiting (−8). | `Focus::compute`, `Shell.tsx` mark-read on open, `features/ai/autoSummary.ts` | Each recompute sees different scores. |
| R3 | **Every order toggle recomputes.** The cache is one slot keyed `view\|order`, 60 s, and the first page (`skip` empty) always recomputes (`mod.rs:200`). | `Focus::queue` | Smart → Newest overwrites Smart; back to Smart is a fresh compute over the changed inputs. Any page fetched after 60 s also re-ranks mid-walk. |
| R4 | **Reorder throws the walk away.** `FocusStore.reorder` builds a new `FocusSession`; position and skipped are lost. | `focusStore.ts:59` | Toggling can never return to the same conversation. |
| R5 | **Features are all-or-nothing on big views.** `focus_features` trusts split membership only at the current `data_version`; otherwise it re-reads every row, but only up to `FOCUS_FEATURE_READ_MAX` (3,000). Any engine delta bumps the version. | `splits/mod.rs:224-246` | Not the owner's bug (2,051 is under the cap) but the same class for larger mailboxes: Smart flips between two unrelated orders by timing. |
| R6 | **The why-chips are inaccurate.** `signalChips()` always prints Person/Automated and To you/Cc or list, so a row with no features reads "Automated · Cc or list". The Smart tooltip does not describe the code. | `FocusChrome.tsx` | "I'm not sure what the idea behind Smart is." |

The owner's sequence, step by step:

1. Smart opens on Jul 29: the newest top-score conversation at that moment. Opening it marks it read; it drops a group.
2. Meanwhile an auto-summary gives Aug 7 its "asks you" bit. Aug 7 is now top-score.
3. Newest, then Smart: recompute. Aug 7 is the newest top-score. It is opened and marked read.
4. Newest, Oldest, Smart: Aug 6 is next.

The start drifts around August because the walk follows whichever conversations were most recently
promoted, not a rule a person could state.

### 1.3 Reproduce first (first commit; these must fail on today's code)

- Rust `focus/tests.rs::smart_start_is_stable_across_reads_and_asks`. Threads: A (Jul 29, every bit
  set), B (Aug 7, same but read), C (Aug 6, same but read), D (today, person, To you, waiting,
  read). Take the head; mark A read and add an `ai_cache` ask on B (test app DB and temp mail
  fixture only, never a real mail DB); recompute. Today: head moves A → B. After the fix: the order
  inside one session never changes, and a new session starts at D.
- Rust `smart_toggle_back_same_order`: `queue(Smart)`, `queue(Newest)`, flip unread on the head, add
  three asks, bump `data_version`, `queue(Smart)` with the same session. Sequences must be identical.
- Rust `stale_membership_still_supplies_features`: more than 3,000 rows, bump `data_version` with no
  split refresh. Every covered row still has features.
- Manual, recorded in `docs/STATUS.md`: `PEREGRINE_HOME=<fixture> PEREGRINE_NO_ENGINE=1 pnpm tauri dev`,
  `G F` on Smart, note the first conversation, click Newest then Smart, note it again. The fixture
  has no `ai_cache` rows, so only unread drives the drift there.

---

## 2. Smart routing (what Smart becomes)

### 2.1 The idea, in one sentence

**"What needs you first, then today's mail, then this week's, then the backlog one month at a
time."** Every conversation is in exactly one **section**. The bar names the section you are in and
how many are left in it. There is no hidden score.

Everything is computed against **`t0`, the moment the session started** (local time, the UI passes
`tzOffsetMin`), from **signals captured once at `t0`**.

### 2.2 Sections

| # | id | Bar label | Who is in it | Order inside |
|---|---|---|---|---|
| 1 | `needs` | **Needs you** | From a person, **and** someone else wrote last (waiting on you), **and** (To you **or** the AI line captured at `t0` says it asks you), **and** last received within `NEEDS_DAYS = 14` days of `t0` | Longest wait first (`lmrt` ascending), then id |
| 2 | `today` | **New today** | Last received at or after local midnight of `t0`, not in 1 | People, newest first; then automated mail in sender batches (§2.3) |
| 3 | `week` | **This week** | Last received in the 7 days before that midnight, not in 1 or 2 | Same as 2 |
| 4…n | `m:YYYY-MM` | **Backlog · Nov** (year added when it is not the current year: "Backlog · Aug 2025") | Everything older, one section per local calendar month, newest month first | 1) still waiting on you (person, waiting, To you or asks), longest wait first; 2) other people, newest first; 3) automated mail in sender batches |

- Section boundaries use `lmrt` (last message received), falling back to the snapshot `ts` when a
  thread has no received message.
- **Unread is not an ordering signal.** It changes as you read. The reader still shows it.
- **Empty sections do not exist**: not in the bar, the rail or the response.
- **Think later view**: two sections, **Back** (came back, by `backAt` ascending) then
  **On the pile** (oldest parked first).
- **Newest / Oldest** keep their plain meaning (`ts`, then id). They return "New today" and month
  sections only, so the rail looks the same in all three orders.

Why it fits both readers:

- **15–50 a day**: sections 1–3 are the whole day. They end at a checkpoint (§9.1). That is the ritual.
- **2,000 backlog**: what needs a reply now, then fresh mail, then one month at a time. Recent months
  first because they are most likely still actionable; old months go fast with `E`. Every month is a
  named finish line. A conversation from July appears only inside "Backlog · Jul", labelled as such.

### 2.3 Sender batches

In the automated tier, conversations with the same **primary sender** (the latest sender who is not
the user, address lowercased; stored as `primary` in the feature record) are walked in a row.

- Batches of 3 or more come first, largest first; ties by newest member, then sender key.
- Inside a batch: newest first, then id.
- Groups of 1 or 2 are not batches. They follow, newest first.
- Chip: "GitHub · 3 of 12" (display name from the hydrated row).
- There is no "Done all 12" action (§17). The gain is that `E E E E` becomes one decision repeated.

### 2.4 Invariants (each is a test)

- **I1.** Same data, same `t0`, same captured asks → identical order. Total order key:
  `(section, tier, batch rank, within-batch time, id ASC)`.
- **I2.** Opening, reading, replying to or summarising a conversation never reorders the running session.
- **I3.** Smart → Newest → Smart in one session returns to the **same conversation**, with the same
  skipped set.
- **I4.** A fresh Smart session starts in the first non-empty section of §2.2.
- **I5.** Missing features are never silent (§3.3): the response says `partial`, and only the
  affected rows lose person-based placement.
- **I6.** New mail after `t0` is never inserted mid-walk. It is offered at the end ("2 new since you
  started"), as today.
- **I7.** A conversation archived elsewhere drops out: membership is re-checked against the current
  snapshot on every page, as today.

---

## 3. Contract

### 3.1 Rust (`src-tauri/src/focus`)

```
focus_queue { view, order, limit, skip: string[],
              session: { id: string /*u64, made by the UI*/, t0: i64 /*ms*/, tzOffsetMin: i32 },
              from?: string /*section id: page starts at that section's first row*/,
              include?: string[] /*also returned at their own pos, outside span (Z of one decided in another order)*/ }
→ { total, version, partial: bool,
    sections: [{ id, label, total /*at t0*/, left /*undecided, not in skip*/, start /*index in this order*/ }],
    items: [{ row, pos /*index in this order*/, section: id,
              signals: { person: bool|null, direct: bool|null, waiting, waitingSecs, ask, known, unread },
              batch?: { key, label, index, size } }] }

focus_end    { session: string }                 // drops the snapshot; fire-and-forget
focus_counts { view, tzOffsetMin } → { needs, today, needsIds, todayIds }   // same rules as §2.2; idle-time only (§11.2);
                                                     // ids capped at 300 each: the chip takes the user's decisions off at once
```

- **Frozen snapshot per session.** `sessions: Mutex<Lru<SessionId, Routed>>`, capacity 4.
  `Routed { view, t0, version, rows: Vec<RoutedRow { id, ts, lmrt, signals, section, tier, batch }>,
  asks: Arc<HashSet>, orders: HashMap<Order, Arc<Vec<u32>>> }`. Orders are built lazily from the
  frozen rows: a sort only, no DB reads.
- **No timer expiry.** Dropped by `focus_end` or LRU. The 60 s single-slot cache and `score` are
  removed (grep the UI for `score` first).
- **Unknown session** (app restarted, evicted): recompute from current data with the `t0` the UI
  sent. Sections are identical by construction; only asks that landed since may differ. The UI still
  holds decided, skipped and cursors, so the walk resumes on the same conversation.
- `sections` covers the whole view, not the page, for every order.
- Update `src/features/focus/mockFocus.ts` with the same routing so `pnpm dev`, e2e and the UI bench
  exercise it: 3 needs, 5 today, 6 this week, two backlog months, one batch of 4.

### 3.2 UI (`src/features/focus/focusStore.ts`, `session.ts`)

- `start()` creates `session = { id: random u64, t0: Date.now(), tzOffsetMin }` and sends it with
  every call. `exit()` and the end card call `focus_end`.
- One `FocusSession` per focus run. `decided`, `skipped` and `history` are **shared across orders**.
- Per order: `items` (sparse, keyed by `pos`) and `cursor: Map<FocusOrder, threadId>`.
- `reorder(o)`: save `cursor[old] = currentId`. Switch to `o`. Resume at `cursor[o]` if still
  undecided; else the first undecided conversation after it in `o`; else the first undecided. A
  return to an order already loaded makes no request (a one-row page refreshes its section
  counts afterwards when decisions were made in another order). An order never visited starts
  at its first undecided conversation; the other order's conversation is never carried over.
- The bar's order toggle is session-only: `G F` always opens on Settings → Focus order.
- The walk wraps: past the end with undecided, unskipped rows behind the cursor, it goes to the
  first of them. The end card never says "All decided." / "Inbox zero." while `left() > 0`.
- `left()` = `total − decided`, the same in every order. `sectionLeft(id)` decrements locally on a
  decision; it never waits for Rust.
- `nextSection()` / `prevSection()`: §4.4.

### 3.3 Features are never all-or-nothing (R5)

- For views inside the inbox (Inbox, a split, an account inbox), take features from the **last**
  split membership for every id it covers, even when its version is older: features describe the
  thread, and the feature store already keeps per-thread times. Reuse a slot when `lmrt`, `lmst` and
  message count are unchanged. Read individually only new or changed ids, up to
  `FOCUS_FEATURE_READ_MAX`.
- Add `primary` (latest external sender) to the feature record; bump the feature cache format.
- A label or folder past the cap with no membership returns `partial: true`. Sections still form by
  date. `person` and `direct` are `null`: those rows go to the last tier of their section, no
  person chips are shown, and the Smart tooltip adds "Sender details aren't available for this
  label, so Smart is sorting by date here."

---

## 4. Focus bar, rail, chips, keys

### 4.1 Bar, left to right

`Focus · Inbox` · **`Needs you · 3 left`** · `2,051 left` (muted) · why-chips · message slot (§8.4) ·
spacer · `47 cleared · 12 min` (muted, §8.6) · `Smart | Newest | Oldest` · `Esc`

The section pill carries `data-focus-section="<id>"`; the total carries `data-focus-left`. Both
exist for e2e waits. Section pill `data-tip`s:

- Needs you: "A person wrote to you and is waiting on your answer (last 14 days). Longest wait first."
- New today: "Arrived today. People first, then automated mail grouped by sender."
- This week: "Arrived in the last 7 days. People first, then automated mail grouped by sender."
- Backlog · Nov: "Older mail from November. Still waiting on you first, then people, then automated mail grouped by sender."

Smart button `data-tip`: "What needs you first, then today's and this week's mail, then the backlog
month by month." No `title=` anywhere.

### 4.2 Rail (replaces the single progress rule)

- One segment per section, 2 px high, 2 px gaps. Width proportional to the section's `total` at `t0`,
  minimum 6 px. Backlog months older than six months merge into one segment, "Older".
- Finished part: accent. Rest of the current segment: text-muted. Future segments: border colour.
- Fill: `transform: scaleX`, 140 ms `cubic-bezier(.2,.8,.2,1)`.
- Hover `data-tip`: "Backlog · Aug: 214 left of 230". Click: jump to that section (`data-cmd`, same
  as §4.4).

### 4.3 Why-chips (captured signals only; unknown means not shown)

1. Up to three reasons: "Waiting 3 d" · "To you" · "Asks you (AI)" · "You've written to them" ·
   "Automated" (only when `person === false`, never for `null`). In a backlog month's first tier:
   "Still waiting on you · 41 d".
2. Batch: "GitHub · 3 of 12".

"Cc or list" is no longer a chip (the reader header already shows recipients). Unread is not a chip.
The section itself is the pill in §4.1, not repeated as a chip.

### 4.4 Keys

| id | Keys | Title | Where |
|---|---|---|---|
| `focus.nextSection` | `]` | Focus: skip to the next section | Focus only, while a walk runs (not on the end or checkpoint card) |
| `focus.prevSection` | `[` | Focus: back to the previous section | Same |
| `progress.open` | none (palette "Show your week") | Show your week | Anywhere the palette works |

- `[` and `]` are unbound in every context in `tests/e2e-shortcuts/inventory.json`. `⌘[` / `⌘]` are
  untouched.
- `]` decides nothing. The rest of the current section counts as **skipped**, exactly as if `J` had
  been pressed through it, so the end card's "Go through the N you skipped" brings them back.
- `[` goes to the first undecided conversation of the previous non-empty section.
- Both are in the palette, the shortcut sheet and the key strip (`data-cmd` buttons). Annotate in
  `annotations.mjs` (works: focus; inert: list, typing, composer, settings, confirm dialog), then
  `node tests/e2e-shortcuts/inventory.mjs`.
- The checkpoint card (§9.1) reuses `↵` (`thread.open`, already the end card's key) and `Esc`. That
  is a behaviour change and needs cells.
- No shortcut for the order switch, the message slot, the Today line or the inbox chip.

### 4.5 Settings help

Settings › Reading › Focus mode keeps `focus.order` (label "Smart" stays). Help line = the Smart
tooltip. A "How Smart routes" link opens a popover with the §2.2 table in plain words.

---

## 5. Delight principles

1. **Achievement is shown as true numbers and named finish lines**, not decoration. No confetti,
   badges, points, levels, mascots, emoji or sound.
2. **Every effect is earned.** Something appears only when it just became true because of what the
   user did: decided mail, sent a reply, finished a section, reached zero, crossed a milestone.
3. **Never in the way of speed.** Transform and opacity only, 150 ms or less, started in the same
   frame as the state change. Nothing waits for an animation. No layout reads on a key path. Keys are
   never gated. Overlays are `pointer-events: none` and never take focus. A key handler does at most
   about 1 ms of extra work, all in memory.
4. **Honest numbers, local only.** App DB counts, no ids, no telemetry. Every estimate says "~",
   is rounded down, and has "How we count" one click away.
5. **Undo takes the credit back.** `Z` reverses counters. It never triggers a celebration.
6. **No guilt.** No streak that resets, no red, no "you missed". Progress is a rolling window.
7. **Quiet by default, and can be turned down or off** (§12). `prefers-reduced-motion` removes
   motion and keeps the numbers.

The psychology being used, on purpose: **goal gradient** (the section's own count, "3 left", not
only 2,051), **small wins** (a section, a month, a batch, each named), **peak-end** (the end card is
what the session is remembered by), **a habit loop** (cue: the inbox chip; routine: sections 1–3;
reward: the checkpoint and the Today line), and **finiteness** (a pace projection turns 2,051 into
"about 25 min a day for 2 weeks").

---

## 6. Activity data (app DB only; never the mail DB, never `settings.json`)

Migration in `src-tauri/src/appdb/migrations.rs`, idempotent; code in new `appdb/activity.rs`.

```sql
CREATE TABLE IF NOT EXISTS activity_count (   -- raw counts only; seconds are never stored
  day     TEXT NOT NULL,                      -- local 'YYYY-MM-DD'
  kind    TEXT NOT NULL,                      -- done|trash|spam|moved|muted|snoozed|thinking|replied|skipped
  surface TEXT NOT NULL,                      -- focus|list|thread
  via     TEXT NOT NULL,                      -- key|click|bulk
  n       INTEGER NOT NULL DEFAULT 0,         -- goes down on undo, never below 0
  PRIMARY KEY (day, kind, surface, via));

CREATE TABLE IF NOT EXISTS activity_day (
  day TEXT PRIMARY KEY,
  focus_sessions INTEGER NOT NULL DEFAULT 0,
  focus_ms       INTEGER NOT NULL DEFAULT 0,  -- active time; gaps over 2 min are not counted
  caught_up      INTEGER NOT NULL DEFAULT 0,  -- 1 = sections 1–3 finished in Focus, or a view reached zero
  zeros          INTEGER NOT NULL DEFAULT 0,  -- views taken to zero by a user action
  inbox_open INTEGER, inbox_low INTEGER, inbox_close INTEGER,   -- unified inbox count
  backlog_close INTEGER,                      -- inbox threads last received more than 7 days ago
  updated_at INTEGER NOT NULL);
```

App-DB setting `activity.start = { day, inbox }`, written once with the first sample: the "since"
baseline that outlives retention.

- **Writes.** `src/features/delight/ledger.ts` keeps counters in memory (O(1) on the key, no bridge
  call) and flushes `activity_bump { day, counts: [{kind, surface, via, n}], daily: {...} }` every
  5 s, on window blur, on Focus exit and on quit. Fire-and-forget, never awaited. Rust upserts in
  `spawn_blocking`.
- **Inbox samples.** Rust reads the unified inbox snapshot length it already computes on refresh, at
  most once a minute: `inbox_open` on the day's first sample, `inbox_low = min`, `inbox_close` and
  `backlog_close` latest.
- **What counts.**
  - The single triage commit point (archive, trash, spam, move, mute, Remind me, Think later). Each
    conversation once per (day, kind): a session-local `Set` stops redo double counts.
  - A selection or select-all counts every conversation with `via = bulk` (they were handled) but
    earns time once (§7).
  - `replied`: at the actual send (outbox "sent"). A reply cancelled in the undo-send window is not
    counted.
  - `skipped`: `J` in Focus only.
  - `Z`: a negative delta on the same day and key.
- **Reads.** `activity_summary { days }` → rows plus derived `caughtUpDays7`, `lowestSince` (the most
  recent earlier day whose `inbox_low` was at or below today's, else "since you started"),
  `start`, `pace7` (median decisions per active day and focus minutes per active day, last 7 days).
- **Retention.** 400 days, pruned by the existing `purge.rs` pass.
- **Clear.** Settings button "Clear activity history" (confirm: "This can't be undone.") deletes
  both tables and `activity.start`.
- **Privacy.** No thread ids, subjects, addresses or account ids. Removing an account changes
  nothing here. Debug logs carry counts only.
- **Level Off records nothing** (§12).

---

## 7. Time bought back: an honest estimate

One module, `src/features/delight/timeModel.ts` (`TIME_MODEL_V = 1`), a pure function over
`activity_count` rows. The "How we count" popover renders from the same table.

Basis: the Keystroke-Level Model (Card, Moran and Newell): point with the mouse about 1.1 s, click
0.2 s, hand between keyboard and mouse 0.4 s, keystroke 0.28 s; plus about 0.5 s for a web mail
client to show the next screen. Thinking time is the same anywhere and is left out on both sides.
Constants are rounded **down**.

| Counted event | Typical web client with the mouse | Peregrine | Seconds saved | Clicks avoided |
|---|---|---|---|---|
| Decision by key in **Focus** (done, trash, spam, move, mute, Think later): the next conversation is already open | act (point, click) + open the next (point, click) + 2 waits ≈ 4.0 s | ≈ 0.3 s | **3** | 2 |
| Decision by key in the list or reader | act (point, click) + wait ≈ 2.2 s | ≈ 0.3 s | **1.5** | 1 |
| Remind me by key | the row above, plus menu and preset | | **+1** on the row above | +1 |
| Reply sent with `⌘↵` | click Reply, click Send, wait ≈ 2.8 s | ≈ 0.6 s | **2** | 2 |
| Skip (`J`) in Focus | back to the list, open the next, wait ≈ 2.4 s | ≈ 0.3 s | **1.5** | 1 |
| Any action done with the mouse in Peregrine | | | **0** | 0 |
| A bulk action on N conversations | | | once, as one list decision | 1 |
| Writing time, AI summaries, answer chips | | | not counted | |

**Baseline setting** `delight.baseline`:

- `mouse` (default): the table above.
- `shortcuts` ("I used keyboard shortcuts before"): only the wait is counted, 0.5 s per keyed
  decision; clicks are not shown.
- `none` ("Don't estimate time"): every "bought back" figure is hidden; counts stay.

**Display rules.** Always "~". Rounded down to whole minutes; under a minute reads "under a minute";
over an hour "~1 h 40 min". Clicks with thousands separators. Scale check: 2,051 Focus decisions ×
3 s ≈ **1 h 42 min and about 4,100 clicks**: modest, defensible, and still felt.

**Lead with what is large.** A 15–50-a-day session saves under 3 minutes, so time is never the
headline below a minute: the checkpoint, the end card and the Esc toast lead with conversations
decided, people no longer waiting (decisions in Needs you), and the clicks not made (`reward()` in
`copy.ts`); time shows from 1 min up, or as the week's total ("~15 min bought back this week").
The bar's counter drops "· 0 min" until there is a minute. With baseline "shortcuts" (no clicks),
the Esc toast shows the view's count going down ("16 → 7 left").

**How we count** (popover from the ⓘ beside every time figure; also in Settings):

> Compared with doing the same thing with the mouse in a typical web mail client, such as Gmail or
> Outlook on the web: pointing, clicking and waiting for the next screen, using a standard model of
> how long those take. Only what you did from the keyboard is counted. Thinking and writing time
> aren't. It's an estimate, and it never leaves this Mac.

Below it: the table, `TIME_MODEL_V`, and one measured line from the `lib/timings.ts` ring: "On this
Mac, your next conversation opens in 31 ms." That line is display only; the model uses the fixed
constants so the same counts always give the same figure.

---

## 8. Momentum inside Focus

1. **The counts go down.** Section count and total use tabular numbers. Only the digits that changed
   roll: translateY −30 % → 0 with opacity, **120 ms** ease-out, CSS only (`data-tick` for one
   animation). `aria-live="polite"` on the section pill.
2. **The rail fills** (§4.2), 140 ms.
3. **The key is acknowledged.** The matching key-strip button gets `.is-ack` for **140 ms** (accent
   tint fading out), added with `classList` inside `requestAnimationFrame`, not through React state.
   Colour only, so it stays under reduced motion. The reader is never animated: the next
   conversation paints in the same frame as today.
4. **Message slot.** One slot right of the chips shows one short fact when, and only when, it just
   became true. In: opacity + 4 px, 120 ms. Stays 2,400 ms. Out: 150 ms. `role="status"`,
   `pointer-events: none`, never focusable. One at a time. Section-finished lines always show;
   everything else is limited to one per 20 s, highest priority kept, the rest dropped (never
   queued for later: a stale fact is not a celebration). `Z` that reverses the trigger removes the
   line; a threshold fires once per day.

   | Pri | Becomes true | Copy |
   |---|---|---|
   | 1 | `needs` has 0 undecided and 0 skipped | "Nobody is waiting on you." then "Next: New today · 9" |
   | 2 | Any other section's last undecided conversation is decided (not skipped) | "New today: all 9 handled. Next: This week · 18" / "August: cleared. 214 conversations." |
   | 2 | Newest-first backlog: everything newer than the month's start is decided | appended: "Clear back to 1 Aug." |
   | 3 | Inbox crosses below a milestone (§10) | "Inbox under 1,900." |
   | 3 | 100 / 250 / 500 / 1,000 decisions in one local day, any surface | "100 decided today." |
   | 4 | A sender batch of 5 or more is finished | "All 12 from GitHub decided." |

   When a section finishes its rail segment shows a small check, drawn in 140 ms. The walk continues
   straight into the next section with no pause (the checkpoint, §9.1, is the one exception).
5. **Pace.** After 10 decisions and 2 active minutes, a muted line after the total: "~6 min to
   clear" when the *current section* would finish in under 90 min at the current pace, otherwise
   "~40 an hour". Pace = median gap of the last 20 decisions, gaps over 2 min removed. Recomputed
   every 5 decisions, not every key. Hidden after 2 idle minutes.
6. **Session counter.** "47 cleared · 12 min", muted 11 px, right of the spacer. Skips don't count.

---

## 9. Earned ends

### 9.1 Checkpoint card (Smart only, at most once per session)

Shown in the reader's place when sections 1–3 have no undecided conversation, at least one of them
was decided in this session, and backlog remains.

> **You're caught up on this week.**
> 23 decided · 5 replied · ~1 min bought back ⓘ
> `↵` Keep going: Backlog · Nov · 120   `Esc` Stop here

- `↵` or `J` continues into the backlog. `Esc` leaves Focus (no summary toast: the card was the
  summary). Decision keys are inert on the card, so a fast `E E E` cannot act on mail not yet seen.
- Sets `activity_day.caught_up = 1`.
- If skipped conversations exist in sections 1–3, the card adds "Go through the 3 you skipped" as
  the first action and `↵` does that instead.
- Enter: opacity + 4 px rise, 140 ms. Numbers appear at their final value; no count-up.

### 9.2 End card (nothing undecided is left ahead)

1. **Headline**, first that applies: "Inbox zero." / "{Split}: clear." / "Think later: empty." (the
   view's total is 0) · "Nobody is waiting on you." (`needs` cleared, mail remains via skips or new
   arrivals) · "All decided." · the existing "Nothing to decide here." and error cases.
2. **What you did**: "31 done · 6 replied · 4 reminders set · 6 to think about" (zeros omitted).
3. **What it bought you**: "**~3 min bought back** · 62 clicks you didn't make" ⓘ.
4. **Where you are**, the most specific true line: "Inbox 2,051 → 2,004" with a 14-day sparkline of
   `inbox_close` (120×24, 1.5 px stroke, today's point filled) and, when it is a record, "lowest
   since 3 Sep"; with `activity.start`: "2,051 on 2 Dec → 1,740 today".
5. **Pace projection**, only with 3 or more active days in the last 7 and backlog remaining: "At
   this week's pace: about 25 min a day for 2 weeks." (`backlog_close ÷ pace7`, rounded up, never
   shown past 12 weeks.)
6. **Once ever**, the first time `backlog_close` reaches 0 after a start of 200 or more: "Backlog
   gone. 2,051 conversations since 2 Dec, one decision at a time. ~1 h 42 min and 4,102 clicks you
   didn't spend."
7. Existing actions: skipped, Think later, "2 new since you started". `↵` keeps its meaning.

Enter: 140 ms. Fewer than 5 decisions and no zero: rows 1, 2 and 7 only.

### 9.3 Leaving early (`Esc`) after 5 or more decisions

The list returns at once, as now. A non-modal toast sits bottom-right for 6 s: "**Focus:** 47
decided · ~2 min bought back · 2,004 left". It takes no keys, `Esc` is not intercepted, hover keeps
it open. In a Smart session with backlog left it adds "Next time: Backlog · Oct."

---

## 10. Everyday moments (outside Focus)

All effects 150 ms or less, transform and opacity, skipped under reduced motion or level Quiet.

| Moment | Effect | Copy |
|---|---|---|
| `E` / Done in the list | Sidebar Inbox and split counts roll their digits (120 ms, CSS only; `ui.sidebar_count_change` stays 4 ms) | none |
| Send (`⌘↵`) | The existing "Sent" toast's check draws itself (stroke-dashoffset, 140 ms) | "Sent" (unchanged) |
| `T` Think later, `H` Remind me | The destination sidebar count rolls | existing toast |
| A view reaches 0 **through a user decision** | Zero state below; the split tab shows a check for 2 s | below |
| Inbox crosses a milestone downward | One quiet toast (2.5 s, no button), at most one per 10 min, never while composing | "Inbox under 1,900. Lowest since 3 Sep." / "…Lowest since you started using Peregrine." |
| `Z` after any of these | No celebration; the ledger reverses | none |

**Milestones**: only when the day opened at 200 or more. Multiples of 100; at 2,000 or more,
multiples of 500; under 1,000, every 100. Fired on a downward crossing, once per threshold per day
(2,001 → 1,999 fires once; `Z` back above and down again does not fire again).

**Zero state** (Inbox, a split, an account inbox, Think later). Opening a view that is already empty
shows the plain empty state with no animation.

- A large "0" in the display weight with a hairline ring drawn once (stroke-dashoffset, **150 ms**).
- A line chosen by local hour, deterministic, never random:
  - before 12: "Inbox zero. The rest of the morning is yours."
  - 12 to 17: "Inbox zero. The afternoon is yours."
  - after 17: "Inbox zero. That's the day handled."
  - a split or account: "{Name}: clear." · Think later: "Nothing left to think about."
- Muted, under it: "Today: 34 handled · ~1 min bought back". With other splits holding mail:
  "Next: Team · 6" (`data-cmd`).

---

## 11. The daily habit

### 11.1 Sidebar line

Above the logo row from 0.2.17, hidden when the sidebar is collapsed, setting `delight.today`:
"**Today** 34 handled · ~1 min back". Muted 11 px, digits roll on change, updated from the in-memory
ledger. `data-tip`: "What you got through today. Click for your week." Click = `progress.open`.

On the first launch of a new week (locale first weekday), if last week had 20 or more decisions, the
same line reads "**Last week** 412 handled · ~18 min back" until the first decision of the day. No
banner, no new surface, no keys.

### 11.2 The cue: inbox chip

In the Inbox / split list header: "**12 need you** · `G F`". With none needing you: "38 new today ·
`G F`". With neither: hidden. Click = `focus.toggle` (`data-cmd`); `data-tip` "Start Focus: people
waiting on you first". Counts come from `focus_counts`, run on idle (`requestIdleCallback`, at least
300 ms after the list paints), cached per `(view, data_version)`, never on the list's paint path.
Until it answers the chip is absent. Hidden at level Off.

### 11.3 "Your week" popover (`progress.open`; palette, sidebar line, end-card link)

Width 280, `Esc` closes, one `activity_summary` read.

- 7 vertical bars of decisions per day: one colour, today in accent, tabular value on hover.
- "**~41 min bought back** this week · 830 clicks you didn't make" ⓘ
- "**Caught up 5 of the last 7 days**" with 7 small dots. No streak, no mention of a missed day.
- "Inbox 2,051 → 1,870 this week · lowest since 3 Sep"
- "How we count" link.
- Last row "All insights `G Y`": the long view, docs/insights.md.

Not built: consecutive-day streaks, daily goals, timers, notifications, leaderboards, badges.

---

## 12. Settings

Settings › Reading › **Progress and celebration** (settings registry,
`src/features/delight/settings.tsx`). Read through one synchronous prefs snapshot: no bridge call on
a key path.

| Key | Values | Default | Effect |
|---|---|---|---|
| `delight.level` | `full` · `quiet` · `off` | `full` | **Quiet**: every number and line, no motion, no message slot, no milestone toasts. **Off**: no pace, slot, toasts, inbox chip, zero art, Today line or bought-back figures; the end card shows the headline, the ledger line and the actions; **nothing is recorded**. Section names, counts and the rail stay at every level: they are navigation. |
| `delight.baseline` | `mouse` · `shortcuts` · `none` | `mouse` | §7 |
| `delight.today` | bool | on | The sidebar line |
| button | | | "Clear activity history" |
| `focus.order` | Smart · Newest · Oldest | Smart | Unchanged key; Smart is now routing |

Help under the level: "Off also stops counting, so there will be a gap in Your week."

**Motion.** `prefers-reduced-motion: reduce` or `delight.level != full` sets
`:root[data-delight-motion="off"]`, which sets `--dl-dur: 0ms`. Every delight animation uses
`var(--dl-dur)`.

---

## 13. Copy rules

- Numbers first, plain second person, short. Thousands separators.
- No exclamation marks, no emoji, no "Great job", "Awesome" or "Good stretch". The achievement is
  stated, not praised: "August: cleared. 214 conversations."
- Estimates always say "~".
- Every string in this spec lives once in `src/features/delight/copy.ts`; tests assert exact strings.

---

## 14. Speed and budgets (`bench/budgets.json`)

Rust timings in `focus/tests.rs` and `appdb` tests on the 100k fixture; UI in `bench/ui/run.mjs`
against the mock. Measure first, then set each max at about 1.6–2× the measurement for slow CI and
record the measurement in `why`. No network on any path.

| Key | p95 max (ms) | What |
|---|---|---|
| `focus.queue_first` | 45 (was 35) | 31k inbox: capture, route, batch, first 50 hydrated. ~20 ms today; routing adds one pass and a tuple sort |
| `focus.queue_page` | 15 (unchanged) | A later page from the frozen order |
| `focus.queue_reorder` (new) | 20 | Same session, another order: sort the frozen rows, hydrate 50 |
| `focus.counts` (new) | 25 | Inbox chip counts, idle only |
| `activity.bump` (new) | 3 | Upsert of one flush |
| `activity.summary` (new) | 5 | 400 days |
| `ui.focus_decide`, `ui.focus_skip` | 50 (unchanged) | Measured at `delight.level = full` |
| `ui.delight_overhead` (new) | 3 | `E` in Focus, full minus off |
| `ui.focus_reorder` (new) | 50 | Click an order → conversation painted (first load) |
| `ui.focus_reorder_back` (new) | 16 | Back to an order already loaded: no request |
| `ui.focus_section_jump` (new) | 50 | `]` → first conversation of the next section painted (warm its first 3 when the current section has 3 or fewer left) |
| `ui.focus_end_card` (new) | 50 | Last decision → end or checkpoint card painted |
| `ui.zero_state` (new) | 50 | Last `E` in a split → zero state painted |
| `ui.week_popover` (new) | 50 | Palette → popover painted |
| `ui.sidebar_count_change` | 4 (unchanged) | Digit roll is CSS only |

---

## 15. Tests

**Rust** (`focus/tests.rs`, `appdb` tests)

- §1.3 repros, failing first.
- I1–I7, one test each. `reorder_is_sort_only` counts `with_conn` calls.
- `sections_assignment`: midnight, 7 d and 14 d edges (exactly on the boundary), month edges (23:30
  local on 31 Oct is October), year label; the zone is passed in, never the machine's.
- `needs_you_longest_wait_first`, `batches_contiguous_size_desc`, `tie_break_by_id`.
- `partial_routing_has_null_person`, `stale_membership_still_supplies_features`.
- `unknown_session_recomputes_with_given_t0`, `lru_drops_oldest_session`, `focus_end_drops`.
- `focus_counts` equals the section totals of a session opened at the same instant.
- Activity: migration twice; bump upsert; negative delta clamps at 0; local day rollover; inbox
  sample throttle; `lowestSince`, `caughtUpDays7`, `pace7`; prune at 400 days; clear history.
- Timings for §14.

**Vitest** (`focus.test.ts`, new `delight.test.ts`)

- Reorder resumes at the saved cursor, or the next undecided one; skipped and decided survive;
  `left()` equal in every order.
- `]` marks the rest of the section skipped; `[` lands on the previous section's first undecided.
- Rail widths (minimums, "Older" merge). Chips render nothing for `null`.
- Time model: every row, each baseline, key vs click vs bulk, rounding down, "under a minute"; the
  popover table equals the model table.
- Ledger: batching, flush, `Z` reversal, undo-send cancel not counted, redo not double counted.
- Pace median with idle gaps removed; hidden under 10 decisions.
- Message slot: priorities, one at a time, 20 s limit, `Z` retracts, a threshold fires once a day.
- Milestone thresholds and the 10-minute limit. Zero-state copy by hour.
- Checkpoint shown once, only with a decision in sections 1–3. End-card headline selection, the
  5-decision rule, the projection gate, "Backlog gone" once.
- Levels gate each element; Off records nothing. Reduced motion sets the attribute.
- CHANGELOG "Unreleased" case still passes.

**e2e** (`tests/e2e-shortcuts`, Chromium and WebKit; wait on `data-focus-section`, `data-focus-left`
and visible text, never fixed sleeps)

- `G F` on Smart: first section is "Needs you".
- Newest then Smart: the same conversation.
- `J` across a boundary: the pill changes. `]` and `[`: the pill changes and the current conversation
  is that section's first; both inert in the list, while typing, in the composer, in Settings.
- Finishing a section shows its line, and `E` pressed immediately still decides the next one.
- Checkpoint: `↵` continues, `Esc` stops, `E` is inert on the card.
- End card shows "bought back" and "clicks you didn't make".
- `Esc` after 5 decisions: summary toast present, `J` still moves the list.
- Last `E` in a split: zero state. Mock inbox 101 → `E`: "Inbox under 100."
- Today line updates after `E`. Palette "Show your week" opens; `Esc` closes.
- The message slot never takes focus (`document.activeElement` unchanged).
- Reduced motion: `document.getAnimations()` is empty after a decision.
- Regenerated inventory shows only `[`, `]` and the two card cells as changes.

---

## 16. CHANGELOG (under `## Unreleased`, when built; no PR refs, no version bump)

### New
- Focus's Smart order now works through your mail in sections you can see: what needs you first, then today's mail, this week's, and then your backlog one month at a time. The bar shows which section you're in and how many are left in it.
- Press `]` in Focus to skip to the next section, or `[` to go back to the previous one.
- Mail from the same sender, like a run of notifications, now comes one after another in Focus, so you can clear it in a row.
- When you've handled everything from this week, Focus tells you you're caught up and offers a natural place to stop, or to keep going into the backlog.
- See the time Peregrine buys back for you: a careful estimate of the minutes and clicks you saved, with "How we count" explaining every number. Everything stays on your Mac.
- A quiet "Today" line in the sidebar and a "Your week" view show what you've handled and how your inbox is shrinking.
- Inbox zero, a cleared split, a finished month and a shrinking inbox now each get a calm moment of their own.
- The inbox shows how many people are waiting on you, with one press to start Focus.
- Settings → Reading → Progress and celebration lets you tone all of this down or turn it off.

### Improved
- Focus shows your pace and roughly how long is left, and the count and progress bar move as you go.
- Switching between Smart, Newest and Oldest in Focus keeps your place.
- The reasons shown for each conversation in Focus are now accurate.

### Fixed
- Smart order in Focus no longer starts in an unexplained month, or jumps to a different one when you switch to Newest or Oldest and back.
- Smart order no longer changes because you read a conversation, or because an AI summary arrived.
- Focus no longer says "Automated" or "Cc or list" about mail when it doesn't know.

---

## 17. Left out (and why)

- **Streaks, daily goals, badges, levels, points, confetti, sound**: tacky or guilt-making; none adds information.
- **"Done all 12 from GitHub"**: the owner does not want select-all triage. Batches keep `E E E` fast.
- **"New since your last session" sections**: the order would depend on when you last stopped.
- **Backlog oldest-month-first option**: the Oldest order already exists.
- **Time credit for AI summaries, answer chips, list `J`/`K`, or mouse actions**: no honest local measure, or it inflates the figure.
- **Weekly banner, notifications, recap email**: nagging, or the app acting on its own.
- **Row-to-sidebar fly animation**: needs a layout read on the key path.
- **Think later returns in "Needs you"**: revisit now that Remind me (docs/remind-me.md) has settled what "came back" means in the inbox.
- **Reading pane, `⌘B`, Remind me**: other tasks (docs/reading-pane.md, docs/remind-me.md).

---

## 18. Build order (commits)

1. Repro tests (§1.3), failing.
2. Rust: frozen sessions, sections, batches, stale-membership features, `partial`, `focus_end`, `focus_counts`; remove the 60 s cache and `score`; Rust benches.
3. UI session model: shared walk, per-order cursors, sections, `]` / `[`, bar, rail, chips, mock; vitest; e2e; inventory.
4. App DB activity migration, `activity_bump` / `activity_summary`, ledger with undo, inbox sampling.
5. Time model and How we count.
6. Momentum (ticks, ack, message slot, pace), checkpoint, end card, Esc toast.
7. Everyday moments, zero states, milestones.
8. Sidebar line, inbox chip, Your week, settings, reduced motion; UI benches.
9. Docs: `docs/focus-mode.md` §6 and §8 point here; `docs/m1-design.md` contracts; `docs/STATUS.md`; CHANGELOG Unreleased.

**Files.** New: `src/features/delight/{ledger,timeModel,copy}.ts`, `delight.css`,
`{Today,WeekPopover,ZeroState,MessageSlot,settings}.tsx`, `delight.test.ts`,
`src-tauri/src/appdb/activity.rs`. Changed: `src-tauri/src/focus/{mod.rs,tests.rs}`,
`src-tauri/src/splits/mod.rs`, `src-tauri/src/appdb/{migrations.rs,purge.rs}`,
`src/features/focus/{api.ts,focusStore.ts,session.ts,FocusChrome.tsx,mockFocus.ts,focus.css,settings.tsx}`,
the triage commit point, the outbox sent hook, the list empty slot and header, the sidebar footer,
`bench/budgets.json`, `bench/ui/run.mjs`, `tests/e2e-shortcuts/*`.
