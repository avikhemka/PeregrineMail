// dispatchKey: Tab-reached controls keep Enter/Space; a held Space opens once.
import { afterEach, describe, expect, it } from "vitest";
import { keymap } from "../lib/keys";
import { activatesFocusedControl, dispatchKey } from "./keyboard";
import "../features/thread/readingCommands"; // binds Space to attachment.quicklook after thread.open

/** A stand-in element: `closest` finds itself when it is a control. */
function el(control: boolean, keysSpace = false) {
  const self = {
    tagName: control ? "BUTTON" : "DIV",
    closest: (_sel: string) => (control ? self : null),
    hasAttribute: (a: string) => keysSpace && a === "data-keys-space",
  };
  return self as unknown as EventTarget;
}

function key(k: string, target: EventTarget, repeat = false) {
  const e = {
    key: k,
    code: k === " " ? "Space" : k,
    repeat,
    target,
    isComposing: false,
    defaultPrevented: false,
    preventDefault() {
      e.defaultPrevented = true;
    },
    stopPropagation() {},
  };
  return e;
}
const send = (e: ReturnType<typeof key>) => dispatchKey(e as unknown as KeyboardEvent);
const body = el(false);

// Dev builds time each handled key on the next frame; nothing to paint here.
(globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame ??= () => 0;

const offs: (() => void)[] = [];
afterEach(() => {
  while (offs.length) offs.pop()!();
});

describe("activatesFocusedControl", () => {
  const byTab = () => true;
  const notByTab = () => false;
  it("is true only for Enter/Space on a control reached with Tab", () => {
    const b = el(true);
    expect(activatesFocusedControl({ key: "Enter", target: b }, byTab)).toBe(true);
    expect(activatesFocusedControl({ key: " ", target: b }, byTab)).toBe(true);
    expect(activatesFocusedControl({ key: "j", target: b }, byTab)).toBe(false);
    expect(activatesFocusedControl({ key: "Enter", target: b, metaKey: true }, byTab)).toBe(false);
    // Focused by a mouse click or handed back after a dialog: the shortcuts win.
    expect(activatesFocusedControl({ key: "Enter", target: b }, notByTab)).toBe(false);
    expect(activatesFocusedControl({ key: "Enter", target: el(false) }, byTab)).toBe(false);
    expect(activatesFocusedControl({ key: "Enter", target: null }, byTab)).toBe(false);
  });
  it("leaves Space to the shortcut on a control marked data-keys-space (attachments: Quick Look)", () => {
    const att = el(true, true);
    expect(activatesFocusedControl({ key: " ", target: att }, byTab)).toBe(false);
    expect(activatesFocusedControl({ key: "Enter", target: att }, byTab)).toBe(true);
  });
});

describe("dispatchKey", () => {
  it("passes Enter on a focused button to the shortcuts unless Tab put focus there", () => {
    let ran = 0;
    offs.push(keymap.on("thread.open", () => void ran++));
    const e = key("Enter", el(true));
    send(e); // not reached by Tab in this test: the shortcut runs
    expect(ran).toBe(1);
    expect(e.defaultPrevented).toBe(true);
  });

  it("swallows the key repeat of a Space that opened a conversation, until a fresh press", () => {
    let opens = 0;
    let looks = 0;
    let open = false;
    offs.push(keymap.on("thread.open", () => (open ? false : ((open = true), opens++, true))));
    offs.push(keymap.on("attachment.quicklook", () => void looks++));
    send(key(" ", body));
    const rep = key(" ", body, true);
    send(rep);
    send(key(" ", body, true));
    expect([opens, looks]).toEqual([1, 0]);
    expect(rep.defaultPrevented).toBe(true);
    send(key(" ", body)); // a new press
    expect(looks).toBe(1);
    // Repeats of a Space that paged / Quick Looked are not swallowed (holding Space pages on).
    send(key(" ", body, true));
    expect(looks).toBe(2);
  });
});

describe("currentChord", () => {
  it("names the triggering key while a handler runs, null otherwise", () => {
    const seen: (string | null)[] = [];
    offs.push(keymap.on("thread.open", () => void seen.push(keymap.currentChord)));
    keymap.handle({ key: " " });
    keymap.handle({ key: "Enter" });
    keymap.run("thread.open");
    expect(seen).toEqual(["space", "enter", null]);
    expect(keymap.currentChord).toBeNull();
  });
});
