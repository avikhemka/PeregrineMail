// Triage group: E # U S ! L Z M H X ⇧J ⇧K ⌘A ⌫, the Move picker and the When picker, in every
// context the inventory lists for them (where they must work, and where they must do nothing).
// Each case presses the real keys and checks what the owner would see.

import { readFileSync } from "node:fs";
import { test, assert } from "../lib/harness.mjs";

const INV = JSON.parse(readFileSync(new URL("../inventory.json", import.meta.url), "utf8"));
const TRIAGE = INV.commands.filter((c) => c.testGroup === "triage");
const cmd = (id) => {
  const c = TRIAGE.find((x) => x.id === id);
  if (!c) throw new Error(`no triage command ${id} in inventory.json`);
  return c;
};
/** The command's default key (first binding), so a default change in the code moves the test. */
const key = (id) => cmd(id).keys[0];
const MODALS = ["palette", "sheet", "settings", "move-picker", "when-picker", "ai-ask", "split-editor"];

// The mock rejects 5 % of server writes at random by default (?reject=0.05, src/lib/mock.ts),
// which rolls a star or archive back mid-test. Triage tests pin it to 0; failure paths are
// tested on purpose elsewhere.
const Q = { reject: "0" };
// The Remind me cases that pick a row in Sent or All mail pass focusmix=0: the mock as generated
// (Focus's mock reshapes Inbox dates, which reorders those views).
const T = (name, opts, fn) => test(`triage: ${name}`, { ...opts, query: { ...Q, ...(opts.query ?? {}) } }, fn);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(app, fn, what, timeout = 4000) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

// ── local probes ────────────────────────────────────────────────────────

/** "20 conversations" / "3 conversations selected" in the view header (the harness's
 *  selectedCount reads .main-selected, which this build does not render). */
const selectedOf = (s) => {
  const m = /([\d,]+) conversations? selected/.exec(s.subtitle ?? "");
  return m ? Number(m[1].replace(/,/g, "")) : 0;
};
const totalOf = (s) => {
  const m = /([\d,]+) conversations?/.exec(s.subtitle ?? "");
  return m ? Number(m[1].replace(/,/g, "")) : null;
};
const flags = (r) => `${r.id}:${r.unread ? "U" : ""}${r.starred ? "S" : ""}${r.muted ? "M" : ""}${r.checked ? "X" : ""}`;
/** Everything a triage key could change in a list view. */
const fp = (s) => ({ title: s.title, subtitle: s.subtitle, cursor: s.cursor?.id ?? null, thread: s.thread?.id ?? null, rows: s.rows.map(flags) });
const ids = (s) => s.rows.map((r) => r.id);
const checkedIds = (s) => s.rows.filter((r) => r.checked).map((r) => r.id);
const newToasts = (before, after) => after.toasts.filter((t) => !before.toasts.includes(t));

/** What the harness probe does not read: the open conversation's star, pickers, Snoozed and Scheduled rows. */
const extras = (app) =>
  app.eval(() => {
    const q = (s, r = document) => r.querySelector(s);
    const txt = (el) => (el ? el.textContent.replace(/\s+/g, " ").trim() : null);
    const dlg = q("[role=dialog].picker, [role=dialog].when");
    const input = dlg && q("input.palette-input", dlg);
    return {
      threadStarred: !!q("article.tv .tv-starred"),
      picker: dlg
        ? { label: dlg.getAttribute("aria-label"), head: txt(q(".picker-head > span", dlg)), active: input?.getAttribute("aria-activedescendant") ?? null, value: input?.value ?? null }
        : null,
      snz: [...document.querySelectorAll(".snz-row")].map((e) => ({ subject: txt(q(".snz-subject", e)), due: q(".snz-due", e)?.getAttribute("data-tip"), active: e.classList.contains("is-active") })),
      sch: [...document.querySelectorAll(".sch-row")].map((e) => ({ subject: txt(q(".sch-subject", e)), due: q(".sch-state", e)?.getAttribute("data-tip"), active: e.classList.contains("is-active") })),
    };
  });

async function untilX(app, pred, what, timeout = 4000) {
  const t0 = Date.now();
  let x;
  for (;;) {
    x = await extras(app);
    try {
      if (pred(x)) return x;
    } catch {
      /* not yet */
    }
    if (Date.now() - t0 > timeout) {
      const err = new Error(`Timed out after ${timeout} ms waiting for: ${what} (extras: ${JSON.stringify(x)})`);
      err.state = await app.state();
      throw err;
    }
    await sleep(25);
  }
}

// ── context set-ups ─────────────────────────────────────────────────────

/** Search active, results listed, focus out of the field. */
async function openSearch(app, text) {
  await app.press("/");
  await app.until((s) => s.search?.focused, "search field focused");
  await app.type(text);
  await app.press("enter");
  return app.until((s) => s.search && !s.search.focused && s.rows.length > 0 && !s.title, `results for "${text}", focus out of the field`);
}
async function closeSearch(app) {
  for (let i = 0; i < 3; i++) {
    const s = await app.state();
    if (!s.search) break;
    await app.press("escape");
    await sleep(60);
  }
  return app.until((s) => !s.search && s.title, "search closed");
}

/** Remind me on the cursor row (an Inbox row: it leaves the Inbox) with the picker's first preset. */
async function snoozeCursor(app) {
  const s0 = await app.state();
  const id = s0.cursor.id;
  await app.press(key("snooze.open"));
  await app.until((s) => s.dialogs.includes("Remind me"), "When picker open");
  await app.press("enter");
  return app.until((s) => !s.dialogs.length && !ids(s).includes(id), `${id} snoozed`);
}

/** A message scheduled with Send later (⌘⇧L, first preset). */
async function scheduleOne(app, subject) {
  await app.press("c");
  await app.until((s) => s.composer?.focused, "composer open");
  await app.type("ana@example.com");
  await app.press("enter");
  await app.page.fill("section.composer input.cf-subject", subject);
  await app.page.click("section.composer .ed-body");
  await app.type("Later, please.");
  await app.press("mod+shift+l");
  await app.until((s) => s.dialogs.includes("Send later"), "Send later picker");
  await app.press("enter");
  await app.until((s) => !s.composer && s.toasts.some((t) => /Scheduled for/.test(t)), "scheduled");
}

/**
 * Press every key of every triage command marked inert in `ctx`, checking after each that the
 * context still holds (`still`), and that no toast appeared. Returns the keys pressed.
 */
async function pressInert(app, ctx, still, { exceptKeys = [] } = {}) {
  const before = await app.state();
  const pressed = [];
  for (const c of TRIAGE.filter((x) => x.inert.includes(ctx))) {
    for (const k of c.keys.filter((k) => !exceptKeys.includes(k))) {
      await app.press(k);
      pressed.push(k);
      const s = await app.state();
      assert.ok(still(s), `${k} (${c.id}) changed the ${ctx} context: ${JSON.stringify({ dialogs: s.dialogs, thread: s.thread, composer: s.composer, search: s.search, focus: s.focus, title: s.title })}`);
    }
  }
  await sleep(300);
  const after = await app.state();
  assert.deepEqual(newToasts(before, after), [], `triage keys in ${ctx} raised a toast (keys: ${pressed.join(" ")})`);
  return pressed;
}
const inertCovers = (ctx) => TRIAGE.filter((c) => c.inert.includes(ctx) && c.keys.length).map((c) => `${c.id}@${ctx}`);

// ════════════════════════════════════════════════════════════════════════
// List
// ════════════════════════════════════════════════════════════════════════

T("E archives the cursor row, the cursor lands on the next; Z puts it back under the cursor", { covers: ["triage.archive@list", "triage.undo@list"] }, async (app) => {
  let s = await app.state();
  const [a, b] = s.rows;
  const total = totalOf(s);
  await app.press(key("triage.archive"));
  s = await app.until((x) => !ids(x).includes(a.id), "row 0 left the Inbox");
  assert.equal(s.cursor.id, b.id, "cursor on the next row");
  assert.equal(totalOf(s), total - 1);
  assert.ok(!s.toasts.some((t) => /Can’t do that/.test(t)), JSON.stringify(s.toasts));
  // It is in All mail now (done, not deleted).
  await app.press(key("triage.undo"));
  s = await app.until((x) => ids(x)[0] === a.id, "row back at the top");
  assert.equal(s.cursor.id, a.id, "Z puts the cursor back on the restored row");
  assert.equal(totalOf(s), total);
});

/** Sample the list every frame-ish for `ms`; returns the row-id lists seen. */
async function watch(app, ms) {
  const seen = [];
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    seen.push(ids(await app.state()));
    await sleep(20);
  }
  return seen;
}

T("E E E archives three rows in order; Z Z Z brings them back newest first, each staying back", { covers: ["triage.archive@list", "triage.undo@list"] }, async (app) => {
  let s = await app.state();
  const first3 = ids(s).slice(0, 3);
  const total = totalOf(s);
  for (let i = 0; i < 3; i++) await app.press("e");
  s = await app.until((x) => first3.every((id) => !ids(x).includes(id)), "three rows archived");
  assert.equal(totalOf(s), total - 3);
  // One Z at a time, each checked to stay put (a restored row must not vanish again).
  const expectBack = [[first3[2]], [first3[1], first3[2]], first3];
  for (const [n, back] of expectBack.entries()) {
    await app.press("z");
    s = await app.until((x) => back.every((id) => ids(x).includes(id)), `Z #${n + 1}: ${back.join(", ")} back`);
    for (const seen of await watch(app, 600)) {
      const missing = back.filter((id) => !seen.includes(id));
      assert.deepEqual(missing, [], `after Z #${n + 1}, a restored row disappeared again`);
      const early = first3.filter((id) => !back.includes(id) && seen.includes(id));
      assert.deepEqual(early, [], `after Z #${n + 1}, a row came back that was not undone yet`);
    }
  }
  s = await app.state();
  assert.deepEqual(ids(s).slice(0, 3), first3, "all three back in their order");
  assert.equal(s.cursor.id, first3[0], "cursor on the last one restored");
  assert.equal(totalOf(s), total);
  // A fourth Z has nothing left to undo and says so.
  await app.press("z");
  s = await app.until((x) => x.toasts.some((t) => /Nothing to undo/.test(t)), "Nothing to undo");
  assert.equal(totalOf(s), total);
});

T("Fast E E E Z Z Z (no pause, as typed): every restored row stays on screen from the moment it is back", { covers: ["triage.undo@list"] }, async (app) => {
  let s = await app.state();
  const first3 = ids(s).slice(0, 3);
  const total = totalOf(s);
  await app.press("e", "e", "e");
  await app.until((x) => first3.every((id) => !ids(x).includes(id)), "three rows archived");
  await app.press("z", "z", "z");
  const seen = await watch(app, 1500);
  // Once a row is back it must stay back (no rollback flicker while the writes settle).
  const back = new Set();
  const flicker = [];
  seen.forEach((list, i) => {
    for (const id of back) if (!list.includes(id)) flicker.push(`${id} gone again at sample ${i} (~${i * 25} ms)`);
    for (const id of first3) if (list.includes(id)) back.add(id);
  });
  assert.deepEqual([...new Set(flicker.map((f) => f.split(" ")[0]))], [], `restored rows vanished again after Z: ${flicker.slice(0, 4).join("; ")}`);
  s = await app.until((x) => totalOf(x) === total, "all back", 3000);
  assert.deepEqual(ids(s).slice(0, 3), first3);
});

T("# trashes the cursor row: it leaves the Inbox with a 'Trashed' toast and is in Trash (G #); Z restores it", { covers: ["triage.trash@list", "triage.undo@list"] }, async (app) => {
  let s = await app.state();
  const a = s.rows[0];
  await app.press(key("triage.trash"));
  s = await app.until((x) => !ids(x).includes(a.id), "row left the Inbox");
  assert.ok(s.toasts.some((t) => /Trash/.test(t)), `undo toast: ${JSON.stringify(s.toasts)}`);
  assert.equal(s.cursor.id, s.rows[0].id);
  await app.press("g #");
  s = await app.until((x) => x.title === "Trash" && ids(x).includes(a.id), "the row is in Trash");
  await app.press("g i");
  await app.until((x) => x.title === "Inbox", "Inbox");
  await app.press(key("triage.undo"));
  s = await app.until((x) => ids(x).includes(a.id), "Z put it back");
  assert.ok(s.toasts.some((t) => /Undone/.test(t)), `undo toast: ${JSON.stringify(s.toasts)}`);
});

T("! marks the cursor row as spam: it leaves with a toast and is in Spam (G !); Z restores it", { covers: ["triage.spam@list", "triage.undo@list"] }, async (app) => {
  let s = await app.state();
  await app.press("j");
  s = await app.until((x) => x.cursor.index === 1, "cursor on row 1");
  const a = s.cursor;
  await app.press(key("triage.spam"));
  s = await app.until((x) => !ids(x).includes(a.id), "row left the Inbox");
  assert.ok(s.toasts.some((t) => /spam/i.test(t)), `toast: ${JSON.stringify(s.toasts)}`);
  assert.equal(s.cursor.index, 1, "cursor stays at the same position (the next row)");
  await app.press("g !");
  await app.until((x) => x.title === "Spam" && ids(x).includes(a.id), "the row is in Spam");
  await app.press("g i");
  await app.until((x) => x.title === "Inbox", "Inbox");
  await app.press("z");
  await app.until((x) => ids(x).includes(a.id), "Z put it back");
});

/** Sample one row's flag for `ms`; returns the distinct values seen in order. */
async function watchFlag(app, id, flag, ms) {
  const seen = [];
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const r = (await app.state()).rows.find((x) => x.id === id);
    const v = r ? r[flag] : "absent";
    if (seen[seen.length - 1] !== v) seen.push(v);
    await sleep(20);
  }
  return seen;
}

T("U toggles unread and S toggles the star on the cursor row, silently; repeated presses keep toggling and stick", { covers: ["triage.unread@list", "triage.star@list"] }, async (app) => {
  let s = await app.state();
  const a = s.rows[0];
  const startUnread = a.unread;
  for (let i = 1; i <= 3; i++) {
    await app.press(key("triage.unread"));
    s = await app.until((x) => x.rows[0].unread === (i % 2 ? !startUnread : startUnread), `U #${i}`);
    assert.equal(s.rows[0].id, a.id, "the row stays (U does not remove it)");
    assert.deepEqual(s.toasts, [], "U is silent");
    await sleep(120); // let this write reach the (mock) server before the next press
  }
  assert.deepEqual(await watchFlag(app, a.id, "unread", 1500), [!startUnread], "the unread state sticks while the writes settle");
  for (let i = 1; i <= 3; i++) {
    await app.press(key("triage.star"));
    s = await app.until((x) => x.rows[0].starred === (i % 2 === 1), `S #${i}`);
    assert.deepEqual(s.toasts, [], "S is silent");
    await sleep(120);
  }
  assert.deepEqual(await watchFlag(app, a.id, "starred", 1500), [true], "the star sticks while the writes settle");
  assert.equal((await app.state()).cursor.id, a.id, "cursor did not move");
  await app.press("g s");
  await app.until((x) => x.title === "Starred" && x.rows.find((r) => r.id === a.id)?.starred, "row is in Starred");
});

T("Fast U U U and S S S (no pause, as typed): the row ends toggled once and never shows a rolled-back state", { covers: ["triage.unread@list", "triage.star@list"] }, async (app) => {
  const a = (await app.state()).rows[0];
  await app.press("u", "u", "u");
  const u = await watchFlag(app, a.id, "unread", 2000);
  await app.press("s", "s", "s");
  const st = await watchFlag(app, a.id, "starred", 2000);
  assert.deepEqual(u, [!a.unread], `U U U: unread went ${JSON.stringify(u)} after the last press (expected to settle on ${!a.unread} at once and stay)`);
  assert.deepEqual(st, [!a.starred], `S S S: starred went ${JSON.stringify(st)} after the last press`);
});

T("L opens the Move picker for the cursor row; ↓ ↑ ⌃N ⌃P move the active folder; Esc moves nothing; Enter moves", { covers: ["triage.move@list", "movePicker.keys@move-picker", "triage.undo@list"] }, async (app) => {
  let s = await app.state();
  const a = s.rows[0]; // t0-acc2: the Microsoft 365 account (folders)
  await app.press(key("triage.move"));
  s = await app.until((x) => x.dialogs.includes("Move or label"), "Move picker open");
  let x = await extras(app);
  assert.equal(x.picker.head, "Move 1 conversation");
  const first = x.picker.active;
  assert.ok(first, "an active folder");
  const order = await app.eval(() => [...document.querySelectorAll("#picker-list [role=option]")].map((e) => e.id));
  assert.ok(order.length >= 4, `folders listed: ${order}`);
  const at = async () => (await extras(app)).picker.active;
  await app.press("down");
  assert.equal(await at(), order[1], "↓");
  await app.press("ctrl+n");
  assert.equal(await at(), order[2], "⌃N");
  await app.press("up");
  assert.equal(await at(), order[1], "↑");
  await app.press("ctrl+p");
  assert.equal(await at(), order[0], "⌃P");
  await app.press("up");
  assert.equal(await at(), order[0], "↑ stops at the first");
  await app.press("escape");
  s = await app.until((x) => !x.dialogs.length, "picker closed");
  assert.ok(ids(s).includes(a.id), "Esc moved nothing");

  // Enter on a filtered folder moves there.
  await app.press(key("triage.move"));
  await app.until((x) => x.dialogs.includes("Move or label"), "Move picker open again");
  await app.type("clients");
  x = await untilX(app, (e) => /clients/i.test(e.picker.active ?? ""), "Clients active");
  await app.press("enter");
  s = await app.until((x) => !x.dialogs.length && !ids(x).includes(a.id), "moved out of the Inbox");
  assert.ok(s.toasts.some((t) => /Clients|Moved/i.test(t)), `toast: ${JSON.stringify(s.toasts)}`);
  await app.press("z");
  await app.until((x) => ids(x).includes(a.id), "Z put it back");
});

T("Move picker on a Gmail row: ⇧Enter adds the label only (row stays in the Inbox); Enter moves (row leaves)", { covers: ["movePicker.keys@move-picker", "triage.move@list"] }, async (app) => {
  let s = await app.state();
  const i = s.rows.findIndex((r) => r.id.endsWith("-acc1"));
  assert.ok(i >= 0, "fixture: a Gmail (acc1) row in the Inbox");
  for (let k = 0; k < i; k++) await app.press("j");
  s = await app.until((x) => x.cursor.index === i, "cursor on the Gmail row");
  const a = s.cursor;
  await app.press("l");
  await app.until((x) => x.dialogs.includes("Move or label"), "picker");
  await app.type("receipts");
  await untilX(app, (e) => /receipts/.test(e.picker.active ?? ""), "Receipts label active");
  await app.press("shift+enter");
  s = await app.until((x) => !x.dialogs.length, "picker closed");
  await sleep(300);
  s = await app.state();
  assert.ok(ids(s).includes(a.id), "⇧Enter: labelled only, still in the Inbox");
  assert.ok(s.toasts.length, "a toast says what happened");

  await app.press("l");
  await app.until((x) => x.dialogs.includes("Move or label"), "picker");
  await app.type("travel");
  await untilX(app, (e) => /travel/.test(e.picker.active ?? ""), "Travel label active");
  await app.press("enter");
  await app.until((x) => !x.dialogs.length && !ids(x).includes(a.id), "Enter: moved to Travel, out of the Inbox");
});

T("M mutes the cursor row: archived with the mute toast, muted glyph in All mail; M there unmutes", { covers: ["thread.mute@list"] }, async (app) => {
  let s = await app.state();
  await app.press("j");
  s = await app.until((x) => x.cursor.index === 1, "cursor on row 1");
  const a = s.cursor;
  await app.press(key("thread.mute"));
  s = await app.until((x) => !ids(x).includes(a.id), "muted row left the Inbox");
  assert.ok(s.toasts.some((t) => /Muted · later replies skip the inbox/.test(t)), JSON.stringify(s.toasts));
  await app.press("g a");
  s = await app.until((x) => x.title === "All mail" && x.rows.find((r) => r.id === a.id)?.muted, "muted glyph in All mail");
  const idx = s.rows.findIndex((r) => r.id === a.id);
  for (let k = 0; k < idx; k++) await app.press("j");
  s = await app.until((x) => x.cursor.id === a.id, "cursor on the muted row");
  await app.press("m");
  s = await app.until((x) => !x.rows.find((r) => r.id === a.id)?.muted, "M again unmutes");
  assert.ok(s.toasts.some((t) => /Unmuted/.test(t)), JSON.stringify(s.toasts));
});

T("Z after M unmutes and puts the row back in the Inbox", { covers: ["thread.mute@list", "triage.undo@list"] }, async (app) => {
  let s = await app.state();
  const a = s.rows[0];
  await app.press("m");
  await app.until((x) => !ids(x).includes(a.id), "muted");
  await app.press("z");
  s = await app.until((x) => ids(x).includes(a.id), "back in the Inbox");
  assert.ok(!s.rows.find((r) => r.id === a.id).muted, "not muted any more");
  assert.ok(s.toasts.some((t) => /unmuted/i.test(t)), JSON.stringify(s.toasts));
});

T("Palette 'Unmute' unmutes a muted row; on a row that is not muted it says 'Not muted'", { covers: ["thread.unmute@palette"] }, async (app) => {
  const unmuteViaPalette = async () => {
    await app.press("mod+k");
    await app.until((x) => x.dialogs.includes("Command palette"), "palette");
    await app.type("unmute");
    await sleep(150);
    await app.press("enter");
    await app.until((x) => !x.dialogs.length, "palette closed");
  };
  let s = await app.state();
  const a = s.rows[0];
  await unmuteViaPalette();
  await app.until((x) => x.toasts.some((t) => /Not muted/.test(t)), "'Not muted'");
  assert.ok(ids(await app.state()).includes(a.id), "nothing else happened");

  await app.press("m");
  await app.until((x) => !ids(x).includes(a.id), "muted");
  await app.press("g a");
  s = await app.until((x) => x.title === "All mail" && x.rows.some((r) => r.id === a.id && r.muted), "All mail shows it muted");
  const idx = s.rows.findIndex((r) => r.id === a.id);
  for (let k = 0; k < idx; k++) await app.press("j");
  await app.until((x) => x.cursor.id === a.id, "cursor on it");
  await unmuteViaPalette();
  s = await app.until((x) => !x.rows.find((r) => r.id === a.id)?.muted, "unmuted");
  assert.ok(s.toasts.some((t) => /Unmuted/.test(t)), JSON.stringify(s.toasts));
});

T("H opens 'Remind me · if no reply'; ↓ ↑ ⌃N ⌃P move the active time; Esc sets nothing; Enter sets it, the row leaves the Inbox and is in Reminders", { covers: ["snooze.open@list", "whenPicker.keys@when-picker"] }, async (app) => {
  let s = await app.state();
  const a = s.rows[0];
  await app.press(key("snooze.open"));
  s = await app.until((x) => x.dialogs.includes("Remind me"), "When picker");
  assert.equal(await modeOf(app), "if no reply", "the default mode");
  const order = await app.eval(() => [...document.querySelectorAll("#when-list [role=option]")].map((e) => e.id));
  assert.ok(order.length >= 3, `presets: ${order}`);
  const at = async () => (await extras(app)).picker.active;
  assert.equal(await at(), order[0]);
  await app.press("down");
  assert.equal(await at(), order[1], "↓");
  await app.press("ctrl+n");
  assert.equal(await at(), order[2], "⌃N");
  await app.press("up");
  assert.equal(await at(), order[1], "↑");
  await app.press("ctrl+p");
  assert.equal(await at(), order[0], "⌃P");
  await app.press("escape");
  s = await app.until((x) => !x.dialogs.length, "Esc closed it");
  await sleep(200);
  assert.ok(ids(await app.state()).includes(a.id), "Esc snoozed nothing");

  await app.press("h");
  await app.until((x) => x.dialogs.includes("Remind me"), "When picker again");
  await app.press("down");
  await app.press("enter");
  s = await app.until((x) => !x.dialogs.length && !ids(x).includes(a.id), "set: row left the Inbox");
  assert.ok(s.toasts.some((t) => /^Reminder .+ · if no reply$/.test(t)), JSON.stringify(s.toasts));
  assert.equal(s.cursor.id, s.rows[0].id, "cursor on the next row");
  await app.press("g h");
  await app.until((x) => x.title === "Reminders", "Reminders view");
  const x = await untilX(app, (e) => e.snz.length === 1, "one reminder row");
  assert.equal(x.snz[0].subject, a.subject);
  assert.match(x.snz[0].due, /^Back in your Inbox .+, unless someone writes first/);
});

/** The mode in the open picker's header ("if no reply" / "regardless"). */
const modeOf = (app) => app.eval(() => document.querySelector("[role=dialog].when .when-mode")?.textContent.replace(/^\s*·\s*/, "").trim() ?? null);
/** The picker's "Reminder <time> · <mode>" toast for a unix time, formatted in the page (its
 *  zone) the way the picker's presets are (lib/when formatWhen: "Tomorrow 9:00 AM"). */
const remindToast = (app, unix, mode = "if no reply") =>
  app.eval(
    ([u, m]) => {
      const d = new Date(u * 1000);
      const now = new Date();
      const WD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
      const MO = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      const p = (n) => String(n).padStart(2, "0");
      const dn = (x) => Math.round(Date.UTC(x.getFullYear(), x.getMonth(), x.getDate()) / 86400000);
      const diff = dn(d) - dn(now);
      const h = d.getHours();
      const t = `${h % 12 === 0 ? 12 : h % 12}:${p(d.getMinutes())} ${h < 12 ? "AM" : "PM"}`;
      const md = `${MO[d.getMonth()]} ${d.getDate()}`;
      const w =
        diff === 0 ? `Today ${t}`
        : diff === 1 ? `Tomorrow ${t}`
        : diff >= 2 && diff <= 6 ? `${WD[d.getDay()]} ${t}`
        : diff > 6 && d.getFullYear() === now.getFullYear() ? `${WD[d.getDay()]}, ${md}, ${t}`
        : `${md}, ${d.getFullYear()}, ${t}`;
      return `Reminder ${w} · ${m}`;
    },
    [unix, mode],
  );

/** The When picker: field value, the live line, preset labels. */
const when = (app) =>
  app.eval(() => {
    const w = document.querySelector("[role=dialog].when");
    const r = w?.querySelector(".when-resolved");
    return w
      ? {
          value: w.querySelector("input")?.value ?? null,
          focused: document.activeElement === w.querySelector("input"),
          ok: !!r?.classList.contains("is-ok"),
          bad: !!r?.classList.contains("is-bad"),
          text: (r?.textContent ?? "").replace(/\s+/g, " ").trim(),
          label: (w.querySelector(".when-resolved-label")?.textContent ?? "").replace(/\s+/g, " ").trim(),
          /** The list-row label the toast uses ("Thu, Dec 17, 10:24 AM"). */
          dataLabel: r?.getAttribute("data-label") ?? "",
          flags: [...w.querySelectorAll(".when-flag")].map((e) => e.textContent.trim()),
          presets: [...w.querySelectorAll(".when-item .when-at")].map((e) => e.textContent.trim()),
          /** Each preset's time (unix s). */
          presetsAt: [...w.querySelectorAll(".when-item")].map((e) => Number(e.getAttribute("data-at"))),
          /** The typed time (unix s), when it reads. */
          at: Number(r?.getAttribute("data-at") || 0),
          hint: (w.querySelector(".picker-foot")?.textContent ?? "").replace(/\s+/g, " ").trim(),
        }
      : null;
  });

T("Remind me: typing '2w' types (the 2 never picks preset 2, it previews 14:00); the row stays until ↵; the line shows '2w → <date>'; ↵ snoozes two weeks out", { covers: ["snooze.open@list", "whenPicker.typed@when-picker"] }, async (app) => {
  let s = await app.state();
  const a = s.rows[0];
  await app.press("h");
  await app.until((x) => x.dialogs.includes("Remind me"), "When picker");
  let w = await when(app);
  assert.ok(w.focused, "the caret is in the time field");
  assert.match(w.text, /Type a time, or ⌘1–⌘\d/, `hint line: ${w.text}`);
  assert.match(w.hint, /⌘1–⌘\d/, `footer: ${w.hint}`);
  await app.type("2");
  await sleep(250);
  s = await app.state();
  assert.ok(s.dialogs.includes("Remind me"), "the 2 did not pick a preset: the picker is open");
  assert.ok(ids(s).includes(a.id), "nothing snoozed");
  w = await when(app);
  assert.equal(w.value, "2");
  assert.ok(w.ok && /2 → .*14:00/.test(w.label), `"2" alone is a bare hour, 14:00 (0.2.11): ${w.label}`);
  await app.type("x");
  w = await when(app);
  assert.ok(w.bad && /Can.t read “2x” — /.test(w.text), `"2x" says why: ${w.text}`);
  await app.press("enter");
  await sleep(200);
  s = await app.state();
  assert.ok(s.dialogs.includes("Remind me") && ids(s).includes(a.id), "↵ on '2x' does nothing (no preset)");
  await app.press("backspace");
  await app.type("w");
  w = await when(app);
  assert.equal(w.value, "2w");
  // Two calendar weeks on, same clock time ("Thu, Dec 17, 10:24 AM", or "Dec 17, 2027, …" across a year).
  const want = await app.eval(() => {
    const d = new Date();
    d.setDate(d.getDate() + 14);
    return `${d.getDate()} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getMonth()]}`;
  });
  assert.ok(w.ok && w.label.startsWith("2w →") && w.label.includes(want), `preview ${w.label} names ${want}`);
  assert.ok(ids(await app.state()).includes(a.id), "the row stays until ↵");
  const want2 = await remindToast(app, w.at);
  await app.press("enter");
  s = await app.until((x) => !x.dialogs.length && !ids(x).includes(a.id), "set: the row left the Inbox");
  assert.ok(s.toasts.some((t) => t === want2), `toast: ${s.toasts} (want ${want2})`);
});

T("Remind me: every digit typed keeps the picker open (regression: a digit used to pick a preset and snooze)", { covers: ["whenPicker.typed@when-picker"] }, async (app) => {
  const a = (await app.state()).rows[0];
  await app.press("h");
  await app.until((x) => x.dialogs.includes("Remind me"), "When picker");
  for (const d of "123456789") {
    await app.press(d);
    const s = await app.state();
    assert.ok(s.dialogs.includes("Remind me") && ids(s).includes(a.id), `after ${d}: picker open, nothing snoozed`);
  }
  assert.equal((await when(app)).value, "123456789");
  await app.press("escape");
  const s = await app.until((x) => !x.dialogs.length, "Esc closed it");
  await sleep(150);
  assert.ok(ids(await app.state()).includes(a.id), "Esc snoozed nothing");
});

T("Remind me: while an input method is composing, ↵ / ↑↓ / Esc belong to it (no snooze, no highlight move, picker stays)", { covers: ["whenPicker.keys@when-picker"] }, async (app) => {
  const a = (await app.state()).rows[0];
  await app.press("h");
  await app.until((x) => x.dialogs.includes("Remind me"), "When picker");
  await app.type("2w");
  assert.ok((await when(app)).ok, "2w parses");
  const activeIdx = () => app.eval(() => [...document.querySelectorAll(".when-item")].findIndex((e) => e.classList.contains("is-active")));
  const before = await activeIdx();
  const mode0 = await modeOf(app);
  for (const key of ["ArrowDown", "Enter", "Escape", "Tab"]) {
    const prevented = await app.eval((k) => {
      const el = document.querySelector("[role=dialog].when input");
      const ev = new KeyboardEvent("keydown", { key: k, isComposing: true, bubbles: true, cancelable: true });
      el.dispatchEvent(ev);
      return ev.defaultPrevented;
    }, key);
    assert.equal(prevented, false, `composing ${key} is left to the input method`);
  }
  await sleep(200);
  const s = await app.state();
  assert.ok(s.dialogs.includes("Remind me") && ids(s).includes(a.id), "nothing snoozed, picker open");
  assert.equal(await activeIdx(), before, "the highlight did not move");
  assert.equal(await modeOf(app), mode0, "a composing Tab does not switch the mode");
  assert.equal((await when(app)).value, "2w");
  await app.press("escape");
  await app.until((x) => !x.dialogs.length, "a real Esc closes it");
});

for (const n of [1, 2, 3]) {
  T(`Remind me: ⌘${n} picks preset ${n}`, { covers: ["whenPicker.presets@when-picker"] }, async (app) => {
    const a = (await app.state()).rows[0];
    await app.press("h");
    await app.until((x) => x.dialogs.includes("Remind me"), "When picker");
    const at = (await when(app)).presetsAt;
    assert.ok(at.length >= n, `presets: ${at}`);
    const want = await remindToast(app, at[n - 1]);
    await app.press(`mod+${n}`);
    const s = await app.until((x) => !x.dialogs.length && !ids(x).includes(a.id), "set");
    assert.ok(s.toasts.some((t) => t === want), `toast ${s.toasts} names preset ${n} (${want})`);
  });
}

T("Remind me: ⌘2 picks preset 2 even with text in the field; ↓↓ + ↵ picks the highlighted one", { covers: ["whenPicker.presets@when-picker", "whenPicker.keys@when-picker"] }, async (app) => {
  let a = (await app.state()).rows[0];
  await app.press("h");
  await app.until((x) => x.dialogs.includes("Remind me"), "When picker");
  const want = await remindToast(app, (await when(app)).presetsAt[1]);
  await app.type("fri");
  await app.press("mod+2");
  let s = await app.until((x) => !x.dialogs.length && !ids(x).includes(a.id), "⌘2 set");
  assert.ok(s.toasts.some((t) => t === want), `toast ${s.toasts} (want ${want})`);
  a = s.rows[0];
  await app.press("h");
  await app.until((x) => x.dialogs.includes("Remind me"), "When picker again");
  const want3 = await remindToast(app, (await when(app)).presetsAt[2]);
  await app.press("down", "down");
  await app.press("enter");
  s = await app.until((x) => !x.dialogs.length && !ids(x).includes(a.id), "↓↓↵ set");
  assert.ok(s.toasts.some((t) => t === want3), `toast ${s.toasts} names preset 3 (${want3})`);
});

T("Remind me reads the owner's examples (preview and flags) and ↵ on 'tom' sets it for tomorrow 09:00", { covers: ["snooze.open@list", "whenPicker.typed@when-picker"] }, async (app) => {
  const a = (await app.state()).rows[0];
  await app.press("h");
  await app.until((x) => x.dialogs.includes("Remind me"), "When picker");
  const cases = [
    ["tom morn sg time", /^tom morn sg time → Thu 3 Dec, 09:00 SGT · 01:00 your time \(UTC\)$/],
    ["2d3pmgmt", /^2d3pmgmt → Fri 4 Dec, 15:00 GMT · in 2 days$/],
    ["td3p", /^td3p → Wed 2 Dec, 15:00 · today$/],
    ["tom 10 EDT", /^tom 10 EDT → Thu 3 Dec, 10:00 EST · 15:00 your time \(UTC\)$/],
    ["later", /^later → Wed 2 Dec, 13:(00|15) · today$/],
  ];
  for (const [input, want] of cases) {
    await app.press("mod+a");
    await app.type(input);
    const w = await when(app);
    assert.ok(w.ok && want.test(w.label), `"${input}": ${w.label}`);
  }
  assert.ok((await when(app)).flags.length === 0, "later: no flags");
  await app.press("mod+a");
  await app.type("tom 10 EDT");
  assert.ok((await when(app)).flags.some((f) => /typed EDT; New York is on EST that day/.test(f)), "EDT in December is flagged");
  await app.press("mod+a");
  await app.type("td 9am");
  const w = await when(app);
  assert.ok(w.bad && /09:00 today has passed/.test(w.text), `a named day is never moved: ${w.text}`);
  await app.press("enter");
  await sleep(150);
  assert.ok(ids(await app.state()).includes(a.id), "↵ on an unreadable time snoozes nothing");
  await app.press("mod+a");
  await app.type("tom");
  await app.press("enter");
  const s = await app.until((x) => !x.dialogs.length && !ids(x).includes(a.id), "set");
  assert.ok(s.toasts.some((t) => t === "Reminder Tomorrow 9:00 AM · if no reply"), `toast ${s.toasts}`);
});

/** Sent (G T): conversations outside every inbox. */
async function openSent(app) {
  await app.press("g t");
  return app.until((x) => x.title === "Sent" && x.rows.length > 1, "Sent listed");
}

/** H + a typed time on the cursor row, in the current view. */
async function remindCursor(app, input) {
  await app.press("h");
  await app.until((x) => x.dialogs.includes("Remind me") || x.dialogs.includes("Change reminder"), "Remind picker");
  await app.type(input);
  await app.press("enter");
  return app.until((x) => !x.dialogs.length, "picker closed");
}

const bellOn = (app, id) => app.eval((tid) => !!document.querySelector(`.tl [data-thread-id="${tid}"] .row-remind`), id);
const pickerHead = (app) => app.eval(() => document.querySelector("[role=dialog].when .when-head")?.textContent ?? "");
const focusedOpt = (app) => app.eval(() => document.activeElement?.getAttribute("data-opt") ?? null);

T("H outside the Inbox (Sent): the same picker; nothing leaves, the bell shows; H again edits it ('Change reminder', Now …); Tab / ⌘⇧H switch the mode (saved on ↵ only, Esc leaves it); ⇧Tab → Remove clears it", { covers: ["snooze.open@list", "remindPicker.options@when-picker", "remindPicker.mode@when-picker", "remindPicker.edit@when-picker"], query: { focusmix: "0" } }, async (app) => {
  let s = await openSent(app);
  const a = s.cursor;
  await remindCursor(app, "tom 9am");
  s = await app.until((x) => x.toasts.some((t) => t === "Reminder Tomorrow 9:00 AM · if no reply"), "toast");
  await waitFor(app, () => bellOn(app, a.id), "bell on the row");
  assert.ok(ids(s).includes(a.id), "nothing leaves Sent");
  await app.press("h");
  await app.until((x) => x.dialogs.includes("Change reminder"), "H on a conversation with a reminder edits it");
  assert.match(await pickerHead(app), /Now Tomorrow 9:00 AM/);
  assert.equal(await modeOf(app), "if no reply");
  // Tab switches the mode; nothing is saved until ↵, so Esc leaves the reminder as it was.
  await app.press("tab");
  await waitFor(app, async () => (await modeOf(app)) === "regardless", "Tab: regardless");
  assert.equal((await when(app)).focused, true, "the caret stays in the time field");
  await waitFor(app, async () => /↵ Keep Tomorrow 9:00 AM, regardless/.test((await when(app)).text), "↵ would keep the time with the new mode");
  await app.press("escape");
  await app.until((x) => !x.dialogs.length, "Esc closes");
  await app.press("h");
  await app.until((x) => x.dialogs.includes("Change reminder"), "edit again");
  assert.equal(await modeOf(app), "if no reply", "Esc saved nothing");
  // A click on the header leaves the caret in the field: the next Tab switches at once.
  await app.eval(() => {
    const el = document.querySelector("[role=dialog].when .when-title");
    el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await app.press("tab");
  await waitFor(app, async () => (await modeOf(app)) === "regardless", "one Tab after a click on the header");
  // ↵ with nothing typed keeps the time and saves the mode.
  await app.press("enter");
  await app.until((x) => !x.dialogs.length && x.toasts.some((t) => t === "Reminder Tomorrow 9:00 AM · regardless"), "kept, now regardless");
  assert.ok(ids(await app.state()).includes(a.id), "still in Sent");
  await app.press("h");
  await app.until((x) => x.dialogs.includes("Change reminder"), "edit again");
  assert.equal(await modeOf(app), "regardless", "saved");
  assert.match(await pickerHead(app), /Now Tomorrow 9:00 AM/);
  await app.press("mod+shift+h");
  await waitFor(app, async () => (await modeOf(app)) === "if no reply", "⌘⇧H: back to if no reply");
  await app.press("tab");
  await waitFor(app, async () => (await modeOf(app)) === "regardless", "Tab again: regardless");
  // ⇧Tab: the options row (If no reply, Regardless, Remove reminder); ← → move; ↑ back to the field.
  await app.press("shift+tab");
  await waitFor(app, async () => (await focusedOpt(app)) === "ifNoReply", "⇧Tab: the options row");
  await app.press("up");
  await waitFor(app, async () => (await when(app)).focused, "↑: back to the field");
  await app.press("shift+tab");
  await app.press("right", "right");
  assert.equal(await focusedOpt(app), "remove");
  await app.press("enter");
  s = await app.until((x) => !x.dialogs.length && x.toasts.some((t) => t === "Reminder removed"), "removed");
  await waitFor(app, async () => !(await bellOn(app, a.id)), "bell gone");
  // Z puts it back; ⌫ in the picker's empty field removes it too.
  await app.press("z");
  await waitFor(app, () => bellOn(app, a.id), "Z: the bell is back");
  await app.press("h");
  await app.until((x) => x.dialogs.includes("Change reminder"), "it has its reminder again");
  assert.match((await when(app)).hint, /⌫ Remove/);
  await app.press("backspace");
  await app.until((x) => !x.dialogs.length && x.toasts.some((t) => t === "Reminder removed"), "⌫ removed it");
  await waitFor(app, async () => !(await bellOn(app, a.id)), "bell gone again");
  await app.press("h");
  await app.until((x) => x.dialogs.includes("Remind me"), "without a reminder: 'Remind me' again");
  assert.doesNotMatch(await pickerHead(app), /Now /);
  assert.doesNotMatch((await when(app)).hint, /⌫ Remove/, "no Remove without a reminder");
  await app.press("backspace");
  assert.ok((await app.state()).dialogs.includes("Remind me"), "⌫ in an empty field with no reminder does nothing");
  await app.press("escape");
});

T("Remind me picker: Tab switches if no reply ↔ regardless and the pressed button follows; ↵ sets a 'regardless' reminder", { covers: ["remindPicker.mode@when-picker", "snooze.open@list"] }, async (app) => {
  const a = (await app.state()).rows[0];
  await app.press("h");
  await app.until((x) => x.dialogs.includes("Remind me"), "picker");
  const pressed = () => app.eval(() => document.querySelector("[role=dialog].when .when-opt.is-on")?.getAttribute("data-opt") ?? null);
  assert.equal(await pressed(), "ifNoReply");
  const foot = (await when(app)).hint;
  assert.match(foot, /Tab if no reply \/ regardless/, foot);
  await app.press("tab");
  await waitFor(app, async () => (await modeOf(app)) === "regardless" && (await pressed()) === "regardless", "Tab: regardless, pressed");
  await app.press("tab");
  await waitFor(app, async () => (await modeOf(app)) === "if no reply" && (await pressed()) === "ifNoReply", "Tab: if no reply again");
  await app.press("tab");
  await app.type("tom");
  await app.press("enter");
  const s = await app.until((x) => !x.dialogs.length && !ids(x).includes(a.id), "set");
  assert.ok(s.toasts.some((t) => t === "Reminder Tomorrow 9:00 AM · regardless"), `toast ${s.toasts}`);
});

T("Z right after H brings the conversation back and removes the reminder; Z after H on a reminded one puts the old reminder back", { covers: ["triage.undo@list", "snooze.open@list"] }, async (app) => {
  let s = await app.state();
  const a = s.rows[0];
  await remindCursor(app, "tom");
  s = await app.until((x) => !ids(x).includes(a.id), "left the Inbox");
  await app.press("z");
  s = await app.until((x) => ids(x).includes(a.id) && x.toasts.some((t) => t === "Reminder removed"), "Z: back, reminder removed");
  await app.press("g h");
  await app.until((x) => x.title === "Reminders", "Reminders");
  await waitFor(app, async () => app.eval(() => document.body.textContent.includes("No reminders.")), "nothing left in Reminders");
  // A reminded conversation outside the inbox: H again replaces it; Z puts the first one back.
  s = await openSent(app);
  const b = s.cursor;
  await remindCursor(app, "tom 9am");
  await waitFor(app, () => bellOn(app, b.id), "bell");
  await remindCursor(app, "fri 5pm");
  await app.until((x) => x.toasts.some((t) => /^Reminder Fri 5:00 PM/.test(t)), "changed");
  await app.press("z");
  await app.until((x) => x.toasts.some((t) => t === "Reminder put back"), "Z");
  await app.press("h");
  await app.until((x) => x.dialogs.includes("Change reminder"), "still has a reminder");
  await waitFor(app, async () => /Now Tomorrow 9:00 AM/.test(await pickerHead(app)), "the first reminder is back");
  await app.press("escape");
});

T("Reminders (G H): one list with the bell and the mode; H changes a time; ⌫ removes one (an Inbox one comes back: 'Reminder removed · back in your Inbox')", { covers: ["go.snoozed@list", "snooze.open@snoozed", "snooze.cancel@snoozed"], query: { focusmix: "0" } }, async (app) => {
  const inboxRow = (await app.state()).rows[0];
  await remindCursor(app, "tom");
  await app.until((x) => !ids(x).includes(inboxRow.id), "left the Inbox");
  await openSent(app);
  await remindCursor(app, "2d");
  await app.press("g h");
  await app.until((x) => x.title === "Reminders", "Reminders view");
  const rows = () => app.eval(() => [...document.querySelectorAll(".snz-row")].map((r) => `${r.getAttribute("data-kind")}|${r.querySelector(".snz-kind")?.textContent}|${!!r.querySelector(".snz-due svg")}`));
  await waitFor(app, async () => (await rows()).length === 2, "two rows");
  assert.deepEqual(await rows(), ["away|if no reply|true", "watch|if no reply|true"], "soonest first, both with the bell and the mode");
  await app.press("j");
  await app.press("h");
  await app.until((x) => x.dialogs.includes("Change reminder"), "H on a row");
  await app.press("tab");
  await waitFor(app, async () => (await modeOf(app)) === "regardless", "Tab switches the row's mode");
  await app.type("tom 8am");
  await app.press("enter");
  await waitFor(app, async () => JSON.stringify(await rows()) === JSON.stringify(["watch|regardless|true", "away|if no reply|true"]), "moved first, now regardless");
  await app.press("j");
  await app.press(key("snooze.cancel"));
  await waitFor(app, async () => JSON.stringify(await rows()) === JSON.stringify(["watch|regardless|true"]), "⌫ removed the cursor one");
  await app.until((x) => x.toasts.some((t) => t === "Reminder removed · back in your Inbox"), "the Inbox one comes back");
  await app.press("g i");
  await app.until((x) => x.title === "Inbox" && ids(x).includes(inboxRow.id), "back in the Inbox");
});

T("Reminders (G H): Z puts back a reminder removed with ⌫ (an Inbox one leaves the Inbox again) and the old time after H changed it", { covers: ["triage.undo@snoozed", "snooze.cancel@snoozed", "snooze.open@snoozed"] }, async (app) => {
  const a = (await app.state()).rows[0];
  await remindCursor(app, "tom");
  await app.until((x) => !ids(x).includes(a.id), "left the Inbox");
  await app.press("g h");
  await app.until((x) => x.title === "Reminders", "Reminders view");
  const rows = () => app.eval(() => [...document.querySelectorAll(".snz-row")].map((r) => `${r.getAttribute("data-kind")}|${r.querySelector(".snz-due")?.textContent.trim()}`));
  await waitFor(app, async () => JSON.stringify(await rows()) === JSON.stringify(["away|Tomorrow 9:00 AM"]), "one row, tomorrow 9:00");
  await app.press(key("snooze.cancel"));
  await app.until((x) => x.toasts.some((t) => t === "Reminder removed · back in your Inbox"), "removed");
  await waitFor(app, async () => (await rows()).length === 0, "gone from Reminders");
  await app.press("z");
  await app.until((x) => x.toasts.some((t) => t === "Reminder put back"), "Z in Reminders");
  await waitFor(app, async () => JSON.stringify(await rows()) === JSON.stringify(["away|Tomorrow 9:00 AM"]), "back, same time");
  // H changes the time; Z puts the old one back.
  await app.press("h");
  await app.until((x) => x.dialogs.includes("Change reminder"), "Change reminder");
  await app.type("fri 5pm");
  await app.press("enter");
  await waitFor(app, async () => JSON.stringify(await rows()) === JSON.stringify(["away|Fri 5:00 PM"]), "changed");
  await app.press("z");
  await waitFor(app, async () => JSON.stringify(await rows()) === JSON.stringify(["away|Tomorrow 9:00 AM"]), "Z: the old time");
  // Nothing left to undo here: the Inbox still does not show it (it is away again).
  await app.press("g i");
  await app.until((x) => x.title === "Inbox", "Inbox");
  await sleep(300);
  assert.ok(!ids(await app.state()).includes(a.id), "away again after Z");
});

T("H on mail you only received (All mail): back at its time marked 'Reminder'; on a message you sent (Sent): 'No reply · sent …'", { covers: ["snooze.open@list"], query: { focusmix: "0" } }, async (app) => {
  let s = await app.state();
  await app.press("g a");
  s = await app.until((x) => x.title === "All mail" && x.rows.length > 5, "All mail");
  const pick = await app.eval((rs) => rs.find((id) => { const i = window.__peregrineMock.threadInfo(id); return i && i.role !== "inbox" && !i.fromMe; }) ?? null, ids(s).slice(0, 40));
  assert.ok(pick, "an archived conversation I only received");
  while ((await app.state()).cursor.id !== pick) await app.press("j");
  await remindCursor(app, "tom");
  await waitFor(app, () => bellOn(app, pick), "the bell, nothing leaves");
  s = await openSent(app);
  const mine = s.cursor.id;
  await remindCursor(app, "tom");
  await waitFor(app, () => bellOn(app, mine), "bell in Sent");
  await app.eval(() => window.__peregrineMock.fireFollowUps());
  await app.press("g i");
  await app.until((x) => x.title === "Inbox" && ids(x).includes(pick) && ids(x).includes(mine), "both back in the Inbox");
  const pill = (id) => app.eval((tid) => document.querySelector(`.tl [data-thread-id="${tid}"] .row-returned`)?.textContent.replace(/\s+/g, " ").trim() ?? null, id);
  await waitFor(app, async () => (await pill(pick)) === "Reminder", "received: 'Reminder'");
  await waitFor(app, async () => /^No reply · sent /.test((await pill(mine)) ?? ""), "sent: 'No reply · sent …'");
});

T("Palette: 'snooze' and 'remind me' find H's 'Remind me…' (once; the old palette-only alias is not listed); 'unsnooze' finds 'Remove reminder'", { covers: ["remind.open@palette"] }, async (app) => {
  const titles = () => app.eval(() => [...document.querySelectorAll(".pal-list [role=option] .pal-title")].map((e) => e.textContent.trim()));
  await app.press("mod+k");
  await app.until((x) => x.dialogs.includes("Command palette"), "palette");
  for (const [q, want] of [["snooze", "Remind me…"], ["remind me", "Remind me…"], ["unsnooze", "Remove reminder (in Reminders)"]]) {
    await app.press("mod+a");
    await app.type(q);
    const t = await waitFor(app, async () => {
      const x = await titles();
      return x.includes(want) ? x : null;
    }, `"${q}" finds ${want}`);
    assert.ok(!t.some((x) => /alias/i.test(x)), `no alias row for "${q}": ${t}`);
    assert.equal(t.filter((x) => x === "Remind me…").length <= 1, true, `listed once: ${t}`);
  }
  await app.press("escape");
  await app.until((x) => !x.dialogs.length, "closed");
});

T("⌫ in the list does nothing (snooze.cancel only exists in Reminders)", { covers: ["snooze.cancel@list"] }, async (app) => {
  await app.press("j");
  await app.unchanged(() => app.press(key("snooze.cancel")), fp, "list after ⌫");
});

// ── selection ───────────────────────────────────────────────────────────

T("X checks and unchecks the cursor row; ⇧J/⇧↓ extend down, ⇧K/⇧↑ extend up; the header counts them", { covers: ["select.toggle@list", "select.extendDown@list", "select.extendUp@list", "select.extendDown@selection", "select.extendUp@selection"] }, async (app) => {
  let s = await app.state();
  const r = ids(s);
  await app.press(key("select.toggle"));
  s = await app.until((x) => x.rows[0].checked, "X checks row 0");
  assert.equal(selectedOf(s), 1, `header: ${s.subtitle}`);
  await app.press("x");
  s = await app.until((x) => !x.rows[0].checked, "X again unchecks");
  assert.equal(selectedOf(s), 0);

  await app.press("shift+j");
  s = await app.until((x) => x.cursor.index === 1, "⇧J moves down");
  assert.deepEqual(checkedIds(s), r.slice(0, 2));
  await app.press("shift+down");
  s = await app.until((x) => x.cursor.index === 2, "⇧↓ moves down");
  assert.deepEqual(checkedIds(s), r.slice(0, 3));
  assert.equal(selectedOf(s), 3);
  // Extending back over checked rows keeps them checked.
  await app.press("shift+k");
  s = await app.until((x) => x.cursor.index === 1, "⇧K moves up");
  assert.deepEqual(checkedIds(s), r.slice(0, 3));

  // From an unchecked row, ⇧K and ⇧↑ check upward.
  await app.press("j", "j", "j", "j"); // cursor 5
  s = await app.until((x) => x.cursor.index === 5, "cursor on row 5");
  await app.press("shift+k");
  s = await app.until((x) => x.cursor.index === 4, "⇧K");
  await app.press("shift+up");
  s = await app.until((x) => x.cursor.index === 3, "⇧↑");
  assert.deepEqual(checkedIds(s), [...r.slice(0, 3), r[3], r[4], r[5]]);
  assert.equal(selectedOf(s), 6);
  // ⇧K at the top stops there.
  await app.press("k", "k", "k");
  await app.until((x) => x.cursor.index === 0, "cursor at the top");
  await app.press("shift+k");
  s = await app.state();
  assert.equal(s.cursor.index, 0);
  assert.equal(selectedOf(s), 6);
});

async function selectThree(app) {
  let s = await app.state();
  const r = ids(s).slice(0, 3);
  await app.press("shift+j", "shift+j");
  s = await app.until((x) => checkedIds(x).length === 3, "three rows checked");
  assert.deepEqual(checkedIds(s), r);
  return r;
}

T("Selection: E archives every checked row and clears the selection; Z brings them back", { covers: ["triage.archive@selection", "triage.undo@list"] }, async (app) => {
  const total = totalOf(await app.state());
  const r = await selectThree(app);
  await app.press("e");
  let s = await app.until((x) => r.every((id) => !ids(x).includes(id)), "three rows archived");
  assert.equal(checkedIds(s).length, 0, "selection cleared");
  assert.equal(selectedOf(s), 0);
  assert.equal(totalOf(s), total - 3);
  await app.press("z");
  s = await app.until((x) => r.every((id) => ids(x).includes(id)), "Z: all three back");
});

T("Selection: S stars every checked row, S again unstars them; U toggles them; the selection stays", { covers: ["triage.star@selection", "triage.unread@selection"] }, async (app) => {
  const r = await selectThree(app);
  await app.press("s");
  let s = await app.until((x) => r.every((id) => x.rows.find((y) => y.id === id).starred), "all three starred");
  assert.deepEqual(checkedIds(s), r, "still checked");
  await app.press("s");
  s = await app.until((x) => r.every((id) => !x.rows.find((y) => y.id === id).starred), "all three unstarred");
  const unread0 = r.map((id) => s.rows.find((y) => y.id === id).unread);
  await app.press("u");
  s = await app.until((x) => r.every((id) => x.rows.find((y) => y.id === id).unread !== undefined) && r.some((id, i) => x.rows.find((y) => y.id === id).unread !== unread0[i]), "U changed them");
  const after = r.map((id) => s.rows.find((y) => y.id === id).unread);
  assert.ok(after.every((u) => u === after[0]), `U makes them all the same (mixed → all ${after[0] ? "unread" : "read"}): ${after}`);
  assert.deepEqual(checkedIds(s), r, "still checked");
});

T("Selection: # trashes all checked rows with one toast", { covers: ["triage.trash@selection"] }, async (app) => {
  const r = await selectThree(app);
  await app.press("#");
  const s = await app.until((x) => r.every((id) => !ids(x).includes(id)), "trashed");
  assert.ok(s.toasts.some((t) => /Trash/.test(t) && /3/.test(t)), `toast: ${JSON.stringify(s.toasts)}`);
  assert.equal(checkedIds(s).length, 0);
});

T("Selection: ! marks all checked rows as spam", { covers: ["triage.spam@selection"] }, async (app) => {
  const r = await selectThree(app);
  await app.press("!");
  const s = await app.until((x) => r.every((id) => !ids(x).includes(id)), "spammed");
  assert.ok(s.toasts.some((t) => /spam/i.test(t)), `toast: ${JSON.stringify(s.toasts)}`);
});

T("Selection: L opens 'Move 3 conversations'", { covers: ["triage.move@selection"] }, async (app) => {
  await selectThree(app);
  await app.press("l");
  await app.until((x) => x.dialogs.includes("Move or label"), "picker");
  const x = await extras(app);
  assert.equal(x.picker.head, "Move 3 conversations");
});

T("Selection: M mutes all checked rows ('Muted 3')", { covers: ["thread.mute@selection"] }, async (app) => {
  const r = await selectThree(app);
  await app.press("m");
  const s = await app.until((x) => r.every((id) => !ids(x).includes(id)), "muted and archived");
  assert.ok(s.toasts.some((t) => /Muted 3/.test(t)), `toast: ${JSON.stringify(s.toasts)}`);
});

T("Selection: H sets one reminder on every checked row", { covers: ["snooze.open@selection"] }, async (app) => {
  const r = await selectThree(app);
  await app.press("h");
  await app.until((x) => x.dialogs.includes("Remind me about 3 conversations"), "When picker for the three");
  await app.press("enter");
  const s = await app.until((x) => !x.dialogs.length && r.every((id) => !ids(x).includes(id)), "three left the Inbox");
  assert.equal(checkedIds(s).length, 0);
  assert.ok(s.toasts.some((t) => /^3 reminders .+ · if no reply$/.test(t)), `toast ${s.toasts}`);
  await app.press("g h");
  await untilX(app, (e) => e.snz.length === 3, "three in Reminders");
});

// ── select all ──────────────────────────────────────────────────────────

T("⌘A checks every row ('N conversations selected'); X leaves the cursor row out; E archives the rest", { covers: ["select.all@list", "select.toggle@select-all", "triage.archive@select-all"] }, async (app) => {
  let s = await app.state();
  const total = totalOf(s);
  const keep = s.rows[0].id;
  await app.press(key("select.all"));
  s = await app.until((x) => x.rows.length && x.rows.every((r) => r.checked), "every row checked");
  assert.equal(selectedOf(s), total, `header: ${s.subtitle}`);
  await app.press("x");
  s = await app.until((x) => !x.rows[0].checked, "X unchecks the cursor row");
  assert.equal(selectedOf(s), total - 1);
  await app.press("e");
  s = await app.until((x) => ids(x).length === 1, "everything but the excluded row archived");
  assert.equal(ids(s)[0], keep);
});

T("⌘A in All mail selects the whole view, beyond the loaded rows; S stars all of it (Starred shows them all)", { covers: ["select.all@list", "triage.star@select-all"], timeout: 30_000 }, async (app) => {
  await app.press("g a");
  let s = await app.until((x) => x.title === "All mail" && x.rows.length, "All mail");
  const total = totalOf(s);
  assert.ok(total > s.rows.length, `fixture: more conversations (${total}) than rows rendered (${s.rows.length})`);
  await app.press("mod+a");
  s = await app.until((x) => selectedOf(x) === total, `${total} selected`);
  await app.press("s");
  s = await app.until((x) => x.rows.every((r) => r.starred), "the rendered rows starred");
  await app.press("g s");
  s = await app.until((x) => x.title === "Starred" && totalOf(x) === total, `Starred holds all ${total}`, 8000);
});

T("⌘A then #: every row of the Inbox goes to Trash with an undo toast; Z brings them back", { covers: ["triage.trash@select-all"] }, async (app) => {
  let s = await app.state();
  const total = totalOf(s);
  await app.press("mod+a");
  await app.until((x) => selectedOf(x) === total, "all selected");
  await app.press("#");
  s = await app.until((x) => x.rows.length === 0, "Inbox empty");
  assert.ok(s.toasts.some((t) => /Trash/.test(t)), `toast: ${JSON.stringify(s.toasts)}`);
  await app.press("z");
  await app.until((x) => totalOf(x) === total, "all back");
});

T("⌘A then U marks every row of the Inbox read/unread alike", { covers: ["triage.unread@select-all"] }, async (app) => {
  let s = await app.state();
  assert.ok(s.rows.some((r) => r.unread) && s.rows.some((r) => !r.unread), "fixture: a mix of read and unread");
  await app.press("mod+a");
  await app.until((x) => x.rows.every((r) => r.checked), "all checked");
  await app.press("u");
  s = await app.until((x) => x.rows.every((r) => r.unread === x.rows[0].unread), "all the same");
  await app.press("u");
  const first = s.rows[0].unread;
  await app.until((x) => x.rows.every((r) => r.unread === !first), "U again flips them all");
});

T("⌘A then L opens the picker for every row ('Move 20 conversations')", { covers: ["triage.move@select-all"] }, async (app) => {
  const total = totalOf(await app.state());
  await app.press("mod+a");
  await app.until((x) => selectedOf(x) === total, "all selected");
  await app.press("l");
  await app.until((x) => x.dialogs.includes("Move or label"), "picker");
  const x = await extras(app);
  assert.equal(x.picker.head, `Move ${total} conversations`);
});

T("⌘A then M mutes every row of the Inbox", { covers: ["thread.mute@select-all"] }, async (app) => {
  const total = totalOf(await app.state());
  await app.press("mod+a");
  await app.until((x) => selectedOf(x) === total, "all selected");
  await app.press("m");
  const s = await app.until((x) => x.rows.length === 0 && x.toasts.some((t) => /Muted/.test(t)), "all muted and archived");
  assert.ok(s.toasts.some((t) => new RegExp(`Muted ${total}`).test(t)), JSON.stringify(s.toasts));
});

T("⌘A then H sets a reminder on every row of the Inbox ('Remind me about N conversations')", { covers: ["snooze.open@select-all"] }, async (app) => {
  const total = totalOf(await app.state());
  await app.press("mod+a");
  await app.until((x) => selectedOf(x) === total, "all selected");
  await app.press("h");
  await app.until((x) => x.dialogs.includes(`Remind me about ${total.toLocaleString("en-US")} conversations`), "When picker for every row");
  await app.press("enter");
  await app.until((x) => !x.dialogs.length && x.rows.length === 0, "Inbox empty");
  await app.press("g h");
  await untilX(app, (e) => e.snz.length === total, `${total} reminders`);
});

// ════════════════════════════════════════════════════════════════════════
// Open conversation
// ════════════════════════════════════════════════════════════════════════

T("In a conversation: E marks it done and opens the next; Z puts it back in the Inbox", { covers: ["triage.archive@thread", "triage.undo@thread"] }, async (app) => {
  let s = await app.state();
  const [a, b] = s.rows;
  await app.openThread();
  await app.press("e");
  s = await app.until((x) => x.thread?.id === b.id, "the next conversation opened");
  await app.press("z");
  await sleep(300);
  await app.press("escape");
  s = await app.until((x) => !x.thread && x.rows.length, "list");
  assert.ok(ids(s).includes(a.id), "Z (in the conversation) restored the archived one");
});

T("In a conversation: # trashes it and opens the next ('Trashed')", { covers: ["triage.trash@thread"] }, async (app) => {
  let s = await app.state();
  const [a, b] = s.rows;
  await app.openThread();
  await app.press("#");
  s = await app.until((x) => x.thread?.id === b.id, "next conversation");
  assert.ok(s.toasts.some((t) => /Trash/.test(t)), JSON.stringify(s.toasts));
  await app.press("escape");
  s = await app.until((x) => !x.thread, "list");
  assert.ok(!ids(s).includes(a.id));
});

T("In a conversation: ! marks it as spam and opens the next", { covers: ["triage.spam@thread"] }, async (app) => {
  let s = await app.state();
  const [a, b] = s.rows;
  await app.openThread();
  await app.press("!");
  s = await app.until((x) => x.thread?.id === b.id, "next conversation");
  assert.ok(s.toasts.some((t) => /spam/i.test(t)), JSON.stringify(s.toasts));
  await app.press("escape");
  s = await app.until((x) => !x.thread, "list");
  assert.ok(!ids(s).includes(a.id));
});

T("In a conversation: S stars it (star in the header) and S again unstars; the list agrees", { covers: ["triage.star@thread"] }, async (app) => {
  let s = await app.state();
  const a = s.rows[0];
  assert.equal(a.starred, false, "fixture");
  await app.openThread();
  await app.press("s");
  await untilX(app, (x) => x.threadStarred, "star shown in the conversation");
  await app.press("s");
  await untilX(app, (x) => !x.threadStarred, "star gone");
  await app.press("s");
  await untilX(app, (x) => x.threadStarred, "starred again");
  s = await app.state();
  assert.equal(s.thread.id, a.id, "S did not leave the conversation");
  await app.press("escape");
  s = await app.until((x) => !x.thread, "list");
  assert.ok(s.rows.find((r) => r.id === a.id).starred, "starred in the list");
});

T("In a conversation: U marks it unread and the conversation stays open; the list shows it unread", { covers: ["triage.unread@thread"] }, async (app) => {
  let s = await app.state();
  const a = s.rows[0];
  await app.openThread();
  await sleep(300); // opening marks it read
  await app.press("u");
  await sleep(400);
  s = await app.state();
  assert.equal(s.thread?.id, a.id, "U keeps the conversation open");
  await app.press("escape");
  s = await app.until((x) => !x.thread, "list");
  assert.ok(s.rows.find((r) => r.id === a.id).unread, "unread in the list");
  // And it stays unread (opening marked it read before U; that must not win afterwards).
  await sleep(500);
  s = await app.state();
  assert.ok(s.rows.find((r) => r.id === a.id).unread, "still unread after the writes settled");
});

T("In a conversation: L opens the picker for it; Enter moves it and the next opens", { covers: ["triage.move@thread"] }, async (app) => {
  let s = await app.state();
  const [a, b] = s.rows;
  await app.openThread();
  await app.press("l");
  await app.until((x) => x.dialogs.includes("Move or label"), "picker");
  assert.equal((await extras(app)).picker.head, "Move 1 conversation");
  await app.type("clients");
  await untilX(app, (e) => /clients/i.test(e.picker.active ?? ""), "Clients active");
  await app.press("enter");
  s = await app.until((x) => !x.dialogs.length && x.thread?.id === b.id, "moved; next conversation open");
  await app.press("escape");
  s = await app.until((x) => !x.thread, "list");
  assert.ok(!ids(s).includes(a.id));
});

T("In a conversation: M mutes it, archives it and opens the next", { covers: ["thread.mute@thread"] }, async (app) => {
  let s = await app.state();
  const [a, b] = s.rows;
  await app.openThread();
  await app.press("m");
  s = await app.until((x) => x.thread?.id === b.id, "next conversation");
  assert.ok(s.toasts.some((t) => /Muted/.test(t)), JSON.stringify(s.toasts));
  await app.press("escape");
  s = await app.until((x) => !x.thread, "list");
  assert.ok(!ids(s).includes(a.id));
});

T("In a conversation: H opens 'Remind me' for it; Enter sets it, it leaves the Inbox and the next opens", { covers: ["snooze.open@thread"] }, async (app) => {
  let s = await app.state();
  const [a, b] = s.rows;
  await app.openThread();
  await app.press("h");
  await app.until((x) => x.dialogs.includes("Remind me"), "When picker");
  await app.press("enter");
  s = await app.until((x) => !x.dialogs.length && x.thread?.id === b.id, "set; next open");
  await app.press("escape");
  s = await app.until((x) => !x.thread, "list");
  assert.ok(!ids(s).includes(a.id));
});

T("In a conversation: X ⇧J ⇧K ⇧↓ ⇧↑ ⌘A ⌫ do nothing (no hidden selection, no move to another conversation)", { covers: inertCovers("thread") }, async (app) => {
  await app.press("j");
  await app.openThread();
  await app.press("escape");
  const base = fp(await app.until((x) => !x.thread, "list"));
  let s = await app.openThread();
  const tid = s.thread.id;
  await pressInert(app, "thread", (x) => x.thread?.id === tid && !x.dialogs.length);
  await app.press("escape");
  s = await app.until((x) => !x.thread, "list");
  assert.deepEqual(fp(s), base, "list unchanged: nothing checked, cursor where it was");
});

// ════════════════════════════════════════════════════════════════════════
// Search results
// ════════════════════════════════════════════════════════════════════════

T("Search: S stars the cursor result; Z unstars it", { covers: ["triage.star@search", "triage.undo@search"] }, async (app) => {
  let s = await openSearch(app, "order");
  const a = s.cursor;
  const was = a.starred;
  await app.press("s");
  s = await app.until((x) => x.rows.find((r) => r.id === a.id).starred === !was, "S toggled the star");
  await app.press("z");
  s = await app.until((x) => x.rows.find((r) => r.id === a.id).starred === was, "Z undid it");
  assert.ok(s.search, "still in search");
});

T("Search: E marks the cursor result done (the Inbox loses it) and, as the row stays in the results, says so with a toast", { covers: ["triage.archive@search"] }, async (app) => {
  const inbox = ids(await app.state());
  let s = await openSearch(app, "order");
  const a = s.cursor;
  assert.ok(inbox.includes(a.id), "fixture: the first result is in the Inbox");
  await app.press("e");
  await sleep(500);
  s = await app.state();
  const toasts = s.toasts;
  // toastPolicy.ts: "E in a view the row stays in (All Mail, Starred, Sent, search results...)
  // changes nothing visible, so it keeps its 'Marked done · Z' toast".
  const stays = ids(s).includes(a.id);
  await closeSearch(app);
  s = await app.until((x) => x.title === "Inbox", "Inbox");
  assert.ok(!ids(s).includes(a.id), "E archived it (gone from the Inbox)");
  if (stays) assert.ok(toasts.some((t) => /Archived|done/i.test(t)), `E on a result that stays listed gave no feedback (toasts: ${JSON.stringify(toasts)})`);
});

T("Search: E then Z puts the result back in the Inbox", { covers: ["triage.undo@search", "triage.archive@search"] }, async (app) => {
  let s = await openSearch(app, "order");
  const a = s.cursor;
  await app.press("e");
  await sleep(300);
  await app.press("z");
  await sleep(300);
  await closeSearch(app);
  s = await app.until((x) => x.title === "Inbox", "Inbox");
  assert.ok(ids(s).includes(a.id), "back in the Inbox");
});

T("Search: X, ⇧J, ⇧K check results; ⌘A checks every result; Esc clears the selection first", { covers: ["select.toggle@search", "select.extendDown@search", "select.extendUp@search", "select.all@search"] }, async (app) => {
  let s = await openSearch(app, "order");
  const r = ids(s);
  await app.press("x");
  s = await app.until((x) => x.rows[0].checked, "X");
  await app.press("shift+j");
  s = await app.until((x) => x.cursor.index === 1, "⇧J");
  assert.deepEqual(checkedIds(s), r.slice(0, 2));
  await app.press("j", "j");
  await app.press("shift+k");
  s = await app.until((x) => x.cursor.index === 2, "⇧K");
  assert.deepEqual(checkedIds(s), r.slice(0, 4), "⇧K from row 3 checks rows 3 and 2");
  await app.press("mod+a");
  s = await app.until((x) => x.rows.every((y) => y.checked), "⌘A checks every result");
  await app.press("escape");
  s = await app.until((x) => checkedIds(x).length === 0, "Esc clears the selection");
  assert.ok(s.search, "and stays in search");
});

// ════════════════════════════════════════════════════════════════════════
// Split inbox
// ════════════════════════════════════════════════════════════════════════

T("Split: E removes the row from the split; X checks; ⌘A selects the split's rows only", { covers: ["triage.archive@split", "select.toggle@split", "select.all@split"], query: { splits: null } }, async (app) => {
  let s = await app.until((x) => x.split && x.rows.length >= 3, "a split tab with rows");
  const split = s.split;
  const total = totalOf(s);
  const a = s.rows[0];
  await app.press("e");
  s = await app.until((x) => !ids(x).includes(a.id), "row left the split");
  assert.equal(s.split, split, "same split");
  assert.equal(totalOf(s), total - 1);
  await app.press("x");
  s = await app.until((x) => x.rows[0].checked, "X checks");
  assert.equal(selectedOf(s), 1);
  await app.press("x");
  await app.press("mod+a");
  s = await app.until((x) => x.rows.every((r) => r.checked), "⌘A");
  assert.equal(selectedOf(s), total - 1, `header: ${s.subtitle}`);
});

// ════════════════════════════════════════════════════════════════════════
// Snoozed and Scheduled
// ════════════════════════════════════════════════════════════════════════

T("Reminders: H changes the cursor reminder ('Change reminder'); ⌫ removes it, back to the Inbox; J then ⌫ takes the second", { covers: ["snooze.open@snoozed", "snooze.cancel@snoozed"] }, async (app) => {
  let s = await app.state();
  const [a, b, c] = s.rows;
  await snoozeCursor(app);
  await snoozeCursor(app);
  await snoozeCursor(app);
  await app.press("g h");
  await app.until((x) => x.title === "Reminders", "Reminders view");
  let x = await untilX(app, (e) => e.snz.length === 3, "three reminders");
  const due0 = x.snz.find((r) => r.active).due;
  const subj0 = x.snz.find((r) => r.active).subject;

  await app.press("h");
  await app.until((y) => y.dialogs.includes("Change reminder"), "Change snooze picker");
  await app.press("down", "down");
  await app.press("enter");
  await app.until((y) => !y.dialogs.length, "picker closed");
  x = await untilX(app, (e) => e.snz.find((r) => r.subject === subj0)?.due !== due0, "the reminder moved to another time");
  assert.equal(x.snz.length, 3);

  // ⌫ on the cursor row.
  x = await extras(app);
  const cur = x.snz.find((r) => r.active).subject;
  await app.press("backspace");
  x = await untilX(app, (e) => e.snz.length === 2 && !e.snz.some((r) => r.subject === cur), "⌫ removed the cursor row");
  s = await app.until((y) => y.toasts.some((t) => t === "Reminder removed · back in your Inbox"), "toast");
  // J then ⌫: the second row.
  const second = x.snz[1].subject;
  await app.press("j");
  await untilX(app, (e) => e.snz[1].active, "cursor on the second");
  await app.press("backspace");
  x = await untilX(app, (e) => e.snz.length === 1 && !e.snz.some((r) => r.subject === second), "⌫ took the second");
  await app.press("g i");
  s = await app.until((y) => y.title === "Inbox", "Inbox");
  const back = [a, b, c].filter((r) => ids(s).includes(r.id)).map((r) => r.subject);
  assert.equal(back.length, 2, `two back in the Inbox: ${back}`);
});

T("Scheduled: H reschedules the cursor send", { covers: ["snooze.open@scheduled"], timeout: 30_000 }, async (app) => {
  await scheduleOne(app, "Reschedule me");
  await app.press("g o");
  await app.until((x) => x.title === "Scheduled", "Scheduled panel");
  let x = await untilX(app, (e) => e.sch.length === 1, "one scheduled send");
  const due = x.sch[0].due;
  await app.press("h");
  const s = await app.until((y) => y.dialogs.length === 1, "a time picker");
  await app.press("down", "down");
  await app.press("enter");
  await app.until((y) => !y.dialogs.length, `picker (${s.dialogs[0]}) closed`);
  x = await untilX(app, (e) => e.sch[0]?.due && e.sch[0].due !== due, "the send moved to another time");
  assert.equal(x.sch.length, 1);
});

T("Snoozed view: E # U S ! L Z M do nothing (to the snoozed rows or the hidden Inbox)", { covers: inertCovers("snoozed") }, async (app) => {
  await snoozeCursor(app);
  await snoozeCursor(app);
  const inbox = fp(await app.state());
  await app.press("g h");
  await app.until((x) => x.title === "Reminders", "Snoozed");
  const before = await untilX(app, (e) => e.snz.length === 2, "two snoozed");
  await pressInert(app, "snoozed", (s) => s.title === "Reminders" && !s.dialogs.length);
  assert.deepEqual((await extras(app)).snz, before.snz, "Snoozed rows unchanged");
  await app.press("g i");
  const s = await app.until((x) => x.title === "Inbox", "Inbox");
  assert.deepEqual(fp(s), inbox, "Inbox unchanged");
});

T("Scheduled panel: E # U S ! L Z M do nothing (to the sends or the hidden Inbox)", { covers: inertCovers("scheduled"), timeout: 30_000 }, async (app) => {
  await scheduleOne(app, "Leave me be");
  const inbox = fp(await app.state());
  await app.press("g o");
  await app.until((x) => x.title === "Scheduled", "Scheduled");
  const before = await untilX(app, (e) => e.sch.length === 1, "one send");
  await pressInert(app, "scheduled", (s) => s.title === "Scheduled" && !s.dialogs.length);
  assert.deepEqual((await extras(app)).sch, before.sch, "sends unchanged");
  await app.press("g i");
  const s = await app.until((x) => x.title === "Inbox", "Inbox");
  assert.deepEqual(fp(s), inbox, "Inbox unchanged");
});

// ════════════════════════════════════════════════════════════════════════
// Must do nothing: text fields, the composer, every modal
// ════════════════════════════════════════════════════════════════════════

T("Typing in the search field: every triage key types (or edits) instead of acting", { covers: inertCovers("typing") }, async (app) => {
  const base = fp(await app.state());
  await app.press("/");
  await app.until((x) => x.search?.focused, "search field focused");
  await app.press("e", "s");
  assert.equal((await app.state()).search.value, "es", "E and S typed into the field");
  // ⇧↓ / ⇧↑ are the search field's own ↓/↑ (see the next test); the rest must just type.
  await pressInert(app, "typing", (s) => s.search?.focused === true, { exceptKeys: ["shift+down", "shift+up"] });
  // (⌘A then H then ⌫ leave the field empty again: the keys edited the text.)
  await closeSearch(app);
  assert.deepEqual(fp(await app.until((x) => x.title === "Inbox", "Inbox")), base, "nothing in the Inbox changed");
});

T("Typing in the search field: ⇧↓ and ⇧↑ (select.extendDown/Up) neither check rows nor leave the field", { covers: [] }, async (app) => {
  await app.press("/");
  await app.until((x) => x.search?.focused, "search field focused");
  await app.type("order");
  await sleep(300);
  for (const k of ["shift+up", "shift+down"]) {
    await app.press(k);
    await sleep(200);
    const s = await app.state();
    assert.equal(checkedIds(s).length, 0, `${k} checked rows`);
    assert.ok(s.search?.focused, `${k} in the search field left the field (search box treats ⇧↓ as ↓: submit). state: ${JSON.stringify({ search: s.search, rows: s.rows.length })}`);
  }
});

T("Composer (To field and body): every triage key types instead of acting", { covers: inertCovers("composer") }, async (app) => {
  const base = fp(await app.state());
  await app.press("c");
  await app.until((x) => x.composer?.focused, "composer focused");
  await pressInert(app, "composer", (s) => s.composer?.focused === true);
  // The To field's suggestion list covers the body, so focus it directly.
  await app.eval(() => document.querySelector("section.composer .ed-body").focus());
  await pressInert(app, "composer", (s) => s.composer?.focused === true);
  const body = await app.eval(() => document.querySelector("section.composer .ed-body")?.textContent ?? "");
  assert.ok(body.length > 0, "the keys went into the body");
  await app.press("escape");
  await app.until((x) => !x.composer, "composer closed");
  await app.blur();
  assert.deepEqual(fp(await app.state()), base, "nothing in the Inbox changed");
});

const MODAL_SETUP = {
  palette: { open: ["mod+k"], label: "Command palette" },
  sheet: { open: ["?"], label: "Keyboard shortcuts" },
  settings: { open: ["mod+,"], label: "Settings" },
  "move-picker": { open: ["l"], label: "Move or label" },
  "when-picker": { open: ["h"], label: "Remind me" },
  "ai-ask": { open: ["shift+a"], label: "Ask your inbox" },
  "split-editor": { palette: "Edit splits", label: "Edit splits" },
};

for (const ctx of MODALS) {
  const m = MODAL_SETUP[ctx];
  T(`${m.label} open (${ctx}): triage keys do nothing to the list underneath; Esc closes it and the Inbox is unchanged`, { covers: inertCovers(ctx) }, async (app) => {
    await app.press("j"); // cursor off the first row, so a stray action has a target that is easy to see
    const base = fp(await app.until((x) => x.cursor.index === 1, "cursor on row 1"));
    if (m.palette) {
      await app.press("mod+k");
      await app.until((x) => x.dialogs.includes("Command palette"), "palette");
      await app.type(m.palette);
      await sleep(150);
      await app.press("enter");
    } else {
      await app.press(...m.open);
    }
    await app.until((x) => x.dialogs.includes(m.label), `${m.label} open`);
    await pressInert(app, ctx, (s) => s.dialogs.includes(m.label) && fp(s).rows.join() === base.rows.join());
    for (let i = 0; i < 4; i++) {
      if (!(await app.state()).dialogs.length) break;
      await app.press("escape");
      await sleep(80);
    }
    const s = await app.until((x) => !x.dialogs.length, `${m.label} closed`);
    await app.blur();
    assert.deepEqual(fp(await app.state()), base, "nothing in the Inbox changed");
    assert.equal(s.title, "Inbox", "still on the Inbox");
  });
}

// Add account is a shell modal opened with the mouse (sidebar). Before the fix its Esc lived in
// the Shell's oldest nav.back, so this also proves the keys stay dead while it is up.
T("Add account open (add-account): E # U S ! L Z M X ⇧J ⇧K ⌘A do nothing to the list or the conversation underneath; Esc closes it", { covers: inertCovers("add-account") }, async (app) => {
  await app.press("j");
  const base = fp(await app.until((x) => x.cursor.index === 1, "cursor on row 1"));
  await app.click(".sb-add");
  await app.until((x) => x.dialogs.includes("Add account"), "Add account open");
  await pressInert(app, "add-account", (s) => s.dialogs.includes("Add account") && fp(s).rows.join() === base.rows.join());
  await app.press("escape");
  await app.until((x) => !x.dialogs.length, "Esc closes Add account");
  await app.blur();
  assert.deepEqual(fp(await app.state()), base, "nothing in the Inbox changed");
  // Over a conversation: its id and header star while the modal is up; its row's unread / star /
  // mute once it is closed (U or S acting on it change those, not the id). Opened once first, so
  // opening it again does not change unread itself.
  await app.openThread();
  await app.press("escape");
  await app.until((x) => !x.thread, "list");
  const listBase = fp(await app.state());
  const t = await app.openThread();
  const flags0 = (await app.state()).openFlags;
  await app.click(".sb-add");
  await app.until((x) => x.dialogs.includes("Add account"), "Add account open over a conversation");
  await pressInert(app, "add-account", (s) => s.dialogs.includes("Add account") && s.thread?.id === t.thread.id && JSON.stringify(s.openFlags) === JSON.stringify(flags0));
  await app.press("escape");
  const s = await app.until((x) => !x.dialogs.length, "Esc closes Add account");
  assert.equal(s.thread?.id, t.thread.id, "the conversation is still open (Esc closed only the modal)");
  assert.deepEqual(s.openFlags, flags0, "the conversation's unread / star / mute unchanged");
  await app.press("escape");
  await app.until((x) => !x.thread, "list");
  await app.blur();
  assert.deepEqual(fp(await app.state()), listBase, "nothing in the Inbox changed");
});

T("Typing in the search field: ⌫ edits the text and does not cancel a snooze", { covers: ["snooze.cancel@typing"] }, async (app) => {
  await snoozeCursor(app);
  await app.press("/");
  await app.until((x) => x.search?.focused, "search field");
  await app.type("abc");
  await app.press("backspace");
  const s = await app.state();
  assert.equal(s.search.value, "ab");
  await closeSearch(app);
  await app.press("g h");
  await untilX(app, (e) => e.snz.length === 1, "the snooze is still there");
});

// ════════════════════════════════════════════════════════════════════════
// Registration order: the keys must still reach the right handler after other layers came
// and went (the ⇧S regression class: a handler re-registering newer than the right one).
// ════════════════════════════════════════════════════════════════════════

T("Order: AI status loads late while a conversation is open, a palette opens and closes, J/K move between conversations — then S U E M H L # ! act on the open conversation", { covers: ["triage.star@thread", "triage.archive@thread", "triage.unread@thread", "thread.mute@thread", "snooze.open@thread", "triage.move@thread", "triage.trash@thread", "triage.spam@thread"], query: { aistatusdelay: "1500" }, timeout: 40_000 }, async (app) => {
  const t0 = Date.now();
  let s = await app.openThread();
  await sleep(Math.max(0, 1900 - (Date.now() - t0)));
  await app.press("mod+k");
  await app.until((x) => x.dialogs.includes("Command palette"), "palette");
  await app.press("escape");
  await app.until((x) => !x.dialogs.length, "palette closed");
  await app.press("?");
  await app.until((x) => x.dialogs.includes("Keyboard shortcuts"), "sheet");
  await app.press("escape");
  await app.until((x) => !x.dialogs.length, "sheet closed");
  for (const k of ["j", "j", "k", "j", "k"]) await app.press(k);
  s = await app.until((x) => x.thread, "a conversation");
  const tid = s.thread.id;

  await app.press("s");
  await untilX(app, (x) => x.threadStarred, "S starred the open conversation");
  await app.press("s");
  await untilX(app, (x) => !x.threadStarred, "S unstarred it");
  await app.press("l");
  await app.until((x) => x.dialogs.includes("Move or label"), "L: picker");
  assert.equal((await extras(app)).picker.head, "Move 1 conversation");
  await app.press("escape");
  await app.until((x) => !x.dialogs.length && x.thread?.id === tid, "picker closed, same conversation");
  await app.press("h");
  await app.until((x) => x.dialogs.includes("Remind me"), "H: When picker");
  await app.press("escape");
  await app.until((x) => !x.dialogs.length && x.thread?.id === tid, "When picker closed");
  await app.press("u");
  await sleep(200);
  assert.equal((await app.state()).thread?.id, tid, "U kept it open");

  for (const k of ["e", "#", "!", "m"]) {
    const before = (await app.state()).thread.id;
    await app.press(k);
    s = await app.until((x) => x.thread && x.thread.id !== before, `${k} moved on from ${before}`);
  }
  await app.press("escape");
  s = await app.until((x) => !x.thread, "list");
  assert.ok(!ids(s).includes(tid), "the first conversation left the Inbox");
});

T("Order: Reminders and Scheduled (their own H and ⌫) come and go, Settings opens and closes — then H, ⌫, E, X in the Inbox act on the Inbox", { covers: ["snooze.open@list", "snooze.cancel@list", "triage.archive@list", "select.toggle@list"], timeout: 30_000 }, async (app) => {
  await snoozeCursor(app);
  await app.press("g h");
  await app.until((x) => x.title === "Reminders", "Snoozed");
  await app.press("g o");
  await app.until((x) => x.title === "Scheduled", "Scheduled");
  await app.press("g h");
  await app.until((x) => x.title === "Reminders", "Snoozed again");
  await app.press("g i");
  let s = await app.until((x) => x.title === "Inbox" && x.rows.length, "Inbox");
  await app.press("mod+,");
  await app.until((x) => x.dialogs.includes("Settings"), "settings");
  await app.press("escape");
  await app.until((x) => !x.dialogs.length, "settings closed");
  await app.blur();

  const base = fp(await app.state());
  await app.press("backspace");
  await sleep(300);
  assert.deepEqual(fp(await app.state()), base, "⌫ in the Inbox does nothing");
  s = await app.state();
  const a = s.cursor;
  await app.press("h");
  await app.until((x) => x.dialogs.includes("Remind me"), "H opens 'Remind me' (not 'Change reminder')");
  await app.press("escape");
  await app.until((x) => !x.dialogs.length, "closed");
  await app.press("x");
  s = await app.until((x) => x.cursor.checked, "X checks");
  await app.press("x");
  await app.press("e");
  await app.until((x) => !ids(x).includes(a.id), "E archived the cursor row");
});

T("Order: in Reminders, Enter opens a conversation and Esc returns — H and ⌫ still act on the Reminders list", { covers: ["snooze.open@snoozed", "snooze.cancel@snoozed"] }, async (app) => {
  await snoozeCursor(app);
  await snoozeCursor(app);
  await app.press("g h");
  await app.until((x) => x.title === "Reminders", "Snoozed");
  await untilX(app, (e) => e.snz.length === 2, "two snoozed");
  await app.press("enter");
  await app.until((x) => x.thread, "a snoozed conversation open");
  await app.press("escape");
  await app.until((x) => !x.thread && x.title === "Reminders", "back in Snoozed");
  await app.press("h");
  await app.until((x) => x.dialogs.includes("Change reminder"), "H: 'Change reminder' (the Reminders view's handler, not the Inbox's)");
  await app.press("escape");
  await app.until((x) => !x.dialogs.length, "closed");
  await app.press("backspace");
  await untilX(app, (e) => e.snz.length === 1, "⌫ removed one");
});

T("Order: a selection made, then a conversation opened and closed — E acts on the cursor row only (the selection was dropped)", { covers: ["triage.archive@list", "select.extendDown@list"] }, async (app) => {
  let s = await app.state();
  const r = ids(s);
  await app.press("shift+j", "shift+j"); // rows 0–2 checked, cursor 2
  await app.until((x) => checkedIds(x).length === 3, "three checked");
  await app.openThread();
  await app.press("escape");
  s = await app.until((x) => !x.thread, "list");
  assert.equal(checkedIds(s).length, 0, "opening a conversation dropped the selection");
  const cur = s.cursor.id;
  await app.press("e");
  s = await app.until((x) => !ids(x).includes(cur), "cursor row archived");
  assert.deepEqual(ids(s).slice(0, 2), r.filter((id) => id !== cur).slice(0, 2), "the others are still there");
});

T("Order: Move picker opened and closed, When picker opened and closed, J/K several times — S X E on the list still work", { covers: ["triage.star@list", "select.toggle@list", "triage.archive@list"] }, async (app) => {
  await app.press("l");
  await app.until((x) => x.dialogs.includes("Move or label"), "picker");
  await app.press("escape");
  await app.until((x) => !x.dialogs.length, "closed");
  await app.press("h");
  await app.until((x) => x.dialogs.includes("Remind me"), "When picker");
  await app.press("escape");
  await app.until((x) => !x.dialogs.length, "closed");
  for (const k of ["j", "j", "j", "k", "j", "k", "k"]) await app.press(k);
  let s = await app.until((x) => x.cursor.index === 1, "cursor on row 1");
  const a = s.cursor;
  await app.press("s");
  s = await app.until((x) => x.cursor.starred !== a.starred, "S");
  await app.press("x");
  s = await app.until((x) => x.cursor.checked, "X");
  await app.press("x");
  await app.press("e");
  await app.until((x) => !ids(x).includes(a.id), "E");
});

// ════════════════════════════════════════════════════════════════════════
// Keys after a click into a message body. The frame is sandboxed without scripts, so WebKit
// (the app's engine) never runs listeners on it: focus is handed back to the app instead
// (MailFrame installFrameFocus). More in cases/message-body.mjs.
// ════════════════════════════════════════════════════════════════════════

T("After clicking into a message body, S stars the conversation and E moves on", { covers: ["triage.star@thread", "triage.archive@thread"] }, async (app) => {
  let s = await app.state();
  const [, b] = s.rows;
  await app.openThread();
  await app.page.waitForSelector("article.tv iframe");
  const frame = app.page.frameLocator("article.tv iframe").first();
  await frame.locator("body").click({ position: { x: 5, y: 5 } });
  await app.page.waitForFunction(() => !(document.activeElement instanceof HTMLIFrameElement), null, { timeout: 2000 });
  await app.press("s");
  await untilX(app, (x) => x.threadStarred, "S from inside the body starred it");
  await app.press("e");
  s = await app.until((x) => x.thread?.id === b.id, "E from inside the body opened the next");
});
