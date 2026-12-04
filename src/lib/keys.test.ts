import { describe, expect, it } from "vitest";
import { chordFromEvent, displayKeys, isImeKey, Keymap, M1_COMMANDS, normalizeChord, normalizeSequence } from "./keys";

function km() {
  const k = new Keymap();
  for (const c of M1_COMMANDS) k.define(c);
  return k;
}

describe("chords", () => {
  it("normalises events", () => {
    expect(chordFromEvent({ key: "j" })).toBe("j");
    expect(chordFromEvent({ key: "J", shiftKey: true })).toBe("shift+j");
    expect(chordFromEvent({ key: "k", code: "KeyK", metaKey: true })).toBe("mod+k");
    expect(chordFromEvent({ key: "˚", code: "KeyK", altKey: true })).toBe("alt+k");
    expect(chordFromEvent({ key: "Enter" })).toBe("enter");
    expect(chordFromEvent({ key: "Escape" })).toBe("escape");
    expect(chordFromEvent({ key: "ArrowDown" })).toBe("down");
    expect(chordFromEvent({ key: "#", shiftKey: true })).toBe("#");
    expect(chordFromEvent({ key: " " })).toBe("space");
    expect(chordFromEvent({ key: "Shift", shiftKey: true })).toBeNull();
  });

  it("normalises written bindings", () => {
    expect(normalizeChord("Shift+Cmd+K")).toBe("mod+shift+k");
    expect(normalizeChord("Enter")).toBe("enter");
    expect(normalizeSequence(" G   I ")).toBe("g i");
  });

  it("formats for display", () => {
    expect(displayKeys("mod+k")).toEqual(["⌘", "K"]);
    expect(displayKeys("g i")).toEqual(["G", "I"]);
    expect(displayKeys("escape")).toEqual(["Esc"]);
  });
});

describe("Keymap", () => {
  it("runs the handler bound to a single key", () => {
    const k = km();
    let n = 0;
    k.on("nav.down", () => void n++);
    expect(k.handle({ key: "j" })).toBe(true);
    expect(k.handle({ key: "ArrowDown" })).toBe(true);
    expect(n).toBe(2);
  });

  it("runs only `repeat` commands for a held key's auto-repeat, and never a sequence", () => {
    const k = km();
    const hits: string[] = [];
    k.on("nav.down", () => void hits.push("down"));
    k.on("thread.open", () => void hits.push("open"));
    k.on("go.inbox", () => void hits.push("inbox"));
    expect(k.handle({ key: "j", repeat: true })).toBe(true);
    expect(k.handle({ key: "Enter", repeat: true })).toBe(false);
    expect(k.handle({ key: "Enter" })).toBe(true);
    expect(k.handle({ key: "g" }, 1000)).toBe(true);
    expect(k.handle({ key: "i", repeat: true }, 1100)).toBe(false);
    expect(hits).toEqual(["down", "open"]);
  });

  it("isImeKey: composing, or WebKit's keyCode 229 after compositionend", () => {
    expect(isImeKey({ isComposing: true })).toBe(true);
    expect(isImeKey({ isComposing: false, keyCode: 229 })).toBe(true);
    expect(isImeKey({ isComposing: false, keyCode: 13 })).toBe(false);
  });

  it("does not consume keys with no active handler", () => {
    const k = km();
    expect(k.handle({ key: "Escape" })).toBe(false);
    expect(k.handle({ key: "x" })).toBe(false);
  });

  it("handles sequences within the timeout", () => {
    const k = km();
    const hits: string[] = [];
    k.on("go.inbox", () => void hits.push("inbox"));
    k.on("go.sent", () => void hits.push("sent"));
    expect(k.handle({ key: "g" }, 1000)).toBe(true); // prefix consumed
    expect(k.handle({ key: "i" }, 1500)).toBe(true);
    expect(k.handle({ key: "g" }, 3000)).toBe(true);
    expect(k.handle({ key: "t" }, 3100)).toBe(true);
    expect(hits).toEqual(["inbox", "sent"]);
  });

  it("drops a stale prefix and treats the next key on its own", () => {
    const k = km();
    let down = 0;
    let inbox = 0;
    k.on("nav.down", () => void down++);
    k.on("go.inbox", () => void inbox++);
    k.handle({ key: "g" }, 0);
    expect(k.handle({ key: "i" }, 5000)).toBe(false); // too late: plain "i" is unbound
    k.handle({ key: "g" }, 6000);
    expect(k.handle({ key: "j" }, 6100)).toBe(true); // not a continuation → "j"
    expect(inbox).toBe(0);
    expect(down).toBe(1);
  });

  it("reports the pending prefix for hint UIs", () => {
    const k = km();
    const seen: (string | null)[] = [];
    k.onPendingChange((s) => seen.push(s));
    k.handle({ key: "g" }, 0);
    k.handle({ key: "x" }, 10);
    expect(seen).toEqual(["g", null]);
  });

  it("stacks handlers: the newest runs first and may decline", () => {
    const k = km();
    const log: string[] = [];
    k.on("nav.back", () => void log.push("outer"));
    const off = k.on("nav.back", () => {
      log.push("inner-declines");
      return false;
    });
    k.handle({ key: "Escape" });
    off();
    const off2 = k.on("nav.back", () => void log.push("modal"));
    k.handle({ key: "Escape" });
    off2();
    k.handle({ key: "Escape" });
    expect(log).toEqual(["inner-declines", "outer", "modal", "outer"]);
  });

  it("supports remapping and lists commands with their keys", () => {
    const k = km();
    k.bind("nav.down", ["n"]);
    let n = 0;
    k.on("nav.down", () => void n++);
    expect(k.handle({ key: "j" })).toBe(false);
    expect(k.handle({ key: "n" })).toBe(true);
    expect(n).toBe(1);
    const cmd = k.commands().find((c) => c.id === "nav.down")!;
    expect(cmd.keys).toEqual(["n"]);
    expect(cmd.title).toBe("Next conversation");
    expect(k.keysFor("palette.open")).toEqual(["mod+k"]);
  });

  it("run() invokes a command by id (palette path)", () => {
    const k = km();
    let ran = false;
    k.on("go.all", () => void (ran = true));
    expect(k.run("go.all")).toBe(true);
    expect(ran).toBe(true);
    expect(k.run("go.spam")).toBe(false);
  });
});

describe("fallback handlers", () => {
  it("a fallback runs only when no normal handler takes the command, whatever the order", () => {
    const k = new Keymap();
    const calls: string[] = [];
    const offView = k.on("ai.summarize", () => {
      calls.push("view");
      return true;
    });
    // Registered later (e.g. re-registered when the AI status loaded): must still not win.
    const offFallback = k.on("ai.summarize", () => {
      calls.push("fallback");
      return true;
    }, { fallback: true });
    expect(k.run("ai.summarize")).toBe(true);
    expect(calls).toEqual(["view"]);
    offView();
    expect(k.run("ai.summarize")).toBe(true);
    expect(calls).toEqual(["view", "fallback"]);
    offFallback();
    expect(k.run("ai.summarize")).toBe(false);
  });

  it("a declining handler lets the fallback run", () => {
    const k = new Keymap();
    k.on("x", () => false);
    let hit = false;
    k.on("x", () => { hit = true; }, { fallback: true });
    expect(k.run("x")).toBe(true);
    expect(hit).toBe(true);
  });
});

describe("currentPressAt", () => {
  it("is the key's timeStamp while its handler runs, never later than now, and null outside", () => {
    const k = km();
    const seen: (number | null)[] = [];
    k.on("nav.down", () => (seen.push(k.currentPressAt), true));
    const before = performance.now();
    expect(k.handle({ key: "j", timeStamp: 5 })).toBe(true);
    expect(seen[0]).toBe(5);
    k.handle({ key: "j", timeStamp: performance.now() + 60_000 });
    expect(seen[1]).toBeLessThanOrEqual(performance.now());
    k.handle({ key: "j" });
    expect(seen[2]).toBeGreaterThanOrEqual(before);
    expect(k.currentPressAt).toBeNull();
    k.run("nav.down");
    expect(seen[3]).toBeNull();
  });
});
