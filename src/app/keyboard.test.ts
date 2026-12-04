// dispatchKey: Tab-reached controls keep Enter/Space; a held Space opens once.
import { afterEach, describe, expect, it } from "vitest";
import { keymap } from "../lib/keys";
import { activatesFocusedControl, dispatchKey, guardHeldKey, quietEnter } from "./keyboard";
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

function key(k: string, target: EventTarget, repeat = false, more: { keyCode?: number; isComposing?: boolean; metaKey?: boolean; shiftKey?: boolean } = {}) {
  const e = {
    key: k,
    code: k === " " ? "Space" : k,
    repeat,
    target,
    isComposing: false,
    keyCode: 0,
    ...more,
    defaultPrevented: false,
    stopped: false,
    preventDefault() {
      e.defaultPrevented = true;
    },
    stopPropagation() {},
    stopImmediatePropagation() {
      e.stopped = true;
    },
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
    let pages = 0;
    let open = false;
    offs.push(keymap.on("thread.open", () => (open ? false : ((open = true), opens++, true))));
    offs.push(keymap.on("attachment.quicklook", () => void looks++));
    offs.push(keymap.on("thread.pageDown", () => void pages++));
    send(key(" ", body));
    const rep = key(" ", body, true);
    send(rep);
    send(key(" ", body, true));
    // The conversation the press opened is neither Quick Looked nor paged by its repeats.
    expect([opens, looks, pages]).toEqual([1, 0, 0]);
    expect(rep.defaultPrevented).toBe(true);
    send(key(" ", body)); // a new press
    expect(looks).toBe(1);
    // A held Space Quick Looks once too (only moving commands repeat) …
    const rep2 = key(" ", body, true);
    send(rep2);
    expect(looks).toBe(1);
    expect(rep2.defaultPrevented).toBe(true);
  });

  it("keeps paging while Space is held in a conversation with no attachment (thread.pageDown repeats)", () => {
    let pages = 0;
    offs.push(keymap.on("attachment.quicklook", () => false));
    offs.push(keymap.on("thread.pageDown", () => void pages++));
    send(key(" ", body));
    for (let i = 0; i < 5; i++) {
      const rep = key(" ", body, true);
      send(rep);
      expect(rep.defaultPrevented).toBe(true);
    }
    expect(pages).toBe(6);
  });

  it("leaves the repeat of a Space no shortcut took to the browser (holding Space pages on)", () => {
    offs.push(keymap.on("attachment.quicklook", () => false));
    send(key(" ", body));
    const rep = key(" ", body, true);
    send(rep);
    expect(rep.defaultPrevented).toBe(false);
  });

  it("runs a destructive command once per physical press; a held J keeps moving", () => {
    let trashed = 0;
    let moved = 0;
    offs.push(keymap.on("triage.trash", () => void trashed++));
    offs.push(keymap.on("nav.down", () => void moved++));
    send(key("#", body));
    for (let i = 0; i < 5; i++) {
      const rep = key("#", body, true);
      send(rep);
      expect(rep.defaultPrevented).toBe(true);
    }
    expect(trashed).toBe(1);
    send(key("#", body));
    expect(trashed).toBe(2);
    send(key("j", body));
    for (let i = 0; i < 5; i++) send(key("j", body, true));
    expect(moved).toBe(6);
  });

  it("ignores IME keys: isComposing, and WebKit's keyCode 229 Enter after compositionend", () => {
    let opened = 0;
    offs.push(keymap.on("thread.open", () => void opened++));
    send(key("Enter", body, false, { isComposing: true }));
    send(key("Enter", body, false, { keyCode: 229 }));
    expect(opened).toBe(0);
    send(key("Enter", body));
    expect(opened).toBe(1);
  });
});

describe("guardHeldKey", () => {
  it("drops a repeat whose target is not where the press went, unless the key only moves", () => {
    const field = el(false);
    const press = key("Enter", field);
    guardHeldKey(press as unknown as KeyboardEvent);
    expect(press.stopped).toBe(false);
    const same = key("Enter", field, true);
    guardHeldKey(same as unknown as KeyboardEvent);
    expect(same.stopped).toBe(false);
    // The press closed the dialog: focus fell to the page; its repeat runs nothing there.
    const moved = key("Enter", body, true);
    guardHeldKey(moved as unknown as KeyboardEvent);
    expect([moved.stopped, moved.defaultPrevented]).toEqual([true, true]);
    for (const k of ["ArrowDown", "Tab", "j"]) {
      guardHeldKey(key(k, field) as unknown as KeyboardEvent);
      const r = key(k, body, true);
      guardHeldKey(r as unknown as KeyboardEvent);
      expect(r.stopped).toBe(false);
    }
  });

  it("drops the repeat of a held modifier chord bound to a once-only command, even where its press stays", () => {
    const editor = el(false);
    guardHeldKey(key("Enter", editor, false, { metaKey: true }) as unknown as KeyboardEvent);
    const r = key("Enter", editor, true, { metaKey: true });
    guardHeldKey(r as unknown as KeyboardEvent);
    expect([r.stopped, r.defaultPrevented]).toEqual([true, true]);
    // Typing keys held in the same field keep repeating (a held ⌫ deletes on).
    guardHeldKey(key("Backspace", editor) as unknown as KeyboardEvent);
    const bs = key("Backspace", editor, true);
    guardHeldKey(bs as unknown as KeyboardEvent);
    expect(bs.stopped).toBe(false);
  });
});

describe("guardHeldKey within a dialog", () => {
  const dialogs: Element[] = [];
  const doc = globalThis as { document?: unknown; Node?: unknown };
  class FakeNode {
    kids: FakeNode[] = [];
    isConnected = true;
    tagName = "DIV";
    contains(n: FakeNode): boolean {
      return n === this || this.kids.some((k) => k.contains(n));
    }
  }
  const saved = { document: doc.document, Node: doc.Node };
  afterEach(() => {
    doc.document = saved.document;
    doc.Node = saved.Node;
    dialogs.length = 0;
  });
  const install = () => {
    doc.Node = FakeNode;
    doc.document = { querySelectorAll: () => dialogs };
  };

  it("lets a repeat follow focus into a field of the dialog that was on top at the press (the sheet's filter)", () => {
    install();
    const sheet = new FakeNode();
    const filter = new FakeNode();
    sheet.kids.push(filter);
    dialogs.push(sheet as unknown as Element);
    guardHeldKey(key("Backspace", sheet as unknown as EventTarget) as unknown as KeyboardEvent);
    const r = key("Backspace", filter as unknown as EventTarget, true);
    guardHeldKey(r as unknown as KeyboardEvent);
    expect(r.stopped).toBe(false);
  });

  it("still drops it when the dialog closed or another opened on top", () => {
    install();
    const settings = new FakeNode();
    const btn = new FakeNode();
    const confirm = new FakeNode();
    const ok = new FakeNode();
    settings.kids.push(btn, confirm);
    confirm.kids.push(ok);
    dialogs.push(settings as unknown as Element);
    guardHeldKey(key("Enter", btn as unknown as EventTarget) as unknown as KeyboardEvent);
    dialogs.push(confirm as unknown as Element); // the press opened a confirm inside Settings
    const r = key("Enter", ok as unknown as EventTarget, true);
    guardHeldKey(r as unknown as KeyboardEvent);
    expect(r.stopped).toBe(true);
    dialogs.pop();
    settings.isConnected = false; // the press closed the dialog
    const r2 = key("Enter", ok as unknown as EventTarget, true);
    guardHeldKey(r2 as unknown as KeyboardEvent);
    expect(r2.stopped).toBe(true);
  });
});

describe("quietEnter", () => {
  const field = (value: string) => ({ tagName: "INPUT", value, closest: () => null }) as unknown as EventTarget;
  it("drops a fresh ↵ in an empty field or on the page right after the palette's ↵, once", () => {
    quietEnter();
    const e = key("Enter", field(""));
    guardHeldKey(e as unknown as KeyboardEvent);
    expect([e.stopped, e.defaultPrevented]).toEqual([true, true]);
    const again = key("Enter", field(""));
    guardHeldKey(again as unknown as KeyboardEvent);
    expect(again.stopped).toBe(false);
    quietEnter();
    const page = key("Enter", body);
    guardHeldKey(page as unknown as KeyboardEvent);
    expect(page.stopped).toBe(true);
  });
  it("keeps a ↵ in a field with a query typed, and every ↵ once the moment has passed", () => {
    quietEnter();
    const typed = key("Enter", field("arch"));
    guardHeldKey(typed as unknown as KeyboardEvent);
    expect(typed.stopped).toBe(false);
    quietEnter(-1);
    const late = key("Enter", field(""));
    guardHeldKey(late as unknown as KeyboardEvent);
    expect(late.stopped).toBe(false);
  });
  it("keeps a ↵ that follows another key (↓ to a row first); a lone modifier does not count", () => {
    quietEnter();
    guardHeldKey(key("ArrowDown", body) as unknown as KeyboardEvent);
    const picked = key("Enter", body);
    guardHeldKey(picked as unknown as KeyboardEvent);
    expect(picked.stopped).toBe(false);
    quietEnter();
    guardHeldKey(key("Shift", body) as unknown as KeyboardEvent);
    const tapped = key("Enter", body);
    guardHeldKey(tapped as unknown as KeyboardEvent);
    expect(tapped.stopped).toBe(true);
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
