// Hover tooltips (tooltip.ts): placement, macOS-like timing, the keys a target advertises, and
// a guard that keeps native `title=` tooltips out of the app and every data-cmd pointing at a
// real command.
import { describe, expect, it } from "vitest";
import { keymap } from "../lib/keys";
import "../features/thread/readingCommands";
import { placeTip, SHOW_DELAY, showDelay, SLOW_DELAY, tipKeys, WARM_WINDOW } from "./tooltip";

const vp = { width: 1000, height: 800 };
const tip = { width: 120, height: 24 };
const box = (left: number, top: number, w = 40, h = 20) => ({ left, top, right: left + w, bottom: top + h });

describe("placeTip", () => {
  it("centres below the target", () => {
    expect(placeTip(box(480, 100), tip, vp)).toEqual({ x: 440, y: 126, side: "below" });
  });
  it("flips above when it does not fit below", () => {
    expect(placeTip(box(480, 770), tip, vp)).toEqual({ x: 440, y: 740, side: "above" });
  });
  it("stays inside the viewport at the left and right edges", () => {
    expect(placeTip(box(0, 100), tip, vp).x).toBe(8);
    expect(placeTip(box(980, 100, 20), tip, vp).x).toBe(1000 - 8 - 120);
  });
  it("takes above when asked and it fits, else falls back to below", () => {
    expect(placeTip(box(480, 300), tip, vp, "above")).toEqual({ x: 440, y: 270, side: "above" });
    expect(placeTip(box(480, 10), tip, vp, "above").side).toBe("below");
  });
  it("clamps on screen when it fits neither way (a target as tall as the window)", () => {
    const p = placeTip({ left: 100, top: 5, right: 200, bottom: 795 }, tip, vp);
    expect(p.y).toBeGreaterThanOrEqual(8);
    expect(p.y + tip.height).toBeLessThanOrEqual(800 - 8);
  });
  it("a tooltip wider than the window starts at the margin", () => {
    expect(placeTip(box(10, 10), { width: 1200, height: 20 }, vp).x).toBe(8);
  });
  it("centres on the given x (the pointer over a wide row) instead of the target's centre", () => {
    const row = { left: 100, top: 100, right: 900, bottom: 140 };
    expect(placeTip(row, tip, vp, "below", 200)).toEqual({ x: 140, y: 146, side: "below" });
    expect(placeTip(row, tip, vp, "below", 990).x).toBe(1000 - 8 - 120);
  });
});

describe("placeTip, start-aligned (a Settings row label)", () => {
  const vp = { width: 1440, height: 900 };
  const row = { left: 400, top: 300, right: 1100, bottom: 340 };
  it("sits above the row with its left edge on the label", () => {
    expect(placeTip(row, { width: 260, height: 40 }, vp, "above", undefined, { x: 412, min: 400, max: 1100 })).toEqual({ x: 412, y: 254, side: "above" });
  });
  it("stays inside the column on the right, and falls back below at the top", () => {
    expect(placeTip(row, { width: 260, height: 40 }, vp, "above", undefined, { x: 1000, min: 400, max: 1100 }).x).toBe(840);
    const top = { ...row, top: 20, bottom: 60 };
    expect(placeTip(top, { width: 260, height: 40 }, vp, "above", undefined, { x: 412, min: 400, max: 1100 }).side).toBe("below");
  });
});

describe("showDelay (macOS timing)", () => {
  it("waits on a first hover", () => {
    expect(showDelay(10_000, false, -Infinity)).toBe(SHOW_DELAY);
    expect(SHOW_DELAY).toBeGreaterThanOrEqual(400);
    expect(SHOW_DELAY).toBeLessThanOrEqual(500);
  });
  it("is instant while one is showing (moving to the next target)", () => {
    expect(showDelay(10_000, true, -Infinity)).toBe(0);
  });
  it("is instant just after one hid, and waits again once the window has passed", () => {
    expect(showDelay(10_000, false, 10_000 - WARM_WINDOW + 1)).toBe(0);
    expect(showDelay(10_000, false, 10_000 - WARM_WINDOW - 1)).toBe(SHOW_DELAY);
  });
  it("slow (informational) targets always wait the long delay, never warm", () => {
    expect(showDelay(10_000, true, -Infinity, true)).toBe(SLOW_DELAY);
    expect(showDelay(10_000, false, 10_000, true)).toBe(SLOW_DELAY);
    expect(SLOW_DELAY).toBeGreaterThan(SHOW_DELAY);
  });
});

const el = (attrs: Record<string, string>) => ({ getAttribute: (a: string) => attrs[a] ?? null });

describe("tipKeys", () => {
  it("shows a command's current keys, remaps included", () => {
    expect(tipKeys(el({ "data-cmd": "triage.archive" }))).toEqual(["e"]);
    keymap.bind("triage.archive", ["y"]);
    try {
      expect(tipKeys(el({ "data-cmd": "triage.archive" }))).toEqual(["y"]);
    } finally {
      keymap.bind("triage.archive", ["e"]);
    }
    keymap.bind("triage.archive", []);
    try {
      expect(tipKeys(el({ "data-cmd": "triage.archive" }))).toEqual([]);
    } finally {
      keymap.bind("triage.archive", ["e"]);
    }
  });
  it("lists data-keys first, then the command's keys, without repeats, two at most", () => {
    expect(tipKeys(el({ "data-keys": "shift+enter", "data-cmd": "find.prev" }))).toEqual(["shift+enter", "mod+shift+g"]);
    expect(tipKeys(el({ "data-keys": "e", "data-cmd": "triage.archive" }))).toEqual(["e"]);
    expect(tipKeys(el({ "data-cmd": "compose.new" }))).toEqual(["c", "mod+n"]);
    expect(tipKeys(el({ "data-keys": "mod+1 | mod+2 | mod+3" }))).toEqual(["mod+1", "mod+2"]);
  });
  it("keeps a chord that contains a comma whole (⌘,)", () => {
    expect(tipKeys(el({ "data-keys": "mod+," }))).toEqual(["mod+,"]);
  });
  it("advertises nothing for an unknown command", () => {
    expect(tipKeys(el({ "data-cmd": "no.such.command" }))).toEqual([]);
  });
});

// ── Guard ────────────────────────────────────────────────────────────────

/** Every source file under src/ (tests aside), as text, keyed by its path from src/. */
const RAW = import.meta.glob(["../**/*.ts", "../**/*.tsx", "!../**/*.test.ts", "!../**/*.test.tsx"], { query: "?raw", import: "default", eager: true }) as Record<string, string>;

/**
 * Native `title=` tooltips allowed in src/ (file:element). An iframe's title is its accessible
 * name (screen readers announce the frame by it), not a hover tooltip, so it stays.
 */
const TITLE_ALLOW = new Set(["features/thread/MailFrame.tsx:iframe"]);

/** The JSX tag a `title=` at `pos` belongs to (walking back over balanced braces). */
function tagAt(s: string, pos: number): string | null {
  let depth = 0;
  for (let i = pos - 1; i >= 0; i--) {
    const c = s[i];
    if (c === "}") depth++;
    else if (c === "{") depth--;
    else if (depth === 0 && c === "<" && /[A-Za-z]/.test(s[i + 1] ?? "")) return /^[A-Za-z][\w.]*/.exec(s.slice(i + 1))![0];
    if (depth < 0) return null;
  }
  return null;
}

describe("tooltip guard", () => {
  const files = Object.entries(RAW).map(([p, text]) => ({ rel: p.replace(/^\.\.\//, "").replace(/^\.\//, "app/"), text }));
  it("reads the sources", () => expect(files.length).toBeGreaterThan(100));

  it("no native title= tooltips on DOM elements (use data-tip, app/tooltip.ts)", () => {
    const bad: string[] = [];
    for (const { rel, text } of files) {
      if (rel === "app/tooltip.ts") continue; // its own comments name the attribute
      for (const m of text.matchAll(/(?<=[\s{(])title=(?=["'{`])/g)) {
        const tag = tagAt(text, m.index!);
        // A component's `title` prop is data, not a DOM attribute; an HTML string's title= is.
        if (tag && /^[A-Z]/.test(tag)) continue;
        if (tag && TITLE_ALLOW.has(`${rel}:${tag}`)) continue;
        bad.push(`${rel}:${text.slice(0, m.index).split("\n").length} <${tag ?? "?"}>`);
      }
      for (const m of text.matchAll(/setAttribute\(\s*["']title["']|\.title\s*=(?!=)/g)) {
        if (/document\.title\s*=/.test(text.slice(Math.max(0, m.index! - 9), m.index! + 8))) continue;
        bad.push(`${rel}:${text.slice(0, m.index).split("\n").length} (DOM title)`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("every data-cmd names a defined command", () => {
    const defined = new Set(keymap.definitions().map((d) => d.id));
    const used = new Set<string>();
    for (const { text } of files) {
      for (const m of text.matchAll(/data-cmd=(?:"([^"]+)"|\{"([^"]+)"\})/g)) used.add(m[1] ?? m[2]);
      // Keys shown only where they act (the cursor row, the current message): {cond ? "id" : undefined}.
      for (const m of text.matchAll(/data-cmd=\{[^{}?]*\?\s*"([^"]+)"/g)) used.add(m[1]);
      // Commands handed to data-cmd through data (sidebar items, picker options).
      for (const m of text.matchAll(/\bcmd: "([^"]+)"/g)) used.add(m[1]);
    }
    for (const id of ["triage.archive", "composer.send", "go.inbox", "thread.toggleMessage", "triage.trash"]) expect(used, id).toContain(id);
    expect([...used].filter((id) => !defined.has(id))).toEqual([]);
  });

  it("data-cmd expressions in the action bars resolve to defined commands", async () => {
    // ThreadActions passes ids from its own tables (TRIAGE / REPLY_COMMAND): check them by rendering.
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { createElement } = await import("react");
    const { ThreadActionBar } = await import("../features/thread/ThreadActions");
    const html = renderToStaticMarkup(createElement(ThreadActionBar, { starred: false }));
    const ids = [...html.matchAll(/data-cmd="([^"]+)"/g)].map((m) => m[1]);
    expect(ids.length).toBe(5);
    const defined = new Set(keymap.definitions().map((d) => d.id));
    expect(ids.filter((id) => !defined.has(id))).toEqual([]);
  });
});
