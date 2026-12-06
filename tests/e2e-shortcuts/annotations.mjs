// Hand-written half of the shortcut inventory: for every keymap command (whose ids, titles,
// default keys and handler sites the generator reads from the code, see inventory.mjs) the
// contexts it must work in, the contexts where it must do nothing, and the effect a test
// should observe. Effects come from reading the handlers; "code:" notes record where the code
// as written may disagree with the expectation (a test will settle it).
//
// The generator fails when a command in the code has no entry here, or an entry names a
// command, context or source text that no longer exists, so this file cannot silently rot.

/** Where a shortcut can be pressed. Each test sets one up before pressing. */
export const CONTEXTS = {
  list: "A mail list (Inbox, splits off), nothing open, focus on the page (not in a field)",
  thread: "A conversation open (Enter on a row)",
  search: "Search active (/ then Enter), results listed, focus out of the field",
  selection: "Rows checked with X / ⇧J / ⇧K in a list",
  "select-all": "Every row of the view selected with ⌘A",
  split: "Split inbox on (?splits default), a split tab active, nothing open",
  drafts: "Drafts view (G D)",
  snoozed: "Reminders view (G H) with at least one reminder",
  "snoozed-thread": "A conversation opened from Reminders (Enter on a row)",
  scheduled: "Scheduled panel (G O) with at least one scheduled send",
  composer: "Composer open (C / R / F), focus inside it",
  "ai-bar": "AI bar open in the composer (⌘J)",
  "ai-summary": "Summary card shown in an open conversation (⇧S)",
  typing: "Focus in a text field outside the composer: search field, palette input, settings field",
  palette: "Command palette open (⌘K)",
  sheet: "Shortcut sheet open (?)",
  settings: "Settings open (⌘,)",
  "move-picker": "Move or label picker open (L)",
  "when-picker": "Remind me / send-later time picker open (H, ⌘⇧L); the caret is in its time field",
  "ai-ask": "Ask your inbox open (⇧A)",
  "split-editor": "Edit splits open (palette: Edit splits…)",
  "add-account": "The Add-account modal open (sidebar + Add account, or Settings → Accounts → Add account)",
  "ai-card": "An AI error card's or toast's 'AI settings' / 'Choose a model' (summary card, AI bar, ⇧A without a key)",
  "composer-summary": "A reply composer and a summary card both open in a conversation",
  "confirm-dialog": "A confirm dialog in a conversation (unsubscribe by email / web)",
  "late-prompt": "A scheduled send the Mac slept through is waiting for an answer (?latesend=1)",
  "password-prompt": "The IMAP password prompt (ACC-9) open: ?imap=needsauth, palette 'Enter password again…'",
  "no-ai-key": "AI not configured (?ai= absent)",
  find: "The find bar open in a conversation (⌘F; ?findthread=1 is the long fixture), focus in its field unless the case moves it back to the conversation",
  "update-note": "The one-time 'Updated to <version>' toast at launch after a version change (stored app.lastSeenVersion differs); its 'What’s new' action",
  chips: "A conversation open with its summary card and ready answer chips (?chips=1, fixture 'PO approval' on top), focus on the page",
  "chip-question": "An answer chip's one question open in the card (fixture 1, chip 2), focus in its field",
  "chip-combine": "The answer-each sheet open in the card (?chips=1, fixture 'Year-end plans', chip 1), focus in the sheet",
  "chip-draft": "A reply composer holding an answer-chip draft (?chips=1), focus in the body",
  focus: "Focus mode on the inbox (G F): sidebar and list hidden, one conversation of the walk on screen, the focus bar's 'N left'",
  "focus-end": "Focus mode's end card: nothing undecided ahead (a small inbox walked to its end, ?threads=3), no conversation on screen",
  "focus-checkpoint": "Focus mode's checkpoint card (Smart): Needs you, New today and This week decided, backlog left ('You’re caught up on this week'), no conversation on screen",
  "think-later": "The Think later view (G L) with conversations on the pile (?pile=3 parks three at start), nothing open",
  sidebar: "Focus inside the sidebar (Tab from the page into it, or a rail flyout open), docs/sidebar-redesign.md §8.2",
  insights: "The Insights page (G Y; ?insights=rich is the seasoned user), its numbers in (data-insights-ready), a card focused, docs/insights.md §4",
  "pane-list": "Reading pane on (?pane=right, docs/reading-pane.md): list, cursor's conversation beside it, the keyboard in the list region (data-pane-region=list)",
  pane: "Reading pane on, the keyboard in the pane region (↵ on a row: data-pane-region=pane), the list still on screen",
  "pane-selection": "Reading pane on, rows checked with X in the list (the pane shows the selection card)",
  "pane-narrow": "Reading pane on in a window too narrow for it (800 px: main area under 764 px): one column, behaves as list / thread",
  attachments: "An attachment chip focused in a conversation with files on two messages (?attach=multi, A pressed), docs/attachments.md §3.2",
  preview: "The mock's Quick Look stub open over a conversation ([data-mock-preview]; the real QLPreviewPanel is key and takes every key)",
  "composer-attachments": "A composer attachment chip focused (F on a conversation with files, then ⌥⌘A)",
};

/** The five test groups the suite is split into (one agent / one case file each). */
export const GROUPS = ["navigation", "triage", "compose", "ai-search-palette", "reading-and-misc"];

// Every dialog that owns the screen. A command inert "in modals" must be inert in each of these,
// so a new modal added here gets a cell (and a case) for every such command.
const MODALS = ["palette", "sheet", "settings", "move-picker", "when-picker", "ai-ask", "split-editor", "add-account"];
const LISTISH = ["list", "thread", "search"];

// Answer chips: where a bare digit / 0 must do nothing (docs/answer-chips.md §4.4). Contexts with
// no conversation open have no chip row; the rest have one under a modal, a field or a composer.
const CHIP_INERT = ["thread", "list", "search", "selection", "select-all", "drafts", "composer", "composer-summary", "ai-bar", "typing", "palette", "sheet", "settings", "move-picker", "when-picker", "ai-ask", "add-account", "find", "no-ai-key", "chip-question", "chip-draft"];
const CHIP_MOVE_INERT = ["thread", "list", "composer", "typing", "find", "settings", "chip-question", "chip-draft"];

// Shorthands. works: contexts where the effect must happen; inert: where nothing may happen.
// effect: one string, or { context: string } where it differs by context.
const c = (testGroup, works, inert, effect, notes) => ({ testGroup, works, inert, effect, ...(notes ? { notes } : {}) });

export const COMMANDS = {
  // ── navigation ────────────────────────────────────────────────────────
  "nav.down": c("navigation", ["list", "thread", "search", "split", "selection", "snoozed", "snoozed-thread", "scheduled", "focus"], ["typing", "composer", "sheet", "settings", "move-picker", "when-picker", "add-account"], {
    focus: "skip: the next conversation of the walk opens; the skipped one stays where it is and still counts as left ('N left · 1 skipped')",
    list: "cursor moves to the next row (aria-selected), list scrolls to keep it visible",
    thread: "the next conversation opens in place (READ-5, from the prefetch cache)",
    search: "cursor moves to the next result",
    split: "cursor moves within the split",
    selection: "cursor moves; the checked rows stay checked",
    snoozed: "cursor moves to the next reminder row (the Reminders view's own handler)",
    "snoozed-thread": "the next conversation of Reminders opens in place (its order, not the role view's rows); Esc returns to Reminders on it",
    scheduled: "cursor moves to the next scheduled send (ScheduledView's own handler)",
  }, "J and ↓. In the palette / pickers ↓ is their own list key (see localKeys)."),
  "nav.up": c("navigation", ["list", "thread", "search", "split", "selection", "snoozed", "snoozed-thread", "scheduled", "focus"], ["typing", "composer", "sheet", "settings", "move-picker", "when-picker", "add-account"], "mirror of nav.down: previous row / previous conversation; stops at the first row. In focus: back to the previous undecided conversation (a skipped one included)"),
  "thread.open": c("navigation", ["list", "search", "split", "drafts", "snoozed", "scheduled", "focus-end", "focus-checkpoint"], ["typing", "sheet", "settings"], {
    "focus-checkpoint": "keep going: the walk carries on into the backlog (the first backlog conversation opens); with skipped ones in this week's sections, those first",
    "focus-end": "with skipped conversations: the walk goes through them again from the first (never opens the hidden list's cursor row)",
    list: "the cursor row's conversation opens (article.tv[data-thread-id] = row id), list hidden",
    search: "the result opens; the query is saved to recent searches",
    split: "the cursor row opens",
    drafts: "a draft row resumes in the composer (CMP-7); a thread without a draft opens as a conversation",
    snoozed: "the conversation of the cursor reminder opens",
    scheduled: "Enter: the scheduled message opens in the composer for editing (no longer scheduled until re-sent); Space is inert there (never un-schedules a send)",
  }, "Enter, Space and O (Gmail's open key). In an open conversation thread.open declines: Enter becomes compose.replyAll, Space attachment.quicklook and O thread.toggleMessage. In Scheduled only Enter edits (Space and O are inert). Holding Space in a list opens once; its key repeat is swallowed (no Quick Look / page down in the conversation it opened). Enter/Space on a control reached with Tab (focus-visible button or link) press that control instead of any shortcut."),
  "nav.back": c("navigation", ["thread", "search", "selection", "composer", "ai-summary", "composer-summary", "ai-bar", "typing", ...MODALS, "late-prompt", "confirm-dialog", "find", "focus", "focus-checkpoint"], ["list"], {
    "focus-checkpoint": "stop here: focus ends, the list is back (no summary toast: the card was the summary)",
    focus: "focus ends: sidebar and list come back, the cursor on the conversation that was on screen (a composer, summary card or find bar over it closes first)",
    thread: "the conversation closes; the list shows with the cursor on that row",
    find: "focus back in the conversation (after a click into a message): the find bar closes first (highlights cleared), the conversation stays; the next Esc closes it",
    search: "search closes; the view and cursor it was opened from come back",
    selection: "the selection clears (rows unchecked), nothing else",
    composer: "the composer closes and keeps the draft (no toast)",
    "ai-summary": "the summary card closes first; the conversation stays open",
    "composer-summary": "focus in the composer: the composer closes, the card stays; focus elsewhere: the card closes first, then the composer (whichever opened first)",
    "add-account": "the Add-account modal closes first; a reply composer, a summary card and the conversation under it stay",
    "ai-bar": "the AI card closes (a result is kept, a streaming round stops); the composer stays",
    typing: "search field: first Esc dismisses suggestions, next leaves search; settings field: blurs the field first",
    palette: "palette closes", sheet: "sheet closes", settings: "settings closes", "move-picker": "picker closes, nothing moved",
    "when-picker": "picker closes, no reminder set", "ai-ask": "Ask closes", "split-editor": "editor closes, nothing saved",
    "late-prompt": "keeps the late send scheduled (once the prompt has been up 600 ms)", "confirm-dialog": "dialog closes, nothing sent",
  }, "Escape is the one key that passes through text fields (dispatchKey). Handlers stack: the newest open layer closes first."),
  "go.inbox": c("navigation", ["list", "thread", "search", "selection", "snoozed", "scheduled"], ["typing", "composer", "sheet", "palette", "settings", "add-account"], "title becomes Inbox (G then I within 1.2 s; the chord hint shows G while pending)", "go.* are gated on the shell's modal flag: over Settings (focus on a nav button) they must not switch the view underneath."),
  "go.starred": c("navigation", ["list", "thread"], ["typing", "composer", "sheet", "settings"], "title becomes Starred"),
  "go.sent": c("navigation", ["list", "thread"], ["typing", "composer", "sheet", "settings"], "title becomes Sent"),
  "go.drafts": c("navigation", ["list", "thread"], ["typing", "composer", "sheet", "settings"], "title becomes Drafts"),
  "go.all": c("navigation", ["list", "thread"], ["typing", "composer", "sheet", "settings"], "title becomes All mail (Done)"),
  "go.trash": c("navigation", ["list", "thread"], ["typing", "composer", "sheet", "settings"], "title becomes Trash"),
  "go.spam": c("navigation", ["list", "thread"], ["typing", "composer", "sheet", "settings"], "title becomes Spam"),
  "go.snoozed": c("navigation", ["list", "thread", "scheduled"], ["typing", "composer", "sheet", "settings"], "Reminders view: every reminder with the bell and its mode (or 'No reminders.')"),
  "go.scheduled": c("navigation", ["list", "thread", "snoozed"], ["typing", "composer", "sheet", "settings"], "Scheduled panel replaces the list; any open conversation and selection close"),
  "split.next": c("navigation", ["split"], ["thread", "list", "typing", "composer", ...MODALS], "the next split tab becomes active (wraps); its rows show", "Tab. Inert means: the keymap declines (no splits / a conversation open) and Tab does browser focus traversal instead."),
  "split.prev": c("navigation", ["split"], ["thread", "list", "typing", "composer", ...MODALS], "the previous split tab becomes active (wraps)"),
  "layout.toggleSidebar": c("navigation", ["list", "thread", "search", "palette"], ["typing", "composer", "sheet", "settings"], {
    list: "the sidebar collapses to the icon rail (:root[data-sidebar=collapsed], .sb 78 px wide); again: expands. The list keeps its cursor and rows and widens",
    thread: "the rail toggles; the open conversation stays open and re-measures to the new width",
    search: "the rail toggles; the results and the query stay",
    palette: "palette \"Toggle sidebar\": the rail toggles after the palette closes",
  }, "⌘B and ⌘\\ (by key position too); every case runs with each chord. In the composer body ⌘B is bold and ⌘\\ clears formatting; in To / Subject both do nothing. After a click into a message (focus handed back) both toggle. Persists as layout.sidebarCollapsed; applied before the first paint after a reload. Gated on the shell's modal flag like go.*."),

  // Focus mode and Think later (docs/focus-mode.md)
  "focus.toggle": c("navigation", ["list", "split", "think-later", "focus", "focus-end"], ["typing", "composer", "sheet", "settings"], {
    list: "focus mode on the inbox: sidebar and list hidden, the first conversation of the walk open (smart order: people writing to you first), the bar shows 'N left'",
    split: "focus walks the current split",
    "think-later": "focus walks the Think later pile; T there means 'back to the Inbox'",
    focus: "G F again leaves focus (as Esc)",
    "focus-end": "leaves focus from the end card",
  }, "G then F. Search results, Drafts, Reminders, Scheduled, Sent, Trash and Spam answer with a toast ('Focus works on Inbox, a split, a mailbox or Think later')."),
  "go.thinkLater": c("navigation", ["list", "thread", "focus"], ["typing", "composer", "sheet", "settings"], "title becomes Think later (the pile, newest first); from focus it ends the walk first", "G then L"),
  // docs/delight-and-focus.md §4.4
  "focus.nextSection": c("navigation", ["focus"], ["list", "thread", "search", "typing", "composer", "settings", "palette", "move-picker", "confirm-dialog", "focus-checkpoint", "focus-end"], "the rest of the current section counts as skipped; the section pill (data-focus-section) changes and the conversation on screen is the next section's first", "]"),
  "focus.prevSection": c("navigation", ["focus"], ["list", "thread", "search", "typing", "composer", "settings", "palette", "move-picker", "confirm-dialog", "focus-checkpoint", "focus-end"], "the section pill changes to the previous non-empty section and the conversation on screen is its first undecided one", "["),
  // docs/insights.md §1
  "go.insights": c("navigation", ["list", "thread", "split", "search", "think-later", "sidebar", "focus-end", "insights"], ["focus", "typing", "composer", "settings", "palette", "confirm-dialog", "chip-draft"], {
    list: "the Insights page covers the list and reader (the sidebar stays), its numbers painted; Esc or G Y again: the same view, cursor and scroll as before, no request",
    insights: "G Y again leaves (as Esc); any other G key leaves for that view",
    "focus-end": "Insights over Focus's end card; Esc: the end card again",
  }, "G then Y. Inert means: the keymap's go.insights is off there (a walk with a conversation on screen, the composer, every dialog) or the key is typed into a field."),
  "progress.open": c("reading-and-misc", ["palette"], [], "palette only (Show your week): the Your week dialog opens; Esc closes it"),

  // ── triage ────────────────────────────────────────────────────────────
  "triage.archive": c("triage", ["list", "thread", "search", "selection", "select-all", "split", "snoozed-thread", "focus"], ["typing", "composer", ...MODALS, "snoozed", "scheduled", "focus-end", "focus-checkpoint"], {
    focus: "a decision: marked done, the walk's next conversation opens (its order, not the list's) and 'N left' drops by one. On the end card E does nothing (the hidden list's cursor row is never touched)",
    list: "the cursor row leaves the list, cursor lands on the next row; no toast (P4: the row leaving is the feedback), Z undoes",
    thread: "the conversation is marked done and the next one opens (NAV-2)",
    search: "the result is marked done (stays or leaves per the query); when it stays listed, a 'Marked done · Z' toast says so",
    selection: "every checked row leaves; selection clears",
    "select-all": "every row of the view is marked done (Rust lists the rest); undo toast",
    split: "the row leaves the split",
    "snoozed-thread": "the next conversation in Reminders' order opens (the one J would open), not the role view's next row; none left: back to Reminders",
  }, "E"),
  "triage.trash": c("triage", ["list", "thread", "selection", "select-all", "snoozed-thread"], ["typing", "composer", ...MODALS, "snoozed", "scheduled"], {
    list: "rows go to Trash, leave the view, undo toast",
    thread: "the open conversation goes to Trash and the next one opens; undo toast",
    selection: "the checked rows go to Trash and leave the view; undo toast",
    "select-all": "every row of the view goes to Trash; undo toast",
    "snoozed-thread": "the conversation goes to Trash and the next one in Reminders' order opens",
  }, "#"),
  "triage.unread": c("triage", ["list", "thread", "selection", "select-all"], ["typing", "composer", ...MODALS, "snoozed", "scheduled"], "unread toggles (row--unread class); in a conversation it marks it unread and the conversation stays open", "U"),
  "triage.star": c("triage", ["list", "thread", "selection", "select-all", "search"], ["typing", "composer", ...MODALS, "snoozed", "scheduled"], "star toggles (row-glyph--star); a second S unstars", "S"),
  "triage.spam": c("triage", ["list", "thread", "selection"], ["typing", "composer", ...MODALS, "snoozed", "scheduled"], "rows go to Spam and leave the view; undo toast", "!"),
  "triage.move": c("triage", ["list", "thread", "selection", "select-all"], ["typing", "composer", ...MODALS, "snoozed", "scheduled"], "the Move or label picker opens for the targets", "L"),
  "triage.undo": c("triage", ["list", "thread", "search", "focus", "snoozed", "think-later"], ["typing", "composer", ...MODALS, "scheduled"], "the last triage / Remind me / mute / one-click unsubscribe / Think later is undone: rows come back with their prior labels, toast 'Undone'. In focus the walk goes back to that conversation and 'N left' grows by one. In Reminders a reminder removed (⌫) or changed (H) there comes back ('Reminder put back'); in Think later a conversation H took off the pile goes back on it", "Z"),
  "thread.mute": c("triage", ["list", "thread", "selection", "select-all"], ["typing", "composer", ...MODALS, "snoozed", "scheduled"], "rows get the muted glyph and are archived; toast 'Muted · later replies skip the inbox'; on already-muted rows M unmutes", "M"),
  "thread.unmute": c("triage", ["palette"], [], "palette only: unmutes the targets, or toast 'Not muted'"),
  "snooze.open": c("triage", ["list", "thread", "selection", "select-all", "snoozed", "scheduled", "focus", "think-later"], ["typing", "composer", "sheet", "settings"], {
    list: "the Remind me picker opens for the cursor row ('Remind me · if no reply'; 'Change reminder' with 'Now …' and Remove on one that has a reminder); a time: in an inbox view the row leaves it, toast 'Reminder <time> · if no reply' (Z undoes); outside every inbox (Sent, All mail) nothing leaves and the bell shows",
    thread: "the Remind me picker opens for the conversation; a time: it leaves the Inbox and the next opens",
    selection: "the Remind me picker opens for the checked rows ('Remind me about N conversations')",
    "select-all": "the Remind me picker opens for every row of the view",
    snoozed: "change the time: the picker opens for the cursor reminder ('Change reminder'); Z puts the old time back",
    "think-later": "the Remind me picker for the cursor row; a time takes it off the pile (toast '… · off your Think later pile'); Z puts it back on the pile",
    scheduled: "reschedule: the When picker opens for the cursor send (if it can be rescheduled)",
    focus: "a decision: the Remind me picker for the walk's conversation; a time sets it, the next opens, 'N left' drops by one; the end card counts 'N reminders set'",
  }, "H. One picker in every context (docs/remind-me.md); in focus it is a decision (focus.mjs)."),
  "thinkLater.toggle": c("triage", ["list", "thread", "selection", "split", "focus", "think-later"], ["typing", "composer", "sheet", "settings", "focus-end"], {
    list: "the cursor row goes on the Think later pile: it leaves the inbox at once (nothing moves on the server), the cursor lands on the next row, toast 'Think later · Z' with 'Set a time'",
    thread: "the open conversation goes on the pile and the next one opens",
    selection: "every checked row goes on the pile and leaves the list",
    split: "the row leaves the split",
    focus: "a decision: on the pile, the walk's next conversation opens, 'N left' drops by one",
    "think-later": "back to the Inbox: the row leaves the pile view, toast 'Back in your Inbox'",
    "focus-end": "nothing (no conversation on screen; the hidden list is never touched)",
  }, "T (⇧T is Translate, G T is Sent)"),
  "thinkLater.until": c("triage", ["list", "thread", "focus", "think-later"], ["typing", "composer", "settings", "focus-end"], "the When picker 'Think later until' opens for the targets; a time parks them with that resurfacing time (the pile row shows 'Back <time>')", "⌥T"),
  "snooze.cancel": c("triage", ["snoozed"], ["list", "thread", "typing"], "the cursor reminder is removed: the row leaves Reminders; one that was out of the inbox is back in it ('Reminder removed · back in your Inbox')", "⌫, shared with scheduled.cancel (each only has a handler in its own view)"),
  "select.toggle": c("triage", ["list", "search", "split", "select-all"], ["thread", "typing", "composer", ...MODALS], "the cursor row is checked / unchecked (row--checked; 'N selected' in the bar). After ⌘A it excludes the row.", "X"),
  "select.extendDown": c("triage", ["list", "search", "selection"], ["thread", "typing", "composer", ...MODALS], "the cursor row and the next are checked; cursor moves down", "⇧J, ⇧↓"),
  "select.extendUp": c("triage", ["list", "search", "selection"], ["thread", "typing", "composer", ...MODALS], "the cursor row and the previous are checked; cursor moves up", "⇧K, ⇧↑"),
  "select.all": c("triage", ["list", "search", "split"], ["thread", "typing", "composer", ...MODALS], "every row is checked; the bar shows the view's total 'N selected' (beyond the loaded page)", "⌘A. In a text field ⌘A selects the text instead."),

  // ── compose ───────────────────────────────────────────────────────────
  "compose.new": c("compose", ["list", "thread", "search", "selection", "snoozed", "scheduled"], ["typing", "composer", ...MODALS], "composer 'New message' opens with focus in To; a second C refocuses the open one", "C, or ⌘N (File → New Email in the macOS menu bar; a real key equivalent there, so it also works from a field)"),
  "compose.reply": c("compose", ["list", "thread", "search", "focus"], ["typing", "composer", ...MODALS], "composer 'Reply' opens on the cursor row's / open conversation, focus in the body. In focus: on the walk's conversation; ⌘↵ sends and the next conversation opens", "R"),
  "compose.replyAll": c("compose", ["thread"], ["list", "typing", "composer", ...MODALS], "composer 'Reply all' opens on the open conversation", "Enter inside a conversation (in the list Enter opens instead)"),
  "compose.forward": c("compose", ["list", "thread"], ["typing", "composer", ...MODALS], "composer 'Forward' opens", "F"),
  "composer.send": c("compose", ["composer"], ["list", "thread", "typing"], "the composer closes and the send is queued (undo-send toast); on a reply with Settings → Compose → Send and mark done on (the default) the conversation is marked done at once and the view moves on like E (\"Sent and marked done\"); off: it just sends and you stay. Nothing moves when the undo window ends. With no recipient: an inline problem, composer stays; the wrong-From warning asks for a second, fresh ⌘↵ (a held key's repeat never confirms it)", "⌘↵. Only reaches the keymap from inside the composer (its onKeyDown runs COMPOSER_COMMANDS, never on a key repeat)."),
  "composer.sendAlt": c("compose", ["composer"], ["list", "thread", "typing"], "the other send: on a reply it does the opposite of ⌘↵ about marking the conversation done (setting on: just sends and you stay; off: sends and marks done, moving on like E); on new mail it sends like ⌘↵. Confirms Send later the same way.", "⌘⇧↵. Composer-only like ⌘↵ (COMPOSER_COMMANDS, never on a key repeat)."),
  "composer.sendLater": c("compose", ["composer"], ["list", "thread"], "the Send later time picker opens in the composer; picking a time schedules the send", "⌘⇧L"),
  "composer.remind": c("compose", ["composer", "when-picker"], ["list", "thread"], {
    composer: "the Remind picker opens in the composer ('Remind me · if no reply'); typing a time ('2d', 'tom 9am') or ⌘1–⌘4 sets the reminder chip in the footer ('Mon 7 Dec, 09:00 · if no reply'); ↵ / × / ⇧Tab → Remove clear it",
    "when-picker": "with the Remind picker open: toggles the mode in its header, 'if no reply' ↔ 'regardless'",
  }, "⌘⇧H and ⌘⌥R (alias). In the Remind picker the field has the caret, so the picker's own onKey runs it."),
  "remind.open": c("triage", [], ["palette"], "hidden alias of snooze.open (H) kept for user keymaps since 0.2.18: not listed in the palette (typing 'snooze' or 'remind' finds H's 'Remind me…')"),
  "settings.reminders": c("ai-search-palette", ["palette"], [], "palette only ('Settings: Reminders'): Settings opens on Time, on the reminder rows"),
  "composer.from": c("compose", ["composer"], ["list", "thread"], "the From switcher opens (and closes on a second press)", "⌘⇧F"),
  "composer.signature": c("compose", ["composer", "palette"], ["list", "thread"], {
    composer: "the 'Signature for this email' picker opens from any field (and closes on a second press); picking replaces only the signature",
    palette: "with a composer open, 'Change signature…' in the palette opens the same picker",
  }, "⌥⌘S. Signature library: the choice is for this email only; the From identity's defaults are set in Settings › Compose."),
  "composer.attach": c("compose", ["composer"], ["list", "thread"], "⇧⌘A opens the file picker (in the browser the hidden file input; in the app the system Open dialog); the paperclip's tooltip names the key", "⇧⌘A"),
  "composer.attachments": c("compose", ["composer"], ["list", "thread"], "⌥⌘A focuses the first attachment chip (a forward's chips are there from the start); with none it does nothing", "⌥⌘A"),
  "composer.discard": c("compose", ["composer"], ["list", "thread"], "the composer closes, toast 'Draft discarded' with Undo / Z (brings the draft back in a composer); its toast stays when triage keys typed afterwards act on the list, and Z undoes those first, then brings the draft back; the draft is deleted when the undo window closes (it waits while newer actions sit on top); a held ⌘⇧⌫ discards once", "⌘⇧⌫"),
  "scheduled.cancel": c("compose", ["scheduled"], ["list", "snoozed", "typing"], "the cursor send is cancelled: it leaves Scheduled, toast 'Send cancelled — it's in Drafts' with an Open action (no composer opens)", "⌫ in Scheduled"),
  "scheduled.sendNow": c("compose", ["scheduled"], ["list", "snoozed"], "the cursor send goes now (failed / unknown ones ask to confirm a possible duplicate first, and only a fresh press confirms); never on a key repeat, nor for 700 ms after a composer opened from Scheduled closes (its ⌘↵ must not send the next row)", "⌘↵ in Scheduled"),

  // ── AI, search, palette, sheet, settings ─────────────────────────────
  "ai.compose": c("ai-search-palette", ["composer", "ai-bar"], ["list", "thread", "no-ai-key"], {
    composer: "the AI card opens on its scope, decided from the body: a draft (empty own text: New email / Reply), the selection exactly as selected (never widened; refused inside quoted history), or Whole email (own text only, never the signature or quote)",
    "ai-bar": "⌘J from the card closes it (a result is kept; ignored while streaming); from the body with the card in a result it goes back to the field",
  }, "⌘J"),
  "ai.summarize": c("ai-search-palette", ["thread", "list", "ai-summary"], ["typing", "composer", "no-ai-key", "sheet", "settings", "palette"], {
    thread: "a summary card streams in (section.ai-sum: loading → done); never the 'open a conversation' toast (regression 5ccfe89)",
    list: "toast 'Open a conversation to summarise it' (AiHost fallback)",
    "ai-summary": "⇧S on a current summary keeps it (the card pulses and takes Esc) and sends nothing; ↻ Summarise again (or Update on one older than the newest mail) re-asks",
  }, "⇧S. Inert with no AI key (AI-1: no surface at all). A stored summary (by hand, any model; else the automatic one-line) shows when the conversation opens, with no request; that card leaves Esc to the conversation until ⇧S."),
  "ai.translate": c("ai-search-palette", ["thread"], ["list", "typing", "composer", "no-ai-key", "sheet", "settings", "palette"], {
    thread: "in a conversation not in English (?langs=1: the Nepali one on top): each Nepali message's translation streams in place of its body and the line says 'Translated from Nepali'; ⇧T again shows the originals, again the translations; reopening shows the stored translation with no request. In an English conversation: no line, nothing happens",
  }, "⇧T. Languages are detected on this Mac; nothing is sent until ⇧T or the line's button. Inert with no AI key."),
  "ai.ask": c("ai-search-palette", ["list", "thread", "search", "no-ai-key"], ["typing", "composer", ...MODALS], {
    list: "the Ask your inbox dialog opens with focus in the question",
    thread: "Ask opens over the conversation",
    search: "Ask opens over the results",
    "no-ai-key": "toast 'Add an OpenRouter key to ask your inbox' with an AI settings action",
  }, "⇧A"),
  "ai.settings": c("ai-search-palette", ["palette", "ai-card"], [], {
    palette: "Settings opens on the AI section",
    "ai-card": "Settings opens on the AI section with the cursor in the key / model field (one dialog, even over Settings); list keys stay inert behind it, Esc closes it",
  }, "ai-card runs openAiSettings (src/features/ai/store.ts), which the Shell routes to Settings → AI"),
  "ai.useRecommended": c("ai-search-palette", ["palette"], [], {
    palette: "the recommended models go on (every job without its own choice shows 'Recommended · …' in Settings › AI › Per job) and a toast 'Recommended models are on · Z' shows; Z puts the choices and preset back",
  }, "palette only, no key (docs/ai-speed-and-cost.md §6.3)"),
  "search.open": c("ai-search-palette", ["list", "thread", "selection", "split", "snoozed", "scheduled", "search"], ["typing", "composer", ...MODALS], "the search field shows in the bar with focus; an open conversation closes; the selection clears", "/ (⌘F too where no conversation is open: thread.find's fallback in the shell)"),
  "palette.open": c("ai-search-palette", ["list", "thread", "search", "selection", "snoozed", "scheduled", "settings", "add-account"], ["typing", "composer", "sheet"], {
    list: "the command palette opens with focus in its input",
    settings: "Settings closes and the palette opens in its place (never two dialogs stacked)",
    "add-account": "Add account closes and the palette opens in its place (never two dialogs stacked)",
  }, "⌘K. In the composer ⌘K is 'insert link' (composer-local). Over the sheet it is inert by design: the sheet owns the keyboard (ShortcutSheet's capture listener); Esc first."),
  "help.shortcuts": c("ai-search-palette", ["list", "thread", "search", "snoozed", "scheduled", "sheet"], ["typing", "composer", "palette", "settings", "move-picker", "when-picker", "ai-ask", "add-account"], {
    list: "the shortcut sheet opens; commands with no live handler here are dimmed",
    sheet: "? again closes the sheet (its close key, the user's binding)",
  }, "?"),
  "settings.open": c("ai-search-palette", ["list", "thread", "search", "settings", "sheet", "add-account"], ["typing", "composer"], {
    list: "Settings opens on the section last visited this session (Accounts the first time)", settings: "⌘, again closes Settings", "add-account": "Add account closes and Settings opens on Accounts in its place (one dialog)", sheet: "the sheet closes and Settings opens on Shortcuts (the sheet's footer advertises ⌘,; the sheet handles the key itself)",
  }, "⌘,"),
  "settings.shortcuts": c("ai-search-palette", ["palette", "sheet"], [], "palette: Settings opens on Shortcuts. Sheet: its 'Change shortcuts' link runs it"),
  "settings.appearance": c("ai-search-palette", ["palette"], [], "palette only: Settings opens on General, on the Appearance row"),
  "settings.identities": c("ai-search-palette", ["palette"], [], "palette only ('Settings: Signatures'): Settings opens on Compose, on the signatures"),
  "settings.accounts": c("ai-search-palette", ["palette"], [], "palette only: Settings opens on Accounts"),
  "settings.compose": c("ai-search-palette", ["palette"], [], "palette only: Settings opens on Compose"),
  "settings.reading": c("ai-search-palette", ["palette"], [], "palette only: Settings opens on Reading"),
  "settings.notifications": c("ai-search-palette", ["palette"], [], "palette only: Settings opens on Notifications"),
  "settings.time": c("ai-search-palette", ["palette"], [], "palette only: Settings opens on Time"),
  "settings.general": c("ai-search-palette", ["palette"], [], "palette only: Settings opens on General"),
  "settings.whatsNew": c("ai-search-palette", ["palette", "update-note"], [], {
    palette: "Settings opens on What’s New: every version from CHANGELOG.md, newest first, the running one marked 'You’re on this version'",
    "update-note": "the toast's 'What’s new' opens Settings on What’s New; the toast shows once per version (a reload does not bring it back), never on a first run or with 'Show what’s new after updates' off",
  }, "no command key; inside Settings What’s New is ⌘9"),

  // ── reading and the rest ─────────────────────────────────────────────
  "thread.loadImages": c("reading-and-misc", ["thread"], ["list", "typing", "composer", "settings", "confirm-dialog"], "blocked remote images in the expanded messages load (the 'images blocked' bar goes); with none blocked ⇧I does nothing", "⇧I"),
  "thread.alwaysImages": c("reading-and-misc", ["palette"], [], "palette, in a conversation from someone else: images from that sender always load"),
  "thread.neverImages": c("reading-and-misc", ["palette"], [], "palette, in a conversation from someone else: images from that sender never load"),
  "thread.unsubscribe": c("reading-and-misc", ["thread"], ["list", "typing", "composer", "settings", "confirm-dialog"], "one-click: held with a Z-undo toast; mailto / web: a confirm dialog; no header: toast 'This conversation has no unsubscribe link'", "⇧U"),
  "thread.find": c("reading-and-misc", ["thread", "list", "search", "find"], ["typing", "composer", "sheet", "settings", "palette"], {
    thread: "the find bar opens at the top of the conversation with focus in its field (the text typed last time selected); typing searches every message: expanded bodies inside their frames, collapsed messages' stored bodies, folded quoted text, a translation on screen",
    list: "the search field shows with focus (as /): outside a conversation only the shell's fallback handler is left, and it opens mail search",
    search: "focus back in the search field (the same fallback)",
    find: "focus back in the find field with its text selected",
  }, "⌘F. A held ⌘F acts once."),
  "find.next": c("reading-and-misc", ["find"], ["thread", "typing"], "the next match becomes current (wraps; '2 of 4'); onto a collapsed message it expands it, onto folded quoted text it unfolds it, and scrolls the match into view. The first press after typing reveals the current match when it is not on screen yet", "⌘G (and ↵ in the field, findBar.keys). Inert: no find bar (thread) or in another field (typing)."),
  "find.prev": c("reading-and-misc", ["find"], ["thread", "typing"], "the previous match becomes current (wraps from the first to the last)", "⇧⌘G (and ⇧↵ in the field)"),
  "attachment.quicklook": c("reading-and-misc", ["thread", "attachments"], ["typing", "composer", "settings"], {
    thread: "no chip focused: the marked chip (Space keycap: the current message's first attachment, else the newest open message's) is focused and previewed when it is on screen, with every attachment of the conversation in the panel; off screen Space pages down instead (thread.pageDown); once per press",
    attachments: "the focused chip is previewed (the panel opens at it); pressed again on the same chip it closes (toggle); after clicking the eye on file 2, Space toggles file 2, never file 1",
  }, "Space. In a list Space is thread.open (opens the cursor row, never Quick Look). mock: file_preview records {keys, index} (__peregrineMock.previews()) and draws [data-mock-preview]."),
  "thread.pageDown": c("reading-and-misc", ["thread"], ["typing", "composer", "settings"], "with no attachment chip on screen to preview, Space pages the conversation down (ThreadView scrolls its own scroller: focus is on <body> after a keyboard open); held, it keeps paging", "Space, tried after attachment.quicklook (marked repeat). A held Space that opened the conversation from the list never pages it."),
  "thread.pageUp": c("reading-and-misc", ["thread"], ["list", "typing", "composer"], "⇧Space pages the conversation up; held, it keeps paging", "⇧Space"),
  "attachment.focus": c("reading-and-misc", ["thread", "attachments"], ["list", "typing", "composer"], {
    thread: "focus goes to the first attachment of the current message, else of the nearest message that has one (a folded message expands); the chip shows the focus ring and the Space keycap. No attachment in the conversation: nothing",
    attachments: "again: the next attachment across messages, wrapping to the first",
  }, "A (unbound everywhere else; ⇧A is Ask)"),
  "attachment.next": c("reading-and-misc", ["attachments"], ["thread", "list", "typing", "composer"], "→ with a chip focused: the next attachment of the conversation (into the next message, expanding it; wraps). Without a chip focused → does nothing here (answer chips keep the arrows)", "→ (chips.next declines while focus is in an attachment strip)"),
  "attachment.prev": c("reading-and-misc", ["attachments"], ["thread", "list", "typing", "composer"], "mirror of attachment.next", "←"),
  "attachment.save": c("reading-and-misc", ["thread", "attachments"], ["list", "typing", "composer"], {
    thread: "no chip focused: every attachment of the current message is saved to the save folder (Settings › General, default Downloads); toast 'Saved N attachments to Downloads' · Show in Finder",
    attachments: "the focused attachment alone is saved; toast 'Saved <name> to Downloads'; a second save of the same name is '<name> (1)'",
  }, "⌘S. File › Save Attachment."),
  "attachment.saveAll": c("reading-and-misc", ["thread"], ["list", "typing", "composer"], "every attachment of the conversation (all messages) is saved to the save folder; toast 'Saved N attachments to Downloads'", "⇧⌘S. File › Save All Attachments."),
  "attachment.open": c("reading-and-misc", ["palette"], [], "palette only: 'Open attachment' opens the focused (else marked) attachment in its app"),
  "attachment.saveAs": c("reading-and-misc", ["palette"], [], "palette only: 'Save attachment as…' asks where with the system Save dialog (⌥-click on a chip's Save does the same)"),
  "thread.nextMessage": c("reading-and-misc", ["thread"], ["list", "typing", "composer", "find", "sheet", "settings"], "the next message of the open conversation becomes current (2 px accent bar) with its header at the top of the pane; a collapsed one expands, the 'N earlier messages' divider opens onto the first hidden one; first press from a conversation still at its top (only the latest open) starts at the latest message; at the latest it only marks that message current (accent bar), nothing moves (no wrap, no toast). Held, it keeps moving. After a click into a message, from that message", "⌥↓ or N. ↓ / J stay on conversations (nav.down)."),
  "thread.prevMessage": c("reading-and-misc", ["thread"], ["list", "typing", "composer", "find", "sheet", "settings"], "mirror of thread.nextMessage: from the latest, ⌥↑ opens the divider and lands on the message just above; at the first it only marks that message current", "⌥↑ or P"),
  "thread.firstMessage": c("reading-and-misc", ["thread"], ["list", "typing", "composer", "find", "sheet", "settings"], "the first message becomes current, expanded, and the pane scrolls to the very top (the subject)", "⌘↑. In the composer / a field ⌘↑ is the caret's (start of the text)."),
  "thread.lastMessage": c("reading-and-misc", ["thread"], ["list", "typing", "composer", "find", "sheet", "settings"], "the latest message becomes current with its header at the top (as far as the pane scrolls)", "⌘↓"),
  "thread.toggleMessage": c("reading-and-misc", ["thread"], ["list", "typing", "composer", "find", "sheet", "settings"], "the current message (else the latest) collapses, or expands; its header stays where it was", "O"),
  "thread.toggleAll": c("reading-and-misc", ["thread"], ["list", "typing", "composer", "find", "sheet", "settings"], "with anything collapsed or behind the divider: every message expands (no divider); again: back to the opening layout (first, divider, latest). ⌥-click on a message header does the same", "⇧O"),
  "splits.edit": c("reading-and-misc", ["palette"], [], "palette only: Edit splits opens on the current split"),
  "splits.new": c("reading-and-misc", ["palette"], [], "palette only: Edit splits opens on a new split"),
  "snippet.*": c("reading-and-misc", ["composer", "palette"], ["list"], "typing ;trigger then Space / Tab in the composer body inserts the snippet; the palette lists 'Insert snippet: …' while a composer is open"),

  // ── answer chips (docs/answer-chips.md §4) ──────────────────────────────────────
  ...Object.fromEntries(
    [1, 2, 3, 4].map((n) => [
      `chips.pick${n}`,
      c("ai-search-palette", ["chips", "ai-summary", "snoozed-thread"], CHIP_INERT, {
        chips: [
          "1: the prepared reply opens in a Reply all composer, body written, To / Cc as the chip says; the status line reads Checked",
          "2: the one question replaces the row with focus in its field",
          "3: a Forward composer to the hand-off person, draft streaming in",
          "4: a Reply composer, draft streaming in",
        ][n - 1],
        "ai-summary": "same as chips: the row sits in the summary card",
        "snoozed-thread": "the same pick in a conversation opened from Snoozed",
      }, "Bare digits. Loading (?chips=loading): a digit queues and picks when the chips land (≤ 3 s, same conversation). Stale / quiet / drafting rows ignore them. A held digit picks once; an IME's digit never picks."),
    ]),
  ),
  "chips.other": c("ai-search-palette", ["chips", "ai-summary"], CHIP_INERT, "0: a Reply all composer opens with the AI bar (⌘J) open and focused; in a quiet row too ('0 write anyway')", "0"),
  "chips.next": c("ai-search-palette", ["chips"], CHIP_MOVE_INERT, "→ moves the highlight (accent ring) to the next chip and the preview line follows; ↵ still opens Reply all", "→"),
  "chips.prev": c("ai-search-palette", ["chips"], CHIP_MOVE_INERT, "← moves the highlight to the previous chip (wraps)", "←"),
  "chips.nextFlag": c("ai-search-palette", ["chip-draft"], ["composer", "thread", "list", "typing"], "⌘' selects the next placeholder or flag in the chip draft (wraps); typing replaces it; the status line shows a flag's source and fix", "⌘'. In a composer without a chip draft it does nothing."),
};

// ── Reading pane (docs/reading-pane.md §5, §11): where each key works or must do nothing with
// the pane on. Merged into COMMANDS (works / inert lists, and the pane effects into `effect`).
const PANE_CELLS = {
  "nav.down": { works: ["pane-list", "pane", "pane-narrow"], effect: { "pane-list": "cursor moves; the pane follows ([data-pane-id] = the cursor row; a held J lands once, 90 ms after the last repeat); focus stays in the list", pane: "the next conversation in the pane; the list cursor moves with it", "pane-narrow": "as in the list (one column)" } },
  "nav.up": { works: ["pane-list", "pane"], effect: { "pane-list": "cursor moves up; the pane follows", pane: "the previous conversation in the pane; the cursor moves with it" } },
  "thread.open": { works: ["pane-list", "pane-narrow"], inert: ["pane"], effect: { "pane-list": "↵ / Space / O: the keyboard moves into the pane (data-pane-region=pane) on the same conversation, marked read at once; no remount", "pane-narrow": "the conversation opens full width (Single layout)", pane: "declines: ↵ is Reply all, Space pages, O toggles a message" } },
  "nav.back": { works: ["pane", "pane-selection"], inert: ["pane-list"], effect: { pane: "back to the list region: cursor on the same row, the pane unchanged", "pane-selection": "the selection clears; the pane shows the cursor's conversation again", "pane-list": "nothing: Esc never hides the pane" } },
  "triage.archive": { works: ["pane-list", "pane", "pane-selection"], effect: { "pane-list": "the cursor row is marked done; the cursor moves to the next row and the pane follows", pane: "the pane's conversation is marked done; the next one opens in the pane", "pane-selection": "the checked rows are marked done; the selection card goes" } },
  "triage.unread": { works: ["pane-list"], effect: { "pane-list": "the cursor row toggles unread; a preview's pending mark-as-read is cancelled" } },
  "triage.star": { works: ["pane-list", "pane-selection"], effect: { "pane-list": "the cursor row (the pane's conversation) is starred; the pane's header star follows", "pane-selection": "every checked row is starred; the card stays" } },
  "triage.undo": { works: ["pane-list"], effect: { "pane-list": "the row comes back; the cursor and the pane go back to it" } },
  "select.toggle": { works: ["pane-list"], inert: ["pane"], effect: { "pane-list": "the row is checked; the pane shows the selection card ('1 conversation selected' and the keys)" } },
  "select.all": { works: ["pane-list"], inert: ["pane"], effect: { "pane-list": "every row is checked; the selection card says 'All N in Inbox'" } },
  "compose.reply": { works: ["pane-list"], effect: { "pane-list": "Reply to the pane's conversation; the composer docks over the pane, the list stays visible; the conversation is marked read" } },
  "compose.forward": { works: ["pane-list"], effect: { "pane-list": "Forward the pane's conversation; the composer docks over the pane" } },
  "compose.replyAll": { works: ["pane"], inert: ["pane-list"], effect: { pane: "Reply all on the pane's conversation", "pane-list": "↵ moves into the pane instead (no composer)" } },
  "thread.nextMessage": { works: ["pane-list", "pane"], effect: { "pane-list": "the pane's next message becomes current, without leaving the list" } },
  "thread.prevMessage": { works: ["pane-list", "pane"], effect: { "pane-list": "the pane's previous message becomes current, without leaving the list" } },
  "thread.lastMessage": { works: ["pane-list"], effect: { "pane-list": "the pane's latest message becomes current" } },
  "thread.toggleAll": { works: ["pane-list"], effect: { "pane-list": "⇧O expands every message in the pane" } },
  "thread.toggleMessage": { works: ["pane"], inert: ["pane-list"], effect: { pane: "O collapses / expands the current message", "pane-list": "O moves into the pane (thread.open) and toggles nothing" } },
  "thread.pageDown": { works: ["pane"], inert: ["pane-list"], effect: { pane: "Space pages the pane's conversation", "pane-list": "Space moves into the pane (thread.open); nothing scrolls" } },
  "thread.find": { works: ["pane-list"], effect: { "pane-list": "the find bar opens at the top of the pane (the conversation is on screen); Esc closes it, the next Esc goes nowhere" } },
  "layout.toggleSidebar": { works: ["pane-list", "pane"], inert: ["focus"], effect: { "pane-list": "⌘B: the sidebar collapses / expands; the list and pane re-measure", pane: "⌘B: the rail toggles; the pane keeps the keyboard (after a click into a message too)", focus: "⌘B / ⌘\\ do nothing in focus mode (the sidebar is hidden)" } },
  "focus.toggle": { works: ["pane-list"], effect: { "pane-list": "focus takes the whole window (no pane); leaving it lands on the pane layout, list region" } },
  "snooze.open": { works: ["pane-list"], effect: { "pane-list": "the snooze picker opens for the cursor row (the pane's conversation)" } },
  "triage.trash": { works: ["pane-list", "pane-selection"], effect: { "pane-list": "the cursor row goes to the trash; the cursor moves on and the pane follows", "pane-selection": "the checked rows go to the trash; the card goes" } },
  "thinkLater.toggle": { works: ["pane-list"], effect: { "pane-list": "the cursor row goes on the Think later pile; the cursor moves on and the pane follows" } },
  "thread.mute": { works: ["pane-list"], effect: { "pane-list": "the cursor row is muted and leaves the list; the pane follows the next row" } },
  "select.extendDown": { works: ["pane-list"], effect: { "pane-list": "the cursor row and the next are checked; the pane shows the selection card" } },
  "compose.new": { works: ["pane-list"], effect: { "pane-list": "a new message opens, docked over the pane; the list stays visible" } },
  "palette.open": { works: ["pane-list"], effect: { "pane-list": "the palette opens" } },
  "help.shortcuts": { works: ["pane-list"], effect: { "pane-list": "the shortcut sheet opens" } },
  "go.inbox": { works: ["pane-list"], effect: { "pane-list": "the Inbox; the pane follows its cursor" } },
  "search.open": { works: ["pane-list"], effect: { "pane-list": "the search field in the list column, wide enough to read the query (the ⌘K hint steps aside); results listed, the pane follows them once they settle; typing never marks the top hit read" } },
  "chips.pick4": { works: ["pane-list"], effect: { "pane-list": "the pane's chip row answers: a Reply composer docked over the pane (chip keys act on the conversation beside the list)" } },
};

COMMANDS["layout.toggleReadingPane"] = c("navigation", ["list", "thread", "pane-list", "pane", "pane-narrow", "palette"], ["typing", "composer", "sheet", "settings", "focus"], {
  list: "the reading pane turns on: list and the cursor's conversation side by side (main.main--pane), the list region active",
  thread: "the pane turns on with the open conversation in it and the keyboard there (pane region)",
  "pane-list": "the pane turns off: Single layout, the list full width, cursor unchanged",
  pane: "the pane turns off: the conversation stays open full width",
  "pane-narrow": "off and on: the setting changes; turning it on says 'The reading pane shows when the window is wider'",
  palette: "palette 'Turn reading pane on' / '…off' (the title follows the setting) toggles it after the palette closes",
}, "⌘⇧\\ (by key position). Persists as layout.readingPane; cached so the first paint has the right layout. View › Reading Pane runs it too.");

for (const [id, x] of Object.entries(PANE_CELLS)) {
  const e = COMMANDS[id];
  if (!e) throw new Error(`PANE_CELLS: no command ${id}`);
  e.works = [...e.works, ...(x.works ?? [])];
  e.inert = [...e.inert, ...(x.inert ?? [])];
  e.effect = typeof e.effect === "string" ? { "*": e.effect, ...x.effect } : { ...e.effect, ...x.effect };
}

// ── keys that never reach the keymap (handled inside one component) ──────────────────
// `source` + `match`: the generator checks the text is still in that file.
const k = (id, testGroup, scope, keys, effect, source, match, works = [scope], inert = []) => ({ id, testGroup, scope, keys, effect, source, match, works, inert });

export const LOCAL_KEYS = [
  // composer
  k("composer.bold", "compose", "composer", ["mod+b"], "bold in the body (document.execCommand)", "src/features/composer/Editor.tsx", 'k === "b"'),
  k("composer.italic", "compose", "composer", ["mod+i"], "italic", "src/features/composer/Editor.tsx", 'k === "i"'),
  k("composer.underline", "compose", "composer", ["mod+u"], "underline", "src/features/composer/Editor.tsx", 'k === "u"'),
  k("composer.link", "compose", "composer", ["mod+k"], "the link field opens (Enter applies, Esc cancels back to the body); ⌘K never opens the palette from the body", "src/features/composer/Editor.tsx", "openLink()"),
  k("composer.bullets", "compose", "composer", ["mod+shift+8"], "bulleted list", "src/features/composer/Editor.tsx", "insertUnorderedList"),
  k("composer.numbers", "compose", "composer", ["mod+shift+7"], "numbered list", "src/features/composer/Editor.tsx", "insertOrderedList"),
  k("composer.quote", "compose", "composer", ["mod+shift+9"], "quote block", "src/features/composer/Editor.tsx", "quote()"),
  k("composer.fontSize", "compose", "composer", ["mod+shift+.", "mod+shift+,"], "⌘⇧> larger / ⌘⇧< smaller text, in steps (10…36 px): the selection, or what is typed next at the caret; back at the message size the size span goes", "src/features/composer/Editor.tsx", 'run("bigger")'),
  k("composer.clearFormat", "compose", "composer", ["mod+shift+x", "mod+backslash"], "clear formatting: bold, italic, underline, size and colour off the selection (links and lists stay); ⌘\\ does the same in the body and never toggles the sidebar there", "src/features/composer/Editor.tsx", 'run("clear")'),
  k("composer.formatMenu", "compose", "composer", ["escape"], "the Aa menu (size −/+, colour, clear formatting): Esc closes the menu, not the composer, wherever the focus is (body, To, Subject)", "src/features/composer/Editor.tsx", 'e.key !== "Escape" || isImeKey(e)'),
  k("composer.subjectEnter", "compose", "composer", ["enter"], "Enter in Subject moves focus to the body", "src/features/composer/Composer.tsx", 'e.key === "Enter" && !e.metaKey'),
  k("composer.listKeysBlocked", "compose", "composer", ["e", "s", "j", "#", "g i", "/", "?"], "typed into the composer; no list shortcut fires (the composer stops propagation)", "src/features/composer/Composer.tsx", "e.stopPropagation()"),
  k("recipient.suggest", "compose", "composer", ["down", "up", "enter", "tab"], "To autocomplete: arrows move the suggestion, Enter / Tab accept it as a chip; a complete typed address that differs from the suggestion (x@acme.co vs x@acme.com), or a list answering an earlier prefix, commits what was typed unless the highlight was moved", "src/features/composer/RecipientField.tsx", 'open && e.key === "ArrowDown"'),
  k("recipient.commit", "compose", "composer", ["enter", "tab"], "a typed address becomes a chip", "src/features/composer/RecipientField.tsx", 'e.key === "Tab" && !e.shiftKey && text.trim()'),
  k("recipient.backspace", "compose", "composer", ["backspace"], "in an empty field, removes the last chip", "src/features/composer/RecipientField.tsx", 'e.key === "Backspace" && !text && value.length'),
  k("recipient.escape", "compose", "composer", ["escape"], "closes suggestions / clears the typed text first; the next Esc closes the composer", "src/features/composer/RecipientField.tsx", 'e.key === "Escape" && (open || text)'),
  k("recipient.expand", "compose", "composer", ["tab", "shift+tab"], "a long To / Cc / Bcc is one line + '+N more' until Tab (or a click) goes into it: then every chip, in a box of ~5 lines that scrolls; Tab out folds it again", "src/features/composer/RecipientField.tsx", "const collapsed = !focused && value.length > 0"),
  k("recipient.chipSelect", "compose", "composer", ["left", "right", "home", "end", "escape"], "← at the start of To / Cc / Bcc selects the last chip; on a selected chip ←/→ (Home) walk the chips, → past the last, End or Esc go back to typing (Esc never closes the composer from a chip); a click selects a chip in an open field", "src/features/composer/RecipientField.tsx", 'e.key === "ArrowLeft" && !e.metaKey && !e.altKey'),
  k("recipient.chipMove", "compose", "composer", ["mod+alt+t", "mod+alt+c", "mod+alt+b"], "on a selected chip: moves it to To / Cc / Bcc (Cc and Bcc show if hidden), selected there; an address already in the target only leaves the source (no duplicate); dragging a chip does the same (and reorders), with a caret where it lands", "src/features/composer/recipientMoves.ts", 'MOVE_KEYS: Record<Field, string> = { to: "mod+alt+t", cc: "mod+alt+c", bcc: "mod+alt+b" }'),
  k("recipient.moveUndo", "compose", "composer", ["mod+z"], "on a selected chip, or in an empty recipient field, right after a move: the move is undone (the chip back where it was, selected); once the lists changed otherwise ⌘Z is the field's own undo", "src/features/composer/RecipientField.tsx", 'chordFromEvent(e.nativeEvent) === "mod+z" && moves?.canUndo()'),
  k("recipient.chipMenu", "compose", "composer", ["enter", "space", "down", "up", "escape"], "↵ / Space (or a click on the selected chip, or a right-click) opens the chip menu: Move to (the other two fields), Copy address, Edit, Remove; ↑/↓ and ↵ pick, Esc closes back to the chip", "src/features/composer/ChipMenu.tsx", 'chord === "enter" || chord === "space"'),
  k("recipient.chipEdit", "compose", "composer", ["backspace", "delete", "mod+c"], "on a selected chip: ⌫ removes it and selects the one before (Delete: the one after; none left: typing), ⌘C copies its address", "src/features/composer/ChipMenu.tsx", 'chord === "backspace" || chord === "delete"'),
  k("from.switcher", "compose", "composer", ["down", "up", "ctrl+n", "ctrl+p", "enter", "escape"], "From switcher: move, pick, close", "src/features/composer/FromSwitcher.tsx", 'e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")'),
  k("signature.picker", "compose", "composer", ["down", "up", "ctrl+n", "ctrl+p", "enter", "escape"], "Signature picker (⌥⌘S): move, pick for this email (the signature is replaced in place; ⌘Z puts the old one back), close", "src/features/composer/SignaturePicker.tsx", 'e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")'),
  k("composer.bodyTab", "compose", "composer", ["tab", "shift+tab"], "Tab never leaves the body (it would reach Send): in a list Tab indents / ⇧Tab outdents the item, elsewhere Tab types a tab stop (⇧Tab goes back to Subject)", "src/features/composer/Editor.tsx", 'e.key === "Tab" && !e.metaKey && !e.ctrlKey && !e.altKey'),
  k("composer.footerKeys", "compose", "composer", ["alt+tab", "tab", "shift+tab", "space"], "⌥Tab from the body goes to the footer's other controls (Later, the scheduled time's ×, follow-up, Signature, Mark done, Attach, then each attachment's Remove; never Send); Tab / ⇧Tab step through them and past either end back to the body at its caret; Space presses / ticks the one with focus", "src/features/composer/Composer.tsx", "const footerKey = (e: React.KeyboardEvent)"),
  k("snippet.expand", "compose", "composer", ["space", "tab"], "after ;trigger in the body, the snippet replaces the trigger", "src/features/thread/snippets.ts", 'e.key !== " " && e.key !== "Tab"'),
  // AI bar
  k("aiBar.escape", "ai-search-palette", "ai-bar", ["escape"], "tone menu: closes it; streaming: stops (the region and the instruction come back, previous phase); result: keep and close; else close (the typed instruction is remembered)", "src/features/ai/AiComposer.tsx", 'case "escape":'),
  k("aiBar.toggle", "ai-search-palette", "ai-bar", ["mod+j"], "closes the card (a result is kept; not while streaming)", "src/features/ai/AiComposer.tsx", 'case "toggle":'),
  k("aiBar.draftEnter", "ai-search-palette", "ai-bar", ["enter"], "prompt: writes (draft) or rewrites (selection / whole email) from the instruction; nothing with an empty field", "src/features/ai/AiComposer.tsx", 'if (phase === "prompt") submit();'),
  k("aiBar.draftNewline", "ai-search-palette", "ai-bar", ["shift+enter"], "a new line in the instruction (the box wraps and grows to 6 lines, then scrolls)", "src/features/ai/AiComposer.tsx", 'e.key === "Enter" && e.shiftKey && inField'),
  k("aiBar.chips", "ai-search-palette", "ai-bar", ["mod+1", "mod+2", "mod+3", "mod+4"], "⌘1 Shorten, ⌘2 Lengthen, ⌘3 Fix grammar (a round, in place; the field's text goes along as an extra instruction), ⌘4 opens the tone menu", "src/features/ai/AiComposer.tsx", 'case "chip":'),
  k("aiBar.chipRow", "ai-search-palette", "ai-bar", ["tab", "shift+tab", "right", "left", "enter", "any"], "Tab moves field → chips → actions → field; on a chip ←/→ move, Enter / Space run it, a printable key goes back to the field and types", "src/features/ai/AiComposer.tsx", 'target.classList.contains("ai-chip")'),
  k("aiBar.tones", "ai-search-palette", "ai-bar", ["mod+1", "mod+2", "mod+6", "mod+7", "down", "up", "enter", "escape", "any"], "tone menu (the caret stays in the field): ⌘1–⌘6 pick Friendly…Apologetic, ⌘7 Custom… ('Make it sound ' in the field), ↑/↓ + Enter pick, typed text + Enter is the tone, Esc closes the menu", "src/features/ai/AiComposer.tsx", 'else if (t.kind === "pick") pickTone(t.index);'),
  k("aiBar.result", "ai-search-palette", "ai-bar", ["enter", "mod+enter", "mod+r"], "result: Enter with text refines (another round), on an empty field keeps; ⌘↵ keeps (never sends); ⌘R retries the round in place", "src/features/ai/AiComposer.tsx", "if (instruction.trim()) submit();"),
  k("aiBar.undo", "ai-search-palette", "ai-bar", ["mod+z", "mod+shift+z", "mod+alt+z"], "result, empty field: ⌘Z undoes one round (the last one: back to the prompt with the first instruction), ⇧⌘Z redoes it, ⌥⌘Z discards every round", "src/features/ai/AiComposer.tsx", 'case "undo":'),
  k("aiBar.insertToggle", "ai-search-palette", "ai-bar", ["mod+i"], "whole email ↔ insert at cursor (prompt only)", "src/features/ai/AiComposer.tsx", 'case "insertToggle":'),
  k("aiBar.typing", "ai-search-palette", "ai-bar", ["any"], "every printable key (digits, R, Z, I…) types into the instruction field in every state: nothing acts on a bare key", "src/features/ai/bar.ts", "every printable key — digits, letters, shifted keys — is the field's"),
  k("aiBar.errorEnter", "ai-search-palette", "ai-bar", ["enter"], "error: Enter runs the card's next step (retry / settings)", "src/features/ai/AiComposer.tsx", "[data-ai-next]"),
  k("aiBar.bodyUndo", "ai-search-palette", "composer", ["mod+z"], "in the body: right after a round ⌘Z undoes that round; after Keep, while the body is what was kept, it removes the AI text in one step", "src/features/ai/AiComposer.tsx", "AI text undone"),
  k("aiBar.quickBar", "ai-search-palette", "composer", ["mod+1", "mod+2", "mod+3", "mod+4", "escape"], "a selection in the body (not in the signature or quote) shows the quick bar under it: ⌘1–⌘3 run Shorten / Lengthen / Fix grammar on it, ⌘4 opens the card on the tone menu; Esc hides the bar (the composer stays); typing replaces the selection and hides it", "src/features/ai/AiComposer.tsx", "quickAct(CHIPS[d].op)"),
  // Ask
  k("ask.enter", "ai-search-palette", "ai-ask", ["enter", "shift+enter"], "Enter asks; ⇧Enter is a new line", "src/features/ai/AiAsk.tsx", 'e.key !== "Enter" || e.shiftKey'),
  // palette
  k("palette.nav", "ai-search-palette", "palette", ["down", "up", "ctrl+n", "ctrl+p", "pagedown", "pageup"], "moves the active item (wraps for arrows)", "src/features/palette/Palette.tsx", 'e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")'),
  k("palette.enter", "ai-search-palette", "palette", ["enter"], "runs the active command (or opens the mailbox / split / contact / search) and closes. The top row is the settled list's: ↵ before the contacts for the query land waits for them (≤300 ms), so ↵ does the same however fast it follows the last letter; a row picked with ↓/↑ stays picked when contacts rank in above it. A held or double-tapped ↵ runs one command (never confirms the picker it opens)", "src/features/palette/Palette.tsx", 'e.key === "Enter"'),
  // search field
  k("searchField.suggest", "ai-search-palette", "typing", ["down", "up", "tab", "right"], "moves through / accepts suggestions (operators, contacts, mailboxes, dates)", "src/features/search/SearchBar.tsx", 'case "ArrowDown":'),
  k("searchField.enter", "ai-search-palette", "typing", ["enter", "mod+enter"], "Enter runs the search (focus goes to the results); ⌘↵ also searches the server. Until the results are on screen list keys do nothing (the list still shows the old rows); back from a result the cursor is in the results, not the field", "src/features/search/SearchBar.tsx", "void s.searchServer();"),
  k("searchField.escape", "ai-search-palette", "typing", ["escape"], "first Esc dismisses suggestions, the next leaves search", "src/features/search/SearchBar.tsx", "setDismissed(true)"),
  // sheet
  k("sheet.keys", "ai-search-palette", "sheet", ["escape", "?", "down", "up", "pagedown", "pageup", "a", "backspace"], "Esc / ? close; arrows / pages scroll; letters type into the filter (from anywhere in the sheet, and on while held, ⌫ too); every other key is swallowed", "src/features/shortcuts/sheet.ts", 'if (e.key === "Escape") return { kind: "close" }'),
  // settings
  k("settings.sectionKeys", "ai-search-palette", "settings", ["mod+1", "mod+2", "mod+3", "mod+4", "mod+5", "mod+6", "mod+7", "mod+8", "mod+9", "mod+0"], "⌘1…⌘9 jump to Accounts, Compose, Reading, Notifications, Time, Shortcuts, AI, General, What’s New; ⌘0 does nothing", "src/features/settings/SettingsPanel.tsx", "/^Digit[0-9]$/.test(e.code)"),
  k("settings.navKeys", "ai-search-palette", "settings", ["j", "k", "down", "up"], "with focus in the section list, J / K / arrows move between sections (wrapping)", "src/features/settings/SettingsPanel.tsx", 'e.key === "ArrowDown" || e.key === "j"'),
  k("settings.contentKeys", "ai-search-palette", "settings", ["right", "enter", "down", "up", "left"], "→ or ↵ in the section list goes to the first setting; ↓ / ↑ go from setting to setting, from a one-line field too (leaving it commits it; not from a text area or an open list); ← goes back to the section list (in a field it moves the caret); Esc in an edited field puts its value back, Esc again leaves the field and keeps the row; J / K typed in a field stay in the field", "src/features/settings/SettingsPanel.tsx", 'e.key === "ArrowRight" || e.key === "Enter"'),
  k("settings.search", "ai-search-palette", "settings", ["mod+f", "/", "down", "up", "enter", "escape"], "⌘F or / (outside a field) focus Search settings; ↓ / ↑ move through the results, ↵ goes to the setting (its fold opens, the row flashes, its control has focus); Esc clears the search, then leaves the field, then closes Settings", "src/features/settings/SettingsPanel.tsx", '(plainMod && e.code === "KeyF")'),
  k("settings.fold", "ai-search-palette", "settings", ["space", "enter"], "Space / ↵ on a fold (Time words, Exceptions, Per job…) opens and closes it; it stays as left the next time Settings opens", "src/features/settings/ui.tsx", "onClick={() => setOpen(!open)}"),
  k("settings.deepLink", "ai-search-palette", "palette", ["enter"], "↵ on a 'Settings: …' row (Settings: Undo send) opens Settings on that setting: its section, its fold open, the row flashing, its control focused", "src/features/palette/Palette.tsx", 'a.kind === "setting"'),
  k("settings.jobModelMenu", "ai-search-palette", "settings", ["down", "up", "enter", "escape"], "Settings › AI › Per job (a fold): a row's model list opens with the cursor in its search; ↓/↑ move, ↵ picks, Esc closes only the list (focus back on the row, Settings stays open)", "src/features/ai/JobModels.tsx", 'if (e.key === "Escape")'),
  k("settings.recordShortcut", "ai-search-palette", "settings", ["escape", "any"], "recording a binding: every key is captured (a sequence after 900 ms), a held key once; Esc with nothing typed cancels; a click elsewhere, focus in a text field (the search box) or 8 s with no key ends it with nothing bound", "src/features/settings/Shortcuts.tsx", 'e.key === "Escape" && !r.chords.length'),
  // sidebar (docs/sidebar-redesign.md §8)
  k("sidebar.navKeys", "navigation", "sidebar", ["down", "up", "home", "end", "right", "left", "enter", "space", "escape"], "with focus in the sidebar: ↓/↑ (Home/End) move between the visible rows, fold heads and the footer; → opens a fold, a label parent or an account's folders (again: to its first row); ← closes it or goes to the parent; ↵ / Space open the row's view or toggle the fold; Esc gives focus back to the list with the view unchanged; every other key (J, letters) still reaches the keymap", "src/app/Sidebar.tsx", 'case "ArrowRight": {'),
  k("sidebar.flyout", "navigation", "sidebar", ["enter", "right", "down", "escape", "left"], "on the rail (collapsed, or a narrow window), More, Labels and each account open a flyout menu (click, ↵, Space or →), focus on its first row (an account that needs sign-in: its Sign in again); ↓/↑ move, ↵ opens the row's view and closes it; Esc or ← close it and focus goes back to the rail item; Tab out of it closes it; it stays inside the window as label parents open in it (it scrolls)", "src/app/Sidebar.tsx", "if (flyEl || ctx.fly) ctx.closeFly(!!flyEl);"),
  k("sidebar.chordHints", "navigation", "list", ["g"], "while G waits for its second key, every sidebar row shows that key in its count slot (remaps included), a closed More shows its rows' keys; rows with no key dim; on the rail (collapsed or narrow) the chord hint lists the views folded under More instead; it clears on completion or after the sequence timeout", "src/app/Sidebar.tsx", 'data-chord={chord === "g" ? "g" : undefined}'),
  // pickers and dialogs
  k("movePicker.keys", "triage", "move-picker", ["down", "up", "ctrl+n", "ctrl+p", "enter", "shift+enter"], "move the active mailbox; Enter moves there; ⇧Enter adds the Gmail label only", "src/features/triage/MovePicker.tsx", "onPick(cur, e.shiftKey && gmailLabel(cur))"),
  k("whenPicker.keys", "triage", "when-picker", ["down", "up", "ctrl+n", "ctrl+p", "enter", "escape"], "move the active time; Enter sets the reminder / schedules; Esc closes", "src/features/snooze/model.ts", 'e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")'),
  k("whenPicker.presets", "triage", "when-picker", ["mod+1", "mod+2", "mod+3"], "⌘1–⌘N pick preset N (Remind me H, Send later ⌘⇧L); plain digits type into the field, never a preset", "src/features/snooze/model.ts", "/^Digit([1-9])$/"),
  k("whenPicker.typed", "triage", "when-picker", ["any", "enter"], "every printable key types into the time field (\"2w\": the 2 never picks a preset); the line under it shows \"2w → <time>\"; Enter uses that time, or does nothing when it can't read it", "src/features/snooze/WhenPicker.tsx", "choose(pickerChoice(q, parsed, list, active), q.trim()"),
  k("remindPicker.options", "compose", "when-picker", ["shift+tab", "left", "right", "up", "enter", "space"], "Remind picker: ⇧Tab moves from the field to the options row (If no reply / Regardless / Remove reminder); ←/→ move, ↵ / Space press, ⇧Tab or ↑ return to the field. (Pickers with no mode, Think later until… and Send later: Tab enters the row.)", "src/features/snooze/WhenPicker.tsx", "optRow.current?.querySelector<HTMLButtonElement>(\"button\")?.focus()"),
  k("remindPicker.mode", "triage", "when-picker", ["tab", "mod+shift+h", "mod+alt+r"], "Remind picker (H, ⌘⇧H): Tab switches 'if no reply' ↔ 'regardless' (header and pressed button follow; on an existing reminder nothing is saved before ↵, Esc leaves it as it was); ⌘⇧H / ⌥⌘R too; the caret stays in the time field, also after a click on the picker's header; nothing during an IME composition", "src/features/snooze/model.ts", 'if (e.key === "Tab" && !e.metaKey && !e.ctrlKey && !e.altKey) return e.shiftKey ? "options" : "toggle";'),
  k("remindPicker.edit", "triage", "when-picker", ["backspace", "enter"], "Remind picker on a conversation that has a reminder ('Change reminder'): ⌫ in the empty field removes it (foot '⌫ Remove'; Z puts it back); after Tab switched the mode, ↵ with nothing typed keeps its time and saves the mode ('↵ Keep <time>, <mode>'). With no reminder ⌫ does nothing", "src/features/snooze/WhenPicker.tsx", 'onRemove && !q && e.key === "Backspace"'),
  k("splitEditor.keys", "reading-and-misc", "split-editor", ["mod+enter", "escape", "alt+up", "alt+down"], "⌘↵ saves, Esc closes, ⌥↑/⌥↓ reorder the split", "src/features/splits/SplitEditor.tsx", 'e.key === "Enter" && (e.metaKey || e.ctrlKey)'),
  k("confirmDialog.keys", "reading-and-misc", "confirm-dialog", ["enter", "escape"], "Enter confirms (sends the unsubscribe), Esc cancels; every other key is swallowed. Opening a program (safe default): Enter and Esc cancel, only Open anyway confirms", "src/features/thread/ReadingParts.tsx", "if (safe.current && document.activeElement !== btn.current) onClose();"),
  // attachments (docs/attachments.md)
  k("attachmentChip.enter", "reading-and-misc", "attachments", ["enter"], "Enter on a focused attachment chip opens it (a read-only copy in its app); a program (.command) asks first with Cancel as the default (Enter / Esc cancel). With no chip focused Enter stays Reply all", "src/features/thread/ReadingParts.tsx", "if (!e.nativeEvent.repeat) onOpen(f);", ["attachments"], ["thread"]),
  k("previewPanel.keys", "reading-and-misc", "preview", ["left", "right", "space", "escape"], "the panel holds every attachment of the conversation: ← / → step through them (wrapping) and the focused chip in the conversation follows behind it (expanding a folded message); Space or Esc close it and focus stays on the chip last shown; J, E, # … do nothing while it is open", "src/features/thread/ThreadView.tsx", "readingApi.onPreviewCurrent((e) => live && focusRef.current(e.key))"),
  k("composerChip.keys", "compose", "composer-attachments", ["left", "right", "space", "backspace", "escape"], "on a composer attachment chip: ← / → move between chips, Space previews it (the panel holds the draft's attachments), ⌫ removes it (focus to the next chip, or the body), Esc back to the body at its caret (the composer stays open)", "src/features/composer/Composer.tsx", 'else if (k === "Escape") backToBody();'),
  k("passwordPrompt.keys", "reading-and-misc", "password-prompt", ["enter", "escape", "any"], "Enter checks the password with the server; the field keeps focus (read-only) while it checks, and every key typed meanwhile stays in the dialog (no list shortcut fires behind the scrim); a held Enter checks once (no resend of a refused password); Esc cancels", "src/features/accounts/PasswordPrompt.tsx", "readOnly={checking}"),
  // keys held down and input methods, everywhere
  k("heldKey.once", "triage", "list", ["#", "e", "!", "enter", "backspace", "mod+enter", "j"], "a held key acts once per physical press: # / E / ! / ↵ / ⌫ / ⌘↵ never trash, archive, open-then-reply, cancel or send a run of rows; only moving keys (J/K, arrows, ⇧J/⇧K, Tab) repeat. A repeat whose press closed a dialog (palette, picker, composer) runs nothing in the scope under it, and a held modifier chord (⌘↵) runs its command once even inside the composer (no CMP-10 \"again to send from\" by key repeat). A held Space in a conversation keeps paging (thread.pageDown repeats) but a held Space that opened it does not. In Scheduled, a ⌘↵ just after the composer closed (two quick presses) is the composer's, never Send now on the next row. In Settings, the ↵ that chose ⋯ › Remove… never also confirms it", "src/app/keyboard.ts", "MOVE_KEYS.has(e.key)", ["list", "thread", "scheduled", "snoozed", "palette", "move-picker", "composer", "settings"]),
  k("ime.keys", "ai-search-palette", "typing", ["enter", "escape"], "an input method's Enter / Esc (isComposing, or WebKit's keyCode 229 after compositionend) only confirm or cancel its candidate: no palette command, folder pick, recipient chip, search submit, snooze / send-later time, AI tone, dialog close or list shortcut", "src/lib/keys.ts", "e.keyCode === 229", ["typing", "palette", "move-picker", "when-picker", "ai-bar", "split-editor", "password-prompt", "composer", "list", "find"]),
  // answer chips
  k("chipQuestion.keys", "ai-search-palette", "chip-question", ["enter", "up", "down", "mod+1", "mod+2", "mod+3", "escape", "any"], "↵ with an empty field takes the highlighted row (the top suggestion first), with text takes the text unless ↑/↓ moved to a row after the last keystroke (then the row, e.g. a matching contact); ↑/↓ move the highlight (last row: Leave blank → [slot]); ⌘1–⌘3 take a suggestion at once; digits and letters type into the field; Esc goes back to the chips with focus on the page", "src/features/chips/ChipQuestion.tsx", 'submit(questionAnswer(choice ? "" : typed, rows, shownHi, navigated || shownHi >= 0));'),
  k("chipCombine.keys", "ai-search-palette", "chip-combine", ["enter", "up", "down", "j", "k", "left", "right", "1", "2", "3", "4", "backspace", "escape"], "↑/↓ or J/K move between asks, ←/→ or 1–4 choose in the row, ⌫ leaves an ask out (again: back in), ↵ writes one reply answering the kept asks, Esc back to the chips; nothing behind the sheet acts", "src/features/chips/ChipCombine.tsx", "if (/^[1-4]$/.test(e.key)) return { pick: Number(e.key) - 1 };"),
  k("chipDraft.applyFix", "ai-search-palette", "chip-draft", ["alt+enter"], "on a flag selected with ⌘', ⌥↵ puts its fix in (one undo step); never a newline", "src/features/chips/chipDraft.ts", 'chord === "alt+enter" && s.selected'),
  k("chipDraft.sendConfirm", "ai-search-palette", "chip-draft", ["mod+enter"], "with a blank or a red flag left, the first ⌘↵ shows '1 blank left · ⌘↵ again to send' and sends nothing (a held ⌘↵ too); the second sends", "src/features/chips/chipDraft.ts", "s.armed = true;"),
  k("chipDraft.undo", "ai-search-palette", "chip-draft", ["mod+z"], "right after the draft lands (untouched), one ⌘Z removes the whole draft (⌘⇧Z puts it back until he types); after a silent fix it undoes the fix", "src/features/chips/chipDraft.ts", "one ⌘Z removes the whole draft"),
  // recommended models (docs/ai-speed-and-cost.md §6.3)
  k("recommendedModels.undo", "ai-search-palette", "list", ["z"], "while the 'Recommended models are on · Z' toast is the newest with Z: Z puts the per-job choices and the preset back ('Your model choices are back'); in a text field Z is a letter; once a newer undoable toast shows, Z is that one's", "src/features/ai/recommended.ts", 'e.key.toLowerCase() !== "z"', ["list", "settings"], ["typing"]),
  // find bar (⌘F in a conversation)
  k("findBar.keys", "reading-and-misc", "find", ["enter", "shift+enter", "mod+g", "mod+shift+g", "mod+f", "escape"], "↵ / ⌘G next, ⇧↵ / ⇧⌘G previous (wrapping, expanding / unfolding as it goes), ⌘F selects the field's text, Esc closes the bar, clears every highlight and gives the keys back to the conversation (J / K at once)", "src/features/thread/FindBar.tsx", "step(e.shiftKey ? -1 : 1);"),
  k("findBar.typing", "reading-and-misc", "find", ["e", "#", "s", "j", "!", "/", "?", "g i", "any"], "typed into the find field (the incremental search runs); no shortcut fires: nothing is marked done, trashed, starred, opened or navigated", "src/features/thread/FindBar.tsx", "Everything else is the field's"),
  // Insights (docs/insights.md §4): every key but G Y is the view's own (InsightsView.tsx).
  k("insights.cards", "navigation", "insights", ["j", "k", "down", "up", "tab", "shift+tab"], "the next / previous card gets the focus ring (2 px accent), scrolled into view", "src/features/insights/InsightsView.tsx", "return move(1);"),
  k("insights.range", "navigation", "insights", ["[", "]"], "previous / next range (Week · Month · Year · All): the switch and the numbers change, no bridge call", "src/features/insights/InsightsView.tsx", 'setRange(RANGES[Math.max(0, Math.min(RANGES.length - 1, i + (chord === "]" ? 1 : -1)))]);'),
  k("insights.how", "navigation", "insights", ["i"], "the focused card's How we count opens; I or Esc closes it (card 1: D&F's How we count)", "src/features/insights/InsightsView.tsx", 'return setHow((h) => (h === s.focused ? null : (s.focused as CardId)));'),
  k("insights.enter", "navigation", "insights", ["enter"], "the focused card's one action: card 1 dismisses the tip, card 2 enters the map (day cursor on today), card 3 starts Focus, card 6 moves into its lists and ↵ on a row searches from: / to: that address", "src/features/insights/InsightsView.tsx", 'if (s.focused === "inbox") return fn.current.startFocus();'),
  k("insights.map", "navigation", "insights", ["left", "right", "up", "down"], "in the map: the day cursor moves (←/→ a week, ↑/↓ a day) and the read-out follows; on card 6 ←/→ page the chapters", "src/features/insights/InsightsView.tsx", "setCursor((c) => Math.max(0, Math.min(last, (c ?? last) + d)));"),
  k("insights.copy", "navigation", "insights", ["mod+c", "mod+shift+c"], "⌘C copies the focused card as plain text (people lists never); ⌘⇧C copies card 1 as a PNG image and says so in a toast", "src/features/insights/InsightsView.tsx", 'if (chord === "mod+shift+c") {'),
  k("insights.escape", "navigation", "insights", ["escape"], "Esc closes a popover, else leaves the map or list, else leaves Insights (the view under it as it was)", "src/features/insights/InsightsView.tsx", "return fn.current.leave();"),
  k("insights.inert", "navigation", "insights", ["e", "#", "r", "c", "h", "t", "z", "s", "1", "2", "3", "4"], "every triage, compose and chip key does nothing on the Insights page: no call reaches the mock, the page stays", "src/features/insights/InsightsView.tsx", "if (INERT.test(e.key) && !e.shiftKey) eat();"),
  k("insights.global", "navigation", "insights", ["mod+k", "?"], "⌘K opens the palette and ? the shortcut sheet, as everywhere; closing them puts the focus back on the card", "src/features/insights/InsightsView.tsx", "⌘K and the rest: the keymap's"),
  k("latePrompt.keys", "reading-and-misc", "late-prompt", ["mod+enter", "e", "escape", "enter"], "⌘↵ sends now, E edits it, Esc keeps it scheduled (all three only once the prompt has been up 600 ms, never on a key repeat); a bare Enter never sends; it never takes focus from a field or an open composer (a toast says a send is held; it asks when the owner leaves the field, or on Review) and gives focus back to that field or composer when answered; after E the next held send waits behind the composer; ⌘↵ in Scheduled or a composer rests 700 ms after an answer", "src/features/scheduled/LatePrompt.tsx", 'e.key === "e" || e.key === "E"'),
];

/** Remapping (SET-4): proved by one test per binding kind. */
export const REBINDING = [
  { id: "rebind", testGroup: "ai-search-palette", works: ["settings"], inert: [], effect: "Settings → Shortcuts: click Star's chip, press Y: Y stars, S no longer does; Reset brings S back. Also: a sequence (G X), a modified chord (⌘⇧Y), and Remove leaving a command keyless (gone from the sheet)." },
];
