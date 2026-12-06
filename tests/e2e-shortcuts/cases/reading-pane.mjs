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

/** `pick(ps)` must not change for `ms` after `act()` (a key that must do nothing): the harness's
 *  `unchanged`, over the pane probe. */
async function paneUnchanged(app, act, pick, what, ms = 400) {
  const before = pick(await ps(app));
  await act();
  await sleep(ms);
  assert.deepEqual(pick(await ps(app)), before, `${what} changed but should not have`);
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
  await paneUnchanged(app, () => app.press("escape"), (x) => [x.on, x.region, x.shown, x.cursor], "Esc in the list");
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
  // "Before" is strictly before: a late timer and the next repeat can share a timestamp on a busy
  // runner, and that switch still answered the pause before it.
  const lastBefore = (t) => {
    const before = keys.filter((k) => k.t < t || (k.t === t && !k.repeat));
    return before[before.length - 1];
  };
  const quiet = switches.filter((t) => {
    const last = lastBefore(t);
    return last && !last.repeat ? false : !last || t - last.t >= 80;
  });
  const onPress = switches.filter((t) => {
    const last = lastBefore(t);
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

/** The newest open message's frame in the pane (not the hidden pre-render). */
const PANE_FRAME = "section.pane article.tv .tv-msgs:not(.tv-prerender) .msg--open .mail-frame iframe";
/** A mouse click on text in the pane's message (its own document), then wait until the app has
 *  focus again (MailFrame hands it back). */
async function clickPaneBody(app) {
  await app.page.waitForSelector(PANE_FRAME, { timeout: 4000 });
  const frame = app.page.frameLocator(PANE_FRAME).last();
  await frame.locator("#pg-root").waitFor({ timeout: 4000 });
  const text = frame.locator("#pg-root p:not(:has(a)), #pg-root div:not(:has(*))").first();
  await text.click({ position: { x: 4, y: 4 } });
  await app.page.waitForFunction(() => !(document.activeElement instanceof HTMLIFrameElement), null, { timeout: 2000 });
}

/** Move the list cursor to row `i` and wait until the pane shows it. */
async function cursorTo(app, i) {
  for (let n = 0; n < 60; n++) {
    const at = await app.eval(() => Number(document.querySelector(".tl [role=option][aria-selected=true]")?.id.slice(4)));
    if (at === i) break;
    await app.press(at < i ? "j" : "k");
  }
  return puntil(app, (x) => x.shown === x.cursor && x.cursor, `cursor on row ${i}, shown`);
}
/** Rows below the first that are unread (the first was on screen since launch). */
const unreadRows = (app) => app.eval(() => [...document.querySelectorAll(".tl [role=option].row--unread")].map((r) => Number(r.id.slice(4))).filter((i) => i > 0));
async function untilRead(app, id, want, what, timeout = 4000) {
  const t0 = Date.now();
  while ((await rowUnread(app, id)) !== !want) {
    if (Date.now() - t0 > timeout) throw new Error(`Timed out waiting for: ${what}`);
    await sleep(25);
  }
}

test("Mark as read in the pane: under the delay it stays unread; ↵ reads it at once", { query: { ...PANE, panedwell: "5" }, covers: ["thread.open@pane-list", "nav.down@pane-list"] }, async (app) => {
  await ready(app);
  const unread = await unreadRows(app);
  assert.ok(unread.length >= 1, "the fixture has an unread row below the first");
  const a = await cursorTo(app, unread[0]);
  // A 5 s delay: a second on screen is well under it, however slow the runner.
  await sleep(1000); // a second of 5 on screen, however slow the runner: well under the delay
  assert.equal(await rowUnread(app, a.cursor), true, "a second of 5 on screen: still unread");
  await app.press("enter");
  await puntil(app, (x) => x.region === "pane", "pane region");
  await untilRead(app, a.cursor, true, "↵ read it at once (well under the delay)", 2500);
});

test("Mark as read in the pane: past the delay it is read; U keeps it unread on screen", { query: { ...PANE, panedwell: "1" }, covers: ["triage.unread@pane-list"] }, async (app) => {
  await ready(app);
  const unread = await unreadRows(app);
  assert.ok(unread.length >= 1, "the fixture has an unread row below the first");
  const a = await cursorTo(app, unread[0]);
  await untilRead(app, a.cursor, true, "past a second: read");
  await app.press("u");
  await untilRead(app, a.cursor, false, "U: unread");
  // U cancels this showing's mark: it stays unread however long it is on screen.
  await sleep(1500); // past the 1 s delay: U cancelled this showing's mark
  assert.equal(await rowUnread(app, a.cursor), true, "kept unread past the delay");
});

test("Moving into the pane before the delay reads it: a click on the pane, a click in the message, ↵ in Reminders", { query: { ...PANE, panedwell: "5" }, covers: ["thread.open@snoozed"] }, async (app) => {
  await ready(app);
  const unread = await unreadRows(app);
  assert.ok(unread.length >= 1, "the fixture has an unread row below the first");
  // A row left unread with U (5 s delay: nothing reads it on its own).
  const markUnread = async (i) => {
    const r = await cursorTo(app, i);
    if (!(await rowUnread(app, r.cursor))) await app.press("u");
    await untilRead(app, r.cursor, false, `row ${i} unread`);
    return r;
  };
  // A click on the pane's head (not a control): pane region, read at once.
  const a = await cursorTo(app, unread[0]);
  await app.page.mouse.click(...(await app.eval(() => {
    const r = document.querySelector("section.pane .tv-top").getBoundingClientRect();
    return [r.left + 40, r.top + r.height / 2];
  })));
  await puntil(app, (x) => x.region === "pane" && x.shown === a.cursor, "a click on the pane moved the keyboard there");
  await untilRead(app, a.cursor, true, "the click read it (well under 5 s)", 2500);
  await app.press("escape");
  await puntil(app, (x) => x.region === "list", "back to the list");
  // A click inside a message body (its own document): the frame hands focus back, and the pane
  // takes the keyboard.
  const b = await markUnread(unread[0] + 1);
  await clickPaneBody(app);
  await puntil(app, (x) => x.region === "pane" && x.shown === b.cursor, "a click in the message moved the keyboard into the pane");
  await untilRead(app, b.cursor, true, "the click in the message read it", 2500);
  await app.press("j");
  await puntil(app, (x) => x.region === "pane" && x.shown !== b.cursor && x.cursor === x.shown, "J in the pane moves on (the keyboard is there)");
  await app.press("escape");
  await puntil(app, (x) => x.region === "list", "back to the list");
  // Reminders: a reminder on an unread one, G H, ↵ on it reads it.
  const row = await markUnread(unread[0] + 2);
  await app.press("h");
  await app.until((x) => x.dialogs.some((d) => /^Remind me/.test(d ?? "")), "Remind me picker");
  await app.press("mod+1");
  await app.until((x) => !x.dialogs.some((d) => /^Remind me/.test(d ?? "")) && !x.rows.some((r) => r.id === row.cursor), "away until the reminder");
  const info = (id) => app.eval((id) => window.__peregrineMock.threadInfo(id), id);
  assert.equal((await info(row.cursor)).unread, true, "the conversation with the reminder is unread");
  await app.press("g h");
  await puntil(app, (x) => x.paneId === row.cursor, "Reminders: the pane shows the conversation with the reminder");
  await app.press("enter");
  await puntil(app, (x) => x.region === "pane", "↵ in Reminders: the pane region");
  const t0 = Date.now();
  while ((await info(row.cursor)).unread && Date.now() - t0 < 2500) await sleep(25);
  assert.equal((await info(row.cursor)).unread, false, "↵ in Reminders read it");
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
  // 12 s: on a slow CI runner the pane's long conversation takes seconds to settle.
  for (let t = 0; t < 480; t++) {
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
    await paneUnchanged(app, () => app.press(k), (x) => [x.collapsed, x.on], `${k} in focus (sidebar, pane)`, 300);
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
    await paneUnchanged(app, () => app.press("mod+shift+backslash"), (x) => x.on, `⌘⇧\\ ${what}: the pane`, 300);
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
  const saved = () => app.eval(() => JSON.parse(localStorage.getItem("pg.mock.settings") ?? "{}").values?.["layout.readingPane"] ?? null);
  await app.press("mod+shift+backslash");
  for (let t = 0; t < 160 && (await saved()) !== "off"; t++) await sleep(25);
  assert.equal(await saved(), "off", "⌘⇧\\ in a narrow window turned the setting off");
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

test("The divider: Esc lets go of it (the list keys work again)", { query: PANE, covers: ["nav.down@pane-list"] }, async (app) => {
  const s0 = await ready(app);
  await app.eval(() => document.querySelector(".pane-divider").focus());
  await app.press("right");
  const now = () => app.eval(() => Number(document.querySelector(".pane-divider").getAttribute("aria-valuenow")));
  for (let t = 0; t < 40 && (await now()) !== 396; t++) await sleep(25);
  assert.equal(await now(), 396, "aria-valuenow follows the width");
  await app.press("escape");
  await app.page.waitForFunction(() => !document.activeElement?.classList.contains("pane-divider"), null, { timeout: 2000 });
  await app.press("j");
  await puntil(app, (x) => x.cursor !== s0.cursor && x.shown === x.cursor, "J moves the cursor again");
});

test("Search beside the pane: the query stays readable, results follow, a selection shows no overlap", { query: PANE, covers: ["search.open@pane-list", "nav.down@pane-list"] }, async (app) => {
  await ready(app);
  await app.press("/");
  await app.until((x) => x.search?.focused, "search field");
  await app.type("review");
  const geo = () =>
    app.eval(() => {
      const r = (el) => el?.getBoundingClientRect();
      const input = r(document.querySelector(".main-bar .sb-input"));
      const bar = r(document.querySelector(".main-listcol .main-bar"));
      return { input: Math.round(input?.width ?? 0), inside: !!input && !!bar && input.right <= bar.right + 1, badge: !!document.querySelector(".main-bar .main-selected") };
    });
  for (let t = 0; t < 80 && (await geo()).input <= 100; t++) await sleep(25);
  const g = await geo();
  assert.ok(g.input > 100, `the search field is wide enough to read (${g.input} px)`);
  assert.ok(g.inside, "the field stays inside the list column");
  await app.press("enter");
  const r = await app.until((x) => x.search && !x.search.focused && x.rows.length > 1, "results, focus out of the field");
  await puntil(app, (x) => x.cursor === r.rows[0].id && x.shown === x.cursor, "the pane shows the top result");
  await app.press("j");
  await puntil(app, (x) => x.cursor === r.rows[1].id && x.shown === x.cursor, "J: the pane follows the results");
  await app.press("x", "j", "x");
  await puntil(app, (x) => x.card === "selection", "selection card");
  const g2 = await geo();
  assert.equal(g2.badge, false, "no 'selected' badge drawn over the search field (the card says it)");
  assert.ok(g2.input > 100, `the field keeps its width with rows checked (${g2.input} px)`);
});

test("Typing a search never marks the top hit read; leaving the field starts the delay", { query: { ...PANE, panedwell: "1" }, covers: ["search.open@pane-list"] }, async (app) => {
  await ready(app);
  const query = "review";
  // Find the top hit and leave it unread (U), then search again from the Inbox.
  await app.press("/");
  await app.until((x) => x.search?.focused, "search field");
  await app.type(query);
  await app.press("enter");
  const r = await app.until((x) => x.search && !x.search.focused && x.rows.length, "results");
  const top = r.rows[0].id;
  await puntil(app, (x) => x.shown === top, "the top hit in the pane");
  if (!(await rowUnread(app, top))) await app.press("u");
  await untilRead(app, top, false, "the top hit is unread");
  await app.press("escape");
  await app.until((x) => !x.search, "search closed");
  await puntil(app, (x) => x.shown && x.shown !== top, "the pane back on the Inbox cursor");
  await app.press("/");
  await app.until((x) => x.search?.focused, "search field again");
  await app.type(query);
  await puntil(app, (x) => x.paneId === top && x.shown === top, "the top hit in the pane while typing", 6000);
  // Well past the 1 s delay with the caret in the field: still unread.
  await sleep(1600);
  assert.equal(await rowUnread(app, top), true, "typing (and pausing) did not read it");
  await app.press("enter");
  await app.until((x) => x.search && !x.search.focused, "results, focus out of the field");
  await untilRead(app, top, true, "out of the field, the delay ran and read it", 4000);
});

test("Reminders beside the pane: three-line rows that fit, the pane follows J, ↵ moves in", { query: PANE, covers: ["nav.down@snoozed", "thread.open@snoozed"] }, async (app) => {
  await ready(app);
  for (let i = 0; i < 2; i++) {
    const row = (await ps(app)).cursor;
    await app.press("h");
    await app.until((x) => x.dialogs.some((d) => /^Remind me/.test(d ?? "")), "Remind me picker");
    await app.press("mod+1");
    await app.until((x) => !x.dialogs.some((d) => /^Remind me/.test(d ?? "")) && !x.rows.some((r) => r.id === row), "away until the reminder");
  }
  await app.press("g h");
  await app.page.waitForSelector(".snz-list[role=listbox] .snz-row:not(.snz-row--skel)", { timeout: 4000 });
  const rows = () =>
    app.eval(() =>
      [...document.querySelectorAll(".snz-list .snz-row:not(.snz-row--skel)")].map((r) => {
        const b = r.getBoundingClientRect();
        const within = (sel) => {
          const e = r.querySelector(sel)?.getBoundingClientRect();
          return !!e && e.top >= b.top - 1 && e.bottom <= b.bottom + 1 && e.right <= b.right + 1;
        };
        const subj = r.querySelector(".snz-subject");
        return { h: Math.round(b.height), due: within(".snz-due"), subject: within(".snz-subject"), subjectW: Math.round(subj?.getBoundingClientRect().width ?? 0), clipped: subj ? subj.scrollWidth > subj.clientWidth + 1 && subj.textContent.length < 30 : true };
      }),
    );
  let rs = await rows();
  for (let t = 0; t < 80 && rs.length < 2; t++) {
    await sleep(25);
    rs = await rows();
  }
  assert.equal(rs.length, 2, "two reminders");
  for (const r of rs) {
    assert.equal(r.h, 76, `pane row height (${r.h})`);
    assert.ok(r.due && r.subject, `the due time and the subject sit inside the row (${JSON.stringify(r)})`);
    assert.ok(r.subjectW > 120, `the subject has its own line (${r.subjectW} px)`);
  }
  const p0 = await puntil(app, (x) => x.paneId, "the pane shows the first reminder");
  await app.press("j");
  const p1 = await puntil(app, (x) => x.paneId && x.paneId !== p0.paneId && x.shown === x.paneId, "J: the pane follows");
  assert.equal(p1.region, "list");
  await app.press("enter");
  await puntil(app, (x) => x.region === "pane" && x.shown === p1.paneId, "↵: the pane region on it");
  await app.press("escape");
  await puntil(app, (x) => x.region === "list", "Esc: back to Reminders");
});

test("Mouse: a click previews (the keyboard stays in the list), a double-click on a row moves in, a double-click on the title bar does not", { query: PANE, covers: ["thread.open@pane-list"] }, async (app) => {
  const s0 = await ready(app);
  const center = (sel) => app.eval((sel) => {
    const r = document.querySelector(sel).getBoundingClientRect();
    return [r.left + r.width / 2, r.top + r.height / 2];
  }, sel);
  await app.page.mouse.click(...(await center(".tl #row-2 .row-subject")));
  const s1 = await puntil(app, (x) => x.cursor !== s0.cursor && x.shown === x.cursor, "a click shows the row now");
  assert.equal(s1.region, "list", "the keyboard stays in the list");
  // The title bar (a window drag region in the app): a double-click there never moves in.
  const title = await center(".main-bar h1");
  await paneUnchanged(app, () => app.page.mouse.dblclick(...title), (x) => [x.region, x.cursor], "double-click on the title", 400);
  await app.page.mouse.dblclick(...(await center(".tl #row-3 .row-subject")));
  await puntil(app, (x) => x.region === "pane" && x.shown === x.cursor && x.cursor !== s1.cursor, "a double-click on a row moved the keyboard into the pane");
  await app.page.mouse.click(...(await center(".tl #row-1 .row-subject")));
  await puntil(app, (x) => x.region === "list" && x.shown === x.cursor, "a click in the list: the list region again");
});

test("List keys beside the pane act as in the list: H, #, T, M, ⇧J, C, /, ⌘K, ?, G I; a chip key answers the pane's conversation", { query: { ...PANE, chips: "1" }, covers: ["snooze.open@pane-list", "triage.trash@pane-list", "thinkLater.toggle@pane-list", "thread.mute@pane-list", "select.extendDown@pane-list", "compose.new@pane-list", "palette.open@pane-list", "help.shortcuts@pane-list", "go.inbox@pane-list", "chips.pick4@pane-list"] }, async (app) => {
  let s = await ready(app);
  // 4 picks the pane's chip (a Reply composer, docked over the pane).
  await app.page.waitForSelector("section.pane .chip, section.pane [data-chip]", { timeout: 6000 });
  await app.press("4");
  await app.until((x) => x.composer && /reply/i.test(x.composer.title), "4: a Reply composer");
  assert.ok((await ps(app)).composerOverPane, "docked over the pane");
  await app.press("escape");
  await app.until((x) => !x.composer, "composer closed");
  await app.blur();
  await puntil(app, (x) => x.region === "list", "list region");
  // H: the Remind me picker on the cursor row; Esc closes it.
  await app.press("h");
  await app.until((x) => x.dialogs.some((d) => /^Remind me/.test(d ?? "")), "H: Remind me picker");
  await app.press("escape");
  await app.until((x) => !x.dialogs.length, "picker closed");
  // # and T and M: the cursor row leaves; the cursor moves on and the pane follows.
  for (const [k, what] of [["#", "# trash"], ["t", "T think later"], ["m", "M mute"]]) {
    s = await puntil(app, (x) => x.shown === x.cursor && x.cursor, `pane on the cursor before ${what}`);
    await app.press(k);
    await puntil(app, (x) => x.cursor && x.cursor !== s.cursor && x.shown === x.cursor, `${what}: next row, the pane follows`);
    assert.ok(!(await app.state()).rows.some((r) => r.id === s.cursor), `${what}: the row left the list`);
  }
  // ⇧J: two rows checked, the selection card.
  await app.press("shift+j");
  const c = await puntil(app, (x) => x.card === "selection", "⇧J: selection card");
  assert.match(c.cardText, /2 conversations selected/);
  await app.press("escape");
  await puntil(app, (x) => !x.card, "selection cleared");
  // C: a new message docks over the pane too.
  await app.press("c");
  await app.until((x) => x.composer?.focused, "C: composer");
  assert.ok((await ps(app)).composerOverPane, "the new message docks over the pane");
  await app.press("escape");
  await app.until((x) => !x.composer, "closed");
  await app.blur();
  // /, ⌘K, ?: their surfaces open; Esc closes each.
  await app.press("/");
  await app.until((x) => x.search?.focused, "/: search field");
  await app.press("escape", "escape");
  await app.until((x) => !x.search, "search closed");
  await app.press("mod+k");
  await app.until((x) => x.dialogs.includes("Command palette"), "⌘K: palette");
  await app.press("escape");
  await app.until((x) => !x.dialogs.length, "palette closed");
  await app.press("?");
  await app.until((x) => x.dialogs.includes("Keyboard shortcuts"), "?: sheet");
  await app.press("escape");
  await app.until((x) => !x.dialogs.length, "sheet closed");
  // G S then G I: views change, the pane follows each.
  await app.press("g s");
  await app.until((x) => /Starred/.test(x.title ?? ""), "G S: Starred");
  await app.press("g i");
  await app.until((x) => /Inbox/.test(x.title ?? ""), "G I: Inbox");
  await puntil(app, (x) => x.on && x.region === "list" && x.shown === x.cursor, "the pane on the Inbox cursor");
});

test("⌘B after a click into the pane's message: the sidebar toggles, the pane keeps the keyboard", { query: PANE, covers: ["layout.toggleSidebar@pane"] }, async (app) => {
  await ready(app);
  await clickPaneBody(app);
  await puntil(app, (x) => x.region === "pane", "the click moved the keyboard into the pane");
  await app.press("mod+b");
  await puntil(app, (x) => x.collapsed && x.region === "pane", "⌘B collapsed the sidebar");
  await app.press("mod+b");
  await puntil(app, (x) => !x.collapsed, "and back");
});

test("With rows checked beside the pane, S stars them all and # trashes them all", { query: PANE, covers: ["triage.star@pane-selection", "triage.trash@pane-selection"] }, async (app) => {
  await ready(app);
  await app.press("x", "j", "x");
  await puntil(app, (x) => x.card === "selection", "selection card");
  const ids = (await app.state()).rows.filter((r) => r.checked).map((r) => r.id);
  assert.equal(ids.length, 2);
  await app.press("s");
  await app.until((x) => ids.every((id) => x.rows.find((r) => r.id === id)?.starred), "S starred both");
  assert.equal((await ps(app)).card, "selection", "the card stays");
  await app.press("#");
  await app.until((x) => ids.every((id) => !x.rows.some((r) => r.id === id)), "# trashed both");
  await puntil(app, (x) => !x.card && x.shown === x.cursor, "the card goes; the pane shows the cursor row");
});
