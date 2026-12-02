# Peregrine design system (M1)

Source of truth: `src/styles/tokens.css` (tokens) and `src/styles/base.css`
(element defaults). Component styles sit next to their components
(`src/app/app.css`, `src/features/threads/threads.css`,
`src/features/thread/thread.css`) and use tokens only. No hex values in
component CSS, with one exception: the message iframe's own stylesheet
(`MailFrame.tsx`), which can't see the parent's custom properties.

## Identity

**Warm paper, slate ink, one falcon-ochre accent.**

- The ground is a warm off-white "paper" (dark: slate at dusk), not grey. The
  main area is a *sheet* lying on that ground: inset 8 px, 10 px radius,
  hairline border. Sidebar and title bar are the ground itself, so the chrome
  recedes and one thing is on screen.
- Text is slate ink in four steps (`--ink` … `--ink-4`), never pure black.
- **The accent means "you are here" and nothing else**: the selected row's bar
  and wash, the active sidebar view, focus rings, the pending key chord, the
  inbox-zero rule. If something is ochre, it is where the keyboard is.
- Colour otherwise carries meaning only (PRD §9):
  - account identity: `--account-1..6` (slate, terracotta, moss, heather,
    teal, brass). `AccountSummary.color` holds the token name ("account-2");
    `accountColor()` in `src/lib/format.ts` maps it to `var(--account-2)`.
  - sync state: `--state-ok/busy/warn/danger/muted`.
  - remote-content banner: `--state-warn-wash`.
- Typography pairs **New York** (`--font-display`, `ui-serif`) for the things
  you read as headlines — view titles, thread subjects, empty states — with
  **SF Pro** (`--font-ui`) for everything operational. On macOS both ship with
  the OS, so nothing is bundled and nothing is fetched (the CSP blocks remote
  fonts anyway). The serif is what makes the app recognisable at a glance
  without decoration.
- The mark is a two-stroke stooping falcon with an ochre eye
  (`Mark` in `src/app/icons.tsx`).

## Tokens

| Group | Tokens | Notes |
|---|---|---|
| Type | `--text-2xs` 10.5 · `xs` 11.5 · `sm` 12.5 · `md` 13.5 (UI base) · `lg` 15 (reading) · `xl` 19 · `2xl` 26 · `3xl` 34 | macOS-native sizes; reading text is larger than UI text |
| Leading | `--leading-tight` 1.2 · `ui` 1.35 · `read` 1.55 | |
| Weight | 400 / 500 / 600 / 680 | 680 = unread sender (heavier than semibold, lighter than bold) |
| Space | `--s-0` 2 · `s-1` 4 · `s-2` 8 · `s-3` 12 · `s-4` 16 · `s-5` 24 · `s-6` 32 · `s-7` 48 · `s-8` 64 | 4 px base |
| Radius | `--r-1` 4 · `r-2` 6 · `r-3` 10 · `r-4` 14 · `r-pill` | |
| Layout | `--titlebar-h` 40 · `--traffic-lights-w` 78 · `--sidebar-w` 236 · `--sidebar-rail-w` 78 · `--row-h` 60 · `--content-max` 900 | `--row-h` is mirrored by `ROW_H` in `ThreadList.tsx` |
| Surfaces | `--paper` `--surface` `--surface-raised` `--sunken` `--rule` `--rule-strong` | |
| Ink | `--ink` `--ink-2` `--ink-3` `--ink-4` `--link` | |
| Accent | `--accent` `--accent-ink` `--accent-wash` `--accent-wash-strong` | "you are here" only |
| Interaction | `--hover` `--press` `--scrim` `--shadow-overlay` | |
| State | `--state-ok/busy/warn/danger/muted` + `-wash` variants | |
| Accounts | `--account-1` … `--account-6` | lighter variants in dark mode |
| Mail | `--mail-paper` `--mail-pad` `--mail-filter` | see "Message bodies" |
| Motion | `--dur-1` 60 · `--dur-2` 90 · `--dur-3` 115 ms · `--ease-out` · `--ease-in-out` | all < 120 ms; 0 under `prefers-reduced-motion` |

Light and dark are driven by `:root[data-theme="light" | "dark"]` (M6, SET-3).
`src/features/settings/theme.ts` keeps the attribute resolved: the
`appearance.theme` setting is `system` (follow macOS via `prefers-color-scheme`,
live), `light` or `dark`; `main.tsx` sets it from a localStorage cache before the
first render. Component CSS keys dark-only tweaks on `:root[data-theme="dark"] …`,
never on the media query. `public/preload.css` still paints the ground from the
media query before the bundle loads, so there is no white flash.

## Motion rules

- Under 120 ms, ease-out, never blocking input. Nothing animates on the
  keyboard path: selection, opening a thread, and J/K are instant (no fade on
  the thread view — a fade would add perceived latency to the 50 ms budget).
- Overlays (palette, modals, chord hint) fade/rise in `--dur-3`.
- Skeletons appear only after 120 ms (`animation-delay`), so a fast load never
  flashes grey bars.
- The only continuous animation is the syncing spinner on an account, which
  stops when the account is idle (idle CPU near zero) and is removed under
  reduced motion.

## Components and states

**Thread row** (fixed 60 px, two lines). Account dot: *filled* = unread,
*ring* = read — so the dot carries both account and read state. Unread also
gets ink colour + weight 680 on sender and time. Line 1: sender(s) ("Ana, me,
Ben" / full name for one), message count, attachment glyph, star (ochre),
relative time (tabular). Line 2: subject — snippet. Hover: `--hover`.
Selected: accent wash + 3 px accent bar. Unloaded rows render as skeleton rows
with varied bar widths. Tooltips: full participant list, account, full date,
"Has attachments", "Starred".

**Relative time** (`src/lib/time.ts`): now · 9:41 AM · Yesterday · Tue · Mar 4
· Mar 4, 2025. Today shows clock time rather than "12m", so labels don't go
stale and no ticking timer is needed; the shell re-renders once at midnight.

**Sidebar**: unified views (Inbox, Starred, Sent, Drafts, All mail, Trash,
Spam) with icons and the inbox unread count; tooltips show the go-to chord.
Accounts section: dot + address + sync glyph (idle: small moss dot; starting:
muted spinner; syncing: slate spinner with % in the tooltip; offline: hollow
ring; needs-auth: amber dot + inline "Sign in again" note; error: red dot).
Each account expands to its mailboxes (role mailboxes first, then
labels/folders nested by path). "Add account" opens W2's `AddAccount` in a
modal. Under 860 px the sidebar becomes a 78 px icon rail (labels hidden,
counts become a dot, tooltips carry the names).

**Main bar**: serif view title, conversation count, account chip for mailbox
views, a sync summary that only appears when something needs the user ("x needs
attention", "Offline"), and a quiet ⌘K affordance. Sync progress ("Syncing
Gmail · 64%") and changes on their way live in the background sync indicator,
bottom right (`src/features/sync`).

**Thread view**: serif subject, account chip, message count. Messages
collapse to one line (sender · snippet · date) except unread ones and the last;
runs of 3+ collapsed messages fold into a dashed "N earlier messages" divider.
Open messages show from / address / to / cc / full date, the remote-content
banner (amber wash, shield), the body, and attachment chips (name, size,
tooltip with type). Body not downloaded yet → line skeleton + "Downloading
message…". Back button shows the view name and `Esc`; `J K` hint at top right.

**Message bodies**: light-authored HTML is never recoloured. In light mode it
sits directly on the sheet; in dark mode it sits on a dimmed paper card
(`--mail-paper`, `--mail-pad`, `--mail-filter: brightness(.93)`), which keeps
every email legible without trying to invert it. The quoted-text toggle is a
small "•••" pill under the body.

**Empty states**: serif display line + one sentence. Inbox gets an ochre rule
and "Inbox zero." (NAV-6). If accounts are still syncing the body says so.
Errors in the list show "Couldn't load this view." with the message and a
"Try again" button.

**Chord hint**: pressing `G` shows a floating hint with the go-to targets; it
disappears after the sequence timeout.

**Palette (M1 placeholder)**: ⌘K opens a filterable list of keymap commands
with their shortcuts; Enter/click runs one. M3 replaces the matcher.

## Keyboard (M1)

| Keys | Command id | Action |
|---|---|---|
| J / ↓ | `nav.down` | next conversation (opens it when a thread is open) |
| K / ↑ | `nav.up` | previous conversation |
| Enter | `thread.open` | open the selected conversation |
| Esc | `nav.back` | close overlay → close thread |
| G I / S / T / D / A | `go.inbox` … `go.all` | go to view |
| G # / G ! | `go.trash` / `go.spam` | go to view |
| ⌘K | `palette.open` | palette |

Defined in `M1_COMMANDS` (`src/lib/keys.ts`). Bindings are data, so the M3
remappable keymap is a `keymap.bind(id, keys)` per user entry.

## M2 additions

**Toasts** (`src/app/toasts.tsx`): ink pill at the bottom centre (raised surface in dark mode);
`Z` chip + "to undo" + an ochre Undo; failures are a raised card with a danger rule, the reason
on a second line, and stay 8 s. Undo-send shows a live countdown and a draining accent bar. While
the composer is open toasts move to the top.

**Selection**: a selected row gets the accent wash and its dot becomes a 14 px ochre check; the
main bar says "N conversations selected · Esc". Row hover swaps the time for four icon actions
(tooltips carry the keys).

**Composer**: a raised sheet docked to the bottom of the main sheet (no entrance animation; it is
there on the keypress). Hairline rows (From, To, Cc, Bcc, Subject), the focused row gets a 2 px
accent edge; recipient tokens are sunken pills (invalid: danger outline). From shows the reason in
ink-4; the CMP-10 warning is a full-width warn-wash strip with the plain sentence, and the second
`⌘↵` prompt in bold. Body is reading size (15 px); signature and quote are quieter. Send is an ink
button (accent in dark mode) with its `⌘↵` chips.

| Keys | Command id |
|---|---|
| E # U S ! L Z | `triage.archive` `triage.trash` `triage.unread` `triage.star` `triage.spam` `triage.move` `triage.undo` |
| X, ⇧J/⇧K, ⌘A | `select.toggle` `select.extendDown/Up` `select.all` |
| C R F, Enter in a thread | `compose.new` `compose.reply` `compose.forward` `compose.replyAll` |
| ⌘↵ ⌘⇧F ⌘⇧⌫ (in the composer) | `composer.send` `composer.from` `composer.discard` |

