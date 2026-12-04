// Native macOS → UI intents (menu bar, Dock, menu-bar icon, links, notifications) and the
// menu-bar state the UI reports back.
import { describe, expect, it, vi } from "vitest";
import { Keymap } from "../lib/keys";
import { handleIntent, menuReporter, menuState, runFind, textToHtml, OPEN_THREAD_EVENT, SEARCH_EVENT, type IntentDeps } from "./nativeBridge";

function km() {
  const k = new Keymap();
  k.define({ id: "compose.new", title: "Compose", keys: ["c", "mod+n"] });
  k.define({ id: "compose.reply", title: "Reply", keys: ["r"] });
  k.define({ id: "search.open", title: "Search", keys: ["/"] });
  return k;
}

function deps(k: Keymap) {
  const dispatched: [string, unknown][] = [];
  const composed: unknown[] = [];
  const d: IntentDeps = {
    keymap: k,
    compose: async (i) => void composed.push(i),
    dispatch: (e, detail) => void dispatched.push([e, detail]),
  };
  return { d, dispatched, composed };
}

describe("native intents", () => {
  it("a command runs the keymap command (the same handler as its shortcut)", () => {
    const k = km();
    const ran = vi.fn();
    k.on("compose.new", ran);
    const { d } = deps(k);
    expect(handleIntent({ kind: "command", id: "compose.new" }, d)).toBe(true);
    expect(ran).toHaveBeenCalledTimes(1);
    // No handler attached (e.g. Reply with nothing open): nothing happens.
    expect(handleIntent({ kind: "command", id: "compose.reply" }, d)).toBe(false);
  });

  it("a command a dialog declined (New Email over Settings) closes the dialog and runs", () => {
    const k = km();
    const ran = vi.fn();
    let modal = true;
    // The shell attaches compose.new only while no dialog is open.
    const attach = () => k.on("compose.new", ran);
    const { d } = deps(k);
    const dismiss = vi.fn(() => {
      if (!modal) return false;
      modal = false;
      return true;
    });
    let retried: (() => boolean) | null = null;
    d.dismissModals = dismiss;
    d.retry = (fn) => void (retried = fn);
    expect(handleIntent({ kind: "command", id: "compose.new" }, d)).toBe(true);
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(ran).not.toHaveBeenCalled();
    // The shell re-renders without the dialog and attaches the command: the retry runs it.
    attach();
    expect(retried!()).toBe(true);
    expect(ran).toHaveBeenCalledTimes(1);
    // Nothing to close (Reply with nothing selected): declined, no retry.
    retried = null;
    expect(handleIntent({ kind: "command", id: "compose.reply" }, d)).toBe(false);
    expect(retried).toBeNull();
  });

  it("Edit → Find runs what ⌘F runs, else search", () => {
    const k = km();
    const search = vi.fn();
    k.on("search.open", search);
    expect(runFind(k)).toBe(true);
    expect(search).toHaveBeenCalledTimes(1);
    k.define({ id: "thread.find", title: "Find in conversation", keys: ["mod+f"] });
    const find = vi.fn();
    k.on("thread.find", find);
    expect(handleIntent({ kind: "command", id: "edit.find" }, deps(k).d)).toBe(true);
    expect(find).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledTimes(1);
  });

  it("Edit → Find never opens mail search over a composer", () => {
    const k = km();
    const search = vi.fn();
    k.on("search.open", search);
    // A new-message composer and no conversation: nothing handles ⌘F, and search stays shut.
    expect(runFind(k, () => true)).toBe(false);
    expect(search).not.toHaveBeenCalled();
    // A conversation's find bar still takes it while a reply composer is open.
    k.define({ id: "thread.find", title: "Find in conversation", keys: ["mod+f"] });
    const find = vi.fn();
    k.on("thread.find", find);
    expect(runFind(k, () => true)).toBe(true);
    expect(find).toHaveBeenCalledTimes(1);
    expect(search).not.toHaveBeenCalled();
  });

  it("compose, open, reply and search go to the shell", () => {
    const { d, dispatched, composed } = deps(km());
    const c = { kind: "compose" as const, to: ["a@b.co"], cc: [], bcc: [], subject: "Hi", body: null };
    handleIntent(c, d);
    expect(composed).toEqual([c]);
    handleIntent({ kind: "openThread", threadId: "t1" }, d);
    handleIntent({ kind: "reply", threadId: "t2" }, d);
    handleIntent({ kind: "search", q: "from:ana" }, d);
    expect(dispatched).toEqual([
      [OPEN_THREAD_EVENT, { threadId: "t1" }],
      ["pg:compose", { kind: "reply", threadId: "t2" }],
      [SEARCH_EVENT, { q: "from:ana" }],
    ]);
  });

  it("mailto: body text becomes escaped paragraphs", () => {
    expect(textToHtml("Hi <Ana> & co\nline 2\n\nNext")).toBe("<p>Hi &lt;Ana&gt; &amp; co<br>line 2</p><p>Next</p>");
  });
});

describe("menu-bar state", () => {
  it("reports liveness and current keys, following remaps", () => {
    const k = km();
    const off = k.on("compose.new", () => {});
    let s = menuState(k);
    expect(s.enabled["compose.new"]).toBe(true);
    expect(s.enabled["compose.reply"]).toBe(false);
    expect(s.keys["compose.new"]).toEqual(["c", "mod+n"]);
    k.bind("compose.new", ["c"]);
    off();
    s = menuState(k);
    expect(s.keys["compose.new"]).toEqual(["c"]);
    expect(s.enabled["compose.new"]).toBe(false);
  });

  it("coalesces changes and only sends when something changed", () => {
    vi.useFakeTimers();
    try {
      const k = km();
      const sent = vi.fn();
      const r = menuReporter(k, sent, 100);
      const un = k.onChange(() => r.schedule());
      r.schedule();
      const offs = [k.on("compose.new", () => {}), k.on("compose.reply", () => {})];
      vi.advanceTimersByTime(100);
      expect(sent).toHaveBeenCalledTimes(1);
      // Detach and re-attach (an effect re-running): same state, nothing sent.
      offs[0]();
      offs[0] = k.on("compose.new", () => {});
      vi.advanceTimersByTime(100);
      expect(sent).toHaveBeenCalledTimes(1);
      offs[1]();
      vi.advanceTimersByTime(100);
      expect(sent).toHaveBeenCalledTimes(2);
      expect(sent.mock.calls[1][0].enabled["compose.reply"]).toBe(false);
      un();
    } finally {
      vi.useRealTimers();
    }
  });
});
