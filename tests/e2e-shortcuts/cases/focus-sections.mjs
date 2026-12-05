// Smart routing and the delight layer (docs/delight-and-focus.md §15): sections in the focus bar
// (data-focus-section), ] and [ between them, Newest and back to Smart on the same conversation,
// the checkpoint card, the end card's honest numbers, the Esc summary, zero states, inbox
// milestones, the Today line and Your week. The mock inbox is shaped for Focus (3 need you,
// 5 from today, 6 from this week, then the backlog). Every wait is on what the owner would see.

import { test, assert } from "../lib/harness.mjs";

/** G F from the list: focus is on, in Needs you, a conversation open. */
async function startFocus(app) {
  await app.press("g f");
  return app.until((x) => x.focusMode && x.thread && x.focusMode.section === "needs" && x.focusMode.left > 0, "focus in Needs you");
}

/** E until the checkpoint card shows (3 + 5 + 6 decisions on the shaped mock). */
async function toCheckpoint(app) {
  for (let i = 0; i < 20; i++) {
    const s = await app.state();
    if (s.focusMode.checkpoint) return s;
    const cur = s.thread?.id;
    assert.ok(cur, `a conversation on screen before the checkpoint (step ${i}): ${JSON.stringify(s.focusMode)}`);
    await app.press("e");
    await app.until((x) => x.focusMode.checkpoint || (x.thread && x.thread.id !== cur), "the next conversation or the checkpoint");
  }
  return app.until((x) => x.focusMode.checkpoint, "the checkpoint");
}

const bar = (x) => ({ sec: x.focusMode?.section ?? null, text: x.focusMode?.sectionText ?? null, left: x.focusMode?.left ?? null, thread: x.thread?.id ?? null, checkpoint: x.focusMode?.checkpoint ?? null });

test(
  "Smart: G F starts in Needs you; J across the boundary changes the pill; ] skips to the next section, [ goes back to its first",
  { covers: ["focus.nextSection@focus", "focus.prevSection@focus"] },
  async (app) => {
    let s = await startFocus(app);
    assert.match(s.focusMode.sectionText, /^Needs you · 3 left$/);
    const firstNeeds = s.thread.id;
    for (let i = 0; i < 3; i++) {
      const cur = (await app.state()).thread.id;
      await app.press("j");
      await app.until((x) => x.thread && x.thread.id !== cur, "J: the next one");
    }
    s = await app.until((x) => x.focusMode.section === "today", "J past the last of Needs you: the pill reads New today");
    const firstToday = s.thread.id;
    await app.press("]");
    s = await app.until((x) => x.focusMode.section === "week" && x.thread && x.thread.id !== firstToday, "]: This week");
    assert.match(s.focusMode.sectionText, /^This week · 6 left$/);
    assert.ok(s.focusMode.skipped >= 8, `the rest of Needs you and New today count as skipped (${s.focusMode.skipped})`);
    await app.press("[");
    s = await app.until((x) => x.focusMode.section === "today", "[: back to New today");
    assert.equal(s.thread.id, firstToday, "[ lands on the section's first undecided conversation");
    await app.press("[");
    s = await app.until((x) => x.focusMode.section === "needs", "[: back to Needs you");
    assert.equal(s.thread.id, firstNeeds);
  },
);

test(
  "Newest then Smart: the same conversation, the same skipped ones",
  { covers: ["focus.toggle@list"] },
  async (app) => {
    let s = await startFocus(app);
    await app.press("j");
    s = await app.until((x) => x.focusMode.skipped === 1, "one skipped");
    const here = s.thread.id;
    const left = s.focusMode.left;
    await app.click('.fx-order-btn:nth-child(2)');
    s = await app.until((x) => x.focusMode && !x.focusMode.loading && x.thread, "Newest");
    await app.click('.fx-order-btn:nth-child(1)');
    s = await app.until((x) => x.focusMode && x.thread?.id === here, "Smart again: the same conversation");
    assert.equal(s.focusMode.left, left, "left is the same in every order");
    assert.equal(s.focusMode.skipped, 1, "the skipped one is still skipped");
    assert.equal(s.focusMode.section, "needs");
  },
);

test(
  "] and [ do nothing in the list, while typing, in the composer and in Settings",
  { covers: ["focus.nextSection@list", "focus.prevSection@list", "focus.nextSection@typing", "focus.prevSection@typing", "focus.nextSection@composer", "focus.prevSection@composer", "focus.nextSection@settings", "focus.prevSection@settings"] },
  async (app) => {
    const pick = (x) => ({ rows: x.rows.map((r) => r.id).join(","), cursor: x.cursor?.id ?? null, title: x.title, thread: x.thread?.id ?? null, focus: !!x.focusMode, dialogs: x.dialogs });
    await app.unchanged(() => app.press("]", "["), pick, "the list (] and [ are Focus keys)");
    // Typing: the brackets go into the field.
    await app.press("/");
    await app.until((x) => x.search?.focused, "search field focused");
    await app.press("]", "[");
    let s = await app.until((x) => x.search?.value === "][", "typed into the field");
    assert.equal(s.focusMode, null);
    await app.press("escape");
    await app.until((x) => !x.search?.focused, "out of the field");
    await app.press("escape");
    await app.until((x) => x.rows.length > 0 && !x.search, "the list");
    // The composer in Focus: the brackets are text, the walk stays.
    s = await startFocus(app);
    const before = bar(s);
    await app.press("r");
    await app.until((x) => x.composer?.focused, "the reply composer");
    await app.press("]", "[");
    s = await app.state();
    assert.deepEqual(bar(s), before, "the walk did not move");
    assert.ok(s.composer?.focused, "still writing");
    await app.press("escape");
    await app.until((x) => !x.composer, "composer closed");
    // Settings over Focus.
    await app.press("mod+,");
    await app.until((x) => x.dialogs.includes("Settings"), "Settings open");
    const pickBar = (x) => ({ ...bar(x), dialogs: x.dialogs });
    await app.unchanged(() => app.press("]", "["), pickBar, "Settings (] and [ do nothing under it)");
  },
);

test(
  "Checkpoint: after this week's sections, 'You’re caught up on this week'; E and ] are inert on it; ↵ keeps going into the backlog",
  { covers: ["thread.open@focus-checkpoint", "triage.archive@focus-checkpoint", "focus.nextSection@focus-checkpoint", "focus.prevSection@focus-checkpoint"], timeout: 30_000 },
  async (app) => {
    await startFocus(app);
    let s = await toCheckpoint(app);
    assert.equal(s.focusMode.checkpointText, "You’re caught up on this week.");
    assert.equal(s.thread, null, "no conversation on screen");
    const left = s.focusMode.left;
    await app.unchanged(() => app.press("e", "]", "["), bar, "the checkpoint (decision and section keys act on nothing)");
    assert.equal((await app.state()).focusMode.left, left);
    await app.press("enter");
    s = await app.until((x) => x.thread && /^m:/.test(x.focusMode.section ?? ""), "↵: the backlog's first conversation");
  },
);

test(
  "Checkpoint: Esc stops there (no summary toast: the card was the summary)",
  { covers: ["nav.back@focus-checkpoint"], timeout: 30_000 },
  async (app) => {
    await startFocus(app);
    await toCheckpoint(app);
    await app.press("escape");
    const s = await app.until((x) => !x.focusMode && x.title === "Inbox" && x.rows.length > 0, "focus left");
    assert.ok(!s.toasts.some((t) => /^Focus:/.test(t)), `no summary toast: ${JSON.stringify(s.toasts)}`);
  },
);

test("Finishing a section says so in the message slot (never focused); E pressed at once still decides the next one", {}, async (app) => {
  let s = await startFocus(app);
  const left0 = s.focusMode.left;
  const focusBefore = s.focus;
  for (let i = 0; i < 3; i++) {
    const cur = (await app.state()).thread.id;
    await app.press("e");
    await app.until((x) => x.thread && x.thread.id !== cur, "next");
  }
  s = await app.until((x) => /Nobody is waiting on you\./.test(x.focusMode.slot ?? ""), "the Needs you line");
  assert.deepEqual(s.focus, focusBefore, "the message slot never takes focus");
  const cur = s.thread.id;
  await app.press("e");
  s = await app.until((x) => x.thread && x.thread.id !== cur && x.focusMode.left === left0 - 4, "E under the message decides the next one");
  assert.equal(s.focusMode.section, "today");
});

test("End card: what it bought you, in minutes and clicks you didn’t make", { query: { threads: "40" }, timeout: 30_000 }, async (app) => {
  await app.press("g f");
  await app.until((x) => x.focusMode && (x.thread || x.focusMode.end), "focus");
  for (let i = 0; i < 30; i++) {
    const s = await app.state();
    if (s.focusMode.end) break;
    if (s.focusMode.checkpoint) {
      await app.press("enter");
      await app.until((x) => !x.focusMode.checkpoint, "past the checkpoint");
      continue;
    }
    const cur = s.thread?.id;
    if (!cur) {
      await app.settle(50);
      continue;
    }
    await app.press("e");
    await app.until((x) => x.focusMode.end || x.focusMode.checkpoint || (x.thread && x.thread.id !== cur), "next");
  }
  const s = await app.until((x) => x.focusMode.end && /bought back/.test(x.focusMode.endBody), "the end card with time bought back");
  assert.match(s.focusMode.endBody, /clicks you didn’t make/);
  assert.equal(s.focusMode.endText, "Inbox zero.");
});

test("Esc after 5 decisions: a summary toast; the list is back and J moves it", { timeout: 20_000 }, async (app) => {
  await startFocus(app);
  for (let i = 0; i < 5; i++) {
    const cur = (await app.state()).thread.id;
    await app.press("e");
    await app.until((x) => x.thread && x.thread.id !== cur, "next");
  }
  await app.press("escape");
  let s = await app.until((x) => !x.focusMode && x.rows.length > 0 && x.toasts.some((t) => /^Focus: 5 decided/.test(t)), "the summary toast");
  const cursor = s.cursor?.id;
  await app.press("j");
  s = await app.until((x) => x.cursor && x.cursor.id !== cursor, "J moves the list (the toast takes no keys)");
});

test("A view taken to zero by E shows its zero state; the Today line counts it", { query: { threads: "40" } }, async (app) => {
  let s = await app.state();
  const n = s.rows.length;
  assert.ok(n > 0 && n < 10, `a small inbox (${n})`);
  assert.match(s.today ?? "", /^Today 0 handled/);
  for (let i = 0; i < n; i++) {
    const before = (await app.state()).rows.length;
    await app.press("e");
    await app.until((x) => x.rows.length === before - 1, "one fewer");
  }
  s = await app.until((x) => /^Inbox zero\./.test(x.zero ?? ""), "the zero state");
  s = await app.until((x) => new RegExp(`^Today ${n} handled`).test(x.today ?? ""), `Today ${n} handled`);
});

test("The inbox crossing a milestone downward gets one quiet toast", { query: { threads: "2080" }, timeout: 30_000 }, async (app) => {
  await app.until((x) => x.rows.length > 0, "inbox");
  const count = async () => app.eval(() => Number((document.querySelector(".main-sub")?.textContent ?? "").replace(/[^\d]/g, "")));
  let total = await count();
  assert.ok(total >= 200 && total < 210, `the inbox opens at 200 or more (${total})`);
  while (total >= 200) {
    const was = total;
    await app.press("e");
    for (let i = 0; i < 80 && (await count()) === was; i++) await app.settle(25);
    total = await count();
  }
  await app.until((x) => x.toasts.some((t) => /^Inbox under 200\./.test(t)), "Inbox under 200.");
});

test("Palette: Show your week opens Your week; Esc closes it", { covers: ["progress.open@palette"] }, async (app) => {
  await app.press("e");
  await app.until((x) => /^Today 1 handled/.test(x.today ?? ""), "Today 1 handled");
  await app.press("mod+k");
  await app.until((x) => x.dialogs.includes("Command palette"), "palette");
  await app.type("Show your week");
  await app.page.waitForSelector('[role=dialog][aria-label="Command palette"] [role=option][aria-selected=true]', { timeout: 4000 });
  await app.press("enter");
  let s = await app.until((x) => x.dialogs.includes("Your week"), "Your week");
  const text = await app.eval(() => document.querySelector('[role=dialog][aria-label="Your week"]')?.textContent ?? "");
  assert.match(text, /Caught up \d of the last 7 days/);
  await app.press("escape");
  s = await app.until((x) => !x.dialogs.includes("Your week"), "Esc closes it");
});

test("Reduced motion: no delight animation runs after a decision", {}, async (app) => {
  await app.page.emulateMedia({ reducedMotion: "reduce" });
  for (let i = 0; i < 80 && (await app.eval(() => document.documentElement.dataset.delightMotion)) !== "off"; i++) await app.settle(25);
  assert.equal(await app.eval(() => document.documentElement.dataset.delightMotion), "off", "the app follows the system setting");
  await startFocus(app);
  const cur = (await app.state()).thread.id;
  await app.press("e");
  await app.until((x) => x.thread && x.thread.id !== cur, "next");
  const running = await app.eval(() =>
    document
      .getAnimations()
      .filter((a) => {
        const t = a.effect && "target" in a.effect ? a.effect.target : null;
        return t instanceof Element && !!t.closest(".fx-bar, .fx-keys, .fx-card, .dl-zero, .dl-today, .dl-chip, .dl-slot");
      })
      .map((a) => a.animationName ?? a.transitionProperty ?? "?"),
  );
  assert.deepEqual(running, [], "every delight animation is off");
});
