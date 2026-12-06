// Keymap: commands with ids, titles and default shortcuts; handlers attached
// by whichever view is active. Built to grow into the M3 palette and the
// remappable keymap:
//   - every action is a command id ("nav.down"), never a raw key check
//   - bindings are data (`bind(id, ["g i"])`), so user remaps are a JSON file
//   - `commands()` lists everything with its keys, which is what the palette shows
//   - handlers stack: the most recently registered handler for an id runs first
//     and may decline (return false) to let an outer one try.
//
// Chord syntax: modifiers then key, lowercase, joined with "+": "mod+k",
// "shift+j", "escape", "enter", "down". Sequences are chords separated by a
// space: "g i". "mod" is ⌘ on macOS.

export interface CommandDef {
  id: string;
  title: string;
  /** Default shortcuts. */
  keys?: string[];
  /** Palette grouping. */
  group?: string;
  /** Keeps acting while its key is held (auto-repeat). Only for moving around (J/K, ⇧J/⇧K,
   *  Tab between splits): every other command acts once per physical press, so a held #, E,
   *  ⌫ or ↵ can never trash, archive, unschedule or reply to a run of conversations. */
  repeat?: boolean;
}

export interface CommandInfo extends CommandDef {
  keys: string[];
}

/** The parts of a KeyboardEvent the keymap needs (easy to fake in tests). */
export interface KeyLike {
  key: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  /** An auto-repeat of a held key. */
  repeat?: boolean;
  /** When the key was pressed (Event.timeStamp, on the performance.now() clock). */
  timeStamp?: number;
}

/**
 * True for a key event that belongs to an input method (IME) composition: Japanese, Chinese,
 * Korean, Hindi or Nepali transliteration, the macOS accent popup. Its Enter confirms a
 * candidate and its Esc cancels one; neither may run the field's own Enter / Esc action.
 * `isComposing` alone is not enough in WebKit (WKWebView): it fires compositionend before the
 * keydown of the Enter that commits the text, so that keydown has isComposing=false and
 * keyCode 229. Pass the DOM event (`e.nativeEvent` for a React one).
 */
export function isImeKey(e: { isComposing?: boolean; keyCode?: number }): boolean {
  return !!e.isComposing || e.keyCode === 229;
}

/** Return false to decline and let the next handler (or the browser) have it. */
export type Handler = () => boolean | void;

const NAMED: Record<string, string> = {
  " ": "space",
  Enter: "enter",
  Escape: "escape",
  Esc: "escape",
  ArrowDown: "down",
  ArrowUp: "up",
  ArrowLeft: "left",
  ArrowRight: "right",
  Backspace: "backspace",
  Delete: "delete",
  Tab: "tab",
  PageDown: "pagedown",
  PageUp: "pageup",
  Home: "home",
  End: "end",
  "\\": "backslash",
};

const MOD_ORDER = ["mod", "ctrl", "alt", "shift"];
const MODIFIER_KEYS = new Set(["Meta", "Control", "Alt", "Shift", "CapsLock", "Fn", "Dead"]);

/** Canonical chord for a key event, or null for bare modifier presses. */
export function chordFromEvent(e: KeyLike): string | null {
  if (MODIFIER_KEYS.has(e.key)) return null;
  let base: string;
  const code = e.code ?? "";
  if ((e.altKey || e.metaKey || e.ctrlKey) && /^Key[A-Z]$/.test(code)) {
    // Option+letter produces "∂" etc.; use the physical key instead.
    base = code.slice(3).toLowerCase();
  } else if ((e.altKey || e.metaKey || e.ctrlKey) && code === "Backslash") {
    // ⌘\ by position (layouts where that key types another character, Option+\ = "«").
    base = "backslash";
  } else if (NAMED[e.key]) {
    base = NAMED[e.key];
  } else if (e.key.length === 1) {
    base = e.key.toLowerCase();
  } else {
    base = e.key.toLowerCase();
  }
  const mods: string[] = [];
  if (e.metaKey) mods.push("mod");
  if (e.ctrlKey) mods.push("ctrl");
  if (e.altKey) mods.push("alt");
  // Shift is part of a symbol ("#", "?"), so only record it for letters and named keys.
  // The backslash position is a named key: ⌘⇧\ ("|") stays distinct from ⌘\.
  const symbol = e.key.length === 1 && !/[a-z]/i.test(e.key) && e.key !== " " && base !== "backslash";
  if (e.shiftKey && !symbol) mods.push("shift");
  return [...mods, base].join("+");
}

/** Canonicalise a user-written chord ("Shift+Mod+K" → "mod+shift+k"). */
export function normalizeChord(chord: string): string {
  const parts = chord.trim().toLowerCase().split("+");
  const key = parts.pop() ?? "";
  const mods = parts
    .map((m) => (m === "cmd" || m === "meta" || m === "⌘" ? "mod" : m === "option" ? "alt" : m))
    .filter((m) => MOD_ORDER.includes(m));
  mods.sort((a, b) => MOD_ORDER.indexOf(a) - MOD_ORDER.indexOf(b));
  return [...new Set(mods), NAMED[key] ?? key].join("+");
}

export function normalizeSequence(seq: string): string {
  return seq.trim().split(/\s+/).map(normalizeChord).join(" ");
}

/** Display form for a sequence: "mod+k" → ["⌘", "K"], "g i" → ["G", "I"]. */
export function displayKeys(seq: string): string[] {
  const glyph: Record<string, string> = {
    mod: "⌘",
    ctrl: "⌃",
    alt: "⌥",
    shift: "⇧",
    enter: "↵",
    escape: "Esc",
    down: "↓",
    up: "↑",
    left: "←",
    right: "→",
    space: "Space",
    backspace: "⌫",
    backslash: "\\",
  };
  const out: string[] = [];
  for (const chord of seq.split(" ")) {
    for (const part of chord.split("+")) out.push(glyph[part] ?? part.toUpperCase());
  }
  return out;
}

export class Keymap {
  /** Max gap between the chords of a sequence. */
  sequenceTimeout = 1200;

  private defs = new Map<string, CommandDef>();
  /** sequence → command ids, tried in order until one handles it (e.g. Enter: open, then reply
   *  all; Space: open in a list, then Quick Look in a conversation). */
  private bindings = new Map<string, string[]>();
  private prefixes = new Set<string>();
  private handlers = new Map<string, Handler[]>();
  /** Handlers tried only after every normal one declined (see `on`). */
  private fallbacks = new Map<string, Handler[]>();
  /** Commands hidden from `commands()` (the palette) while their predicate is false. */
  private availability = new Map<string, () => boolean>();
  private pending: { seq: string; at: number } | null = null;
  private pendingListeners = new Set<(seq: string | null) => void>();
  /** Told (synchronously) whenever bindings, handlers or availability change: the macOS menu
   *  bar mirrors which commands are live and their keys (src/app/nativeBridge.ts). */
  private changeListeners = new Set<() => void>();
  /** The chord sequence being dispatched by `handle` (null outside it, e.g. a palette or click run). */
  private dispatching: string | null = null;
  /** The command that handled the last key `handle` consumed (null if none ran). */
  lastHandled: string | null = null;

  /** While a handler runs from a key: the sequence that triggered it ("space", "g i"). Lets a
   *  view treat one of a command's keys differently (Scheduled: Space must not edit a send). */
  get currentChord(): string | null {
    return this.dispatching;
  }

  /** While a handler runs from a key: when that key was pressed, on the performance.now() clock
   *  (the event's timeStamp, never later than now), else null. A busy main thread can run a
   *  handler well after the press; guards that ask "how soon after X was this pressed" use this. */
  get currentPressAt(): number | null {
    return this.dispatching === null ? null : this.pressAt;
  }
  private pressAt: number | null = null;

  /** While a handler runs from a key: true when that key event is an auto-repeat of a held key
   *  (the reading pane waits for a held J to stop before it switches). False outside a key. */
  get currentRepeat(): boolean {
    return this.dispatching !== null && this.pressRepeat;
  }
  private pressRepeat = false;

  /** Change a command's title (one whose wording follows a setting: "Turn reading pane on/off"). */
  retitle(id: string, title: string): void {
    const d = this.defs.get(id);
    if (!d || d.title === title) return;
    this.defs.set(id, { ...d, title });
    this.changed();
  }

  /** Listen for changes to bindings, handlers or availability; returns an unsubscribe. */
  onChange(fn: () => void): () => void {
    this.changeListeners.add(fn);
    return () => this.changeListeners.delete(fn);
  }

  private changed(): void {
    for (const fn of this.changeListeners) fn();
  }

  define(def: CommandDef): void {
    this.defs.set(def.id, def);
    this.bind(def.id, def.keys ?? []);
  }

  /** Replace the shortcuts of a command (user remap). */
  bind(id: string, keys: string[]): void {
    for (const [seq, ids] of [...this.bindings]) {
      const rest = ids.filter((c) => c !== id);
      if (rest.length) this.bindings.set(seq, rest);
      else this.bindings.delete(seq);
    }
    for (const k of keys) {
      const seq = normalizeSequence(k);
      const ids = this.bindings.get(seq) ?? [];
      if (!ids.includes(id)) ids.push(id);
      this.bindings.set(seq, ids);
    }
    this.rebuildPrefixes();
    this.changed();
  }

  keysFor(id: string): string[] {
    return [...this.bindings].filter(([, ids]) => ids.includes(id)).map(([seq]) => seq);
  }

  /** Command ids bound to a single chord (for scoped handlers such as the composer). */
  commandsFor(chord: string): string[] {
    return this.bindings.get(chord) ?? [];
  }

  /** True when `chord` is bound to a command that acts once per physical press (one not marked
   *  `repeat`), wherever that command is run from. */
  actsOnce(chord: string): boolean {
    return (this.bindings.get(chord) ?? []).some((id) => !this.defs.get(id)?.repeat);
  }

  /** True when the command keeps acting while its key is held (marked `repeat`). */
  repeats(id: string | null): boolean {
    return !!id && !!this.defs.get(id)?.repeat;
  }

  /** Run whichever command bound to `seq` handles it first (with `held`, only commands marked
   *  `repeat`). */
  private runSeq(seq: string, held = false): boolean {
    this.dispatching = seq;
    try {
      for (const id of this.bindings.get(seq) ?? []) {
        if (held && !this.defs.get(id)?.repeat) continue;
        if (this.run(id)) {
          this.lastHandled = id;
          return true;
        }
      }
      return false;
    } finally {
      this.dispatching = null;
    }
  }

  /** Hide a command from `commands()` while `fn()` is false (e.g. AI commands without a key). */
  setAvailability(id: string, fn: () => boolean): void {
    this.availability.set(id, fn);
    this.changed();
  }

  /** Every defined command with its *default* keys, regardless of availability (settings, SET-4). */
  definitions(): CommandInfo[] {
    return [...this.defs.values()].map((d) => ({ ...d, keys: (d.keys ?? []).map(normalizeSequence) }));
  }

  commands(): CommandInfo[] {
    return [...this.defs.values()].filter((d) => this.availability.get(d.id)?.() ?? true).map((d) => ({ ...d, keys: this.keysFor(d.id) }));
  }

  /** False while the command's `setAvailability` predicate is false (e.g. AI without a key). */
  isAvailable(id: string): boolean {
    return this.availability.get(id)?.() ?? true;
  }

  /**
   * True when the command would do something right now: available (see `setAvailability`)
   * and some view has a handler attached. The shortcut sheet dims the rest.
   */
  isLive(id: string): boolean {
    if (!this.isAvailable(id)) return false;
    return (this.handlers.get(id)?.length ?? 0) + (this.fallbacks.get(id)?.length ?? 0) > 0;
  }

  /** Attach a handler; returns a detach function. */
  /** Handlers are tried newest first. A `fallback` handler runs only after every normal one
   *  declined, whenever it was registered (e.g. "open a conversation first" for ⇧S): order of
   *  registration must not decide which wins, since effects re-register when their deps change. */
  on(id: string, handler: Handler, opts?: { fallback?: boolean }): () => void {
    const map = opts?.fallback ? this.fallbacks : this.handlers;
    const list = map.get(id) ?? [];
    list.push(handler);
    map.set(id, list);
    this.changed();
    return () => {
      const cur = map.get(id);
      if (!cur) return;
      const i = cur.lastIndexOf(handler);
      if (i >= 0) cur.splice(i, 1);
      this.changed();
    };
  }

  /** Run a command by id (keys and, later, the palette). True if handled. */
  run(id: string): boolean {
    for (const list of [this.handlers.get(id), this.fallbacks.get(id)]) {
      if (!list) continue;
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i]() !== false) return true;
      }
    }
    return false;
  }

  /** Currently pending sequence prefix (e.g. "g"), for a hint UI. */
  onPendingChange(fn: (seq: string | null) => void): () => void {
    this.pendingListeners.add(fn);
    return () => this.pendingListeners.delete(fn);
  }

  private setPending(p: { seq: string; at: number } | null) {
    this.pending = p;
    for (const fn of this.pendingListeners) fn(p ? p.seq : null);
  }

  /**
   * Feed a key event. Returns true when the keymap consumed it (the caller
   * should preventDefault).
   */
  handle(e: KeyLike, now: number = Date.now()): boolean {
    const ts = e.timeStamp;
    this.pressAt = typeof ts === "number" && ts > 0 ? Math.min(ts, performance.now()) : performance.now();
    this.pressRepeat = !!e.repeat;
    try {
      return this.handleKey(e, now);
    } finally {
      this.pressAt = null;
      this.pressRepeat = false;
    }
  }

  private handleKey(e: KeyLike, now: number): boolean {
    this.lastHandled = null;
    const chord = chordFromEvent(e);
    if (!chord) return false;
    // A held key's auto-repeat runs only the commands marked `repeat` (moving around), and never
    // starts or completes a sequence.
    if (e.repeat) return this.runSeq(chord, true);
    const pending = this.pending;
    if (pending) {
      this.setPending(null);
      if (now - pending.at <= this.sequenceTimeout) {
        const seq = `${pending.seq} ${chord}`;
        if (this.bindings.has(seq)) {
          this.runSeq(seq);
          return true; // a completed sequence is always consumed
        }
        if (this.prefixes.has(seq)) {
          this.setPending({ seq, at: now });
          return true;
        }
        // Not a continuation: treat this chord on its own.
      }
    }
    if (this.runSeq(chord)) return true;
    if (this.prefixes.has(chord)) {
      this.setPending({ seq: chord, at: now });
      return true;
    }
    return false;
  }

  private rebuildPrefixes() {
    this.prefixes.clear();
    for (const seq of this.bindings.keys()) {
      const parts = seq.split(" ");
      for (let i = 1; i < parts.length; i++) this.prefixes.add(parts.slice(0, i).join(" "));
    }
  }
}

/** M1 command set. Titles are what the M3 palette will show. */
export const M1_COMMANDS: CommandDef[] = [
  { id: "nav.down", title: "Next conversation", keys: ["j", "down"], group: "Navigate", repeat: true },
  { id: "nav.up", title: "Previous conversation", keys: ["k", "up"], group: "Navigate", repeat: true },
  // O: Gmail's open key. In a conversation thread.open declines, so O falls through to
  // thread.toggleMessage (defined later, so tried after this one: bindings keep define order).
  { id: "thread.open", title: "Open conversation", keys: ["enter", "space", "o"], group: "Navigate" },
  { id: "nav.back", title: "Back", keys: ["escape"], group: "Navigate" },
  { id: "go.inbox", title: "Go to Inbox", keys: ["g i"], group: "Go to" },
  { id: "go.starred", title: "Go to Starred", keys: ["g s"], group: "Go to" },
  { id: "go.sent", title: "Go to Sent", keys: ["g t"], group: "Go to" },
  { id: "go.drafts", title: "Go to Drafts", keys: ["g d"], group: "Go to" },
  { id: "go.all", title: "Go to All mail (Done)", keys: ["g a"], group: "Go to" },
  { id: "go.trash", title: "Go to Trash", keys: ["g #"], group: "Go to" },
  { id: "go.spam", title: "Go to Spam", keys: ["g !"], group: "Go to" },
  { id: "palette.open", title: "Command palette", keys: ["mod+k"], group: "General" },
];

/** M2: triage (ACT-1..5) and compose (CMP-1..10, SND-1). */
export const M2_COMMANDS: CommandDef[] = [
  { id: "triage.archive", title: "Mark done", keys: ["e"], group: "Triage" },
  { id: "triage.trash", title: "Trash", keys: ["#"], group: "Triage" },
  { id: "triage.unread", title: "Toggle unread", keys: ["u"], group: "Triage" },
  { id: "triage.star", title: "Star or unstar", keys: ["s"], group: "Triage" },
  { id: "triage.spam", title: "Mark as spam", keys: ["!"], group: "Triage" },
  { id: "triage.move", title: "Move or label…", keys: ["l"], group: "Triage" },
  { id: "triage.undo", title: "Undo", keys: ["z"], group: "Triage" },
  { id: "select.toggle", title: "Select conversation", keys: ["x"], group: "Select" },
  { id: "select.extendDown", title: "Extend selection down", keys: ["shift+j", "shift+down"], group: "Select", repeat: true },
  { id: "select.extendUp", title: "Extend selection up", keys: ["shift+k", "shift+up"], group: "Select", repeat: true },
  { id: "select.all", title: "Select all", keys: ["mod+a"], group: "Select" },
  { id: "compose.new", title: "Compose", keys: ["c", "mod+n"], group: "Compose" },
  { id: "compose.reply", title: "Reply", keys: ["r"], group: "Compose" },
  { id: "compose.replyAll", title: "Reply all (in a conversation)", keys: ["enter"], group: "Compose" },
  { id: "compose.forward", title: "Forward", keys: ["f"], group: "Compose" },
  { id: "composer.send", title: "Send and mark done", keys: ["mod+enter"], group: "Compose" },
  { id: "composer.sendAlt", title: "Send", keys: ["mod+shift+enter"], group: "Compose" },
  { id: "composer.from", title: "Change From address", keys: ["mod+shift+f"], group: "Compose" },
  { id: "composer.signature", title: "Change signature…", keys: ["mod+alt+s"], group: "Compose" },
  { id: "composer.discard", title: "Discard draft", keys: ["mod+shift+backspace"], group: "Compose" },
  // docs/attachments.md §3.6: attach a file, then the chips (← / → move, Space previews,
  // ⌫ removes, Esc back to the body).
  { id: "composer.attach", title: "Attach a file…", keys: ["mod+shift+a"], group: "Compose" },
  { id: "composer.attachments", title: "Go to attachments (in the composer)", keys: ["mod+alt+a"], group: "Compose" },
];

/** M5: AI (AI-1..4, AI-7) and Translate. ai.compose, ai.summarize, ai.ask and ai.translate only list once the active AI provider (OpenRouter or the Claude API) has a key. */
export const M5_COMMANDS: CommandDef[] = [
  { id: "ai.settings", title: "AI settings", group: "AI" },
  { id: "ai.useRecommended", title: "Use recommended AI models", group: "AI" },
  { id: "ai.compose", title: "Draft or edit with AI (in the composer)", keys: ["mod+j"], group: "AI" },
  { id: "ai.summarize", title: "Summarise conversation", keys: ["shift+s"], group: "AI" },
  { id: "ai.ask", title: "Ask your inbox…", keys: ["shift+a"], group: "AI" },
  { id: "ai.translate", title: "Translate conversation", keys: ["shift+t"], group: "AI" },
];

/** M4: Remind me (SNZ-1..6, docs/remind-me.md; ids keep "snooze"), send later (SND-2/3), splits (SPL-1/4). */
export const M4_COMMANDS: CommandDef[] = [
  { id: "snooze.open", title: "Remind me…", keys: ["h"], group: "Triage" },
  { id: "snooze.cancel", title: "Remove reminder (in Reminders)", keys: ["backspace"], group: "Triage" },
  { id: "go.snoozed", title: "Go to Reminders", keys: ["g h"], group: "Go to" },
  { id: "go.scheduled", title: "Go to Scheduled", keys: ["g o"], group: "Go to" },
  { id: "scheduled.cancel", title: "Cancel scheduled send (in Scheduled)", keys: ["backspace"], group: "Compose" },
  { id: "scheduled.sendNow", title: "Send now (in Scheduled)", keys: ["mod+enter"], group: "Compose" },
  { id: "composer.sendLater", title: "Send later…", keys: ["mod+shift+l"], group: "Compose" },
  { id: "composer.remind", title: "Remind me… (again or Tab: if no reply / regardless)", keys: ["mod+shift+h", "mod+alt+r"], group: "Compose" },
  // Before 0.2.18 the palette's own "Remind me…"; now a hidden alias of snooze.open (user keymaps).
  { id: "remind.open", title: "Remind me… (alias of H)", group: "Triage" },
  { id: "settings.reminders", title: "Settings: Reminders", group: "Settings" },
  { id: "split.next", title: "Next split", keys: ["tab"], group: "Navigate", repeat: true },
  { id: "split.prev", title: "Previous split", keys: ["shift+tab"], group: "Navigate", repeat: true },
  { id: "splits.edit", title: "Edit splits…", group: "Splits" },
  { id: "splits.new", title: "New split…", group: "Splits" },
];

/** M3: search (SRC-1). NAV-4 go-tos: M1 + M4 (`go.snoozed`, `go.scheduled`); Done = `go.all`.
 *  ⌘F: find in the open conversation (FindBar.tsx); with none open the shell's fallback handler
 *  opens mail search instead (as /). ⌘G / ⇧⌘G step through the matches while the find bar is
 *  open (↵ / ⇧↵ in its field). */
export const M3_COMMANDS: CommandDef[] = [
  { id: "thread.find", title: "Find in conversation", keys: ["mod+f"], group: "Search" },
  { id: "find.next", title: "Next match (find in conversation)", keys: ["mod+g"], group: "Search", repeat: true },
  { id: "find.prev", title: "Previous match (find in conversation)", keys: ["mod+shift+g"], group: "Search", repeat: true },
  { id: "search.open", title: "Search mail", keys: ["/"], group: "Search" },
];

/** M6: settings (SET-1..5). Sections are palette entries too. */
export const M6_COMMANDS: CommandDef[] = [
  { id: "settings.open", title: "Settings", keys: ["mod+,"], group: "General" },
  { id: "help.shortcuts", title: "Keyboard shortcuts", keys: ["?"], group: "General" },
  { id: "settings.accounts", title: "Settings: Accounts", group: "Settings" },
  { id: "settings.compose", title: "Settings: Compose", group: "Settings" },
  { id: "settings.identities", title: "Settings: Signatures", group: "Settings" },
  { id: "settings.reading", title: "Settings: Reading", group: "Settings" },
  { id: "settings.notifications", title: "Settings: Notifications", group: "Settings" },
  { id: "settings.time", title: "Settings: Time", group: "Settings" },
  { id: "settings.shortcuts", title: "Settings: Keyboard shortcuts", group: "Settings" },
  { id: "settings.general", title: "Settings: General", group: "Settings" },
  { id: "settings.appearance", title: "Settings: Appearance (light / dark)", group: "Settings" },
  { id: "settings.whatsNew", title: "What's new in Peregrine", group: "Settings" },
];

/** Layout: the sidebar collapses to an icon rail (setting `layout.sidebarCollapsed`); ⌘B first,
 *  so tooltips, the menu title and the sheet show it (⌘\\ stays as an alias). The reading pane
 *  (`layout.readingPane`, docs/reading-pane.md): its palette title follows the setting. */
export const LAYOUT_COMMANDS: CommandDef[] = [
  { id: "layout.toggleSidebar", title: "Toggle sidebar", keys: ["mod+b", "mod+backslash"], group: "General" },
  { id: "layout.toggleReadingPane", title: "Turn reading pane on", keys: ["mod+shift+backslash"], group: "General" },
];

/** Answer chips (docs/answer-chips.md §4.1): pick a suggested reply under the summary, write
 *  your own with AI, move the highlight, and jump between the blanks of a chip draft. Handlers:
 *  src/features/chips/chipKeys.ts (the row) and chipDraft.ts (the composer). Bare digits and
 *  arrows act only with a conversation's chip row on screen and focus outside every field. */
export const CHIP_COMMANDS: CommandDef[] = [
  { id: "chips.pick1", title: "Answer with suggestion 1", keys: ["1"], group: "AI" },
  { id: "chips.pick2", title: "Answer with suggestion 2", keys: ["2"], group: "AI" },
  { id: "chips.pick3", title: "Answer with suggestion 3", keys: ["3"], group: "AI" },
  { id: "chips.pick4", title: "Answer with suggestion 4", keys: ["4"], group: "AI" },
  { id: "chips.other", title: "Write my own reply with AI", keys: ["0"], group: "AI" },
  { id: "chips.next", title: "Next suggestion", keys: ["right"], group: "AI" },
  { id: "chips.prev", title: "Previous suggestion", keys: ["left"], group: "AI" },
  { id: "chips.nextFlag", title: "Next blank or flagged spot (chip draft)", keys: ["mod+'"], group: "AI" },
];

/** Focus mode and Think later (docs/focus-mode.md §7). `t` and `⌥T` are free in every context
 *  (`⇧T` is Translate, `G T` Sent); digits and ←/→ stay free for answer chips. */
export const FOCUS_COMMANDS: CommandDef[] = [
  { id: "focus.toggle", title: "Focus mode (one conversation at a time)", keys: ["g f"], group: "Navigate" },
  { id: "thinkLater.toggle", title: "Think later (in Think later: back to Inbox)", keys: ["t"], group: "Triage" },
  { id: "thinkLater.until", title: "Think later until…", keys: ["alt+t"], group: "Triage" },
  { id: "go.thinkLater", title: "Go to Think later", keys: ["g l"], group: "Go to" },
  // docs/delight-and-focus.md §4.4: `[` and `]` are unbound in every other context (⌘[ / ⌘]
  // are untouched); Your week has no key (the palette, the Today line, the end card).
  { id: "focus.nextSection", title: "Focus: skip to the next section", keys: ["]"], group: "Navigate" },
  { id: "focus.prevSection", title: "Focus: back to the previous section", keys: ["["], group: "Navigate" },
  { id: "progress.open", title: "Show your week", group: "Navigate" },
];

/** Insights (docs/insights.md §1): the one keymap command; every other key there is the view's
 *  own (src/features/insights/InsightsView.tsx). `g y` was free in every context. */
export const INSIGHTS_COMMANDS: CommandDef[] = [
  { id: "go.insights", title: "Insights", keys: ["g y"], group: "Go to" },
];

/** The app-wide keymap instance. */
export const keymap = new Keymap();
for (const c of [...M1_COMMANDS, ...M2_COMMANDS]) keymap.define(c);
for (const c of M5_COMMANDS) keymap.define(c);
for (const c of M3_COMMANDS) keymap.define(c);
for (const c of M4_COMMANDS) keymap.define(c);
for (const c of M6_COMMANDS) keymap.define(c);
for (const c of LAYOUT_COMMANDS) keymap.define(c);
for (const c of CHIP_COMMANDS) keymap.define(c);
for (const c of FOCUS_COMMANDS) keymap.define(c);
for (const c of INSIGHTS_COMMANDS) keymap.define(c);

/** True when the event target is a text field (keys belong to it, not to us). */
export function isEditableTarget(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el || typeof el.tagName !== "string") return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable === true;
}

/** CMP-8: what ⌘↵ / ⌘⇧↵ do with Settings → Compose → "Send and mark done" as set (`doneFirst`:
 *  ⌘↵ marks a reply done). The palette and the shortcut sheet show this resolved meaning; the
 *  static titles above are the default. Other commands: their own title. */
export function sendCommandTitle(id: string, title: string, doneFirst: boolean): string {
  if (id === "composer.send") return doneFirst ? "Send and mark done" : "Send";
  if (id === "composer.sendAlt") return doneFirst ? "Send" : "Send and mark done";
  return title;
}
