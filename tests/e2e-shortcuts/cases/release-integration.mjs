// Release 0.2.11 integration: features built on parallel branches (recipients moves and recency,
// native menus, ⌘F, scheduling, the 0.2.10 composer and Translate), checked together where they
// meet. Each feature's own cases live in its file; these cover the seams.

import { test, assert } from "../lib/harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const intent = (app, i) => app.page.evaluate((x) => window.__peregrineMock.nativeIntent(x), i);

/** Poll an async page check. */
async function waitFor(app, check, what, timeout = 4000) {
  const t0 = Date.now();
  let last;
  for (;;) {
    try {
      last = await check();
      if (last) return last;
    } catch {
      /* not yet */
    }
    if (Date.now() - t0 > timeout) throw new Error(`Timed out after ${timeout} ms waiting for: ${what}`);
    await sleep(25);
  }
}

/** The composer's three recipient fields, the focused element, the reminder chip and the body. */
function seamProbe() {
  const c = document.querySelector("section.composer");
  if (!c) return null;
  const chips = (f) => [...(c.querySelector(`.cf-rcpt[data-field="${f}"]`)?.querySelectorAll(".cf-tokens > .token[data-email]") ?? [])].map((t) => t.dataset.email);
  const a = document.activeElement;
  let focus = "outside";
  if (a && c.contains(a)) {
    if (a.dataset?.email) focus = `chip:${a.closest(".cf-rcpt").dataset.field}:${a.dataset.email}`;
    else if (a.tagName === "INPUT" && a.closest(".cf-rcpt")) focus = `input:${a.closest(".cf-rcpt").dataset.field}`;
    else if (a.classList.contains("ed-body")) focus = "body";
    else focus = a.tagName.toLowerCase();
  }
  return {
    to: chips("to"),
    cc: chips("cc"),
    bcc: chips("bcc"),
    focus,
    remindOpen: !!c.querySelector('.when--inline[aria-label="Remind me"]'),
    remind: (c.querySelector(".fu-chip .fu-text")?.textContent ?? "").replace(/\s+/g, " ").trim(),
    body: (c.querySelector(".ed-body")?.textContent ?? "").replace(/\s+/g, " ").trim(),
  };
}
const seam = (app) => app.eval(seamProbe);
const seamUntil = (app, pred, what, timeout) => waitFor(app, async () => {
  const s = await seam(app);
  return s && pred(s) ? s : null;
}, what, timeout);

test("One composer: ⌥⌘C / ⌥⌘B chip moves, a Remind chip and a ⌘J round on the body leave each other alone", { covers: ["recipient.chipMove@composer", "composer.remind@composer"] }, async (app) => {
  await app.press("c");
  await seamUntil(app, (s) => s.focus === "input:to", "New message, focus in To");
  await app.type("ana@one.example,bo@two.example,");
  let s = await seamUntil(app, (x) => x.to.length === 2, "two To chips");
  await app.press("left");
  await seamUntil(app, (x) => x.focus === "chip:to:bo@two.example", "← selected the last chip");
  await app.press("mod+alt+c");
  s = await seamUntil(app, (x) => x.cc.includes("bo@two.example"), "⌥⌘C moved it to Cc");
  assert.deepEqual(s.to, ["ana@one.example"]);

  // Remind (scheduling) from the same composer: the chips stay where they are.
  await app.press("mod+shift+h");
  await seamUntil(app, (x) => x.remindOpen, "Remind picker open");
  await app.type("2d");
  await app.press("enter");
  s = await seamUntil(app, (x) => !x.remindOpen && /· if no reply$/.test(x.remind), "the reminder chip");
  assert.deepEqual([s.to, s.cc, s.bcc], [["ana@one.example"], ["bo@two.example"], []], "Remind moved no recipient");

  // The body (0.2.10's one-line-per-Enter format) and the AI card (⌘J), opened and closed.
  await app.page.focus("section.composer .ed-body");
  await app.settle();
  await app.type("Hello Ana");
  await app.press("mod+j");
  await app.until((x) => x.aiBar === "prompt:email", "AI card: whole email");
  await app.press("escape");
  await app.until((x) => x.aiBar === null, "Esc closed the AI card only");
  s = await seam(app);
  assert.ok(s, "the composer is still open");
  assert.match(s.body, /^Hello Ana/);
  assert.deepEqual([s.to, s.cc], [["ana@one.example"], ["bo@two.example"]], "the AI card moved no recipient");
  assert.match(s.remind, /· if no reply$/, "the reminder survives the AI card");

  // Back in To: chip keys still work after the AI round, and never type into the body.
  await app.page.focus('section.composer .cf-rcpt[data-field="to"] input');
  await app.settle();
  await app.press("left");
  await seamUntil(app, (x) => x.focus === "chip:to:ana@one.example", "← selects Ana");
  await app.press("mod+alt+b");
  s = await seamUntil(app, (x) => x.bcc.includes("ana@one.example") && !x.to.length, "⌥⌘B moved Ana to Bcc");
  assert.deepEqual(s.cc, ["bo@two.example"]);
  assert.match(s.body, /^Hello Ana/);
  assert.ok(!/[∫†ç]/.test(s.body), "no ⌥ character typed anywhere");
});

// ── ⌘F over Translate ────────────────────────────────────────────────

const LANGS = { langs: "1" };
const trState = (app) => app.eval(() => document.querySelector(".ai-tr")?.getAttribute("data-state") ?? null);
const translated = (app) => app.eval(() => [...document.querySelectorAll("article.tv [data-translated]")].map((e) => e.textContent.replace(/\s+/g, " ").trim()));
const findBar = (app) =>
  app.eval(() => {
    const bar = document.querySelector("article.tv .tv-find");
    const input = bar?.querySelector("input");
    return bar ? { value: input.value, focused: document.activeElement === input, count: bar.querySelector(".tv-find-count")?.textContent.trim() ?? "" } : null;
  });

test("⌘F searches a translation on screen; after ⇧T (Show original) it searches the original", { query: LANGS, covers: ["thread.find@thread", "ai.translate@thread"] }, async (app) => {
  const s = await app.openThread();
  assert.match(s.thread.id, /^lang-nepali-/, "the Nepali fixture is on top");
  await waitFor(app, async () => (await trState(app)) === "offer", "translate offered");
  await app.press("shift+t");
  await waitFor(app, async () => (await trState(app)) === "translated" && (await translated(app)).some((b) => /room number 3/.test(b)), "translated", 10_000);

  await app.press("mod+f");
  await waitFor(app, async () => (await findBar(app))?.focused, "find bar open");
  await app.type("room number");
  let f = await waitFor(app, async () => {
    const b = await findBar(app);
    return b && /^\d+ of \d+$/.test(b.count) ? b : null;
  }, "the English translation is found");
  assert.equal(await trState(app), "translated", "typing T / S in the field never toggled Translate");

  await app.press("escape");
  await waitFor(app, async () => !(await findBar(app)), "Esc closed the bar");
  await app.press("shift+t");
  await waitFor(app, async () => (await translated(app)).length === 0, "originals on screen");
  await app.press("mod+f");
  f = await waitFor(app, async () => {
    const b = await findBar(app);
    return b && b.value === "room number" && b.count === "No matches" ? b : null;
  }, "the original (Nepali) has no 'room number'");
  assert.ok(f.focused);
  await app.press("escape");
  await waitFor(app, async () => !(await findBar(app)), "closed");
});

// ── the menu bar over ⌘F and Reminders ───────────────────────────────

const FIND = { findthread: "1" };
test("Edit › Find…, Find Next and Find Previous (menu intents) drive the find bar; View › Go to Reminders opens Reminders", { query: FIND }, async (app) => {
  await app.openThread();
  await app.page.waitForSelector("article.tv .tv-msgs .msg--open iframe", { timeout: 4000 });
  await intent(app, { kind: "command", id: "edit.find" });
  await waitFor(app, async () => (await findBar(app))?.focused, "Edit › Find… opened the bar");
  await app.type("kestrel");
  await waitFor(app, async () => (await findBar(app))?.count === "1 of 4", "1 of 4");
  // The first step reveals the current match (nothing on screen yet), the next moves on.
  await intent(app, { kind: "command", id: "find.next" });
  await sleep(100);
  await intent(app, { kind: "command", id: "find.next" });
  await waitFor(app, async () => (await findBar(app))?.count === "2 of 4", "Find Next stepped");
  await intent(app, { kind: "command", id: "find.prev" });
  await waitFor(app, async () => (await findBar(app))?.count === "1 of 4", "Find Previous stepped back");
  await intent(app, { kind: "command", id: "go.snoozed" });
  await app.until((x) => x.title === "Reminders" && !x.thread, "Go to Reminders");
});
