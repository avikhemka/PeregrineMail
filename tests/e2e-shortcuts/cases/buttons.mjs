// Conversation buttons (owner, Dec 2026): the header's Done / Remind me / Move / Star / Trash and the
// Reply all / Reply / Forward buttons do exactly what E / H / L / S / # and Enter / R / F do, and
// the keys keep working after a click (focus goes back to the page, not left on a button).

import { test, assert } from "../lib/harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ONE_FILE = "t3-acc1"; // receipts@paperline: one sender
const ME_UMA = "t5-acc1"; // me + Uma, 7 messages

function probe() {
  const txt = (el) => (el ? el.textContent.replace(/\s+/g, " ").trim() : null);
  const a = document.querySelector("article.tv[data-thread-id]");
  const c = document.querySelector("section.composer");
  const chips = (label) => {
    const inp = c?.querySelector(`input[aria-label="${label}"]`);
    return inp ? [...inp.parentElement.querySelectorAll(".token:not(.token--pending) .token-x")].map((b) => b.getAttribute("aria-label").replace(/^Remove /, "")) : null;
  };
  return {
    actions: a ? [...a.querySelectorAll(".tv-actions .tv-act")].map((b) => ({ id: b.getAttribute("data-command"), title: `${b.getAttribute("data-tip")} [${b.getAttribute("data-cmd")}]`, pressed: b.getAttribute("aria-pressed") })) : [],
    replyBar: a ? [...a.querySelectorAll(".tv-replybar .tv-reply")].map((b) => ({ kind: b.getAttribute("data-reply"), primary: b.classList.contains("tv-reply--primary"), title: `${b.getAttribute("data-tip")} [${b.getAttribute("data-cmd")}]` })) : [],
    composer: c ? { title: c.getAttribute("aria-label"), to: chips("To"), cc: chips("Cc") } : null,
    when: document.querySelector(".when[role=dialog]")?.getAttribute("aria-label") ?? null,
    focusTag: document.activeElement && document.activeElement !== document.body ? document.activeElement.tagName.toLowerCase() : null,
    draftArgs: window.__peregrineMock?.lastArgs?.("draft_create") ?? null,
    openMsgs: a ? [...a.querySelectorAll(".tv-msgs:not(.tv-prerender) > li")].map((li) => (li.classList.contains("msg--open") ? "open" : li.classList.contains("tv-more") ? "more" : "closed")) : [],
    subject: txt(a?.querySelector(".tv-subject")),
  };
}
const p = (app) => app.eval(probe);
async function pUntil(app, pred, what, timeout = 4000) {
  const t0 = Date.now();
  let s;
  for (;;) {
    s = await p(app);
    try {
      if (pred(s)) return s;
    } catch {
      /* not yet */
    }
    if (Date.now() - t0 > timeout) throw Object.assign(new Error(`Timed out after ${timeout} ms waiting for: ${what}`), { state: s });
    await sleep(25);
  }
}

async function cursorTo(app, id) {
  const s = await app.state();
  const target = s.rows.find((x) => x.id === id);
  assert.ok(target, `row ${id} not in the list: ${s.rows.map((x) => x.id).join(", ")}`);
  const delta = target.index - s.cursor.index;
  for (let i = 0; i < Math.abs(delta); i++) await app.press(delta > 0 ? "j" : "k");
  return app.until((x) => x.cursor?.id === id, `cursor on ${id}`);
}
async function open(app, id) {
  await cursorTo(app, id);
  await app.openThread();
  await app.page.waitForSelector(`article.tv[data-thread-id="${id}"] .tv-msgs .msg--open`, { timeout: 4000 });
  return pUntil(app, (x) => x.actions.length === 5 && x.replyBar.length >= 2, "conversation with its buttons");
}
const act = (app, id) => app.click(`article.tv .tv-actions .tv-act[data-command="${id}"]`);
const reply = (app, kind) => app.click(`article.tv .tv-replybar .tv-reply[data-reply="${kind}"]`);

test("Header buttons: Done, Remind me, Move, Star, Trash, each with its command (its keys) in the tooltip", async (app) => {
  let s = await open(app, ONE_FILE);
  assert.deepEqual(
    s.actions.map((a) => a.title),
    ["Mark done [triage.archive]", "Remind me [snooze.open]", "Move or label [triage.move]", "Star [triage.star]", "Trash [triage.trash]"],
  );
  assert.equal(s.focusTag, null);
});

test("Star button stars like S; S still works after the click (focus handed back)", async (app) => {
  await open(app, ONE_FILE);
  await act(app, "triage.star");
  let st = await app.until((x) => x.openFlags?.headerStar, "starred by the button");
  let s = await pUntil(app, (x) => x.actions.find((a) => a.id === "triage.star").pressed === "true", "star pressed");
  assert.equal(s.actions.find((a) => a.id === "triage.star").title, "Unstar [triage.star]");
  assert.equal(s.focusTag, null, "the button gave focus back");
  await app.press("s");
  st = await app.until((x) => x.openFlags && !x.openFlags.headerStar, "S unstars");
  assert.equal(st.thread.id, ONE_FILE);
  // J still moves to the next conversation after a click.
  await act(app, "triage.star");
  await app.until((x) => x.openFlags?.headerStar, "starred again");
  await app.press("j");
  await app.until((x) => x.thread && x.thread.id !== ONE_FILE, "J after a click opens the next conversation");
});

test("Remind me and Move buttons open the same pickers as H and L; Esc closes them and the conversation stays", async (app) => {
  await open(app, ONE_FILE);
  await act(app, "snooze.open");
  await pUntil(app, (x) => x.when, "Remind me picker open");
  await app.press("escape");
  let s = await pUntil(app, (x) => !x.when, "picker closed");
  assert.equal((await app.state()).thread?.id, ONE_FILE);
  await act(app, "triage.move");
  await app.until((x) => x.dialogs.includes("Move or label"), "Move picker open");
  await app.press("escape");
  const st = await app.until((x) => !x.dialogs.length && x.thread, "Move picker closed");
  assert.equal(st.thread.id, ONE_FILE);
  s = await p(app);
  assert.equal(s.composer, null);
});

test("Done button marks done like E (the next conversation opens, Z undoes); Trash button like #", async (app) => {
  await open(app, ONE_FILE);
  await act(app, "triage.archive");
  let s = await app.until((x) => x.thread && x.thread.id !== ONE_FILE, "done: the next conversation opens (NAV-2)");
  const next = s.thread.id;
  await app.press("escape");
  s = await app.until((x) => !x.thread && x.rows.length, "list");
  assert.ok(!s.rows.some((r) => r.id === ONE_FILE), "the done row left the Inbox");
  await app.press("z");
  s = await app.until((x) => x.rows.some((r) => r.id === ONE_FILE), "Z brings it back");
  await open(app, next);
  await act(app, "triage.trash");
  s = await app.until((x) => x.thread && x.thread.id !== next, "trashed: the next conversation opens");
  await app.press("escape");
  s = await app.until((x) => !x.thread && x.rows.length, "list");
  assert.ok(!s.rows.some((r) => r.id === next), "the trashed row left the Inbox");
});

test("Reply bar on a one-sender conversation: Reply leads, no Reply all; Reply and Forward open what R and F open", async (app) => {
  let s = await open(app, ONE_FILE);
  assert.deepEqual(s.replyBar.map((b) => b.kind), ["reply", "forward"]);
  assert.equal(s.replyBar[0].primary, true);
  assert.equal(s.replyBar[0].title, "Reply [compose.reply]");
  await reply(app, "reply");
  s = await pUntil(app, (x) => x.composer?.title === "Reply", "Reply composer");
  const viaButton = s.composer;
  await app.press("escape");
  await pUntil(app, (x) => !x.composer, "closed");
  await app.press("r");
  s = await pUntil(app, (x) => x.composer?.title === "Reply" && x.composer.to?.length, "R composer");
  assert.deepEqual(s.composer.to, viaButton.to, "the button and R address the same people");
  await app.press("escape");
  await pUntil(app, (x) => !x.composer, "closed");
  await reply(app, "forward");
  await pUntil(app, (x) => x.composer?.title === "Forward", "Forward composer");
});

test("Reply bar with several people: Reply all leads and opens what Enter opens", async (app) => {
  // Step through All mail with J until a conversation's newest message has several people on it.
  await app.press("g a");
  await app.until((x) => x.title === "All mail" && x.rows.length, "All mail");
  await app.openThread();
  let found = null;
  for (let i = 0; i < 120 && !found; i++) {
    const s = await pUntil(app, (x) => x.replyBar.length >= 2, "reply bar");
    if (s.replyBar[0].kind === "replyAll") found = s;
    else {
      const id = (await app.state()).thread.id;
      await app.press("j");
      await app.until((x) => x.thread && x.thread.id !== id, "J: next conversation");
    }
  }
  assert.ok(found, "a conversation with several people in the fixture");
  assert.deepEqual(found.replyBar.map((b) => b.kind), ["replyAll", "reply", "forward"]);
  assert.equal(found.replyBar[0].title, "Reply all [compose.replyAll]");
  await reply(app, "replyAll");
  let s = await pUntil(app, (x) => x.composer?.title === "Reply all" && x.composer.to?.length, "Reply all composer");
  const viaButton = s.composer;
  await app.press("escape");
  await pUntil(app, (x) => !x.composer, "closed");
  await app.press("enter");
  s = await pUntil(app, (x) => x.composer?.title === "Reply all" && x.composer.to?.length, "Enter: Reply all composer");
  assert.deepEqual({ to: s.composer.to, cc: s.composer.cc }, { to: viaButton.to, cc: viaButton.cc }, "same recipients as Enter");
});

test("An older message's header Reply replies to that message, not the newest", async (app) => {
  await open(app, ME_UMA);
  // Expand the first (oldest) message, then use its own header buttons.
  await app.click("article.tv .tv-msgs:not(.tv-prerender) > li.msg--collapsed .msg-collapsed");
  await pUntil(app, (x) => x.openMsgs[0] === "open", "oldest message expanded");
  const ids = await app.eval(() => [...document.querySelectorAll("article.tv .tv-msgs:not(.tv-prerender) > li.msg--open")].length);
  assert.ok(ids >= 2, "two open messages");
  await app.click("article.tv .tv-msgs:not(.tv-prerender) > li.msg--open:first-child .msg-act[data-reply=reply]");
  let s = await pUntil(app, (x) => x.composer?.title === "Reply", "Reply composer");
  assert.equal(s.draftArgs?.args?.kind, "reply");
  assert.equal(s.draftArgs?.args?.threadId, ME_UMA);
  const older = s.draftArgs?.args?.messageId;
  assert.ok(older, `the draft names a message (${JSON.stringify(s.draftArgs)})`);
  await app.press("escape");
  await pUntil(app, (x) => !x.composer, "closed");
  // The newest message's header Reply is R: no message id, the newest.
  await app.click("article.tv .tv-msgs:not(.tv-prerender) > li.msg--open:last-child .msg-act[data-reply=reply]");
  s = await pUntil(app, (x) => x.composer?.title === "Reply", "Reply composer (newest)");
  assert.equal(s.draftArgs?.args?.messageId, undefined, "the newest message's button is R");
});

/** Press Tab until the focused element matches `selector` (the browser's own focus order). */
async function tabTo(app, selector, max = 60) {
  for (let i = 0; i < max; i++) {
    await app.page.keyboard.press("Tab");
    if (await app.eval((sel) => !!document.activeElement?.matches(sel), selector)) return;
  }
  throw new Error(`Tab never reached ${selector}`);
}

test("A header button reached with Tab: Enter / Space press it (nothing else runs)", async (app) => {
  await open(app, ONE_FILE);
  await tabTo(app, 'article.tv .tv-act[data-command="triage.star"]');
  await app.press("enter");
  let st = await app.until((x) => x.openFlags?.headerStar, "Enter on the focused Star button stars");
  let s = await p(app);
  assert.equal(s.composer, null, "Enter pressed the button, it did not Reply all");
  assert.equal(st.thread.id, ONE_FILE);
  // The button keeps focus after a keyboard press; Space on it unstars (no Quick Look, no page down).
  assert.equal(await app.eval(() => document.activeElement?.getAttribute("data-command")), "triage.star", "focus stays on the pressed button");
  const q0 = await app.eval(() => window.__peregrineMock.calls().file_quicklook ?? 0);
  await app.press("space");
  st = await app.until((x) => x.openFlags && !x.openFlags.headerStar, "Space on the focused Star button unstars");
  assert.equal(await app.eval(() => window.__peregrineMock.calls().file_quicklook ?? 0), q0, "no Quick Look");
  // Enter on a Tab-focused Reply bar button is that button.
  await tabTo(app, 'article.tv .tv-replybar .tv-reply[data-reply="forward"]');
  await app.press("enter");
  s = await pUntil(app, (x) => x.composer?.title === "Forward", "Enter on the focused Forward button forwards");
});

test("A list control reached with Tab: Space presses it instead of opening the cursor row", async (app) => {
  const s0 = await app.state();
  assert.equal(s0.title, "Inbox");
  await tabTo(app, "nav .sb-item[data-tip^='Starred']");
  await app.press("space");
  const s = await app.until((x) => x.title === "Starred", "Space pressed the sidebar's Starred");
  assert.equal(s.thread, null, "no conversation opened");
  // After a mouse click the shortcuts still win: Space opens the cursor row.
  await app.click("nav .sb-item[data-tip^='Inbox']");
  await app.until((x) => x.title === "Inbox" && x.rows.length, "Inbox again");
  const id = (await app.state()).cursor?.id;
  await app.press("space");
  await app.until((x) => x.thread && x.thread.id === id, "Space after a click opens the cursor row");
});

test("A mouse click right after a Tab is a click: Space then opens the cursor row, not the clicked control", async (app) => {
  await app.until((x) => x.title === "Inbox" && x.rows.length, "Inbox");
  await tabTo(app, "nav .sb-item[data-tip^='Starred']");
  // Tab and the click within a few ms of each other: focus that lands on the click is mouse focus.
  await app.page.keyboard.press("Tab");
  await app.page.click("nav .sb-item[data-tip^='Inbox']");
  await app.settle();
  const id = (await app.until((x) => x.title === "Inbox" && x.cursor, "Inbox cursor")).cursor.id;
  await app.press("space");
  const s = await app.until((x) => x.thread && x.thread.id === id, "Space opens the cursor row");
  assert.equal(s.title === "Starred", false);
});
