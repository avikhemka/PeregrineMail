// End-to-end shortcut harness: drives the production UI build (against the in-browser mock,
// src/lib/mock.ts) in headless Chromium with real key events, and reads the app's state off
// the DOM. Used by tests/e2e-shortcuts/run.mjs; cases live in tests/e2e-shortcuts/cases/*.mjs.
//
//   import { test, assert } from "../lib/harness.mjs";
//   test("S stars the cursor row", { covers: ["triage.star@list"] }, async (app) => {
//     const before = await app.state();
//     await app.press("s");
//     await app.until((s) => s.rows[0].starred, "row 0 starred");
//   });
//
// Each test gets a fresh browser context (own localStorage, own mock backend) and page.

import assertMod from "node:assert/strict";

export const assert = assertMod;

/** Registered tests, in file order. */
export const registry = [];
let currentFile = "";
export const setCurrentFile = (f) => (currentFile = f);

/**
 * Register a test.
 * opts.query   extra mock URL knobs (merged over DEFAULT_QUERY; null removes one)
 * opts.covers  inventory cells this test proves, "command.id@context" (see inventory.json)
 * opts.init    function run in the page before the app loads (addInitScript), e.g. seed localStorage
 * opts.timeout per-test timeout in ms (default 20 s)
 * opts.skip    string reason: listed as skipped
 */
export function test(name, opts, fn) {
  if (typeof opts === "function") [opts, fn] = [{}, opts];
  registry.push({ name, file: currentFile, opts: opts ?? {}, fn });
}

/** Small and fast: 300 threads, no simulated new mail, no splits, AI on without random failures. */
// reject=0: the mock otherwise refuses 5% of server writes at random (a test of a failure path
// sets reject or uses the mock's forceReject).
export const DEFAULT_QUERY = { threads: "300", newmail: "0", splits: "0", ai: "configured", aifail: "0", reject: "0" };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── keys ────────────────────────────────────────────────────────────────
// Keymap chord syntax (src/lib/keys.ts) → Playwright key names. "mod" is ⌘ (the app maps
// metaKey to "mod" on every platform, see chordFromEvent).
const NAMED = {
  enter: "Enter",
  escape: "Escape",
  esc: "Escape",
  down: "ArrowDown",
  up: "ArrowUp",
  left: "ArrowLeft",
  right: "ArrowRight",
  backspace: "Backspace",
  backslash: "Backslash",
  delete: "Delete",
  tab: "Tab",
  space: "Space",
  pagedown: "PageDown",
  pageup: "PageUp",
  home: "Home",
  end: "End",
};
const MODS = { mod: "Meta", cmd: "Meta", meta: "Meta", ctrl: "Control", alt: "Alt", option: "Alt", shift: "Shift" };

/** "mod+shift+f" → "Meta+Shift+KeyF"; "shift+s" → "Shift+KeyS"; "#" → "#"; "g" → "g". */
export function toPlaywright(chord) {
  if (chord === "+") return "+";
  const parts = chord.split("+");
  let key = parts.pop();
  if (key === "" && parts.length) key = "+"; // "mod++"
  const mods = parts.map((m) => MODS[m.toLowerCase()] ?? m);
  let k;
  if (NAMED[key.toLowerCase()]) k = NAMED[key.toLowerCase()];
  else if (/^[a-z]$/i.test(key)) k = mods.length ? `Key${key.toUpperCase()}` : key.toLowerCase();
  else if (/^[0-9]$/.test(key)) k = mods.length ? `Digit${key}` : key;
  else if (key === ",") k = "Comma";
  else if (key === ".") k = "Period";
  else if (key === "/") k = mods.length ? "Slash" : "/";
  else k = key; // "#", "?", "!" and other symbols: typed as the character
  return [...mods, k].join("+");
}

// ── state probe (runs in the page) ──────────────────────────────────────
function probe() {
  const txt = (el) => (el ? el.textContent.replace(/\s+/g, " ").trim() : null);
  const q = (s, r = document) => r.querySelector(s);
  const qa = (s, r = document) => [...r.querySelectorAll(s)];
  const visible = (el) => !!el && !el.closest("[hidden]") && el.getClientRects().length > 0;
  const rowEls = qa(".tl [role=option][data-thread-id]").sort((a, b) => Number(a.id.slice(4)) - Number(b.id.slice(4)));
  const row = (el) => ({
    index: Number(el.id.slice(4)),
    id: el.getAttribute("data-thread-id"),
    subject: txt(q(".row-subject", el)),
    from: txt(q(".row-from", el)),
    unread: el.classList.contains("row--unread"),
    selected: el.getAttribute("aria-selected") === "true",
    checked: el.classList.contains("row--checked"),
    starred: !!q(".row-glyph--star", el),
    muted: !!q(".row-glyph--muted", el),
  });
  const listVisible = visible(q(".tl"));
  const rows = listVisible ? rowEls.map(row) : [];
  const article = q("article.tv[data-thread-id]");
  const thread = article && visible(article) ? { id: article.getAttribute("data-thread-id"), subject: article.getAttribute("aria-label") } : null;
  // The open conversation's flags: its (hidden) list row's unread / star / mute, and the star in
  // the conversation header. A key that stars or marks unread behind a modal changes these.
  const openRow = thread && rowEls.find((e) => e.getAttribute("data-thread-id") === thread.id);
  const openFlags = thread
    ? { unread: openRow ? openRow.classList.contains("row--unread") : null, starred: openRow ? !!q(".row-glyph--star", openRow) : null, muted: openRow ? !!q(".row-glyph--muted", openRow) : null, headerStar: !!q("article.tv .tv-starred") }
    : null;
  const composerEl = q("section.composer");
  const aiBar = q(".ai-bar");
  const sum = q("section.ai-sum");
  const sbInput = q(".main-bar .sb input");
  const act = document.activeElement;
  const settingsSection = txt(q(".set-sheet .set-nav-item.is-active > span"));
  const snz = q(".snz-list[aria-label='Snoozed conversations and reminders']");
  const sched = q(".main-body [aria-label*='Scheduled' i][role=listbox], .sched-list, .outbox-list");
  return {
    title: txt(q(".main-title h1")),
    subtitle: txt(q(".main-title .main-sub")),
    selectedCount: (() => {
      const m = /(\d[\d,]*) conversations? selected/.exec(txt(q(".main-selected")) ?? "");
      return m ? Number(m[1].replace(/,/g, "")) : 0;
    })(),
    split: txt(q(".spl-tab.is-active .spl-name")),
    rows,
    cursor: rows.find((r) => r.selected) ?? null,
    thread,
    openFlags,
    dialogs: qa("[role=dialog]").filter(visible).map((d) => d.getAttribute("aria-label")).filter((l) => l !== "Settings sections" && l !== "Sync status"),
    composer: composerEl ? { title: composerEl.getAttribute("aria-label"), focused: composerEl.contains(act) } : null,
    aiBar: aiBar ? (/ai-bar--(\w+) ai-bar--(\w+)/.exec(aiBar.className) ?? []).slice(1).join(":") : null,
    summary: sum ? (/ai-sum--(\w+)/.exec(sum.className)?.[1] ?? "shown") : null,
    search: sbInput ? { value: sbInput.value, focused: act === sbInput } : null,
    toasts: qa(".toasts .toast").map((t) => txt(q(".toast-text", t)) ?? txt(t)),
    chordHint: txt(q(".chord-hint kbd")),
    settingsSection,
    snoozed: snz ? qa(".snz-row", snz).length : null,
    scheduled: sched ? true : null,
    // Focus mode (docs/focus-mode.md): its bar's "N left", the skipped count, the why-chips, and
    // which card shows when no conversation is on screen. null outside focus.
    focusMode: (() => {
      const bar = q(".fx-bar");
      if (!bar) return null;
      const left = q(".fx-left", bar)?.getAttribute("data-focus-left");
      const skipped = /([\d,]+) skipped/.exec(txt(q(".fx-skipped", bar)) ?? "");
      return {
        left: left == null ? null : Number(left),
        skipped: skipped ? Number(skipped[1].replace(/,/g, "")) : 0,
        chips: qa(".fx-chip", bar).map(txt),
        end: !!q(".fx-card--end"),
        loading: !!q(".fx-card--loading"),
        endText: txt(q(".fx-card--end .fx-card-title")),
        endBody: qa(".fx-card--end .fx-card-body").map(txt).join(" | "),
        keys: !!q(".fx-keys"),
        // docs/delight-and-focus.md: the section pill, the message slot, the checkpoint card.
        section: q("[data-focus-section]", bar)?.getAttribute("data-focus-section") ?? null,
        sectionText: txt(q("[data-focus-section]", bar)),
        slot: txt(q(".dl-slot", bar)) || null,
        checkpoint: !!q(".fx-card--checkpoint"),
        checkpointText: txt(q(".fx-card--checkpoint .fx-card-title")),
      };
    })(),
    // Progress and celebration: the sidebar's Today line, the inbox chip, a zero state.
    today: txt(q(".dl-today")),
    inboxChip: txt(q(".dl-chip strong")),
    zero: txt(q(".dl-zero .dl-zero-line")),
    // Think later's pile as the UI holds it (dev / e2e builds), and the sidebar's count.
    pile: typeof window.__pgThinkLater === "function" ? window.__pgThinkLater() : null,
    pileCount: (() => {
      const b = q('.sb-item[data-cmd="go.thinkLater"] .sb-count');
      return b ? Number(txt(b).replace(/,/g, "")) : 0;
    })(),
    // Insights (docs/insights.md): the page, its range, mode, focused card, read-out and figures.
    insights: (() => {
      const p = q(".ins-page:not([hidden])");
      if (!p) return null;
      const fc = q(".ins-card.is-focused");
      const line = txt(q(".ins-card--time")) ?? "";
      const dm = /([\d,]+) decisions?/.exec(line);
      return {
        ready: p.hasAttribute("data-insights-ready"),
        range: p.getAttribute("data-insights-range"),
        mode: p.getAttribute("data-insights-mode"),
        focused: fc ? fc.getAttribute("data-insights-card") : null,
        focusedText: txt(fc),
        readout: txt(q("[data-insights-readout]")),
        time: txt(q('[data-insights-figure="time"]')),
        timeCard: line,
        decisions: dm ? Number(dm[1].replace(/,/g, "")) : null,
        how: !!q(".ins-how") || qa("[role=dialog]").some((d) => d.getAttribute("aria-label") === "How we count"),
        rowCursor: q(".ins-prow.is-cursor")?.getAttribute("data-insights-row") ?? null,
        recap: txt(q("[data-insights-recap]")),
        cards: qa("[data-insights-card]").map((c) => c.getAttribute("data-insights-card")),
      };
    })(),
    focus: act && act !== document.body ? { tag: act.tagName.toLowerCase(), label: act.getAttribute("aria-label"), cls: String(act.className || "").slice(0, 60), editable: act.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(act.tagName) } : null,
  };
}

// ── undo steps (WebKit) ─────────────────────────────────────────────────
/**
 * Page init script for Playwright's WebKit: one ⌘Z (or ⇧⌘Z) unapplies at most ONE undo step,
 * as in the app.
 *
 * WebKit files every edit (typing, an execCommand) as a step with the native undo manager, which
 * groups steps by input event: in a WKWebView driven by real key events (the app) each key press
 * closes its group, so ⌘Z undoes exactly the last edit. Playwright's WebKit injects input
 * without going through the app's event loop, so after a navigation the group often never
 * closes and one ⌘Z undoes every edit since: typing in two places 400 ms apart, with no app
 * code involved, comes back in one ⌘Z. (Measured both ways; Chromium undoes one step.) The
 * manager still unapplies the steps one at a time, newest first, each announced by a
 * `beforeinput` historyUndo / historyRedo, so cancelling every one after the first of a key
 * press leaves exactly the one-step result the app shows. The first step itself is never
 * touched: an edit the app made as two steps, or merged into the user's typing, still fails.
 * Limit: steps cancelled this way are gone from the stack (a later ⌘Z skips them).
 */
export function oneUndoStepPerKey() {
  let unapplied = 0;
  addEventListener("keydown", () => (unapplied = 0), true);
  addEventListener(
    "beforeinput",
    (e) => {
      if ((e.inputType === "historyUndo" || e.inputType === "historyRedo") && unapplied++) e.preventDefault();
    },
    true,
  );
}

// ── app driver ──────────────────────────────────────────────────────────
export class App {
  constructor(page, base, query, engine = "chromium") {
    this.engine = engine;
    this.page = page;
    this.base = base;
    this.query = query;
    this.errors = [];
    this.log = [];
  }

  url(query = this.query) {
    const qs = new URLSearchParams(Object.entries(query).filter(([, v]) => v !== null && v !== undefined)).toString();
    return `${this.base}/?${qs}`;
  }

  /** Load the app and wait for the first list rows (or `ready` selector). */
  async load({ ready = ".tl [role=option][data-thread-id]" } = {}) {
    await this.goto(this.url());
    if (ready) await this.page.waitForSelector(ready, { timeout: 15_000 });
    await this.settle(150);
    await this.blur();
    return this;
  }

  /**
   * Navigate the page to `url`, replacing the current history entry. In the app the UI is the
   * webview's first and only document, so there is nothing to go back to; Playwright's WebKit
   * goes back on ⌫ when there is (WKWebView does not), so a plain goto would let a key the app
   * leaves alone navigate the test page away.
   */
  async goto(url) {
    await this.page.evaluate((u) => location.replace(u), url).catch(() => {});
    await this.page.waitForURL(url, { waitUntil: "load" });
  }

  /** Let React commit and paint: two animation frames plus `ms`. */
  async settle(ms = 40) {
    await this.page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
    if (ms) await sleep(ms);
  }

  /** Move focus off any field (the list's keyboard scope). */
  async blur() {
    await this.page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined));
  }

  /**
   * Press keys like the owner would. Accepts keymap syntax: "j", "shift+s", "mod+k",
   * "g i" (a sequence: chords pressed one after the other), "#", "?", "mod+shift+backspace".
   * Several arguments are pressed in order.
   */
  async press(...seqs) {
    for (const seq of seqs) {
      const chords = seq.trim() === "" ? [" "] : seq.trim().split(/\s+/);
      for (const [i, c] of chords.entries()) {
        if (i) await sleep(30);
        this.log.push(c);
        await this.page.keyboard.press(c === " " ? "Space" : toPlaywright(c));
      }
      await this.settle();
    }
  }

  /** Type text into whatever has focus (fields, composer). */
  async type(text) {
    await this.page.keyboard.type(text, { delay: 5 });
    await this.settle();
  }

  async click(selector) {
    await this.page.click(selector);
    await this.settle();
  }

  /**
   * Press the left button at `from`, move to `to` in steps, release: a mouse drag (text
   * selection). Chromium: sent as raw CDP input, because Playwright's Chromium mouse.move with
   * a button held waits on a script in every frame, and never returns over a script-less
   * sandboxed frame (a message body). WebKit: Playwright's mouse.
   */
  async drag(from, to, steps = 6) {
    const at = (i) => ({ x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps });
    if (this.engine === "chromium") {
      const cdp = await this.page.context().newCDPSession(this.page);
      const ev = (type, p, buttons) => cdp.send("Input.dispatchMouseEvent", { type, x: p.x, y: p.y, button: "left", buttons, clickCount: 1 });
      await ev("mouseMoved", from, 0);
      await ev("mousePressed", from, 1);
      for (let i = 1; i <= steps; i++) await ev("mouseMoved", at(i), 1);
      await ev("mouseReleased", to, 0);
      await cdp.detach();
    } else {
      await this.page.mouse.move(from.x, from.y);
      await this.page.mouse.down();
      for (let i = 1; i <= steps; i++) await this.page.mouse.move(at(i).x, at(i).y);
      await this.page.mouse.up();
    }
    await this.settle();
  }

  /** A snapshot of what the owner would see (see `probe`). */
  state() {
    return this.page.evaluate(probe);
  }

  /** Poll `state()` until `pred(state)` is truthy; returns that state. Throws with the last state. */
  async until(pred, what = "condition", timeout = 4000) {
    const t0 = Date.now();
    let s;
    for (;;) {
      s = await this.state();
      try {
        if (pred(s)) return s;
      } catch {
        /* not yet */
      }
      if (Date.now() - t0 > timeout) {
        const err = new Error(`Timed out after ${timeout} ms waiting for: ${what}`);
        err.state = s;
        throw err;
      }
      await sleep(25);
    }
  }

  /** Assert that `pick(state)` does not change for `ms` after `act()` (a key that must be inert). */
  async unchanged(act, pick, what = "state", ms = 400) {
    const before = pick(await this.state());
    await act();
    await sleep(ms);
    const after = pick(await this.state());
    assert.deepEqual(after, before, `${what} changed but should not have`);
  }

  /** Open the conversation at the cursor (Enter) and wait for it. */
  async openThread() {
    const s = await this.state();
    const id = s.cursor?.id;
    await this.press("enter");
    return this.until((x) => x.thread && (!id || x.thread.id === id), `conversation ${id} open`);
  }

  /** Run a keymap-independent action in the page (debug only). */
  eval(fn, arg) {
    return this.page.evaluate(fn, arg);
  }
}
