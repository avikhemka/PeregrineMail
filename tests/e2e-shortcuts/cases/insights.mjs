// Insights (docs/insights.md §1, §4, §9): G Y from every context it works in and none it must
// not, the page's own keys, the inert triage / compose / chip keys, the ledger flush on open,
// copying out, reduced motion and the Your week row. Every wait is on what the owner would see
// (data-insights-ready, visible text), never a fixed sleep.

import { test, assert } from "../lib/harness.mjs";

const RICH = { insights: "rich" };
const ready = (x) => x.insights && x.insights.ready && x.insights.focused;
const calls = (app) => app.eval(() => window.__peregrineMock?.calls?.() ?? {});
const listScroll = (app) => app.eval(() => document.querySelector(".tl")?.scrollTop ?? null);

async function openInsights(app, what = "Insights open") {
  await app.press("g y");
  return app.until(ready, what, 8000);
}

async function leaveBack(app, pick, what) {
  const before = pick(await app.state());
  await app.press("escape");
  const s = await app.until((x) => !x.insights, `${what}: Esc leaves Insights`);
  assert.deepEqual(pick(s), before, `${what}: the same view comes back`);
  return s;
}

test("List: G Y opens Insights; Esc and G Y bring back the same cursor and scroll with no request; G I leaves for the Inbox", { query: RICH, covers: ["go.insights@list", "go.insights@insights", "insights.escape@insights"] }, async (app) => {
  let s;
  for (let i = 1; i <= 12; i++) {
    await app.press("j");
    s = await app.until((x) => x.cursor?.index === i, `cursor on row ${i}`);
  }
  const cursor = s.cursor.id;
  const scroll = await listScroll(app);
  assert.ok(scroll > 0, "the list scrolled");
  s = await openInsights(app);
  assert.equal(s.insights.focused, "time");
  assert.deepEqual(s.insights.cards.slice(0, 3), ["time", "year", "inbox"]);
  const before = await calls(app);
  await app.press("escape");
  s = await app.until((x) => !x.insights && x.cursor?.id === cursor, "Esc: the list, cursor where it was");
  assert.equal(await listScroll(app), scroll, "scroll as it was");
  const after = await calls(app);
  assert.equal(after.threads_page ?? 0, before.threads_page ?? 0, "no list request on the way back");
  // G Y toggles.
  await openInsights(app, "G Y again");
  await app.press("g y");
  s = await app.until((x) => !x.insights && x.cursor?.id === cursor, "G Y again leaves");
  // Any other G key leaves for that view.
  await openInsights(app, "G Y a third time");
  await app.press("g s");
  await app.until((x) => !x.insights && x.title === "Starred", "G S: Starred");
});

test("Thread, split and search: G Y opens over each; Esc comes back to the same one", { query: { ...RICH, splits: null }, covers: ["go.insights@split", "go.insights@thread", "go.insights@search"] }, async (app) => {
  let s = await app.until((x) => x.split, "a split tab");
  await openInsights(app, "Insights over a split");
  await leaveBack(app, (x) => ({ split: x.split, cursor: x.cursor?.id ?? null }), "split");
  await app.openThread();
  s = await openInsights(app, "Insights over a conversation");
  await leaveBack(app, (x) => ({ thread: x.thread?.id ?? null }), "thread");
  await app.press("escape");
  await app.until((x) => !x.thread, "back to the list");
  await app.press("/");
  await app.until((x) => x.search?.focused, "search field");
  await app.type("a");
  await app.press("enter");
  s = await app.until((x) => x.search && !x.search.focused && x.rows.length, "results");
  await openInsights(app, "Insights over search results");
  await leaveBack(app, (x) => ({ search: x.search?.value ?? null, cursor: x.cursor?.id ?? null }), "search");
});

test("A sidebar click from Insights leaves for the row clicked (Sent, then Starred)", { query: RICH }, async (app) => {
  await openInsights(app);
  await app.click(".sb .sb-item[data-cmd='go.sent']");
  await app.until((x) => !x.insights && x.title === "Sent", "click Sent: Sent on screen, Insights gone");
  await openInsights(app, "again, over Sent");
  await app.click(".sb .sb-item[data-cmd='go.starred']");
  await app.until((x) => !x.insights && x.title === "Starred", "click Starred: Starred on screen");
});

test("Think later and the sidebar: G Y works from both", { query: { ...RICH, pile: "3" }, covers: ["go.insights@think-later", "go.insights@sidebar"] }, async (app) => {
  await app.press("g l");
  await app.until((x) => x.title === "Think later" && x.rows.length, "Think later");
  await openInsights(app, "Insights over Think later");
  await leaveBack(app, (x) => ({ title: x.title, cursor: x.cursor?.id ?? null }), "Think later");
  await app.eval(() => document.querySelector(".sb .sb-item[data-cmd='go.inbox']").focus());
  await app.press("g y");
  await app.until(ready, "Insights from the sidebar", 8000);
});

test("Focus: inert during the walk; on the end card G Y opens Insights and Esc brings the end card back", { query: { ...RICH, threads: "3" }, covers: ["go.insights@focus", "go.insights@focus-end"] }, async (app) => {
  await app.press("g f");
  let s = await app.until((x) => x.focusMode && x.thread, "a walk");
  const cur = s.thread.id;
  await app.unchanged(() => app.press("g y"), (x) => ({ ins: !!x.insights, thread: x.thread?.id ?? null }), "G Y in a walk");
  assert.equal((await app.state()).thread?.id, cur);
  for (let i = 0; i < 6 && !(await app.state()).focusMode?.end; i++) {
    const c = (await app.state()).thread?.id;
    if (!c) break;
    await app.press("e");
    await app.until((x) => x.focusMode?.end || (x.thread && x.thread.id !== c), "next or the end");
  }
  s = await app.until((x) => x.focusMode?.end && !x.thread, "the end card");
  await openInsights(app, "Insights over the end card");
  await app.press("escape");
  await app.until((x) => !x.insights && x.focusMode?.end, "the end card again");
});

test("Inert: typing, the composer, Settings and the palette", { query: RICH, covers: ["go.insights@typing", "go.insights@composer", "go.insights@settings", "go.insights@palette"] }, async (app) => {
  const none = (x) => !x.insights;
  await app.press("/");
  await app.until((x) => x.search?.focused, "search field");
  await app.press("g y");
  let s = await app.until((x) => x.search?.value === "gy", "typed into the field");
  assert.ok(none(s));
  await app.press("escape", "escape");
  await app.until((x) => !x.search, "search closed");
  await app.press("c");
  await app.until((x) => x.composer?.focused, "composer");
  await app.press("g y");
  s = await app.state();
  assert.ok(none(s), "no Insights from the composer");
  assert.ok(s.composer, "composer still open");
  await app.press("mod+shift+backspace");
  await app.until((x) => !x.composer, "composer discarded");
  await app.press("mod+,");
  await app.until((x) => x.dialogs.includes("Settings"), "Settings");
  await app.eval(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
  await app.unchanged(() => app.press("g y"), (x) => ({ ins: !!x.insights, d: x.dialogs }), "G Y over Settings");
  await app.press("escape");
  await app.until((x) => !x.dialogs.includes("Settings"), "Settings closed");
  await app.press("mod+k");
  await app.until((x) => x.dialogs.includes("Command palette"), "palette");
  await app.press("g y");
  s = await app.state();
  assert.ok(none(s), "typed into the palette");
  assert.ok(s.dialogs.includes("Command palette"));
});

test("Inert under the unsubscribe confirm dialog", { query: RICH, covers: ["go.insights@confirm-dialog"] }, async (app) => {
  const id = "t3g-acc1";
  let s = await app.state();
  const target = s.rows.find((x) => x.id === id);
  assert.ok(target, "fixture row");
  for (let i = 0; i < target.index; i++) await app.press("j");
  await app.until((x) => x.cursor?.id === id, "cursor on it");
  await app.openThread();
  await app.page.waitForSelector(`article.tv[data-thread-id="${id}"] .tv-msgs .msg--open`, { timeout: 4000 });
  await app.press("shift+u");
  await app.page.waitForSelector(".confirm[role=alertdialog]", { timeout: 4000 });
  await app.unchanged(() => app.press("g y"), (x) => ({ ins: !!x.insights, thread: x.thread?.id ?? null }), "G Y under the confirm dialog");
  assert.ok(await app.eval(() => !!document.querySelector(".confirm[role=alertdialog]")), "the dialog is still open");
});

test("Inert in a chip draft (typed into the body)", { query: { ...RICH, chips: "1" }, covers: ["go.insights@chip-draft"] }, async (app) => {
  await app.openThread();
  await app.page.waitForSelector(".chip-row, [data-chip-row], .ai-chips", { timeout: 6000 }).catch(() => {});
  await app.press("2");
  await app.until((x) => x.focus?.editable, "the chip's question field", 6000);
  await app.press("mod+2");
  await app.until((x) => x.composer?.focused, "a chip draft in the composer", 8000);
  await app.press("g y");
  const s = await app.state();
  assert.ok(!s.insights, "no Insights from a chip draft");
  assert.ok(s.composer, "the draft is still open");
});

test("In Insights: J / K / ↓ / ↑ / Tab / ⇧Tab move the ring; [ ] change the range and the numbers; I opens and closes How we count", { query: RICH, covers: ["insights.cards@insights", "insights.range@insights", "insights.how@insights"] }, async (app) => {
  let s = await openInsights(app);
  const seq = [
    ["j", "year"],
    ["down", "inbox"],
    ["tab", "replies"],
    ["k", "inbox"],
    ["up", "year"],
    ["shift+tab", "time"],
  ];
  for (const [k, want] of seq) {
    await app.press(k);
    await app.until((x) => x.insights.focused === want, `${k}: ${want}`);
  }
  const month = s.insights.time;
  assert.equal(s.insights.range, "month");
  await app.press("]");
  s = await app.until((x) => x.insights.range === "year" && x.insights.time !== month, "]: Year, a bigger figure");
  await app.press("[", "[");
  s = await app.until((x) => x.insights.range === "week", "[ [: Week");
  await app.press("]");
  await app.until((x) => x.insights.range === "month" && x.insights.time === month, "]: Month again, the same figure");
  await app.press("j");
  await app.until((x) => x.insights.focused === "year", "on the year");
  await app.press("i");
  await app.until((x) => x.insights.how, "I: How we count");
  await app.press("i");
  await app.until((x) => !x.insights.how, "I again closes it");
  await app.press("i");
  await app.until((x) => x.insights.how, "I opens it again");
  await app.press("escape");
  s = await app.until((x) => x.insights && !x.insights.how, "Esc closes only the popover");
});

test("↵ on the year enters the map; arrows move the read-out; Esc leaves the map, then the page", { query: RICH, covers: ["insights.enter@insights", "insights.map@insights"] }, async (app) => {
  await openInsights(app);
  await app.press("j");
  await app.until((x) => x.insights.focused === "year", "year");
  await app.press("enter");
  let s = await app.until((x) => x.insights.mode === "map" && x.insights.readout, "the map, read-out on today");
  const today = s.insights.readout;
  await app.press("up");
  s = await app.until((x) => x.insights.readout && x.insights.readout !== today, "↑: yesterday");
  const y = s.insights.readout;
  await app.press("left");
  s = await app.until((x) => x.insights.readout !== y, "←: a week back");
  await app.press("right", "down");
  await app.until((x) => x.insights.readout === today, "→ ↓: today again");
  await app.press("escape");
  await app.until((x) => x.insights?.mode === "cards", "Esc: out of the map");
  await app.press("escape");
  await app.until((x) => !x.insights, "Esc: out of Insights");
});

test("↵ on a sender row searches from: that address; ↵ on the inbox card starts Focus", { query: RICH, covers: ["insights.enter@insights"] }, async (app) => {
  let s = await openInsights(app);
  // time, year, inbox, replies, done, records, profile: the last card.
  for (let i = 0; i < 6; i++) await app.press("j");
  s = await app.until((x) => x.insights.focused === "profile", "the profile card");
  await app.press("enter");
  s = await app.until((x) => x.insights.mode === "list" && x.insights.rowCursor === "0", "in the lists");
  await app.press("down");
  await app.until((x) => x.insights.rowCursor === "1", "↓: the next sender");
  await app.press("enter");
  s = await app.until((x) => !x.insights && x.search?.value === "from:priya@acme.example", "↵: search from: that sender");
  await app.press("escape", "escape");
  await app.until((x) => !x.search, "search closed");
  await openInsights(app, "again");
  await app.press("j", "j");
  await app.until((x) => x.insights.focused === "inbox", "the inbox card");
  await app.press("enter");
  await app.until((x) => !x.insights && x.focusMode, "↵: Focus starts", 6000);
});

test("Triage, compose and chip keys do nothing on the page: no call, the page stays", { query: RICH, covers: ["insights.inert@insights"] }, async (app) => {
  await openInsights(app);
  const before = await calls(app);
  const pick = (x) => ({ ins: !!x.insights, focused: x.insights?.focused, range: x.insights?.range, composer: x.composer, dialogs: x.dialogs, toasts: x.toasts, title: x.title, rows: x.rows.length });
  await app.unchanged(() => app.press("e", "#", "r", "c", "h", "t", "z", "s", "1", "2", "3", "4"), pick, "keys on the Insights page");
  const after = await calls(app);
  // Reads the list refreshes on its own may run meanwhile; no write may.
  const changed = Object.keys(after).filter((k) => (after[k] ?? 0) !== (before[k] ?? 0) && !/^(activity_|insights_|focus_counts|settings_get|threads_page|threads_count|search_|mailboxes_|splits_list|ai_status|snooze_returned|native_menu_state)/.test(k));
  assert.deepEqual(changed, [], `no mail call from those keys (an open would show as thread_get): ${JSON.stringify(changed)}`);
});

test("E ×3 in the list, then G Y: 3 more decisions (opening flushes the ledger); Z and reopen: 2 more", { query: RICH }, async (app) => {
  let s = await openInsights(app);
  const base = s.insights.decisions;
  assert.ok(base > 0, `decisions shown (${s.insights.timeCard})`);
  await app.press("escape");
  await app.until((x) => !x.insights, "list");
  let last = null;
  for (let i = 0; i < 3; i++) {
    const id = (await app.state()).cursor.id;
    last = id;
    await app.press("e");
    await app.until((x) => x.cursor && x.cursor.id !== id, `E ${i + 1}`);
  }
  await app.press("g y");
  await app.until((x) => x.insights?.decisions === base + 3, "3 higher", 8000);
  await app.press("escape");
  await app.until((x) => !x.insights, "list");
  await app.press("z");
  await app.until((x) => x.rows.some((r) => r.id === last), "Z: the last one is back");
  await app.press("g y");
  await app.until((x) => x.insights?.decisions === base + 2, "2 higher after Z", 8000);
});

test("⌘⇧C copies card 1 as a PNG with a toast; ⌘C copies the focused card as text", { query: RICH, covers: ["insights.copy@insights"] }, async (app) => {
  await openInsights(app);
  await app.press("mod+shift+c");
  await app.until((x) => x.toasts.includes("Copied an image of your time bought back"), "toast");
  const img = await app.eval(() => window.__pgClipboard);
  assert.equal(img?.type, "image/png");
  assert.ok(img.size > 1000, `a PNG (${img.size} bytes)`);
  await app.press("j");
  await app.until((x) => x.insights.focused === "year", "year");
  await app.press("mod+c");
  await app.until((x) => x.toasts.includes("Copied"), "copied toast");
  const t = await app.eval(() => window.__pgClipboard);
  assert.equal(t.type, "text/plain");
  assert.match(t.text, /^Your year\n/);
  assert.doesNotMatch(t.text, /@/);
});

test("⌘K and ? work on the page; closing them leaves Insights where it was", { query: RICH, covers: ["insights.global@insights"] }, async (app) => {
  await openInsights(app);
  await app.press("j");
  await app.until((x) => x.insights.focused === "year", "year");
  await app.press("mod+k");
  await app.until((x) => x.dialogs.includes("Command palette"), "palette");
  await app.press("escape");
  await app.until((x) => !x.dialogs.includes("Command palette") && x.insights?.focused === "year", "palette closed, still on the year");
  await app.press("?");
  await app.until((x) => x.dialogs.includes("Keyboard shortcuts"), "the sheet");
  await app.press("escape");
  await app.until((x) => !x.dialogs.includes("Keyboard shortcuts") && x.insights, "sheet closed, still in Insights");
});

test("Reduced motion: no animation on open or after a range change", { query: RICH }, async (app) => {
  await app.page.emulateMedia({ reducedMotion: "reduce" });
  await app.settle();
  await openInsights(app);
  assert.equal(await app.eval(() => document.getAnimations().length), 0, "none on open");
  await app.press("]");
  await app.until((x) => x.insights.range === "year", "Year");
  assert.equal(await app.eval(() => document.getAnimations().length), 0, "none after the switch");
});

test("Your week's last row opens Insights", { query: RICH }, async (app) => {
  await app.press("mod+k");
  await app.until((x) => x.dialogs.includes("Command palette"), "palette");
  await app.type("Show your week");
  await app.press("enter");
  await app.until((x) => x.dialogs.includes("Your week"), "Your week");
  await app.page.waitForSelector('[role=dialog][aria-label="Your week"] [data-cmd="go.insights"]', { timeout: 4000 });
  await app.click('[role=dialog][aria-label="Your week"] [data-cmd="go.insights"]');
  await app.until((x) => ready(x) && !x.dialogs.includes("Your week"), "Insights", 8000);
});

test("Palette: 'stats' finds Insights", { query: RICH }, async (app) => {
  await app.press("mod+k");
  await app.until((x) => x.dialogs.includes("Command palette"), "palette");
  await app.type("stats");
  await app.press("enter");
  await app.until(ready, "Insights from the palette", 8000);
});
