# Send flow: Scheduled, Send vs Send & Done, and where you land

Status: design, 5 Dec 2026. It fixes three things the owner reported:

1. Ordinary sends show up in Scheduled.
2. "Mark done after sending" is a checkbox with no key to flip it.
3. When a send leaves the undo window, the open conversation closes and you land back on the list.

## What the code does today

- **Scheduled lists the whole outbox.** `ScheduledView` gets every outbox row from `outbox_list`
  (`compose/send.rs`, no filter). `scheduled/model.ts → sectionOf` sorts the rows into four sections:
  - "Needs you"
  - "Scheduled"
  - "Sending": `held` / `queued` / `sending` / `confirm-pending` rows
  - "Sent": `sent` rows from the last 24 h
  
  Every plain ⌘↵ send creates a `held` row for the undo window, so it shows under "Sending" and
  then under "Sent" for a day. This bug is in the view only. The outbox rows themselves are
  correct: the backend already records an explicit schedule in `outbox.scheduled_for`, and it is
  null for undo-window sends. `OutboxItemView` just doesn't expose that column.
- **Mark done happens at release time.**
  1. `Composer.tsx` keeps a per-reply `markDone` checkbox, seeded from
     `compose.sendAndMarkDone` (default true).
  2. `sendDraft` sends `archiveThread`, and the backend echoes `archiveThreadId`.
  3. `sendController.release()` calls `onReleased` when the row leaves `held`, which happens
     after the undo window, or hours later for a scheduled send.
  4. `Shell.markDone` archives the thread at that point and runs `if (o === threadId) setOpenId(null)`.
     That line is what throws you back to the list: you are still reading the thread when the
     window ends.
  
  Other problems with this path:
  - It skips `doAct`, so it bypasses `selectionAfterRemoval`, the Snoozed order and the focus walk.
  - It raises a second "Sent and marked done" toast.
  - A send that fails after release leaves the conversation archived with no way back.
- **Keys.** `composer.send` is ⌘↵ and is the only send key. There is no ⌘⇧↵ anywhere: I checked
  `keys.ts` and `tests/e2e-shortcuts/inventory.json`. The only `shift+enter` bindings are
  newline keys in the AI bar, Ask and pickers, and they have no ⌘.

## Reference clients (research brief, 5 Dec 2026)

- **Superhuman** (official v8 shortcut sheet):
  - ⌘↵ is Send. ⌘⇧↵ is Send & Mark Done, a separate key and not a checkbox.
  - Mark Done moves you to the next conversation as soon as you press it.
  - Z undoes the last action, whether that was a send or a mark-done.
  - There is no Outbox. Mail in its undo window shows up nowhere.
- **Gmail and Apple Mail:** Scheduled / Send Later holds only mail you scheduled on purpose. A
  message in its undo window lives in the toast and nowhere else.

## Design

### A. Scheduled shows only mail you scheduled

Rule: a row belongs in Scheduled when it has an explicit schedule (`scheduledFor != null`) or
when it needs you. Rows in their undo window appear nowhere except the "Sent · Z to undo" toast.

- **Backend.** Add `scheduled_for: Option<i64>` to `OutboxItemView` (`types.rs`) and fill it in
  `ComposeCore::view` (`compose/send.rs`) from `OutboxItem::scheduled_for`. A late hold (SND-5)
  keeps it already. No migration and no schema change.
- **`sectionOf(o)`** in `scheduled/model.ts`:
  - **Needs you:** failed, unknown, or late-held. This applies to every row, including undo-window
    sends, because a failure must stay visible somewhere. Here it is the only place.
  - **Scheduled:** `state === "scheduled"`, which only exists for an explicit Send later.
  - **Sending:** `held` / `queued` / `sending` / `confirm-pending`, but only when `scheduledFor`
    is set. That is a scheduled send whose time has come, or a "Send now" on one that is
    still on its way.
  - **Sent:** only for `scheduledFor` rows, and only for the last 24 h. It confirms that a
    scheduled send went out. Plain sends are already in Sent mail.
  - Everything else returns `null`.
- **"Send now"** on a scheduled row calls `outbox_clear_scheduled_for`. After that the row drops
  out of Scheduled as soon as it leaves `scheduled`. That is correct: you asked for it to go now,
  and it will be in Sent mail. If it fails, it comes back under Needs you.
- **Existing data is fixed by the filter.** The view is a projection of the outbox, so the plain
  sends shown today under Sending / Sent disappear on the first load after the update. Nothing
  is rewritten, and old `sent` rows still age out through the existing keep-time.
- The empty state stays "Nothing scheduled.", which is now true. The tray's
  `scheduled_counts` already counts only `scheduled` rows, so it needs no change.
- No "Sending…" mark on the thread in this round. The toast is the single place a pending send
  lives, as in Gmail and Superhuman. If the owner asks for one later, add a quiet "Sending…" line
  under the last message while `latestHeldSend()` has that thread. It needs no new state.

### B. Two send keys; the setting picks which one ⌘↵ is

- **Keys.** ⌘↵ stays the default action. ⌘⇧↵ does the opposite. This matches Superhuman's
  pairing when the setting is off, and ⌘↵ keeps working the way the owner already uses it.

  | `compose.sendAndMarkDone` | ⌘↵                  | ⌘⇧↵                 |
  |---------------------------|---------------------|---------------------|
  | on (default)              | Send & mark done    | Send (stay)         |
  | off                       | Send (stay)         | Send & mark done    |

  - For new mail and forwards with no conversation, both keys just send. There is nothing to mark done.
  - **Commands** (`keys.ts`, M2 list):
    - `composer.send`: "Send (marks done if Settings → Compose says so)", keys `mod+enter`.
    - New `composer.sendAlt`: "Send the other way (mark done / don't)", keys `mod+shift+enter`.
    - Add both to `COMPOSER_COMMANDS` in `Composer.tsx`, so they run only inside the composer
      and never on a key repeat.
    - The palette shows the resolved meaning: "Send and mark done ⌘↵", "Send ⌘⇧↵".
  - `mod+shift+enter` is free everywhere. Scheduled's `scheduled.sendNow` (⌘↵) does not take
    ⌘⇧↵. The AI bar and Ask keep their own keys, so ⌘⇧↵ typed inside the AI bar does nothing,
    just as ⌘↵ does nothing there today.
  - `native/menu.json`: add "Send and mark done / Send" next to Send if the Compose menu lists Send.
- **Composer UI.** Remove the "Mark done after sending" checkbox. In its place the Send button
  becomes a split button:
  - The primary half carries ⌘↵ and its resolved label: "Send & done" or "Send".
  - A narrow secondary half carries ⌘⇧↵ and the other action: "Send only" or "Send & done".
  - Each half gets `data-tip` and `data-cmd` (`composer.send` / `composer.sendAlt`), so both keys
    show in the tooltips.
  - For new mail the secondary half is hidden.
  - The halves are not separate Tab stops in the footer ring. ⌥Tab still never lands on Send.
  - Reason: a checkbox you have to flip before every send is the friction the owner described,
    and the two keys make it pointless.
- **Setting copy** (`registry.rs` doc, `Compose.tsx` row tip): "⌘↵ on a reply sends and marks
  the conversation done; ⌘⇧↵ just sends. Off: the other way round." The palette entry stays.
- **Send later / Remind me.** These follow the key that confirms them. The picker's ↵ / ⌘↵ uses
  the primary meaning, and ⌘⇧↵ inside the picker uses the alternate. `send(later, { done })`
  takes the flag instead of reading the checkbox state.

### C. Mark done happens when you press the key

The decision is made when you press ⌘↵ or ⌘⇧↵, and it is applied right away and optimistically,
exactly like E. Releasing a send never navigates anywhere.

- **`Shell.onSend(req)` with `req.markDone && req.threadId`:**
  1. Run the archive through the same path as E: `actRef.current((t, o) => a().archive(t, o),
     [row], { quiet: true })`. Here `row` is the loaded row, or `rowFromDetail`, and the action
     is quiet, as in P4.
     - The view's own logic decides where you go: `selectionAfterRemoval` in the list or a
       split, `nextSnoozed` in Snoozed, the walk in focus.
     - If the row stays listed (search, All mail, a label), you stay where you are, as with E.
  2. Tag the returned `Action` onto the send: `sendDraft(req, hooks, { doneAction })`.
     `Live.doneAction` keeps it.
  3. The send toast reads "Sent and marked done · Z to undo". There is a single toast and no
     second toast on release.
- **`sendDraft`** stops passing `archiveThread`; the backend field stays for compatibility.
  `onReleased` and `Shell.markDone` are deleted, along with their `setOpenId(null)`.
- **Plain Send** (the other key) leaves you exactly where you were: the conversation stays open
  or the list cursor stays put, and the composer closes. That is all.
- **Undo (Z or the toast's Undo):**
  - **Inside the window:** Z checks whether the newest triage action is a `doneAction` linked to
    a live held send. If it is, Z undoes both together: `triage.undo()`, then `undoSend`. The
    conversation comes back, the draft reopens, and the conversation that was open when you sent
    is opened again (`setOpenId(threadId)`). From the list, the cursor goes back to that row.
    - This replaces the `held.at > lastTriageAt` comparison for linked sends. Unlinked sends keep it.
    - The toast's Undo button does the same through a shared `undoSendAndDone(outboxId)`.
  - **After the window:** the mail has gone. Z undoes only the mark-done, which is an ordinary
    E undo, and the send toast is already gone.
  - **Scheduled sends with done:** the toast's Undo cancels the schedule and restores the
    conversation. If the `doneAction` is still the newest triage action it is undone; otherwise
    a compensating "move back to Inbox" action runs (`actions.changeLabels` add inbox on
    Gmail, `actions.moveTo` Inbox on M365). Z never touches a scheduled send (unchanged).
- **The send fails after the window** (`failed` with no auto-retry left, or `unknown`):
  - `apply()` sees `l.doneAction` and calls `hooks.restoreDone(threadId)`. That runs the
    compensating move back to Inbox quietly. It never navigates.
  - The existing danger toast gets the detail "…The conversation is back in your inbox." and
    keeps its "Open draft" button.
  - Auto-retries (`failed` with `autoRetryAt`) do not roll back until the retries run out.
  - `unknown` rolls back as well, because the conversation needs your attention either way.

**Why this behaviour.** You pressed the key, so you decided then. Applying the decision then is
the same model as E, and Superhuman does the same. Navigation happens only as a direct result of
a key you pressed, never because a timer ran out. That means a conversation never disappears
from under you 10 to 30 seconds after you sent. Plain Send gives "reply and keep reading" its own key.

**Edge cases** (all of these fall out of `doAct`):

- **Focus mode:**
  - Send & done records the decision "replied" and archives. The walk advances once, to its
    next conversation. `doAct` is called with `focusDecision: "replied"`, so it calls
    `decide(id, "replied")` instead of "done", and `onSend` no longer decides separately.
  - Plain Send in focus also records "replied" and advances, which is today's behaviour. In a
    focus walk, a reply *is* the decision for that conversation, and staying would stall the walk.
    Z brings it back: the send's `onUndone` hook calls `focusStore.undecide`.
- **Split:** the row leaves the split and you move to the next row of the split, as E does.
- **Reply opened from the list** (no conversation open): the row leaves and the cursor moves to
  the next row. No conversation opens.
- **Last conversation in the list:** whatever E does. `selectionAfterRemoval` picks the previous
  row. If none is left, you get the list and its empty state.
- **Snoozed view:** you move to the next snoozed conversation (`nextSnoozed`).
- **Think later view:** the row leaves the pile and you move on, as E does there (`origin` is
  the view for Snoozed and Think later).
- **Search / All mail / a label:** the row stays, so you stay on it, and the conversation is
  marked done, but only when it is in the inbox (see below).
- **A reply to a conversation that is not in the inbox** (already archived, found in search,
  All mail, Sent or a label): no mark done at all. It sends plain ("Sent"), so a later failure
  or Undo can never move into the inbox a conversation that was never there.
- **Archive refused by the account:** `doAct` already raises its failure notice. The send still
  goes out.

## Files to change

- `src-tauri/src/types.rs`: `OutboxItemView.scheduled_for`.
- `src-tauri/src/compose/send.rs`: fill it in `view()`.
- `src-tauri/src/compose/tests.rs`: `outbox_list` reports `scheduledFor` for a send-later row and
  null for an undo-window row.
- `src-tauri/src/settings/registry.rs`: new doc for `compose.sendAndMarkDone`.
- `src/features/snooze/api.ts`: `OutboxItemM4.scheduledFor?: number | null`.
- `src/features/scheduled/model.ts`: the new `sectionOf`. Also update `canReschedule` and
  `canEdit`, because held rows no longer show.
- `src/features/scheduled/ScheduledView.tsx`: header comment and empty text.
- `src/features/scheduled/scheduled.test.ts`:
  - a plain held or sent row has no section;
  - a scheduled row that was sent is in "Sent";
  - a failed plain send is in "Needs you".
- `src/features/composer/Composer.tsx`:
  - remove the checkbox;
  - the split Send button;
  - `composer.sendAlt`;
  - `send({ done })`;
  - the picker's ⌘⇧↵;
  - update `COMPOSER_COMMANDS`.
- `src/features/composer/composer.css`: split-button styles (tokens only).
- `src/features/composer/sendController.ts`:
  - `doneAction` on `Live`;
  - `restoreDone`;
  - remove `onReleased` / `archiveThread`;
  - `undoSendAndDone`;
  - the toast text.
- `src/features/composer/sendflow.test.ts`:
  - releasing a send calls nothing;
  - a failure calls `restoreDone` once;
  - an auto-retry does not;
  - undo returns the link.
- `src/app/Shell.tsx`:
  - `onSend` runs the archive through `doAct`;
  - delete `markDone`;
  - the Z branch for linked sends;
  - `restoreDone` (compensating move to Inbox);
  - the `focusDecision` option on `doAct`.
- `src/lib/keys.ts`: `composer.sendAlt` (mod+shift+enter) and the new `composer.send` title.
- `src/features/settings/sections/Compose.tsx`: row tip.
- `src/lib/mock.ts`:
  - `outbox_list` returns `scheduledFor`;
  - a `__peregrineMock.failSend(outboxId)` hook to fail a released send, for e2e.
- `tests/e2e-shortcuts/annotations.mjs`: `composer.sendAlt` (composer only; does nothing in
  list / thread / typing). Also update the `composer.send` expectation text.
- `tests/e2e-shortcuts/inventory.json`: regenerate with `node tests/e2e-shortcuts/inventory.mjs`.
- `CHANGELOG.md`: a `## Unreleased` section at the top.
- `src-tauri/src/native/menu.json`: only if Send is listed there (currently it isn't; check).

## E2E cases (Chromium and WebKit; every wait goes through `app.until`, never a fixed sleep)

New tests in `cases/compose.mjs`:

1. **⌘↵ on a reply, setting on.** The conversation leaves the inbox at once and the next one
   opens. Wait past the undo window and the reading view is unchanged: no jump to the list.
   Covers `composer.send@composer`.
2. **⌘⇧↵ on a reply, setting on.** It sends and you stay on the conversation, which is still in
   the inbox after the window. Covers `composer.sendAlt@composer`.
3. **Setting off.** ⌘↵ stays, and ⌘⇧↵ sends and moves on.
4. **Z right after ⌘↵ (done).** The draft reopens, the conversation is back in the list and open
   again, and `send_undo` is called once.
5. **Z after the window.** The conversation comes back and nothing is unsent.
6. **A failure after the window** (`failSend`). The conversation is back in the inbox, a danger
   toast with "Open draft" shows, and the view does not move.
7. **Reply opened from the list, ⌘↵.** The cursor moves to the next row and no conversation opens.
8. **Last row in a split, ⌘↵.** It lands where E would.
9. **⌘⇧↵ does nothing** in the list, a conversation, or the search field. Covers
   `composer.sendAlt@list/thread/typing`.
10. **New mail.** ⌘⇧↵ sends like ⌘↵.

New tests elsewhere:

- **`cases/focus.mjs`:** ⌘↵ (done) in a focus walk advances once ("N left" drops by exactly 1),
  and Z steps back.
- **`cases/compose-safety.mjs`:**
  - Plain ⌘↵ sends never appear in Scheduled (G O after a send: "Nothing scheduled.").
  - A Send-later row appears there.
- **`cases/tooltips.mjs`:** the two Send halves show ⌘↵ and ⌘⇧↵ in their tips.

Updated tests:

- `compose-safety.mjs:425` "Clicking composer chrome (Mark done, …)": drop Mark done.
- `compose-safety.mjs:583` "⌥Tab … Tab steps to Mark done and Attach, Space unticks Mark done":
  Tab now steps to Attach. Replace the untick step with "⌘⇧↵ from the body sends without done".
- `compose.mjs:515` (⌘↵ on a reply): assert the done/advance behaviour.

## CHANGELOG (`## Unreleased`, no version bump)

```
### Improved
- ⌘↵ on a reply sends it and marks the conversation done right away, moving you to the next one like E. ⌘⇧↵ just sends and keeps you where you are. Settings → Compose → Send and mark done swaps the two. The "Mark done after sending" checkbox is gone; the Send button shows both keys. (#N)
- Z right after sending takes the message back and brings the conversation back too. (#N)

### Fixed
- Scheduled now lists only mail you scheduled. Messages in their few-second undo window, and messages you already sent, no longer show up there. (#N)
- Peregrine no longer jumps back to the list a few seconds after you send a reply while you're still reading the conversation. (#N)
- If a send fails after the undo window, the conversation goes back to your inbox, with the error shown. (#N)
```

## Review fixes (after the first implementation)

- **Mark done only for the inbox.** `Shell.doneEligible`: a row listed in an inbox-like view or
  in Snoozed / Think later, or a row whose `categoryIds` include its account's inbox. A row with
  no categories (built from an open conversation) is not marked done.
- **Tracked from the keypress.** `sendDraft` registers the send ("pending") before
  `prepare()` / `draftSend` resolve. `latestHeldSend()` returns pending sends too (its `id` is the
  outbox id once known). Z / Undo on a pending send is queued and runs when the id arrives, so Z
  in those few ms takes back the send and its mark done together, never the mark done alone.
- **Undo restores only after the unsend worked.** `undoSendAndDone` awaits `send_undo`; on
  "Too late to undo" the conversation stays done and the link stays (a later failure still puts
  it back).
- **Unlinking.** When Z undoes a send's mark done on its own (the general `triage.undo()` path),
  `unlinkDone(action)` drops the link: that send's later Undo or failure leaves the
  conversation alone.
- **Compensating restore drops the original from the undo history** (`overlay.dropUndo`), so a
  later Z never "undoes" an archive that was already put right.
- **Failures never move the focus walk.** `restoreDone` with `reopen: false` calls
  `focusStore.undecide(ids, { stay: true })`: the conversation becomes undecided and waits with
  the skipped ones (K or the end card reaches it); the walk stays where it is.
- **Z order.** A plain held send is undone by Z when it is newer than the newest record left in
  the undo history (`overlay.newestAt`), not `lastTriageAt` (which Z does not wind back).
- **Cancelled from elsewhere.** A scheduled send-and-done cancelled from Scheduled (⌫, Edit)
  puts the conversation back (quietly). The controller's own `send_undo` is not mistaken for it.
- **Not persisted.** The link lives in memory: quit the app inside the window, or have a
  scheduled send-and-done fail after a restart, and the conversation stays done; the failure is
  still shown under Needs you.
- **Held rows moved by Reschedule.** `outbox_reschedule` now makes a held row `scheduled` with
  `scheduled_for` set. Rows moved by an older build (still `held`, `sendAt` far past any undo
  window) are listed as Scheduled by `isMovedHeld`.
- **Copy.** The palette and the shortcut sheet show the resolved meaning of ⌘↵ / ⌘⇧↵ ("Send and
  mark done" / "Send", swapped by the setting); the Send tooltip names the actual undo window.
