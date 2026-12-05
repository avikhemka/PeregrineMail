# Settings redesign: final spec

Branch `settings-redo`. Baseline: Peregrine 0.2.12 (audit and "before" screenshots in
`build/settings-shots/before/`). This document is the contract for the rebuild. It merges three
candidate designs (calm-minimal, keyboard-and-search, progressive-disclosure).

The owner's brief, in short: the modal can stay, but there is too much in it, far too much
narration, and a poor layout. Use progressive disclosure and hover tips.

## 0. Scores and what was taken from each design

Scored 1-10.

| Criterion | 1 calm-minimal | 2 keyboard-and-search | 3 progressive-disclosure |
|---|---|---|---|
| Clarity and calm | 9 | 7 | 8 |
| How little text | 10 | 8 | 9 |
| Speed of finding and changing (keyboard and mouse) | 7 | 10 | 8 |
| Completeness (nothing lost) | 7 | 8 | 9 |
| Fit with Peregrine's look | 8 | 8 | 8 |
| Generality for other users | 9 | 8 | 9 |
| **Total / 60** | **50** | **49** | **51** |

Taken from each:

- **From 1 (calm-minimal):** the nine-section structure (Identities split between Accounts and
  Compose, Splits and Appearance dissolved), grouped rows in one rounded container, fixed control
  widths, `when`-gated AI panes, inline one-line confirms.
- **From 2 (keyboard-and-search):** Settings search over a static row index, stable row ids with
  deep links from the palette and from `AiFocus`, readable ⌘N hints in the nav, tips that also show
  on keyboard focus, folded rows not mounted until opened.
- **From 3 (progressive-disclosure):** the visible / fold / tip-only tiering by frequency and
  importance, the "changed" dot on a closed fold, the unit test that stops narration creeping back,
  inline errors under the row, keeping exact values (no lossy presets).

Rejected, with reasons:

- Shrinking the sheet to 900×720 (1): the complaint is "cramped".
- Drill-in sub-pages (1) and popover editors (3): a third and fourth disclosure mechanism. This
  spec has exactly two: the **fold** and the **⋯ menu**.
- A J/K row cursor, ⌫-to-reset and a per-row changed gutter (2): much new keyboard surface that
  collides with J/K in the nav and with text fields, for settings touched once.
- Live controls inside search results (1, 2): two render paths per control. Results jump instead.
- A three-step AI setup wizard (3): `when` gating gives the same result with no new flow.
- Undo send as a five-value select (1): loses values such as 7 s already in settings.json.

## 1. Principles

1. One line per setting: label left, control right. No paragraph on any page.
2. Explanation lives in a tip (`data-tip`, one sentence) on the row label. Never `title=`.
3. Visible if used often or important; in a fold if rare; removed only if it has no function.
4. Two disclosure mechanisms only: a fold (expands in place) and a ⋯ menu (row actions).
5. One style system. AI uses the same `Row`, `Switch`, `Select`, `Fold` as everything else.
6. Nothing functional is lost. Every key of `SettingsValues` maps to a row (tested, §8.1).
7. Opening Settings renders only the active section; folded rows mount when opened.

## 2. Information architecture

Nine sections, all on ⌘1-⌘9. ⌘0 is unassigned inside Settings (swallowed, no action).

| ⌘ | id | Title | Holds |
|---|---|---|---|
| 1 | `accounts` | Accounts | accounts, their addresses (name, aliases, default), offline window, your domains, From rules |
| 2 | `compose` | Compose | signatures and which address uses which, font, size, undo send, send and mark done, snippets, late sends |
| 3 | `reading` | Reading | mark as read, remote images, image exceptions |
| 4 | `notifications` | Notifications | notifications on/off, notify for, splits launcher |
| 5 | `time` | Time | time zone, week start, working hours, reminders, time words |
| 6 | `shortcuts` | Shortcuts | global hotkey, command list |
| 7 | `ai` | AI | registry-driven groups (§6) |
| 8 | `general` | General | appearance, sidebar, open at login, default mail app, settings file |
| 9 | `whatsnew` | What's New | show-after-update toggle, search, release list |

Accounts stays first and stays the default for ⌘, on a fresh session (later opens return to the
last section visited in this session). This keeps `settings.open` and most e2e cases unchanged.

Nav clusters, separated by a 12 px gap, no headings:
`Accounts · Compose · Reading · Notifications · Time` | `Shortcuts · AI` | `General · What's New`.

Old section ids: `identities` → `accounts` (callers that want signatures use the row id
`compose.signatures`), `sending` → `compose`, `appearance` → `general`, `splits` → `notifications`.
`SectionId` keeps accepting the old ids through an alias map so stray callers do not break.

### 2.1 Inventory mapping

Status: **K** kept in place, **M** moved, **G** merged, **F** behind a fold, **⋯** in a row menu,
**T** became a tip, **R** removed (reason given). Row ids are the deep-link and search keys.

**Shell**

| Old item | Status | New home |
|---|---|---|
| Section nav, ⌘ hints, J/K/↑/↓ | K | nav; hints now readable (§3) |
| Section ledes (11) | R | pure narration; the section title is enough |
| settings.json name, blurb, Show in Finder | M, F | `general.settingsFile` under General › Advanced; blurb → tip |
| Version and commit line | M | nav footer, muted `0.2.12`, tip "Commit 7dbee31"; click opens What's New |
| "Some settings were ignored" banner | K | one line at the top of the content: "3 settings in settings.json were ignored" · Details (fold with the list) · Dismiss |
| Close (Esc) | K | nav footer, right |
| (new) Search settings | — | top of nav (§5.2) |

**Accounts (was Accounts + the identity half of Identities)**

| Old item | Status | New home |
|---|---|---|
| Account row: dot, email, provider, sync state, offline progress | K | `accounts.list`; provider is a glyph with a tip; sync text right-aligned ("Up to date", "Syncing 41%", "Downloading 4,210 of 18,000") |
| Sign in again / Update password | K, ⋯ | red inline button on the row whenever sign-in is needed (always visible, not hover); otherwise in the ⋯ menu |
| Remove… and its 41-word confirm | ⋯ | ⋯ › Remove…; inline confirm row (copy in §4) |
| + Add account | K | last row of the account list |
| Identity card: email, Default pill / Make default, Remove alias + confirm | M | expanded account (click the row or →): one row per address, "Default" badge, ⋯ › Make default / Remove |
| Identity Name | M | expanded account, `accounts.name:<identityId>`, inline text field on the address row |
| + Add alias (address, name, Add/Cancel) | M | expanded account, last row "Add address…" (inline form); 15-word footer → tip |
| Per-account group header | G | the account row itself |
| Keep message bodies for (offline window) | K | `accounts.offline` |
| Internal domains | M | `accounts.domains` "Your domains", visible |
| From rules (list, add, ×) | M, F | `accounts.fromRules` under Accounts › Advanced |

**Compose (was Sending's compose half + the signature half of Identities)**

| Old item | Status | New home |
|---|---|---|
| Saved signatures lead text (35 words) | R | narration |
| Signature card: name, source pill, preview | K | `compose.signatures`: one row per signature (name, muted first line, source pill only for "Gmail") |
| Edit | K | click the row or ↵: the editor expands inline under it (`.set-sig-body` unchanged) |
| Rename / Duplicate / Delete (+ confirm) | ⋯ | signature row ⋯ menu; inline confirm |
| "Default for …" text | G | replaced by the "Used for" rows below |
| Editor toolbar: B, I, U, link, clear | K | unchanged, ⌘B/⌘I/⌘U |
| Match message font (42-word tip) | K, T | toolbar toggle, short tip; no cross-reference needed because Font is on the same page |
| + New signature | K | last row of the list |
| Refresh from Gmail + status | ⋯ | signature list ⋯ (header) › "Import from Gmail" per Google account; status shows as the row's muted value while running; errors inline |
| "Gmail differs" note | T | a "Gmail differs" pill on the affected signature, tip + ⋯ › Update from Gmail |
| Outlook signature hint (35 words) | T | tip on the provider glyph of Microsoft addresses in "Used for" |
| Signature for New emails / Replies & forwards (per identity) | M | `compose.sigDefaults`: group "Used for", one row per address: `address  [New ▾] [Replies ▾]` |
| Message font (6 buttons) | K | `compose.font`, a `Select` whose options render in their own face |
| Message size | K | `compose.fontSize` |
| Font sample box | R | the select previews each face and the composer shows the result |
| Undo send slider (0-30 s) | K | `compose.undoSend`, number stepper 0-30 with "s"; 0 shows "Off" |
| Send and mark done | K | `compose.sendAndMarkDone` |
| Snippets: list, + New, inline form | K | `compose.snippets`, row "Snippets · 4 ›" is a fold; list and form expand in place |
| Late scheduled sends (4 presets and a minutes field) | G, F | `compose.lateSends` under Compose › Advanced: one `Select` with the four current presets plus "Custom…", which shows a minutes field. Any existing value is kept |
| "When sends go out" note (59 words, no control) | T | tip on `general.openAtLogin` and on `compose.lateSends` |
| Group headings that repeat the row (UNDO SEND, REPLIES…) | R | redundant |

**Reading**

| Old item | Status | New home |
|---|---|---|
| Mark as read when opened | K | `reading.markRead` |
| Remote images (3 choice cards) | K | `reading.images`, segmented, same three values |
| Images from your organisation | K | `reading.imagesOrg`, shown only for "People you know"; detected domains → tip |
| People you email often + "at least N sent" | K | `reading.imagesFrequent`, same condition; switch plus a small select |
| Forged-sender note (32 words) | T | tip on `reading.imagesOrg` |
| Always load images from / Never load images from | F | `reading.imagesAllow`, `reading.imagesBlock` under Reading › Exceptions |

**Notifications (absorbs Splits)**

| Old item | Status | New home |
|---|---|---|
| Show notifications | K | `notify.enabled` |
| Notify for: inbox / each split, unread counts | K | `notify.splits`, one switch row per split, unread count as muted value |
| Empty-state warning | K | one muted line |
| Splits list (number, name, rule-error pill, unread) | G | merged into the Notify-for rows; the rule-error pill moves onto the split's row there |
| Open split editor / New split… | M | `notify.editSplits` row with two buttons |

**Time (was Sending's scheduling and reminders)**

| Old item | Status | New home |
|---|---|---|
| Your time zone (10 hard-coded) | K | `time.zone`, searchable `Select`, full IANA list, first option "Automatic (Asia/Kathmandu)" = `null` |
| Week starts | K | `time.weekStart` |
| Working hours (from, to) | K | `time.workHours` |
| Reminders: new reminders start as | K | `time.remindMode` |
| Default reminders (off / external) | K | `time.remindAuto` |
| Wait (1-7 days) | K | `time.remindDays` |
| Weekdays only | K | `time.remindWeekdays` |
| Try a time (field + live preview) | F | `time.try`, first row of the "Time words" fold |
| Parts of the day (4 times) | F | `time.parts` |
| "Later" (hours, round to, until) | F | `time.later` |
| Date order, weekend day + time | F | `time.dateOrder`, `time.weekend` |

**Shortcuts**

| Old item | Status | New home |
|---|---|---|
| New Email from anywhere (was General) | M | `shortcuts.global`, first row, above the search |
| Find a command or key | K | `.set-keys-search` unchanged |
| Instructions paragraph | T | tip on key chips; search placeholder |
| Reset to defaults + confirm | K | quiet button in the section header, inline confirm |
| Command rows, chips, ×, +, Reset, clash mark, changed dot, recorder, conflict panel | K | unchanged behaviour and classes; rows 32 px |

**AI** (groups in §6)

| Old item | Status | New home |
|---|---|---|
| Section lede (50 words) | R | narration |
| Provider (2 buttons with key dot) | K | `ai.provider`, segmented, ←/→ |
| API key: field + Save / saved, Replace…, Remove + sure? | K | `ai.key`; Remove is in ⋯ with an inline confirm; status note → inline value or error |
| Default model (search, refresh, list) | K | `ai.model`; the row shows the current model; ↵ expands the searchable list in place |
| Model for each job (8) + Reset all | F | `ai.jobs`, fold "Per job · 2 set"; `.ai-job-*` unchanged |
| Accounts: AI on/off | K | `ai.account:<id>`, one switch row per account |
| Writing style lead (91 words) | R | narration |
| Write in my style | K | `ai.style` |
| Writing notes per account (box, count, Save, Generate) | F | `ai.styleNotes:<id>`, fold row "Style notes" under each enabled account |
| Summary language, Translate to, Offer translation | K | `ai.summaryLanguage`, `ai.translateTo`, `ai.offerTranslation` |
| Automatic AI warning (62 words) | T | tip on `ai.autoSummaries` |
| Automatic summaries, Automatic categories | K | `ai.autoSummaries`, `ai.autoCategories` |
| Requests a day, Tokens a day | F | `ai.autoRequests`, `ai.autoTokens` under Automatic › Limits |
| Pause on low battery (checkbox) | F | `ai.autoBattery`, now a switch, same fold |
| Background status line | G | muted value on the `ai.autoSummaries` row ("12 today · paused") |
| AI categories editor | F | `ai.categories`, fold "Categories · 5" |
| Spend tiles, by feature, by model, OpenRouter total, Clear history | K, F | `ai.spend` row "Usage · $1.24 this month ›"; the fold holds today / all time, both lists, the OpenRouter total and Clear… |

**General (absorbs Appearance)**

| Old item | Status | New home |
|---|---|---|
| Theme (3 swatch cards) | M | `general.theme`, segmented Auto / Light / Dark |
| Sidebar collapse (was only ⌘\) | new row | `general.sidebar`, switch bound to `layout.sidebarCollapsed` |
| Open at login (46 words) | K | `general.openAtLogin` |
| Default mail app | K | `general.defaultMail` |
| Global hotkey | M | Shortcuts |

**What's New**

| Old item | Status | New home |
|---|---|---|
| Show what's new after updates | K | `whatsnew.show`, switch in the section header line |
| Find a change, version count | K | unchanged |
| Release list, pill, show older | K | unchanged (`.wn-*`) |

### 2.2 Neutral defaults (productization)

> **Deferred to a follow-up.** Not in this branch: `internalDomains` still defaults to the old
> list in `schema.ts` and `registry.rs`, there are no account-derived chips, and no migration
> (nor `migration.test.ts`, §8.1). The time zone and sample phrase items below are done.

- `internalDomains` default becomes `[]` (TS `DEFAULTS` and `registry.rs`). The effective list is
  the stored list plus domains derived from signed-in accounts, minus public mail domains
  (gmail.com, outlook.com, hotmail.com, live.com, yahoo.com, icloud.com, me.com, proton.me,
  protonmail.com, aol.com, gmx.com, zoho.com). Derived domains show as muted chips with the tip
  "From your accounts" and cannot be removed.
- **One-time migration, so the owner loses nothing:** if settings.json has no `internalDomains`
  key when the new version first runs, write the old default (`msinp.com`, `msi.com.np`) into it
  explicitly. New installs have no settings.json yet and get `[]`.
- Time zone: `when.homeZone: null` already means the Mac's zone. The picker lists
  `Intl.supportedValuesOf("timeZone")` with "Automatic" first.
- Sample phrase: "tomorrow 9am".

## 3. Visual system

Existing tokens only (`tokens.css`); dark mode needs nothing new.

**Sheet.** 980×760, unchanged scrim and shadow. Nav 200 px on `--paper`; content on `--surface`.
Content padding 28 px top, 32 px sides; rows in one centred column, `max-width: 600px`.

**Nav.** Search field (28 px) at the top. Items 30 px, `--text-md`. ⌘N hint right-aligned in
`--ink-3` (`--ink-2` on the active item). Active: `--accent-wash` fill, `--accent-ink` text.
A red 5 px dot on a nav item when its section has an unresolved error (sign-in needed, bad AI key).
Footer: version left, Esc right.

**Type.**

| Element | Style |
|---|---|
| Section title | `--font-display`, `--text-xl`, `--tracking-display`; 20 px below; optional action right-aligned |
| Group label | `--text-xs`, semibold, `--tracking-caps`, uppercase, `--ink-3`; 8 px above its container. Only when a section has two or more groups, never when it repeats a row label |
| Row label | `--text-md`, `--ink` |
| Value, secondary | `--text-sm`, `--ink-2` |
| Fold line, hints | `--text-sm`, `--ink-3` |

**Group.** Rows of a group share one container: `--surface-raised`, 1 px `--rule`, radius 8,
hairline `--rule` between rows. 24 px between groups. No container inside a container: anything
that expands (fold, editor, account detail) opens inside the same container on a `--sunken` tint,
indented 16 px.

**Row.** Min height 40 px, grid `1fr auto`, control right-aligned, 12 px side padding. Hover:
`--hover` background, and a 12 px ⓘ fades in after the label (120 ms) when the row has a tip. The
label carries `data-tip`; rows that are bound to a command also carry `data-cmd`.

**Controls** (fixed widths so right edges line up; height 26, radius `r-2`, `--text-sm`):

| Control | Size | Notes |
|---|---|---|
| Switch | 30×18 | the only boolean control; `--accent` when on |
| Select | 200 px | own listbox popover; type to filter when more than 8 options |
| Segmented | auto | 2-3 options; ←/→ |
| Text | 220 px | full row width for editors |
| Number | 72 px | with unit suffix ("s", "days") |
| Time | 72 px | |
| Chip list | wraps below the label, full width | "+ Add" opens a one-line field |
| Row action | ⋯ 24 px | visible on row hover or focus; always visible in a warning state |

**Fold.** A row shaped `Advanced ›` (or a named fold: "Time words", "Exceptions", "Per job").
`--ink-3`; the chevron rotates 90°, rows expand in 120 ms. Shows a count where useful and a
5 px `--accent` dot when any row inside differs from its default (tip "Changed inside"). Open
state per fold id in `localStorage` (try/catch). Class `.set-fold`, `aria-expanded`.

**Feedback.** No "Saved" in headings. On commit a 12 px ✓ in `--state-ok` fades in left of the
control for 900 ms. On failure the row shows one red line under it (`--state-danger`, `--text-sm`)
that stays until the next success; the control shakes once (`--dur-shake`). Every write, AI
included, goes through the same `useSetting` hook, so nothing fails silently.

**Confirms.** Inline row replacing the item: one sentence, [Cancel] and a `--state-danger` button
on the right. Esc cancels.

**Empty and loading.** Empty: one `--ink-3` line plus the add action. Loading (models, Gmail
import, usage): a one-line skeleton in place of the value. Zero results: `No match for "xyz"` and
Clear.

## 4. Copy

Labels are sentence case. Tips are one sentence, at most 110 characters. "—" means no tip.
Visible text other than labels is limited to the value hints and empty states listed here.

### Accounts

| Row | Control | Tip |
|---|---|---|
| *account* `me@acme.com` | sync text · ⋯ | glyph: "Google Workspace" / "Microsoft 365" |
| Sign in again / Update password | red button (when needed) or ⋯ | "Your provider signed Peregrine out; sign in to resume sync." |
| ⋯ › Remove… | confirm: "Remove me@acme.com? Local mail is deleted; nothing changes on the server." [Cancel] [Remove] | — |
| *address* `sales@acme.com` | name field · Default badge · ⋯ (Make default, Remove) | name: "Shown to recipients as the sender." · badge: "New mail starts from this address." |
| Add address… | address, name, [Add] | "Must already be a send-as alias with your provider." |
| Add account… | row | — |
| Keep mail offline | All mail / 1 year / 6 months / 3 months / 1 month (current values) | "Older messages still sync; their bodies download when opened." |
| Your domains | chips + add | "Mail from these counts as your team, for the Team split, images and reminders." |
| Advanced › From rules | `domain → address`, Add rule | "Mail to these domains starts from the chosen address." |

Empty From rules: "No rules yet". Remove-alias confirm: "Remove sales@acme.com?"

### Compose

| Row | Control | Tip |
|---|---|---|
| SIGNATURES · *signature* "Work" | preview · ⋯ (Rename, Duplicate, Delete) | — |
| "Gmail differs" pill | — | "Gmail's copy has changed; update from the ⋯ menu." |
| New signature… | row | — |
| header ⋯ › Import from Gmail | per Google account | "Copies your Gmail signature; edits here do not sync back." |
| Match message font (editor) | toggle "Aa" | "Use your message font instead of the signature's own." |
| Delete confirm | "Delete "Work"? 2 addresses will have no signature." | — |
| USED FOR · *address* | [New ▾] [Replies ▾] | New: "Signature on new messages." · Replies: "Signature on replies and forwards." · Microsoft glyph: "Outlook doesn't share its signature; create one here." |
| WRITING · Font | select | "What recipients see, and what the composer shows." |
| Size | select | — |
| Undo send | 0-30 s | "Holds each send this long so you can take it back." |
| Send and mark done | switch | "⌘↵ on a reply sends and marks it done, ⌘⇧↵ just sends; switched off, the two keys swap." |
| Snippets · N › | fold: list, New snippet…, form (Name, trigger, Text) | "Type the trigger in a message to insert the text." |
| Advanced › Ask before late sends | select + Custom… | "If the Mac slept through a scheduled send, ask before sending it this late." |

Empty states: "No signatures yet", "No snippets yet".

### Reading

| Row | Control | Tip |
|---|---|---|
| Mark as read when opened | switch | "U marks a conversation unread again." |
| Load remote images | Always / People you know / Never (current three values) | "Remote images can tell senders when and where you opened their mail." |
| ↳ From your domains | switch | "Only when the sender is verified, so forged addresses don't count." (plus the detected domains) |
| ↳ From people you email often | switch · "after [2] sent" | — |
| Exceptions › Always load from | chips | "Addresses or domains whose images always load." |
| Exceptions › Never load from | chips | "Addresses or domains whose images never load." |

### Notifications

| Row | Control | Tip |
|---|---|---|
| Notifications | switch | "One banner per new conversation in the splits below; muted ones never notify." |
| NOTIFY FOR · *split name* | unread count · switch · rule-error pill | pill: the rule error |
| (none on) | "No splits are on, so nothing will notify you." | — |
| Splits | [New split…] [Edit…] | "Opens the split editor and closes Settings." |

### Time

| Row | Control | Tip |
|---|---|---|
| Time zone | searchable select | "The zone typed times are read in." |
| Week starts on | Monday / Sunday / Saturday | — |
| Working hours | 07:00 – 20:00 | ""Later" and reminders land inside these hours." |
| REMINDERS · New reminders | If no reply / Regardless | "Whether a reminder fires only when nobody has replied." |
| Remind automatically | Off / Mail outside my domains | "Adds a reminder to every message you send outside your domains." |
| Wait | 1-7 days | — |
| Weekdays only | switch | "Reminders skip weekends." |
| Time words › Try a time | field, placeholder "tomorrow 9am", live result | "Type a phrase to see how it is read." |
| Morning / Afternoon / Evening / Night | 4 times | "What "tomorrow morning" and similar mean." |
| Later | [3] h · round to [15] min · until [22:00] | ""Later" adds this many hours, rounded, and never past the limit." |
| Dates read as | Day/Month / Month/Day | "How 3/4 is read." |
| Weekend | day + time | "When "this weekend" lands." |

### Shortcuts

| Row | Control | Tip |
|---|---|---|
| New email from anywhere | key chip · Record / Change · ⋯ Turn off | "Works even when Peregrine is in the background." |
| Search | placeholder "Find a command or key" | — |
| key chip | — | "Click to change." (× keeps "Remove", + keeps "Add another key") |
| Reset all… | header button; confirm "Reset every shortcut to its default?" | — |

### AI

| Row | Control | Tip |
|---|---|---|
| Provider | OpenRouter / Claude API, dot when a key is saved | "Where AI requests go; nothing else leaves your Mac." |
| API key | field + Save, or "Saved" · Replace… · ⋯ Remove | "Kept in the macOS Keychain and never shown again." |
| (no key) | "Add a key to turn on AI." | — |
| Model | current model · context · price; expands to the search | "Used for every AI job unless one is set under Per job." |
| Per job · N set › | 8 rows + Reset all | "Use a different model for one job." |
| ACCOUNTS · *account* | switch | "When off, this account's mail is never sent to a model." |
| ↳ Style notes › | text box, x/2000, Save (⌘↵), Generate from my sent mail | "How you write from this account; drafts follow it." |
| Write in my style | switch | "Drafts follow each account's style notes." |
| LANGUAGE · Summary language | select | — |
| Translate to | select | — |
| Offer translation | switch | "Shows Translate on mail that isn't in your language." |
| AUTOMATIC · Summaries | status value · switch | "Summarises new mail in the background, using your key within the daily limits." |
| Categories | switch | "Sorts new mail into your AI categories in the background." |
| Limits › Requests a day / Tokens a day / Pause on low battery | number, number, switch | "Background AI stops for the day at these limits." |
| Categories · N › | name + description rows, ×, Add | "The categories the sorter chooses from." |
| ANSWER CHIPS · Suggest answers with summaries | switch | "One extra request with a few excerpts of your earlier replies; ≈0.5–2¢ each, shown in Usage." |
| Prepare the likely reply | switch (on by default) | "Writes and checks the likeliest reply at once so it opens instantly; ≈1–3¢ each, shown in Usage." |
| Prepare answers for mail that needs me | switch; on needs Automatic › Summaries ("Turn on Automatic › Summaries first.") | "Prepares replies in the background for mail automatic summaries mark as needing you; ≈1–3¢ each." |
| ↳ Background replies a day | number 1–500 | "Background preparation stops for the day at this limit; ≈1–3¢ each, shown in Usage." |
| Learn from my picks and edits | switch | "Kept on this Mac and never sent." |
| Learned on this Mac › | "4,210 replies"; fold: Indexed, Top suggestion picked, Cost per sent reply, Prepared replies, Phrases it avoids (Remove), Learned from your edits (Add / Dismiss), Rebuild, Forget everything learned… (inline Confirm) | "What answer chips learned from your sent mail, picks and edits, kept on this Mac." |
| Usage | "$1.24 this month ›"; fold: Today, All time, By feature, By model, OpenRouter total, Clear history… | — |

The aria-labels "Write in my style" and `Search <provider> models` stay exactly as they are.

### General

| Row | Control | Tip |
|---|---|---|
| Appearance | Auto / Light / Dark | "Auto follows macOS." |
| Collapse sidebar | switch | — (`data-cmd` of the sidebar toggle shows ⌘\) |
| Open at login | switch | "Scheduled sends, snoozes and reminders only run while Peregrine is open." |
| Default mail app | [Make default] or "Default ✓" | "mailto: links open in Peregrine." |
| Advanced › Settings file | [Show in Finder] | "settings.json holds these settings; keys and tokens stay in the Keychain." |

### What's New

Header line: title, then "Show after updates" switch (tip "Opens the release notes once after
each update."). Search placeholder "Find a change". Everything else unchanged.

## 5. Keyboard model

### 5.1 Keys

| Key | Action |
|---|---|
| ⌘, | open at the last section this session (first time: Accounts); closes when open |
| ⌘1-⌘9 | jump to a section; ignored while the shortcut recorder is recording |
| J/K, ↓/↑ in the nav | move section, wrapping (unchanged) |
| → or ↵ in the nav | focus the first control of the section |
| ← in content, outside a field, select or segmented control | back to the nav |
| ↓/↑ in content, outside a field or open list | move to the next / previous row's control |
| Tab / ⇧Tab | native order through the rows |
| Space / ↵ | toggle a switch, open a fold, open a select or a ⋯ menu |
| ←/→ on a segmented control | change the choice |
| ⌘F or / (outside a field) | focus Settings search |
| Esc | blur a field → close a menu or inline confirm → clear the search → close Settings |

Unchanged inner keys: model search ↓/↑/↵, job-model menu ↓/↑/↵/Esc, provider ←/→, ⌘↵ saves style
notes, ⌘B/⌘I/⌘U in the signature editor, the recorder capturing every key.

Keyboard users get the tips too: `tooltip.ts` gains `showFor(el)`, called when a row's control
has had `:focus-visible` for 600 ms; any key or blur hides it.

### 5.2 Search

A field at the top of the nav, `.set-search`, placeholder "Search settings". It searches the
static row index of the registry (label, keywords, tip, section), so folded rows and sections
that are not rendered are found. Ranking: label prefix > label substring > keywords > tip. The
content column shows up to 12 results as `Section › Label` lines (`.set-result`); ↓/↑ move, ↵
jumps. Shortcut commands are indexed as `Shortcuts › Archive`. Filtering is synchronous.

**Jump** (shared with deep links): switch section, open the row's fold, scroll it into view,
focus its control, and wash the row with `--accent-wash` for 600 ms (`.is-flash`).

### 5.3 Palette and commands

| Command id | Palette title | Opens |
|---|---|---|
| `settings.open` (⌘,) | Settings | last section, else Accounts |
| `settings.accounts` | Settings: Accounts | accounts |
| `settings.compose` (new) | Settings: Compose | compose |
| `settings.identities` | Settings: Signatures | compose, row `compose.signatures` |
| `settings.reading` (new) | Settings: Reading | reading |
| `settings.notifications` (new) | Settings: Notifications | notifications |
| `settings.time` (new) | Settings: Time | time |
| `settings.reminders` | Settings: Reminders | time, row `time.remindMode` |
| `settings.shortcuts` | Settings: Keyboard shortcuts | shortcuts |
| `ai.settings` | AI settings | ai |
| `settings.general` (new) | Settings: General | general |
| `settings.appearance` | Settings: Appearance (light / dark) | general, row `general.theme` |
| `settings.whatsNew` | What's new in Peregrine | whatsnew |

Row-level palette entries come from registry rows marked `palette: true`
("Settings: Undo send", "Settings: Time zone", "Settings: Load remote images", "Settings: Open at
login", "Settings: AI key", "Settings: Your domains", about a dozen). They are palette items only,
not keymap commands: they are not rebindable and do not appear in the Shortcuts list or in
`inventory.json`.

`openSettings(section)` grows to `openSettings({ section?, row?, accountId? })`.
`AiFocus` keeps its shape and maps to rows: `key` → `ai.key` (Replace… field focused), `model` →
`ai.model` (list expanded, cursor in the search), `style` → `ai.styleNotes:<accountId>` (fold
open, cursor in the box).

### 5.4 DOM hooks

Kept as they are: `.set-sheet`; `.set-nav-item`, `.is-active > span`; `.set-key-row`,
`.is-recording`, `.set-key-title`, `.set-key-btn`, `.set-key-add`, `.set-keys-search`;
`.set-sig-body`; `.ai-job-pop`, `.ai-job-pick`, `.ai-job-model`, `.ai-btn--go`; `.wn-rel`,
`.wn-head`, `.wn-version`, `.wn-list`, `.wn-group`; aria-labels "Settings", "Settings sections",
"Write in my style", `Search <provider> models`.

Retired: `.set-help` (no help paragraphs exist). Cases that read it switch to the row label's
`data-tip`.

New: `.set-row[data-setting-id]`, `.set-fold`, `.set-search`, `.set-result`, `.is-flash`.

## 6. Registry API

Sections are a fixed list (they own the ⌘ keys). Groups are registered by the feature that owns
them, so adding a group never touches the panel, the nav or another feature's file.

```ts
// src/features/settings/registry.ts
export type SectionId =
  | "accounts" | "compose" | "reading" | "notifications" | "time"
  | "shortcuts" | "ai" | "general" | "whatsnew";

export interface SettingsCtx {
  accounts: AccountLive[];
  values: SettingsValues;
  ai: { configured: boolean; provider: AiProvider };
}

/** Static description of one row: the search, palette, deep-link and test index. */
export interface SettingRow {
  id: string;                 // "compose.undoSend"; per-entity rows use "ai.styleNotes:<id>"
  label: string;
  tip?: string;               // one sentence, <= 110 chars
  keywords?: string[];        // "unsend", "delay"
  fold?: string;              // fold id this row sits in; jump opens it
  keys?: SettingKey[];        // settings.json keys this row edits (coverage test, changed dot)
  palette?: boolean;          // also offer "Settings: <label>" in the palette
}

export interface SettingsGroup {
  id: string;                 // "ai.auto"
  section: SectionId;
  order: number;              // gaps of 10
  title?: string;             // shown only when the section has two or more groups
  when?: (ctx: SettingsCtx) => boolean;
  rows: SettingRow[];
  render: (ctx: SettingsCtx) => ReactNode;   // <Row id="…"> children only
}

export function registerSettingsGroup(g: SettingsGroup): void;   // throws on a duplicate id
export function groupsFor(section: SectionId, ctx: SettingsCtx): SettingsGroup[];
export function allRows(): (SettingRow & { section: SectionId; group: string })[];
```

`<Row id>` reads its label and tip from the registry, so copy lives in one place. Primitives in
`ui.tsx`: `Row`, `Switch`, `Select`, `Segmented`, `NumberField`, `TimeField`, `ChipList`, `Fold`,
`RowMenu`, `Confirm`, `useSetting`.

**AI groups** (each in its own file under `src/features/ai/settings/`, registered from
`src/features/ai/settings/index.ts`):

| Order | Group id | Rows | `when` |
|---|---|---|---|
| 10 | `ai.provider` | provider, key | always |
| 20 | `ai.model` | model, per job (fold) | configured |
| 30 | `ai.accounts` | per account, style notes (fold), write in my style | configured |
| 40 | `ai.language` | summary language, translate to, offer translation | configured |
| 50 | `ai.auto` | summaries, categories, limits (fold), categories editor (fold) | configured |
| 60 | `ai.chips` | answer chips: suggest, prepare, prepare for mail that needs me (+ a day), learn; learned on this Mac (fold) | configured and the backend knows chips (`ctx.ai.chips`) |
| 90 | `ai.usage` | usage (fold) | configured |

Orders 70-80 are free. A new group is one file that calls `registerSettingsGroup({ section:
"ai", order: 70, … })` and one import line in `index.ts`; no layout edit. Answer chips
(`chips.tsx`, docs/answer-chips.md §3.8) sits at 60.

`ai.css` keeps only AI widgets (model list, job menu). `ai-set-sec`, `ai-acc`, `ai-auto-row`,
`ai-switch`, `ai-help` are deleted.

## 7. Implementation plan

1. `registry.ts`, new primitives in `ui.tsx`, rewritten `settings.css` (target under 900 lines).
2. `SettingsPanel.tsx` becomes the shell only (nav, search, jump, banner); each section moves to
   `sections/<Id>.tsx` and registers its groups.
3. Sections in order: General, Reading, Notifications, Time, Compose, Accounts, Shortcuts, AI,
   What's New.
4. Defaults and migration (TS `DEFAULTS`, `registry.rs`, one-time `internalDomains` write).
   **Deferred** with §2.2.
5. `keys.ts` commands, `Shell.tsx` `openSettings`, palette row entries, `tooltip.ts` `showFor`.
6. Tests and e2e (§8), "after" screenshots (§9), CHANGELOG (§10).

Speed: opening Settings and switching section stay inside the 50 ms budget in `scripts/bench.sh
--ui`; add a bench line for section switch if none exists. No section does network work on mount
except the existing model list and usage fetches, which load behind skeletons.

Out of scope, noted: `src/features/snooze/SnoozedView.tsx` still has two native `title=`
attributes (lines 269 and 298).

## 8. Test plan

### 8.1 vitest (`pnpm typecheck && pnpm test`)

- `registry.test.ts`
  - group ids and row ids are unique; every group's section exists;
  - every row with a tip: at most 110 characters, one sentence, no "Settings →" cross-reference;
  - **coverage:** every key of `DEFAULTS` appears in some row's `keys`, except an explicit
    allow-list (`keys.bindings`, `app.lastSeenVersion`, `compose.defaultIdentityId` if the Default
    badge row does not list it, `ai.models`, `ai.anthropic.*` as covered by `ai.model`/`ai.jobs`).
    This is the "nothing lost" guard;
  - AI groups sort by `order`, and a group registered at order 60 renders between `ai.auto` and
    `ai.usage` without touching other files.
- `narration.test.tsx`: render each section with `mockSettings`; assert there is no `<p>` outside
  editors and What's New, no `.set-help`, no `[title]`, and visible non-label text is under 25
  words per section.
- `search.test.ts`: ranking order, folded rows are found, no match returns empty, "undo" finds
  `compose.undoSend` first.
- `ui.test.tsx`: `Fold` remembers its state and shows the changed dot; `Select` filters and
  handles ↓/↑/↵/Esc; `Segmented` ←/→; `useSetting` shows ✓ on success and the inline error on
  failure; `Confirm` Esc cancels.
- `migration.test.ts` (**deferred** with §2.2): absent `internalDomains` → old default written once; present → untouched;
  derived domains exclude public mail domains.
- Update existing suites to the new structure: `settings.test.ts`, `imageSettings.test.tsx`,
  `nativeSettings.test.tsx`, `offline.test.tsx`, `signatureLibrary.test.tsx`,
  `signatureImport.test.tsx`, `whatsNewRender.test.tsx`, `ai/jobModels.test.tsx`,
  `ai/autoAi.test.tsx`, `ai/style.test.tsx`, `ai/spend.test.ts`.
- `(cd src-tauri && cargo test --lib)` for the `registry.rs` default change.

### 8.2 e2e (`pnpm e2e:shortcuts`, both browser engines, must stay green)

Existing cases to update in `tests/e2e-shortcuts/cases`:

| Case | Change |
|---|---|
| `ai-search-palette.mjs` 2429 (⌘ order) | ⌘1-⌘9 = Accounts, Compose, Reading, Notifications, Time, Shortcuts, AI, General, What's New; ⌘0 does nothing |
| 400-416 (palette → section) | labels: "Identities" → "Compose", "Sending" → "Time" for Reminder settings, "Appearance" → "General"; add the five new entries |
| 2440 (J/K/↓/↑ nav) | nine items; wrap points change |
| 1458-1638, 2895 (AI cards → AI) | same targets; `style` now asserts the Style notes fold is open and the box focused |
| 2556 (job-model menu) | open the "Per job" fold first |
| 2481-2530 (What's New) | add reaching it with ⌘9 |
| 2608-2636, 2824-2882, smoke 96/121, held-keys 522/538 | Shortcuts list is unchanged; only the section key changes (⌘6) |
| `compose.mjs` 1500 (Match message font + Undo) | signatures are under Compose; `.set-sig-body` unchanged |
| `navigation.mjs` 179/472/526/545 and the "do nothing over Settings" cases | re-run; adjust only where they name a section or read `.set-help` |

New cases and `annotations.mjs` cells:

- `settings.search@settings`: ⌘F and `/` focus it, ↓/↵ jumps to a folded row and opens the fold,
  Esc clears then closes.
- `settings.fold@settings`: Space opens and closes a fold; state survives reopening Settings.
- `settings.contentKeys@settings`: → from the nav, ↓/↑ between rows, ← back to the nav; J/K typed
  in a text field stay in the field.
- `settings.deepLink@palette`: "Settings: Undo send" lands on the row with `.is-flash`.
- `settings.sectionKeys@settings`: ⌘9 opens What's New; ⌘0 changes nothing.
- `settings.open@*`: reopening returns to the last section.

Regenerate `inventory.json` (`node tests/e2e-shortcuts/inventory.mjs`) for the five new commands.

## 9. Screenshot checklist

Reuse the audit script (`shots.mjs`, change `OUT` to `build/settings-shots/after/`), 1440×900,
mock flags `?threads=300&newmail=0&ai=configured`, light and dark, viewport and full-height.

States beyond the sections use more mock flags: `needsauth=1` (sign-in needed), no `ai` (no key),
`settingsfail=<key>` (a write that fails), `settingswarn=1` (ignored settings), `spliterror=1`
(a split with a rule error). Shot names: `state-<name>-<light|dark>.png`.

- [x] Each of the nine sections, folds closed (18 shots + 18 full)
- [x] Each section with every fold open
- [x] Accounts: one account expanded; sign-in needed; remove confirm
- [x] Compose: signature editor open; "Gmail differs" pill; snippets fold with the form
- [x] Reading: "People you know" (nested rows) and "Never"
- [x] Notifications: nothing selected; a split with a rule error
- [ ] Time: Time words open with a typed phrase (shot: open, with a hover tip on Later)
- [ ] Shortcuts: recording; a clash; search with no match (no-match not shot)
- [x] AI: no key; key saved; model list open; Per job open; Style notes open; Usage open; a save error
- [x] Search: results; no match
- [x] A row hover showing ⓘ and its tip; a tip shown from keyboard focus
- [x] Ignored-settings banner, closed and with Details open
- [ ] `metrics.json` after: narration words per section (target under 25), scroll height (target
      one screen with folds closed, except Shortcuts and What's New), `[title]` count 0

Compare against `build/settings-shots/before/` and attach both to the PR.

## 10. CHANGELOG entry

```markdown
## Unreleased

Settings, rebuilt: one line per setting, details on hover, and the rare stuff folded away.

### New
- Search Settings: `⌘F` (or `/`) inside Settings finds any setting by name, including ones tucked
  into a fold, and `↵` takes you to it.
- `⌘K` now has an entry for every Settings section and for common settings ("Settings: Undo send",
  "Settings: Time zone", "Settings: Load remote images").
- General has a "Collapse sidebar" switch (still `⌘\`).

### Improved
- Settings is nine sections instead of eleven, each on a key: `⌘1` Accounts, `⌘2` Compose,
  `⌘3` Reading, `⌘4` Notifications, `⌘5` Time, `⌘6` Shortcuts, `⌘7` AI, `⌘8` General,
  `⌘9` What's New. `⌘,` reopens the section you were last in.
- The explanations under every setting are gone. Hover a setting's name (or rest on it with the
  keyboard) for a one-line description.
- Settings you rarely touch sit behind a fold (Advanced, Time words, Exceptions, Per job, Limits).
  A dot on a closed fold means something inside is changed from its default.
- Where things moved: signatures, message font, undo send and snippets are together in Compose;
  names, aliases, From rules and "Your domains" (was Internal domains) are in Accounts; time zone,
  working hours and reminders are in Time; theme is in General; the "New email from anywhere"
  hotkey is in Shortcuts; split editing is under Notifications.
- Time zone offers every zone and follows your Mac by default.
- AI settings look and behave like the rest of Settings, and every change confirms with a tick or
  shows its error next to the setting.
- From the keyboard: `→` moves from the section list into the settings, `↓` / `↑` move between
  them, `←` goes back.

### Under the hood
- Settings sections are built from a registry, so a feature adds its settings without editing
  the Settings panel.
- "Your domains" starts empty on new installs and includes the domains of your signed-in accounts
  automatically; existing set-ups keep their current list.
```
