# Sidebar redesign: final spec

Branch `sidebar`. Baseline: Peregrine 0.2.14 at e09207a (audit and "before" screenshots in
`build/sidebar-shots/before/`). This document is the contract for the rebuild. It merges three
candidate designs (calm-minimal, keyboard-first map, two-mechanism conservative).

The owner's brief, in short: the sidebar is clogged and unorganised; collapsing it removes the
logo completely. Move the logo and the name "Peregrine" to the bottom, collapse to the logo alone,
and really redo the sidebar. Standing preferences: speed and keyboard first, progressive disclosure
over narration, calm like the new Settings (`docs/settings-redesign.md`), value over parity, and
general mechanisms because Peregrine may be sold.

## 0. Scores and what was taken from each design

Scored 1-10.

| Criterion | 1 calm-minimal | 2 keyboard-first map | 3 two-mechanism |
|---|---|---|---|
| Calm, decluttered | 9 | 7 | 8 |
| Organisation | 8 | 8 | 7 |
| Speed of getting anywhere (keyboard and mouse) | 7 | 9 | 8 |
| Collapsed state (logo rail) | 8 | 8 | 6 |
| Fit with Peregrine's look | 8 | 8 | 9 |
| Generality for other users | 9 | 8 | 7 |
| **Total / 60** | **49** | **48** | **45** |

Design 1 is the spine: three calm groups, Labels and Accounts as closed folds, one attention slot,
the brand footer as the toggle, flyouts on the rail.

Taken from each:

- **From 1 (calm-minimal):** the work / records grouping with gaps and no headings; Labels and
  Accounts as closed, persisted folds; a unified Labels tree merged across accounts; the count rule;
  the data-driven promotion of Scheduled; the attention slot above the footer, so a problem is never
  hidden in a fold; the active view named on a closed fold head (nothing jumps); rail flyouts; one
  `:root[data-rail]` attribute for both rail triggers; fold state in localStorage.
- **From 2 (keyboard-first map):** the sidebar shows the second key of every jump while `g` is
  held, and `ChordHint` is generated from the keymap; All mail stays visible and only Trash and Spam
  fold; the outgoing order Drafts, Scheduled, Sent; a merged label expands to one row per account,
  so no new Rust query is needed; the list of provider system folders hidden from Labels; a danger
  tone when a scheduled send failed; an account row that opens that account's inbox, with the
  chevron as a separate target.
- **From 3 (two-mechanism):** the static mark in the narrow-window rail, which keeps the existing
  narrow e2e assertions; `accountShortName` (domain, then local part, then full address); the
  footer hairline from an `IntersectionObserver`; the full "Add account" row when there are no
  accounts; pointer clicks never move focus into the sidebar; the `--on-accent` token.

Rejected, with reasons:

- All mail inside More (1): it is the "Done" pile, the counterpart of Inbox. It costs one row.
- Type-ahead letters in the nav (1): letters must keep reaching the keymap (`c`, `e`, `/`) even
  when focus sits on a sidebar row. The palette already finds any label.
- A disabled toggle that toasts in the narrow rail (1): a button that only refuses is noise.
- A `{kind:"label"}` union view (1): needs a new view kind and core query. Phase 2.
- Labels open by default and a `layout.sidebarFolds` setting (2): the first is clutter for a user
  with many labels; the second needs a Settings row and a Rust registry entry for a per-machine
  convenience.
- A "back today" count on Reminders (2): reminders come back by themselves, so no number is a
  to-do. Phase 2 if asked.
- More auto-opening while one of its views is active (2, 3): the rows below would jump on `g #`.
- No unified Labels, labels only behind each account's chevron (3): keeps the audit's item 6, and
  leaves labels unreachable on the rail, which a narrow window forces.
- More expanding in place on the rail, and a needs-auth avatar whose click signs in (3): the first
  lengthens the rail; the second makes one control do two different things.
- Roving tabindex (3): `buttons.mjs` reaches Starred with Tab. Natural Tab order stays.
- A container query for the rail (2, 3): the component also has to know it is a rail (flyout or
  fold), so one root attribute serves CSS and JS.
- Drag-resize, drag mail onto labels, right-click menus (all): pointer-only surface, parity only.

## 1. Principles

1. A count means something is waiting on you. Nothing else gets a number.
2. Weight follows frequency: daily at the top, weekly below, rare in a fold, one-time on hover.
3. Groups are separated by gaps. No uppercase headings, no rules, no narration.
4. Disclosure is a fold (expanded) or its rail equivalent, a flyout, plus the tip
   (`data-tip` / `data-cmd`, never `title=`).
5. A problem is always visible, whatever is folded. A healthy sync shows nothing.
6. The brand is the toggle and it never moves: bottom-left in both states.
7. Nothing the owner uses is lost. Every view keeps its row, its G-key and its palette entry (§3).
8. No network on any sidebar interaction. Every count comes from data already in the UI.
9. Nothing is specific to one user: names, groups and visibility come from rules and data.

## 2. Information architecture (expanded, 236 px)

```
 ● ● ●                               .sb-top: 40 px drag region, empty
 ▢ Inbox                      105    group "work"
 ◌ Think later                  3
 ⏲ Reminders
                                     12 px gap
 ☆ Starred                           group "records"
 ✎ Drafts
 ✈ Scheduled                    2    only while something is scheduled or failed (§2.2)
 ➤ Sent
 ▭ All mail
 ⋯ More                              fold: Trash, Spam (and Scheduled while empty)
                                     20 px gap
 › Labels                            fold, closed by default; absent with no labels
 › Accounts                     +    fold, closed by default; + on hover or focus
        (this region scrolls)
 ⚠ larkhill.co needs sign-in  [Sign in]    .sb-status: only when something is wrong
 [mark] Peregrine               ⧉    .sb-foot: one button; ⧉ shows on hover or focus
```

At rest that is 7 or 8 view rows and 3 fold heads, against 10 views, a heading, 3 account rows
with spinners and "Add account" today.

### 2.1 Views

| Group | Row | Keys | Count | Tip (first line; keys come from `data-cmd`) |
|---|---|---|---|---|
| work | Inbox | g i | unread minus parked Think-later unread (as today) | `Inbox  ·  105 unread` |
| work | Think later | g l | pile size | `Think later  ·  3 to think about` |
| work | Reminders (`snoozed`) | g h | none | `Reminders` |
| records | Starred | g s | none | `Starred` |
| records | Drafts | g d | none | `Drafts` |
| records | Scheduled (extra) | g o | waiting; danger tone if any failed | `Scheduled  ·  2 waiting` |
| records | Sent | g t | none | `Sent` |
| records | All mail | g a | none | `All mail` |
| more | Trash | g # | none | `Trash` |
| more | Spam | g ! | none | `Spam` |

- `ROLE_VIEWS` (`src/lib/format.ts`) gains `group: "work" | "records" | "more"` and takes the
  order above. The palette and `viewTitle` read the same array.
- Three rows carry a second tip line, which is where the owner's "what is the difference"
  question gets answered. `aria-label` is the first line only.
  - Think later: `Parked with no date. Back when you choose.`
  - Reminders: `Snoozed or reminded. Back at the time you picked.`
  - Scheduled: `Sends at the time you picked.`
  If the tip renderer does not break on `\n`, give it `white-space: pre-line`.
- A split view still highlights Inbox. Splits are never sidebar rows.

### 2.2 Visibility: one mechanism

`SidebarExtra` loses `after` and gains `group` and `present: boolean`. A row with `group: "more"`
semantics and `present === true` is shown in the records group at its place in the order; otherwise
it sits in More. Today only Scheduled uses this. Shell passes `present` = "the outbox holds a
user-scheduled or failed send".

Dependency: ordinary sends inside the undo window currently land in Scheduled. That is the outbox
bug, fixed separately. `present` and the count must not include undo-window sends, or the row
would appear after every send. The sidebar does not work around it.

### 2.3 More

- A fold head row: `⋯` icon, "More", no count. Closed by default; state persisted (§7).
- Going to a folded view with More closed does not open it. The head takes the selected style and
  reads `More · Trash` (the view name in `--ink-3`), with `aria-current="page"`. When More is
  open, `aria-current` is on the real row.

### 2.4 Labels

- Source: every mailbox with `role == null`, from all accounts. Role folders never appear here.
  Containers named `[Gmail]` or `[Google Mail]` are dropped. A static list of provider system
  folders that hold no mail is hidden here and stays in the palette: Conversation History, Sync
  Issues and its children, RSS Feeds, Outbox, Notes, Journal, Tasks, Calendar, Contacts.
- A real tree, built by a pure `buildLabelTree(mailboxes, accounts)` in `src/lib/labelTree.ts`,
  memoised on `mailboxes`:
  - Split each path on `/`. Insert into a trie. A missing parent is synthesised as a node that
    only folds and opens nothing. This fixes "Design" appearing under "Personal/Health".
  - Siblings sort with `localeCompare(…, { numeric: true, sensitivity: "base" })`.
  - Paths merge across accounts, case-insensitively.
- Rows:
  - A label in one account is one row that opens that mailbox.
  - A label in several accounts is one row with up to 3 account dots on the right. It is a
    parent: opening it shows one child per account (dot plus short name), and each child opens
    that account's mailbox. Tip: `Receipts · 2 accounts · 14 unread`.
  - No tag icon. The 16 px icon column holds a 10 px chevron (`.sb-twisty`) for parents and is
    blank for leaves. Indent 14 px per level, capped at 4 levels; the full path is in the tip.
  - Clicking a parent's chevron folds it. Clicking its text opens it if it is a real mailbox,
    and folds it otherwise.
- Sub-trees start closed. A closed parent shows its own plus its descendants' unread in
  `--ink-4`. An open parent shows its own.
- Unread only, and only above 0.
- With the Labels fold closed and a label active, the head reads `Labels · Receipts`.
- A closed fold mounts nothing, so 500 labels cost nothing until Labels opens.

### 2.5 Accounts

- Fold head "Accounts", same style as Labels. `button.sb-add` (a 20 px +) sits at its right edge:
  opacity 0, visible on hover or focus-within of the head, always reachable by Tab. Tip: "Add a
  Google or Microsoft account". With no accounts, the fold is replaced by a full
  `button.sb-item.sb-add` row ("Add account"). Adding an account also stays in the palette and in
  Settings → Accounts.
- Each account is two sibling buttons in `div.sb-acc`:
  1. `button.sb-item.sb-acc-head`: colour dot, short name, status glyph if any, unread count.
     Click opens that account's Inbox (`{kind:"mailbox", id}`), and it takes `aria-current` then.
     With no inbox mailbox yet (first sync), click opens its folders instead.
  2. `button.sb-acc-fold`: a chevron, visible on row hover, focus, or while open. It has
     `aria-expanded`, `aria-controls`, and the tip "Folders".
- Short name: `accountShortName(account, all)` in `src/lib/format.ts`. The domain if unique among
  the accounts, else the local part if unique, else the full address. Tip:
  `Sam Rivera <sam@northwind.dev>` on the first line (the format e2e asserts), then the status
  line that `SyncIndicator` builds today, including the offline-copy progress.
- Open account: its role folders only, in the order Sent, Drafts, Archive or All mail, Trash,
  Spam, under Peregrine's names. The provider path ("[Gmail]/Sent Mail", "Deleted Items") is in
  the tip, in today's format `path · N conversations · N unread`. The account row is its Inbox.
  Labels are not repeated here; each account's labels are reachable in Labels.
- Count: the account's inbox unread minus that account's parked unread, in `--ink-4`, above 0
  only. This needs `thinkLaterStore.parkedUnreadBy(accountId)`. If that is not available, show no
  account counts, so the numbers never disagree with Inbox.
- Status glyph (`SyncIndicator`, same `role="status"` and tip text): rendered only for
  `needs-auth` and `error` (danger dot), `offline` and `stopped` (hollow `--ink-3` ring), and the
  first sync (spinner until headers reach 100%). Routine `syncing` and `idle` render no glyph.

### 2.6 Attention slot

`.sb-status` sits between the scroll region and the footer. It is 0 px tall when all is well. It
shows at most two lines, most severe first:

1. `needs-auth`: the existing `<ReauthAlert>` (`.sb-acc-alert`), moved here, with the short name.
2. `error` or `stopped`: "larkhill.co can't sync". The tip has the detail. Click opens
   Settings → Accounts.
3. All accounts offline: "Offline. Will retry." in `--ink-3`.
4. First sync: "Downloading northwind.dev · 60%" with a 2 px progress line.

With more than two, the second line is "+N more" and opens the Accounts fold.

## 3. Audit inventory: where every item went

| # | Today | Result | Where, and why |
|---|---|---|---|
| 1 | Brand mark in the top bar | Moved | Footer, with the name. The owner's request. |
| 2 | Collapse toggle in the top bar | Moved | The footer brand is the toggle. Same place in both states. ⌘\ unchanged. |
| 3 | Inbox (g i, count) | Kept | First row. Same count rule. |
| 4 | Starred (g s) | Kept | Head of the records group. |
| 5 | Think later (g l, count) | Moved up | Second row, beside Inbox. Tip line explains it. |
| 6 | Reminders (g h) | Moved up | Third row. Tip line explains it. |
| 7 | Scheduled (g o, count) | Folded, promoted | In More while empty; in records between Drafts and Sent while something is scheduled or failed. Key and palette entry always work. |
| 8 | Sent (g t) | Kept | Records. |
| 9 | Drafts (g d) | Kept | Records, before Sent (the order mail moves in). |
| 10 | All mail (g a) | Kept | Records. |
| 11 | Trash (g #) | Folded | More. Used rarely. Key unchanged. |
| 12 | Spam (g !) | Folded | More. Used rarely. Key unchanged. |
| 13 | "ACCOUNTS" heading | Replaced | "Accounts" fold head, sentence case. |
| 14 | Account rows (full address) | Folded, changed | In the Accounts fold, with a short name. Click opens that account's inbox (new). Full name and address in the tip. |
| 15 | Per-account role folders | Kept, renamed | Behind the account's chevron, under Peregrine's names, provider path in the tip. The provider Inbox row is the account row itself. |
| 16 | Per-account custom labels | Moved | Unified Labels tree. A label shared by accounts expands to one row per account, so per-account access is kept. |
| 17 | Label indent by segment count | Fixed | Real tree with synthesised parents and folding. |
| 18 | Sync spinner on every account | Reduced | Glyph only for needs-auth, error, offline, stopped and first sync. The status text stays in the tip. |
| 19 | ReauthAlert under the account | Moved | Attention slot, visible whatever is folded. |
| 20 | Offline-download status in the tip | Kept | Second line of the account tip; first sync also shows in the attention slot. |
| 21 | "Add account" row | Folded | + on the Accounts head; full row with no accounts; palette and Settings unchanged. |
| 22 | Rail: icons with badges | Kept, reduced | Badges only on rows that carry a count. |
| 23 | Rail: open account sub-lists | Removed | Replaced by flyouts. The column of identical tags is gone. |
| 24 | Rail: account dot plus spinner | Changed | A disc with the initial; a ring when something is wrong. |
| 25 | Rail: toggle under the traffic lights | Moved | The logo at the bottom is the toggle. |
| 26 | Narrow window: forced rail, no brand | Kept, fixed | Same rail, now with the logo. ⌘\ still declines with the toast. |
| 27 | Duplicated rail CSS (2 × 60 lines) | Removed | One `:root[data-rail]` block. |
| 28 | Account open state not persisted | Fixed | All fold state persists (§7). |

Nothing is removed without a replacement. The only thing a user can no longer see at rest is the
spinner of a healthy sync.

## 4. Brand footer

```
div.sb-foot
  button.sb-toggle            (class attribute exactly "sb-toggle")
    span.sb-brand             Mark
    span.sb-wordmark          "Peregrine"
    span.sb-toggle-glyph      IconSidebar
  span.sb-foot-mark           Mark, aria-hidden; narrow window only
```

- Expanded: 44 px tall, padding `0 12px 0 18px`, so the mark's left edge lines up with the row
  icons and the red traffic light. Mark 18 px high, then 8 px, then the wordmark. The whole row
  is one button with a `--r-2` hover background. `.sb-toggle-glyph` (IconSidebar 14 px, `--ink-4`)
  is right-aligned at opacity 0 and fades in on hover or `:focus-visible`.
- Wordmark: live text "Peregrine", `--text-md`, `--weight-semibold`, letter-spacing -0.01em.
  Mark and wordmark are `--ink-2`, and `--ink` on hover.
- Attributes, in this order: `class`, `data-tip`, `data-cmd="layout.toggleSidebar"`, `aria-label`,
  `aria-expanded`. Strings unchanged: "Collapse sidebar" / "Expand sidebar". Keep
  `onMouseDown={e => e.preventDefault()}` so a click leaves no focus behind.
- Collapsed by choice: the mark alone, 22 px high, centred in a 36 × 36 hover square. Wordmark
  and glyph are `display: none`.
- Narrow window (≤ 860 px, forced rail): `.sb-toggle` is `display: none` and `.sb-foot-mark`
  shows the same mark in the same place, with the tip "Peregrine". The logo never disappears.
  ⌘\ keeps declining with the existing toast.
- A 1 px `--rule` hairline appears above the footer only while content is scrolled under it. An
  `IntersectionObserver` on a 1 px sentinel at the end of `.sb-scroll` sets `nav.sb[data-overflow]`.
  No scroll listener.
- `.sb-top` stays as a 40 px drag region and holds nothing.

### 4.1 Brand assets

The logo kit (`/Users/avi/Downloads/peregrine-logo-kit`) is already in the repo where the sidebar
needs it. Checked against the kit on 5 Dec 2026:

| Use | File | State |
|---|---|---|
| Sidebar footer and rail, light and dark | `assets/brand/svg/peregrine-mark-currentcolor.svg`, inlined as `MARK_D` / `Mark` in `src/app/icons.tsx` | Identical to the kit. One asset for both themes, because it takes the text colour. |
| Masters | `assets/brand/svg/peregrine-mark-{black,white}.svg` | Identical to the kit. Not used in the UI. |
| App icon | `src-tauri/icons/*` | Identical to the kit's `app-icon/tauri-light/`. |
| Tab icon in `pnpm dev` | `public/favicon-{light,dark}.svg` | Identical to the kit's `app-icon/web-{light,dark}/favicon.svg`, switched by `prefers-color-scheme`. |

No new files are copied. The PNG tiles (`app-icon/macos-{light,dark}/icon_32.png`, `icon_64.png`)
are not used in the sidebar: a tile carries its own background, does not follow a custom theme,
and the mark already includes its square body, so it reads as the app icon without one.

Change to `Mark`: add a `color` prop (default `var(--ink)`) in place of the hard-coded style, and
have the footer pass `currentColor`. Drop the 0.85 opacity.

Small sizes: the mark's frame is 3.2% of its width, so it is 0.6 CSS px at 18 px and 0.7 at 22 px.
That is over 1 device pixel on a Retina display. On a 1× display it is under one pixel, so check
the 1× screenshots (§11). If the frame goes grey there, raise the mark to 20 px expanded and 24 px
on the rail; do not swap in a PNG.

## 5. Collapsed rail (78 px)

```
 ● ● ●        .sb-top
   ▢ ⁹⁹⁺      Inbox (accent badge)
   ◌ ³        Think later (neutral badge)
   ⏲
  ───         .sb-sep: 16 px hairline between groups
   ☆
   ✎
   ✈ ²        Scheduled, only while present
   ➤
   ▭
   ⋯          More: flyout
  ───
   🏷          Labels: flyout (absent with no labels)
  (N)         one disc per account: flyout
  (L)
   ⚠          attention icon, only when something is wrong
 [mark]       the toggle
```

- The rail is on when the sidebar is collapsed by choice or the window is ≤ 860 px wide. Both look
  the same apart from the footer (§4).
- Items: 36 × 32 hit target, centred, 18 px icon. Active: `--accent-wash` square, icon
  `--accent-ink`. `.sb-label` is `display: none`; the name stays in `aria-label`.
- Badges: `.sb-count` with `data-short` (`railCount`, "99+" above 99), 14 px tall, 9.5 px
  semibold tabular, on the icon's top-right corner. Three tones only: Inbox `--accent` on
  `--on-accent`; Think later `--sunken` with `--ink-2`; Scheduled neutral, or `--state-danger` with white
  text when a send failed. The full number is in the tip. Labels shows no badge.
- No sub-lists render on the rail, whatever their open state. Fold state is kept, so expanding
  restores it.
- Flyouts (`div.sb-flyout[role="menu"][data-for]`, rendered in a portal):
  - More, Labels and each account disc open one. 220 px wide, 6 px right of the rail item,
    max-height 70vh, scrolling. It holds the same row and tree components as the expanded folds.
  - Opens on click, Enter, Space or →. Never on hover: the pointer crosses the rail on its way
    to the list.
  - Focus moves to the first row. Esc, ←, a click outside, or choosing a row closes it and
    returns focus to the trigger.
  - More lists Trash, Spam and Scheduled while empty, each with its keys. The More icon takes the
    active state when one of them is the current view.
  - An account's flyout is titled with its short name. Its first row is that account's Inbox,
    then the role folders. So the account inbox is click, Enter.
- Account disc (`.sb-acc-head` containing `.sb-acc-dot` and `.sb-acc-initial`): 22 px circle,
  `color-mix(in oklab, var(--acc) 18%, var(--paper))`, the short name's initial in `var(--acc)`,
  11 px semibold. Two accounts with the same initial get two letters. Status is a 2 px ring:
  `--state-danger` for needs-auth or error, dashed `--ink-3` for offline or stopped. Tip: name and
  address, then the status line.
- Attention icon: a 20 px warning glyph above the mark when `.sb-status` has content. The tip is
  the full text. Click opens the affected account's flyout, where the sign-in button is.
- With no accounts, the "Add account" row shows as a + icon.
- Overflow scrolls vertically with `scrollbar-width: none`. Nothing scrolls sideways.

Implementation: `features/settings/layout.ts` sets `:root[data-rail]` when the setting is
collapsed or `matchMedia(NARROW_QUERY)` matches, from the same function that runs before first
paint, plus a change listener. All rail CSS keys on `:root[data-rail]`; the two copied blocks in
`app.css` go. `:root[data-sidebar="collapsed"]`, `layout.sidebarCollapsed` and the `pg.sidebar`
cache stay exactly as they are. The two `.toasts` rail rules
(narrow and collapsed) merge into one under `:root[data-rail]` as well.

## 6. Visual spec

Existing tokens only (`src/styles/tokens.css`), except a new `--on-accent`.

| Element | Spec |
|---|---|
| Width | 236 px expanded, 78 px rail. No drag-resize. |
| Scroll padding | `8px 8px 12px 12px` expanded; `8px` on the rail |
| View row | 28 px, radius `--r-2`, padding `0 8px 0 10px`, gap 10 px, label `--text-md` `--ink-2`, icon 16 px `--ink-3` |
| Group gap | 12 px between work and records; 20 px before Labels; 4 px between the Labels and Accounts heads |
| Fold head | 26 px, same grid; label `--text-sm` `--weight-medium` `--ink-3`; 10 px chevron `--ink-4` in the icon column, rotating 90° when open. Sentence case. More uses the row style with a `⋯` icon. |
| Sub-row (label, account folder) | 26 px, `--text-sm`; account folder icons 14 px `--ink-4` |
| Count | `--text-xs`, tabular, `--ink-3`. Inbox `--ink-2` `--weight-medium`. Rolled-up parent and account counts `--ink-4`. Failed Scheduled: `--state-danger` on `--state-danger-wash` pill. Capped at "9,999+". The count slot has a min-width, so nothing shifts. |
| Hover | `--hover` background, text and icon `--ink`, `--dur-1` |
| Selected | `--accent-wash`, label `--ink` `--weight-medium`, icon and count `--accent-ink` (as today). No side bar. |
| Closed fold with the active view | selected style, then ` · Trash` in `--ink-3` |
| Focus | `:focus-visible` only: the 2 px inset accent ring Settings rows use, radius `--r-2` |
| Account dot | 8 px circle, `--acc` from `accountColor()` |
| Attention slot | `--text-sm`, padding `6px 10px`, inset 8 px, radius `--r-2`; danger states `--state-danger` on `--state-danger-wash` |
| Footer | §4 |
| Dark mode | Tokens only. Mark is `currentColor`. Add `--on-accent` (replacing the hard-coded `#1d1606` on the badge). Check the disc initial against the tint in both themes; raise the mix to 24% in dark if contrast is under 3:1. |

Motion, all under 150 ms. The `--dur-*` tokens are 0 under reduced motion.

| What | How |
|---|---|
| Hover, press, reveal of chevron, + and toggle glyph | colour and opacity, `--dur-1` (60 ms) |
| Fold open | children mount and fade in, `--dur-2` (90 ms). No height animation. Chevron rotates over `--dur-1`. |
| Key hints | 60 ms cross-fade with the count |
| Flyout | opacity plus 4 px translateX in, `--dur-3` (40 ms); no animation out |
| Collapse, expand | instant. Width is never animated: it would re-lay-out the list and the open conversation every frame. On expand, labels, counts and the wordmark fade in over `--dur-1`. |
| Counts, badges | never animated |

## 7. Persistence

Fold state is a per-machine convenience: `localStorage["pg.sidebar.folds"]`, a JSON array of open
ids: `more`, `labels`, `accounts`, `acc:<accountId>`, `label:<lowercased path>`. Default `[]`.

- Read synchronously in the initial `useState`, so a reload does not flash. Written after the
  state change, off the click path. Every read and write is in try/catch; a missing or unreadable
  value means everything is closed.
- Ids for accounts and labels that no longer exist are pruned on load. Capped at 500 entries.
- It is not a `SettingsValues` key: the settings-coverage test would demand a Settings row.

## 8. Keyboard

Unchanged: ⌘\ (`layout.toggleSidebar`, with its modal gating and the composer exception), every
G-key in both states and with any fold closed, the palette's "Toggle sidebar", "Add account" and
"Go to …" mailbox items, and the native Tab order through the sidebar.

No new global shortcuts. The palette already jumps to any label or folder.

### 8.1 Key hints while `g` is held

- `keymap.onPendingChange` sets `nav.sb[data-chord="g"]` for as long as the sequence is pending,
  and clears it on completion, cancel or timeout.
- While set, every row whose command has a `g X` binding shows `kbd.sb-key` with `X` in its count
  slot; the count fades out. On the rail the key replaces the badge. Keys come from
  `keymap.keysFor(cmd)`, so remaps show.
- A closed More shows its children's keys inline (`# !`). Rows with no binding (labels, accounts)
  dim to 45%.
- No layout shift: `.sb-key` takes the count's slot.
- `ChordHint` (Shell) stops hard-coding its list. It is generated from the keymap's go-commands
  and lists only those with no visible sidebar row. With the sidebar on screen that is Focus
  (G F). In focus mode, where the sidebar is hidden, it lists all of them. This also fixes the
  missing Trash and Spam and the stale "Snoozed".

### 8.2 Keys inside the sidebar

These apply only while focus is inside `nav.sb` or a flyout. The handler is on the nav, handles
only these keys and stops their propagation. Every other key, letters included, still reaches the
keymap.

| Key | Effect |
|---|---|
| ↓ / ↑ | next or previous visible row, fold heads and the footer included; no wrap |
| Home / End | first or last visible row |
| → | closed fold or tree parent: open it. Open one: move to its first child. Account head: open its folders. Rail item with a flyout: open it. |
| ← | open fold or parent: close it. Child: move to its parent. In a flyout: close it and return to the trigger. |
| Enter / Space | open the view, or toggle the fold |
| Esc | close a flyout; otherwise return focus to the list or conversation. The view does not change. |

Pointer clicks never move focus into the sidebar: every `.sb-item`, `.sb-acc-fold`, `.sb-twisty`
and `.sb-toggle` keeps or gains `onMouseDown={e => e.preventDefault()}`. After a click, arrows and
Space still reach the list, as e2e asserts today.

Tree semantics: `ul.sb-tree[role="tree"]`, `li[role="treeitem"][aria-level]`, `aria-expanded` on
parents.

## 9. DOM and test hooks

Keep exactly:

- `nav.sb[aria-label="Mailboxes"]`, `.sb-top` (40 px), `.sb-scroll`, `.sb-list`.
- `.sb-item` with `data-tip` starting with the title, `data-cmd`, `aria-label` equal to the first
  tip line, `.is-active`, `aria-current="page"`. `[data-tip^='Starred']` and `[data-tip^='Inbox']`
  are used by `buttons.mjs`.
- `.sb-icon`, `.sb-label` (hidden on the rail; the wordmark is not a `.sb-label`).
- `.sb-count` with `data-short` and a `data-tip` of the full count (`"1,234 unread"`,
  `"N to think about"`). `harness.mjs:162` reads `.sb-item[data-cmd="go.thinkLater"] .sb-count`.
- `button.sb-toggle` as in §4.
- `.sb-acc-head` containing `.sb-acc-dot`, with a tip whose first line is `Name <email>`.
- `.sb-subitem` with the tip `path · N conversations · N unread`.
- `.sb-add`, `.sb-acc-alert`, `.sync` with `role="status"`.
- `:root[data-sidebar="collapsed"]`, `layout.sidebarCollapsed`, the `pg.sidebar` cache.
- Exports `runToggleSidebar`, `NARROW_QUERY`, `itemTitle`, `railCount`, `SyncIndicator`,
  `SidebarExtra`.

New:

- `ul.sb-list.sb-group[data-group="work"|"records"]`, `.sb-sep`
- `.sb-fold[data-fold="more"|"labels"|"accounts"]` holding `button.sb-item.sb-fold-head`
  (`aria-expanded`, `aria-controls`) and `.sb-fold-body[id]`
- `ul.sb-tree`, `button.sb-item.sb-labelrow[data-path]`, `.sb-twisty`, `.sb-label-dots`
- `button.sb-acc-fold`, `.sb-acc-initial`
- `.sb-status`, `.sb-flyout[role="menu"][data-for]`
- `.sb-foot`, `.sb-brand`, `.sb-wordmark`, `.sb-toggle-glyph`, `.sb-foot-mark`
- `kbd.sb-key`, `nav.sb[data-chord]`, `nav.sb[data-overflow]`, `:root[data-rail]`

## 10. Tests

### 10.1 Update

- `src/app/sidebar.test.tsx`: the brand is no longer in `.sb-top`; the toggle regexes still match;
  the Scheduled tip gains its second line; `after` becomes `group` / `present`.
- `src/features/accounts/accounts.test.tsx`: ReauthAlert renders in `.sb-status`; a click on
  `.sb-acc-head` no longer expands the account.
- `tests/e2e-shortcuts/cases/sidebar.mjs`:
  - sub-mailbox test (about line 259): open `[data-fold=accounts] .sb-fold-head`, then
    `.sb-acc-fold`, then read the `.sb-subitem` tips.
  - rail test: `toggleTop >= titlebar` still holds. Add: no `.sb-subitem`, `.sb-tree` or
    `.sb-fold-body` is visible; the footer mark has width; the wordmark is hidden; the toggle is
    within the bottom 60 px of the nav.
  - narrow test: the toggle is still hidden and `.sb-top` and the first icon still do not move.
    Add: `.sb-foot-mark` is visible.
- `triage.mjs`, `navigation.mjs`, `ai-search-palette.mjs`: `.sb-add` is now the + on the Accounts
  head. It is in the DOM with the fold closed, and opacity 0 still counts as visible to
  Playwright. Confirm the four callers.
- `buttons.mjs`: Tab from Inbox to Starred now passes Think later and Reminders. `tabTo` loops, so
  confirm only.

### 10.2 Add: unit (vitest)

- Group order; no count on Reminders, Starred, Drafts, Sent, All mail, Trash, Spam.
- Scheduled in records when `present`, in More otherwise; danger tone when failed.
- More closed with Trash active: the head has `aria-current` and reads `More · Trash`.
- `labelTree.test.ts`: a missing parent is synthesised; `Projects/Atlas/Design` sits under
  Projects and not under `Personal/Health`; numeric sort (`Travel/2025` before `Travel/2026`);
  case-insensitive merge across accounts with per-account children; role, `[Gmail]` and the
  hidden-folder list excluded; closed-parent unread sums.
- `accountShortName`: unique domain, shared domain, shared local part; two-letter rail initials.
- `SyncIndicator` renders no glyph for `idle` and routine `syncing`, and one for needs-auth,
  error, offline, stopped and first sync.
- Attention slot: empty when healthy; ReauthAlert for needs-auth; order by severity; "+N more".
- Footer: mark plus wordmark expanded; mark only collapsed; `.sb-foot-mark` present.
- `.sb-add`: the head + with accounts, the full row with none.
- Fold persistence: round trip, pruning of stale ids, and rendering closed when storage throws.
- `ChordHint`: generated; lists only Focus with the sidebar visible, everything in focus mode.
- No `title=` attribute anywhere in the sidebar markup.

### 10.3 Add: e2e (Chromium and WebKit)

Every step waits for the UI to settle (`app.until` / `app.settle`), with no fixed sleeps, because
CI runners are slow.

- Clicking the footer collapses and expands. Space afterwards does not toggle again. ⌘\ still
  does the same, and the rail foot shows the mark only.
- `g` shows the hints, including a remapped key; they clear on completion and after the sequence
  timeout (wait for the attribute to go, not for a fixed time).
- `g #`, `g !`, `g o`, `g a` with More closed: the view opens; for the folded ones the More head
  has `aria-current` and the name.
- More opens by click and by → and closes by ←. Fold state survives a reload.
- ↑ ↓ Home End Enter Esc inside the nav. Esc returns focus to the list with the view unchanged.
  `j` pressed with focus in the nav still moves the list. After a mouse click on a sidebar row,
  ↓ still moves the list cursor.
- Labels: → opens a parent, Enter on a leaf opens it, and a label shared by two accounts (mock:
  two accounts with the same path) shows one child per account.
- Clicking `.sb-acc-head` opens that account's Inbox (title and `aria-current`).
- Rail: More opens the flyout, Esc closes it and focus returns to More; choosing Trash opens
  Trash. An account disc opens its flyout and Enter opens that account's Inbox. Labels opens the
  tree in a flyout.

The sidebar keys are not keymap commands, so follow the README's pattern for context-only keys:
add an `annotations.mjs` entry for the sidebar context and regenerate with
`node tests/e2e-shortcuts/inventory.mjs`. `pnpm e2e:shortcuts` must stay green in both engines.

### 10.4 Add: bench (`scripts/bench.sh --ui`)

- Sidebar mount with 3 accounts × 300 labels, all folds closed: under 8 ms. Re-render on a count
  change: under 2 ms.
- Labels fold toggle with 500 labels: under 16 ms.
- ⌘\ to paint stays under 50 ms.

## 11. Screenshot checklist

Re-run the audit's script with the out dir `build/sidebar-shots/after/` (vite on :1493,
`?newmail=0&imap=1`), 1280 × 860 at 2×, full window plus the `nav.sb` crop. The first nine match
the "before" set.

1. light-expanded
2. dark-expanded
3. light-collapsed
4. dark-collapsed
5. light-expanded-many-labels (Labels open, some parents open, one shared label open)
6. dark-expanded-many-labels
7. light-collapsed-many-labels (no column of tags)
8. dark-collapsed-many-labels
9. light-expanded-needsauth (ReauthAlert in the attention slot, Accounts closed)

New states:

10. `g` held, expanded and collapsed (hints in place of counts)
11. More open; and More closed with Trash active
12. Accounts open with one account's folders open
13. Scheduled present; and Scheduled with a failed send
14. Rail flyouts: More, Labels, an account
15. Rail with needs-auth (ring on the disc, attention icon)
16. Narrow window at 840 px (forced rail, static mark)
17. No accounts (full "Add account" row), expanded and collapsed
18. Footer hover and keyboard focus (toggle glyph visible)
19. Scrolled content under the footer (hairline)
20. Footer and rail at 1× device scale, light and dark (mark legibility, §4.1)

Check in each: nothing overflows sideways, the mark is visible in every state, at most three
badges on the rail, no spinner on a healthy account.

## 12. CHANGELOG wording

Under `## Unreleased` at the top of `CHANGELOG.md`. No version bump. `(#N)` is the pull request.

### New
- The Peregrine logo and name now sit at the bottom of the sidebar. Click it, or press `⌘\`, to collapse the sidebar to its icons, and the logo stays. (#N)
- Press `G` and the sidebar shows the second key for every place you can jump to. (#N)
- Labels from all your accounts are in one Labels list, as a tree you can fold. A label you have in more than one account opens to show each. (#N)
- Click an account to see just that account's inbox. (#N)
- Once you have tabbed into the sidebar, the arrow keys move through it: `←` and `→` fold and unfold, `Esc` takes you back to your mail. (#N)

### Improved
- The sidebar is calmer and grouped. Inbox, Think later and Reminders come first, then Starred, Drafts, Sent and All mail. Trash and Spam are tucked under More, and Scheduled appears only when something is scheduled. (#N)
- Only places that need you show a number. (#N)
- Hovering Think later, Reminders or Scheduled says in a line how each one differs. (#N)
- Accounts are folded away under a short name. Sync marks only appear when something needs you, and a sign-in problem shows at the bottom of the sidebar where you can't miss it. (#N)
- In the collapsed sidebar, More, Labels and each account open a small menu instead of a long column of icons, and accounts show their initial. (#N)
- The sidebar remembers what you had open after a restart. (#N)

### Fixed
- Nested labels no longer appear under the wrong parent. (#N)
- The key hint shown after `G` now includes Trash and Spam and says Reminders. (#N)

## 13. Build order

1. Data: `group` on `ROLE_VIEWS`, `SidebarExtra` shape, `accountShortName`, `labelTree.ts`, fold
   store. Unit tests.
2. Expanded layout: groups, More, Labels, Accounts, attention slot, footer. Update unit tests.
3. Rail: `data-rail`, CSS dedupe, discs, flyouts, narrow mark.
4. Keyboard: nav keys, `data-chord` hints, generated `ChordHint`.
5. e2e in both engines, inventory, bench, "after" screenshots, CHANGELOG.

## 14. Out of scope

- The outbox bug that puts undo-window sends in Scheduled. §2.2 depends on its fix.
- Phase 2, each only if asked: a `{kind:"label"}` view that lists a shared label across accounts;
  pinning a label to the records group with a key; hiding a label; a "back today" count on
  Reminders.

## 15. Amendments after review

- **One home for a sign-in problem.** Expanded, the attention slot is the only place a sign-in or
  sync error shows (the main bar's notice stays only while the rail is on screen, where the
  slot does not fit, or in focus mode). Both use the account's short name.
- **Rail attention.** A sign-in or sync error opens that account's flyout, which starts with the
  fix (Sign in again, or the error line to Settings → Accounts). A first sync shows the sync
  spinner, not a warning; everything offline is a plain status (nothing to open).
- **First sync** is remembered: an account that reached Up to date once on this machine
  (`pg.sidebar.synced`) never reads as first sync again; one seen in its first sync stays in it
  until Up to date, so the percentage runs to the end. With no mailboxes loaded, nothing is a
  first sync.
- **Closed Accounts fold** shows a small dot (danger, ring or busy) when an account inside is not
  syncing normally (principle 5).
- **Rail G hints.** The chord hint lists the views folded under More (and Scheduled while it is
  there) whenever the rail is on screen, narrow windows included.
- **Flyouts** are dialogs (`role="dialog"`), capped to the window and re-placed when their
  content grows, the window resizes or the rail scrolls; Tab out closes them.
- **Labels tree.** `role="treeitem"` is on the focusable row; only the tree's first row is a Tab
  stop (arrows move inside). A parent's chevron has a row-height hit area.
- **Account rows.** Archive or All mail, never both. The count keeps the common right edge; the
  folders chevron takes its place on hover or focus and is not a Tab stop (→ opens the folders).
- **Mark** 20 px expanded, 24 px on the rail (§4.1's fallback, for 1x displays).
- **Budgets (§10.4)** are in the UI bench: `ui.sidebar_load`, `ui.sidebar_count_change`,
  `ui.sidebar_labels_toggle` (mock `?imap=1&labels=300`). The sidebar and each label row are
  memoised; the shell passes it stable props.
