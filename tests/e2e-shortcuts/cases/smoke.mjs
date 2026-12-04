// Smoke cases: prove the harness drives the real UI, plus the ⇧S regression (5ccfe89).

import { readFileSync } from "node:fs";
import { test, assert } from "../lib/harness.mjs";

test("J/K move the cursor, Enter opens, J inside opens the next, Esc closes", { covers: ["nav.down@list", "nav.up@list", "thread.open@list", "nav.down@thread", "nav.back@thread"] }, async (app) => {
  let s = await app.state();
  assert.equal(s.title, "Inbox");
  assert.equal(s.cursor.index, 0);
  const [first, second, third] = s.rows;

  await app.press("j", "j");
  s = await app.until((x) => x.cursor?.index === 2, "cursor on row 2");
  assert.equal(s.cursor.id, third.id);
  await app.press("k");
  s = await app.until((x) => x.cursor?.index === 1, "cursor back on row 1");
  assert.equal(s.cursor.id, second.id);

  s = await app.openThread();
  assert.equal(s.thread.id, second.id);
  assert.equal(s.rows.length, 0, "the list is hidden while a conversation is open");

  await app.press("j");
  s = await app.until((x) => x.thread?.id === third.id, "J opens the next conversation");

  await app.press("escape");
  s = await app.until((x) => !x.thread && x.rows.length, "back to the list");
  assert.equal(s.cursor.id, third.id, "the cursor followed J");
  assert.notEqual(first.id, third.id);
});

test("⇧S: a toast in the list, a summary in a conversation (after moving between conversations), Esc closes the card first", { covers: ["ai.summarize@thread", "ai.summarize@list", "nav.back@ai-summary"] }, async (app) => {
  // In the list, ⇧S explains itself (AiHost's fallback handler).
  await app.press("shift+s");
  let s = await app.until((x) => x.toasts.some((t) => /Open a conversation to summarise/.test(t)), "list ⇧S toast");
  assert.equal(s.summary, null);

  // Open one, go back, open another (the conversation view is not remounted in between, so its
  // handler is older than the fallback's latest registration: the bug's exact order).
  await app.openThread();
  await app.press("escape");
  await app.until((x) => !x.thread, "list");
  await app.press("j");
  await app.openThread();
  await app.press("j");
  s = await app.until((x) => x.thread, "next conversation");
  const tid = s.thread.id;
  await app.until((x) => !x.toasts.length, "the list's toast gone", 5000);

  await app.press("shift+s");
  s = await app.until((x) => x.summary, "summary card shown");
  assert.equal(s.thread.id, tid, "still in the same conversation");
  assert.ok(!s.toasts.some((t) => /Open a conversation/.test(t)), `no "open a conversation" toast inside a conversation (toasts: ${JSON.stringify(s.toasts)})`);
  s = await app.until((x) => x.summary === "done", "summary finished streaming", 8000);

  // Esc closes the card before it closes the conversation.
  await app.press("escape");
  s = await app.until((x) => !x.summary, "card dismissed");
  assert.equal(s.thread?.id, tid, "conversation still open after the first Esc");
});

test("⇧S summarises when the AI status loads while a conversation is already open (regression 5ccfe89)", { covers: ["ai.summarize@thread"], query: { aistatusdelay: "1500" } }, async (app) => {
  // The owner's case: the Keychain read behind the AI status finishes after a conversation is
  // open, so AiHost's "open a conversation first" handler re-registers last. It must not win.
  const t0 = Date.now();
  let s = await app.openThread();
  const tid = s.thread.id;
  await new Promise((r) => setTimeout(r, Math.max(0, 1900 - (Date.now() - t0))));
  await app.press("shift+s");
  s = await app.until((x) => x.summary || x.toasts.length, "⇧S did something");
  assert.ok(!s.toasts.some((t) => /Open a conversation/.test(t)), `⇧S inside a conversation said: ${JSON.stringify(s.toasts)}`);
  assert.ok(s.summary, "summary card shown");
  assert.equal(s.thread.id, tid);
});

test("G-sequences switch views; keys typed in the search field never trigger shortcuts", { covers: ["go.starred@list", "go.inbox@list", "search.open@list", "triage.archive@typing", "triage.star@typing"] }, async (app) => {
  await app.press("g s");
  await app.until((x) => x.title === "Starred", "Starred view");
  await app.press("g i");
  let s = await app.until((x) => x.title === "Inbox", "Inbox view");
  const ids = s.rows.map((r) => r.id);

  await app.press("/");
  s = await app.until((x) => x.search?.focused, "search field focused");
  await app.type("es");
  s = await app.state();
  assert.equal(s.search.value, "es", "E and S went into the field");
  assert.equal(s.title, null, "search replaced the view title");
  await app.press("escape"); // leaves the field / closes search
  await app.press("escape");
  s = await app.until((x) => !x.search && x.title === "Inbox", "search closed");
  assert.deepEqual(s.rows.map((r) => r.id), ids, "nothing was archived or starred while typing");
  assert.ok(!s.rows.some((r) => r.starred && !ids.includes(r.id)));
});

test("Rebinding: Star moved from S to Y in Settings; Y stars, S does nothing", { covers: ["settings.open@list", "rebind@settings"] }, async (app) => {
  const row0 = (await app.state()).rows[0];
  assert.equal(row0.starred, false, "fixture: first row starts unstarred");

  await app.press("mod+,");
  await app.until((x) => x.dialogs.includes("Settings"), "settings open");
  await app.click('.set-nav-item:has-text("Shortcuts")');
  await app.until((x) => x.settingsSection === "Shortcuts", "shortcuts section");
  // The Star row's only chip: click, press Y, wait for the sequence timeout to commit it.
  await app.click('.set-key-row:has(.set-key-title[data-tip="triage.star"]) .set-key-btn');
  await app.press("y");
  await app.page.waitForSelector('.set-key-row:has(.set-key-title[data-tip="triage.star"]).is-changed', { timeout: 4000 });
  await app.press("escape");
  await app.until((x) => !x.dialogs.includes("Settings"), "settings closed");
  await app.blur();

  await app.press("s");
  await new Promise((r) => setTimeout(r, 400));
  let s = await app.state();
  assert.equal(s.rows[0].starred, false, "S no longer stars");
  await app.press("y");
  s = await app.until((x) => x.rows[0].starred, "Y stars the cursor row");
  assert.equal(s.rows[0].id, row0.id);
});

test("Inventory matches the app: every command Settings → Shortcuts lists is in inventory.json and vice versa", { covers: [] }, async (app) => {
  await app.press("mod+,");
  await app.until((x) => x.dialogs.includes("Settings"), "settings open");
  await app.click('.set-nav-item:has-text("Shortcuts")');
  await app.page.waitForSelector(".set-key-title[data-tip]");
  const live = await app.eval(() => [...document.querySelectorAll(".set-key-title[data-tip]")].map((e) => e.getAttribute("data-tip")));
  const inv = JSON.parse(readFileSync(new URL("../inventory.json", import.meta.url), "utf8"));
  const known = new Set(inv.commands.map((c) => c.id));
  const dynamic = (id) => inv.commands.some((c) => c.dynamic && id.startsWith(c.id.replace(/\*$/, "")));
  const missing = live.filter((id) => !known.has(id) && !dynamic(id));
  const stale = inv.commands.filter((c) => !c.dynamic && !live.includes(c.id)).map((c) => c.id);
  assert.deepEqual(missing, [], "commands in the app but not in inventory.json (run node tests/e2e-shortcuts/inventory.mjs)");
  assert.deepEqual(stale, [], "commands in inventory.json that the app no longer defines");
});
