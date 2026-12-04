// Moving between the messages of the open conversation (src/features/thread/messageNav.ts,
// ThreadView.tsx): ⌥↓ / ⌥↑ next / previous message, ⌘↑ / ⌘↓ first / latest, O expand or
// collapse the current one, ⇧O (and ⌥-click on a header) all of them. ↑/↓ and J/K stay on
// conversations.
//
// Fixture: ?findthread=1 puts a long, read conversation on top of the Inbox
// (src/features/thread/mockFind.ts): 24 messages (m0…m23); it opens with m0, the "22 earlier
// messages" divider and m23 (the only one open).

import { test, assert } from "../lib/harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LONG = { findthread: "1" };
const ALL = ["alt+down", "alt+up", "mod+up", "mod+down", "o", "shift+o"];
const covers = (ctx) => ["thread.nextMessage", "thread.prevMessage", "thread.firstMessage", "thread.lastMessage", "thread.toggleMessage", "thread.toggleAll"].map((id) => `${id}@${ctx}`);

/** The open conversation's messages as drawn, the current one and where its header sits. */
function navProbe() {
  const a = document.querySelector("article.tv[data-thread-id]");
  const lis = a ? [...a.querySelectorAll(".tv-msgs:not(.tv-prerender) > li[data-mid]")] : [];
  const short = (li) => li.getAttribute("data-mid").split(":").pop();
  const cur = a?.querySelector(".tv-msgs:not(.tv-prerender) > li.msg--current");
  const box = a?.getBoundingClientRect();
  const editor = document.querySelector(".composer [contenteditable]");
  return {
    thread: a?.getAttribute("data-thread-id") ?? null,
    drawn: lis.map(short),
    open: lis.filter((li) => li.classList.contains("msg--open")).map(short),
    more: a?.querySelector(".tv-more .tv-more-label")?.textContent.trim() ?? null,
    current: cur ? short(cur) : null,
    currents: a ? a.querySelectorAll(".msg--current").length : 0,
    bar: cur ? getComputedStyle(cur, "::before").width : null,
    currentTop: cur ? Math.round(cur.getBoundingClientRect().top - box.top) : null,
    scrollTop: a ? Math.round(a.scrollTop) : null,
    scrollMax: a ? Math.round(a.scrollHeight - a.clientHeight) : null,
    editorText: editor ? editor.innerText.replace(/\s+/g, " ").trim() : null,
    editorFocused: !!editor && editor.contains(document.activeElement),
  };
}
const nstate = (app) => app.eval(navProbe);
async function nuntil(app, pred, what, timeout = 4000) {
  const t0 = Date.now();
  let s;
  for (;;) {
    s = await nstate(app);
    try {
      if (pred(s)) return s;
    } catch {
      /* not yet */
    }
    if (Date.now() - t0 > timeout) throw Object.assign(new Error(`Timed out waiting for: ${what}\n${JSON.stringify(s)}`), { state: s });
    await sleep(25);
  }
}
/** `id` is current, open, and its header at the top of the pane (or the pane is scrolled as far as it goes). */
const landed = (id) => (s) => s.current === id && s.open.includes(id) && (Math.abs(s.currentTop) <= 2 || s.scrollTop >= s.scrollMax - 1);

async function openLong(app) {
  const s = await app.state();
  assert.ok(s.rows[0]?.id?.startsWith("find-long-"), `the long fixture is row 0 (got ${s.rows[0]?.id})`);
  await app.openThread();
  await app.page.waitForSelector("article.tv .tv-msgs .msg--open iframe", { timeout: 4000 });
  const n = await nuntil(app, (x) => x.open.join() === "m23" && x.drawn.join() === "m0,m23", "m0, the divider and m23 (open)");
  assert.equal(n.more, "22 earlier messages");
  assert.equal(n.current, null, "no current-message bar on open");
  return s.rows[0].id;
}

/** Nothing about the conversation's messages changes for `ms` after `act`. */
async function navUnchanged(app, act, what, ms = 350) {
  const pick = (s) => JSON.stringify([s.thread, s.drawn, s.open, s.current, s.scrollTop]);
  const before = pick(await nstate(app));
  await act();
  await sleep(ms);
  assert.equal(pick(await nstate(app)), before, `${what}: the conversation's messages changed`);
}

test("⌥↑ from the latest opens the divider onto the message above; ⌥↓ back; held ⌥↑ keeps moving; nothing past the ends; ↓ still changes conversation", { query: LONG, covers: ["thread.nextMessage@thread", "thread.prevMessage@thread"] }, async (app) => {
  const id = await openLong(app);
  // At the latest already (where the conversation opens): ⌥↓ does nothing, no toast.
  await navUnchanged(app, () => app.press("alt+down"), "⌥↓ at the latest");
  assert.deepEqual((await app.state()).toasts, []);
  await app.press("alt+up");
  let n = await nuntil(app, landed("m22"), "⌥↑ landed on m22");
  assert.equal(n.drawn.length, 24, "the divider opened (every message drawn)");
  assert.equal(n.more, null);
  assert.equal(n.bar, "2px", "the current message shows the accent bar");
  assert.equal(n.currents, 1);
  await app.press("alt+up");
  await nuntil(app, landed("m21"), "⌥↑ again: m21");
  await app.press("alt+down");
  await nuntil(app, landed("m22"), "⌥↓: back to m22");
  // Held: the key's auto-repeat keeps moving (repeat: true).
  await app.page.keyboard.down("Alt");
  for (let i = 0; i < 3; i++) await app.page.keyboard.down("ArrowUp");
  await app.page.keyboard.up("ArrowUp");
  await app.page.keyboard.up("Alt");
  await nuntil(app, landed("m19"), "held ⌥↑ moved three messages");
  await app.press("mod+down");
  await nuntil(app, landed("m23"), "⌘↓ to the latest");
  await navUnchanged(app, () => app.press("alt+down"), "⌥↓ past the latest");
  assert.equal((await app.state()).thread?.id, id, "still in the same conversation");
  // ↓ is still next conversation.
  await app.press("down");
  await app.until((s) => s.thread && s.thread.id !== id, "↓ opened the next conversation");
});

test("⌘↑ to the first message, ⌥↓ from it opens the divider onto the first hidden one; ⌥↑ at the first does nothing", { query: LONG, covers: ["thread.firstMessage@thread", "thread.lastMessage@thread", "thread.nextMessage@thread", "thread.prevMessage@thread"] }, async (app) => {
  await openLong(app);
  await app.press("mod+up");
  let n = await nuntil(app, landed("m0"), "⌘↑ landed on m0 (expanded)");
  assert.ok(n.more, "the divider stays: ⌘↑ only opened the first message");
  await navUnchanged(app, () => app.press("alt+up"), "⌥↑ at the first");
  // m0 open, m1 is the first of the collapsed run, drawn just above the divider: ⌥↓ reaches
  // the divider, opens it and lands on m1.
  await app.press("alt+down");
  n = await nuntil(app, landed("m1"), "⌥↓ from m0 opened the divider onto m1");
  assert.equal(n.drawn.length, 24);
  assert.equal(n.more, null);
  await app.press("alt+down");
  await nuntil(app, landed("m2"), "⌥↓ onto m2");
  await app.press("mod+down");
  await nuntil(app, landed("m23"), "⌘↓ to the latest");
  await app.press("mod+up");
  await nuntil(app, landed("m0"), "⌘↑ back to the first");
});

test("O collapses / expands the current message; ⇧O expands everything, then back to the opening layout; ⌥-click a header does the same", { query: LONG, covers: ["thread.toggleMessage@thread", "thread.toggleAll@thread"] }, async (app) => {
  await openLong(app);
  await app.press("o");
  let n = await nuntil(app, (x) => x.current === "m23" && !x.open.includes("m23"), "O collapsed the latest message");
  assert.equal(n.bar, "2px");
  await app.press("o");
  await nuntil(app, (x) => x.current === "m23" && x.open.includes("m23"), "O expanded it again");
  await app.press("shift+o");
  n = await nuntil(app, (x) => x.open.length === 24 && x.drawn.length === 24 && !x.more, "⇧O: every message open");
  await app.press("shift+o");
  await nuntil(app, (x) => x.open.join() === "m23" && x.drawn.join() === "m0,m23" && x.more === "22 earlier messages", "⇧O again: the opening layout");
  // O on another message after moving there.
  await app.press("mod+up");
  await nuntil(app, landed("m0"), "⌘↑ on m0");
  await app.press("o");
  await nuntil(app, (x) => x.current === "m0" && !x.open.includes("m0"), "O collapsed m0");
  // ⌥-click on the latest message's header: everything; again: back.
  const head = 'article.tv .tv-msgs:not(.tv-prerender) > li[data-mid$=":m23"] .msg-head .msg-from';
  await app.page.click(head, { modifiers: ["Alt"] });
  await nuntil(app, (x) => x.open.length === 24 && !x.more, "⌥-click: every message open");
  await app.page.click(head, { modifiers: ["Alt"] });
  await nuntil(app, (x) => x.open.join() === "m23" && x.more === "22 earlier messages", "⌥-click again: the opening layout");
  // A plain click still toggles just that message.
  await app.page.click(head);
  await nuntil(app, (x) => !x.open.includes("m23") && x.drawn.join() === "m0,m23", "a click collapsed only m23");
});

test("After a click into a message's body, ⌥↑ / ⌥↓ move from that message (focus handed back from the frame)", { query: LONG, covers: ["thread.nextMessage@thread", "thread.prevMessage@thread"] }, async (app) => {
  await openLong(app);
  await app.press("mod+up");
  await nuntil(app, landed("m0"), "⌘↑ on m0");
  // Click into m23's body (a script-less sandboxed frame).
  const frame = app.page.frameLocator('article.tv .tv-msgs:not(.tv-prerender) > li[data-mid$=":m23"] .mail-frame iframe');
  await frame.locator("#pg-root p").first().click({ position: { x: 4, y: 4 } });
  await app.page.waitForFunction(() => !(document.activeElement instanceof HTMLIFrameElement), null, { timeout: 2000 });
  await app.press("alt+up");
  await nuntil(app, landed("m22"), "⌥↑ from the clicked message (m23), not from m0");
  // And again from a click into m22's body.
  const f22 = app.page.frameLocator('article.tv .tv-msgs:not(.tv-prerender) > li[data-mid$=":m22"] .mail-frame iframe');
  await f22.locator("#pg-root p").first().click({ position: { x: 4, y: 4 } });
  await app.page.waitForFunction(() => !(document.activeElement instanceof HTMLIFrameElement), null, { timeout: 2000 });
  await app.press("alt+down");
  await nuntil(app, landed("m23"), "⌥↓ from m22");
  await app.press("o");
  await nuntil(app, (x) => x.current === "m23" && !x.open.includes("m23"), "O after a click collapses the current message");
});

test("Message keys in the list do nothing (no conversation opens, the cursor stays)", { query: LONG, covers: covers("list") }, async (app) => {
  for (const k of ALL) {
    await app.unchanged(() => app.press(k), (s) => JSON.stringify([s.thread, s.cursor?.id, s.rows.length, s.dialogs, s.toasts]), `${k} in the list`, 150);
  }
});

test("In the composer the message keys are the editor's: ⌘↑ moves the caret to the start, O types; the conversation's messages stay put", { query: LONG, covers: covers("composer") }, async (app) => {
  await openLong(app);
  await app.press("r");
  await nuntil(app, (x) => x.editorFocused, "reply body focused");
  await app.type("abc");
  await navUnchanged(app, () => app.press("alt+up", "alt+down", "mod+down"), "⌥↑ ⌥↓ ⌘↓ in the composer");
  await navUnchanged(app, () => app.press("mod+up"), "⌘↑ in the composer");
  await app.type("X");
  let n = await nuntil(app, (x) => /^X/.test(x.editorText ?? ""), "⌘↑ put the caret at the start: X typed there");
  assert.ok(/abc/.test(n.editorText), "the typed text is still there");
  await navUnchanged(app, () => app.press("o", "shift+o"), "O and ⇧O in the composer");
  n = await nstate(app);
  assert.ok(/oO/.test(n.editorText), `O and ⇧O typed into the body: ${n.editorText}`);
  assert.ok((await app.state()).composer?.focused, "focus stays in the composer");
});

test("With the find bar's field focused the message keys are the field's: nothing moves, O types", { query: LONG, covers: covers("find") }, async (app) => {
  await openLong(app);
  await app.press("mod+f");
  await app.page.waitForFunction(() => document.activeElement?.classList.contains("tv-find-input"), null, { timeout: 3000 });
  await navUnchanged(app, () => app.press("alt+up", "alt+down", "mod+up", "mod+down"), "arrows in the find field");
  await app.press("o", "shift+o");
  const v = await app.eval(() => document.querySelector(".tv-find-input")?.value);
  assert.equal(v, "oO", "O and ⇧O typed into the find field");
  const n = await nstate(app);
  assert.equal(n.current, null, "no message became current");
  assert.notEqual(n.open.length, 24, "⇧O did not expand every message");
});

test("Typing in a field over a conversation (palette input, then mail search) never moves between messages", { query: LONG, covers: covers("typing") }, async (app) => {
  await openLong(app);
  await app.press("mod+k");
  await app.until((s) => s.dialogs.includes("Command palette"), "palette open");
  await navUnchanged(app, () => app.press("o", "shift+o", "alt+up", "mod+up", "mod+down", "alt+down"), "keys in the palette input");
  const v = await app.eval(() => document.activeElement?.value ?? null);
  assert.ok(/^oO/.test(v ?? ""), `typed into the palette input: ${v}`);
  await app.press("escape");
  await app.until((s) => !s.dialogs.length, "palette closed");
  await app.press("/");
  await app.until((s) => s.search?.focused, "search field");
  await app.type("o");
  await app.press("shift+o", "mod+up");
  const s = await app.state();
  assert.ok(s.search?.focused && /oO/.test(s.search.value), `the search field kept the keys: ${JSON.stringify(s.search)}`);
});

test("Over a conversation, with the shortcut sheet or Settings open, the message keys do nothing underneath", { query: LONG, covers: [...covers("sheet"), ...covers("settings")] }, async (app) => {
  await openLong(app);
  await app.press("?");
  await app.until((s) => s.dialogs.includes("Keyboard shortcuts"), "sheet open");
  await navUnchanged(app, () => app.press(...ALL), "keys over the sheet");
  assert.ok((await app.state()).dialogs.includes("Keyboard shortcuts"), "the sheet stays");
  await app.press("escape");
  await app.until((s) => !s.dialogs.length, "sheet closed");
  await app.blur();
  await app.press("mod+,");
  await app.until((s) => s.dialogs.includes("Settings"), "settings open");
  await app.blur();
  await navUnchanged(app, () => app.press(...ALL), "keys over Settings");
  assert.ok((await app.state()).dialogs.includes("Settings"), "Settings stays");
});

test("The shortcut sheet lists the message keys under Conversation", { query: LONG, covers: ["thread.nextMessage@thread"] }, async (app) => {
  await openLong(app);
  await app.press("?");
  await app.until((s) => s.dialogs.includes("Keyboard shortcuts"), "sheet open");
  const text = await app.eval(() => document.querySelector("[role=dialog][aria-label='Keyboard shortcuts']")?.textContent ?? "");
  for (const t of ["Next message", "Previous message", "First message", "Latest message", "Expand or collapse message", "Expand or collapse all messages"]) {
    assert.ok(text.includes(t), `sheet lists "${t}"`);
  }
});
