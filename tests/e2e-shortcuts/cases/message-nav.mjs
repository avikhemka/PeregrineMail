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
const ALL = ["alt+down", "alt+up", "n", "p", "mod+up", "mod+down", "o", "shift+o"];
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
/** `id` is current, open, and its header at the top of the pane (or the pane is scrolled as far as
 *  it goes; the first message: the pane at its very top, subject and all). */
const landed = (id) => (s) => s.current === id && s.open.includes(id) && (Math.abs(s.currentTop) <= 2 || s.scrollTop >= s.scrollMax - 1 || (id === "m0" && s.scrollTop === 0));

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
/** Wait until the pane stops moving (message bodies still loading on a slow runner grow the
 *  pane, and the landed message is held in place meanwhile). */
async function settled(app, ms = 300, timeout = 6000) {
  const end = Date.now() + timeout;
  let last = null;
  let since = Date.now();
  while (Date.now() < end) {
    const s = await nstate(app);
    const k = JSON.stringify([s.scrollTop, s.scrollMax]);
    if (k !== last) { last = k; since = Date.now(); }
    else if (Date.now() - since >= ms) return;
    await sleep(50);
  }
}

async function navUnchanged(app, act, what, ms = 350) {
  const pick = (s) => JSON.stringify([s.thread, s.drawn, s.open, s.current, s.scrollTop]);
  await settled(app);
  const before = pick(await nstate(app));
  await act();
  await sleep(ms);
  assert.equal(pick(await nstate(app)), before, `${what}: the conversation's messages changed`);
}

test("⌥↑ from the latest opens the divider onto the message above; ⌥↓ back; held ⌥↑ keeps moving; nothing past the ends; ↓ still changes conversation", { query: LONG, covers: ["thread.nextMessage@thread", "thread.prevMessage@thread"] }, async (app) => {
  const id = await openLong(app);
  // At the latest already (where the conversation opens): ⌥↓ moves nothing and says nothing,
  // but the accent bar appears on the latest, so the key visibly did something.
  const pick = (s) => JSON.stringify([s.thread, s.drawn, s.open, s.scrollTop]);
  const before = pick(await nstate(app));
  await app.press("alt+down");
  let n = await nuntil(app, (x) => x.current === "m23" && x.bar === "2px", "⌥↓ at the latest marks it current");
  assert.equal(pick(n), before, "⌥↓ at the latest: nothing moved");
  assert.deepEqual((await app.state()).toasts, []);
  await app.press("alt+up");
  n = await nuntil(app, landed("m22"), "⌥↑ landed on m22");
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
  await app.eval(() => {
    const a = document.querySelector("article.tv");
    a.scrollTop = a.scrollHeight;
  });
  await app.press("mod+up");
  let n = await nuntil(app, landed("m0"), "⌘↑ landed on m0 (expanded)");
  assert.ok(n.more, "the divider stays: ⌘↑ only opened the first message");
  await sleep(200);
  n = await nstate(app);
  assert.equal(n.scrollTop, 0, "⌘↑ is the top of the conversation: the subject is in view");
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

test("Message keys in the list do nothing (no conversation opens, the cursor stays); O opens the cursor's conversation, toggling nothing", { query: LONG, covers: covers("list") }, async (app) => {
  for (const k of ALL.filter((x) => x !== "o")) {
    await app.unchanged(() => app.press(k), (s) => JSON.stringify([s.thread, s.cursor?.id, s.rows.length, s.dialogs, s.toasts]), `${k} in the list`, 150);
  }
  // O is thread.open's key in a list (Gmail's): the conversation opens in its opening layout.
  const s0 = await app.state();
  await app.press("o");
  await app.until((x) => x.thread?.id === s0.cursor.id, "O opened the cursor's conversation");
  const n = await nuntil(app, (x) => x.drawn.length > 0, "messages drawn");
  assert.deepEqual(n.open, ["m23"], "the opening layout: only the latest open (O toggled nothing)");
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
  await navUnchanged(app, () => app.press("o", "shift+o", "n", "p"), "O, ⇧O, N and P in the composer");
  n = await nstate(app);
  assert.ok(/oOnp/.test(n.editorText), `O, ⇧O, N and P typed into the body: ${n.editorText}`);
  assert.ok((await app.state()).composer?.focused, "focus stays in the composer");
});

test("With the find bar's field focused the message keys are the field's: nothing moves, O types", { query: LONG, covers: covers("find") }, async (app) => {
  await openLong(app);
  await app.press("mod+f");
  await app.page.waitForFunction(() => document.activeElement?.classList.contains("tv-find-input"), null, { timeout: 3000 });
  await navUnchanged(app, () => app.press("alt+up", "alt+down", "mod+up", "mod+down"), "arrows in the find field");
  await app.press("o", "shift+o", "n", "p");
  const v = await app.eval(() => document.querySelector(".tv-find-input")?.value);
  assert.equal(v, "oOnp", "O, ⇧O, N and P typed into the find field");
  const n = await nstate(app);
  assert.equal(n.current, null, "no message became current");
  assert.notEqual(n.open.length, 24, "⇧O did not expand every message");
});

test("Typing in a field over a conversation (palette input, then mail search) never moves between messages", { query: LONG, covers: covers("typing") }, async (app) => {
  await openLong(app);
  await app.press("mod+k");
  await app.until((s) => s.dialogs.includes("Command palette"), "palette open");
  await navUnchanged(app, () => app.press("o", "shift+o", "n", "p", "alt+up", "mod+up", "mod+down", "alt+down"), "keys in the palette input");
  const v = await app.eval(() => document.activeElement?.value ?? null);
  assert.ok(/^oOnp/.test(v ?? ""), `typed into the palette input: ${v}`);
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

test("N / P move between messages like ⌥↓ / ⌥↑ (single keys); J still changes conversation", { query: LONG, covers: ["thread.nextMessage@thread", "thread.prevMessage@thread"] }, async (app) => {
  const id = await openLong(app);
  await app.press("p");
  await nuntil(app, landed("m22"), "P: m22");
  await app.press("p");
  await nuntil(app, landed("m21"), "P again: m21");
  await app.press("n");
  await nuntil(app, landed("m22"), "N: back to m22");
  await app.press("mod+up");
  await nuntil(app, landed("m0"), "⌘↑ on m0");
  await app.press("n");
  await nuntil(app, landed("m1"), "N from m0 opens the divider onto m1");
  assert.equal((await app.state()).thread?.id, id, "same conversation");
  await app.press("j");
  await app.until((s) => s.thread && s.thread.id !== id, "J opened the next conversation");
});

test("A focus handed back by Esc in the find bar does not move the current message (only a click into a body does)", { query: LONG, covers: ["thread.prevMessage@thread"] }, async (app) => {
  await openLong(app);
  const frame = app.page.frameLocator('article.tv .tv-msgs:not(.tv-prerender) > li[data-mid$=":m23"] .mail-frame iframe');
  await frame.locator("#pg-root p").first().click({ position: { x: 4, y: 4 } });
  await app.page.waitForFunction(() => !(document.activeElement instanceof HTMLIFrameElement), null, { timeout: 2000 });
  await app.press("alt+up");
  await nuntil(app, landed("m22"), "m22");
  await app.press("alt+up");
  await nuntil(app, landed("m21"), "m21");
  await app.press("mod+f");
  await app.page.waitForFunction(() => document.activeElement?.classList.contains("tv-find-input"), null, { timeout: 3000 });
  await app.press("escape");
  await app.page.waitForFunction(() => !document.querySelector(".tv-find-input"), null, { timeout: 3000 });
  await sleep(100);
  assert.equal((await nstate(app)).current, "m21", "still on m21 after the find bar gave focus back to m23's body");
  await app.press("alt+up");
  await nuntil(app, landed("m20"), "⌥↑ moves on from m21, not from m23");
});

test("R replies to the message the keys are on (its accent bar), not the latest", { query: LONG, covers: ["thread.prevMessage@thread"] }, async (app) => {
  await openLong(app);
  // m21 is from me; the default reply target (the newest from someone else) is m22, Priya's.
  await app.press("alt+up", "alt+up");
  await nuntil(app, landed("m21"), "m21");
  await app.press("r");
  await nuntil(app, (x) => x.editorFocused, "reply composer");
  const t0 = Date.now();
  let text = "";
  // The quote may be folded away (hidden): read the composer's text content, not what shows.
  while (!/wrote:/.test(text) && Date.now() - t0 < 4000) {
    text = await app.eval(() => document.querySelector(".composer [contenteditable]")?.textContent ?? "");
    if (!/wrote:/.test(text)) await sleep(30);
  }
  const who = /<([^<>\s]+@[^<>\s]+)> wrote:/.exec(text)?.[1];
  assert.ok(who && !/priya@/.test(who), `quotes m21 (from me), not Priya's m22: ${text.slice(-300)}`);
});

test("Only the current message's header advertises O; O acts on that one", { query: LONG, covers: ["thread.toggleMessage@thread"] }, async (app) => {
  await openLong(app);
  await app.press("alt+down"); // marks the latest (m23) current
  await nuntil(app, (x) => x.current === "m23", "m23 current");
  const tip = () => app.eval(() => {
    const t = document.getElementById("pg-tooltip");
    return !t || t.hidden ? null : { label: t.querySelector(".tip-label")?.textContent ?? "", keys: [...t.querySelectorAll(".tip-seq")].map((x) => x.textContent) };
  });
  const hoverOn = async (sel) => {
    const box = await app.page.locator(sel).first().boundingBox();
    assert.ok(box, sel);
    await app.page.mouse.move(box.x + 6, box.y + box.height / 2, { steps: 3 });
  };
  const waitTip = async (pred, what) => {
    const t0 = Date.now();
    for (;;) {
      const t = await tip();
      if (t && pred(t)) return t;
      if (Date.now() - t0 > 3000) throw new Error(`Timed out: ${what} (${JSON.stringify(t)})`);
      await sleep(30);
    }
  };
  await app.page.mouse.move(2, 400);
  await hoverOn('article.tv .tv-msgs:not(.tv-prerender) > li[data-mid$=":m0"] .msg-collapsed .msg-from');
  let t = await waitTip((x) => x.label.startsWith("Expand message"), "m0's tooltip");
  assert.deepEqual(t.keys, [], "a message O does not act on shows no keycap");
  await hoverOn('article.tv .tv-msgs:not(.tv-prerender) > li[data-mid$=":m23"] .msg-head .msg-from');
  t = await waitTip((x) => x.label.startsWith("Collapse message"), "m23's tooltip");
  assert.deepEqual(t.keys, ["O"], "the current message shows O");
  await app.press("o");
  await nuntil(app, (x) => x.current === "m23" && !x.open.includes("m23"), "O collapsed m23");
});
