// Hover tooltips (src/app/tooltip.ts): Peregrine's own tooltip, not the native title bubble.
// Hovering a button shows its label and the CURRENT keys of the command it runs (remaps
// included) as keycaps; macOS timing (a delay on the first hover, instant between targets);
// hidden by a key, a press, and by moving into a message body (a sandboxed frame).

import { test, assert } from "../lib/harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ONE_FILE = "t3-acc1"; // receipts@paperline: one sender
const DONE = 'article.tv .tv-actions .tv-act[data-command="triage.archive"]';
const STAR = 'article.tv .tv-actions .tv-act[data-command="triage.star"]';

/** What the tooltip shows now (null while hidden). */
function tipState() {
  const t = document.getElementById("pg-tooltip");
  if (!t || t.hidden) return null;
  const r = t.getBoundingClientRect();
  return {
    label: t.querySelector(".tip-label")?.textContent ?? "",
    keys: [...t.querySelectorAll(".tip-seq")].map((s) => [...s.querySelectorAll("kbd")].map((k) => k.textContent).join(" ")),
    role: t.getAttribute("role"),
    rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
    vw: innerWidth,
    vh: innerHeight,
    describedBy: [...document.querySelectorAll("[aria-describedby~=pg-tooltip]")].length,
    titles: document.querySelectorAll("body [title]:not(iframe)").length,
  };
}
const tip = (app) => app.eval(tipState);
async function tipUntil(app, pred, what, timeout = 3000) {
  const t0 = Date.now();
  let s;
  for (;;) {
    s = await tip(app);
    if (pred(s)) return s;
    if (Date.now() - t0 > timeout) throw Object.assign(new Error(`Timed out after ${timeout} ms waiting for: ${what}`), { state: s });
    await sleep(20);
  }
}

async function cursorTo(app, id) {
  const s = await app.state();
  const target = s.rows.find((x) => x.id === id);
  assert.ok(target, `row ${id} not in the list`);
  const delta = target.index - s.cursor.index;
  for (let i = 0; i < Math.abs(delta); i++) await app.press(delta > 0 ? "j" : "k");
  return app.until((x) => x.cursor?.id === id, `cursor on ${id}`);
}
async function open(app, id) {
  await cursorTo(app, id);
  await app.openThread();
  await app.page.waitForSelector(`article.tv[data-thread-id="${id}"] .tv-msgs .msg--open`, { timeout: 4000 });
  await app.page.waitForSelector(DONE, { timeout: 4000 });
}
/** Move the pointer to the centre of `selector` (a real pointer move: pointerover / pointerout). */
async function hover(app, selector) {
  const box = await app.page.locator(selector).first().boundingBox();
  assert.ok(box, `${selector} on screen`);
  await app.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 2 });
  return box;
}

test("Hovering Done shows its label and the E keycap in Peregrine's tooltip, after a short delay", { covers: [] }, async (app) => {
  await open(app, ONE_FILE);
  await app.page.mouse.move(2, 400); // start outside any target
  await sleep(400);
  const box = await hover(app, DONE);
  // macOS-like delay: not up at once.
  await sleep(60);
  assert.equal(await tip(app), null, "no tooltip right away on a first hover");
  const s = await tipUntil(app, (x) => !!x, "tooltip on Done");
  assert.equal(s.label, "Mark done");
  assert.deepEqual(s.keys, ["E"]);
  assert.equal(s.role, "tooltip");
  assert.equal(s.describedBy, 1, "the hovered button is described by the tooltip");
  assert.equal(s.titles, 0, "no native title= tooltips anywhere in the app chrome");
  // Placed below the button (or above it near the bottom), inside the window.
  assert.ok(s.rect.top >= box.y + box.height - 1 || s.rect.bottom <= box.y + 1, `tooltip clear of the button: ${JSON.stringify(s.rect)} vs ${JSON.stringify(box)}`);
  assert.ok(s.rect.left >= 0 && s.rect.right <= s.vw && s.rect.top >= 0 && s.rect.bottom <= s.vh, "inside the viewport");
});

test("Moving straight to the next button shows its tooltip at once; a key, a press and leaving hide it", { covers: [] }, async (app) => {
  await open(app, ONE_FILE);
  await hover(app, DONE);
  await tipUntil(app, (x) => x?.label === "Mark done", "Done tooltip");
  // Timed inside the page (pointer over Star → the tooltip reads "Star"), so a slow CI runner's
  // harness round trips don't count against the app. The first-hover delay is 450 ms.
  await app.page.evaluate((sel) => {
    const w = window;
    w.__tipT = { over: null, shown: null };
    const el = document.querySelector(sel);
    el?.addEventListener("mouseover", () => { if (w.__tipT.over === null) w.__tipT.over = performance.now(); }, { once: true });
    const tipEl = document.getElementById("pg-tooltip");
    const check = () => {
      if (w.__tipT.shown === null && tipEl && !tipEl.hidden && tipEl.querySelector(".tip-label")?.textContent === "Star") w.__tipT.shown = performance.now();
    };
    if (tipEl) new MutationObserver(check).observe(tipEl, { attributes: true, childList: true, subtree: true, characterData: true });
  }, STAR);
  await hover(app, STAR);
  const s = await tipUntil(app, (x) => x?.label === "Star", "Star tooltip");
  const tt = await app.page.evaluate(() => window.__tipT);
  const dt = tt.over !== null && tt.shown !== null ? tt.shown - tt.over : 0;
  assert.ok(dt < 200, `the next tooltip came at once (${Math.round(dt)} ms in the page)`);
  assert.deepEqual(s.keys, ["S"]);
  assert.equal(s.describedBy, 1, "only the hovered button is described");
  // A key hides it (the keys still work: J moves on).
  await app.page.keyboard.press("Shift");
  await tipUntil(app, (x) => x === null, "hidden by a key");
  await sleep(600);
  assert.equal(await tip(app), null, "stays hidden over the same button after a key");
  // Leaving and coming back shows it again; a press hides it.
  await app.page.mouse.move(2, 400, { steps: 2 });
  await hover(app, DONE);
  await tipUntil(app, (x) => x?.label === "Mark done", "Done tooltip again");
  await app.page.mouse.down();
  await tipUntil(app, (x) => x === null, "hidden by a press");
  await app.page.mouse.move(2, 400, { steps: 2 });
  await app.page.mouse.up();
});

test("Moving into the message body (a sandboxed frame) hides the tooltip; nothing in the frame gets one", { covers: [] }, async (app) => {
  await open(app, ONE_FILE);
  await hover(app, DONE);
  await tipUntil(app, (x) => !!x, "Done tooltip");
  const frame = await app.page.locator("article.tv .mail-frame").first().boundingBox();
  assert.ok(frame, "a message body frame");
  await app.page.mouse.move(frame.x + frame.width / 2, frame.y + Math.min(40, frame.height / 2), { steps: 4 });
  await tipUntil(app, (x) => x === null, "hidden over the frame");
  await sleep(700);
  assert.equal(await tip(app), null, "no tooltip over message content");
});

test("A remapped command's tooltip shows the new key (Done moved from E to Y)", { covers: [] }, async (app) => {
  await app.press("mod+,");
  await app.until((x) => x.dialogs.includes("Settings"), "settings open");
  await app.click('.set-nav-item:has-text("Shortcuts")');
  await app.until((x) => x.settingsSection === "Shortcuts", "shortcuts section");
  await app.click('.set-key-row:has(.set-key-title[data-tip="triage.archive"]) .set-key-btn');
  await app.press("y");
  await app.page.waitForSelector('.set-key-row:has(.set-key-title[data-tip="triage.archive"]).is-changed', { timeout: 4000 });
  await app.press("escape");
  await app.until((x) => !x.dialogs.includes("Settings"), "settings closed");
  await app.blur();
  await open(app, ONE_FILE);
  await hover(app, DONE);
  const s = await tipUntil(app, (x) => x?.label === "Mark done", "Done tooltip");
  assert.deepEqual(s.keys, ["Y"], "the tooltip follows the remap");
});

test("Sidebar items show their go-to sequence; the composer's Send shows ⌘↵", { covers: [] }, async (app) => {
  await hover(app, 'nav .sb-item[data-cmd="go.inbox"]');
  let s = await tipUntil(app, (x) => !!x, "Inbox tooltip");
  assert.match(s.label, /^Inbox/);
  assert.deepEqual(s.keys, ["G I"]);
  await app.page.mouse.move(2, 2);
  await app.blur();
  await app.press("c");
  await app.page.waitForSelector("section.composer .cmp-send", { timeout: 4000 });
  await hover(app, "section.composer .cmp-send");
  s = await tipUntil(app, (x) => x?.label?.startsWith("Send"), "Send tooltip");
  assert.deepEqual(s.keys, ["⌘ ↵"]);
});

test("The two halves of Send on a reply show ⌘↵ and ⌘⇧↵ in their tooltips", { covers: [] }, async (app) => {
  await app.openThread();
  await app.press("r");
  await app.page.waitForSelector("section.composer .cmp-send-alt", { timeout: 6000 });
  await hover(app, "section.composer .cmp-send");
  let s = await tipUntil(app, (x) => /mark the conversation done/.test(x?.label ?? ""), "Send & done tooltip");
  assert.deepEqual(s.keys, ["⌘ ↵"]);
  await hover(app, "section.composer .cmp-send-alt");
  s = await tipUntil(app, (x) => /without marking/.test(x?.label ?? ""), "Send only tooltip");
  assert.deepEqual(s.keys, ["⌘ ⇧ ↵"]);
});

test("With the pointer resting on the list, J and E never bring a tooltip up under it", { covers: [] }, async (app) => {
  const s0 = await app.state();
  assert.ok(s0.cursor, "a cursor row");
  const act = `.tl .row[data-thread-id="${s0.cursor.id}"] .row-act[aria-label^="Mark"]:not([aria-label="Mark done"])`;
  await app.page.mouse.move(2, 400);
  await sleep(350);
  await hover(app, `.tl .row[data-thread-id="${s0.cursor.id}"] .row-time`);
  await hover(app, act);
  const s = await tipUntil(app, (x) => /^Mark (un)?read$/.test(x?.label ?? ""), "the row action's tooltip");
  assert.deepEqual(s.keys, ["U"], "the cursor row's action shows its key");
  await app.page.keyboard.press("j");
  await tipUntil(app, (x) => x === null, "hidden by J");
  const t0 = Date.now();
  while (Date.now() - t0 < 700) {
    assert.equal(await tip(app), null, `no tooltip under the parked pointer after J (${Date.now() - t0} ms)`);
    await sleep(40);
  }
  await app.page.keyboard.press("e");
  const t1 = Date.now();
  while (Date.now() - t1 < 700) {
    assert.equal(await tip(app), null, `no tooltip under the parked pointer after E (${Date.now() - t1} ms)`);
    await sleep(40);
  }
  // A real move brings tooltips back.
  await hover(app, 'nav .sb-item[data-cmd="go.inbox"]');
  await tipUntil(app, (x) => /^Inbox/.test(x?.label ?? ""), "a tooltip after the pointer really moves");
});

test("A row other than the cursor row shows its actions' labels without keys (the keys act on the cursor row)", { covers: [] }, async (app) => {
  const s0 = await app.state();
  const other = s0.rows.find((r) => r.id !== s0.cursor.id && r.index > s0.cursor.index);
  assert.ok(other, "another row");
  await hover(app, `.tl .row[data-thread-id="${other.id}"] .row-time`);
  await hover(app, `.tl .row[data-thread-id="${other.id}"] .row-act[aria-label="Mark done"]`);
  const s = await tipUntil(app, (x) => x?.label === "Mark done", "Mark done on another row");
  assert.deepEqual(s.keys, [], "no E keycap: E would archive the cursor row");
});
