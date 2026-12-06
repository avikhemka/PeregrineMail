# Focus mode and Think later

Status: built on branch `worktree-agent-a5048114a824354a2` (unreleased). Owner request, 5 Dec 2026:
"I love the idea of a lock-in mode… a lot of emails are things that I don't have answers to
immediately, so I need to think for a while." Goal: inbox zero, without ever bulk-archiving or
bulk-moving the backlog.

Contents: 1 What the data says · 2 Three designs · 3 Judgement · 4 Focus mode · 5 Think later ·
6 Order · 7 Keys · 8 Backend contract · 9 Speed · 10 Tests · 11 Left out.

---

## 1. What the data says (90 days of the owner's mail)

- ~2,200 inbox conversations, 1,700 older than 90 days, 930 unread.
- Approvals, requests, invoices and reports dominate; the top 20 senders are 54 % of the mail.
- He replied to 141 of 1,507 person threads (9 %). Most mail needs a decision, not a reply.
- Some mail needs thought before an answer exists. Today it stays in the inbox, unread or
  re-read, and blocks inbox zero.

So the product has to (a) make each decision one key, (b) put the few conversations that need
him in front of the many that don't, and (c) give "I need to think about this" a home that is
neither the inbox nor a snooze with a made-up wake time. Nothing may be moved in bulk.

## 2. Three designs

### Design A: a lock-in layer over the reader

Focus is a mode of the shell, not a new screen. `G F` snapshots an ordered queue of the current
view (Inbox, a split, an inbox mailbox, a label or folder of the user's, or Think later) from Rust, hides the sidebar and the
list, and opens the first conversation in the normal reader (summary card and "Action for you"
included). A thin bar on top says how many are left and why this one is here; a key strip at the
bottom lists the decisions. Every decision is the key it already is (`E`, `R`/`↵`, `H`), plus `T`
for Think later; each one opens the next conversation from the prefetch cache. `J`/`K` skip and
go back, `Z` undoes the last decision and returns to it, `Esc` leaves.

Think later is a list in the app DB (the reminders machinery: `Workflow`, its scheduler pass,
its inbox pins). A parked conversation stays in the server inbox (nothing moves, the phone still
shows it) and Peregrine's own inbox views leave it out. It has its own view (`G L`), a count in
the sidebar, optional "bring back at…" time (`⌥T`), and it comes back on its own when someone
replies.

### Design B: a card deck

A separate full-screen component shows one compact card per conversation (sender, subject,
summary, Action for you, three-line excerpt) with its own key handlers; `↵` expands the card into
the full reader. Think later is a local tag that keeps the conversation in the inbox, marked.

### Design C: the smart list

No mode. The inbox gets a "Smart" sort (people first), E auto-opens the next row, and Think later
is a server label (`Peregrine/Think later`) that the conversation is moved to, like Snooze's
folder, so it leaves the inbox everywhere.

## 3. Judgement

Scores 1–10: (a) value for the owner's real backlog · (b) keyboard flow · (c) speed / risk to
the 50 ms budgets · (d) safety (nothing lost, nothing moved) · (e) generality · (f) cost to
build and keep green.

| Design | a | b | c | d | e | f | Total | Verdict |
|---|---|---|---|---|---|---|---|---|
| A Lock-in layer | 9 | 9 | 8 | 9 | 9 | 7 | **51** | Reuses the reader, keymap, triage, undo, composer, summary card and answer chips untouched; decisions are the keys he already knows. The cost is integration in `Shell.tsx` and one more filter in the inbox snapshot path. |
| B Card deck | 7 | 8 | 9 | 8 | 8 | 4 | 44 | Fast for automated mail, but a second reader duplicates triage, undo, snooze, compose and chips (every one of them needs its own e2e cells), and mail that needs thought is exactly the mail a card can't hold. A tag that keeps the item in the inbox never gets him to zero. |
| C Smart list | 5 | 6 | 6 | 6 | 8 | 8 | 39 | Cheapest, but no distraction-free surface, re-sorting the list breaks NAV-2 cursor stability and the B1 first-page fast path, and a server move to a label is the bulk-move-shaped behaviour he refused (his phone inbox changes too). |

**Chosen: A**, with two things taken from the others: from B, the "why this one" line (the order
signals shown, not hidden); from C, the order itself is computed in Rust over the whole view,
never by the UI over loaded pages.

Hard questions asked of A, and the answers built in:

- *"Hidden from the inbox" is how mail gets lost.* The pile has a sidebar count; a reply from
  anyone else brings a conversation back at once (like a snooze's SNZ-4), a chosen time brings
  it back gently (top of the inbox, no notification), and it never leaves the server inbox.
  Archiving it anywhere (Peregrine, phone, web) takes it off the pile.
- *Inbox counts would disagree with the list.* The sidebar's Inbox badge subtracts unread
  parked conversations; split counts and the list come from the same filtered snapshot.
- *Order computed per call is slow on 31k rows.* One pass over cached split features plus one
  indexed query, cached per view for a minute; paging reuses it (`focus.queue` bench).
- *A mode inside the shell fights the shell's own keys.* Focus never adds a second handler for a
  key that already has one; it changes what `move` and "after a removal" mean while active.

## 4. Focus mode

- **Enter**: `G F` (or ⌘K "Focus mode") in Inbox, a split, one account's inbox, a label or
  folder of the user's, or Think later. Search results, Starred, Drafts, Reminders, Scheduled,
  All mail, Sent, Trash and Spam say "Focus works on Inbox, a split, a mailbox or Think later".
  `/` (search) and `G O` (Scheduled) leave focus, like any other view change. The current view is the queue's source; with splits on,
  the current split.
- **Screen**: sidebar and list hidden. Top bar: "Focus · Inbox", **N left** (undecided,
  including the current one and any skipped), a progress rule, the position's "why" chips
  ("Person · To you · Waiting on you · You've written to them", or "Automated · Cc"), and
  Esc. Below it, the normal conversation reader: the summary card with "Action for you" when a
  summary is cached (automatic or by hand), answer chips once they ship. Bottom strip: `R` Reply
  · `E` Done · `H` Remind me · `T` Think later · `J` Skip · `Esc` Exit (keys as bound, remaps
  included; each is a button with `data-cmd`).
- **Decisions** (each opens the next conversation; none needs a second key):

  | Key | Decision | Counted as |
  |---|---|---|
  | `R` / `↵` / `F` | reply / reply all / forward; the next opens when the reply is sent (the send's own "mark done" setting decides whether it also leaves the inbox) | replied |
  | `E` | mark done | done |
  | `H` | Remind me (picker; docs/remind-me.md) | snoozed (shown as "reminders set") |
  | `T` | Think later | thinking |
  | `#`, `!`, `L` (move), `M` | trash / spam / move / mute | done |
  | `J` / `↓` | skip: stays where it is, still counted as left | skipped |
  | `K` / `↑` | back to the previous undecided one | — |
  | `Z` | undo the last decision and go back to it | — |
  | `Esc` | leave focus; the list comes back on the last conversation | — |

  `S`, `U`, `⇧S` (summary), `⌥↑/⌥↓`, `⌘F` and every reading key work as in the reader.
- **End**: when nothing undecided is left ahead, the end card shows what was done ("12 done ·
  3 replied · 2 reminders set · 4 to think about") and, if he skipped some, "`↵` Go through the 3 you
  skipped". It links to Think later with its count. New mail that arrived meanwhile is offered
  ("2 new since you started · `↵`"), never inserted mid-walk: the queue is a snapshot.
- **Never automatic**: focus never archives, moves or marks anything on its own. Opening a
  conversation marks it read only through the existing setting, as anywhere else.

## 5. Think later

A first-class pile for mail that needs thought. Not a snooze: no default wake time, the items
stay visible in their own view, and nothing moves on the server.

- **Key `T`** everywhere a conversation is targeted (list cursor, selection, select all, open
  conversation, focus). In Inbox and splits it parks; in the Think later view it un-parks ("Back
  in your Inbox"). Elsewhere (All mail, a label, search) it parks nothing and says Think later is
  for Inbox conversations: the backend refuses a conversation with no inbox category, so nothing
  sits on the pile unseen. `Z` undoes, restoring the entries verbatim (a conversation that had
  come back is back again). A toast offers "Set a time" (`⌥T`).
- **`⌥T` Think later until…** opens the When picker ("tom 9", "next mon", presets): parks with a
  gentle resurfacing time, or changes it. In the pile the picker also offers "No time".
- **View `G L` "Think later"** (sidebar, under Starred, with a count): every parked conversation,
  newest first, as a normal list (J/K, ↵, E, R, H, X, ⌘A, focus). Rows show "Back Tue 9:00" when a
  time is set and "Back in Inbox · new reply" when it came back.
- **States**: *parked* (left out of Inbox and split views, counted in the pile) → *back*
  (resurfaced: in the inbox at the top, lifted to the resurfacing time with an inbox pin, still
  listed in the pile with a "Back" marker until he decides or presses `T` again to re-park).
  Back happens at the chosen time (gently: no notification) or at once when any message from
  someone else (a person, an approval system, an auto-reply) is new to the thread: dated after
  the thread's last received message when it was parked, so neither the local clock nor a slow
  sync can hide it. Snoozing a pile conversation takes it off the pile. Done / trash / spam / move anywhere takes it off the pile view (it is no longer in an
  inbox); an entry out of every inbox for 7 days is dropped, so `Z` and server undo still work.
- **Storage**: app DB setting key `workflow.thinkLater` (a small JSON list, like
  `workflow.returned`): no migration, never in `settings.json`, never the mail DB. Removing an
  account drops its entries.
- **Counts**: the sidebar's Inbox unread badge subtracts unread parked conversations. The Dock
  badge does not yet (see §11).

## 6. Order

`focus.order` setting: **Smart** (default), Newest first, Oldest first. Smart sorts by a score
built only from the user's own data, then newest first within equal scores:

| Signal | Weight | Source |
|---|---|---|
| From a person (not automated) | 32 | split feature cache: no `List-*` / `Precedence` header, no "X via Y" sender, at least one sender that is not a no-reply/bulk address |
| Addressed To you (not only Cc / a list) | 16 | split feature cache `direct`: someone else sent a message with one of your addresses in To |
| Waiting on you (someone else wrote last) | 8 | `Thread.lastMessageReceivedTimestamp > lastMessageSentTimestamp` |
| Asks you (AI "Action for you: Yes") | 4 | cached summary or one-line summary (only when AI made one; nothing is requested) |
| You've written to them before | 2 | READ-3 trust set: you sent mail to one of the senders |
| Unread | 1 | Thread |

So "people asking you directly and waiting on you" lead, "automated mail Cc'd to you" trails,
and each item's chips say which signals placed it. No domain, name or rule is built in; "you" is
every account address and identity. Views without split features (Starred, a mailbox outside
the inbox) still get the Thread, AI and trust signals.

## 7. Keys

New commands (keymap, rebindable, palette, shortcut sheet):

| id | Keys | Title | Where |
|---|---|---|---|
| `focus.toggle` | `g f` | Focus mode | list views above; again (or Esc) leaves |
| `thinkLater.toggle` | `t` | Think later (in Think later: back to Inbox) | list, thread, selection, select-all, split, focus, think-later |
| `thinkLater.until` | `alt+t` | Think later until… | same |
| `go.thinkLater` | `g l` | Go to Think later | anywhere a `G` key works |

Free in every context (checked against `tests/e2e-shortcuts/inventory.json`): bare `t` (⇧T is
Translate, `G T` is Sent: different chords), `⌥T`, `G F`, `G L`. Digits `1`–`4`, `0`, `←`, `→`
stay free for answer chips (docs/answer-chips.md §4).

## 8. Backend contract

Commands (all local, granted in `permissions/ui.toml`):

- `focus_queue { view, skip: string[], limit, order }` → `{ total, items: [{ row: ThreadRow,
  signals: { person, direct, waiting, ask, known, unread, score } }], version }`. `total` =
  rows of the view not in `skip`. Order cached per (view, order) for 60 s; each call re-checks
  membership against the current snapshot.
- `think_later_set { items: [{accountId, threadId}], resurfaceAt: number | null }` → entries.
  Parks (or re-parks) and sets the time.
- `think_later_remove { threadIds }`.
- `think_later_list` → `[{ accountId, threadId, addedAt, resurfaceAt, backAt, backReason,
  unread }]`, only threads still in an inbox.
- Event `thinklater:changed` (after any change, resurfacing or reply).
- View `{ kind: "role", role: "thinklater" }` through `threads_pages` / `bulk_select`.

`db::PinSource` gained `inbox_hidden()` (parked ids: left out of the unified and per-account
inbox snapshots, the B1 prefix and therefore every split) and `pile()` (the Think later view's
ids). `inbox_pins()` also lifts conversations that came back.

## 9. Speed

- Entering focus: the bar paints at once ("Lining up…"); the first conversation opens when
  `focus_queue` answers. On the 100k fixture's 31,084-thread inbox the fresh order plus the
  first 50 rows take ~20 ms p95 (`focus.queue_first`, budget 35); a later page ~6-10 ms
  (`focus.queue_page`, budget 15). The first cut took ~100 ms: 45 ms reading thread times by id,
  20 ms of AI-cache lookups and 25 ms re-checking split features. Now the split feature cache
  carries the thread times (format 2), features are taken straight from the current split
  membership, and the AI cache's few "asks" rows are read whole. The owner's 2,200-thread inbox
  is about a fourteenth of this.
- Advancing opens from the prefetch cache (the next three queue items are warmed on every move),
  the same path as `J` in the reader. `T` is optimistic: the row leaves the list (or focus
  advances) in the keypress frame; the bridge call follows. Budgets `ui.focus_decide` and
  `ui.focus_skip` (keypress → next conversation painted) run in `bench/ui`.
- No network anywhere: ordering, parking and resurfacing are local.

## 10. Tests

- Rust: order and signals, parking hides from inbox / splits / B1 prefix, the pile view, resurfacing
  by time and by reply, pruning, account removal, the 100k timing.
- Vitest: the focus session model (advance, skip, back, undo, end, counts), the Think later store
  and its projection filter, the sidebar count.
- e2e (Chromium and WebKit): every new command in every listed context, the focus decisions, Z
  returning to the decided conversation, Esc, the end card, the pile view.

## 11. Left out (and why)

- **Undo send inside focus**: `R` + `⌘↵` counts as "replied" and the walk moves on at once; `Z`
  in the undo-send window brings the draft back over the next conversation, and the walk does
  not step back. Rare, and the draft is safe.
- **NAV-7 notification for a reply in a parked thread**: the notifier may run before the reply
  brings the thread back, so that one reply can arrive without a banner (it is in the inbox at
  the top).

- **Dock badge** still counts parked unread conversations (Rust's tray count reads the engine's
  folder counters; changing it touches the notification path). Small, listed for later.
- **Focus timer / session goals** ("25 minutes", streaks): parity features with no evidence of
  value for him. Not built.
- **Auto-advance after AI chips**: answer chips are on another branch; when they land, a chip's
  draft sent from focus advances like any reply (the hook is the send, not the chip).
- **Settings**: `focus.order` is switchable from the focus bar and in Settings › Reading › Focus
  mode (registered through the settings registry, `src/features/focus/settings.tsx`).
