// Keys held down, keys typed through an input method, and keys typed while something else is
// still loading: the owner's fingers keep going while the screen catches up.
//
// - A held key acts once per physical press (heldKey.once): only moving keys repeat, and a
//   repeat whose press closed a dialog never runs a second command in the scope under it.
// - An input method's Enter / Esc only confirm or cancel its candidate (ime.keys). Playwright
//   cannot drive a real IME, so these dispatch the keydown a composing IME produces: Chromium's
//   isComposing=true, and WebKit's (WKWebView) Enter that arrives after compositionend with
//   isComposing=false and keyCode 229.
// - The IMAP password prompt keeps every key while the server checks (passwordPrompt.keys).
// - The palette's active row, the search field's focus and Enter, and the shortcut recorder
//   (palette.enter, searchField.enter, settings.recordShortcut).

import { test, assert } from "../lib/harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const has = (s, d) => s.dialogs.includes(d);
const ids = (s) => s.rows.map((r) => r.id);

/** Hold `key` down: the press, then `n` auto-repeats (repeat: true) `gap` ms apart, then release. */
async function hold(app, key, n = 6, gap = 40, mods = []) {
  for (const m of mods) await app.page.keyboard.down(m);
  await app.page.keyboard.down(key);
  for (let i = 0; i < n; i++) {
    await sleep(gap);
    await app.page.keyboard.down(key); // already down: Playwright sends it as an auto-repeat
  }
  await app.page.keyboard.up(key);
  for (const m of [...mods].reverse()) await app.page.keyboard.up(m);
  await app.settle(150);
}

/**
 * The keydown an IME produces, dispatched at the focused element (or `selector`):
 * "composing" = isComposing true (Chromium, and WebKit mid-composition); "229" = WebKit's
 * commit Enter after compositionend (isComposing false, keyCode 229).
 */
async function imeKey(app, key, how, selector = null) {
  await app.eval(
    ([k, h, sel]) => {
      const el = (sel ? document.querySelector(sel) : document.activeElement) ?? document.body;
      if (h === "229") {
        el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
        el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "か" }));
      }
      const ev = new KeyboardEvent("keydown", { key: k, code: k, bubbles: true, cancelable: true, isComposing: h === "composing" });
      if (h === "229") Object.defineProperty(ev, "keyCode", { get: () => 229 });
      el.dispatchEvent(ev);
      el.dispatchEvent(new KeyboardEvent("keyup", { key: k, code: k, bubbles: true, cancelable: true }));
    },
    [key, how, selector],
  );
  await app.settle(150);
}

async function openPalette(app) {
  await app.press("mod+k");
  return app.until((s) => has(s, "Command palette") && s.focus?.cls?.includes("pal-input"), "palette open, focus in its input");
}

const palActive = (app) =>
  app.eval(() => {
    const el = document.querySelector(".pal-list [role=option][aria-selected=true]");
    return { title: el?.querySelector(".pal-title")?.textContent ?? null, contact: !!el?.classList.contains("pal-row--contact"), contacts: document.querySelectorAll(".pal-row--contact").length };
  });

/** Palette: type `query`, ↓ until the active row is `title`. */
async function paletteTo(app, query, title) {
  await openPalette(app);
  await app.type(query);
  for (let i = 0; i < 30 && (await palActive(app)).title !== title; i++) await app.press("down");
  assert.equal((await palActive(app)).title, title, `palette row "${title}" for "${query}"`);
}

/** A new message to one recipient with `subject`, scheduled with ⌘⇧L ↵ (the first time). */
async function scheduleOne(app, subject) {
  await app.press("c");
  await app.until((s) => s.composer?.focused, "composer open");
  await app.type("priya.n@larkhill.co");
  await app.press("enter");
  await app.page.focus("section.composer #cmp-subject");
  await app.type(subject);
  await app.press("mod+shift+l");
  await app.until((s) => has(s, "Send later"), "send-later picker");
  await app.press("enter");
  await app.until((s) => !s.composer && s.toasts.some((t) => /Scheduled for/.test(t)), "scheduled", 5000);
  await sleep(100);
}

const schRows = (app) =>
  app.eval(() =>
    [...document.querySelectorAll(".sch-row")].map((r) => ({
      subject: r.querySelector(".sch-subject")?.textContent ?? null,
      active: r.classList.contains("is-active"),
      state: (/sch-state--([\w-]+)/.exec(r.querySelector(".sch-state")?.className ?? "") ?? [])[1] ?? null,
    })),
  );

async function schUntil(app, pred, what, timeout = 5000) {
  const t0 = Date.now();
  for (;;) {
    const r = await schRows(app);
    if (pred(r)) return r;
    if (Date.now() - t0 > timeout) throw new Error(`Timed out waiting for: ${what} (scheduled: ${JSON.stringify(r)})`);
    await sleep(25);
  }
}

// ── held keys ───────────────────────────────────────────────────────────

for (const [key, what] of [
  ["#", "trashes"],
  ["e", "marks done"],
  ["!", "marks as spam"],
]) {
  test(`Holding ${key} in the list ${what} one conversation, not one per key repeat`, { covers: ["heldKey.once@list"] }, async (app) => {
    const s0 = await app.until((s) => s.rows.length > 10 && s.cursor, "list with a cursor");
    const before = ids(s0);
    await hold(app, key, 8, 35);
    const s1 = await app.until((s) => !s.rows.some((r) => r.id === before[0]), `${before[0]} left the list`);
    await sleep(300);
    const after = ids(await app.state());
    assert.deepEqual(after.slice(0, 5), before.slice(1, 6), `only the cursor row went (before ${before.slice(0, 6)}, after ${after.slice(0, 5)})`);
    assert.equal(s1.cursor?.id, before[1], "cursor on the next row");
  });
}

test("Holding ↵ in the list opens the conversation once: no Reply all from the key repeat", { covers: ["heldKey.once@list", "heldKey.once@thread"] }, async (app) => {
  const s0 = await app.until((s) => s.rows.length && s.cursor, "list");
  await hold(app, "Enter", 6, 40);
  await app.until((s) => s.thread?.id === s0.cursor.id, "the cursor row opened");
  await sleep(300);
  assert.equal((await app.state()).composer, null, "no composer from the held ↵");
  // A fresh ↵ in the conversation is Reply all, as always.
  await app.press("enter");
  await app.until((s) => s.composer, "a new ↵ press replies");
});

test("Holding J keeps moving the cursor (moving keys repeat)", { covers: ["heldKey.once@list"] }, async (app) => {
  const s0 = await app.until((s) => s.rows.length > 10 && s.cursor, "list");
  const start = s0.rows.findIndex((r) => r.selected);
  await hold(app, "j", 5, 40);
  const s1 = await app.state();
  const end = s1.rows.findIndex((r) => r.selected);
  assert.ok(end - start >= 4, `held J moved ${end - start} rows`);
});

test("Holding ⌫ in Snoozed unsnoozes one conversation, not every one", { covers: ["heldKey.once@snoozed"] }, async (app) => {
  for (let i = 0; i < 3; i++) {
    await app.press("h");
    await app.until((s) => has(s, "Remind me"), "snooze picker");
    await app.press("enter");
    await app.until((s) => !s.dialogs.length, "snoozed");
    await sleep(80);
  }
  await app.press("g h");
  await app.until((s) => s.title === "Reminders" && s.snoozed === 3, "three snoozed");
  await hold(app, "Backspace", 6, 40);
  await app.until((s) => s.snoozed === 2, "one unsnoozed");
  await sleep(300);
  assert.equal((await app.state()).snoozed, 2, "the other two stay snoozed");
});

test("Holding ⌫ in Scheduled cancels one send, not every one", { covers: ["heldKey.once@scheduled"] }, async (app) => {
  await scheduleOne(app, "First");
  await scheduleOne(app, "Second");
  await app.press("g o");
  await app.until((s) => s.title === "Scheduled", "Scheduled");
  await schUntil(app, (r) => r.filter((x) => x.state === "scheduled").length === 2, "two scheduled");
  await hold(app, "Backspace", 6, 40);
  await schUntil(app, (r) => r.length === 1, "one cancelled");
  await sleep(300);
  const r = await schRows(app);
  assert.equal(r.length, 1, "the other send is still scheduled");
  assert.equal(r[0].state, "scheduled");
});

test("Scheduled: ↵ edits, then a held ⌘↵ sends that message only; the next send stays scheduled", { covers: ["heldKey.once@scheduled"] }, async (app) => {
  await scheduleOne(app, "First");
  await scheduleOne(app, "Second");
  await app.press("g o");
  await app.until((s) => s.title === "Scheduled", "Scheduled");
  const rows = await schUntil(app, (r) => r.filter((x) => x.state === "scheduled").length === 2, "two scheduled");
  const edited = rows.find((x) => x.active).subject;
  const other = rows.find((x) => !x.active).subject;
  await app.press("enter");
  await app.until((s) => s.composer?.focused, "the send opened for editing");
  await hold(app, "Enter", 3, 80, ["Meta"]);
  await app.until((s) => !s.composer, "sent");
  await sleep(600);
  const s = await app.state();
  assert.ok(!s.toasts.some((t) => /Sending now/.test(t)), `no 'Sending now' for ${other} (toasts: ${s.toasts})`);
  const r = await schRows(app);
  assert.equal(r.find((x) => x.subject === other)?.state, "scheduled", `${other} is still scheduled (${JSON.stringify(r)}); edited: ${edited}`);
});

test("Palette ↵ held on 'Move or label…': the picker opens and stays open; nothing is moved", { covers: ["heldKey.once@palette", "palette.enter@palette"] }, async (app) => {
  const s0 = await app.until((s) => s.rows.length && s.cursor, "list");
  await paletteTo(app, "move or", "Move or label…");
  await hold(app, "Enter", 4, 60);
  const s = await app.until((x) => has(x, "Move or label"), "move picker open");
  await sleep(300);
  const s1 = await app.state();
  assert.ok(has(s1, "Move or label"), "the picker is still open");
  assert.ok(!s1.toasts.some((t) => /Moved/.test(t)), `nothing moved (toasts: ${s1.toasts})`);
  assert.ok(s.rows.some((r) => r.id === s0.cursor.id) || s1.rows.some((r) => r.id === s0.cursor.id), "the cursor conversation is still in the Inbox");
});

test("Palette ↵ held on 'Remind me…' (typed 'snooze'): the time picker opens and stays open; no reminder is set", { covers: ["heldKey.once@palette"] }, async (app) => {
  await app.until((s) => s.rows.length && s.cursor, "list");
  await paletteTo(app, "snooze", "Remind me…");
  await hold(app, "Enter", 4, 60);
  await app.until((x) => has(x, "Remind me"), "snooze picker open");
  await sleep(300);
  const s1 = await app.state();
  assert.ok(has(s1, "Remind me"), "the picker is still open");
  assert.ok(!s1.toasts.some((t) => /^Reminder /.test(t)), `no reminder set (toasts: ${s1.toasts})`);
});

test("Move picker in a conversation, ↵ held: moved once, no Reply all on the next conversation", { covers: ["heldKey.once@move-picker"] }, async (app) => {
  await app.openThread();
  await app.press("l");
  await app.until((s) => has(s, "Move or label"), "move picker");
  await hold(app, "Enter", 4, 60);
  await app.until((s) => !has(s, "Move or label"), "moved");
  await sleep(400);
  assert.equal((await app.state()).composer, null, "no composer from the held ↵");
});

test("Holding Space in a long conversation keeps paging; a held Space in the list opens it without paging", { covers: ["heldKey.once@list", "heldKey.once@thread", "thread.pageDown@thread"] }, async (app) => {
  const LONG = "t1a-acc2"; // a newsletter with no attachment, several pages tall in a short window
  await app.page.setViewportSize({ width: 1200, height: 320 });
  const tv = () => app.eval(() => { const el = document.querySelector("article.tv"); return el ? { top: el.scrollTop, max: el.scrollHeight - el.clientHeight, step: el.clientHeight } : null; });
  await app.until((s) => s.rows.some((r) => r.id === LONG), "the newsletter is listed");
  for (let i = 0; i < 60; i++) {
    const s = await app.state();
    if (s.cursor?.id === LONG) break;
    await app.press(s.rows.findIndex((r) => r.id === LONG) > s.rows.findIndex((r) => r.id === s.cursor?.id) ? "j" : "k");
  }
  await hold(app, "Space", 6, 60);
  await app.until((s) => s.thread?.id === LONG, "the held Space opened the conversation");
  await app.page.waitForSelector(`article.tv[data-thread-id="${LONG}"] .tv-msgs .msg--open`, { timeout: 4000 });
  let t;
  for (let i = 0; i < 120 && !((t = await tv()) && t.max > 2.5 * t.step); i++) await sleep(50);
  assert.ok(t.max > 2.5 * t.step, `a conversation over three pages tall (${JSON.stringify(t)})`);
  assert.equal(t.top, 0, "the Space that opened it did not page it");
  await hold(app, "Space", 6, 60);
  await sleep(200);
  const after = await tv();
  assert.ok(after.top > 1.5 * (t.step - 40), `a held Space paged more than once (scrollTop ${after.top}, page ${t.step - 40})`);
  assert.equal(await app.eval(() => window.__peregrineMock.calls().file_preview ?? 0), 0, "no Quick Look");
});

test("Scheduled: ↵ edits, then two quick ⌘↵ presses reschedule it; the next, unopened send stays scheduled", { covers: ["heldKey.once@scheduled", "scheduled.sendNow@scheduled"] }, async (app) => {
  await scheduleOne(app, "First");
  await scheduleOne(app, "Second");
  await app.press("g o");
  await app.until((s) => s.title === "Scheduled", "Scheduled");
  const rows = await schUntil(app, (r) => r.filter((x) => x.state === "scheduled").length === 2, "two scheduled");
  const other = rows.find((x) => !x.active).subject;
  await app.press("enter");
  await app.until((s) => s.composer?.focused, "the send opened for editing");
  // When each ⌘↵ reached the page (for the failure message).
  await app.eval(() => {
    window.__cmdEnter = [];
    addEventListener("keydown", (e) => e.key === "Enter" && e.metaKey && window.__cmdEnter.push(Math.round(e.timeStamp)), true);
  });
  await app.page.keyboard.press("Meta+Enter");
  // The second press lands on the list as soon as the composer has gone (the double press this
  // guards). A fixed 250 ms pause plus four key round trips put it past the list's rest on a
  // slow CI runner: a deliberate ⌘↵ by then, not a double press.
  await app.until((s) => !s.composer, "rescheduled");
  await app.page.keyboard.press("Meta+Enter");
  await sleep(700);
  const s = await app.state();
  const gap = await app.eval(() => window.__cmdEnter[1] - window.__cmdEnter[0]);
  assert.ok(!s.toasts.some((t) => /Sending now/.test(t)), `no 'Sending now' for ${other} (toasts: ${s.toasts}; second ⌘↵ ${gap} ms after the first)`);
  const r = await schRows(app);
  assert.equal(r.find((x) => x.subject === other)?.state, "scheduled", `${other} is still scheduled (${JSON.stringify(r)})`);
  // Once the moment has passed, ⌘↵ is Send now again.
  await app.press("mod+enter");
  await app.until((x) => x.toasts.some((t) => /Sending now/.test(t)), "a later ⌘↵ sends now");
});

test("Settings: ↵ held on an account's ⋯ › Remove… opens the confirm and confirms nothing; Esc cancels and the cursor is back on the account", { covers: ["heldKey.once@settings"] }, async (app) => {
  await app.press("mod+,");
  await app.until((s) => s.dialogs.includes("Settings") && s.settingsSection === "Accounts", "Settings on Accounts");
  await app.page.waitForSelector(".set-acct .set-more", { timeout: 4000 });
  // An account under its confirm is drawn as the confirm row.
  const accounts = () => app.eval(() => document.querySelectorAll('[data-setting-id="accounts.list"] > .set-acct, [data-setting-id="accounts.list"] > .set-confirm').length);
  const n = await accounts();
  await app.eval(() => document.querySelector(".set-acct .set-more")?.focus());
  await app.press("enter");
  await app.page.waitForSelector(".set-pop--menu", { timeout: 4000 });
  for (let i = 0; i < 4 && !(await app.eval(() => document.activeElement?.textContent === "Remove…")); i++) await app.press("down");
  assert.equal(await app.eval(() => document.activeElement?.textContent), "Remove…");
  await hold(app, "Enter", 8, 40);
  await app.page.waitForSelector(".set-confirm", { timeout: 4000 });
  await app.settle(300);
  assert.equal(await app.eval(() => document.querySelector(".set-confirm") !== null), true, "the confirm is still up");
  assert.equal(await app.eval(() => document.activeElement?.textContent), "Remove", "the cursor on Remove, unpressed");
  assert.equal(await accounts(), n, "no account was removed");
  await app.press("escape");
  await app.page.waitForSelector(".set-confirm", { state: "detached", timeout: 4000 });
  await app.page.waitForFunction(() => !!document.activeElement?.closest(".set-acct"), null, { timeout: 4000 });
  assert.equal(await accounts(), n, "still every account");
  assert.ok((await app.state()).dialogs.includes("Settings"), "Esc cancelled the confirm, not Settings");
});

test("Shortcut sheet: ⌫ held with focus off the filter keeps erasing it (letters too)", { covers: ["sheet.keys@sheet"] }, async (app) => {
  await app.press("?");
  await app.until((s) => has(s, "Keyboard shortcuts"), "sheet");
  const filter = () => app.eval(() => document.querySelector('.sks-filter')?.value ?? null);
  await app.type("archive");
  assert.equal(await filter(), "archive");
  await app.blur();
  await hold(app, "Backspace", 4, 60);
  assert.equal(await filter(), "ar", "each ⌫ repeat erased a letter");
  await app.blur();
  await hold(app, "x", 3, 60);
  assert.equal(await filter(), "arxxxx", "a held letter typed on");
});

// ── input methods ───────────────────────────────────────────────────────

for (const how of ["composing", "229"]) {
  test(`IME (${how}): ↵ confirming a candidate in the palette runs nothing; a real ↵ then runs the command`, { covers: ["ime.keys@palette"] }, async (app) => {
    await app.until((s) => s.rows.length && s.cursor, "list");
    await paletteTo(app, "trash", "Trash");
    await imeKey(app, "Enter", how);
    await sleep(200);
    const s1 = await app.state();
    assert.ok(has(s1, "Command palette"), "the palette is still open");
    assert.ok(!s1.toasts.some((t) => /Trash/.test(t)), "nothing trashed");
    await app.press("enter");
    await app.until((s) => s.toasts.some((t) => /Trash/.test(t)), "a real ↵ trashes");
  });

  test(`IME (${how}): ↵ in the move picker's field picks no folder`, { covers: ["ime.keys@move-picker"] }, async (app) => {
    await app.until((s) => s.rows.length && s.cursor, "list");
    await app.press("l");
    await app.until((s) => has(s, "Move or label"), "move picker");
    await app.type("arc");
    await imeKey(app, "Enter", how);
    await sleep(200);
    const s1 = await app.state();
    assert.ok(has(s1, "Move or label"), "the picker is still open");
    assert.ok(!s1.toasts.some((t) => /Moved/.test(t)), "nothing moved");
  });
}

test("IME: ↵ in the search field stays in the field (no submit); a real ↵ goes to the results", { covers: ["ime.keys@typing"] }, async (app) => {
  const word = (await app.state()).rows[0].subject.split(/\W+/).find((w) => w.length > 3);
  await app.press("/");
  await app.until((s) => s.search?.focused, "search field focused");
  await app.type(word);
  await imeKey(app, "Enter", "229");
  await imeKey(app, "Escape", "composing");
  let s = await app.state();
  assert.ok(s.search?.focused, "focus still in the search field");
  assert.equal(s.search.value, word);
  await app.press("enter");
  s = await app.until((x) => x.search && !x.search.focused, "a real ↵ leaves the field");
});

test("IME: Esc cancelling a candidate in Edit splits leaves the editor open", { covers: ["ime.keys@split-editor"] }, async (app) => {
  await paletteTo(app, "edit splits", "Edit splits…");
  await app.press("enter");
  await app.until((s) => has(s, "Edit splits"), "split editor");
  await imeKey(app, "Escape", "composing");
  await imeKey(app, "Enter", "229");
  await sleep(200);
  assert.ok(has(await app.state(), "Edit splits"), "still open");
  await app.press("escape");
  await app.until((s) => !has(s, "Edit splits"), "a real Esc closes it");
});

test("IME: an IME ↵ with focus on the page opens nothing (the global keymap ignores it)", { covers: ["ime.keys@list"] }, async (app) => {
  await app.until((s) => s.rows.length && s.cursor, "list");
  await imeKey(app, "Enter", "229", "body");
  await imeKey(app, "Enter", "composing", "body");
  await sleep(200);
  assert.equal((await app.state()).thread, null, "no conversation opened");
});

// ── IMAP password prompt ────────────────────────────────────────────────

async function openPasswordPrompt(app) {
  await paletteTo(app, "password again", "Enter password again: sam@fastmail.example");
  await app.press("enter");
  return app.until((s) => s.dialogs.some((d) => /^Password for/.test(d)) && s.focus?.cls?.includes("pw-input"), "password prompt, focus in the field");
}

test("Password prompt: keys typed while the server checks stay in the dialog (E, ↵, # never reach the list behind it)", { covers: ["passwordPrompt.keys@password-prompt"], query: { imap: "needsauth" } }, async (app) => {
  const s0 = await app.until((s) => s.rows.length > 5 && s.cursor, "list");
  const before = ids(s0);
  await openPasswordPrompt(app);
  await app.type("hunter2");
  await app.press("enter");
  await app.until((s) => s.dialogs.some((d) => /^Password for/.test(d)), "checking");
  await app.press("e", "enter", "#", "j");
  const mid = await app.state();
  assert.ok(mid.dialogs.some((d) => /^Password for/.test(d)), "the prompt is still up while checking");
  assert.ok(mid.focus?.cls?.includes("pw-input"), `focus stays in the password field (focus: ${JSON.stringify(mid.focus)})`);
  assert.equal(mid.thread, null, "no conversation opened behind the prompt");
  assert.deepEqual(ids(mid).slice(0, 6), before.slice(0, 6), "nothing archived or trashed behind the prompt");
  await app.until((s) => !s.dialogs.some((d) => /^Password for/.test(d)), "accepted, prompt closed", 6000);
  const end = await app.state();
  assert.equal(end.thread, null);
  assert.deepEqual(ids(end).slice(0, 6), before.slice(0, 6), "the list is untouched");
});

test("Password prompt: ↵ held with a refused password checks it once", { covers: ["passwordPrompt.keys@password-prompt"], query: { imap: "needsauth" } }, async (app) => {
  await app.until((s) => s.rows.length && s.cursor, "list");
  await openPasswordPrompt(app);
  await app.eval(() => {
    window.__pwChecks = 0;
    const f = document.querySelector(".pw-modal");
    let was = false;
    new MutationObserver(() => {
      const busy = f.getAttribute("aria-busy") === "true";
      if (busy && !was) window.__pwChecks++;
      was = busy;
    }).observe(f, { attributes: true });
  });
  await app.type("wrong");
  await hold(app, "Enter", 40, 50);
  await sleep(1500);
  const n = await app.eval(() => window.__pwChecks);
  assert.equal(n, 1, `the server was asked ${n} times`);
});

test("Password prompt: Esc cancels; an IME Esc does not", { covers: ["passwordPrompt.keys@password-prompt", "ime.keys@password-prompt"], query: { imap: "needsauth" } }, async (app) => {
  await app.until((s) => s.rows.length && s.cursor, "list");
  await openPasswordPrompt(app);
  await imeKey(app, "Escape", "composing");
  assert.ok((await app.state()).dialogs.some((d) => /^Password for/.test(d)), "still open after the IME Esc");
  await app.press("escape");
  await app.until((s) => !s.dialogs.some((d) => /^Password for/.test(d)), "Esc cancelled");
});

// ── palette: async contacts ─────────────────────────────────────────────

test("Palette: ↵ typed before the contacts land runs the settled top row (the contact), as it would after a wait", { covers: ["palette.enter@palette"], query: { contactsdelay: "150" } }, async (app) => {
  await openPalette(app);
  // Straight from the keyboard, no settling: ↵ goes down before the 40 ms contact lookup lands.
  await app.page.keyboard.type("priya");
  await app.page.keyboard.press("Enter");
  await app.until((s) => !has(s, "Command palette") && s.composer, "a message to the top contact");
  const to = await app.eval(() => [...document.querySelectorAll("section.composer .token:not(.token--pending) .token-x")].map((b) => b.getAttribute("aria-label")));
  assert.ok(to.length === 1 && /priya/i.test(to[0]), `addressed to a Priya (To: ${JSON.stringify(to)})`);
  const s = await app.state();
  assert.equal(s.search?.value ?? "", "", "no full-text search for “priya” was run");
});

test("Palette: after the contacts land the top contact is the active row; ↵ opens a message to it", { covers: ["palette.enter@palette"] }, async (app) => {
  await openPalette(app);
  await app.type("priya");
  for (let i = 0; i < 40 && (await palActive(app)).contacts === 0; i++) await sleep(25);
  await sleep(100);
  const a = await palActive(app);
  assert.ok(a.contacts > 0 && a.contact, `the top contact is active (${JSON.stringify(a)})`);
  await app.press("enter");
  await app.until((s) => !has(s, "Command palette") && s.composer, "a message to the contact");
});

test("Palette: a row picked with ↓ before the contacts land stays the row under ↵", { covers: ["palette.enter@palette", "palette.nav@palette"], query: { contactsdelay: "400" } }, async (app) => {
  await openPalette(app);
  await app.page.keyboard.type("an");
  await app.page.keyboard.press("ArrowDown");
  const picked = await palActive(app);
  assert.ok(!picked.contact, `picked a synchronous row (${JSON.stringify(picked)})`);
  for (let i = 0; i < 80 && (await palActive(app)).contacts === 0; i++) await sleep(25);
  const later = await palActive(app);
  assert.ok(later.contacts > 0, "contacts loaded");
  assert.equal(later.title, picked.title, `the picked row stayed "${picked.title}" (now "${later.title}")`);
});

test("Palette: ↵ double-tapped on 'Move or label…' / 'Remind me…' opens the picker and leaves it open", { covers: ["palette.enter@palette", "heldKey.once@palette"] }, async (app) => {
  for (const [q, title, dialog, done] of [
    ["move or", "Move or label…", "Move or label", /Moved/],
    ["snooze", "Remind me…", "Remind me", /^Reminder /],
  ]) {
    await app.until((s) => s.rows.length && s.cursor && !s.dialogs.length, "list");
    await paletteTo(app, q, title);
    await app.page.keyboard.press("Enter");
    await sleep(70);
    await app.page.keyboard.press("Enter");
    await app.until((x) => has(x, dialog), `${dialog} open`);
    await sleep(400);
    const s = await app.state();
    assert.ok(has(s, dialog), `${dialog} is still open after the double tap`);
    assert.ok(!s.toasts.some((t) => done.test(t)), `nothing done (toasts: ${s.toasts})`);
    await app.press("escape");
    await app.until((x) => !x.dialogs.length, "closed");
  }
});

// ── search ──────────────────────────────────────────────────────────────

test("Search: back from a result, the cursor is in the results (J moves; the query is not typed over)", { covers: ["searchField.enter@typing", "nav.down@search"] }, async (app) => {
  const word = (await app.state()).rows[0].subject.split(/\W+/).find((w) => w.length > 3);
  await app.press("/");
  await app.until((s) => s.search?.focused, "search field");
  await app.type(word);
  await app.press("enter");
  let s = await app.until((x) => x.search && !x.search.focused && x.rows.length > 1 && x.cursor, "results, focus out of the field");
  await app.press("enter");
  await app.until((x) => x.thread, "a result opened");
  await app.press("escape");
  s = await app.until((x) => !x.thread && x.search && x.rows.length, "back to the results");
  assert.equal(s.search.focused, false, "the search field did not take focus");
  const at = s.cursor?.id;
  await app.press("j");
  s = await app.until((x) => x.cursor && x.cursor.id !== at, "J moved in the results");
  assert.equal(s.search.value, word, "the query is unchanged");
});

test("Search: keys pressed after ↵ but before the results arrive do nothing to the old list", { covers: ["searchField.enter@typing"], query: { searchdelay: "2500" } }, async (app) => {
  // The gap is 2.5 s so a slow CI runner still presses # and ↵ before the results land.
  const s0 = await app.until((s) => s.rows.length > 3 && s.cursor, "Inbox");
  const inboxTop = s0.rows[0].id;
  await app.press("/");
  await app.until((s) => s.search?.focused, "search field");
  await app.type("invoice");
  await app.press("enter", "#", "enter");
  let s = await app.state();
  assert.ok(!s.toasts.some((t) => /Trash/.test(t)), "# in the gap trashed nothing");
  assert.equal(s.thread, null, "↵ in the gap opened nothing");
  s = await app.until((x) => x.search && !x.search.focused && x.rows.length && x.rows[0].id !== inboxTop && x.cursor?.id === x.rows[0].id, "results on screen, cursor on the first", 8000);
  await sleep(200);
  s = await app.state();
  assert.ok(!s.toasts.some((t) => /Trash/.test(t)), "still nothing trashed");
  const firstHit = s.rows[0].id;
  await app.press("enter");
  await app.until((x) => x.thread?.id === firstHit, "↵ now opens the first result");
});

// ── Settings: shortcut recorder ─────────────────────────────────────────

async function shortcutsSection(app) {
  await app.press("mod+,");
  await app.until((s) => has(s, "Settings"), "Settings");
  await app.press("mod+6");
  await app.until((s) => s.settingsSection === "Shortcuts", "Shortcuts");
}

test("Shortcut recorder: clicking the search box ends the recording; typing there types (nothing is bound)", { covers: ["settings.recordShortcut@settings"] }, async (app) => {
  await shortcutsSection(app);
  const row = '.set-key-row:has(.set-key-title[data-tip="triage.archive"])';
  await app.click(`${row} .set-key-btn`);
  await app.page.waitForSelector(`${row}.is-recording`);
  await app.click(".set-keys-search");
  await app.page.waitForSelector(`${row}:not(.is-recording)`, { timeout: 2000 });
  await app.type("s");
  await sleep(1200);
  const r = await app.eval(
    (sel) => ({ value: document.querySelector(".set-keys-search")?.value, changed: !!document.querySelector(`${sel}.is-changed`), msg: !!document.querySelector(".set-key-msg"), recording: !!document.querySelector(".set-key-row.is-recording") }),
    row,
  );
  assert.deepEqual(r, { value: "s", changed: false, msg: false, recording: false });
});

test("Shortcut recorder: a held key records once (Y, not Y Y Y)", { covers: ["settings.recordShortcut@settings"] }, async (app) => {
  await shortcutsSection(app);
  const row = '.set-key-row:has(.set-key-title[data-tip="layout.toggleSidebar"])';
  await app.click(`${row} .set-key-btn`);
  await app.page.waitForSelector(`${row}.is-recording`);
  await hold(app, "y", 4, 60);
  await app.page.waitForSelector(`${row}.is-changed:not(.is-recording)`, { timeout: 3000 });
  const chips = await app.eval((sel) => [...document.querySelectorAll(`${sel} .set-key-btn`)].map((b) => b.textContent.trim()), row);
  // The recorder replaces the clicked shortcut (⌘B, the first); ⌘\ stays.
  assert.deepEqual(chips, ["Y", "⌘\\"], `recorded ${JSON.stringify(chips)}`);
});

// ── composer: wrong-From confirmation (CMP-10) ──────────────────────────

test("Composer: a held ⌘↵ never answers 'press ⌘↵ again to send from …'; a second press sends", { covers: ["heldKey.once@composer"] }, async (app) => {
  await app.openThread();
  await app.press("r");
  await app.until((s) => s.composer?.focused, "reply composer");
  const fromNow = () => app.eval(() => document.querySelector("section.composer .from-btn .from-email")?.textContent ?? "");
  for (let i = 0; i < 80 && !/@/.test(await fromNow()); i++) await sleep(25);
  const was = await fromNow();
  await app.press("mod+shift+f");
  await app.page.waitForSelector("section.composer .from-pop", { timeout: 3000 });
  const pop = () => app.eval(() => ({ active: document.querySelector(".from-pop .from-opt.is-active .from-opt-email")?.textContent, options: [...document.querySelectorAll(".from-pop .from-opt .from-opt-email")].map((e) => e.textContent) }));
  const p0 = await pop();
  // Another address than the current one (it may be the last option: ↑ then, else ↓).
  await app.press(p0.options.indexOf(p0.active) === p0.options.length - 1 ? "up" : "down", "enter");
  for (let i = 0; i < 80 && (await fromNow()) === was; i++) await sleep(25);
  assert.notEqual(await fromNow(), was, `another From picked (was ${was}, switcher ${JSON.stringify(p0)})`);
  await app.page.waitForSelector("section.composer .from-warning", { timeout: 5000 });
  await app.page.focus("section.composer [contenteditable=true]");
  await hold(app, "Enter", 4, 80, ["Meta"]);
  await sleep(400);
  const s = await app.state();
  assert.ok(s.composer, "the composer is still open: nothing was sent from the wrong address");
  assert.ok(!s.toasts.some((t) => /^Sent|Sending|Scheduling/.test(t)), `no send toast (${JSON.stringify(s.toasts)})`);
  assert.ok(await app.eval(() => !!document.querySelector("section.composer .from-warning.is-confirm")), "the confirmation is shown");
  await app.press("mod+enter");
  await app.until((x) => !x.composer, "a second ⌘↵ press sends");
});

for (const how of ["composing", "229"]) {
  test(`IME (${how}): ↵ / Esc in To makes no chip, takes no suggestion and keeps the composer open`, { covers: ["ime.keys@composer"] }, async (app) => {
    await app.press("c");
    await app.until((s) => s.composer?.focused, "composer open");
    await app.type("priya.n@larkhill.co");
    await sleep(200);
    await imeKey(app, "Enter", how);
    await imeKey(app, "Escape", how);
    const r = await app.eval(() => {
      const inp = document.querySelector('section.composer input[aria-label="To"]');
      return { chips: inp.parentElement.querySelectorAll(".token:not(.token--pending)").length, text: inp.value, focused: document.activeElement === inp };
    });
    assert.ok((await app.state()).composer, "the composer is still open");
    assert.deepEqual(r, { chips: 0, text: "priya.n@larkhill.co", focused: true });
    await app.press("enter");
    await app.page.waitForSelector('section.composer .token:not(.token--pending) .token-x[aria-label="Remove priya.n@larkhill.co"]', { timeout: 3000 });
  });

  test(`IME (${how}): Esc cancelling a candidate in the body leaves the Aa menu open; a real Esc closes it (the composer stays)`, { covers: ["ime.keys@composer"] }, async (app) => {
    await app.press("c");
    await app.until((s) => s.composer?.focused, "composer open");
    await app.eval(() => document.querySelector("section.composer .ed-body").focus());
    await app.type("ka");
    await app.click('section.composer button[aria-label="Text format"]');
    const menu = () => app.eval(() => !!document.querySelector("section.composer .ed-aa-menu"));
    assert.equal(await menu(), true, "Aa menu open");
    await imeKey(app, "Escape", how, "section.composer .ed-body");
    assert.equal(await menu(), true, "the input method's Esc left the Aa menu open");
    assert.ok((await app.state()).composer, "the composer is still open");
    await app.press("escape");
    await app.page.waitForFunction(() => !document.querySelector("section.composer .ed-aa-menu"), null, { timeout: 3000 });
    assert.ok((await app.state()).composer, "a real Esc closed the menu, not the composer");
  });

  test(`IME (${how}): ↵ / Esc in the snooze time field snooze nothing and keep the picker open`, { covers: ["ime.keys@when-picker"] }, async (app) => {
    const a = (await app.until((s) => s.rows.length && s.cursor, "list")).rows[0];
    await app.press("h");
    await app.until((s) => has(s, "Remind me"), "When picker");
    await app.type("2w");
    await imeKey(app, "Enter", how);
    await imeKey(app, "Escape", how);
    await sleep(200);
    const s1 = await app.state();
    assert.ok(has(s1, "Remind me") && ids(s1).includes(a.id), "nothing snoozed, the picker is still open");
    assert.equal(await app.eval(() => document.querySelector("[role=dialog].when input")?.value), "2w");
    await app.press("enter");
    await app.until((s) => !s.dialogs.length && !ids(s).includes(a.id), "a real ↵ snoozes it");
  });

  test(`IME (${how}): ↵ in the AI tone menu asks for no rewrite and Esc keeps the menu; a real ↵ does`, { covers: ["ime.keys@ai-bar"] }, async (app) => {
    await app.press("c");
    await app.until((s) => s.composer?.focused, "composer open");
    await app.page.click("section.composer .ed-body > div:first-child");
    await app.until((s) => s.focus?.label === "Message", "focus in the body");
    await app.type("This sentence is the one the AI will rewrite for us.");
    await app.press("shift+home");
    await app.press("mod+j");
    await app.until((s) => s.aiBar === "prompt:selection", "AI card on the selection");
    await app.press("mod+4");
    await app.page.waitForSelector(".ai-tone-menu", { timeout: 3000 });
    await app.page.waitForFunction(() => document.activeElement === document.querySelector(".ai-bar textarea.ai-input"), null, { timeout: 3000 });
    await app.type("pirate");
    await imeKey(app, "Enter", how);
    await sleep(200);
    assert.equal((await app.state()).aiBar, "prompt:selection", "the IME ↵ asked for no tone");
    await imeKey(app, "Escape", how);
    await sleep(200);
    assert.equal((await app.state()).aiBar, "prompt:selection", "the IME Esc closed nothing");
    assert.ok(await app.eval(() => !!document.querySelector(".ai-tone-menu")), "the IME Esc left the tone menu open");
    assert.equal(await app.eval(() => document.querySelector(".ai-bar textarea.ai-input")?.value), "pirate");
    await app.press("enter");
    await app.until((s) => s.aiBar === "streaming:selection" || s.aiBar === "result:selection", "a real ↵ asks for the tone");
  });
}
