# Remind me: one feature for Snooze and reminders

Branch `remind-unify` (from `sidebar-redo`, Peregrine 0.2.17). This document is the contract for
merging Snooze (SNZ-1..4, 6) and follow-up reminders (SNZ-5) into one user-facing feature,
**Remind me**. It supersedes the user-facing parts of docs/m1-design.md "Workflow (M4)" and
"Send later and Remind (0.2.11)"; their backend rules stay true except where §6 says otherwise.

## 0. The brief

Owner: "Snoozed and reminders are the same thing in Superhuman. I like to keep it like that
because it makes it simpler for the customer." Think later stays a separate pile for mail that
needs thought.

Superhuman's model: `H` is "Remind me". One feature, default **if no reply** (the conversation
comes back at the time unless somebody replies first; a reply brings it back early and ends the
reminder), `Tab` toggles **regardless** (back at the time no matter what). In the composer the
same reminder is set before sending. One Reminders view (`G H`).

Standing rules that shape this: keyboard first, every common action under 50 ms, nothing waits on
the network, never write the mail DB, general mechanisms (Peregrine may be sold), value over
parity, no data loss.

## 1. What Peregrine does today (0.2.17)

Two mechanisms, two tables, partly merged on the surface in 0.2.11.

| | Snooze | Reminder ("remind me", follow-up) |
|---|---|---|
| Set from | `H` in an inbox view (list, selection, ⌘A, conversation, focus) | composer `⌘⇧H` / `⌥⌘R`; `H` on a thread that already has a reminder, or one *outside* the inbox whose last message is mine (`Shell.remindTarget`); palette "Remind me…" (`remind.open`) |
| Picker | `WhenPicker`, title "Snooze until", verb "Snooze", Snooze presets (later today, tomorrow, …) | `WhenPicker`, title "Remind me", verb "Remind", typed presets 1d / 2d / 3d / 1w, options row (Tab): If no reply / Regardless / Remove reminder; `⌘⇧H` toggles the mode |
| Server | moves the thread out of the inbox (Gmail label `Snoozed`, M365 folder `Peregrine/Snoozed`), back at the time (`snoozes` table) | nothing moves; at the time the thread is put back in the inbox (`follow_ups` table) |
| Reply | any message from someone else brings it back early and ends it (SNZ-4) | if no reply: a reply ends it; regardless: fires anyway |
| Undo | `Z` | none |
| Marker | clock icon in Reminders, nothing on rows (rows are out of the inbox) | bell on list rows, bell chip in the conversation header, composer chip |
| In Reminders (`G H`) | "Snoozed", button "Unsnooze", picker "Change snooze" | "Reminder · if no reply", button "Remove", picker "Change reminder" |
| After return | "Returned" badge ("Back from snooze — it was due, someone replied, or nobody answered your follow-up") | "No reply · sent 3 days ago" |
| Copy | "Snoozed until …", "Unsnoozed", "Couldn't snooze — put back", menu "Snooze…", focus "Snooze", "N snoozed", sheet "Snooze / Send later", Shell empty state "Nothing snoozed." | "Reminder Mon 7 Dec, 09:00 · if no reply", "Reminder removed" |

Files: `src/features/snooze/*` (WhenPicker, SnoozedView = the Reminders view, controller,
remindStore, store, remind.ts, model.ts, FollowUp.tsx = composer chip), `src/app/Shell.tsx`
(`snooze.open`, `remind.open`, `remindTarget`, `applySnooze`, the three picker mounts),
`src/features/threads/ThreadRow.tsx`, `src/features/thread/ThreadView.tsx` (`ThreadReminder`),
`src/features/focus/FocusChrome.tsx`, `src/features/shortcuts/sheet.ts`, `src/lib/keys.ts`,
`src/lib/format.ts` (sidebar row "Reminders"), `src-tauri/src/snooze/{mod,moves,commands}.rs`,
`src-tauri/src/appdb/{followups,migrations}.rs`, `src-tauri/src/tray/mod.rs` (already "Reminders:
N today"), `src-tauri/src/native/menu.json`.

What is wrong for the user:

1. **`H` does two different things by a hidden rule.** In the inbox it snoozes; on a thread that
   has a reminder, or outside the inbox with my message last, it opens a different picker with
   different presets and a different verb. Nobody can predict which.
2. **Two words for one idea.** "Snoozed" and "Reminder" sit side by side in one view with two
   icons, two buttons ("Unsnooze" / "Remove") and two edit pickers.
3. **The if-no-reply choice exists only for reminders**, though a snooze already behaves as "if
   no reply" (SNZ-4).
4. **A snooze has `Z` undo; a reminder set with `H` has none.**
5. **A thread can carry both** (a reply sent with a reminder that stays in the inbox, then `H`),
   shown as two rows.

## 2. The model the user sees

> **Remind me** (`H`): pick a time. The conversation leaves your Inbox if it is there, and comes
> back to the top of your Inbox at that time. **If no reply** (default): if someone writes first,
> it comes back then and the reminder ends. **Regardless**: it also comes back at the time, even
> if someone wrote. Every reminder is in **Reminders** (`G H`).

One key, one picker, one bell, one view, one word. The user never chooses between "snooze" and
"follow up"; Peregrine picks the mechanism from where the conversation is (§6.1).

### 2.1 Rules

| Situation | What `H` + a time does |
|---|---|
| Conversation in an inbox (Inbox, a split, Think later, focus) | Leaves the inbox now (on the server too, so also on the phone). Back at the time. |
| Conversation not in an inbox (Sent, All mail, a label, search result of a done thread) | Nothing moves. At the time it is put back in the inbox, at the top. |
| Composer (`⌘⇧H`, alias `⌥⌘R`) | Set before sending; starts when the send is confirmed (relative times count from the send, as today). The conversation does what the send does (`⌘↵` sends and marks done, `⌘⇧↵` stays). |
| Someone writes first, **if no reply** | The conversation comes back now (if it was out of the inbox) with "New reply"; the reminder ends. |
| Someone writes first, **regardless** | The conversation comes back now (new mail is never hidden) and the reminder stays: at the time it comes back again, lifted to the top. |
| The time comes, nobody wrote | Back at the top of the inbox with the bell marker ("Reminder", or "No reply · sent 3 days ago" when your message was last). |
| `H` on a conversation that already has a reminder | The same picker, editing it ("Now Tue 8 Dec, 09:00 · if no reply"), with Remove. |
| One reminder per conversation | Setting one replaces the old one, whatever its kind. |

"Someone writes" means what both backends already mean: a message from an address that is none of
the user's (account addresses and identities), new to the conversation after the reminder was set
(for a send: after the message sent), plus D3 clause 5 (a reply on any account naming the sent
message). Drafts and deletion stubs never count.

### 2.2 The default mode

One default for every context: **if no reply**, from the existing setting `remind.defaultMode`
(default `ifNoReply`). The picker opens in that mode; `Tab` switches it for this reminder.

Considered and rejected: a per-context default (regardless on a received conversation, if no
reply where my message is last or in the composer). Reasons:

- On a received conversation, "if no reply" is exactly what `H` does today (SNZ-4: a new message
  brings it back early and ends it). A regardless default would change the habit: a conversation
  that came back with a reply and was dealt with would come back a second time.
- It is Superhuman's default, which the owner asked to match.
- A mode that changes from row to row by a rule the user cannot see is the problem this document
  removes from `H` (§1 item 1). The header always names the mode, so the one default is never
  hidden.

The setting row (Settings → Time → Reminders, "New reminders") keeps its two values; its tip
becomes "Whether a reminder ends when someone writes first. Tab in the picker switches it."

## 3. The picker

One `WhenPicker` configuration, `remindPicker(...)`, used by `H` (list, selection, ⌘A,
conversation, focus, Reminders view) and by the composer (inline).

- **Title**: "Remind me" (one), "Remind me about 3 conversations" (several, with the ⌘A count).
  Editing: "Change reminder".
- **Header note**: the mode, "if no reply" / "regardless", and `Now Tue 8 Dec, 09:00` when editing.
- **Presets** (`⌘1`–`⌘N`, `↑↓` + `↵`): the snooze presets (later today, this evening, tomorrow,
  this weekend, next week) for a conversation; the typed presets 1d / 2d / 3d / 1w in the
  composer, where the time counts from the send. The free-text field reads both kinds everywhere,
  as today.
- **Verb** on the `↵` hint: "Remind".
- **Keys** (all inside the picker; the caret stays in the time field):
  - `Tab`: switch if no reply ↔ regardless (Superhuman's key). Not during an IME composition
    (`isImeKey`), as now.
  - `⌘⇧H` (and `⌥⌘R`): also switch, so the key that opened it in the composer still toggles.
  - `⇧Tab`: to the options row (If no reply, Regardless, Remove reminder when editing); `←`/`→`
    move, `↵`/Space press, `⇧Tab` or `↑` back to the field, `Esc` closes. (Today Tab enters the
    row; it moves to ⇧Tab because Tab now toggles.)
  - On an existing reminder a mode switch is pending: `↵` with nothing typed keeps its time and
    saves the mode (the line under the field says "↵ Keep <time>, <mode>"); `Esc` saves nothing.
    `⌫` in the empty field removes it (Z puts it back).
  - A click on the card's text keeps the caret in the field, so the next `Tab` switches at once.
- **Foot**: `↵ Remind` · `⌘1–⌘N Preset` · `Tab if no reply / regardless` · `⌫ Remove` (editing) ·
  `Esc Cancel`.
- **Times** read one way across the flow (presets, Reminders rows, toast, "Now …", the bell's
  tooltip, the conversation's chip): `formatWhen`, "Tomorrow 9:00 AM" (`remindWhen`).
- **Tooltips** (`data-tip`, `data-cmd`; never `title=`): If no reply: "Comes back at the time,
  unless someone writes first. Then it comes back with their reply." Regardless: "Comes back at
  the time, even if someone writes first." On the title: "No time in mind? T puts it on Think
  later."
- The Think later until… picker (`⌥T`) and Send later (`⌘⇧L`) keep their own pickers; Tab there
  still enters the options row (they have no mode).

## 4. Reminders view (`G H`)

The existing `SnoozedView`, renamed in copy only (component rename optional, §8).

- Title "Reminders". One row per conversation, soonest first, grouped Today / Tomorrow / This week
  / Later (unchanged).
- Every row has the **bell** and its due time; the kind column shows the mode ("if no reply" /
  "regardless") instead of "Snoozed" / "Reminder · …". The due tooltip says what happens: "Back in
  your Inbox Tue 8 Dec, 09:00, unless someone writes first".
- Row buttons: "Change time" (`H`), "Remove" (`⌫`). Remove on a conversation that is out of the
  inbox also brings it back now: toast "Reminder removed · back in your Inbox". Otherwise
  "Reminder removed".
- `H` on a row opens the one picker in edit mode with the mode and Remove, for both kinds.
- A conversation with both a legacy snooze and a reminder shows one row (the sooner time); Remove
  ends both.
- Empty state: "No reminders." / "Press H on a conversation to get it back at a time you pick, or
  ⌘⇧H while writing. Not sure when? T puts it on Think later."
- A one-line note under the title on first visit is not added: the sidebar hover already says how
  Reminders, Think later and Scheduled differ (0.2.17).

## 5. Markers and returns

- **Bell everywhere** (`IconBell`): list rows with an active reminder (both kinds, so a put-away
  conversation found in All mail or search shows it too), the conversation header chip
  ("Reminder Tue 8 Dec, 09:00 · if no reply", `data-cmd="snooze.open"`), the composer chip, the
  Reminders rows. The clock icon (`IconClockSmall`) is used only for the "Change time" button.
- **Back in the inbox** (today's "Returned" pill): one pill with the bell, the reason as its text:
  - due → "Reminder" (tip "Your reminder for this conversation. Opening, archiving or replying
    clears this.")
  - reply → "New reply" (tip "Came back early: someone wrote before your reminder.")
  - if-no-reply follow-up fired → "No reply · sent 3 days ago" (as today; "couldn't check for
    replies" kept).
  Think later's "Back" pill keeps its own look and words, so the two are never confused.

## 6. Backend

The two tables stay. No rows are rewritten, nothing is lost, the mail DB is never written (the
server moves stay engine tasks, engine-protocol §6). The server folder/label keeps the name
`Snoozed` / `Peregrine/Snoozed`: renaming a server-side label is a risky write for a word only
seen on the phone, and Gmail users recognise it.

### 6.1 One command: `remind_set`

`remind_set { items: [{accountId, threadId}], due, ifNoReply }` → `ReminderView[]`, in
`src-tauri/src/snooze/commands.rs`, one transaction per call. For each target:

1. Cancel any active snooze or follow-up of that thread first (one reminder per thread; a
   snooze cancelled this way does not move the thread back when it is about to leave again).
2. In an inbox category (resolved from the read-only mail DB, as `snooze_set` already does) →
   a **snooze** row with the mode (§6.2); the server move as today.
3. Otherwise → a **follow-up** row (`follow_up_set` rules: baseline = my latest message, or now
   if someone already answered it; `cancel_on_reply = ifNoReply`).

Validation as today: `due <= now` → `invalid`; over 365 days → `invalid`; an account with no
`snoozed` category → that inbox target falls back to a follow-up (nothing moves) instead of
refusing, so `H` works on every account type; the toast says nothing different.

`snooze_set`, `snooze_edit`, `snooze_cancel`, `follow_up_set`, `follow_up_cancel` stay (old
callers, tests); the UI moves to `remind_set`, `remind_edit {threadId, due, ifNoReply}` and
`remind_cancel {threadIds}` (cancels both kinds; a put-away thread moves back now, no returned
pill), and `reminders_list` → one list of both kinds, one row per thread, with `kind`
(`"away"` | `"watch"`, internal only), `due`, `ifNoReply`, display fields. Events unchanged
(`snooze:changed`, `snooze:returned`).

### 6.2 Snooze rows get a mode

App-DB migration (next number after the current latest, idempotent, `IDEMPOTENT_FROM` rule):
`ALTER TABLE snoozes ADD COLUMN if_no_reply INTEGER NOT NULL DEFAULT 1`. Every existing snooze
becomes "if no reply", which is exactly its current behaviour (SNZ-4). Nothing else changes.

On a reply (SNZ-4 detection, live and at launch):

- `if_no_reply = 1`: as today (back now, reason `reply`, the snooze ends `woken`).
- `if_no_reply = 0`: back now (reason `reply`), the snooze ends `woken`, and in the same
  transaction a follow-up `regardless` is inserted at the snooze's `until` (baseline now). The
  existing follow-up fire path then brings it back again at the time, wherever the user has put
  it. No new state machine.

### 6.3 Store and UI wiring

- `remindStore` holds both kinds (from `reminders_list`), keyed by thread: the row bell, the
  header chip, the Reminders view, `H` choosing edit mode. `snoozeStore` keeps the optimistic
  hiding and the returned pills.
- `H` (`snooze.open`) always opens the Remind picker for the targets (`remindTarget` and
  `applySnooze`'s split go away). Applying: rows in an inbox view leave it at once
  (`snoozeStore.hide`, as now), the bell is put on the others, then `remind_set`.
- `Z` undoes the last Remind me, whatever kind: cancels what was set and restores any reminder it
  replaced (`remind_set` returns the replaced rows; the undo record keeps them). Part of the Z
  ordering in `Shell` (`lastSnoozeAt` → `lastRemindAt`).
- Focus mode: `H` decides "snoozed" (internal id kept) and moves on; the end card says
  "3 reminders set" instead of "3 snoozed"; the focus key bar shows "Remind me", tip "Remind me
  later and go to the next".

### 6.4 Speed

Nothing on the keypress path waits on the bridge: the picker paints from local presets
(`ui.key_h_picker_open`, 50 ms, unchanged), apply is optimistic. New budgets:

- `ui.remind_apply` (p95 ≤ 50 ms): `↵` in the Remind picker → rows gone from the inbox list (or
  the bell painted) in the 12k-thread mock, one row and a 500-row selection.
- `ui.reminders_view_open` (p95 ≤ 50 ms): `G H` → the Reminders list painted with 2,000 mixed
  reminders (the owner's backlog is ~2,000 inbox conversations).
- Rust timing test `remind_set_bulk_2000` (≤ 250 ms on CI, measured locally first; off the
  interaction path, guards ⌘A + H on a large inbox) and `reminders_list_2000` (≤ 30 ms).

## 7. Vocabulary

One noun (**reminder**), one action (**Remind me**), one verb (**remind**), one view
(**Reminders**). "Snooze" stays only as a palette alias and in internal ids.

| Where | Old | New |
|---|---|---|
| Keymap `snooze.open` (H) | "Snooze…" | "Remind me…" |
| Keymap `snooze.cancel` (⌫ in view) | "Unsnooze (in Snoozed)" | "Remove reminder (in Reminders)" |
| Keymap `go.snoozed` (G H) | "Go to Reminders (snoozed and reminders)" | "Go to Reminders" |
| Keymap `composer.remind` (⌘⇧H, ⌥⌘R) | "Remind me… (again: if no reply / regardless)" | "Remind me… (again or Tab: if no reply / regardless)" |
| Palette-only `remind.open` | "Remind me…" | removed from the palette list; its id kept as a no-key alias that runs `snooze.open` (user keymaps and saved bindings keep working) |
| Palette aliases (`ALIASES`) | – | `snooze.open`: "snooze later remind follow up defer"; `snooze.cancel`: "unsnooze"; `go.snoozed`: "snoozed snooze follow ups" |
| Menu bar (`menu.json`) | "Snooze…" | "Remind Me…" (Go menu already "Go to Reminders") |
| Tray | "Reminders: N today" | unchanged |
| Picker | "Snooze until" / "Snooze 3 conversations until" / verb "Snooze"; "Change snooze" | "Remind me" / "Remind me about 3 conversations" / verb "Remind"; "Change reminder" |
| Toast after `H` | "Snoozed until Tomorrow 8:00 AM" / "Snoozed 3 until …" | "Reminder Tue 8 Dec, 09:00 · if no reply" / "3 reminders Tue 8 Dec, 09:00 · if no reply", with Undo (Z) |
| Toast undo | "Unsnoozed" / "Unsnoozed 3" | "Reminder removed" / "3 reminders removed" |
| Toast errors | "Couldn't snooze — put back", "Couldn't undo the snooze", "Couldn't change the snooze", "Couldn't unsnooze" | "Couldn't set the reminder — put back", "Couldn't undo the reminder", "Couldn't change the reminder", "Couldn't remove the reminder" |
| Sync line | "Snoozing 3 conversations" | "Setting 3 reminders" |
| Reminders view | "Snoozed" / "Reminder · if no reply"; "Unsnooze" / "Remove"; "Couldn't load snoozes."; "Nothing snoozed, no reminders."; aria "Snoozed conversations and reminders" | "if no reply" / "regardless"; "Remove"; "Couldn't load reminders."; "No reminders."; aria "Reminders" |
| Shell empty state (`snoozed`) | "Nothing snoozed." | "No reminders." |
| Row pill | "Returned" ("Back from snooze — …") | "Reminder" / "New reply" / "No reply · sent …" (§5) |
| Focus | "Snooze" / "Snooze and go to the next"; "N snoozed" | "Remind me" / "Remind me later and go to the next"; "N reminders set" |
| Shortcut sheet | "Snooze / Send later" | "Remind me / Send later" |
| Sidebar note (`format.ts`) | "Snoozed or reminded. Back at the time you picked." | "Back in your Inbox at the time you picked." (Think later's note keeps "no time needed") |
| Settings, General › Open at login | "Scheduled sends, snoozes and reminders only run…" | "Scheduled sends and reminders only run…" |
| Settings, Time › Try a time keywords | "snooze" | keep "snooze" (search word), add "remind" |
| Composer chip tip | "Get this conversation back at a time you pick, if nobody replies" | unchanged |
| e2e annotations | "Snoozed view (G H) …", "Snooze / send-later time picker" | "Reminders view (G H) …", "Remind me / send-later time picker" |

Internal ids (`snooze.*`, `go.snoozed`, role `snoozed`, `snoozeStore`, Rust `snooze` module, event
names) do not change: they are in user keymap overrides, saved view state and tests, and the user
never sees them.

## 8. Think later and Remind me

Kept separate, on purpose (docs/focus-mode.md §5):

| | Remind me (`H`) | Think later (`T`, `⌥T`, `G L`) |
|---|---|---|
| For | "not now; bring it back at a time" | "this needs thought; keep it in a pile I look at" |
| Time | always | none, or an optional gentle one |
| Where it goes | out of sight until the time (out of the inbox on the server) | its own visible pile; nothing moves on the server |
| Comes back | at the time, or when someone writes | when you want, or at the optional time, or on a reply |

How the difference is shown, without new chrome:

- The picker title tip: "No time in mind? T puts it on Think later."
- The Reminders empty state names `T` (§4).
- The sidebar hovers (0.2.17) already contrast the two; Reminders' line becomes "Back in your
  Inbox at the time you picked."
- `H` on a Think later conversation takes it off the pile (as today) and the toast says so once:
  "Reminder Tue 8 Dec, 09:00 · off your Think later pile".

## 9. Keys and tests

No key changes meaning outside the picker. `H`, `⌫` in Reminders, `G H`, `⌘⇧H`, `⌥⌘R` keep their
contexts; `H` now opens the same picker in every context where it opened either picker.

e2e (`tests/e2e-shortcuts`, Chromium and WebKit; wait for the UI to settle, no fixed sleeps as
assertions):

- `snooze.open` contexts list, selection, select-all, thread, focus: the Remind picker opens
  (title "Remind me…", mode "if no reply"); `↵` on a preset → rows leave the inbox, toast
  "Reminder … · if no reply"; `Z` brings them back.
- `snooze.open` on a conversation outside the inbox (All mail): same picker; nothing leaves; the
  bell appears on the row.
- `snooze.open` on a conversation with a reminder: picker in edit mode (`Now …`, Remove).
- New `when-picker` cases: `Tab` toggles the header note and the pressed pill; `⌘⇧H` toggles;
  `⇧Tab` reaches the options row and Remove works; `Tab` during IME composition does not toggle.
- `snooze.cancel` in Reminders: row leaves; toast "Reminder removed · back in your Inbox" for a
  put-away one.
- `go.snoozed`: "Reminders" title, bell on every row, mode column.
- `composer.remind`: as now, plus Tab toggles.
- Palette: typing "snooze" finds "Remind me…"; "unsnooze" finds "Remove reminder".
- Update `annotations.mjs` (context names and descriptions above, the `when-picker` context
  text), regenerate `inventory.json` with `node tests/e2e-shortcuts/inventory.mjs`.

Unit tests: `snooze.test.ts` (picker keys: Tab toggle, ⇧Tab; toast texts; one-row-per-thread
merge), `focus.test.ts` (end card copy), palette alias test; Rust `snooze/tests.rs`
(`remind_set` routing, replace-other-kind, regardless snooze → follow-up on reply, migration
default `if_no_reply = 1`, no-snoozed-category fallback), `migrations.rs` column check.

## 10. What's New wording (CHANGELOG "## Unreleased")

### Improved
- Snooze and reminders are now one thing: **Remind me**. Press `H` on any conversation, pick a
  time, and it comes back to the top of your Inbox then. If it is in your Inbox it steps out of
  the way until then.
- Reminders come back early if someone writes first, and end there. Press `Tab` in the picker
  for "regardless" to have it come back at the time anyway.
- `H` opens the same picker everywhere, with the same presets, including on conversations you
  have already sent or archived.
- Reminders (`G H`) shows every reminder the same way, with a bell, and `⌫` removes any of them.
- `Z` now undoes a reminder you just set, wherever you set it.

### Fixed
- A conversation can no longer have two reminders at once.

(Your existing snoozes and reminders are all kept and show up as reminders.)

## 11. Left out (and why)

- **Merging the two tables into one.** The behaviour differs where it matters (server move vs.
  none) and both have tested state machines; a view over both is enough. Revisit if a third kind
  appears.
- **Renaming the server label/folder `Snoozed`.** A server write for a word seen only on the phone.
- **Per-context default mode.** §2.2.
- **`⌘⇧H` sending at once with a reminder** (Superhuman). Peregrine's `⌘⇧H` opens the picker and
  `⌘↵` sends; one more key, but no accidental send and the time is always seen.
- **A count on the Reminders sidebar row.** 0.2.17 decided reminders need no number (they come
  back by themselves).

## 12. Build order

1. Rust: migration (`snoozes.if_no_reply`), `remind_set` / `remind_edit` / `remind_cancel` /
   `reminders_list`, reply rule for regardless snoozes, timing tests. `cargo test --lib snooze`.
2. Mock backend (`mockWorkflow.ts`) for the same commands.
3. UI: one picker config, `snooze.open` → Remind picker everywhere, `remindStore` with both
   kinds, Reminders view copy and one-row merge, markers and pills, Z undo, focus copy.
4. Copy pass (§7), palette aliases, menu.json, sheet, settings tips.
5. e2e, annotations, inventory; bench budgets; CHANGELOG "## Unreleased"; docs/m1-design.md and
   docs/focus-mode.md pointers to this file; STATUS.md line.

## 13. As built (implementation notes)

- `remind_set` returns `RemindSetResult { reminders, replaced }`: `replaced` is what the call
  replaced, as it was, which the UI keeps for `Z`. `Z` calls `remind_restore { threadIds,
  previous }`: a snooze updated in place gets its old time and mode back, a follow-up it
  replaced is active again, anything new is cancelled (a conversation that left the inbox moves
  back, no returned marker).
- A conversation that already has an active snooze keeps it: `remind_set` updates its time and
  mode in place (it stays away; nothing moves twice). An inbox conversation with a follow-up gets
  a snooze and the follow-up ends.
- Every `remind_set` is one App-DB write transaction (`AppDb::remind_write`); the Reminders list
  reads its display fields in one batched mail-DB query (`moves::thread_briefs`).
- `ReturnedView.regardless`: a "regardless" follow-up that fires is marked "Reminder", not
  "No reply" (someone may have written).
- The Reminders view renders 60 rows at first and more as it scrolls or the cursor nears the end
  (a spacer keeps the scrollbar true): 2,000 rows at once cost G H ~300 ms in the mock, 60 cost
  ~20 ms.
- The mock takes `?reminders=N` (N reminders at start, half away, half watched).
- The conversation header's Snooze button is now "Remind me" with the bell.
- Measured (MacBook, loaded machine): `ui.remind_apply` p95 ~17 ms, `ui.remind_apply_500` ~15 ms,
  `ui.reminders_view_open` (2,000) ~23 ms; Rust `remind.set_bulk_2000` ~95-130 ms,
  `remind.list_2000` ~15-20 ms (release).

### Review fixes (after the first build)

- **"No reply · sent …" only for my messages.** A watch reminder waits on a message of mine only
  when it has `sent_message_id` or `sent_hmid` (`follow_up_mine`); one set on mail I only
  received, or on a thread already answered (its hmid is no longer stored), has neither.
  `ReminderView.sentAt` and `ReturnedView.sentAt` are then empty and `ReturnedView.sentByMe` is
  false: the pill says "Reminder". Returned entries from before default to `sentByMe: true`.
- **Z undoes everything a reminder change did.** `RemindSetResult` also carries `unpiled` (Think
  later entries it took off the pile, `tl_drop`) and `returned` (markers it cleared,
  `returned_take`). `remind_restore { threadIds, previous, unpiled, returned }` re-parks them
  (`tl_repark`, unless the thread is on the pile again) and re-adds the markers. The same command
  undoes a changed time (`previous` = the reminder as it was: a follow-up is reactivated and its
  time and mode restored) and a Remove (`previous` = what `remind_cancel` returned: a cancelled
  snooze is active again and its conversation moves out of the inbox again). The UI records set,
  change and remove as the one Remind undo step (`controller.ts`); Z works in Reminders too.
- **H on a conversation that has a reminder edits it** (`remind_edit`, keeps its kind): one in the
  Inbox with the bell stays there. (The first build converted it to a snooze, which left the
  Inbox.)
- **Mode on an existing reminder is pending until ↵** (see §3).
- **"If no reply" means a person replied, for both kinds**: an away reminder now uses
  `is_human_reply_from_other` like a watch one, so an out-of-office no longer brings it back.
- Thread ids are unique across accounts (the engine makes them "t:" + a message id hashed with
  the account id, `MailUtils::idForMessage`), so `remind_edit` /
  `remind_cancel` / `remind_restore` keep looking up by thread id alone.
- The presets are the snooze presets; one that lands on the same instant as an earlier one is
  dropped (e.g. "Next week" on a Sunday is Monday 9:00, which "Tomorrow" already shows), so the
  picker can show four.
