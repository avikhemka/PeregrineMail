// Compose group, recipients: chips move between To, Cc and Bcc by drag (pointer events, so it
// works in WKWebView as in Chromium), by ⌥⌘T / ⌥⌘C / ⌥⌘B on a selected chip, and from the chip
// menu; ⌘Z undoes a move; no move ever duplicates an address. Suggestions say how you use each
// address (the mock's Mira Castell has three with distinct recency) and rank the one you use
// first, while a fully typed address still commits as typed.

import { test, assert } from "../lib/harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The three fields, the focused chip / field, the chip menu and the suggestions. */
function rcProbe() {
  const c = document.querySelector("section.composer");
  if (!c) return null;
  const field = (f) => {
    const row = c.querySelector(`.cf-rcpt[data-field="${f}"]`);
    if (!row) return null;
    return {
      chips: [...row.querySelectorAll(".cf-tokens > .token[data-email]")].map((t) => t.dataset.email),
      text: row.querySelector("input").value,
      drop: row.classList.contains("is-drop"),
      caret: [...row.querySelector(".cf-tokens").children].findIndex((e) => e.classList.contains("rcpt-caret")),
      sugs: [...row.querySelectorAll(".sugs li")].map((li) => ({
        email: li.querySelector(".sug-email")?.textContent,
        note: li.querySelector(".sug-note")?.textContent ?? null,
        recent: !!li.querySelector(".sug-badge"),
        active: li.getAttribute("aria-selected") === "true",
        detail: li.querySelector(".sug-detail")?.textContent ?? null,
      })),
    };
  };
  const a = document.activeElement;
  let focus = "outside";
  if (a && c.contains(a)) {
    if (a.dataset?.email) focus = `chip:${a.closest(".cf-rcpt").dataset.field}:${a.dataset.email}`;
    else if (a.closest(".chip-menu")) focus = `menu:${a.dataset.action}`;
    else if (a.tagName === "INPUT" && a.closest(".cf-rcpt")) focus = `input:${a.closest(".cf-rcpt").dataset.field}`;
    else if (a.classList.contains("ed-body")) focus = "body";
    else focus = a.tagName.toLowerCase();
  }
  const menu = c.querySelector(".chip-menu");
  return {
    to: field("to"),
    cc: field("cc"),
    bcc: field("bcc"),
    focus,
    menu: menu ? [...menu.querySelectorAll(".chip-menu-item")].map((b) => b.querySelector(".chip-menu-label").textContent) : null,
    ghost: !!document.querySelector(".rcpt-ghost"),
  };
}

const rc = (app) => app.eval(rcProbe);
async function rcUntil(app, pred, what, timeout = 4000) {
  const t0 = Date.now();
  let s;
  for (;;) {
    s = await rc(app);
    try {
      if (pred(s)) return s;
    } catch {
      /* not yet */
    }
    if (Date.now() - t0 > timeout) throw Object.assign(new Error(`Timed out after ${timeout} ms waiting for: ${what} (${JSON.stringify(s)?.slice(0, 700)})`), { state: s });
    await sleep(25);
  }
}

/** A new message (C) with these To addresses typed as a list. */
async function composeTo(app, emails) {
  await app.press("c");
  await rcUntil(app, (s) => s?.focus === "input:to", "New message, focus in To");
  await app.type(emails.join(",") + ",");
  return rcUntil(app, (s) => s.to.chips.length === emails.length, "To chips");
}

const center = async (app, sel) => {
  const b = await app.page.locator(sel).first().boundingBox();
  assert.ok(b, `${sel} on screen`);
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
};
const chipSel = (f, email) => `section.composer .cf-rcpt[data-field="${f}"] .token[data-email="${email}"] .token-text`;
const rowSel = (f) => `section.composer .cf-rcpt[data-field="${f}"]`;
/** A point inside a field's row, right of its chips (the end of the list). */
async function fieldEnd(app, f) {
  const b = await app.page.locator(`${rowSel(f)} .cf-tokens`).boundingBox();
  return { x: b.x + b.width - 30, y: b.y + b.height / 2 };
}

/**
 * Press at `from`, move in steps through `to` (a point, or a list of points / async functions
 * giving one, resolved when reached: a field that only appears mid-drag), look (`during`),
 * release at the last point. Chromium through raw CDP input (see App.drag).
 */
async function dragWith(app, from, to, during, steps = 8) {
  const cdp = app.engine === "chromium" ? await app.page.context().newCDPSession(app.page) : null;
  const ev = (type, p, buttons) => cdp.send("Input.dispatchMouseEvent", { type, x: p.x, y: p.y, button: "left", buttons, clickCount: 1 });
  const moveTo = (p) => (cdp ? ev("mouseMoved", p, 1) : app.page.mouse.move(p.x, p.y));
  if (cdp) {
    await ev("mouseMoved", from, 0);
    await ev("mousePressed", from, 1);
  } else {
    await app.page.mouse.move(from.x, from.y);
    await app.page.mouse.down();
  }
  let cur = from;
  for (const w of Array.isArray(to) ? to : [to]) {
    const next = typeof w === "function" ? await w() : w;
    for (let i = 1; i <= steps; i++) await moveTo({ x: cur.x + ((next.x - cur.x) * i) / steps, y: cur.y + ((next.y - cur.y) * i) / steps });
    cur = next;
    await sleep(30);
  }
  await during?.();
  if (cdp) {
    await ev("mouseReleased", cur, 0);
    await cdp.detach();
  } else await app.page.mouse.up();
  await app.settle();
}

// ── drag ───────────────────────────────────────────────────────────────

test("Drag a chip To → Cc, Cc → Bcc, Bcc → To (to the front): the fields follow, a caret shows where it lands", { covers: ["recipient.chipMove@composer"] }, async (app) => {
  await composeTo(app, ["ana@one.example", "bo@two.example", "cy@three.example"]);
  // To → Cc, watching the drag: a ghost, Cc lit with its caret at the end, the chip dimmed.
  await dragWith(app, await center(app, chipSel("to", "bo@two.example")), await fieldEnd(app, "cc"), async () => {
    const s = await rc(app);
    assert.ok(s.ghost, "a ghost chip follows the pointer");
    assert.ok(s.cc.drop, "Cc is the drop target");
    assert.equal(s.cc.caret, 0, "the caret sits in Cc (empty: before the input)");
  });
  let s = await rcUntil(app, (x) => x.cc.chips.includes("bo@two.example"), "bo moved to Cc");
  assert.deepEqual(s.to.chips, ["ana@one.example", "cy@three.example"]);
  assert.equal(s.focus, "chip:cc:bo@two.example", "the moved chip is selected in Cc");
  assert.ok(!s.ghost && !s.cc.drop, "the drag is over");
  // Cc → Bcc.
  await app.drag(await center(app, chipSel("cc", "bo@two.example")), await fieldEnd(app, "bcc"));
  s = await rcUntil(app, (x) => x.bcc.chips.includes("bo@two.example"), "bo moved to Bcc");
  assert.deepEqual(s.cc.chips, []);
  // Bcc → To, dropped on the left half of the first chip: it becomes first.
  const first = await app.page.locator(chipSel("to", "ana@one.example")).boundingBox();
  await app.drag(await center(app, chipSel("bcc", "bo@two.example")), { x: first.x + 3, y: first.y + first.height / 2 });
  s = await rcUntil(app, (x) => x.to.chips[0] === "bo@two.example", "bo first in To");
  assert.deepEqual(s.to.chips, ["bo@two.example", "ana@one.example", "cy@three.example"]);
  assert.deepEqual([s.cc.chips, s.bcc.chips], [[], []]);
});

test("Drag within a field reorders; Esc mid-drag cancels; a drop outside the fields does nothing", { covers: ["recipient.chipMove@composer"] }, async (app) => {
  await composeTo(app, ["ana@one.example", "bo@two.example", "cy@three.example"]);
  await app.drag(await center(app, chipSel("to", "ana@one.example")), await fieldEnd(app, "to"));
  let s = await rcUntil(app, (x) => x.to.chips[2] === "ana@one.example", "ana moved to the end");
  assert.deepEqual(s.to.chips, ["bo@two.example", "cy@three.example", "ana@one.example"]);
  // Esc while dragging: nothing moves, the composer stays.
  await dragWith(app, await center(app, chipSel("to", "bo@two.example")), await fieldEnd(app, "bcc"), async () => {
    await app.page.keyboard.press("Escape");
  });
  s = await rc(app);
  assert.deepEqual(s.to.chips, ["bo@two.example", "cy@three.example", "ana@one.example"], "Esc cancelled the drag");
  assert.deepEqual(s.bcc.chips, []);
  // Dropped on the body: nothing moves.
  await app.drag(await center(app, chipSel("to", "cy@three.example")), await center(app, "section.composer .ed-body"));
  s = await rc(app);
  assert.deepEqual(s.to.chips, ["bo@two.example", "cy@three.example", "ana@one.example"], "a drop outside the fields does nothing");
});

test("Dragging onto a field that already has the address never duplicates it", { covers: ["recipient.chipMove@composer"] }, async (app) => {
  await composeTo(app, ["dup@one.example", "solo@two.example"]);
  await app.page.focus('section.composer input[aria-label="Cc"]');
  await app.type("dup@one.example,");
  await rcUntil(app, (x) => x.cc.chips.length === 1, "dup in Cc too");
  await app.drag(await center(app, chipSel("to", "dup@one.example")), await fieldEnd(app, "cc"));
  const s = await rcUntil(app, (x) => !x.to.chips.includes("dup@one.example"), "dup left To");
  assert.deepEqual(s.cc.chips, ["dup@one.example"], "Cc holds it once");
  assert.deepEqual(s.to.chips, ["solo@two.example"]);
});

test("A reply with Cc and Bcc hidden: a drag offers them in the To row (nothing shifts); dropped on Bcc it shows with the chip", { covers: ["recipient.chipMove@composer"] }, async (app) => {
  await app.openThread();
  await app.press("r");
  await rcUntil(app, (x) => x?.to?.chips.length >= 1 && !x.cc && !x.bcc, "a reply with To only");
  const who = (await rc(app)).to.chips[0];
  await app.page.focus('section.composer input[aria-label="To"]');
  await app.type("extra@two.example,");
  await rcUntil(app, (x) => x.to.chips.length === 2, "a second To");
  const pills = () => app.eval(() => [...document.querySelectorAll("section.composer [data-drop-field]")].map((p) => p.dataset.dropField + (p.classList.contains("is-over") ? "*" : "")));
  // A drag that ends back in To: the targets show while dragging, and go; nothing else changes.
  const from = await center(app, chipSel("to", who));
  const toBox = await app.page.locator(rowSel("to")).boundingBox();
  await dragWith(app, from, { x: from.x + 120, y: from.y + 1 }, async () => {
    assert.deepEqual(await pills(), ["cc", "bcc"], "Cc and Bcc drop targets in the To row");
    const now = await app.page.locator(rowSel("to")).boundingBox();
    assert.ok(Math.abs(now.y - toBox.y) < 1, "the To row did not move under the pointer");
  });
  let s = await rc(app);
  assert.ok(!s.cc && !s.bcc, "still hidden");
  assert.deepEqual(await pills(), [], "the targets are gone");
  assert.equal(s.to.chips.length, 2);
  // Dropped on the Bcc target: Bcc shows, with the chip, selected.
  await dragWith(app, await center(app, chipSel("to", who)), [{ x: from.x + 30, y: from.y }, () => center(app, 'section.composer [data-drop-field="bcc"]')], async () => {
    assert.deepEqual(await pills(), ["cc", "bcc*"], "Bcc lit");
  });
  s = await rcUntil(app, (x) => x.bcc?.chips.includes(who), `${who} in Bcc`);
  assert.deepEqual(s.to.chips, ["extra@two.example"]);
  assert.equal(s.focus, `chip:bcc:${who}`);
});

// ── keyboard ───────────────────────────────────────────────────────────

test("← selects the last chip, ←/→ walk them; ⌥⌘C / ⌥⌘B / ⌥⌘T move the selected chip; ⌘Z undoes each move", { covers: ["recipient.chipSelect@composer", "recipient.chipMove@composer", "recipient.moveUndo@composer"] }, async (app) => {
  await composeTo(app, ["ana@one.example", "bo@two.example", "cy@three.example"]);
  await app.press("left");
  let s = await rcUntil(app, (x) => x.focus === "chip:to:cy@three.example", "← selected the last chip");
  await app.press("left");
  s = await rcUntil(app, (x) => x.focus === "chip:to:bo@two.example", "← the one before");
  await app.press("mod+alt+c");
  s = await rcUntil(app, (x) => x.cc.chips.includes("bo@two.example"), "⌥⌘C moved it to Cc");
  assert.deepEqual(s.to.chips, ["ana@one.example", "cy@three.example"]);
  assert.equal(s.focus, "chip:cc:bo@two.example", "still selected, now in Cc");
  await app.press("mod+alt+b");
  s = await rcUntil(app, (x) => x.bcc.chips.includes("bo@two.example") && !x.cc.chips.length, "⌥⌘B moved it on to Bcc");
  await app.press("mod+alt+t");
  s = await rcUntil(app, (x) => x.to.chips.at(-1) === "bo@two.example" && !x.bcc.chips.length, "⌥⌘T back to To (at the end)");
  // ⌘Z three times: back through Bcc and Cc to where it started.
  await app.press("mod+z");
  s = await rcUntil(app, (x) => x.bcc.chips.includes("bo@two.example"), "⌘Z: back in Bcc");
  assert.equal(s.focus, "chip:bcc:bo@two.example");
  await app.press("mod+z");
  await rcUntil(app, (x) => x.cc.chips.includes("bo@two.example"), "⌘Z: back in Cc");
  await app.press("mod+z");
  s = await rcUntil(app, (x) => x.to.chips[1] === "bo@two.example", "⌘Z: back in To, in its old place");
  assert.deepEqual(s.to.chips, ["ana@one.example", "bo@two.example", "cy@three.example"]);
  // A move key for the chip's own field does nothing; → walks on, past the last back to typing.
  await app.press("mod+alt+t");
  assert.deepEqual((await rc(app)).to.chips, ["ana@one.example", "bo@two.example", "cy@three.example"]);
  await app.press("right");
  await rcUntil(app, (x) => x.focus === "chip:to:cy@three.example", "→ next chip");
  await app.press("right");
  await rcUntil(app, (x) => x.focus === "input:to", "→ past the last: typing again");
  // Esc on a chip returns to typing and never closes the composer.
  await app.press("left", "escape");
  s = await rcUntil(app, (x) => x.focus === "input:to", "Esc on a chip: back in the field");
  assert.ok(s.to, "the composer is still open");
});

test("⌘Z in an empty field right after a drag undoes it; once the fields change otherwise it is the field's own undo", { covers: ["recipient.moveUndo@composer"] }, async (app) => {
  await composeTo(app, ["ana@one.example", "bo@two.example"]);
  await app.drag(await center(app, chipSel("to", "ana@one.example")), await fieldEnd(app, "cc"));
  await rcUntil(app, (x) => x.cc.chips.includes("ana@one.example"), "dragged to Cc");
  await app.page.focus('section.composer input[aria-label="To"]');
  await app.press("mod+z");
  let s = await rcUntil(app, (x) => x.to.chips[0] === "ana@one.example" && !x.cc.chips.length, "⌘Z in the empty To undid the drag");
  await app.press("left", "mod+alt+b");
  await rcUntil(app, (x) => x.bcc.chips.length === 1, "moved to Bcc");
  await app.page.focus('section.composer input[aria-label="Cc"]');
  await app.type("new@three.example,");
  await rcUntil(app, (x) => x.cc.chips.includes("new@three.example"), "a new Cc chip");
  await app.press("mod+z");
  await sleep(150);
  s = await rc(app);
  assert.equal(s.bcc.chips.length, 1, "the move is not undone after another change");
});

test("⌘Z is a move's only right after it: typing in the field, or leaving the recipient fields, gives ⌘Z back to the text", { covers: ["recipient.moveUndo@composer"] }, async (app) => {
  await composeTo(app, ["ana@one.example", "bo@two.example"]);
  await app.drag(await center(app, chipSel("to", "ana@one.example")), await fieldEnd(app, "cc"));
  await rcUntil(app, (x) => x.cc.chips.includes("ana@one.example"), "dragged to Cc");
  // Typed and erased in Cc: the field is empty again and the lists unchanged, yet ⌘Z is the text's.
  await app.page.focus('section.composer input[aria-label="Cc"]');
  await app.type("x");
  await app.press("backspace", "mod+z");
  await sleep(150);
  let s = await rc(app);
  assert.deepEqual([s.to.chips, s.cc.chips], [["bo@two.example"], ["ana@one.example"]], "the move stays");
  assert.equal(s.focus, "input:cc", "focus stays in Cc");
  assert.ok(["", "x"].includes(s.cc.text), "the input's own undo (WebKit may have nothing to undo)");
  if (s.cc.text) await app.press("backspace");
  await rcUntil(app, (x) => x.cc.text === "", "Cc empty again");
  // A move, then the Subject, then back to an empty field: ⌘Z does not move a recipient.
  await app.press("left", "mod+alt+b");
  await rcUntil(app, (x) => x.bcc.chips.includes("ana@one.example"), "⌥⌘B moved it to Bcc");
  await app.page.focus("section.composer #cmp-subject");
  await app.page.focus('section.composer input[aria-label="Cc"]');
  await app.press("mod+z");
  await sleep(150);
  s = await rc(app);
  assert.deepEqual(s.bcc.chips, ["ana@one.example"], "not undone after leaving the recipient fields");
});

test("Tab / ⇧Tab on a selected chip move on like Tab from its field", { covers: ["recipient.chipSelect@composer"] }, async (app) => {
  await composeTo(app, ["ana@one.example", "bo@two.example"]);
  const where = () => app.eval(() => {
    const a = document.activeElement;
    return a ? `${a.tagName}#${a.id}[${a.getAttribute("aria-label") ?? ""}]${a.dataset?.email ?? ""}` : "none";
  });
  // From the field itself: where Tab and ⇧Tab go.
  await app.press("tab");
  await app.settle();
  const next = await where();
  await app.page.focus('section.composer input[aria-label="To"]');
  await app.press("shift+tab");
  await app.settle();
  const prev = await where();
  assert.notEqual(next, prev);
  // From a selected chip: the same places, not this field's own input.
  await app.page.focus('section.composer input[aria-label="To"]');
  await app.press("left");
  await rcUntil(app, (x) => x.focus === "chip:to:bo@two.example", "chip selected");
  await app.press("tab");
  await app.settle();
  assert.equal(await where(), next, "Tab from a chip");
  await app.page.focus('section.composer input[aria-label="To"]');
  await app.press("left", "left");
  await rcUntil(app, (x) => x.focus === "chip:to:ana@one.example", "first chip selected");
  await app.press("shift+tab");
  await app.settle();
  assert.equal(await where(), prev, "⇧Tab from a chip");
});

test("A selected chip beyond the one-line cut survives the window losing focus (no fold, focus never drops to the page)", { covers: ["recipient.chipSelect@composer"] }, async (app) => {
  const many = Array.from({ length: 14 }, (_, i) => `person${i}@long-domain-name.example`);
  await composeTo(app, many);
  await app.press("left");
  await rcUntil(app, (x) => x.focus === `chip:to:${many.at(-1)}`, "last chip selected");
  // ⌘Tab away: the window deactivates (hasFocus false) and the chip gets a focusout with no
  // relatedTarget.
  const after = await app.eval((last) => {
    const chip = document.querySelector(`section.composer .cf-rcpt[data-field="to"] .token[data-email="${last}"]`);
    const real = Document.prototype.hasFocus;
    document.hasFocus = () => false;
    chip.dispatchEvent(new FocusEvent("blur", { relatedTarget: null }));
    chip.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: null }));
    return new Promise((r) =>
      setTimeout(() => {
        document.hasFocus = real;
        const row = document.querySelector('section.composer .cf-rcpt[data-field="to"]');
        r({ collapsed: row.classList.contains("is-collapsed"), mounted: chip.isConnected, active: document.activeElement === chip });
      }, 100),
    );
  }, many.at(-1));
  assert.deepEqual(after, { collapsed: false, mounted: true, active: true });
  // Back in the window: the chip's keys still work.
  await app.press("right");
  await rcUntil(app, (x) => x.focus === "input:to", "→ back to typing");
});

test("Chip menu: ↵ opens it (Move to the other fields, Copy address, Edit, Remove); ↓ ↵ picks; Esc closes back to the chip", { covers: ["recipient.chipMenu@composer", "recipient.chipMove@composer"] }, async (app) => {
  await composeTo(app, ["ana@one.example", "bo@two.example"]);
  await app.press("left", "enter");
  let s = await rcUntil(app, (x) => x.menu, "the menu opened");
  assert.deepEqual(s.menu, ["Move to Cc", "Move to Bcc", "Copy address", "Edit", "Remove"]);
  assert.equal(s.focus, "menu:move-cc");
  await app.press("down", "up", "escape");
  s = await rcUntil(app, (x) => !x.menu, "Esc closed it");
  assert.equal(s.focus, "chip:to:bo@two.example", "back on the chip");
  assert.ok(s.to, "Esc never closed the composer");
  await app.press("space");
  await rcUntil(app, (x) => x.menu, "Space opens it too");
  await app.press("down", "enter");
  s = await rcUntil(app, (x) => x.bcc.chips.includes("bo@two.example"), "Move to Bcc");
  assert.equal(s.focus, "chip:bcc:bo@two.example");
  assert.equal(s.menu, null);
  // Right-click opens it on any chip; a click on a menu item acts.
  const p = await center(app, chipSel("to", "ana@one.example"));
  await app.page.mouse.click(p.x, p.y, { button: "right" });
  s = await rcUntil(app, (x) => x.menu, "right-click opened the menu");
  assert.deepEqual(s.menu, ["Move to Cc", "Move to Bcc", "Copy address", "Edit", "Remove"]);
  await app.click('section.composer .chip-menu-item[data-action="move-cc"]');
  s = await rcUntil(app, (x) => x.cc.chips.includes("ana@one.example"), "clicked Move to Cc");
  assert.deepEqual(s.to.chips, []);
  // A click selects a chip in an open field; a second click on it opens the menu.
  await app.page.focus('section.composer input[aria-label="Cc"]');
  await app.click(chipSel("cc", "ana@one.example"));
  await rcUntil(app, (x) => x.focus === "chip:cc:ana@one.example", "click selected the chip");
  await sleep(400); // not a double-click (that edits)
  await app.click(chipSel("cc", "ana@one.example"));
  s = await rcUntil(app, (x) => x.menu, "click on the selected chip opened the menu");
  assert.deepEqual(s.menu, ["Move to To", "Move to Bcc", "Copy address", "Edit", "Remove"]);
  // Edit: the address goes back to the field as text.
  await app.click('section.composer .chip-menu-item[data-action="edit"]');
  s = await rcUntil(app, (x) => x.cc.text === "ana@one.example" && !x.cc.chips.length, "Edit put the address back as text");
  assert.equal(s.focus, "input:cc");
});

test("On a selected chip: ⌫ removes it and selects the one before, Delete the one after, ⌘C copies the address", { covers: ["recipient.chipEdit@composer", "recipient.chipSelect@composer"] }, async (app) => {
  await composeTo(app, ["ana@one.example", "bo@two.example", "cy@three.example", "dee@four.example"]);
  await app.press("left", "left");
  await rcUntil(app, (x) => x.focus === "chip:to:cy@three.example", "cy selected");
  // ⌘C, read off the copy event (never the system clipboard).
  await app.eval(() => {
    window.__pgCopied = null;
    window.addEventListener("copy", (e) => (window.__pgCopied = e.clipboardData?.getData("text/plain") ?? null));
  });
  await app.press("mod+c");
  assert.equal(await app.eval(() => window.__pgCopied), "cy@three.example", "⌘C copied the address");
  await app.press("backspace");
  let s = await rcUntil(app, (x) => !x.to.chips.includes("cy@three.example"), "⌫ removed cy");
  s = await rcUntil(app, (x) => x.focus === "chip:to:bo@two.example", "and selected the one before");
  await app.press("delete");
  s = await rcUntil(app, (x) => x.focus === "chip:to:dee@four.example", "Delete removed bo and selected the one after");
  assert.deepEqual(s.to.chips, ["ana@one.example", "dee@four.example"]);
  await app.press("home");
  await rcUntil(app, (x) => x.focus === "chip:to:ana@one.example", "Home: the first chip");
  // The menu's Copy address does the same.
  await app.eval(() => (window.__pgCopied = null));
  await app.press("enter");
  await rcUntil(app, (x) => x.menu, "menu");
  await app.click('section.composer .chip-menu-item[data-action="copy"]');
  assert.equal(await app.eval(() => window.__pgCopied), "ana@one.example", "Copy address copied it");
  await app.press("end");
  await rcUntil(app, (x) => x.focus === "input:to", "End: typing again");
});

// ── autocomplete with recency ───────────────────────────────────────────

test("A name with three addresses: the one you use first, each with a recency note, a Recent badge, the highlighted one's conversations", { covers: ["recipient.suggest@composer"] }, async (app) => {
  await app.press("c");
  await rcUntil(app, (s) => s?.focus === "input:to", "New message");
  await app.type("mira cast");
  let s = await rcUntil(app, (x) => x.to.sugs.length === 3, "three Mira addresses");
  assert.deepEqual(s.to.sugs.map((x) => x.email), ["mira@castell.studio", "mira.castell@fastmail.example", "mcastell@oldagency.example"], "the address you write to first, the stale one last");
  assert.deepEqual(s.to.sugs.map((x) => x.note), ["You emailed 2d ago", "Wrote to you 3w ago", "No mail in 6 months"]);
  assert.deepEqual(s.to.sugs.map((x) => x.recent), [true, false, false], "Recent on the one used last");
  assert.ok(s.to.sugs[0].active, "the top one is highlighted");
  assert.match(s.to.sugs[0].detail ?? "", /Brand refresh — round 2/, "the highlighted row shows its last conversations");
  assert.equal(s.to.sugs[1].detail, null);
  await app.press("down");
  s = await rcUntil(app, (x) => x.to.sugs[1].active && x.to.sugs[1].detail, "↓: the second row's detail");
  assert.match(s.to.sugs[1].detail, /Photos from the weekend/);
  assert.equal(s.to.sugs[0].detail, null);
  await app.press("enter");
  s = await rcUntil(app, (x) => x.to.chips.includes("mira.castell@fastmail.example"), "↵ took the highlighted one");
});

test("Typing a full address still commits it as typed, whatever is suggested", { covers: ["recipient.commit@composer"] }, async (app) => {
  await app.press("c");
  await rcUntil(app, (s) => s?.focus === "input:to", "New message");
  await app.type("mira@castell.st");
  let s = await rcUntil(app, (x) => x.to.sugs.length >= 1, "suggestions");
  assert.equal(s.to.sugs[0].email, "mira@castell.studio");
  await app.press("enter");
  s = await rcUntil(app, (x) => x.to.chips.length === 1, "a chip");
  assert.deepEqual(s.to.chips, ["mira@castell.st"], "the typed address, not the suggestion");
});
