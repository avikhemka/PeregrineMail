// Focus mode and Think later (docs/focus-mode.md): G F walks a view one conversation at a time,
// every decision is one key and opens the next, T parks a conversation on the Think later pile
// (G L), ⌥T gives it a time. Each case presses real keys and asserts what the owner would see;
// the walk's state comes from the focus bar ("N left"), the pile from the UI's store.

import { test, assert } from "../lib/harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pileIds = (s) => (s.pile ?? []).map((p) => p.id).sort();

/** G F from the list: focus is on and its first conversation open. */
async function startFocus(app) {
  await app.press("g f");
  return app.until((x) => x.focusMode && x.thread && x.focusMode.left > 0 && x.rows.length === 0, "focus mode with a conversation open");
}

/** Wait until the pile has been loaded from the backend (the store reports it). */
const pileLoaded = (app, n = 0) => app.until((x) => Array.isArray(x.pile) && x.pile.length >= n, `pile loaded (${n})`);

test(
  "Focus: G F walks the inbox; E decides and opens the next, J skips, K goes back, Z returns to the decided one, Esc leaves on it",
  { covers: ["focus.toggle@list", "triage.archive@focus", "nav.down@focus", "nav.up@focus", "triage.undo@focus", "nav.back@focus"] },
  async (app) => {
    const listTotal = (await app.state()).rows.length;
    let s = await startFocus(app);
    const left0 = s.focusMode.left;
    assert.ok(left0 >= listTotal, `the walk counts the whole inbox (${left0} ≥ ${listTotal} rows on screen)`);
    assert.ok(s.focusMode.chips.length >= 2, `why-chips shown: ${JSON.stringify(s.focusMode.chips)}`);
    assert.equal(s.title, null, "the list's title bar is gone");
    assert.ok(s.focusMode.keys, "the decision strip shows");
    const a = s.thread.id;

    await app.press("e");
    s = await app.until((x) => x.thread && x.thread.id !== a && x.focusMode.left === left0 - 1, "E: the next conversation opens, one fewer left");
    const b = s.thread.id;

    await app.press("j");
    s = await app.until((x) => x.thread && x.thread.id !== b && x.focusMode.skipped === 1, "J: skipped, the next opens");
    assert.equal(s.focusMode.left, left0 - 1, "a skipped conversation is still left");

    await app.press("k");
    s = await app.until((x) => x.thread?.id === b, "K: back to the skipped one");

    await app.press("z");
    s = await app.until((x) => x.thread?.id === a && x.focusMode.left === left0, "Z: back to the conversation marked done, counted as left again");

    await app.press("escape");
    s = await app.until((x) => !x.focusMode && x.title === "Inbox" && x.rows.length > 0 && !x.thread, "Esc: focus left, the list is back");
    assert.equal(s.cursor?.id, a, "the cursor is on the conversation that was on screen");
  },
);

test(
  "Focus: R replies to the walk's conversation; sending it opens the next; G F again leaves",
  { covers: ["compose.reply@focus", "focus.toggle@focus"] },
  async (app) => {
    let s = await startFocus(app);
    const a = s.thread.id;
    const left0 = s.focusMode.left;
    await app.press("r");
    s = await app.until((x) => x.composer?.focused, "the reply composer opens with focus in the body");
    assert.match(s.composer.title, /reply/i);
    for (let i = 0; i < 80 && !(await app.eval(() => document.querySelectorAll("section.composer .token:not(.token--pending)").length)); i++) await sleep(25);
    await app.type("Sounds good, go ahead.");
    await app.press("mod+enter");
    s = await app.until((x) => !x.composer && x.thread && x.thread.id !== a && x.focusMode.left === left0 - 1, "sent: the next conversation opens");
    await app.press("g f");
    await app.until((x) => !x.focusMode && x.title === "Inbox", "G F again leaves focus");
  },
);

test(
  "Focus: ⌘↵ (Send and mark done) on the walk's conversation advances exactly once; Z brings it and its draft back",
  { covers: ["composer.send@composer", "triage.undo@focus"], timeout: 30_000 },
  async (app) => {
    let s = await startFocus(app);
    const a = s.thread.id;
    const left0 = s.focusMode.left;
    await app.press("r");
    s = await app.until((x) => x.composer?.focused, "the reply composer");
    for (let i = 0; i < 80 && !(await app.eval(() => document.querySelectorAll("section.composer .token:not(.token--pending)").length)); i++) await sleep(25);
    await app.type("On it.");
    await app.press("mod+enter");
    s = await app.until((x) => !x.composer && x.thread && x.thread.id !== a && x.focusMode.left === left0 - 1, "sent and done: the next conversation opens, one fewer left", 8000);
    const b = s.thread.id;
    await app.settle(400);
    s = await app.state();
    assert.equal(s.focusMode.left, left0 - 1, "one decision, not two");
    assert.equal(s.thread?.id, b, "the walk moved once");
    await app.press("z");
    s = await app.until((x) => x.thread?.id === a && x.focusMode.left === left0 && x.composer, "Z: back to the replied conversation, its draft reopened", 8000);
  },
);

test(
  "Focus: ⌘↵ (done) whose send fails later: the walk stays on the conversation you are reading; the failed one waits with the skipped",
  { covers: ["composer.send@composer"], init: (v) => localStorage.setItem("pg.mock.settings", JSON.stringify({ values: v })), initArg: { undoSendSeconds: 1 }, timeout: 40_000 },
  async (app) => {
    await app.eval(() => window.__peregrineMock.failNextSend());
    let s = await startFocus(app);
    const a = s.thread.id;
    const left0 = s.focusMode.left;
    await app.press("r");
    await app.until((x) => x.composer?.focused, "the reply composer");
    for (let i = 0; i < 80 && !(await app.eval(() => document.querySelectorAll("section.composer .token:not(.token--pending)").length)); i++) await sleep(25);
    await app.type("On it.");
    await app.press("mod+enter");
    s = await app.until((x) => !x.composer && x.thread && x.thread.id !== a && x.focusMode.left === left0 - 1, "sent and done: the next opens", 8000);
    const b = s.thread.id;
    s = await app.until((x) => x.toasts.includes("Couldn’t send your message"), "the failure toast", 15_000);
    await app.settle(400);
    s = await app.state();
    assert.equal(s.thread?.id, b, "the walk did not jump back");
    assert.equal(s.focusMode.left, left0, "the failed one is left again");
    assert.equal(s.focusMode.skipped, 1, "waiting with the skipped ones");
    await app.press("k");
    await app.until((x) => x.thread?.id === a, "K reaches it");
  },
);

test(
  "Focus: ⌘⇧↵ (just send) advances the walk; Z takes the send back and returns to that conversation",
  { covers: ["composer.sendAlt@composer", "triage.undo@focus"], init: (v) => localStorage.setItem("pg.mock.settings", JSON.stringify({ values: v })), initArg: { undoSendSeconds: 20 }, timeout: 30_000 },
  async (app) => {
    let s = await startFocus(app);
    const a = s.thread.id;
    const left0 = s.focusMode.left;
    await app.press("r");
    await app.until((x) => x.composer?.focused, "the reply composer");
    for (let i = 0; i < 80 && !(await app.eval(() => document.querySelectorAll("section.composer .token:not(.token--pending)").length)); i++) await sleep(25);
    await app.type("Noted.");
    await app.press("mod+shift+enter");
    s = await app.until((x) => !x.composer && x.thread && x.thread.id !== a && x.focusMode.left === left0 - 1 && x.toasts.includes("Sent"), "sent: the walk moves on", 8000);
    await app.press("z");
    s = await app.until((x) => x.thread?.id === a && x.focusMode.left === left0 && x.composer, "Z: back to it, its draft reopened", 8000);
  },
);

test(
  "Think later: T parks the cursor row, a selection and the open conversation (they leave the inbox); Z puts the newest back",
  { covers: ["thinkLater.toggle@list", "thinkLater.toggle@selection", "thinkLater.toggle@thread"] },
  async (app) => {
    let s = await pileLoaded(app);
    const x0 = s.cursor.id;
    await app.press("t");
    s = await app.until((x) => !x.rows.some((r) => r.id === x0) && pileIds(x).includes(x0), "T: the row leaves the inbox, onto the pile");
    assert.ok(s.toasts.some((t) => /Think later/.test(t)), `toast: ${JSON.stringify(s.toasts)}`);
    await app.until((x) => x.pileCount === 1, "the sidebar counts the pile");
    await app.press("z");
    s = await app.until((x) => x.rows.some((r) => r.id === x0) && !pileIds(x).includes(x0), "Z: back in the inbox, off the pile");

    // A selection of two.
    await app.press("x", "shift+j");
    s = await app.until((x) => x.rows.filter((r) => r.checked).length === 2, "two rows checked");
    const two = s.rows.filter((r) => r.checked).map((r) => r.id);
    await app.press("t");
    s = await app.until((x) => two.every((id) => !x.rows.some((r) => r.id === id) && pileIds(x).includes(id)), "both leave the inbox, onto the pile");

    // The open conversation: the next one opens.
    s = await app.openThread();
    const open = s.thread.id;
    await app.press("t");
    s = await app.until((x) => x.thread && x.thread.id !== open && pileIds(x).includes(open), "the next conversation opens; the parked one is on the pile");
  },
);

test(
  "Focus: T is a decision (on the pile, the next opens); ⌥T asks for a time first",
  { covers: ["thinkLater.toggle@focus", "thinkLater.until@focus"] },
  async (app) => {
    await pileLoaded(app);
    let s = await startFocus(app);
    const a = s.thread.id;
    const left0 = s.focusMode.left;
    await app.press("t");
    s = await app.until((x) => x.thread && x.thread.id !== a && x.focusMode.left === left0 - 1 && pileIds(x).includes(a), "T: on the pile, the next opens");
    const b = s.thread.id;
    await app.press("alt+t");
    await app.until((x) => x.dialogs.includes("Think later until"), "the When picker for Think later");
    await app.type("tom 9am");
    await app.press("enter");
    s = await app.until((x) => !x.dialogs.length && x.thread && x.thread.id !== b && x.pile.some((p) => p.id === b && p.resurfaceAt), "a time: parked with it, the next opens");
    assert.equal(s.focusMode.left, left0 - 2);
  },
);

test(
  "⌥T in the list and in a conversation: Think later until a time; the pile row says when it comes back",
  { covers: ["thinkLater.until@list", "thinkLater.until@thread", "go.thinkLater@list"] },
  async (app) => {
    let s = await pileLoaded(app);
    const x0 = s.cursor.id;
    await app.press("alt+t");
    await app.until((x) => x.dialogs.includes("Think later until"), "picker open");
    await app.press("mod+1");
    s = await app.until((x) => !x.dialogs.length && !x.rows.some((r) => r.id === x0) && x.pile.some((p) => p.id === x0 && p.resurfaceAt), "parked with the first preset's time");
    s = await app.openThread();
    const open = s.thread.id;
    await app.press("alt+t");
    await app.until((x) => x.dialogs.includes("Think later until"), "picker open over the conversation");
    await app.press("mod+2");
    s = await app.until((x) => !x.dialogs.length && x.thread?.id !== open && x.pile.some((p) => p.id === open && p.resurfaceAt), "parked; the next conversation opens");
    await app.press("escape");
    await app.press("g l");
    s = await app.until((x) => x.title === "Think later" && x.rows.length === 2, "G L: the pile, two conversations");
    const markers = await app.eval(() => [...document.querySelectorAll(".tl .row-thinklater")].map((e) => e.textContent));
    assert.equal(markers.length, 2, "each row says when it comes back");
    assert.ok(markers.every((m) => /^Back /.test(m)), JSON.stringify(markers));
  },
);

test(
  "Think later view: T sends a conversation back to the Inbox, ⌥T changes its time, G F walks the pile",
  { covers: ["thinkLater.toggle@think-later", "thinkLater.until@think-later", "focus.toggle@think-later"], query: { pile: "3" } },
  async (app) => {
    await pileLoaded(app, 3);
    await app.press("g l");
    let s = await app.until((x) => x.title === "Think later" && x.rows.length === 3, "the pile view lists three");
    const first = s.cursor.id;
    await app.press("alt+t");
    await app.until((x) => x.dialogs.includes("Think later until"), "picker");
    await app.type("next mon 9am");
    await app.press("enter");
    s = await app.until((x) => !x.dialogs.length && x.pile.some((p) => p.id === first && p.resurfaceAt), "the time is set");
    assert.ok(s.rows.some((r) => r.id === first), "still on the pile");
    await app.press("t");
    s = await app.until((x) => !x.rows.some((r) => r.id === first) && !pileIds(x).includes(first) && x.rows.length === 2, "T: back to the Inbox, off the pile");
    assert.ok(s.toasts.some((t) => /Inbox/.test(t)), JSON.stringify(s.toasts));
    await app.press("g f");
    s = await app.until((x) => x.focusMode && x.thread && x.focusMode.left === 2, "focus walks the pile");
    const label = await app.eval(() => [...document.querySelectorAll(".fx-key")].map((b) => b.textContent).join("|"));
    assert.match(label, /Back to Inbox/, "T reads 'Back to Inbox' in the pile");
    await app.press("g i");
    s = await app.until((x) => !x.focusMode && x.title === "Inbox", "G I leaves focus for the Inbox");
    assert.ok(s.rows.some((r) => r.id === first), "the one sent back is in the Inbox");
  },
);

test(
  "Think later view: H takes a conversation off the pile ('off your Think later pile'); Z puts it back on the pile, where it stays",
  { covers: ["snooze.open@think-later", "triage.undo@think-later"], query: { pile: "3" } },
  async (app) => {
    await pileLoaded(app, 3);
    await app.press("g l");
    let s = await app.until((x) => x.title === "Think later" && x.rows.length === 3, "the pile view lists three");
    const first = s.cursor.id;
    await app.press("h");
    await app.until((x) => x.dialogs.includes("Remind me"), "Remind me picker");
    await app.press("enter");
    s = await app.until((x) => !x.dialogs.length && !x.rows.some((r) => r.id === first) && !pileIds(x).includes(first), "off the pile");
    assert.ok(s.toasts.some((t) => /^Reminder .+ · off your Think later pile$/.test(t)), JSON.stringify(s.toasts));
    await app.press("z");
    s = await app.until((x) => x.rows.some((r) => r.id === first) && pileIds(x).includes(first), "Z: back on the pile");
    // The backend's pile agrees: it is still there after leaving and coming back, with no reminder.
    await app.press("g h");
    await app.until((x) => x.title === "Reminders", "Reminders");
    await app.until(async () => app.eval(() => document.body.textContent.includes("No reminders.")), "no reminder left");
    await app.press("g l");
    s = await app.until((x) => x.title === "Think later" && x.rows.length === 3 && x.rows.some((r) => r.id === first), "still on the pile");
  },
);

test(
  "Split inbox: T parks a row out of the split; G F walks the current split",
  { covers: ["thinkLater.toggle@split", "focus.toggle@split"], query: { splits: null } },
  async (app) => {
    let s = await app.until((x) => x.split && x.rows.length, "a split with rows");
    await pileLoaded(app);
    const x0 = s.cursor.id;
    const n = s.rows.length;
    await app.press("t");
    s = await app.until((x) => !x.rows.some((r) => r.id === x0) && pileIds(x).includes(x0), "the row leaves the split");
    assert.ok(s.rows.length <= n);
    await app.press("g f");
    s = await app.until((x) => x.focusMode && x.thread, "focus on the split");
    assert.ok(!pileIds(s).includes(s.thread.id), "a parked conversation is not part of the walk");
  },
);

test(
  "Focus end card: ↵ goes through the skipped ones; E, T and ⌥T touch nothing; G F leaves",
  { covers: ["thread.open@focus-end", "triage.archive@focus-end", "thinkLater.toggle@focus-end", "thinkLater.until@focus-end", "focus.toggle@focus-end"], query: { threads: "40" } },
  async (app) => {
    const inbox = (await app.state()).rows.map((r) => r.id);
    assert.ok(inbox.length >= 2, `a small inbox (${inbox.length})`);
    let s = await startFocus(app);
    const skipped = s.thread.id;
    await app.press("j");
    // Mark the rest done until the end card shows.
    for (let i = 0; i < inbox.length + 2 && !(await app.state()).focusMode.end; i++) {
      // Smart's checkpoint after this week's sections: J carries on into the backlog.
      if ((await app.state()).focusMode.checkpoint) {
        await app.press("j");
        await app.until((x) => !x.focusMode.checkpoint, "past the checkpoint");
        continue;
      }
      const cur = (await app.state()).thread?.id;
      if (!cur) break;
      await app.press("e");
      await app.until((x) => x.focusMode.end || (x.thread && x.thread.id !== cur), "next or the end");
    }
    s = await app.until((x) => x.focusMode.end && !x.thread, "the end card");
    assert.match(s.focusMode.endText, /skipped/i);
    const pick = (x) => ({ fm: x.focusMode, thread: x.thread?.id ?? null, pile: pileIds(x), dialogs: x.dialogs });
    await app.unchanged(() => app.press("e", "t", "alt+t"), pick, "the end card (E, T and ⌥T have no conversation to act on)");
    await app.press("enter");
    s = await app.until((x) => x.thread?.id === skipped, "↵: the skipped one again");
    await app.press("e");
    s = await app.until((x) => x.focusMode.end && x.focusMode.endText === "Inbox zero.", "Inbox zero. (every conversation decided)");
    await app.press("g f");
    s = await app.until((x) => !x.focusMode && x.title === "Inbox", "G F leaves");
    assert.equal(s.rows.length, 0, `every conversation was decided, nothing else was touched (${JSON.stringify(s.rows.map((r) => r.id))})`);
  },
);

test(
  "G L from a conversation and from focus (focus ends first)",
  { covers: ["go.thinkLater@thread", "go.thinkLater@focus"], query: { pile: "2" } },
  async (app) => {
    await pileLoaded(app, 2);
    await app.openThread();
    await app.press("g l");
    let s = await app.until((x) => x.title === "Think later" && !x.thread && x.rows.length === 2, "the pile from a conversation");
    await app.press("g i");
    await app.until((x) => x.title === "Inbox" && x.rows.length, "Inbox");
    await startFocus(app);
    await app.press("g l");
    s = await app.until((x) => !x.focusMode && x.title === "Think later" && x.rows.length === 2, "the pile from focus; focus ended");
  },
);

// ── where the keys must do nothing ─────────────────────────────────────

const KEYS = ["g f", "g l", "t", "alt+t"];
const pickAll = (x) => ({ title: x.title, cursor: x.cursor?.id ?? null, thread: x.thread?.id ?? null, focus: !!x.focusMode, pile: pileIds(x), rows: x.rows.length });

test(
  "Typing in the search field: G F, G L, T and ⌥T type, nothing else happens",
  { covers: ["focus.toggle@typing", "go.thinkLater@typing", "thinkLater.toggle@typing", "thinkLater.until@typing"] },
  async (app) => {
    await pileLoaded(app);
    await app.press("/");
    await app.until((x) => x.search?.focused, "search field focused");
    const before = await app.state();
    await app.press(...KEYS);
    const s = await app.state();
    assert.ok(s.search.focused, "still in the field");
    assert.match(s.search.value, /^gfglt/, `typed: ${JSON.stringify(s.search.value)}`);
    assert.equal(s.focusMode, null);
    assert.deepEqual(pileIds(s), pileIds(before));
  },
);

test(
  "Composer: G F, G L, T and ⌥T go into the draft; no walk starts, nothing is parked",
  { covers: ["focus.toggle@composer", "go.thinkLater@composer", "thinkLater.toggle@composer", "thinkLater.until@composer"] },
  async (app) => {
    await pileLoaded(app);
    await app.press("c");
    await app.until((x) => x.composer?.focused, "composer open");
    await app.eval(() => document.querySelector("section.composer [contenteditable=true]")?.focus());
    await app.unchanged(() => app.press(...KEYS), pickAll, "the inbox behind the composer");
    const s = await app.state();
    assert.ok(s.composer, "the composer is still open");
  },
);

test(
  "Shortcut sheet and Settings: G F, G L, T and ⌥T do nothing underneath",
  { covers: ["focus.toggle@sheet", "go.thinkLater@sheet", "thinkLater.toggle@sheet", "focus.toggle@settings", "go.thinkLater@settings", "thinkLater.toggle@settings", "thinkLater.until@settings"] },
  async (app) => {
    await pileLoaded(app);
    await app.press("?");
    await app.until((x) => x.dialogs.includes("Keyboard shortcuts"), "sheet open");
    await app.click(".sks-title");
    await app.unchanged(() => app.press("g f", "g l", "t"), pickAll, "the inbox behind the sheet");
    await app.press("escape");
    await app.until((x) => !x.dialogs.length, "sheet closed");
    await app.press("mod+,");
    await app.until((x) => x.dialogs.includes("Settings"), "settings open");
    await app.unchanged(() => app.press(...KEYS), pickAll, "the inbox behind Settings");
    for (let i = 0; i < 3 && (await app.state()).dialogs.includes("Settings"); i++) await app.press("escape");
    await app.until((x) => !x.dialogs.includes("Settings"), "settings closed");
    await sleep(50);
  },
);

test("Focus: / (search) and G O (Scheduled) leave focus instead of acting under it", { covers: [] }, async (app) => {
  await startFocus(app);
  await app.press("/");
  let s = await app.until((x) => !x.focusMode && x.search?.focused, "search opens, focus has ended");
  for (let i = 0; i < 3 && (await app.state()).search; i++) await app.press("escape");
  await app.until((x) => !x.search && x.title === "Inbox", "back in the Inbox");
  await app.blur();
  await startFocus(app);
  await app.press("g o");
  s = await app.until((x) => !x.focusMode && x.title === "Scheduled" && !x.thread, "Scheduled shows, focus has ended");
});

test("T outside the Inbox (All mail) parks nothing and says why", { covers: [] }, async (app) => {
  await pileLoaded(app);
  await app.press("g a");
  let s = await app.until((x) => x.title === "All mail" && x.rows.length, "All mail");
  const x0 = s.cursor.id;
  await app.press("t");
  s = await app.until((x) => x.toasts.some((t) => /Think later is for conversations in the Inbox/.test(t)), "toast");
  assert.deepEqual(pileIds(s), []);
  assert.ok(s.rows.some((r) => r.id === x0));
});

test(
  "Focus: H is 'Remind me' (the strip says so); a time decides, the next opens, the toast says 'Reminder … · if no reply'; Z returns; the end card counts 'reminders set'",
  { covers: ["snooze.open@focus", "triage.undo@focus"], query: { threads: "40" } },
  async (app) => {
    let s = await startFocus(app);
    const strip = await app.eval(() => document.querySelector('.fx-keys [data-command="snooze.open"]')?.textContent.replace(/\s+/g, " ").trim() ?? null);
    assert.match(strip ?? "", /Remind me$/, `the key strip: ${strip}`);
    const a = s.thread.id;
    const left0 = s.focusMode.left;
    await app.press("h");
    await app.until((x) => x.dialogs.includes("Remind me"), "the Remind me picker");
    const mode = await app.eval(() => document.querySelector("[role=dialog].when .when-mode")?.textContent ?? "");
    assert.match(mode, /if no reply/);
    await app.press("enter");
    s = await app.until((x) => !x.dialogs.length && x.thread && x.thread.id !== a && x.focusMode.left === left0 - 1, "decided: the next opens");
    assert.ok(s.toasts.some((t) => /^Reminder .+ · if no reply$/.test(t)), `toast ${s.toasts}`);
    await app.press("z");
    s = await app.until((x) => x.thread?.id === a && x.focusMode.left === left0, "Z: back to it, counted as left");
    // Remind me on everything: the end card counts them.
    for (let i = 0; i < 60 && !(await app.state()).focusMode?.end; i++) {
      const cur = (await app.state()).thread?.id;
      if (!cur) break;
      await app.press("h");
      await app.until((x) => x.dialogs.includes("Remind me"), "picker");
      await app.press("enter");
      await app.until((x) => !x.dialogs.length && (x.focusMode.end || (x.thread && x.thread.id !== cur)), "next or the end");
    }
    s = await app.until((x) => x.focusMode.end && !x.thread, "the end card");
    const body = await app.eval(() => document.querySelector(".fx-card--end .fx-card-body")?.textContent ?? "");
    assert.match(body, /\d+ reminders set/, body);
    assert.doesNotMatch(body, /snoozed/i);
  },
);
