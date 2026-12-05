// Reading pane (docs/reading-pane.md §4, §6): when the pane follows the list cursor, and when a
// conversation previewed there counts as read. Pure (timers injected), so it is unit tested
// without React; the Shell owns one of each.
//
// Follow rules, per cursor change in the list region:
//   1. a single press or a click: the pane switches at once (in the keypress render). A cached
//      conversation paints from the cache; an uncached one starts fetching at once and ThreadView
//      keeps the previous one on screen until it lands (B6), so no rule needs a timer for it.
//   2. a held J / K (auto-repeat): trailing HOLD_MS after the last move, so a 30 Hz repeat never
//      mounts a conversation per repeat; the list moves at full speed, the pane lands on release.
//   3. search results arriving keystroke by keystroke: once they have been quiet for `settleMs`.
// A key that acts on the pane's conversation (reply, chips, message keys, ⇧S, ⌘F) first
// `flush()`es a pending switch, so it never acts on a stale pane.

export const HOLD_MS = 90;

export type FollowMode = "now" | "hold" | "settle";

/** How a cursor change reaches the pane. */
export function followMode(o: { repeat: boolean; settling: boolean }): FollowMode {
  if (o.settling) return "settle";
  return o.repeat ? "hold" : "now";
}

export interface Timers {
  set: (fn: () => void, ms: number) => unknown;
  clear: (t: unknown) => void;
}

const realTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
};

/** The pane's follow state: what it shows, and a switch waiting for its moment. */
export class PaneFollower {
  /** The conversation the pane shows (null: nothing yet). */
  shown: string | null = null;
  private target: string | null = null;
  private timer: unknown = null;
  /** Switches applied (bench: ui.pane_hold_j counts them). */
  switches = 0;

  constructor(
    private apply: (id: string | null) => void,
    private settleMs = 100,
    private timers: Timers = realTimers,
  ) {}

  /** The cursor is on `id` now. Answers true when the pane switched synchronously. */
  request(id: string | null, mode: FollowMode): boolean {
    this.target = id;
    if (id === this.shown) {
      this.stop();
      return false;
    }
    if (mode === "now") {
      this.stop();
      this.show(id);
      return true;
    }
    // Trailing: each move pushes the switch back.
    this.stop();
    this.timer = this.timers.set(() => {
      this.timer = null;
      this.show(this.target);
    }, mode === "hold" ? HOLD_MS : this.settleMs);
    return false;
  }

  /** A switch is waiting (a held key, settling search results). */
  get pending(): boolean {
    return this.timer !== null;
  }

  /** Apply a waiting switch now (a key about to act on the pane). True if it switched. */
  flush(): boolean {
    if (this.timer === null) return false;
    this.stop();
    if (this.target === this.shown) return false;
    this.show(this.target);
    return true;
  }

  /** Drop a waiting switch and forget what is shown (layout switch, pane off). */
  reset(): void {
    this.stop();
    this.shown = null;
    this.target = null;
  }

  /** Show `id` without a rule (the pane region took over: Enter, a notification). */
  set(id: string | null): void {
    this.stop();
    this.target = id;
    if (id !== this.shown) this.show(id);
  }

  private show(id: string | null) {
    this.shown = id;
    this.switches++;
    this.apply(id);
  }

  private stop() {
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = null;
  }
}

/** Something that says whether the window is on screen, and when that changes. */
export interface Visibility {
  visible: () => boolean;
  onChange: (fn: () => void) => () => void;
}

/** The window counts as visible while the document is shown and the window has focus: a
 *  preview nobody is looking at (minimised, another Space, another app in front) is not read. */
let windowBlurred = false;
export const documentVisibility: Visibility = {
  visible: () => (typeof document === "undefined" || document.visibilityState !== "hidden") && !windowBlurred,
  onChange: (fn) => {
    if (typeof document === "undefined" || typeof window === "undefined") return () => {};
    const blur = () => {
      windowBlurred = true;
      fn();
    };
    const focus = () => {
      windowBlurred = false;
      fn();
    };
    document.addEventListener("visibilitychange", fn);
    window.addEventListener("blur", blur);
    window.addEventListener("focus", focus);
    return () => {
      document.removeEventListener("visibilitychange", fn);
      window.removeEventListener("blur", blur);
      window.removeEventListener("focus", focus);
    };
  },
};

/**
 * Mark-as-read for a conversation previewed in the pane (§6): it counts as read once it has been
 * on screen `seconds` (0: at once; null: never from a preview). The time pauses while the window
 * is hidden or unfocused; moving on, U, a layout switch or a modal cancels it.
 */
export class DwellTimer {
  private id: string | null = null;
  private left = 0;
  private startedAt = 0;
  private timer: unknown = null;
  private unwatch: (() => void) | null = null;

  constructor(
    private fire: (id: string) => void,
    private vis: Visibility = documentVisibility,
    private timers: Timers = realTimers,
    private now: () => number = () => performance.now(),
  ) {}

  /** The conversation whose dwell is running (null: none). */
  get current(): string | null {
    return this.id;
  }

  start(id: string, seconds: number | null): void {
    this.cancel();
    if (seconds === null) return;
    if (seconds <= 0) {
      this.fire(id);
      return;
    }
    this.id = id;
    this.left = seconds * 1000;
    this.unwatch = this.vis.onChange(() => this.sync());
    this.sync();
  }

  /** Stop without marking (moved on, U, modal, layout). `id`: only if it is that one's. */
  cancel(id?: string): void {
    if (id !== undefined && id !== this.id) return;
    this.pause();
    this.unwatch?.();
    this.unwatch = null;
    this.id = null;
  }

  private sync() {
    if (this.id === null) return;
    if (this.vis.visible()) this.run();
    else this.pause();
  }

  private run() {
    if (this.timer !== null) return;
    this.startedAt = this.now();
    this.timer = this.timers.set(() => {
      this.timer = null;
      const id = this.id;
      this.cancel();
      if (id) this.fire(id);
    }, this.left);
  }

  private pause() {
    if (this.timer === null) return;
    this.timers.clear(this.timer);
    this.timer = null;
    this.left = Math.max(0, this.left - (this.now() - this.startedAt));
  }
}
