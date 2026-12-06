# Reading pane (three-pane layout) and ⌘B

Branch `pane-view` (from `sidebar-redo`: 0.2.15 answer chips, 0.2.16 send flow, 0.2.17 sidebar).
This document is the contract for it. Built on `pane-view` (unreleased); docs/STATUS.md has the summary.

The owner's words: "I'd like to have a pane view as well, as in a sidebar and then the list, and
then on the right pane I have the email content. That is a view that a lot of people use. I
personally might not use it but that needs to be an option." And: "Command-B is a generally
accepted collapsing sidebar shortcut."

Standing rules that shape it: speed first (every common action under 50 ms, network never on the
interaction path), keyboard first (every shortcut works in every context, e2e in Chromium and
WebKit), general mechanisms (Peregrine may be sold: nothing tuned to one mailbox), value over
parity (one option, done well, not Outlook's menu of layouts).

## 1. Decisions in one screen

| Question | Decision |
|---|---|
| Layouts offered | Two: **Single** (today, the default: list, then the conversation full width) and **Reading pane** (sidebar, list, conversation on the right). No "pane below": it halves the reading height on a laptop and nobody asked for it. |
| Where the switch lives | Settings › General › Layout › "Reading pane" (Off / On), the palette ("Turn reading pane on" / "off"), View menu, and **⌘⇧\\** (`layout.toggleReadingPane`). |
| What the pane shows | The list cursor's conversation. It follows J/K. Cached: in the keypress render. Held J: after a 90 ms quiet (no mounts per auto-repeat). |
| Two keyboard regions | **List** (the default) and **Pane** (after ↵ / O / Space or a click in the pane). Esc goes back to the list. One region is active at a time; a 2 px accent hairline on top of it says which. |
| Mark as read | In the pane: after the conversation has been **on screen for 2 s** (setting: right away, 1 s, 2 s, 5 s, or only when I open it with ↵). ↵ / a reply / an answer chip mark it at once. Moving on before the time leaves it unread. |
| Narrow window | Below 780 px of main area the layout falls back to Single, live, with 16 px hysteresis. The setting is unchanged; widen the window and the pane comes back. |
| Focus mode | Unchanged: the walk takes the whole window (sidebar, list and pane hidden). Leaving it lands on the list with the pane on the last conversation. |
| ⌘B | Toggles the sidebar everywhere except text fields and the composer, where it stays bold (body) or does nothing (other fields). ⌘\\ stays as an alias. |

## 2. The core state change (the one architectural idea)

Today `openId` in `src/app/Shell.tsx` (61 uses) means two things at once: "this conversation is on
screen" and "the conversation owns the keyboard, the list is hidden". Every thread-context gate
(`listKeys && !openId`, `targetRows`, `nav.back`, `select.*`, `compose.replyAll`, mark-read-on-open,
ThreadView `keysActive`) keys on it.

Split it without touching those 61 sites' meaning:

- `openId` keeps its meaning: **the conversation owns the keyboard** (thread context). In Single
  layout nothing changes. In Pane layout `openId` is set only while the **pane region** is active.
- New `paneId: string | null`: the conversation **rendered** in the pane. In Pane layout it is
  `openId ?? followedCursorId` (§4). In Single layout it is unused (`openId` renders, as today).
- New derived `pane: boolean` = setting on && fits (§8) && !focusOn && the view has conversation
  rows (not the Scheduled panel).

Render: `main-body hidden={(!!openId && !pane) || focusOn}`; ThreadView renders
`threadId={openId ?? (pane ? paneId : null)}` with a new `keyScope` prop (§5). Because `openId`
still means "thread context", `targetRows()` is already right: pane region → the pane's
conversation; list region → the selection, else the cursor row. `nav.back`'s
`if (openId) return setOpenId(null)` already does "Esc returns to the list"; the pane keeps showing
`paneId` because the cursor is on that row.

A pure module `src/features/thread/paneFollow.ts` owns the follow decision (§4) so it can be unit
tested without React. Layout fit lives in `src/features/settings/layout.ts` next to the rail's
`narrow` logic.

## 3. Layout

```
┌──────────┬──────────────────────┬┬───────────────────────────────────┐
│ sidebar  │ main-bar (title, N)  ││ pane head (subject, actions)      │
│ 236 / 78 │──────────────────────││───────────────────────────────────│
│          │ list (rows, 2-line)  ││ conversation (ThreadView)         │
│          │                      ││   summary card, chips, messages   │
│          │                      ││                                   │
│          │                      ││   [composer docks here]           │
└──────────┴──────────────────────┴┴───────────────────────────────────┘
             --pane-list-w           ^ divider (1 px rule, 8 px hit area)
```

- `.main.main--pane` becomes a grid: `grid-template-columns: var(--pane-list-w) minmax(480px, 1fr)`,
  the divider absolutely positioned on the boundary (no column of its own, so a drag never reflows
  three tracks). `.main-bar` spans the list column only; the pane has its own 54 px head on the same
  baseline. Both heads are `data-tauri-drag-region`.
- **List rows in the pane layout** are three lines (sender and time / subject / snippet or AI line),
  `ROW_H_PANE = 76` (ThreadList takes `rowHeight`; `virtual.ts` is already height-agnostic). Row
  actions on hover stay; glyphs move to line 1. A container query on the list column (`container:
  list`) switches row CSS; no JS measures text.
- **Width:** default 380 px, clamp 300 .. (main width − 480). Remembered in `layout.paneListWidth`
  (§9). `--row-h` (76 px) is set as an inline style on `<main>` while the pane is on. The window shrinking eats the list down to 300 first, then falls back (§8).
- **Divider:** `role="separator"`, `aria-orientation="vertical"`, `aria-valuenow/min/max`,
  focusable by Tab only (never by J/K), ←/→ move it 16 px, ⇧←/⇧→ 64 px; double-click resets to 380.
  Esc lets go of it (blur: the list keys work again). Arrow presses save the width once they stop
  (300 ms). `aria-valuenow/max` are written with the CSS variable (drag, arrows, window resize).
  Tooltip `data-tip="Drag to resize · double-click to reset"` (never `title=`). Pointer drag writes
  `--pane-list-w` in a rAF (no React render, no iframe re-measure per frame); on pointerup it
  saves the setting once and ThreadView's B6 height cache re-measures at the new width bucket.
- **Composer:** docks inside the pane (`position: absolute` relative to `.pane`), width
  `min(780px, pane − 2·s4)`. Every composer (reply, forward, new, a resumed draft) docks there, so
  the list stays visible and clickable. Single layout: unchanged.
- **Pane head:** the existing ThreadActions at the main bar's height (the subject and account
  dot stay in the conversation's own header below it and scroll with it, as in Single). The
  "← Inbox" back button is hidden (Esc is the way back; the list is right there), and so are the
  J / K caps while the list has the keyboard (there they move the list cursor, which the list shows).
- **Search in the list column:** the field takes the room (at least 120 px at the 300 px list
  minimum); the ⌘K hint and the Esc cap step aside, the result count shrinks with an ellipsis,
  and under 460 px "Search server" is its ⌘↵ key alone (tooltip names it). The "N selected" badge
  is not drawn in the bar: the selection card in the pane says it.
- **Reminders (G H) in the list column:** three-line rows like the mail rows (sender, kind and due
  time / subject / snippet) at `ROW_H_PANE`.
- **Composer footer:** a container query on the composer keeps it one line when docked at pane
  width: under 700 px the send buttons drop their key caps (tooltips keep them); under 600 px
  Later and Remind me show their icons only (the words stay for screen readers); Discard never
  shrinks.
- **Focus hairline:** the active region gets a 2 px `--accent` top rule (list: under the main-bar;
  pane: under its head). Calm, no focus rings, no colour wash. It is what tells you whether J moves
  the cursor or reads.

### 3.1 Pane states

| State | Pane shows |
|---|---|
| Cursor on a conversation | ThreadView: summary card, chips, messages (B6: the previous stays until the next is ready; stale for over 150 ms → `aria-busy`, body at 60 % opacity). |
| View empty (inbox zero, empty label, no results) | The Peregrine mark, faint, centred, no text: the list's empty state already speaks, and the pane must not compete with it (an inbox-zero moment belongs to the list's empty state, one place). |
| First page still loading | Blank surface (no skeleton flash: the list's skeleton covers it). |
| Rows checked (X, ⇧J/⇧K, ⌘A) | A selection card: "3 conversations selected" (or "All 2,051 in Inbox") and the keys that act on them (E done, H remind me, T think later, S star, U unread, L move, M mute, # trash, Esc clear), each a button with `data-cmd`. |
| Cursor on a server-only search row (`row.server`) | The row's sender and subject, and "Not downloaded yet · ↵ downloads and opens it". The pane never downloads on a cursor move (network off the interaction path, and no read receipts to remote images by accident). |
| Load error | ThreadView's existing error and retry. |
| Drafts view | The draft's conversation (or the lone draft). ↵ resumes the draft in the composer, docked in the pane, as today's CMP-7. |

## 4. Following the cursor

`paneFollow.ts` decides, per cursor change in the list region, when `paneId` becomes the cursor
row:

1. **Cached and not an auto-repeat** (`peekThread(id)` hit, `keymap.currentPressRepeat` false, or a
   click): switch in the same render as the cursor. This is the common case: Q4 already warms the
   cursor ±3 in the direction of travel, so J then paints from the cache inside `ui.key_j_list`.
2. **Auto-repeat (held J/K)**: trailing 90 ms after the last move. A 30 Hz key repeat must not mount
   iframes 30 times a second; the list moves at full speed, the pane lands once you let go.
3. **Not cached**: the fetch starts at once (warmAround already does), the pane switches when it
   lands (B6). No timer adds to it.
4. **Search results arriving keystroke by keystroke** (`searchSettling`): the pane follows only once
   results are quiet for `SEARCH_WARM_QUIET_MS`, the same rule as the warm-up.

Any key that acts on the **pane's** conversation (§5.2: reply, chips, ⇧S, message keys, ⌘F…)
first **flushes** a pending follow, so it acts on the highlighted row, never on a stale pane. Triage
keys (E, H, T, #, S, U, L, M, !) act on the cursor row by `targetRows()` and need no flush.

After an action removes the cursor row (NAV-2 `selectionAfterRemoval`), the cursor moves and the
pane follows by rule 1 (the next row is warm). Z restores the row and the cursor; the pane follows.

## 5. Keyboard

Two regions in the Pane layout. Single layout: exactly today.

### 5.1 List region (default; `openId === null`, pane on)

| Key | Does |
|---|---|
| J / ↓, K / ↑ | Move the cursor; the pane follows (§4). |
| ↵, Space, **O** | Focus the pane (sets `openId` = the cursor row; marks read at once if mark-as-read is on). `o` is added to `thread.open`'s keys: in Single layout O then opens a conversation from the list (it was inert there), and in a conversation `thread.open` declines so O still collapses / expands a message. |
| Esc | Today's chain: clear the selection, else close search. Never hides the pane. |
| X, ⇧J/⇧K, ⇧↓/⇧↑, ⌘A | Selection, as today; the pane shows the selection card. |
| E # U S ! L M H T ⌥T Z | On the selection, else the cursor row, as today. The pane follows the move. |
| R, F | Reply / forward to the pane's conversation (flush first); the composer docks in the pane and focus goes into it. ↵ is *not* Reply all here (it focuses the pane); in the pane region it is. |
| N / ⌥↓, P / ⌥↑, ⌘↓, ⌘↑, ⇧O | Message navigation in the pane (flush first). They do not clash with list keys, so you can read without leaving the list. |
| ⇧S, ⇧T, ⇧I, ⇧U-style reading keys | Act on the pane's conversation (flush first). |
| 1–4, 0, ← / → (answer chips) | Act on the pane's chip row when it is on screen (flush first); picking a chip opens the composer in the pane and moves focus there. |
| ⌘F | Find in the pane's conversation (a conversation is on screen, so the thread rule applies); `/` searches mail. |
| G-sequences, ⌘K, ?, C, ⌘N, ⌘, | As today. |
| ⌘⇧\\ | Reading pane off (and on). |

### 5.2 Pane region (`openId` set, pane on)

Exactly today's thread context, with two differences:

- **Esc** returns to the list region (cursor on the same row, pane unchanged). It does not leave
  anything. Layers above still close first (composer, find bar, summary card, AI bar, pickers): their
  handlers are newer, as today.
- **J / K** move to the next / previous conversation as in an open thread today, and the list
  cursor moves with them (it is the same `sel`), immediately (an explicit read: no debounce, marked
  read on shown per `reading.markReadOnOpen`).

Space pages the conversation down (or Quick Look), O / ⇧O toggle messages, ↵ is Reply all, X and
selection keys are inert (as in a conversation today).

### 5.3 Mouse

- Click a row: cursor there, pane shows it now (no debounce), **region stays List** (so J/K keep
  moving the cursor). Double-click a row (not its buttons or checkbox): focus the pane. A
  double-click anywhere else in the list column (the title bar, a split tab) does nothing.
- Click anywhere in the pane (not a link, not a control that keeps focus): region becomes Pane.
  That includes a click in a message body: the frame's focus hand-back (MailFrame
  `installFrameFocus`, `pg:frame-picked`) tells the pane.
- Click in the list area: region becomes List.

### 5.4 ThreadView `keyScope`

`keysActive?: boolean` becomes `keyScope?: "full" | "preview" | "none"` (`true` → `"full"`,
`false` → `"none"`, kept as an alias during the change):

- `"full"`: today's behaviour (pane region, or Single layout).
- `"preview"` (list region): every ThreadView command except `thread.pageDown`,
  `attachment.quicklook` (Space) and `thread.toggleMessage` (O) — those belong to the list there.
  Chip keys (`chipKeys.ts`) and the summary card follow the same scope.
- `"none"`: a shell modal owns the screen.

### 5.5 ⌘B and ⌘\\ (sidebar)

`layout.toggleSidebar` keys become `["mod+b", "mod+backslash"]` (⌘B first, so tooltips, the
palette, the menu title and the shortcut sheet show ⌘B).

| Where focus is | ⌘B | ⌘\\ |
|---|---|---|
| List, conversation, pane, sidebar, a mail frame (focus is reclaimed to the app) | Toggle sidebar | Toggle sidebar |
| Composer body (contenteditable) | **Bold** (Editor.tsx, already) | Clear formatting (already) |
| Composer To / Cc / Subject / buttons / AI bar | Nothing (the composer root stops propagation, already) | Nothing |
| Any other text field (search, palette input, find bar, Settings fields, When picker) | Nothing (keyboard.ts skips editable targets, already) | Nothing |
| Settings, palette, sheet, pickers open | Nothing (`keysEnabled={!modal}`, already) | Nothing |
| Focus mode | **Nothing** (new: the sidebar is hidden, so a toggle would change something you can't see) | Nothing |
| Window narrower than 860 px | Toast "The window is too narrow for the full sidebar" (already) | Same |

Native menu: `menu.json` View › Toggle Sidebar `keys: ["mod+b", "mod+backslash"]`; **`mod+b` is
added to `WEBVIEW_CHORDS`** in `src-tauri/src/native/menu.rs` and the mirror list in
`tests/e2e-shortcuts/inventory.mjs`. A native ⌘B key equivalent would fire before the webview and
steal bold from the composer; without one the menu title carries the hint ("Toggle Sidebar (⌘B)").
New View item after it: `{ "command": "layout.toggleReadingPane", "title": "Reading Pane", "keys":
["mod+shift+backslash"] }` (no accelerator: `accelerator()` has no mapping for `\`, so it is a title
hint, like ⌘\\ today).

The sidebar's brand button keeps `data-cmd="layout.toggleSidebar"`, so its tooltip reads "Collapse
sidebar ⌘B ⌘\\" with no other change; the sheet's composer rows gain "⌘B · Bold (in the composer
body; elsewhere it toggles the sidebar)".

### 5.6 New and changed commands

| Id | Keys | Group | Notes |
|---|---|---|---|
| `layout.toggleReadingPane` | `mod+shift+backslash` | General | Palette title follows state: "Turn reading pane on" / "Turn reading pane off". Inert under modals, in the composer, in focus mode. Too narrow: turns the setting on and toasts "The reading pane shows when the window is wider". |
| `layout.toggleSidebar` | `mod+b`, `mod+backslash` | General | Was `mod+backslash` only. |
| `thread.open` | `enter`, `space`, `o` | Navigate | `o` added (§5.1). |

Clash check against `tests/e2e-shortcuts/inventory.json`: `mod+b` is bound only to the composer's
local `composer.bold`; `mod+shift+backslash` and list-context `o` are free. ⌘⇧\\ in the composer body
is not handled by Editor (it checks `!shift`), so the composer root swallows it: inert, as wanted.

## 6. Mark as read in the pane

`reading.markReadOnOpen` (existing, default on) stays the master switch. New
`reading.paneMarkReadAfter: number | null` (seconds; default 2; allowed 0, 1, 2, 5, null).

- **List region preview:** when ThreadView reports `onShown(id)` for a pane conversation, start a
  timer of `paneMarkReadAfter` s (0: at once). Mark read (same quiet, non-undoable
  `setUnread(false)` as P1) when it fires, if the pane still shows `id`, the window is visible
  (`document.visibilityState === "visible"` and focused; the timer pauses while hidden), and the user
  has not pressed U on it during this showing. `null`: never from preview.
- **Pane region, a reply / chip / forward, Enter:** at once (today's P1 rule). Moving into the pane
  by any route (↵ / O / Space, a click in the pane or a message, ↵ in Reminders) marks the
  conversation already on screen once, in one place (Shell's region effect), since ThreadView
  reports no new `onShown` for it.
- **Typing a search:** while the caret is in the search field the dwell keeps waiting (the top
  hit only previews); once the field is left (↵, a click) it runs its full delay.
- Moving the cursor, an action removing the row, a layout switch or a modal opening cancels a pending
  timer. Prefetches and rows skipped past are never marked (unchanged).
- Rationale: Gmail and Outlook both offer a delay because previewing is not reading. 2 s is long
  enough that J-skimming a backlog leaves things unread, short enough that actually reading marks
  it. It is general (no per-user tuning) and the owner, who uses Single, is unaffected.

Settings › Reading: under "Mark as read when opened", a child row "In the reading pane" (select:
Right away / After 1 second / After 2 seconds / After 5 seconds / Only when I open it ↵), tip "When a
conversation shown beside the list counts as read."

## 7. Every other feature in the pane layout

| Feature | Behaviour |
|---|---|
| Triage, Z, NAV-2 | §4: on the cursor (list) or the pane (pane region); the cursor moves past removed rows and the pane follows. |
| Selection, ⌘A | List region only; the pane shows the selection card (§3.1). Selecting does not change `paneId` until the selection is cleared. |
| Focus mode (G F) | Full window, as today (`shell--focus` hides sidebar, list and pane). Exit restores Pane layout, list region, cursor on the last conversation if listed. |
| Answer chips, summary card | Rendered in the pane by ThreadView (unchanged code); keys per §5.1 / §5.4. A chip draft opens the composer in the pane. |
| Composer | Docks in the pane (§3). It belongs to its own thread: moving the cursor (mouse) while a reply is open keeps the composer and its "Re: …" context line; send-and-mark-done marks *its* thread (`req.threadId`, already). One composer at a time (unchanged). |
| Find in conversation | The find bar sits at the top of the pane; Esc closes it, the next Esc goes to the list. |
| Message navigation | Inside the pane's scroller (ThreadView's own), from either region (§5.1). |
| Think later (T, ⌥T, G L) | As triage; G L is a list view like any other. |
| Search (/) | Results in the list; the pane follows once results settle (§4.4); server-only rows never auto-download (§3.1). Esc in the list region closes search and restores the cursor (existing `savedSel`). |
| Reminders (G H) | SnoozedView's own cursor drives `paneId` through its existing `onOpen` callback (preview mode, same follow and mark-read rules); ↵ focuses the pane. |
| Scheduled (G O) | Single layout (sends, not conversations). |
| Drafts (G D) | §3.1. |
| Notifications / `peregrine://open` | Opens the conversation: cursor to its row if listed, pane region. If not listed, it shows in the pane with the list cursor unchanged. |
| Splits (Tab) | Switching split resets the cursor to row 0; the pane follows. |

## 8. Narrow windows

`paneFits` from a `ResizeObserver` on `.main` (not a media query: the sidebar is 236 or 78 px).
Fits when main width ≥ 300 (list min) + 480 (pane min) = **780 px**; once on, it falls back below
**764 px** (16 px hysteresis, no flapping while dragging the window edge).

- Fallback with the list region active: Single layout, list full width, `paneId` dropped.
- Fallback with the pane region active: Single layout with that conversation open (`openId` kept).
- Widening: the pane comes back on the cursor row, list region if no conversation was open.
- The setting is never changed by a resize. The Settings row's tip says "Narrow windows show one
  column."

## 9. Settings (registry: `src/features/settings/schema.ts` and `src-tauri/src/settings/registry.rs`)

| Key | Type / default | Where |
|---|---|---|
| `layout.readingPane` | `"off" \| "right"`, `"off"` | General › Layout, next to "Collapse sidebar". Segmented Off / On. Palette entry. Cached in localStorage like `pg.sidebar` so `main.tsx` paints the right layout before settings load (no single-then-pane flash). |
| `layout.paneListWidth` | integer 300..1200, `380` | Not a Settings row (the divider is the control); double-click resets. |
| `reading.paneMarkReadAfter` | `0 \| 1 \| 2 \| 5 \| null`, `2` | Reading, child of "Mark as read when opened". |

Both validators (TS and Rust) and the registry parity test get the three keys. `settings.json`
version is unchanged (new keys default in).

## 10. Speed

Hot paths and budgets (add to `bench/budgets.json` `ui`, drive from `bench/ui/run.mjs` with the
pane on via the mock's settings seed):

| Budget | Stat / max | Measures |
|---|---|---|
| `ui.pane_follow_j` | p95 50 ms | J in the list region, next row warm → cursor moved and the pane painted with that conversation (keydown → post-paint, `__pgKeyTimings` plus a `__pgPaneShown` mark). Same bar as `ui.open_cached_thread_j`. |
| `ui.pane_follow_to_stable` | p95 100 ms | The same to every open body's iframe at final height (as `ui.thread_open_to_stable`). |
| `ui.pane_hold_j` | value 2 (mounts) | 20 auto-repeat J at 33 ms: ThreadView switches ≤ 2 (the 90 ms trailing rule), and `ui.key_j_list` still holds for each move. |
| `ui.key_e_done_pane` | p95 50 ms | E in the list region → row gone, cursor on the next, pane painted with it. |
| `ui.pane_focus_enter` | p95 16 ms | ↵ → region switched (class change only; no ThreadView remount). |
| `ui.pane_divider_frame` | p95 4 ms | Per pointermove frame during a drag (CSS variable write only). |

Headroom: measured numbers go in the `why`, maxima stay at the PRD bar (CI runners report only, as
today). Prefetch: unchanged Q4 warm (cursor, 3 ahead, 1 behind), plus the pane's neighbour
pre-render (`neighbours`) which ThreadView already does. No new backend calls; no network on any of
these paths.

## 11. Tests

**Unit (vitest)**
- `paneFollow.test.ts`: cached → immediate; repeat → trailing 90 ms; uncached → on land; search
  settling; flush; cancel on layout switch.
- Mark-read dwell with fake timers: fires at N s; cancelled by move, U, hidden window, modal; `null`
  never; `0` at once; pane region at once.
- `layout.test.ts`: fit threshold and hysteresis; fallback keeps `openId` in pane region.
- Settings: schema validation and Rust registry parity for the three keys; General and Reading rows
  render; palette title flips.
- `keys.test.ts`: `layout.toggleSidebar` keys, `thread.open` includes `o`, no new clash.
- Menu: `menu.rs` tests (`mod+b` in WEBVIEW_CHORDS, no accel on Toggle Sidebar, Reading Pane item).

**e2e (`tests/e2e-shortcuts`, Chromium and WebKit)**
- New contexts in `annotations.mjs`: `pane-list` (pane on, list region), `pane` (pane region),
  `pane-selection`, `pane-narrow` (pane on, window below 764 px: behaves as `list` / `thread`).
  The mock enables the pane with a URL flag (`?pane=right`), like `?splits`.
- Every command gets works / inert for the new contexts; regenerate with
  `node tests/e2e-shortcuts/inventory.mjs`.
- Cases: J/K follow (wait for `[data-pane-id]` to equal the cursor row's id, no fixed sleeps);
  held J lands once; ↵ / O / Space focus the pane and Esc returns; E/H/T/S/U/Z on the cursor update
  list and pane; R / chips reply in the pane; ⌥↓/⌥↑, N/P, ⇧O, ⌘F from both regions; X/⌘A selection
  card; ⌘B toggles the sidebar from list, pane and a message frame, is bold in the composer body,
  inert in To / Subject / search / palette / Settings and focus mode; ⌘\\ alias; ⌘⇧\\ toggles the
  layout; divider ←/→ and double-click; narrow fallback both ways; focus mode from the pane layout
  and back.
- Mark-read: preview for less than the delay stays unread; past it, read (wait on the row's unread
  class, the delay shortened through the setting to 1 s in the test).

## 12. Build order

1. Settings keys (TS + Rust), localStorage cache, `paneFits`, the grid and divider (no keys yet).
2. `paneId` / `keyScope` split in Shell and ThreadView; list region follow (`paneFollow.ts`); empty
   and selection states.
3. Keys: regions, `o`, Esc, flush; ⌘B / ⌘⇧\\; menu and WEBVIEW_CHORDS; sheet and tooltips.
4. Mark-read dwell.
5. Composer docking, find bar, chips and summary in the pane; Reminders and Drafts; search rules.
6. Row layout for the narrow list column.
7. Bench, e2e contexts and cases, inventory, CHANGELOG, `docs/m1-design.md` pointer, STATUS.

## 13. CHANGELOG wording (for `## Unreleased`)

### New
- Reading pane: show the conversation beside the list (Settings › General › Layout, the View menu,
  or ⌘⇧\). J and K move through the list and the pane follows; ↵ moves into the conversation and
  Esc comes back. Drag the divider to set the list's width.
- ⌘B shows or hides the sidebar (⌘\ still works). In the composer ⌘B is still bold.

### Improved
- In the reading pane, a conversation counts as read after two seconds on screen, so skimming leaves
  mail unread (Settings › Reading).
- O opens a conversation from the list.

## 14. Left out (and why)

- **Pane below the list, multiple layouts per view:** parity, not value; a second axis of layout
  doubles the e2e matrix.
- **Opening a conversation in its own window:** no request; the composer and focus mode cover the
  need for a big reading surface.
- **Auto-switching layout by window size beyond the fallback:** the setting is the user's; the
  window only decides whether it fits.
- **Delight / inbox-zero moments:** separate owner request; the pane deliberately defers to the
  list's empty state so there is one place for it.
