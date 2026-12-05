// Reading pane (docs/reading-pane.md; inventory contexts pane-list, pane, pane-selection,
// pane-narrow): the conversation beside the list follows J / K (a held key lands once), ↵ / Space /
// O move the keyboard into it and Esc comes back, triage acts on the cursor row and the pane
// follows, reply / message keys / ⌘F act on the pane from the list, the selection card, mark as
// read after a dwell, the divider, the narrow-window fallback, ⌘⇧\ and ⌘B, focus mode.

import { test, assert } from "../lib/harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PANE = { pane: "right" };

/** The layout as the owner sees it. */
const ps = (app) =>
  app.eval(() => {
    const m = document.querySelector("main.main");
    const pane = document.querySelector("section.pane");
    const art = pane?.querySelector("article.tv[data-thread-id]") ?? null;
    const comp = document.querySelector("section.composer");
    const w = (el) => Math.round(el?.getBoundingClientRect().width ?? 0);
    const listcol = document.querySelector(".main-listcol");
    const cb = comp?.getBoundingClientRect();
    const lb = listcol?.getBoundingClientRect();
    return {
      on: !!m?.classList.contains("main--pane"),
      region: m?.dataset.paneRegion ?? null,
      paneId: pane?.dataset.paneId || null,
      shown: art?.getAttribute("data-thread-id") ?? null,
      scope: art?.getAttribute("data-key-scope") ?? null,
      card: pane?.querySelector("[data-pane-state]")?.getAttribute("data-pane-state") ?? null,
      cardText: pane?.querySelector(".pane-card-title")?.textContent ?? null,
      cursor: document.querySelector(".tl [role=option][aria-selected=true]")?.getAttribute("data-thread-id") ?? null,
      listVisible: !!document.querySelector(".tl") && !document.querySelector(".tl")?.closest("[hidden]"),
      listW: w(listcol?.style ? listcol : null),
      fullArticle: !pane && !!document.querySelector("main.main > article.tv[data-thread-id]"),
      openFull: document.querySelector("main.main > article.tv[data-thread-id]")?.getAttribute("data-thread-id") ?? null,
      collapsed: document.documentElement.dataset.sidebar === "collapsed",
      // The composer docks over the pane column: its left edge is right of the list column.
      composerOverPane: !!cb && !!lb && cb.left >= lb.right - 1,
      find: !!pane?.querySelector(".find-bar, [role=search]"),
    };
  });

async function puntil(app, pred, what, timeout = 4000) {
  const t0 = Date.now();
  let s;
  for (;;) {
    s = await ps(app);
    try {
      if (pred(s)) return s;
    } catch {
      /* not yet */
    }
    if (Date.now() - t0 > timeout) throw new Error(`Timed out waiting for: ${what}\n${JSON.stringify(s)}`);
    await sleep(25);
  }
}

/** The pane is on, in the list region, showing the cursor's conversation. */
const ready = (app) => puntil(app, (x) => x.on && x.region === "list" && x.cursor && x.shown === x.cursor && x.paneId === x.cursor, "the pane shows the cursor row");

const rowUnread = (app, id) => app.eval((id) => document.querySelector(`.tl [role=option][data-thread-id="${id}"]`)?.classList.contains("row--unread") ?? null, id);

test("J / K in the list: the cursor moves and the pane follows; the keyboard stays in the list; Esc there never hides the pane", { query: PANE, covers: ["nav.down@pane-list", "nav.up@pane-list", "nav.back@pane-list"] }, async (app) => {
  const s0 = await ready(app);
  await app.press("j");
  const s1 = await puntil(app, (x) => x.cursor !== s0.cursor && x.shown === x.cursor, "J: the pane shows the next row");
  assert.equal(s1.region, "list");
  assert.equal(s1.scope, "preview", "the conversation only previews (Space / O stay the list's)");
  await app.press("j", "j");
  const s2 = await puntil(app, (x) => x.shown === x.cursor && x.cursor !== s1.cursor, "J J");
  await app.press("k");
  await puntil(app, (x) => x.shown === x.cursor && x.cursor !== s2.cursor, "K: back up, the pane follows");
  const before = await ps(app);
  await app.press("escape");
  await sleep(250);
  const after = await ps(app);
  assert.deepEqual([after.on, after.region, after.shown, after.cursor], [before.on, before.region, before.shown, before.cursor], "Esc in the list changed nothing");
});

test("A held J moves the list at full speed and the pane lands once, after the key is let go", { query: PANE, covers: ["nav.down@pane-list"] }, async (app) => {
  await ready(app);
  // Record when keys went down (repeats flagged) and when the pane switched, in page time: a slow
  // runner may leave more than 90 ms between repeats, and then a switch is the rule working.
  await app.eval(() => {
    const pane = document.querySelector("section.pane");
    window.__paneSwitches = [];
    window.__paneKeys = [];
    addEventListener("keydown", (e) => e.key === "j" && window.__paneKeys.push({ t: performance.now(), repeat: e.repeat }), true);
    new MutationObserver(() => window.__paneSwitches.push(performance.now())).observe(pane, { attributes: true, attributeFilter: ["data-pane-id"] });
  });
  await app.page.keyboard.down("j");
  for (let i = 0; i < 14; i++) {
    await sleep(33);
    await app.page.keyboard.down("j"); // a repeat (the key is held)
  }
  await app.page.keyboard.up("j");
  const s = await puntil(app, (x) => x.shown === x.cursor, "the pane caught up with the cursor");
  const idx = await app.eval(() => Number(document.querySelector(".tl [role=option][aria-selected=true]")?.id.slice(4)));
  assert.ok(idx >= 10, `the cursor moved with every repeat (row ${idx})`);
  const { keys, switches } = await app.eval(() => ({ keys: window.__paneKeys, switches: window.__paneSwitches }));
  // Every switch is either the first (non-repeat) press, or came after 90 ms without a key (a
  // little slack for the timer): never one per repeat.
  const quiet = switches.filter((t) => {
    const before = keys.filter((k) => k.t <= t);
    const last = before[before.length - 1];
    return last && !last.repeat ? false : !last || t - last.t >= 80;
  });
  const onPress = switches.filter((t) => {
    const before = keys.filter((k) => k.t <= t);
    const last = before[before.length - 1];
    return last && !last.repeat;
  });
  assert.equal(quiet.length + onPress.length, switches.length, `a switch came during a run of repeats (keys ${JSON.stringify(keys.map((k) => Math.round(k.t)))}, switches ${JSON.stringify(switches.map(Math.round))})`);
  const gaps = keys.slice(1).filter((k, i) => k.t - keys[i].t >= 90).length;
  assert.ok(switches.length <= 2 + gaps, `${switches.length} switches for ${gaps} pauses of 90 ms or more`);
  assert.equal(s.region, "list");
});

test("↵, Space and O move the keyboard into the pane (same conversation); Esc comes back; J / K in the pane move the cursor too", { query: PANE, covers: ["thread.open@pane-list", "nav.back@pane", "nav.down@pane", "nav.up@pane"] }, async (app) => {
  const s0 = await ready(app);
  for (const key of ["enter", "space", "o"]) {
    await app.press(key);
    const s = await puntil(app, (x) => x.region === "pane", `${key}: pane region`);
    assert.equal(s.shown, s0.shown, `${key}: the same conversation`);
    assert.equal(s.scope, "full");
    assert.equal((await app.state()).composer, null, `${key}: no composer`);
    await app.press("escape");
    const b = await puntil(app, (x) => x.region === "list", `Esc after ${key}: list region`);
    assert.equal(b.shown, s0.shown, "the pane keeps the conversation");
    assert.equal(b.cursor, s0.cursor, "the cursor stays");
  }
  await app.press("enter");
  await puntil(app, (x) => x.region === "pane", "pane region");
  await app.press("j");
  const s1 = await puntil(app, (x) => x.shown !== s0.shown && x.cursor === x.shown, "J in the pane: the next conversation, the cursor with it");
  assert.equal(s1.region, "pane");
  await app.press("k");
  await puntil(app, (x) => x.shown === s0.shown && x.cursor === s0.shown && x.region === "pane", "K in the pane: back");
});

test("In the pane: ↵ is Reply all and O toggles a message (thread.open declines)", { query: { ...PANE, findthread: "1" }, covers: ["thread.open@pane", "compose.replyAll@pane", "thread.toggleMessage@pane"] }, async (app) => {
  await ready(app);
  await app.press("enter");
  await puntil(app, (x) => x.region === "pane", "pane region");
  const open = () => app.eval(() => [...document.querySelectorAll("section.pane .tv-msgs:not(.tv-prerender) > li.msg--open")].map((li) => li.getAttribute("data-mid")));
  for (let t = 0; t < 80 && !(await open()).length; t++) await sleep(25);
  const before = await open();
  await app.press("o");
  for (let t = 0; t < 80 && JSON.stringify(await open()) === JSON.stringify(before); t++) await sleep(25);
  assert.notDeepEqual(await open(), before, "O collapsed or expanded the current message");
  assert.equal((await ps(app)).region, "pane", "still in the pane");
  await app.press("enter");
  await app.until((x) => /reply all/i.test(x.composer?.title ?? ""), "↵: Reply all");
  assert.ok((await ps(app)).composerOverPane, "the composer docks over the pane");
});

test("In the pane Space pages a long conversation", { query: PANE, covers: ["thread.pageDown@pane"] }, async (app) => {
  await ready(app);
  const ids = (await app.state()).rows.map((r) => r.id);
  const at = ids.indexOf("t1a-acc2");
  assert.ok(at > 0, `fixture: the long newsletter t1a-acc2 is listed (${ids.join(", ")})`);
  for (let i = 0; i < at; i++) await app.press("j");
  await puntil(app, (x) => x.shown === "t1a-acc2", "the newsletter in the pane");
  await app.press("enter");
  await puntil(app, (x) => x.region === "pane", "pane region");
  const geo = () => app.eval(() => {
    const a = document.querySelector("section.pane article.tv");
    return a ? { top: a.scrollTop, max: a.scrollHeight - a.clientHeight } : { top: 0, max: 0 };
  });
  for (let t = 0; t < 200 && (await geo()).max <= 100; t++) await sleep(25);
  assert.ok((await geo()).max > 100, "taller than the pane");
  await app.press("space");
  for (let t = 0; t < 80 && (await geo()).top <= 40; t++) await sleep(25);
  assert.ok((await geo()).top > 40, "Space paged the pane's conversation");
});

test("E on the cursor row: marked done, the cursor moves on and the pane follows; Z brings it back", { query: PANE, covers: ["triage.archive@pane-list", "triage.undo@pane-list"] }, async (app) => {
  const s0 = await ready(app);
  await app.press("e");
  const s1 = await puntil(app, (x) => x.cursor && x.cursor !== s0.cursor && x.shown === x.cursor, "E: next row, the pane follows");
  assert.equal(s1.region, "list");
  assert.ok(!(await app.state()).rows.some((r) => r.id === s0.cursor), "the row left the list");
  await app.press("z");
  await puntil(app, (x) => x.cursor === s0.cursor && x.shown === s0.cursor, "Z: the row, the cursor and the pane are back");
});

test("E in the pane: marked done, the next conversation opens in the pane with the keyboard", { query: PANE, covers: ["triage.archive@pane"] }, async (app) => {
  const s0 = await ready(app);
  await app.press("enter");
  await puntil(app, (x) => x.region === "pane", "pane region");
  await app.press("e");
  const s1 = await puntil(app, (x) => x.shown && x.shown !== s0.shown && x.cursor === x.shown, "the next conversation");
  assert.equal(s1.region, "pane");
});

test("S and U act on the cursor row (the pane's conversation)", { query: { ...PANE, panedwell: "open" }, covers: ["triage.star@pane-list", "triage.unread@pane-list"] }, async (app) => {
  const s0 = await ready(app);
  const starred = () => app.eval((id) => !!document.querySelector(`.tl [data-thread-id="${id}"] .row-glyph--star`), s0.cursor);
  const was = await starred();
  await app.press("s");
  for (let t = 0; t < 80 && (await starred()) === was; t++) await sleep(25);
  assert.equal(await starred(), !was, "S toggled the star");
  const u0 = await rowUnread(app, s0.cursor);
  await app.press("u");
  for (let t = 0; t < 80 && (await rowUnread(app, s0.cursor)) === u0; t++) await sleep(25);
  assert.equal(await rowUnread(app, s0.cursor), !u0, "U toggled unread");
  assert.equal((await ps(app)).shown, s0.cursor, "the pane stays on it");
});

test("Mark as read in the pane: previewing for less than the delay leaves it unread; past it, read; U keeps it unread; ↵ reads at once", { query: { ...PANE, panedwell: "1" }, covers: ["thread.open@pane-list", "triage.unread@pane-list"] }, async (app) => {
  await ready(app);
  const go = async (i) => {
    for (let n = 0; n < 60; n++) {
      const at = await app.eval(() => Number(document.querySelector(".tl [role=option][aria-selected=true]")?.id.slice(4)));
      if (at === i) break;
      await app.press(at < i ? "j" : "k");
    }
    return puntil(app, (x) => x.shown === x.cursor, `cursor on row ${i}, shown`);
  };
  // An unread row below the first (the first was on screen since launch).
  const unread = await app.eval(() => [...document.querySelectorAll(".tl [role=option].row--unread")].map((r) => Number(r.id.slice(4))).filter((i) => i > 0));
  assert.ok(unread.length >= 1, "the fixture has an unread row below the first");
  const a = await go(unread[0]);
  await sleep(300);
  assert.equal(await rowUnread(app, a.cursor), true, "under a second on screen: still unread");
  for (let t = 0; t < 120 && (await rowUnread(app, a.cursor)); t++) await sleep(25);
  assert.equal(await rowUnread(app, a.cursor), false, "past a second: read");
  // U marks it unread again, and it stays unread on screen.
  await app.press("u");
  for (let t = 0; t < 40 && !(await rowUnread(app, a.cursor)); t++) await sleep(25);
  assert.equal(await rowUnread(app, a.cursor), true, "U: unread");
  await sleep(1400);
  assert.equal(await rowUnread(app, a.cursor), true, "kept unread past the delay");
  // ↵ reads it at once.
  await app.press("enter");
  for (let t = 0; t < 20 && (await rowUnread(app, a.cursor)); t++) await sleep(25);
  assert.equal(await rowUnread(app, a.cursor), false, "↵ read it at once (well under the delay)");
});

test("X checks rows: the pane shows the selection card; E acts on them; Esc clears; X and ⌘A do nothing in the pane", { query: PANE, covers: ["select.toggle@pane-list", "triage.archive@pane-selection", "nav.back@pane-selection", "select.toggle@pane", "select.all@pane"] }, async (app) => {
  const s0 = await ready(app);
  await app.press("x", "j", "x");
  const s1 = await puntil(app, (x) => x.card === "selection", "selection card");
  assert.match(s1.cardText, /2 conversations selected/);
  await app.press("escape");
  await puntil(app, (x) => !x.card && x.shown === x.cursor, "Esc: selection cleared, the pane shows the cursor row");
  await app.press("x");
  await puntil(app, (x) => x.card === "selection", "card again");
  const checked = (await app.state()).rows.filter((r) => r.checked).map((r) => r.id);
  await app.press("e");
  await puntil(app, (x) => !x.card && x.shown === x.cursor, "E: done, the card goes");
  const ids = (await app.state()).rows.map((r) => r.id);
  assert.ok(checked.every((id) => !ids.includes(id)), "the checked rows left the list");
  // In the pane region selection keys are inert.
  await app.press("enter");
  await puntil(app, (x) => x.region === "pane", "pane region");
  await app.unchanged(() => app.press("x"), (s) => JSON.stringify([s.rows.filter((r) => r.checked).length, s.selectedCount]), "X in the pane", 250);
  await app.unchanged(() => app.press("mod+a"), (s) => JSON.stringify([s.rows.filter((r) => r.checked).length, s.selectedCount]), "⌘A in the pane", 250);
  assert.equal((await ps(app)).card, null);
  void s0;
});

test("⌘A in the list: every row checked, the card says how many in the view", { query: PANE, covers: ["select.all@pane-list"] }, async (app) => {
  await ready(app);
  await app.press("mod+a");
  const s = await puntil(app, (x) => x.card === "selection" && /All [\d,]+ in Inbox|[\d,]+ conversations selected/.test(x.cardText ?? ""), "selection card for everything");
  assert.ok(s.cardText, s.cardText);
});

test("R and F from the list reply to / forward the pane's conversation; the composer docks over the pane; ↵ in the list never replies", { query: PANE, covers: ["compose.reply@pane-list", "compose.forward@pane-list", "compose.replyAll@pane-list"] }, async (app) => {
  await ready(app);
  await app.press("enter");
  await puntil(app, (x) => x.region === "pane", "↵ moved into the pane");
  assert.equal((await app.state()).composer, null, "↵ in the list opened no composer");
  await app.press("escape");
  await puntil(app, (x) => x.region === "list", "back to the list");
  await app.press("j");
  const s1 = await puntil(app, (x) => x.shown === x.cursor, "pane follows");
  await app.press("r");
  await app.until((x) => x.composer?.focused && /reply/i.test(x.composer.title), "Reply composer");
  const p = await ps(app);
  assert.ok(p.composerOverPane, "docked over the pane");
  assert.ok(p.listVisible, "the list stays on screen");
  assert.equal(p.shown, s1.shown);
  await app.press("escape");
  await app.until((x) => !x.composer, "composer closed (draft kept)");
  await app.blur();
  await app.press("f");
  await app.until((x) => x.composer?.focused && /forward/i.test(x.composer.title), "Forward composer");
  assert.ok((await ps(app)).composerOverPane, "forward docks over the pane too");
});

const msgs = (app) =>
  app.eval(() => {
    const a = document.querySelector("section.pane article.tv");
    const lis = a ? [...a.querySelectorAll(".tv-msgs:not(.tv-prerender) > li[data-mid]")] : [];
    const short = (li) => li.getAttribute("data-mid").split(":").pop();
    const cur = a?.querySelector(".tv-msgs:not(.tv-prerender) > li.msg--current");
    return { drawn: lis.map(short), open: lis.filter((li) => li.classList.contains("msg--open")).map(short), current: cur ? short(cur) : null, more: !!a?.querySelector(".tv-more") };
  });
async function muntil(app, pred, what) {
  let m;
  for (let t = 0; t < 160; t++) {
    m = await msgs(app);
    if (pred(m)) return m;
    await sleep(25);
  }
  throw new Error(`Timed out waiting for: ${what}\n${JSON.stringify(m)}`);
}

test("Message keys from the list act on the pane (⌥↑ / ⌥↓, ⌘↓, ⇧O); O and Space belong to the list there", { query: { ...PANE, findthread: "1" }, covers: ["thread.prevMessage@pane-list", "thread.nextMessage@pane-list", "thread.lastMessage@pane-list", "thread.toggleAll@pane-list", "thread.toggleMessage@pane-list", "thread.pageDown@pane-list", "thread.prevMessage@pane", "thread.nextMessage@pane"] }, async (app) => {
  await ready(app);
  await muntil(app, (m) => m.drawn.length > 1, "the long conversation in the pane");
  await app.press("alt+up");
  const m1 = await muntil(app, (m) => m.current && m.current !== "m23", "⌥↑ moved to an earlier message");
  assert.equal((await ps(app)).region, "list", "the keyboard stays in the list");
  await app.press("alt+down");
  await muntil(app, (m) => m.current !== m1.current, "⌥↓ moved on");
  await app.press("mod+down");
  await muntil(app, (m) => m.current === "m23", "⌘↓: the latest");
  await app.press("shift+o");
  await muntil(app, (m) => !m.more && m.open.length > 3, "⇧O expanded everything");
  // O and Space: the list's (they move into the pane, nothing toggles or scrolls).
  const before = await msgs(app);
  const top = () => app.eval(() => document.querySelector("section.pane article.tv")?.scrollTop ?? 0);
  const t0 = await top();
  await app.press("o");
  await puntil(app, (x) => x.region === "pane", "O moved into the pane");
  assert.deepEqual((await msgs(app)).open, before.open, "O toggled no message");
  await app.press("escape");
  await puntil(app, (x) => x.region === "list", "back");
  // Expanded bodies settle their heights first (the anchored message holds its place): wait for
  // the scroll position to stop moving before Space.
  let t1 = await top();
  for (let n = 0; n < 40; n++) {
    await sleep(100);
    const t = await top();
    if (t === t1) break;
    t1 = t;
  }
  void t0;
  await app.press("space");
  await puntil(app, (x) => x.region === "pane", "Space moved into the pane");
  await sleep(150);
  assert.ok(Math.abs((await top()) - t1) < 40, `Space did not page (${t1} → ${await top()})`);
  // In the pane the message keys work as in a conversation.
  await app.press("alt+up");
  await muntil(app, (m) => m.current && m.current !== "m23", "⌥↑ in the pane");
  await app.press("alt+down");
  await muntil(app, (m) => m.current === "m23", "⌥↓ in the pane");
});

test("⌘F in the list finds in the pane's conversation", { query: { ...PANE, findthread: "1" }, covers: ["thread.find@pane-list"] }, async (app) => {
  await ready(app);
  await app.press("mod+f");
  await app.until((x) => x.focus?.editable, "a field has focus");
  const inPane = await app.eval(() => !!document.activeElement?.closest("section.pane"));
  assert.ok(inPane, "the find field is in the pane");
  assert.equal((await app.state()).search, null, "not mail search");
  await app.press("escape");
  await app.until((x) => !x.focus?.editable, "find closed");
  assert.equal((await ps(app)).on, true);
});

test("⌘B toggles the sidebar from the list and from the pane (⌘\\ too); in focus mode ⌘B, ⌘\\ and ⌘⇧\\ do nothing; leaving focus lands on the pane layout", { query: PANE, covers: ["layout.toggleSidebar@pane-list", "layout.toggleSidebar@pane", "layout.toggleSidebar@focus", "focus.toggle@pane-list", "layout.toggleReadingPane@focus"] }, async (app) => {
  await ready(app);
  await app.press("mod+b");
  await puntil(app, (x) => x.collapsed, "⌘B collapsed the sidebar");
  await app.press("mod+b");
  await puntil(app, (x) => !x.collapsed, "⌘B expanded it");
  await app.press("enter");
  await puntil(app, (x) => x.region === "pane", "pane region");
  await app.press("mod+b");
  const c = await puntil(app, (x) => x.collapsed, "⌘B in the pane");
  assert.equal(c.region, "pane", "the pane keeps the keyboard");
  await app.press("mod+backslash");
  await puntil(app, (x) => !x.collapsed, "⌘\\ still toggles");
  await app.press("escape");
  await puntil(app, (x) => x.region === "list", "list region");
  await app.press("g f");
  await app.until((x) => x.focusMode && x.thread, "focus mode on, a conversation");
  assert.equal((await ps(app)).on, false, "focus takes the whole window (no pane)");
  for (const k of ["mod+b", "mod+backslash", "mod+shift+backslash"]) {
    const before = await ps(app);
    await app.press(k);
    await sleep(250);
    const after = await ps(app);
    assert.equal(after.collapsed, before.collapsed, `${k} in focus toggled the sidebar`);
    assert.equal(after.on, false, `${k} in focus showed the pane`);
    assert.ok((await app.state()).focusMode, `${k} left focus`);
  }
  await app.press("escape");
  await puntil(app, (x) => x.on && x.region === "list" && x.shown === x.cursor, "back to the pane layout, list region");
});

test("⌘⇧\\ turns the reading pane on and off: from the list, a conversation, the list region and the pane", { covers: ["layout.toggleReadingPane@list", "layout.toggleReadingPane@thread", "layout.toggleReadingPane@pane-list", "layout.toggleReadingPane@pane"] }, async (app) => {
  await app.press("j");
  const s0 = await app.state();
  await app.press("mod+shift+backslash");
  const a = await puntil(app, (x) => x.on && x.region === "list" && x.shown === x.cursor, "on from the list");
  assert.equal(a.cursor, s0.cursor.id, "cursor unchanged");
  await app.press("mod+shift+backslash");
  await puntil(app, (x) => !x.on && x.listVisible, "off from the list region: Single, the list full width");
  await app.press("enter");
  await app.until((x) => x.thread?.id === s0.cursor.id, "a conversation open (Single)");
  await app.press("mod+shift+backslash");
  await puntil(app, (x) => x.on && x.region === "pane" && x.shown === s0.cursor.id && x.listVisible, "on from a conversation: the pane region, the list beside it");
  await app.press("mod+shift+backslash");
  const off = await puntil(app, (x) => !x.on && x.openFull === s0.cursor.id, "off from the pane: the conversation stays open full width");
  assert.equal(off.listVisible, false);
});

test("Palette 'Turn reading pane on' / '…off' follows the setting; ⌘⇧\\ is inert while typing, in the composer, over the sheet and Settings", { covers: ["layout.toggleReadingPane@palette", "layout.toggleReadingPane@typing", "layout.toggleReadingPane@composer", "layout.toggleReadingPane@sheet", "layout.toggleReadingPane@settings"] }, async (app) => {
  for (const [want, title] of [[true, "Turn reading pane on"], [false, "Turn reading pane off"]]) {
    await app.press("mod+k");
    await app.until((x) => x.dialogs.includes("Command palette") && x.focus?.editable, "palette");
    await app.type("reading pane");
    const active = await app.eval(() => document.querySelector(".pal-list [role=option][aria-selected=true] .pal-title")?.textContent ?? null);
    assert.equal(active, title);
    await app.press("enter");
    await app.until((x) => !x.dialogs.length, "palette closed");
    await puntil(app, (x) => x.on === want, `palette ${title}`);
  }
  const inert = async (what) => {
    const b = await ps(app);
    await app.press("mod+shift+backslash");
    await sleep(300);
    assert.equal((await ps(app)).on, b.on, `⌘⇧\\ ${what} toggled the pane`);
  };
  await app.press("/");
  await app.until((x) => x.search?.focused, "search field");
  await inert("in the search field");
  await app.press("escape", "escape");
  await app.until((x) => !x.search, "search closed");
  await app.press("c");
  await app.until((x) => x.composer?.focused, "composer");
  await app.page.click("section.composer .ed-body > div:first-child");
  await inert("in the composer body");
  await app.press("escape");
  await app.until((x) => !x.composer, "composer closed");
  await app.blur();
  await app.press("?");
  await app.until((x) => x.dialogs.includes("Keyboard shortcuts"), "sheet");
  await inert("over the sheet");
  await app.press("escape");
  await app.until((x) => !x.dialogs.length, "sheet closed");
  await app.press("mod+,");
  await app.until((x) => x.dialogs.includes("Settings"), "Settings");
  await inert("over Settings");
});

test("A narrow window shows one column: ↵ opens full width, J moves; ⌘⇧\\ changes the setting and says when it shows; widening brings the pane back", { query: PANE, covers: ["thread.open@pane-narrow", "nav.down@pane-narrow", "layout.toggleReadingPane@pane-narrow"] }, async (app) => {
  await ready(app);
  await app.page.setViewportSize({ width: 800, height: 800 });
  const n = await puntil(app, (x) => !x.on && x.listVisible, "fallback: one column");
  await app.press("j");
  await puntil(app, (x) => x.cursor && x.cursor !== n.cursor && !x.on, "J moves the cursor (Single)");
  const c = (await ps(app)).cursor;
  await app.press("enter");
  await puntil(app, (x) => x.openFull === c, "↵ opened it full width");
  await app.press("escape");
  await puntil(app, (x) => x.listVisible && !x.openFull, "back to the list");
  await app.press("mod+shift+backslash");
  await sleep(200);
  await app.press("mod+shift+backslash");
  await app.until((x) => x.toasts.some((t) => /reading pane shows when the window is wider/i.test(t)), "says when it shows");
  assert.equal((await ps(app)).on, false, "still one column");
  await app.page.setViewportSize({ width: 1440, height: 900 });
  await puntil(app, (x) => x.on && x.region === "list" && x.shown === x.cursor && x.cursor === c, "wider: the pane is back on the cursor row");
});

test("The divider: ← / → move it 16 px, double-click resets to 380, a drag sets it; the width is kept", { query: PANE, covers: ["nav.down@pane-list"] }, async (app) => {
  await ready(app);
  const width = () => app.eval(() => Math.round(document.querySelector(".main-listcol").getBoundingClientRect().width));
  assert.equal(await width(), 380, "default list width");
  await app.eval(() => document.querySelector(".pane-divider").focus());
  await app.press("right");
  for (let t = 0; t < 40 && (await width()) === 380; t++) await sleep(25);
  assert.equal(await width(), 396, "→ 16 px wider");
  await app.press("left", "left");
  for (let t = 0; t < 40 && (await width()) !== 364; t++) await sleep(25);
  assert.equal(await width(), 364, "← ← 32 px narrower");
  await app.page.dblclick(".pane-divider");
  for (let t = 0; t < 40 && (await width()) !== 380; t++) await sleep(25);
  assert.equal(await width(), 380, "double-click reset");
  const box = await app.page.locator(".pane-divider").boundingBox();
  const y = box.y + box.height / 2;
  await app.page.mouse.move(box.x + 4, y);
  await app.page.mouse.down();
  for (let i = 1; i <= 6; i++) await app.page.mouse.move(box.x + 4 + i * 20, y);
  await app.page.mouse.up();
  for (let t = 0; t < 40 && Math.abs((await width()) - 500) > 3; t++) await sleep(25);
  assert.ok(Math.abs((await width()) - 500) <= 3, `dragged to ~500 (${await width()})`);
  const saved = () => app.eval(() => JSON.parse(localStorage.getItem("pg.mock.settings") ?? "{}").values?.["layout.paneListWidth"] ?? null);
  for (let t = 0; t < 80 && Math.abs((await saved()) - 500) > 3; t++) await sleep(25);
  assert.ok(Math.abs((await saved()) - 500) <= 3, `saved on release (${await saved()})`);
  await app.blur();
  await app.press("j");
  await puntil(app, (x) => x.shown === x.cursor, "J still follows after the divider");
});
