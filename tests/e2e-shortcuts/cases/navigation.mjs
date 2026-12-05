// Navigation group: J/K (and ↓/↑), Enter, Esc, the G-sequences and Tab/⇧Tab between splits,
// in every context inventory.json lists for them, plus the contexts where they must do nothing.
// Each case presses real keys and asserts what the owner would see. Setup goes through the
// UI too (H to snooze, the late-send prompt for Scheduled, the palette for Edit splits), so
// the order in which handlers register is the order the owner's session produces.

import { test, assert } from "../lib/harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Views the G-sequences reach, with the title each one shows. */
const GO = [
  ["go.inbox", "g i", "Inbox"],
  ["go.starred", "g s", "Starred"],
  ["go.sent", "g t", "Sent"],
  ["go.drafts", "g d", "Drafts"],
  ["go.all", "g a", "All mail"],
  ["go.trash", "g #", "Trash"],
  ["go.spam", "g !", "Spam"],
  ["go.snoozed", "g h", "Reminders"],
  ["go.scheduled", "g o", "Scheduled"],
];

// ── local probes (things the shared probe does not read) ────────────────
/** A Snoozed / Scheduled list: rows, the active row and its subject. */
function ownList(app, kind) {
  return app.eval((k) => {
    const sel = k === "snoozed" ? ".snz-list[role=listbox] .snz-row:not(.snz-row--skel)" : ".sch-list[role=listbox] .sch-row";
    const subj = k === "snoozed" ? ".snz-subject" : ".sch-subject";
    const rows = [...document.querySelectorAll(sel)];
    const i = rows.findIndex((r) => r.classList.contains("is-active"));
    return { count: rows.length, active: i, subject: i >= 0 ? rows[i].querySelector(subj)?.textContent ?? null : null, subjects: rows.map((r) => r.querySelector(subj)?.textContent ?? "") };
  }, kind);
}
/** The alert dialogs the shared probe skips: unsubscribe confirm, late-send prompt. */
function alerts(app) {
  return app.eval(() => ({
    confirm: document.querySelector(".confirm[role=alertdialog] .confirm-title")?.textContent ?? null,
    late: !!document.querySelector(".late[role=alertdialog]"),
    when: document.querySelector(".when[role=dialog]")?.getAttribute("aria-label") ?? null,
    splitTabs: [...document.querySelectorAll(".spl-tab .spl-name")].map((e) => e.textContent),
  }));
}
/** What the owner sees of the view: title, cursor, thread, rows' ids, dialogs, search, composer. */
const view = (s) => ({ title: s.title, cursor: s.cursor?.id ?? null, thread: s.thread?.id ?? null, dialogs: s.dialogs, rows: s.rows.slice(0, 12).map((r) => [r.id, r.checked, r.starred, r.unread]), composer: !!s.composer, split: s.split, search: s.search?.value ?? null });

/** "2 conversations selected" in the title bar (the shared probe's selectedCount misses the noun). */
const selectedCount = (app) => app.eval(() => Number((/(\d[\d,]*) conversations? selected/.exec(document.querySelector(".main-selected")?.textContent ?? "")?.[1] ?? "0").replace(/,/g, "")));

/** Wait until the cursor is on `index` (list context). */
const cursorAt = (app, index, what) => app.until((x) => x.cursor?.index === index && !x.thread, what ?? `cursor on row ${index}`);

/** Snooze `n` conversations from the top of the Inbox with H then ⌘N (preset N; default ⌘1).
 *  Plain digits type into the picker's time field, so presets are ⌘1–⌘N. */
async function snoozeTop(app, n, presets = []) {
  const snoozed = [];
  for (let i = 0; i < n; i++) {
    const s = await app.state();
    const row = s.cursor;
    await app.press("h");
    await waitFor(app, async () => (await alerts(app)).when, "snooze picker open");
    await app.press(`mod+${presets[i] ?? "1"}`);
    await app.until((x) => !x.dialogs.some((d) => /Snooze/.test(d ?? "")) && x.rows.length && !x.rows.some((r) => r.id === row.id), `row ${row.id} snoozed away`);
    snoozed.push(row);
  }
  return snoozed;
}
async function waitFor(app, fn, what, timeout = 4000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`Timed out after ${timeout} ms waiting for: ${what}`);
    await sleep(25);
  }
}
/** Two late scheduled sends answered "Keep scheduled" (Esc), so Scheduled has two rows. */
async function twoScheduled(app) {
  for (let i = 0; i < 2; i++) {
    await app.eval(() => window.__peregrineMock.lateSend());
    await waitFor(app, async () => (await alerts(app)).late, `late prompt ${i + 1}`);
    // Esc answers it only once it is armed (600 ms after it appeared).
    await waitFor(app, () => app.eval(() => !!document.querySelector(".late[data-armed]")), `late prompt ${i + 1} armed`);
    await app.blur();
    await app.press("escape");
    await waitFor(app, async () => !(await alerts(app)).late, `late prompt ${i + 1} answered`);
  }
}

// ── J / K / ↓ / ↑ ───────────────────────────────────────────────────────

test("J/↓ and K/↑ move the list cursor one row at a time, repeat, stop at the top, keep the row visible", { covers: ["nav.down@list", "nav.up@list"] }, async (app) => {
  let s = await app.state();
  assert.equal(s.title, "Inbox");
  assert.equal(s.cursor.index, 0);
  const ids = s.rows.map((r) => r.id);

  await app.press("k");
  await sleep(150);
  s = await app.state();
  assert.equal(s.cursor.index, 0, "K on the first row stays there");
  await app.press("up");
  await sleep(100);
  assert.equal((await app.state()).cursor.index, 0, "↑ on the first row stays there");

  await app.press("j");
  s = await cursorAt(app, 1);
  assert.equal(s.cursor.id, ids[1]);
  await app.press("down");
  s = await cursorAt(app, 2);
  assert.equal(s.cursor.id, ids[2]);
  await app.press("j", "j", "j", "down", "down");
  s = await cursorAt(app, 7, "five more presses: row 7");
  assert.equal(s.cursor.id, ids[7]);
  await app.press("up");
  await cursorAt(app, 6);
  await app.press("k", "k");
  s = await cursorAt(app, 4);
  assert.equal(s.cursor.id, ids[4]);
  // Only one row is the cursor.
  assert.equal(s.rows.filter((r) => r.selected).length, 1, "exactly one selected row");

  // The Inbox fixture has 20 rows: J on the last one stays there.
  for (let i = 0; i < 25; i++) await app.page.keyboard.press("j");
  s = await cursorAt(app, s.rows.length - 1, "last Inbox row after 25 more J");
  await app.press("j");
  await sleep(100);
  assert.equal((await app.state()).cursor.index, s.rows.length - 1, "J on the last row stays there");

  // Far down a long list (All mail): the cursor row stays on screen, rows load as it goes.
  await app.press("g a");
  await app.until((x) => x.title === "All mail" && x.rows.length, "All mail");
  for (let i = 0; i < 60; i++) await app.page.keyboard.press("j");
  s = await cursorAt(app, 60, "row 60 after 60 J (held-down J)");
  const inView = await app.eval(() => {
    const el = document.querySelector(".tl [role=option][aria-selected=true]");
    const list = document.querySelector(".tl");
    if (!el || !list) return false;
    const a = el.getBoundingClientRect();
    const b = list.getBoundingClientRect();
    return a.top >= b.top - 1 && a.bottom <= b.bottom + 1;
  });
  assert.ok(inView, "the cursor row is scrolled into view");
  assert.equal(s.title, "All mail");
  assert.equal(s.thread, null, "J/K never open anything");
});

test("Inside a conversation J/↓ open the next one and K/↑ the previous, repeatedly; Esc returns with the cursor there", { covers: ["nav.down@thread", "nav.up@thread", "nav.back@thread"] }, async (app) => {
  const ids = (await app.state()).rows.map((r) => r.id);
  await app.press("j");
  await cursorAt(app, 1);
  let s = await app.openThread();
  assert.equal(s.thread.id, ids[1]);

  await app.press("j");
  await app.until((x) => x.thread?.id === ids[2], "J: conversation 2");
  await app.press("down");
  await app.until((x) => x.thread?.id === ids[3], "↓: conversation 3");
  await app.press("j", "j");
  await app.until((x) => x.thread?.id === ids[5], "J J: conversation 5");
  await app.press("k");
  await app.until((x) => x.thread?.id === ids[4], "K: conversation 4");
  await app.press("up", "k", "k");
  await app.until((x) => x.thread?.id === ids[1], "↑ K K: conversation 1");
  await app.press("k");
  await app.until((x) => x.thread?.id === ids[0], "K: conversation 0");
  await app.press("k");
  await sleep(200);
  s = await app.state();
  assert.equal(s.thread?.id, ids[0], "K on the first conversation stays on it");

  await app.press("j", "j");
  await app.until((x) => x.thread?.id === ids[2], "back down to conversation 2");
  await app.press("escape");
  s = await app.until((x) => !x.thread && x.rows.length, "Esc: back to the list");
  assert.equal(s.cursor.id, ids[2], "the list cursor is on the conversation that was open");
  assert.equal(s.title, "Inbox");
});

test("J/K after async state settles: AI status loads late, Settings and the palette open and close, then J/K/Enter/Esc still drive the list and the conversation", { covers: ["nav.down@list", "nav.up@list", "nav.down@thread", "nav.up@thread", "thread.open@list", "nav.back@thread", "nav.back@settings", "nav.back@palette"], query: { aistatusdelay: "1200" } }, async (app) => {
  const ids = (await app.state()).rows.map((r) => r.id);
  // Open a conversation before the AI status lands, move around in it.
  await app.openThread();
  await app.press("j", "j");
  await app.until((x) => x.thread?.id === ids[2], "conversation 2");
  await sleep(1400); // AI status loads now (AiHost re-registers its handlers)
  await app.press("k");
  await app.until((x) => x.thread?.id === ids[1], "K after the AI status loaded");
  await app.press("j");
  await app.until((x) => x.thread?.id === ids[2], "J after the AI status loaded");

  // Settings over the conversation, closed with Esc: the conversation is still open and J works.
  await app.press("mod+,");
  await app.until((x) => x.dialogs.includes("Settings"), "settings open");
  await app.press("j"); // Settings' own nav key: must not move the conversation
  await sleep(150);
  assert.equal((await app.state()).thread?.id, ids[2], "J inside Settings did not change the conversation");
  await app.press("escape");
  await app.until((x) => !x.dialogs.includes("Settings"), "settings closed");
  await app.blur();
  let s = await app.state();
  assert.equal(s.thread?.id, ids[2], "Esc closed Settings, not the conversation");
  await app.press("j");
  await app.until((x) => x.thread?.id === ids[3], "J after Settings closed");

  // The palette, closed with Esc.
  await app.press("mod+k");
  await app.until((x) => x.dialogs.includes("Command palette"), "palette open");
  await app.press("escape");
  s = await app.until((x) => !x.dialogs.includes("Command palette"), "palette closed");
  assert.equal(s.thread?.id, ids[3], "Esc closed the palette, not the conversation");
  await app.press("k", "k", "k");
  await app.until((x) => x.thread?.id === ids[0], "K K K after the palette");
  await app.press("escape");
  s = await app.until((x) => !x.thread && x.rows.length, "list");
  assert.equal(s.cursor.id, ids[0]);
  await app.press("j", "j");
  await cursorAt(app, 2);
  await app.press("enter");
  await app.until((x) => x.thread?.id === ids[2], "Enter opens row 2");
});

test("Enter opens the cursor row; Enter inside a conversation does not open another one", { covers: ["thread.open@list"] }, async (app) => {
  const ids = (await app.state()).rows.map((r) => r.id);
  await app.press("j", "j", "j");
  await cursorAt(app, 3);
  await app.press("enter");
  let s = await app.until((x) => x.thread?.id === ids[3], "row 3 opens");
  assert.equal(s.rows.length, 0, "the list is hidden");
  assert.equal(s.thread.subject !== null, true);
  // Enter in a conversation is Reply all (compose group); it must not re-open or switch threads.
  await app.press("enter");
  s = await app.until((x) => x.composer || x.thread?.id !== ids[3], "Enter in a conversation did something");
  assert.equal(s.thread?.id, ids[3], "still the same conversation");
});

// ── selection ───────────────────────────────────────────────────────────

test("With rows checked, J/K move the cursor and keep the checks; Esc clears only the selection", { covers: ["nav.down@selection", "nav.up@selection", "nav.back@selection"] }, async (app) => {
  const ids = (await app.state()).rows.map((r) => r.id);
  await app.press("x");
  await app.until((x) => x.rows[0].checked, "row 0 checked");
  await app.press("j", "j", "x");
  let s = await app.until((x) => x.rows[2].checked && x.cursor.index === 2, "row 2 checked");
  assert.equal(await selectedCount(app), 2, "the title bar says 2 selected");
  await app.press("j", "down", "j");
  s = await cursorAt(app, 5);
  assert.ok(s.rows[0].checked && s.rows[2].checked, "checks survive J/↓");
  assert.equal(await selectedCount(app), 2);
  await app.press("k", "up");
  s = await cursorAt(app, 3);
  assert.ok(s.rows[0].checked && s.rows[2].checked, "checks survive K/↑");
  assert.deepEqual(s.rows.filter((r) => r.checked).map((r) => r.id), [ids[0], ids[2]]);

  await app.press("escape");
  s = await app.until((x) => !x.rows.some((r) => r.checked), "Esc unchecks every row");
  assert.equal(await selectedCount(app), 0);
  assert.equal(s.cursor.index, 3, "the cursor stays");
  assert.equal(s.title, "Inbox", "the view stays");
  assert.equal(s.thread, null);
  assert.deepEqual(s.rows.map((r) => r.id).slice(0, 10), ids.slice(0, 10), "nothing moved");
});

test("G I with rows checked switches to the Inbox and clears the selection", { covers: ["go.inbox@selection"] }, async (app) => {
  await app.press("g a");
  await app.until((x) => x.title === "All mail" && x.rows.length, "All mail");
  await app.press("x", "j", "x");
  await app.until((x) => x.rows[0].checked && x.rows[1].checked, "rows 0 and 1 checked");
  assert.equal(await selectedCount(app), 2);
  await app.press("g i");
  const s = await app.until((x) => x.title === "Inbox" && x.rows.length, "Inbox");
  assert.equal(await selectedCount(app), 0);
  assert.ok(!s.rows.some((r) => r.checked));
});

// ── Esc in the list ─────────────────────────────────────────────────────

test("Esc in a plain list does nothing", { covers: ["nav.back@list"] }, async (app) => {
  await app.press("j", "j");
  await cursorAt(app, 2);
  await app.unchanged(() => app.press("escape"), view, "the list after Esc");
  await app.unchanged(() => app.press("escape", "escape"), view, "the list after Esc Esc");
  const s = await app.state();
  assert.equal(s.toasts.length, 0, "no toast");
});

// ── G-sequences ─────────────────────────────────────────────────────────

test("Every G-sequence switches the view from the list (chord hint shows G while pending)", { covers: GO.map(([id]) => `${id}@list`) }, async (app) => {
  // Start away from the Inbox so G I has something to do.
  for (const [, keys, title] of [...GO.slice(1), GO[0]]) {
    // Press G alone first and look at the hint, then the second key.
    const [g, k] = keys.split(" ");
    await app.press(g);
    const s = await app.until((x) => x.chordHint, `chord hint after G (before ${keys})`);
    assert.match(s.chordHint, /^g$/i, "the hint shows G");
    await app.press(k);
    await app.until((x) => x.title === title && !x.chordHint, `${keys} → ${title}`);
    await sleep(60);
  }
});

test("G then a key after the 1.2 s sequence timeout does not switch the view", { covers: ["go.starred@list"] }, async (app) => {
  await app.press("g");
  await app.until((x) => x.chordHint, "pending G");
  await sleep(1400);
  // "s" on its own is Star: the view must not change (the star toggles instead).
  const before = await app.state();
  await app.press("s");
  const s = await app.until((x) => x.rows[0].starred !== before.rows[0].starred, "S alone stars");
  assert.equal(s.title, "Inbox", "no view switch after the timeout");
});

test("G then a non-continuation key: the key runs on its own, no view switch", { covers: ["go.inbox@list"] }, async (app) => {
  await app.press("g", "j");
  let s = await cursorAt(app, 1, "J after G moves the cursor");
  assert.equal(s.title, "Inbox");
  assert.equal(s.chordHint, null);
  await app.press("g", "g", "s");
  s = await app.until((x) => x.title === "Starred", "G G S still reaches Starred");
});

test("Every G-sequence closes an open conversation and switches the view", { covers: GO.map(([id]) => `${id}@thread`), timeout: 40_000 }, async (app) => {
  for (const [, keys, title] of GO) {
    // Open a conversation from a view that is not the target.
    const from = title === "All mail" ? ["g i", "Inbox"] : ["g a", "All mail"];
    await app.press(from[0]);
    await app.until((x) => x.title === from[1] && x.rows.length, from[1]);
    await app.press("j");
    await cursorAt(app, 1);
    await app.openThread();
    await app.press("j");
    await app.until((x) => x.thread && x.cursor === null, "conversation open");
    await app.press(keys);
    const s = await app.until((x) => !x.thread && x.title === title, `${keys} from a conversation → ${title}`);
    assert.equal(s.composer, null);
  }
});

test("G I / G S / G H / G O work after async loads, modals, and J/K in a conversation (registration order)", { covers: ["go.inbox@thread", "go.starred@thread", "go.snoozed@thread", "go.scheduled@thread"], query: { aistatusdelay: "1000" } }, async (app) => {
  await app.openThread();
  await app.press("j", "j", "k");
  await sleep(1200); // AI status arrives
  await app.press("shift+s");
  await app.until((x) => x.summary, "summary card");
  await app.press("escape");
  await app.until((x) => !x.summary && x.thread, "card closed, conversation open");
  await app.press("?");
  await app.until((x) => x.dialogs.includes("Keyboard shortcuts"), "sheet");
  await app.press("escape");
  await app.until((x) => !x.dialogs.length, "sheet closed");
  await app.press("mod+,");
  await app.until((x) => x.dialogs.includes("Settings"), "settings");
  await app.press("escape");
  await app.until((x) => !x.dialogs.length, "settings closed");
  await app.blur();
  await app.press("j", "k", "j");
  await app.press("g s");
  await app.until((x) => x.title === "Starred" && !x.thread, "G S");
  await app.press("g a");
  await app.until((x) => x.title === "All mail" && x.rows.length, "G A");
  await app.openThread();
  await app.press("g i");
  await app.until((x) => x.title === "Inbox" && !x.thread, "G I from a conversation");
  await app.openThread();
  await app.press("g h");
  await app.until((x) => x.title === "Reminders" && !x.thread, "G H from a conversation");
  await app.press("g i");
  await app.until((x) => x.title === "Inbox" && x.rows.length, "Inbox");
  await app.openThread();
  await app.press("g o");
  await app.until((x) => x.title === "Scheduled" && !x.thread, "G O from a conversation");
});

// ── search ──────────────────────────────────────────────────────────────

/** "/" "the" Enter: results listed, focus out of the field. */
async function searchFor(app, text = "the") {
  await app.press("/");
  await app.until((x) => x.search?.focused, "search field focused");
  await app.type(text);
  await app.press("enter");
  return app.until((x) => x.search && !x.search.focused && x.rows.length > 3, "results listed, focus out of the field", 6000);
}

test("Search results: J/K move the cursor, Enter opens a result, Esc goes back to the results, Esc again restores the view and cursor", { covers: ["nav.down@search", "nav.up@search", "thread.open@search", "nav.back@search", "nav.back@thread"] }, async (app) => {
  await app.press("j", "j", "j");
  await cursorAt(app, 3);
  const before = await app.state();
  let s = await searchFor(app);
  assert.equal(s.search.value, "the");
  assert.equal(s.cursor?.index, 0, "results start at the top");
  const ids = s.rows.map((r) => r.id);
  await app.press("j", "down", "j");
  s = await app.until((x) => x.cursor?.index === 3, "cursor on result 3");
  await app.press("k");
  s = await app.until((x) => x.cursor?.index === 2, "K: result 2");
  assert.equal(s.cursor.id, ids[2]);
  await app.press("enter");
  s = await app.until((x) => x.thread?.id === ids[2], "Enter opens result 2");
  await app.press("j");
  await app.until((x) => x.thread?.id === ids[3], "J inside: the next result");
  await app.press("escape");
  s = await app.until((x) => !x.thread && x.search, "Esc: back to the results");
  assert.equal(s.search.value, "the", "the query is kept");
  assert.equal(s.cursor.id, ids[3]);
  await app.press("escape");
  s = await app.until((x) => !x.search && x.title === "Inbox", "Esc: search closed");
  assert.equal(s.cursor.id, before.cursor.id, "the cursor is back where search was opened");
  assert.equal(s.cursor.index, 3);
});

test("Opening a search result remembers the query: / again lists it under Recent searches", { covers: ["thread.open@search"] }, async (app) => {
  await searchFor(app, "offer");
  await app.press("enter");
  await app.until((x) => x.thread, "result open");
  await app.press("escape", "escape");
  await app.until((x) => !x.search && !x.thread && x.title === "Inbox", "search closed");
  await app.press("/");
  await app.until((x) => x.search?.focused, "search field");
  await sleep(400);
  const pop = await app.eval(() => ({ head: document.querySelector(".sb-pop-head")?.textContent ?? null, recent: [...document.querySelectorAll(".sb-pop .sb-q")].map((e) => e.textContent) }));
  assert.ok(pop.recent.includes("offer"), `"offer" listed under Recent searches when search opens again (popup: ${JSON.stringify(pop)})`);
});

test("G I from search results closes search and shows the Inbox", { covers: ["go.inbox@search"] }, async (app) => {
  await app.press("g a");
  await app.until((x) => x.title === "All mail", "All mail");
  await searchFor(app);
  await app.press("g i");
  const s = await app.until((x) => !x.search && x.title === "Inbox" && x.rows.length, "Inbox");
  assert.equal(s.thread, null);
});

test("Typing in the search field: J, K, Enter-less letters, G I, Tab never fire shortcuts; Esc dismisses suggestions, then leaves", { covers: ["nav.down@typing", "nav.up@typing", "thread.open@typing", "go.inbox@typing", "go.starred@typing", "go.sent@typing", "go.drafts@typing", "go.all@typing", "go.trash@typing", "go.spam@typing", "go.snoozed@typing", "go.scheduled@typing", "nav.back@typing"] }, async (app) => {
  await app.press("j");
  await cursorAt(app, 1);
  await app.press("/");
  await app.until((x) => x.search?.focused, "search field focused");
  await app.type("jk");
  await app.press("g i", "g s", "g t", "g d", "g a", "g #", "g !", "g h", "g o");
  let s = await app.state();
  assert.equal(s.search.value, "jkgigsgtgdgag#g!ghgo", "every key went into the field");
  assert.ok(s.search.focused);
  assert.equal(s.title, null, "still searching (no G-sequence switched the view)");
  assert.equal(s.thread, null);
  assert.equal(s.chordHint, null, "no pending sequence");
  // Esc: first dismisses suggestions (if any are showing), then leaves search.
  for (let i = 0; i < 3 && (await app.state()).search; i++) await app.press("escape");
  s = await app.until((x) => !x.search && x.title === "Inbox", "search left");
  assert.equal(s.cursor.index, 1, "cursor back on row 1");
});

test("Typing in the palette: J, K, G I and Enter-less keys go to the input; nothing changes underneath", { covers: ["go.inbox@palette", "nav.back@palette"] }, async (app) => {
  await app.press("g a");
  await app.until((x) => x.title === "All mail" && x.rows.length, "All mail");
  await app.press("j");
  const before = await cursorAt(app, 1);
  await app.press("mod+k");
  await app.until((x) => x.dialogs.includes("Command palette") && x.focus?.editable, "palette input focused");
  await app.press("g i", "j", "k");
  const value = await app.eval(() => document.activeElement?.value);
  assert.equal(value, "gijk");
  let s = await app.state();
  assert.equal(s.title, "All mail", "G I typed into the palette did not switch the view");
  assert.equal(s.cursor.id, before.cursor.id);
  await app.press("escape");
  s = await app.until((x) => !x.dialogs.length, "palette closed");
  assert.equal(s.title, "All mail");
  assert.equal(s.cursor.id, before.cursor.id);
});

test("In a Settings text field Esc undoes an edit, then leaves the field, then closes Settings; J/K/Enter/G I in a field change nothing", { covers: ["nav.back@typing", "nav.back@settings", "nav.down@typing", "thread.open@typing"] }, async (app) => {
  const before = await app.state();
  await app.press("mod+,");
  await app.until((x) => x.dialogs.includes("Settings"), "settings");
  // Find any text field in a section (Compose has Undo send; Shortcuts its find box). Not the
  // Settings search: Esc there clears what was typed first (its own case).
  let ok = false;
  for (const sec of ["Compose", "Shortcuts"]) {
    await app.click(`.set-nav-item:has-text("${sec}")`).catch(() => {});
    ok = await app.eval(() => {
      const el = [...document.querySelectorAll(".set-sheet .set-main input[type=text], .set-sheet .set-main input:not([type]), .set-sheet .set-main input[type=search], .set-sheet .set-main textarea")].find((e) => e.getClientRects().length && !e.disabled && !e.readOnly);
      if (!el) return false;
      el.focus();
      return true;
    });
    if (ok) break;
  }
  assert.ok(ok, "Settings has a text field to type in");
  await app.press("j", "k", "g i");
  let s = await app.state();
  assert.ok(s.focus?.editable, "still in the field");
  assert.ok(s.dialogs.includes("Settings"));
  // What was typed is an edit: the first Esc puts the stored value back, the next leaves the field.
  await app.press("escape");
  s = await app.state();
  assert.ok(s.focus?.editable && s.dialogs.includes("Settings"), "the first Esc undid the edit and stayed in the field");
  await app.press("escape");
  s = await app.until((x) => !x.focus?.editable, "the next Esc leaves the field");
  assert.ok(s.dialogs.includes("Settings"), "Settings still open after leaving the field");
  await app.press("escape");
  s = await app.until((x) => !x.dialogs.includes("Settings"), "second Esc closes Settings");
  assert.equal(s.cursor.id, before.cursor.id, "the list underneath did not move");
  assert.equal(s.title, "Inbox");
  assert.equal(s.thread, null);
});

// ── modal layers: J/K/Enter/G-sequences inert, Esc closes the top one ───

test("Shortcut sheet: J, K, ↓, Enter, G I, Tab do nothing underneath (even with focus off the filter); Esc closes it", { covers: ["nav.down@sheet", "nav.up@sheet", "thread.open@sheet", "nav.back@sheet", ...GO.map(([id]) => `${id}@sheet`), "split.next@sheet", "split.prev@sheet"], query: { splits: null } }, async (app) => {
  let s = await app.until((x) => x.split, "split tabs");
  await app.press("j");
  const before = await cursorAt(app, 1);
  await app.press("?");
  await app.until((x) => x.dialogs.includes("Keyboard shortcuts"), "sheet open");
  // Move focus off the filter (a click on the sheet's heading).
  await app.click(".sks-title");
  const pick = (x) => ({ title: x.title, cursor: x.cursor?.id, thread: x.thread?.id ?? null, split: x.split, dialogs: x.dialogs });
  await app.unchanged(() => app.press("j", "k", "down", "enter", "tab", "shift+tab", ...GO.map(([, k]) => k)), pick, "the view behind the sheet");
  s = await app.state();
  assert.equal(s.cursor.id, before.cursor.id);
  await app.press("escape");
  s = await app.until((x) => !x.dialogs.length, "sheet closed");
  assert.equal(s.cursor.id, before.cursor.id);
  assert.equal(s.split, before.split);
  // The list keys are back.
  await app.press("j");
  await cursorAt(app, 2, "J works after the sheet closed");
});

test("Settings: J/K/↓/Enter/Tab do not move the list or open anything; Esc closes Settings", { covers: ["nav.down@settings", "nav.up@settings", "thread.open@settings", "nav.back@settings", "split.next@settings", "split.prev@settings"], query: { splits: null } }, async (app) => {
  await app.until((x) => x.split, "split tabs");
  await app.press("j");
  const before = await cursorAt(app, 1);
  await app.press("mod+,");
  await app.until((x) => x.dialogs.includes("Settings"), "settings");
  const pick = (x) => ({ title: x.title, cursor: x.cursor?.id, thread: x.thread?.id ?? null, split: x.split, composer: !!x.composer });
  await app.unchanged(() => app.press("j", "j", "k", "down", "enter", "tab", "shift+tab"), pick, "the list behind Settings");
  await app.press("escape");
  // Enter on a nav button may have opened a sub-view; Esc until Settings is gone.
  for (let i = 0; i < 3 && (await app.state()).dialogs.includes("Settings"); i++) await app.press("escape");
  const s = await app.until((x) => !x.dialogs.includes("Settings"), "settings closed");
  assert.equal(s.cursor.id, before.cursor.id);
  assert.equal(s.split, before.split);
  await app.blur();
  await app.press("j");
  await cursorAt(app, 2, "J works after Settings closed");
});

test("G-sequences pressed over Settings, and over the late-send prompt, must not switch the view underneath", { covers: GO.map(([id]) => `${id}@settings`) }, async (app) => {
  const switched = [];
  // G I over Settings, from Starred (G I from the Inbox could not show a switch).
  await app.press("g s");
  await app.until((x) => x.title === "Starred", "Starred");
  await app.press("mod+,");
  await app.until((x) => x.dialogs.includes("Settings"), "settings");
  await app.press("g i");
  await sleep(150);
  for (let i = 0; i < 3 && (await app.state()).dialogs.includes("Settings"); i++) await app.press("escape");
  await app.until((x) => !x.dialogs.includes("Settings"), "settings closed");
  if ((await app.state()).title !== "Starred") switched.push(`g i → ${(await app.state()).title}`);
  await app.blur();
  await app.press("g i");
  await app.until((x) => x.title === "Inbox" && x.rows.length, "back to the Inbox");
  for (const [, keys, title] of GO.slice(1)) {
    await app.press("mod+,");
    await app.until((x) => x.dialogs.includes("Settings"), "settings");
    await app.press(keys);
    await sleep(150);
    for (let i = 0; i < 3 && (await app.state()).dialogs.includes("Settings"); i++) await app.press("escape");
    await app.until((x) => !x.dialogs.includes("Settings"), "settings closed");
    const s = await app.state();
    if (s.title !== "Inbox") switched.push(`${keys} → ${s.title}`);
    await app.blur();
    await app.press("g i");
    await app.until((x) => x.title === "Inbox" && x.rows.length, "back to the Inbox");
  }
  // The late-send prompt (focus on the dialog itself, not a field).
  await app.eval(() => window.__peregrineMock.lateSend());
  await waitFor(app, async () => (await alerts(app)).late, "late prompt");
  const c0 = (await app.state()).cursor.id;
  await app.press("g s", "j");
  await sleep(150);
  const s = await app.state();
  const late = [];
  if (s.title !== "Inbox") late.push(`G S → ${s.title}`);
  if (s.cursor?.id !== c0) late.push("J moved the list cursor");
  assert.deepEqual({ overSettings: switched, overLatePrompt: late }, { overSettings: [], overLatePrompt: [] }, "keys pressed over a modal reached the view behind it");
});

test("Move picker: J/K/↓/↑/Enter-less keys and Tab stay in the picker; Esc closes it and nothing moved", { covers: ["nav.down@move-picker", "nav.up@move-picker", "nav.back@move-picker", "split.next@move-picker", "split.prev@move-picker"], query: { splits: null } }, async (app) => {
  await app.until((x) => x.split, "split tabs");
  await app.press("j");
  const before = await cursorAt(app, 1);
  await app.press("l");
  await app.until((x) => x.dialogs.includes("Move or label"), "move picker");
  const pick = (x) => ({ title: x.title, cursor: x.cursor?.id, thread: x.thread?.id ?? null, split: x.split, rows: x.rows.slice(0, 8).map((r) => r.id) });
  await app.unchanged(() => app.press("j", "k", "down", "down", "up", "tab", "shift+tab"), pick, "the list behind the move picker");
  await app.press("escape");
  for (let i = 0; i < 2 && (await app.state()).dialogs.includes("Move or label"); i++) await app.press("escape");
  const s = await app.until((x) => !x.dialogs.includes("Move or label"), "picker closed");
  assert.deepEqual(s.rows.slice(0, 8).map((r) => r.id), before.rows.slice(0, 8).map((r) => r.id), "nothing was moved");
  assert.equal(s.cursor.id, before.cursor.id);
  assert.ok(!s.toasts.some((t) => /Moved|label/i.test(t)), `no move toast (${JSON.stringify(s.toasts)})`);
});

test("Snooze picker: J/K/↓/↑/Tab stay in the picker; Esc closes it and nothing is snoozed", { covers: ["nav.down@when-picker", "nav.up@when-picker", "nav.back@when-picker", "split.next@when-picker", "split.prev@when-picker"], query: { splits: null } }, async (app) => {
  await app.until((x) => x.split, "split tabs");
  await app.press("j");
  const before = await cursorAt(app, 1);
  await app.press("h");
  await waitFor(app, async () => (await alerts(app)).when, "snooze picker");
  const pick = (x) => ({ title: x.title, cursor: x.cursor?.id, thread: x.thread?.id ?? null, split: x.split, rows: x.rows.slice(0, 8).map((r) => r.id) });
  await app.unchanged(() => app.press("j", "k", "down", "down", "up", "tab", "shift+tab"), pick, "the list behind the snooze picker");
  await app.press("escape");
  await waitFor(app, async () => !(await alerts(app)).when, "picker closed");
  const s = await app.state();
  assert.deepEqual(s.rows.slice(0, 8).map((r) => r.id), before.rows.slice(0, 8).map((r) => r.id), "nothing was snoozed");
  assert.equal(s.cursor.id, before.cursor.id);
  await app.press("g h");
  await app.until((x) => x.title === "Reminders", "Snoozed");
  await waitFor(app, async () => (await app.eval(() => document.body.textContent.includes("Nothing snoozed, no reminders."))), "Snoozed is empty");
});

test("Composer: J, K, Enter, G-sequences, Tab never reach the list or switch views (focus in a field or on a button); Esc closes it keeping the draft", { covers: ["nav.down@composer", "nav.up@composer", "nav.back@composer", ...GO.map(([id]) => `${id}@composer`), "split.next@composer", "split.prev@composer"], query: { splits: null } }, async (app) => {
  await app.until((x) => x.split, "split tabs");
  await app.press("j");
  const before = await cursorAt(app, 1);
  await app.press("c");
  let s = await app.until((x) => x.composer?.focused, "composer open with focus");
  const pick = (x) => ({ title: x.title, cursor: x.cursor?.id, thread: x.thread?.id ?? null, split: x.split, composer: x.composer?.title });
  // In a field.
  await app.unchanged(() => app.press("j", "k", "g i", "g s", "g t", "g d", "g a", "g #", "g !", "g h", "g o"), pick, "views behind the composer (keys typed in a field)");
  // On a non-text element inside the composer (the composer's own scope must stop them).
  await app.eval(() => document.querySelector("section.composer .cmp-x")?.focus());
  s = await app.state();
  assert.ok(s.composer.focused && !s.focus?.editable, "focus on a composer button");
  await app.unchanged(() => app.press("j", "k", "down", "g s", "g o", "g h"), pick, "views behind the composer (focus on a button)");
  // Tab with splits on must not switch splits (it moves focus).
  await app.eval(() => document.querySelector("section.composer input, section.composer [contenteditable=true]")?.focus());
  await app.unchanged(() => app.press("tab", "shift+tab"), (x) => x.split, "split behind the composer");
  // Make it a real draft, then Esc.
  await app.eval(() => document.querySelector("section.composer [contenteditable=true]")?.focus());
  await app.type("Hello there");
  await app.press("escape");
  s = await app.until((x) => !x.composer, "Esc closes the composer");
  await sleep(300);
  s = await app.state();
  assert.ok(!s.toasts.some((t) => /discard/i.test(t)), `the draft is kept, not discarded (toasts: ${JSON.stringify(s.toasts)})`);
  assert.equal(s.cursor.id, before.cursor.id);
  assert.equal(s.title, "Inbox");
});

test("AI bar in the composer: Esc closes the bar first, the composer stays; the next Esc closes the composer", { covers: ["nav.back@ai-bar", "nav.back@composer"] }, async (app) => {
  await app.press("c");
  await app.until((x) => x.composer?.focused, "composer");
  await app.eval(() => document.querySelector("section.composer [contenteditable=true]")?.focus());
  await app.press("mod+j");
  let s = await app.until((x) => x.aiBar, "AI bar open");
  await app.press("escape");
  s = await app.until((x) => !x.aiBar, "Esc closes the AI bar");
  assert.ok(s.composer, "the composer stays");
  await app.press("escape");
  await app.until((x) => !x.composer, "next Esc closes the composer");
});

test("Summary card: Esc closes the card first after moving between conversations; the next Esc closes the conversation", { covers: ["nav.back@ai-summary", "nav.back@thread"] }, async (app) => {
  const ids = (await app.state()).rows.map((r) => r.id);
  await app.openThread();
  await app.press("j", "j", "k");
  await app.until((x) => x.thread?.id === ids[1], "conversation 1");
  await app.press("shift+s");
  await app.until((x) => x.summary, "summary card");
  await app.press("escape");
  let s = await app.until((x) => !x.summary, "card closed");
  assert.equal(s.thread?.id, ids[1], "the conversation stays open");
  await app.press("escape");
  s = await app.until((x) => !x.thread && x.rows.length, "conversation closed");
  assert.equal(s.cursor.id, ids[1]);
});

test("Ask your inbox: J/K/Tab inert behind it; Esc closes it", { covers: ["nav.back@ai-ask", "split.next@ai-ask", "split.prev@ai-ask"], query: { splits: null } }, async (app) => {
  await app.until((x) => x.split, "split tabs");
  await app.press("j");
  const before = await cursorAt(app, 1);
  await app.press("shift+a");
  await app.until((x) => x.dialogs.includes("Ask your inbox"), "Ask open");
  await app.unchanged(() => app.press("tab", "shift+tab", "j", "k"), (x) => ({ split: x.split, cursor: x.cursor?.id, title: x.title }), "the view behind Ask");
  await app.press("escape");
  for (let i = 0; i < 2 && (await app.state()).dialogs.includes("Ask your inbox"); i++) await app.press("escape");
  const s = await app.until((x) => !x.dialogs.includes("Ask your inbox"), "Ask closed");
  assert.equal(s.cursor.id, before.cursor.id);
  assert.equal(s.split, before.split);
});

test("Edit splits (from the palette): Tab stays in the editor; Esc closes it without saving", { covers: ["nav.back@split-editor", "split.next@split-editor", "split.prev@split-editor"], query: { splits: null } }, async (app) => {
  const s0 = await app.until((x) => x.split, "split tabs");
  const tabs0 = (await alerts(app)).splitTabs;
  await app.press("mod+k");
  await app.until((x) => x.dialogs.includes("Command palette") && x.focus?.editable, "palette");
  await app.type("Edit splits");
  await app.press("enter");
  await app.until((x) => x.dialogs.includes("Edit splits"), "split editor open");
  await app.unchanged(() => app.press("tab", "tab", "shift+tab"), (x) => x.split, "the active split behind the editor");
  // Type into whatever field has focus, so a save would show.
  await app.type("zz");
  await app.press("escape");
  for (let i = 0; i < 2 && (await app.state()).dialogs.includes("Edit splits"); i++) await app.press("escape");
  const s = await app.until((x) => !x.dialogs.includes("Edit splits"), "editor closed");
  assert.equal(s.split, s0.split);
  assert.deepEqual((await alerts(app)).splitTabs, tabs0, "no split was changed");
});

test("Unsubscribe confirm: Esc closes the dialog, nothing is sent, the conversation stays open", { covers: ["nav.back@confirm-dialog"], timeout: 30_000 }, async (app) => {
  // A row from a sender whose unsubscribe asks first (web page / email): Gridline CI, Cartwheel, Fieldnotes.
  let s = await app.state();
  for (let i = 0; i < 200 && !/Gridline CI|Cartwheel Calendar|Fieldnotes/.test(s.cursor?.from ?? ""); i++) {
    await app.page.keyboard.press("j");
    if (i % 5 === 4) s = await app.state();
    else s = await app.state();
  }
  assert.match(s.cursor?.from ?? "", /Gridline CI|Cartwheel Calendar|Fieldnotes/, "found a sender with a confirmed unsubscribe in the first 200 rows");
  s = await app.openThread();
  const tid = s.thread.id;
  await app.until((x) => x.thread && true, "open");
  await app.page.waitForSelector("article.tv .unsub-btn", { timeout: 5000 });
  await app.press("shift+u");
  await waitFor(app, async () => (await alerts(app)).confirm, "confirm dialog");
  await app.press("escape");
  await waitFor(app, async () => !(await alerts(app)).confirm, "dialog closed");
  await sleep(300);
  s = await app.state();
  assert.equal(s.thread?.id, tid, "the conversation is still open");
  assert.equal(s.composer, null, "no unsubscribe email was started");
  assert.ok(!s.toasts.some((t) => /unsubscrib/i.test(t)), `nothing sent (toasts: ${JSON.stringify(s.toasts)})`);
});

test("Late-send prompt: Esc keeps the send scheduled (it waits in Scheduled)", { covers: ["nav.back@late-prompt", "go.scheduled@list"] }, async (app) => {
  await app.eval(() => window.__peregrineMock.lateSend());
  await waitFor(app, async () => (await alerts(app)).late, "late prompt");
  // Esc answers it only once it is armed (600 ms after it appeared).
  await waitFor(app, () => app.eval(() => !!document.querySelector(".late[data-armed]")), "late prompt armed");
  await app.blur();
  await app.press("escape");
  await waitFor(app, async () => !(await alerts(app)).late, "prompt answered");
  let s = await app.state();
  assert.equal(s.composer, null, "Esc did not edit");
  await app.press("g o");
  await app.until((x) => x.title === "Scheduled", "Scheduled");
  const l = await waitFor(app, async () => {
    const v = await ownList(app, "scheduled");
    return v.count ? v : null;
  }, "scheduled rows");
  assert.ok(l.subjects.includes("Board pack — final numbers"), `the late send is still in Scheduled (${JSON.stringify(l.subjects)})`);
});

// ── Snoozed and Scheduled (their own list keys) ─────────────────────────

test("Snoozed: J/K move its own cursor, Enter opens the snoozed conversation, G I / G O leave it", { covers: ["nav.down@snoozed", "nav.up@snoozed", "thread.open@snoozed", "go.inbox@snoozed", "go.scheduled@snoozed", "go.snoozed@list"], query: { reject: "0" }, timeout: 30_000 }, async (app) => {
  const snoozed = await snoozeTop(app, 3);
  // Move around the Inbox first, open and close a conversation (registration order).
  await app.press("j", "j");
  await app.openThread();
  await app.press("escape");
  await app.until((x) => !x.thread, "list");
  await app.press("g h");
  await app.until((x) => x.title === "Reminders", "Snoozed");
  let l = await waitFor(app, async () => {
    const v = await ownList(app, "snoozed");
    return v.count === 3 && v.subjects.every((x) => x && x !== "Loading…") ? v : null;
  }, "3 snoozed rows");
  assert.equal(l.active, 0);
  for (const r of snoozed) assert.ok(l.subjects.includes(r.subject), `${r.subject} is in Snoozed (${JSON.stringify(l.subjects)})`);
  await app.press("j");
  l = await waitFor(app, async () => ((await ownList(app, "snoozed")).active === 1 ? ownList(app, "snoozed") : null), "J: row 1");
  await app.press("down");
  l = await waitFor(app, async () => ((await ownList(app, "snoozed")).active === 2 ? ownList(app, "snoozed") : null), "↓: row 2");
  await app.press("j");
  await sleep(100);
  assert.equal((await ownList(app, "snoozed")).active, 2, "J on the last row stays");
  await app.press("k");
  l = await waitFor(app, async () => ((await ownList(app, "snoozed")).active === 1 ? ownList(app, "snoozed") : null), "K: row 1");
  await app.press("up", "up");
  l = await waitFor(app, async () => ((await ownList(app, "snoozed")).active === 0 ? ownList(app, "snoozed") : null), "↑ ↑: row 0");
  await app.press("j");
  l = await waitFor(app, async () => ((await ownList(app, "snoozed")).active === 1 ? ownList(app, "snoozed") : null), "J: row 1");
  await app.press("enter");
  let s = await app.until((x) => x.thread, "Enter opens it");
  assert.equal(s.thread.subject, l.subject, "the snoozed conversation under the cursor opened");
  await app.press("escape");
  await app.until((x) => !x.thread && x.title === "Reminders", "back to Snoozed");
  await app.press("g o");
  await app.until((x) => x.title === "Scheduled", "G O from Snoozed");
  await app.press("g h");
  await app.until((x) => x.title === "Reminders", "G H from Scheduled");
  await app.press("g i");
  s = await app.until((x) => x.title === "Inbox" && x.rows.length, "G I from Snoozed");
  assert.ok(!s.rows.some((r) => snoozed.some((z) => z.id === r.id)), "the snoozed rows are not in the Inbox");
  // The Inbox list keys are back.
  await app.press("j");
  await cursorAt(app, 1, "J in the Inbox after Snoozed");
});

test("A conversation opened from Snoozed: J/K step through the Snoozed list (not the Inbox rows), Esc goes back to Snoozed on that row", { covers: ["nav.down@snoozed-thread", "nav.up@snoozed-thread"], timeout: 30_000 }, async (app) => {
  // Different times, so Snoozed's order (soonest first) is not the Inbox's (newest first).
  const snoozed = await snoozeTop(app, 3, ["3", "1", "2"]);
  await app.press("g h");
  await app.until((x) => x.title === "Reminders", "Snoozed");
  const l = await waitFor(app, async () => {
    const v = await ownList(app, "snoozed");
    return v.count === 3 && v.subjects.every((x) => x && x !== "Loading…") ? v : null;
  }, "3 snoozed rows");
  assert.deepEqual(l.subjects, [snoozed[1].subject, snoozed[2].subject, snoozed[0].subject], "Snoozed is soonest first");
  await app.press("enter");
  let s = await app.until((x) => x.thread?.subject === l.subjects[0], "row 0 opens");
  await app.press("j");
  s = await app.until((x) => x.thread?.subject === l.subjects[1], `J opens Snoozed row 1 (${l.subjects[1]})`);
  await app.press("down");
  s = await app.until((x) => x.thread?.subject === l.subjects[2], `↓ opens Snoozed row 2 (${l.subjects[2]})`);
  await app.press("j");
  await sleep(200);
  assert.equal((await app.state()).thread?.subject, l.subjects[2], "J on the last snoozed row stays");
  await app.press("k");
  s = await app.until((x) => x.thread?.subject === l.subjects[1], "K back to Snoozed row 1");
  await app.press("escape");
  await app.until((x) => !x.thread && x.title === "Reminders", "Esc: back to Snoozed");
  assert.equal((await ownList(app, "snoozed")).active, 1, "the Snoozed cursor is on the row last open");
  await app.press("k");
  await waitFor(app, async () => (await ownList(app, "snoozed")).active === 0, "K in Snoozed after the conversation");
});

test("Scheduled: J/K move its own cursor, Enter opens the send in the composer, G H / G I leave it", { covers: ["nav.down@scheduled", "nav.up@scheduled", "thread.open@scheduled", "go.snoozed@scheduled", "go.inbox@scheduled", "go.scheduled@list"] }, async (app) => {
  await twoScheduled(app);
  await app.press("g o");
  await app.until((x) => x.title === "Scheduled", "Scheduled");
  let l = await waitFor(app, async () => {
    const v = await ownList(app, "scheduled");
    return v.count >= 2 ? v : null;
  }, "2 scheduled rows");
  assert.equal(l.active, 0);
  const listCursor = (await app.state()).cursor;
  assert.equal(listCursor, null, "the Inbox list is replaced");
  await app.press("j");
  l = await waitFor(app, async () => ((await ownList(app, "scheduled")).active === 1 ? ownList(app, "scheduled") : null), "J: row 1");
  await app.press("j");
  await sleep(100);
  assert.equal((await ownList(app, "scheduled")).active, Math.min(2, l.count - 1), "J at the end stays on the last row");
  await app.press("k", "k", "k");
  l = await waitFor(app, async () => ((await ownList(app, "scheduled")).active === 0 ? ownList(app, "scheduled") : null), "K: row 0");
  await app.press("down");
  l = await waitFor(app, async () => ((await ownList(app, "scheduled")).active === 1 ? ownList(app, "scheduled") : null), "↓: row 1");
  await app.press("up");
  await waitFor(app, async () => (await ownList(app, "scheduled")).active === 0, "↑: row 0");
  await app.press("g h");
  await app.until((x) => x.title === "Reminders", "G H from Scheduled");
  await app.press("g o");
  await app.until((x) => x.title === "Scheduled", "G O again");
  await waitFor(app, async () => (await ownList(app, "scheduled")).count >= 2, "rows");
  await app.press("j");
  l = await waitFor(app, async () => ((await ownList(app, "scheduled")).active === 1 ? ownList(app, "scheduled") : null), "J: row 1");
  // Space (thread.open's other key) is inert here: a look must never un-schedule a send.
  await app.press("space");
  await sleep(300);
  assert.equal((await app.state()).composer, null, "Space did not open the send for editing");
  assert.equal((await ownList(app, "scheduled")).count, l.count, "Space left every send scheduled");
  await app.press("enter");
  let s = await app.until((x) => x.composer, "Enter opens the send in the composer");
  assert.equal(s.thread, null);
  await app.eval(() => document.activeElement?.blur());
  await app.eval(() => document.querySelector("section.composer .cmp-x")?.click());
  s = await app.until((x) => !x.composer, "composer closed");
  await app.press("g i");
  s = await app.until((x) => x.title === "Inbox" && x.rows.length, "G I from Scheduled");
  await app.press("j");
  await cursorAt(app, 1, "J in the Inbox after Scheduled");
});

// ── Drafts ──────────────────────────────────────────────────────────────

test("Drafts: Enter on a draft resumes it in the composer (or opens the conversation if it has no draft)", { covers: ["thread.open@drafts", "go.drafts@list"] }, async (app) => {
  await app.press("g d");
  let s = await app.until((x) => x.title === "Drafts" && x.rows.length, "Drafts with rows");
  const row = s.cursor;
  await app.press("enter");
  s = await app.until((x) => x.composer || x.thread, "Enter did something");
  if (s.thread) assert.equal(s.thread.id, row.id, "the draft's conversation opened");
  else assert.ok(s.composer, "the draft resumed in the composer");
  assert.ok(s.composer, `a draft row resumes in the composer (CMP-7); got ${s.thread ? `the conversation ${s.thread.id}` : "nothing"}`);
});

// ── splits: Tab / ⇧Tab ──────────────────────────────────────────────────

test("Split inbox: Tab/⇧Tab cycle the split tabs and wrap; J/K/Enter work inside a split", { covers: ["split.next@split", "split.prev@split", "nav.down@split", "nav.up@split", "thread.open@split"], query: { splits: null } }, async (app) => {
  let s = await app.until((x) => x.split && x.rows.length, "a split with rows");
  const tabs = await waitFor(app, async () => {
    const t = (await alerts(app)).splitTabs;
    return t.length >= 2 ? t : null;
  }, "≥2 split tabs");
  const first = s.split;
  const i0 = tabs.indexOf(first);
  assert.ok(i0 >= 0, `active split ${first} among tabs ${JSON.stringify(tabs)}`);
  const at = (k) => tabs[(i0 + k + tabs.length * 4) % tabs.length];
  await app.press("tab");
  s = await app.until((x) => x.split === at(1), `Tab → ${at(1)}`);
  await app.press("tab");
  s = await app.until((x) => x.split === at(2), `Tab → ${at(2)}`);
  await app.press("shift+tab", "shift+tab");
  s = await app.until((x) => x.split === first, `⇧Tab ⇧Tab → ${first}`);
  await app.press("shift+tab");
  s = await app.until((x) => x.split === at(-1), `⇧Tab wraps → ${at(-1)}`);
  for (let k = 0; k < tabs.length; k++) await app.press("tab");
  s = await app.until((x) => x.split === at(-1), "a full cycle of Tab comes back");
  assert.equal(s.focus?.editable ?? false, false, "Tab did not move focus into a field");

  // Find a split with at least 3 rows for J/K/Enter.
  for (let k = 0; k < tabs.length && (await app.state()).rows.length < 3; k++) await app.press("tab");
  s = await app.until((x) => x.rows.length >= 3, "a split with 3 rows");
  const split = s.split;
  const ids = s.rows.map((r) => r.id);
  assert.equal(s.cursor.index, 0);
  await app.press("j", "down");
  s = await cursorAt(app, 2);
  await app.press("k");
  s = await cursorAt(app, 1);
  assert.equal(s.cursor.id, ids[1]);
  assert.equal(s.split, split, "J/K stayed in the split");
  await app.press("enter");
  s = await app.until((x) => x.thread?.id === ids[1], "Enter opens the split's row");
  // Tab inside a conversation does not switch splits.
  await app.unchanged(() => app.press("tab", "shift+tab"), (x) => ({ split: x.split, thread: x.thread?.id }), "split and conversation (Tab in a conversation)");
  await app.press("escape");
  s = await app.until((x) => !x.thread && x.split === split, "back in the split");
  assert.equal(s.cursor.id, ids[1]);
  await app.press("tab");
  await app.until((x) => x.split !== split, "Tab works again after the conversation closed");
});

// ── Space opens, like Enter (owner, Dec 2026) ───────────────────────────

test("Space opens the cursor row in the list; Space inside the conversation never opens another one", { covers: ["thread.open@list"] }, async (app) => {
  const ids = (await app.state()).rows.map((r) => r.id);
  await app.press("j", "j");
  await cursorAt(app, 2);
  await app.press("space");
  let s = await app.until((x) => x.thread?.id === ids[2], "Space opens row 2");
  assert.equal(s.rows.length, 0, "the list is hidden");
  assert.equal(s.composer, null, "Space opened, it did not reply");
  // In the conversation Space is Quick Look / page down: never a different conversation.
  await app.press("space");
  await sleep(250);
  s = await app.state();
  assert.equal(s.thread?.id, ids[2], "still the same conversation after Space");
  assert.equal(s.composer, null);
  await app.press("escape");
  s = await cursorAt(app, 2, "back on row 2");
  await app.press("j", "space");
  await app.until((x) => x.thread?.id === ids[3], "Space after J opens row 3");
});

test("Holding Space in the list opens once: the key repeat never Quick Looks or pages the conversation it opened", { covers: ["thread.open@list"] }, async (app) => {
  // t3-acc1 has one attachment, where Space in the conversation would Quick Look.
  let s = await app.until((x) => x.rows.some((r) => r.id === "t3-acc1"), "Inbox with t3-acc1");
  const target = s.rows.find((r) => r.id === "t3-acc1");
  for (let i = 0; i < target.index; i++) await app.press("j");
  await app.until((x) => x.cursor?.id === "t3-acc1", "cursor on t3-acc1");
  const q0 = await app.eval(() => window.__peregrineMock.calls().file_quicklook ?? 0);
  await app.page.keyboard.down("Space");
  for (let i = 0; i < 6; i++) {
    await sleep(40);
    await app.page.keyboard.down("Space"); // auto-repeat (repeat: true)
  }
  await app.page.keyboard.up("Space");
  await app.settle();
  s = await app.until((x) => x.thread?.id === "t3-acc1", "Space opened t3-acc1");
  await sleep(200);
  const q1 = await app.eval(() => window.__peregrineMock.calls().file_quicklook ?? 0);
  assert.equal(q1, q0, "no Quick Look from the held key's repeat");
  // A fresh Space press in the conversation is Quick Look again.
  await app.press("space");
  await waitFor(app, async () => ((await app.eval(() => window.__peregrineMock.calls().file_quicklook ?? 0)) > q0 ? true : null), "a new Space press Quick Looks");
});

test("Space opens a search result (and saves the query); Space typed in the search field is a space", { covers: ["thread.open@search", "thread.open@typing"] }, async (app) => {
  await app.press("/");
  await app.until((x) => x.search?.focused, "search field focused");
  await app.type("the");
  await app.press("space");
  let s = await app.until((x) => x.search?.value === "the ", "Space typed into the field");
  assert.equal(s.thread, null, "Space in the field opened nothing");
  await app.press("backspace", "enter");
  s = await app.until((x) => x.search && !x.search.focused && x.rows.length > 3, "results listed, focus out of the field", 6000);
  const ids = s.rows.map((r) => r.id);
  await app.press("j");
  await app.until((x) => x.cursor?.index === 1, "result 1");
  await app.press("space");
  await app.until((x) => x.thread?.id === ids[1], "Space opens result 1");
  await app.press("escape");
  s = await app.until((x) => !x.thread && x.search, "back to the results");
  assert.equal(s.search.value, "the");
});

test("Space opens the cursor row inside a split", { covers: ["thread.open@split"], query: { splits: null } }, async (app) => {
  let s = await app.until((x) => x.split && x.rows.length, "a split with rows");
  for (let k = 0; k < 6 && (await app.state()).rows.length < 2; k++) await app.press("tab");
  s = await app.until((x) => x.rows.length >= 2, "a split with 2 rows");
  const split = s.split;
  const id = s.rows[1].id;
  await app.press("j");
  await cursorAt(app, 1);
  await app.press("space");
  await app.until((x) => x.thread?.id === id, "Space opens the split's row");
  await app.press("escape");
  s = await app.until((x) => !x.thread && x.split === split, "back in the same split");
  assert.equal(s.cursor.id, id);
});

test("Space in Snoozed opens the snoozed conversation", { covers: ["thread.open@snoozed"], query: { reject: "0" }, timeout: 30_000 }, async (app) => {
  await snoozeTop(app, 1);
  await app.press("g h");
  await app.until((x) => x.title === "Reminders", "Snoozed");
  await waitFor(app, async () => ((await ownList(app, "snoozed")).count >= 1 ? true : null), "a snoozed row", 8000);
  await app.press("space");
  await app.until((x) => x.thread, "Space opened the snoozed conversation");
});

test("Tab/⇧Tab without splits do nothing to the view; with splits, typing in search and the palette input keep Tab", { covers: ["split.next@list", "split.prev@list", "split.next@thread", "split.prev@thread", "split.next@typing", "split.prev@typing", "split.next@palette", "split.prev@palette"] }, async (app) => {
  // Splits off (the default query): Tab is the browser's focus traversal, nothing else.
  let s = await app.state();
  assert.equal(s.split, null);
  await app.unchanged(() => app.press("tab", "shift+tab"), (x) => ({ title: x.title, cursor: x.cursor?.id, thread: x.thread?.id ?? null, split: x.split }), "the list (no splits)");
  await app.blur();
  await app.openThread();
  await app.unchanged(() => app.press("tab", "shift+tab"), (x) => ({ thread: x.thread?.id ?? null, split: x.split }), "the conversation (no splits)");

  // Splits on.
  await app.goto(app.url({ ...app.query, splits: null }));
  await app.page.waitForSelector(".tl [role=option][data-thread-id]");
  await app.settle(150);
  await app.blur();
  s = await app.until((x) => x.split, "splits on");
  const split = s.split;
  await app.press("mod+k");
  await app.until((x) => x.dialogs.includes("Command palette"), "palette");
  await app.unchanged(() => app.press("tab", "shift+tab"), (x) => x.split, "the split behind the palette");
  await app.press("escape");
  await app.until((x) => !x.dialogs.length, "palette closed");
  await app.press("/");
  await app.until((x) => x.search?.focused, "search field");
  await app.type("a");
  await app.press("tab", "shift+tab");
  await app.press("escape");
  for (let i = 0; i < 3 && (await app.state()).search; i++) await app.press("escape");
  s = await app.until((x) => !x.search, "search closed");
  assert.equal(s.split, split, "Tab while typing in search did not switch splits");
});

// ── Add account (a shell modal opened from the sidebar) ─────────────────

async function openAddAccount(app) {
  await app.click(".sb-add");
  return app.until((x) => x.dialogs.includes("Add account"), "Add account open");
}

test("Add account over a reply and a summary card: Esc closes the modal first; then the card, the reply, the conversation", { covers: ["nav.back@add-account", "nav.back@composer-summary"], timeout: 30_000 }, async (app) => {
  const t = await app.openThread();
  await app.press("shift+s");
  await app.until((x) => x.summary === "done", "summary card", 10_000);
  await app.press("r");
  await app.until((x) => x.composer?.focused, "reply open, focus in it");
  await openAddAccount(app);
  await app.press("escape");
  let s = await app.until((x) => !x.dialogs.includes("Add account"), "Esc closes Add account");
  assert.ok(s.composer, "the reply stays (it did not take Esc from the modal)");
  assert.ok(s.summary, "the summary card stays");
  assert.equal(s.thread?.id, t.thread.id, "the conversation stays");
  // Focus is outside the composer now: the card closes first, then the reply.
  await app.blur();
  await app.press("escape");
  s = await app.until((x) => !x.summary, "Esc closes the card");
  assert.ok(s.composer, "the reply stays");
  await app.press("escape");
  s = await app.until((x) => !x.composer, "Esc closes the reply");
  assert.equal(s.thread?.id, t.thread.id, "the conversation stays");
  await app.press("escape");
  await app.until((x) => !x.thread, "Esc closes the conversation");
});

test("Add account over the list or a conversation: J / K / G I do nothing behind it; Esc closes it and J works again", { covers: ["nav.down@add-account", "nav.up@add-account", "go.inbox@add-account"] }, async (app) => {
  await app.press("g t");
  await app.until((x) => x.title === "Sent" && x.rows.length, "Sent");
  await app.press("j");
  await cursorAt(app, 1);
  await openAddAccount(app);
  const pick = (x) => ({ title: x.title, cursor: x.cursor?.id ?? null, thread: x.thread?.id ?? null, dialogs: x.dialogs });
  for (const k of ["j", "k", "down", "up", "g i"]) await app.unchanged(() => app.press(k), pick, `${k} behind Add account`, 250);
  await app.press("escape");
  await app.until((x) => !x.dialogs.length, "closed");
  await app.press("j");
  await cursorAt(app, 2, "J after Add account closed");
  const t = await app.openThread();
  await openAddAccount(app);
  for (const k of ["j", "k", "g i"]) await app.unchanged(() => app.press(k), pick, `${k} behind Add account over a conversation`, 250);
  await app.press("escape");
  const s = await app.until((x) => !x.dialogs.length, "closed");
  assert.equal(s.thread?.id, t.thread.id, "same conversation");
  await app.press("escape");
  await app.until((x) => !x.thread && x.title === "Sent", "still in Sent (G I did nothing)");
});

// ── Esc with a reply composer and a summary card both open ───────────────

test("Reply and summary card both open, card first: Esc in the reply closes the reply; Esc elsewhere closes the card before the reply", { covers: ["nav.back@composer-summary"], timeout: 30_000 }, async (app) => {
  const t = await app.openThread();
  await app.press("shift+s");
  await app.until((x) => x.summary === "done", "summary card", 10_000);
  await app.press("r");
  await app.until((x) => x.composer?.focused, "reply open, focus in it");
  await app.press("escape");
  let s = await app.until((x) => !x.composer, "Esc in the reply closes the reply");
  assert.ok(s.summary, "the card stays");
  await app.press("r");
  await app.until((x) => x.composer?.focused, "reply again");
  await app.blur();
  await app.press("escape");
  s = await app.until((x) => !x.summary, "Esc with focus outside: the card closes");
  assert.ok(s.composer, "the reply stays");
  await app.press("escape");
  s = await app.until((x) => !x.composer, "next Esc: the reply closes");
  assert.equal(s.thread?.id, t.thread.id, "the conversation stays");
});

test("Reply and summary card both open, reply first: same order (registration order does not decide)", { covers: ["nav.back@composer-summary"], timeout: 30_000 }, async (app) => {
  const t = await app.openThread();
  await app.press("r");
  await app.until((x) => x.composer?.focused, "reply open");
  await app.blur();
  await app.press("shift+s");
  await app.until((x) => x.summary === "done", "summary card after the reply", 10_000);
  // Focus outside the reply: the card first.
  await app.press("escape");
  let s = await app.until((x) => !x.summary, "Esc closes the card");
  assert.ok(s.composer, "the reply stays");
  await app.press("shift+s");
  await app.until((x) => x.summary === "done", "card again", 10_000);
  // Focus in the reply: the reply.
  await app.page.click("section.composer .ed-body");
  await app.until((x) => x.composer?.focused, "focus in the reply");
  await app.press("escape");
  s = await app.until((x) => !x.composer, "Esc in the reply closes the reply");
  assert.ok(s.summary, "the card stays");
  await app.press("escape");
  s = await app.until((x) => !x.summary, "then the card");
  assert.equal(s.thread?.id, t.thread.id, "the conversation stays");
});

test("Reply and summary card both open: a click on a non-focusable part of the reply (its title) keeps Esc the reply's", { covers: ["nav.back@composer-summary"], timeout: 30_000 }, async (app) => {
  const t = await app.openThread();
  await app.press("shift+s");
  await app.until((x) => x.summary === "done", "summary card", 10_000);
  await app.press("r");
  await app.until((x) => x.composer?.focused, "reply open");
  await app.type("hello");
  // The title takes no focus (like every button in WKWebView): the composer puts focus back where
  // the owner was typing, so the next keys (Esc included) are the reply’s.
  await app.page.click("section.composer .cmp-title");
  await app.settle(50);
  assert.equal(await app.eval(() => !!document.activeElement?.closest("section.composer .ed-body")), true, "focus is back in the reply body");
  await app.press("escape");
  let s = await app.until((x) => !x.composer, "Esc closes the reply the owner was working in");
  assert.ok(s.summary, "the card stays");
  await app.press("escape");
  s = await app.until((x) => !x.summary, "then the card");
  assert.equal(s.thread?.id, t.thread.id, "the conversation stays");
  // A click outside the reply afterwards gives Esc back to the card.
  await app.press("r");
  await app.until((x) => x.composer?.focused, "reply again");
  await app.blur();
  await app.press("shift+s");
  await app.until((x) => x.summary === "done", "card again", 10_000);
  await app.page.click("article.tv[data-thread-id]", { position: { x: 5, y: 5 } });
  await app.press("escape");
  s = await app.until((x) => !x.summary, "after a click outside: the card first");
  assert.ok(s.composer, "the reply stays");
});

test("Add account over split tabs: Tab / ⇧Tab do not switch splits behind it", { covers: ["split.next@add-account", "split.prev@add-account"], query: { splits: null } }, async (app) => {
  const s0 = await app.until((x) => x.split, "split tabs");
  await openAddAccount(app);
  await app.unchanged(() => app.press("tab", "tab", "shift+tab"), (x) => ({ split: x.split, dialogs: x.dialogs }), "the active split behind Add account");
  await app.press("escape");
  const s = await app.until((x) => !x.dialogs.length, "closed");
  assert.equal(s.split, s0.split);
  await app.blur();
  await app.press("tab");
  await app.until((x) => x.split && x.split !== s0.split, "Tab switches splits again once it is closed");
});

test("E and # in a conversation opened from Snoozed open the next snoozed conversation (Snoozed's order), like J", { covers: ["triage.archive@snoozed-thread", "triage.trash@snoozed-thread"], query: { reject: "0" }, timeout: 40_000 }, async (app) => {
  const snoozed = await snoozeTop(app, 4, ["3", "1", "2", "1"]);
  await app.press("g h");
  await app.until((x) => x.title === "Reminders", "Snoozed");
  const l = await waitFor(app, async () => {
    const v = await ownList(app, "snoozed");
    return v.count === 4 && v.subjects.every((x) => x && x !== "Loading…") ? v : null;
  }, "4 snoozed rows");
  // Snoozed's order differs from the Inbox's (which snoozeTop took top-down).
  assert.notDeepEqual(l.subjects, snoozed.map((r) => r.subject), "Snoozed is not in Inbox order");
  await app.press("enter");
  await app.until((x) => x.thread?.subject === l.subjects[0], "row 0 opens");
  await app.press("e");
  await app.until((x) => x.thread?.subject === l.subjects[1], `E opens Snoozed row 1 (${l.subjects[1]})`);
  await app.press("#");
  await app.until((x) => x.thread?.subject === l.subjects[2], `# opens Snoozed row 2 (${l.subjects[2]})`);
  await app.press("escape");
  await app.until((x) => !x.thread && x.title === "Reminders", "Esc: back to Snoozed");
  const after = await ownList(app, "snoozed");
  assert.equal(after.subjects[after.active], l.subjects[2], "the Snoozed cursor is on the conversation last open");
});
