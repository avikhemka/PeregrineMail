// Answer chips (docs/answer-chips.md §4, §15.3), group "ai-search-palette": 1–4, 0, ← / →
// under the summary card; the one question; answer each; the chip draft in the composer (⌘',
// ⌥↵, the two-step ⌘↵, ⌘Z); and every context where those keys must do nothing.
//
// Fixtures (?chips=1, src/features/chips/mockChips.ts), newest first on top of the Inbox:
//   row 0 PO approval (1 prepared •, 2 question ?, 3 hand-off →, 4 hold)
//   row 1 invoice with new bank details (risk line; chip 1's draft gets a contradicted flag)
//   row 2 monthly report, on Cc (quiet)
//   row 3 year-end plans, three asks (1 = answer all ▸)
//   row 4 contract review (scheduling)

import { test, assert } from "../lib/harness.mjs";

// Send flow (0.2.16): with "Send and mark done" on (the default), ⌘↵ on a reply also marks the
// conversation done and moves on. Cases that watch the chip row after sending turn it off, so
// ⌘↵ just sends and the conversation stays on screen.
const stayOnSend = (values) => localStorage.setItem("pg.mock.settings", JSON.stringify({ values }));
const STAY = { init: stayOnSend, initArg: { "compose.sendAndMarkDone": false } };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const Q = { chips: "1" };

function chipProbe() {
  const txt = (el) => (el ? el.textContent.replace(/\s+/g, " ").trim() : null);
  const row = document.querySelector("[data-pg-chiprow]");
  const act = document.activeElement;
  const c = document.querySelector("section.composer");
  const body = c?.querySelector(".ed-body");
  let own = null;
  if (body) {
    const clone = body.cloneNode(true);
    clone.querySelectorAll("[data-peregrine-signature], [data-peregrine-quote], .gmail_quote, [data-pg-chip-ghost]").forEach((e) => e.remove());
    own = clone.innerText.replace(/ /g, " ").replace(/[ \t]+/g, " ").trim();
  }
  const field = (label) => {
    const inp = c?.querySelector(`input[aria-label="${label}"]`);
    return inp ? [...inp.parentElement.querySelectorAll(".token:not(.token--pending) .token-x")].map((b) => b.getAttribute("aria-label").replace(/^Remove /, "")) : null;
  };
  const sheet = row?.classList.contains("chip-sheet") ? row : null;
  const q = row?.classList.contains("chip-q") ? row : null;
  return {
    state: row?.getAttribute("data-pg-chip-state") ?? null,
    chips: row ? [...row.querySelectorAll("[data-pg-chip]")].filter((b) => b.getAttribute("data-pg-chip") !== "0").map((b) => ({ label: txt(b.querySelector(".chip-label")), hi: b.classList.contains("chip--hi"), marker: txt(b.querySelector(".chip-marker")) })) : [],
    rowText: txt(row),
    preview: txt(row?.querySelector(".chip-preview")),
    risk: txt(row?.querySelector(".chip-risk")),
    question: q ? { ask: txt(q.querySelector(".chip-q-ask")), value: q.querySelector(".chip-q-input")?.value ?? null, focused: !!act?.classList.contains("chip-q-input"), hi: [...q.querySelectorAll(".chip-q-row")].findIndex((r) => r.classList.contains("is-hi")) } : null,
    sheet: sheet ? { focused: act === sheet, rows: [...sheet.querySelectorAll(".chip-ask")].map((r) => ({ hi: r.classList.contains("is-hi"), out: r.classList.contains("is-out"), on: txt(r.querySelector(".chip-opt.is-on")) })) } : null,
    composer: c
      ? {
          title: c.getAttribute("aria-label"),
          own,
          to: field("To"),
          cc: field("Cc"),
          focusBody: act === body,
          status: txt(c.querySelector(".chip-status-line")),
          phase: c.querySelector("[data-pg-chip-status]")?.getAttribute("data-pg-chip-status") ?? null,
          confirm: txt(c.querySelector(".chip-status-confirm")),
          note: txt(c.querySelector(".chip-status-note")),
          aiInput: !!act?.classList.contains("ai-input"),
          aiBar: !!c.querySelector(".ai-bar"),
          selection: getSelection()?.toString() ?? "",
        }
      : null,
    fieldValue: act && (act.tagName === "INPUT" || act.tagName === "TEXTAREA") ? act.value : null,
    focusOnPage: !act || act === document.body,
    aiLog: (window.__peregrineMock?.aiLog ?? []).map((x) => x.action),
    picks: (window.__peregrineMock?.chipLog ?? []).filter((x) => x.command === "ai_reply_feedback" && x.kind === "picked").length,
  };
}

const cp = (app) => app.eval(chipProbe);
async function cpUntil(app, pred, what, timeout = 4000) {
  const t0 = Date.now();
  let s;
  for (;;) {
    s = await cp(app);
    try {
      if (pred(s)) return s;
    } catch {
      /* not yet */
    }
    if (Date.now() - t0 > timeout) throw Object.assign(new Error(`Timed out after ${timeout} ms waiting for: ${what} (${JSON.stringify(s).slice(0, 1200)})`), { state: s });
    await sleep(25);
  }
}
const count = (arr, x) => arr.filter((a) => a === x).length;

/** Open fixture row `i` (0 = PO) and wait for its chip row. */
async function openFixture(app, i = 0, state = "ready") {
  for (let k = 0; k < i; k++) await app.press("j");
  await app.openThread();
  return cpUntil(app, (s) => s.state === state, `chip row ${state}`);
}

/** Hold `key` down: the press, then `n` auto-repeats, release. */
async function hold(app, key, n = 4, gap = 50, mods = []) {
  for (const m of mods) await app.page.keyboard.down(m);
  await app.page.keyboard.down(key);
  for (let k = 0; k < n; k++) {
    await sleep(gap);
    await app.page.keyboard.down(key);
  }
  await app.page.keyboard.up(key);
  for (const m of [...mods].reverse()) await app.page.keyboard.up(m);
  await app.settle(150);
}

/** Every chip key; in a field they type. */
const CHIP_KEYS = ["1", "2", "3", "4", "0", "right", "left"];
/** Contexts where ← / → are inventory cells too (annotations.mjs CHIP_MOVE_INERT). */
const MOVE_CTX = ["thread", "list", "composer", "typing", "find", "settings", "chip-question", "chip-draft"];
const ALL = (ctx, keys = ["pick1", "pick2", "pick3", "pick4", "other", ...(MOVE_CTX.includes(ctx) ? ["next", "prev"] : [])]) => keys.map((k) => `chips.${k}@${ctx}`);

/**
 * Press every chip key and prove none acted: no composer opened (or the open one is the same),
 * no question / sheet, no pick logged, no draft requested, the conversation and dialogs as they
 * were.
 */
async function chipKeysInert(app, what, keys = CHIP_KEYS) {
  const before = await cp(app);
  const st = await app.state();
  for (const k of keys) await app.press(k);
  await sleep(300);
  const after = await cp(app);
  const st2 = await app.state();
  assert.equal(after.picks, before.picks, `${what}: no chip was picked`);
  assert.equal(count(after.aiLog, "reply-draft"), count(before.aiLog, "reply-draft"), `${what}: no draft requested`);
  assert.equal(!!after.question, !!before.question, `${what}: no question opened or closed`);
  assert.equal(!!after.sheet, !!before.sheet, `${what}: no sheet opened or closed`);
  assert.equal(after.composer?.title ?? null, before.composer?.title ?? null, `${what}: no composer opened`);
  assert.equal(st2.thread?.id ?? null, st.thread?.id ?? null, `${what}: the conversation stays`);
  assert.deepEqual(st2.dialogs, st.dialogs, `${what}: dialogs unchanged`);
  return after;
}

// ── picking ─────────────────────────────────────────────────────────────

test("1 on a prepared chip: Reply all opens with the finished reply in the same step (no request); ⌘↵ queues it and the row reads 'You replied…'", { ...STAY, query: Q, covers: ["chips.pick1@chips", "chips.pick1@ai-summary"] }, async (app) => {
  let s = await openFixture(app);
  assert.equal(s.chips.length, 4);
  assert.deepEqual(s.chips.map((c) => c.marker), ["•", "?", "→", null]);
  assert.ok(s.chips[0].hi, "chip 1 highlighted");
  assert.match(s.preview, /Approves ₹4,82,000.*Reply all · Ravi \+1.*you approved 6 of 7/);
  await app.press("1");
  s = await cp(app);
  assert.equal(s.composer?.title, "Reply all", "the composer is open right after the key");
  assert.match(s.composer.own, /Approved\. Please go ahead with PO-4471 for ₹4,82,000/, "the prepared body is in it at once");
  assert.ok(s.composer.focusBody, "focus in the body");
  assert.deepEqual(s.composer.to, ["ravi@himalagro.example"]);
  assert.deepEqual(s.composer.cc, ["sita@northwind.dev"]);
  assert.match(s.composer.status, /^From 1 Approve PO-4471 · Checked · 2 facts/);
  assert.equal(count(s.aiLog, "reply-draft"), 0, "nothing was requested");
  s = await cpUntil(app, (x) => x.state === "drafting", "row: draft open");
  assert.match(s.rowText, /Draft open/);
  // The signature and the quote come after the draft, once.
  await sleep(200);
  assert.equal(await app.eval(() => document.querySelectorAll("section.composer .ed-body [data-peregrine-quote]").length), 1, "one quote");
  await app.press("mod+enter");
  s = await cpUntil(app, (x) => !x.composer && x.state === "quiet", "sent: the row is quiet");
  assert.match(s.rowText, /You replied just now/);
});

test("2 asks one question (focus in its field); ↵ takes the top suggestion, which was prepared: the reply is in at once, Checked", { query: Q, covers: ["chips.pick2@chips", "chips.pick2@ai-summary", "chipQuestion.keys@chip-question"] }, async (app) => {
  await openFixture(app);
  await app.press("2");
  let s = await cpUntil(app, (x) => x.question?.focused, "question with focus in the field");
  assert.equal(s.question.ask, "What cap should the PO have?");
  assert.equal(s.question.hi, 0);
  assert.equal(s.composer, null);
  await app.press("enter");
  s = await cpUntil(app, (x) => x.composer?.title === "Reply all", "composer");
  assert.match(s.composer.own, /capped at ₹4\.5L/);
  assert.match(s.composer.status, /Checked/);
  assert.equal(count(s.aiLog, "reply-draft"), 0, "the prepared draft for the top suggestion: no request");
});

test("Question: 1 2 3 4 0 → ← type into the field (nothing picked); ⌘2 takes the second suggestion and the draft streams with one blank", { query: Q, covers: [...ALL("chip-question")] }, async (app) => {
  await openFixture(app);
  await app.press("2");
  await cpUntil(app, (x) => x.question?.focused, "question");
  let s = await chipKeysInert(app, "the question field");
  assert.equal(s.question.value, "12340", "digits went into the field");
  assert.ok(s.question.focused);
  await app.press("mod+a", "backspace");
  await app.press("mod+2");
  s = await cpUntil(app, (x) => x.composer?.phase === "streaming" || x.composer?.phase === "ghost", "streaming");
  s = await cpUntil(app, (x) => x.composer?.phase === "flags", "landed and checked: one blank", 6000);
  assert.match(s.composer.own, /capped at ₹4\.2L/);
  assert.match(s.composer.own, /\[delivery date\]/);
  assert.match(s.composer.status, /1 to look at · ⌘' next/);
  assert.equal(count(s.aiLog, "reply-draft"), 1);
});

test("Question: ↓ to 'Leave blank' + ↵ writes the draft with [cap]", { query: Q, covers: ["chipQuestion.keys@chip-question"] }, async (app) => {
  await openFixture(app);
  await app.press("2");
  await cpUntil(app, (x) => x.question?.focused, "question");
  await app.press("down", "down");
  let s = await cp(app);
  assert.equal(s.question.hi, 2, "the last row");
  await app.press("enter");
  s = await cpUntil(app, (x) => x.composer?.phase === "flags", "landed with blanks", 6000);
  assert.match(s.composer.own, /capped at \[cap\]/);
  assert.match(s.composer.status, /2 to look at/);
});

test("Question: Esc returns to the chips with focus on the page; J then opens the next conversation as in a thread", { query: Q, covers: ["chipQuestion.keys@chip-question"] }, async (app) => {
  const first = (await app.state()).rows[0].id;
  await openFixture(app);
  await app.press("2");
  await cpUntil(app, (x) => x.question?.focused, "question");
  await app.press("escape");
  const s = await cpUntil(app, (x) => x.state === "ready", "back to the chips");
  assert.ok(s.focusOnPage, "focus on the page");
  assert.equal((await app.state()).thread?.id, first, "the conversation stays");
  await app.press("j");
  await app.until((x) => x.thread && x.thread.id !== first, "J opened the next conversation");
});

test("3 (hand-off): a Forward composer with To prefilled; 4: a Reply to Ravi, streaming", { query: Q, covers: ["chips.pick3@chips", "chips.pick3@ai-summary", "chips.pick4@chips", "chips.pick4@ai-summary"] }, async (app) => {
  await openFixture(app);
  await app.press("3");
  let s = await cpUntil(app, (x) => x.composer?.title === "Forward", "Forward composer");
  assert.deepEqual(s.composer.to, ["sita@northwind.dev"]);
  s = await cpUntil(app, (x) => /Please release PO-4471/.test(x.composer?.own ?? ""), "the hand-off streamed", 6000);
  await app.press("mod+shift+backspace");
  await cpUntil(app, (x) => !x.composer && x.state === "ready", "discarded: back to the chips");
  await app.press("4");
  s = await cpUntil(app, (x) => x.composer?.title === "Reply", "Reply composer");
  assert.deepEqual(s.composer.to, ["ravi@himalagro.example"]);
  await cpUntil(app, (x) => /hold PO-4471/.test(x.composer?.own ?? "") && x.composer.phase === "checked", "streamed and checked", 6000);
});

test("Answer each: 1 opens the sheet; → changes row 1; ↓ 2; ↓ ⌫ leaves row 3 out; ↵ writes one reply with the chosen answers", { query: Q, covers: ["chipCombine.keys@chip-combine"] }, async (app) => {
  await openFixture(app, 3);
  let s = await cp(app);
  assert.equal(s.chips[0].marker, "▸");
  await app.press("1");
  s = await cpUntil(app, (x) => x.sheet?.focused, "sheet with focus");
  assert.deepEqual(s.sheet.rows.map((r) => r.on), ["Approve", "Join", "Give a number ?"]);
  await app.press("right");
  await app.press("down", "2");
  await app.press("down", "backspace");
  s = await cp(app);
  assert.deepEqual(s.sheet.rows.map((r) => r.on), ["Hold", "Send Amit", "Give a number ?"]);
  assert.deepEqual(s.sheet.rows.map((r) => r.out), [false, false, true]);
  // J / K move too, and nothing behind the sheet acts on them.
  await app.press("k", "j");
  assert.equal((await app.state()).thread?.subject?.includes("Year-end") ?? true, true);
  await app.press("enter");
  s = await cpUntil(app, (x) => x.composer?.phase === "checked", "written and checked", 6000);
  assert.match(s.composer.own, /Priya: can you approve invoice INV-221 \(₹1\.2L\) for the venue deposit — Hold\./);
  assert.match(s.composer.own, /Maya: will you join the Tuesday 3 pm review — Send Amit\./);
  assert.doesNotMatch(s.composer.own, /Amit:/, "row 3 was left out");
});

test("Answer each: Esc goes back to the chips; ⌫ again puts an ask back", { query: Q, covers: ["chipCombine.keys@chip-combine"] }, async (app) => {
  await openFixture(app, 3);
  await app.press("1");
  await cpUntil(app, (x) => x.sheet?.focused, "sheet");
  await app.press("backspace");
  let s = await cp(app);
  assert.equal(s.sheet.rows[0].out, true);
  await app.press("backspace");
  s = await cp(app);
  assert.equal(s.sheet.rows[0].out, false);
  await app.press("escape");
  s = await cpUntil(app, (x) => x.state === "ready", "chips again");
  assert.ok(s.focusOnPage);
  assert.ok((await app.state()).thread, "the conversation stays");
});

test("→ / ← move the highlight and the preview line follows; ↵ is still Reply all (not the chip)", { query: Q, covers: ["chips.next@chips", "chips.prev@chips"] }, async (app) => {
  await openFixture(app);
  await app.press("right");
  let s = await cp(app);
  assert.deepEqual(s.chips.map((c) => c.hi), [false, true, false, false]);
  assert.match(s.preview, /^Approves with a cap you choose/);
  await app.press("right", "right");
  s = await cp(app);
  assert.ok(s.chips[3].hi);
  assert.match(s.preview, /Reply · Ravi/);
  await app.press("right");
  s = await cp(app);
  assert.ok(s.chips[0].hi, "wraps");
  await app.press("left");
  s = await cp(app);
  assert.ok(s.chips[3].hi, "← wraps back");
  await app.press("enter");
  s = await cpUntil(app, (x) => x.composer?.title === "Reply all", "↵: Reply all");
  assert.equal(s.composer.status, null, "a plain reply: no chip draft");
  assert.equal(s.picks, 0);
});

test("0 opens Reply all with the AI bar open and focused", { query: Q, covers: ["chips.other@chips", "chips.other@ai-summary"] }, async (app) => {
  await openFixture(app);
  await app.press("0");
  const s = await cpUntil(app, (x) => x.composer?.title === "Reply all" && x.composer.aiInput, "AI bar focused");
  assert.equal(s.composer.status, null);
  // Digits now type into the AI bar.
  await app.type("2");
  assert.equal((await cp(app)).fieldValue, "2");
});

// ── states ──────────────────────────────────────────────────────────────

test("Stale (?chips=stale): after the delta the row is dimmed and 1 does nothing; ⇧S refreshes it", { query: { chips: "stale" } }, async (app) => {
  // The delta lands 1 s after the open: on a slow runner the row may already be stale by the
  // time it is first read, so wait for stale directly (ready first is not required).
  await app.openThread();
  let s = await cpUntil(app, (x) => x.state === "stale", "stale after the new message", 8000);
  // The summary card above says it is behind (its header offers Update): the row only dims its
  // chips; 0 Other… is not dimmed (it still works). The card learns of the new message a render
  // after the row, so wait for its Update first.
  await app.page.waitForFunction(() => /Update/.test(document.querySelector(".ai-summary, section.ai-sum, [data-pg-summary]")?.textContent ?? ""), null, { timeout: 4000 });
  const card = await app.eval(() => {
    const row = document.querySelector("[data-pg-chiprow]");
    const other = row?.querySelector('[data-pg-chip="0"]');
    const one = row?.querySelector('[data-pg-chip="1"]');
    return { text: (document.querySelector(".ai-summary, section.ai-sum, [data-pg-summary]")?.textContent ?? document.body.textContent ?? "").replace(/\s+/g, " "), other: other ? getComputedStyle(other).opacity : null, one: one ? getComputedStyle(one).opacity : null };
  });
  assert.doesNotMatch(s.rowText, /New message since/, "said once, by the card");
  assert.match(card.text, /Update/);
  assert.equal(card.other, "1", "0 Other… is not dimmed");
  assert.equal(card.one, "0.5", "the chips are");
  await chipKeysInert(app, "a stale row", ["1", "2"]);
  await app.press("shift+s");
  s = await cpUntil(app, (x) => x.state === "ready", "fresh chips", 6000);
  assert.ok(count(s.aiLog, "chips") >= 1, "a chips request went");
});

test("Quiet (report on Cc): 1–4 do nothing; 0 opens the composer; E marks it done", { query: Q }, async (app) => {
  await openFixture(app, 2, "quiet");
  let s = await cp(app);
  assert.match(s.rowText, /No reply needed/);
  await chipKeysInert(app, "a quiet row", ["1", "2", "3", "4"]);
  await app.press("0");
  s = await cpUntil(app, (x) => x.composer?.aiInput, "composer with the AI bar");
  await app.press("escape", "escape");
  await cpUntil(app, (x) => !x.composer, "closed");
  await app.blur();
  const id = (await app.state()).thread.id;
  await app.press("e");
  await app.until((x) => !x.thread || x.thread.id !== id, "E marked it done");
});

test("Loading (?chips=loading): 1 pressed before the chips land picks chip 1 when they do; 1 then J opens nothing on the next conversation", { query: { chips: "loading" } }, async (app) => {
  await app.openThread();
  await app.press("shift+s");
  let s = await cpUntil(app, (x) => x.state === "loading", "loading row");
  await app.press("1");
  s = await cpUntil(app, (x) => x.composer?.title === "Reply all", "picked when they landed", 5000);
  assert.match(s.composer.own, /Approved\. Please go ahead/);
  await app.press("mod+shift+backspace");
  await cpUntil(app, (x) => !x.composer, "discarded");
  // Again on a fresh load: 1, then J straight away.
  await app.goto(app.url());
  await app.page.waitForSelector(".tl [role=option][data-thread-id]");
  await app.settle(150);
  await app.blur();
  await app.openThread();
  await app.press("shift+s");
  await cpUntil(app, (x) => x.state === "loading", "loading row");
  await app.press("1", "j");
  await sleep(2400);
  s = await cp(app);
  assert.equal(s.composer, null, "nothing opened on the next conversation");
});

test("Loading: 1 then R: the reply composer keeps focus when the chips land (the queued digit is dropped)", { query: { chips: "loading" } }, async (app) => {
  await app.openThread();
  await app.press("shift+s");
  await cpUntil(app, (x) => x.state === "loading", "loading row");
  await app.press("1", "r");
  let s = await cpUntil(app, (x) => x.composer?.focusBody, "Reply composer, focus in the body");
  await app.type("Thanks");
  s = await cpUntil(app, (x) => x.chips.length > 0 && x.state !== "loading", "chips landed", 5000);
  await sleep(200);
  s = await cp(app);
  assert.equal(s.question, null, "no question opened behind the composer");
  assert.ok(s.composer?.focusBody, "focus still in the composer body");
  assert.match(s.composer.own, /Thanks/);
  assert.equal(s.picks, 0, "no pick logged");
});

test("Offline (?chips=offline): chips from his own replies; 1 inserts his past reply with no request", { query: { chips: "offline" } }, async (app) => {
  let s = await openFixture(app, 0, "local");
  assert.match(s.rowText, /From your replies/);
  assert.equal(s.chips[0].label, "Approved, please process");
  await app.press("1");
  s = await cpUntil(app, (x) => x.composer, "composer");
  assert.match(s.composer.own, /Approved, please process\./);
  assert.match(s.composer.status, /From your earlier reply · not checked/);
  assert.equal(count(s.aiLog, "reply-draft"), 0);
});

test("Error (?chips=error): ⇧S shows 'Couldn't suggest answers'; digits do nothing; 0 still works", { query: { chips: "error" } }, async (app) => {
  await app.openThread();
  await app.press("shift+s");
  let s = await cpUntil(app, (x) => x.state === "error", "error row", 5000);
  assert.match(s.rowText, /Couldn’t suggest answers/);
  await chipKeysInert(app, "an error row", ["1", "2"]);
  await app.press("0");
  s = await cpUntil(app, (x) => x.composer?.aiInput, "0: composer with the AI bar");
});

test("Risk (invoice with new bank details): the risk line shows and 'Verify by phone first' leads", { query: Q }, async (app) => {
  const s = await openFixture(app, 1);
  assert.match(s.risk, /Bank details differ/);
  assert.equal(s.chips[0].label, "Verify by phone first");
  assert.ok(!s.chips.some((c) => /^Approve|^Pay/.test(c.label)), "no approving chip");
});

// ── the chip draft in the composer ──────────────────────────────────────

test("Chip draft: ⌘' selects the blank and typing replaces it; on the flagged invoice ⌘' then ⌥↵ puts the thread's figure in (no newline)", { query: Q, covers: ["chips.nextFlag@chip-draft", "chipDraft.applyFix@chip-draft"] }, async (app) => {
  await openFixture(app);
  await app.press("2");
  await cpUntil(app, (x) => x.question?.focused, "question");
  await app.press("mod+2");
  let s = await cpUntil(app, (x) => x.composer?.phase === "flags", "one blank", 6000);
  await app.press("mod+'");
  s = await cp(app);
  assert.equal(s.composer.selection, "[delivery date]");
  await app.type("Friday 12 Dec");
  s = await cpUntil(app, (x) => x.composer?.phase === "checked", "nothing left to look at");
  assert.match(s.composer.own, /the three lots: Friday 12 Dec\./);
  await app.press("mod+shift+backspace");
  await cpUntil(app, (x) => !x.composer, "discarded");
  await app.press("escape");
  await app.until((x) => !x.thread, "back to the list");
  await openFixture(app, 1);
  await app.press("1");
  s = await cpUntil(app, (x) => x.composer?.phase === "flags" && /₹1,84,000/.test(x.composer.own), "flagged", 6000);
  const lines = s.composer.own.split("\n").length;
  await app.press("mod+'");
  s = await cp(app);
  assert.equal(s.composer.selection, "₹1,84,000");
  assert.match(s.composer.note, /Thread says ₹1,48,000.*⌥↵ use it/);
  await app.press("alt+enter");
  s = await cpUntil(app, (x) => /₹1,48,000/.test(x.composer?.own ?? ""), "the fix is in");
  assert.doesNotMatch(s.composer.own, /₹1,84,000/);
  assert.equal(s.composer.own.split("\n").length, lines, "⌥↵ inserted no newline");
});

test("Two-step send: ⌘↵ with a blank left shows the line and sends nothing (a held ⌘↵ neither); the second ⌘↵ sends", { query: Q, covers: ["chipDraft.sendConfirm@chip-draft"] }, async (app) => {
  await openFixture(app);
  await app.press("2");
  await cpUntil(app, (x) => x.question?.focused, "question");
  await app.press("mod+2");
  await cpUntil(app, (x) => x.composer?.phase === "flags", "one blank", 6000);
  // Held from the first press: its repeats never confirm it.
  await hold(app, "Enter", 4, 50, ["Meta"]);
  let s = await cp(app);
  assert.ok(s.composer, "not sent");
  assert.match(s.composer.confirm, /1 blank left · ⌘↵ again to send/);
  await sleep(200);
  assert.ok((await cp(app)).composer, "still not sent");
  await app.press("mod+enter");
  await cpUntil(app, (x) => !x.composer, "sent");
});

test("⌘Z right after a prepared draft lands removes the whole draft in one step", { query: Q, covers: ["chipDraft.undo@chip-draft"] }, async (app) => {
  await openFixture(app);
  await app.press("1");
  let s = await cpUntil(app, (x) => /Approved\./.test(x.composer?.own ?? ""), "prepared draft");
  await app.press("mod+z");
  s = await cp(app);
  assert.equal(s.composer.own, "", "the draft is gone");
  assert.match(s.composer.status ?? "", /Draft removed · ⌘⇧Z put it back/, "it says how to get it back");
  // ⌘⇧Z puts it back (a redo the editor's own stack never had).
  await app.press("mod+shift+z");
  s = await cpUntil(app, (x) => /Approved\./.test(x.composer?.own ?? ""), "the draft is back");
  assert.doesNotMatch(s.composer.status ?? "", /Draft removed/);
});

test("Send later on a chip draft with a blank: the first time picked holds it ('choose the time again'); the second schedules", { ...STAY, query: Q }, async (app) => {
  await openFixture(app);
  await app.press("2");
  await cpUntil(app, (x) => x.question?.focused, "question");
  await app.press("mod+2");
  await cpUntil(app, (x) => x.composer?.phase === "flags", "one blank", 6000);
  await app.press("mod+shift+l");
  await app.page.waitForSelector("[role=dialog].when");
  await app.press("mod+1");
  let s = await cpUntil(app, (x) => /choose the time again to schedule/.test(x.composer?.confirm ?? ""), "held once");
  assert.ok(s.composer, "not scheduled");
  await app.press("mod+shift+l");
  await app.page.waitForSelector("[role=dialog].when");
  await app.press("mod+1");
  s = await cpUntil(app, (x) => !x.composer, "scheduled");
  // The row says it is scheduled, not that he replied.
  s = await cpUntil(app, (x) => /Reply scheduled for/.test(x.rowText ?? ""), "row: scheduled");
});

test("Undo send: the row is live again and the draft reopens with its chip status and two-step ⌘↵", { ...STAY, query: Q }, async (app) => {
  await openFixture(app);
  await app.press("2");
  await cpUntil(app, (x) => x.question?.focused, "question");
  await app.press("mod+2");
  await cpUntil(app, (x) => x.composer?.phase === "flags", "one blank", 6000);
  await app.press("mod+enter");
  await cpUntil(app, (x) => /1 blank left/.test(x.composer?.confirm ?? ""), "held once");
  await app.press("mod+enter");
  await cpUntil(app, (x) => !x.composer && x.state === "quiet", "sent: You replied");
  await app.press("z");
  let s = await cpUntil(app, (x) => x.composer, "undone: the draft reopened", 4000);
  assert.match(s.composer.status ?? "", /Draft kept|to look at/, "the chip context came back");
  await app.press("escape");
  s = await cpUntil(app, (x) => !x.composer, "closed");
  assert.notEqual(s.state, "quiet", "the row is not stuck on 'You replied'");
});

test("Typing while the draft streams stops it and keeps what was typed", { query: { chips: "slow" } }, async (app) => {
  await openFixture(app);
  await app.press("4");
  await cpUntil(app, (x) => x.composer?.phase === "streaming" && /hold/.test(x.composer.own), "streaming", 6000);
  await app.type(" XYZ");
  await sleep(1200);
  const s = await cp(app);
  assert.match(s.composer.own, /XYZ$/, "typed text kept at the end");
  assert.doesNotMatch(s.composer.own, /goods receipt note for the last lot first\.[\s\S]*XYZ/, "the rest was dropped");
  assert.equal(s.composer.phase, "unchecked");
});

test("Esc from a chip draft keeps it: the chip reads 'Draft kept ✓' and the same digit reopens it with no new request", { query: Q }, async (app) => {
  await openFixture(app);
  await app.press("4");
  let s = await cpUntil(app, (x) => x.composer?.phase === "checked", "streamed", 6000);
  const text = s.composer.own;
  await app.press("escape");
  s = await cpUntil(app, (x) => !x.composer && x.state === "kept", "kept");
  assert.equal(s.chips[3].label, "Draft kept ✓");
  await app.blur();
  await app.press("4");
  s = await cpUntil(app, (x) => x.composer?.title === "Reply", "reopened");
  await cpUntil(app, (x) => x.composer.own === text, "the same draft");
  assert.equal(count(s.aiLog, "reply-draft"), 1, "no second request");
});

test("⌘J on a chip draft refines it and keeps the status line", { query: Q }, async (app) => {
  await openFixture(app);
  await app.press("1");
  await cpUntil(app, (x) => /Checked/.test(x.composer?.status ?? ""), "prepared draft");
  await app.press("mod+j");
  const s = await cpUntil(app, (x) => x.composer?.aiInput, "AI bar focused");
  assert.match(s.composer.status, /From 1 Approve PO-4471/);
});

// ── inert ───────────────────────────────────────────────────────────────

test("Chip draft: 1 2 3 4 0 → ← type and move the caret in the body; nothing is picked", { query: Q, covers: ALL("chip-draft") }, async (app) => {
  await openFixture(app);
  await app.press("1");
  const before = await cpUntil(app, (x) => /Approved\./.test(x.composer?.own ?? ""), "prepared draft");
  const s = await chipKeysInert(app, "the chip draft");
  assert.ok(s.composer.own.length > before.composer.own.length, "digits typed into the body");
  assert.ok(s.composer.focusBody);
});

test("Composer (plain reply over the chips): digits type into the body; ⌘' does nothing", { query: Q, covers: [...ALL("composer"), "chips.nextFlag@composer"] }, async (app) => {
  await openFixture(app);
  await app.press("r");
  const before = await cpUntil(app, (x) => x.composer?.focusBody, "reply composer");
  const s = await chipKeysInert(app, "a composer");
  assert.match(s.composer.own, /12340/);
  await app.press("mod+'");
  const after = await cp(app);
  assert.equal(after.composer.selection, "");
  assert.equal(before.composer.status, null);
});

test("Composer and summary open, focus on the page: digits do nothing", { query: Q, covers: ALL("composer-summary") }, async (app) => {
  await openFixture(app);
  await app.press("r");
  await cpUntil(app, (x) => x.composer?.focusBody, "reply composer");
  await app.blur();
  await chipKeysInert(app, "composer + summary");
});

test("AI bar open: digits type into its field", { query: Q, covers: ALL("ai-bar") }, async (app) => {
  await openFixture(app);
  await app.press("r");
  await cpUntil(app, (x) => x.composer?.focusBody, "reply composer");
  await app.press("mod+j");
  await cpUntil(app, (x) => x.composer?.aiInput, "AI bar");
  const s = await chipKeysInert(app, "the AI bar");
  assert.equal(s.fieldValue, "12340");
});

test("List, a conversation without chips, a selection, select-all, Drafts: chip keys do nothing", { query: Q, covers: [...ALL("list"), ...ALL("thread"), ...ALL("selection"), ...ALL("select-all"), ...ALL("drafts"), "chips.nextFlag@list", "chips.nextFlag@thread"] }, async (app) => {
  await chipKeysInert(app, "the list", [...CHIP_KEYS, "mod+'"]);
  const st = await app.state();
  assert.equal(st.cursor.index, 0, "the cursor stays");
  for (let k = 0; k < 6; k++) await app.press("j");
  await app.openThread();
  assert.equal((await cp(app)).state, null, "no chip row here");
  await chipKeysInert(app, "a conversation without chips", [...CHIP_KEYS, "mod+'"]);
  await app.press("escape");
  await app.until((x) => !x.thread, "list");
  await app.press("x");
  await app.until((x) => x.rows.some((r) => r.checked), "a row checked");
  await chipKeysInert(app, "a selection");
  await app.press("escape", "mod+a");
  await app.until((x) => x.rows.filter((r) => r.checked).length > 5, "all checked");
  await chipKeysInert(app, "select-all");
  await app.press("escape", "g d");
  await app.until((x) => x.title === "Drafts", "Drafts");
  await chipKeysInert(app, "Drafts");
});

test("Search results and the search field: chip keys do nothing (digits type in the field)", { query: Q, covers: [...ALL("search"), ...ALL("typing"), "chips.nextFlag@typing"] }, async (app) => {
  await app.press("/");
  await app.until((x) => x.search?.focused, "search field");
  await chipKeysInert(app, "the search field", [...CHIP_KEYS, "mod+'"]);
  assert.match((await app.state()).search.value, /12340/);
  await app.press("mod+a", "backspace");
  await app.type("PO-4471");
  await app.press("enter");
  await app.until((x) => x.search && !x.search.focused && x.rows.length, "results");
  await chipKeysInert(app, "search results");
});

test("Over the chips: the palette, the sheet, Settings, Move, Snooze, Ask and Add account take the keys; nothing is picked", { query: Q, covers: [...ALL("palette"), ...ALL("sheet"), ...ALL("settings"), ...ALL("move-picker"), ...ALL("when-picker"), ...ALL("ai-ask"), ...ALL("add-account")] }, async (app) => {
  await openFixture(app);
  const open = [
    ["mod+k", "Command palette"],
    ["?", "Keyboard shortcuts"],
    ["mod+,", "Settings"],
    ["l", "Move or label"],
    ["h", null],
    ["shift+a", "Ask your inbox"],
  ];
  for (const [key, dialog] of open) {
    await app.blur();
    await app.press(key);
    await app.until((x) => x.dialogs.length > 0, `${key} opened its dialog`);
    if (dialog) await app.until((x) => x.dialogs.includes(dialog), dialog);
    await chipKeysInert(app, `over ${dialog ?? "the snooze picker"}`);
    for (let k = 0; k < 3 && (await app.state()).dialogs.length; k++) await app.press("escape");
    await app.until((x) => !x.dialogs.length, "closed");
    assert.equal((await cp(app)).state, "ready", "chips still ready under it");
  }
  await app.blur();
  await app.click(".sb-add");
  await app.until((x) => x.dialogs.includes("Add account"), "Add account");
  await chipKeysInert(app, "over Add account");
});

test("Find bar open in the conversation with chips: digits type into the find field", { query: Q, covers: ALL("find") }, async (app) => {
  await openFixture(app);
  await app.press("mod+f");
  await cpUntil(app, (x) => x.fieldValue !== null, "find field focused");
  const s = await chipKeysInert(app, "the find bar");
  assert.equal(s.fieldValue, "12340");
});

test("No AI key: no chip row; chip keys do nothing", { query: { chips: "1", ai: null }, covers: ALL("no-ai-key", ["pick1", "pick2", "pick3", "pick4", "other"]) }, async (app) => {
  await app.openThread();
  await sleep(300);
  assert.equal((await cp(app)).state, null);
  await chipKeysInert(app, "no key", ["1", "2", "3", "4", "0"]);
});

test("Snoozed: a conversation opened from Snoozed takes 1–4 like any other", { query: Q, covers: ["chips.pick1@snoozed-thread", "chips.pick2@snoozed-thread", "chips.pick3@snoozed-thread", "chips.pick4@snoozed-thread"] }, async (app) => {
  await openFixture(app);
  await app.press("h");
  await app.until((x) => x.dialogs.length > 0, "snooze picker");
  await app.press("enter");
  await app.until((x) => !x.dialogs.length, "snoozed");
  await app.blur();
  await app.press("escape");
  await app.press("g h");
  await app.until((x) => x.snoozed > 0, "Snoozed list");
  await app.press("enter");
  await cpUntil(app, (x) => x.state === "ready", "chips in the snoozed conversation");
  await app.press("1");
  await cpUntil(app, (x) => x.composer?.title === "Reply all", "1: the prepared reply");
  await app.press("mod+shift+backspace");
  await cpUntil(app, (x) => !x.composer, "discarded");
  await app.press("2");
  await cpUntil(app, (x) => x.question?.focused, "2: the question");
  await app.press("escape");
  await cpUntil(app, (x) => x.state === "ready", "back");
  await app.press("3");
  await cpUntil(app, (x) => x.composer?.title === "Forward", "3: Forward");
  await app.press("mod+shift+backspace");
  await cpUntil(app, (x) => !x.composer, "discarded");
  await app.press("4");
  await cpUntil(app, (x) => x.composer?.title === "Reply", "4: Reply");
});

test("Held and IME keys: a held 1 picks once; a digit during an IME composition picks nothing", { query: Q }, async (app) => {
  await openFixture(app);
  await app.eval(() => {
    const ev = new KeyboardEvent("keydown", { key: "1", code: "Digit1", bubbles: true, cancelable: true, isComposing: true });
    document.body.dispatchEvent(ev);
  });
  await app.settle(200);
  assert.equal((await cp(app)).composer, null, "the IME's digit picked nothing");
  await hold(app, "1", 5);
  const s = await cpUntil(app, (x) => x.composer?.title === "Reply all", "one composer");
  assert.equal(s.picks, 1, "picked once");
  assert.equal(await app.eval(() => document.querySelectorAll("section.composer").length), 1);
});

test("Existing keys in a conversation with chips behave as without: R, F, S, ⇧T, O, N, Space, Esc", { query: Q }, async (app) => {
  await openFixture(app);
  await app.press("r");
  await cpUntil(app, (x) => x.composer?.title === "Reply" && !x.composer.status, "R: a plain Reply");
  await app.press("mod+shift+backspace");
  await cpUntil(app, (x) => !x.composer, "closed");
  await app.blur();
  await app.press("f");
  await cpUntil(app, (x) => x.composer?.title === "Forward" && !x.composer.status, "F: a plain Forward");
  await app.press("mod+shift+backspace");
  await cpUntil(app, (x) => !x.composer, "closed");
  await app.blur();
  await app.press("s");
  await app.until((x) => x.openFlags?.headerStar, "S starred it");
  await app.press("n", "o", "space");
  assert.equal((await cp(app)).state, "ready", "chips unchanged");
  await app.press("escape");
  await app.until((x) => !x.thread, "Esc closed the conversation");
});

// ════════════════════════════════════════════════════════════════════════
// Settings › AI › Answer chips (§3.8): the palette lands on the group; the switches write; the
// learned list removes a phrase; Forget everything learned only after its inline Confirm.
// ════════════════════════════════════════════════════════════════════════

const chipsSettings = () => {
  const sw = (id) => document.querySelector(`[data-setting-id="${id}"] input[role=switch]`);
  const log = window.__peregrineMock?.chipLog ?? [];
  return {
    enabled: sw("ai.chipsEnabled")?.checked ?? null,
    prepare: sw("ai.chipsPrepare")?.checked ?? null,
    auto: sw("ai.chipsAuto") ? { checked: sw("ai.chipsAuto").checked, disabled: sw("ai.chipsAuto").disabled } : null,
    learned: !!document.querySelector('[data-setting-id="ai.chipsIndexed"]'),
    avoided: [...document.querySelectorAll('[data-setting-id^="ai.chipsAvoided:"] .set-row-text')].map((e) => e.textContent),
    confirm: document.querySelector(".set-confirm")?.textContent ?? null,
    forget: !!document.querySelector('[data-setting-id="ai.chipsForget"]'),
    removed: log.filter((x) => x.command === "ai_reply_lesson_set" && x.kind === "removed").length,
    forgot: log.filter((x) => x.command === "ai_reply_memory_forget").length,
  };
};

async function untilDom(app, pred, what, timeout = 4000) {
  const t0 = Date.now();
  for (;;) {
    const s = await app.eval(chipsSettings);
    if (pred(s)) return s;
    if (Date.now() - t0 > timeout) throw new Error(`Timed out waiting for: ${what} (${JSON.stringify(s)})`);
    await sleep(25);
  }
}

test("Settings › AI › Answer chips: palette lands on it; Prepare switches; a phrase is removed; Forget asks first", { query: Q }, async (app) => {
  await app.press("mod+k");
  await app.until((s) => s.focus?.cls?.includes("pal-input"), "palette open");
  await app.type("suggest answers");
  for (let i = 0; i < 20; i++) {
    const t = await app.eval(() => document.querySelector(".pal-list [role=option][aria-selected=true] .pal-title")?.textContent ?? null);
    if (t === "Settings: Suggest answers with summaries") break;
    await app.press("down");
  }
  await app.press("enter");
  await app.until((s) => s.settingsSection === "AI", "Settings → AI");
  let s = await untilDom(app, (x) => x.enabled !== null, "the Answer chips group");
  assert.equal(s.enabled, true, "Suggest answers is on");
  assert.equal(s.prepare, true, "Prepare the likely reply is on by default");
  assert.deepEqual(s.auto, { checked: false, disabled: false }, "Prepare for mail that needs me stays reachable while automatic summaries are off");

  await app.eval(() => document.querySelector('[data-setting-id="ai.chipsPrepare"] input[role=switch]').click());
  await untilDom(app, (x) => x.prepare === false, "Prepare off");
  await app.eval(() => document.querySelector('[data-setting-id="ai.chipsPrepare"] input[role=switch]').click());
  await untilDom(app, (x) => x.prepare === true, "Prepare on again");

  await app.click('button[data-setting-id="ai.chipsLearned"]');
  s = await untilDom(app, (x) => x.learned && x.avoided.length === 2, "the learned numbers and two avoided phrases");
  await app.click('[data-setting-id^="ai.chipsAvoided:"] button');
  s = await untilDom(app, (x) => x.avoided.length === 1 && x.removed === 1, "one phrase removed");

  await app.click('[data-setting-id="ai.chipsForget"] button');
  s = await untilDom(app, (x) => !!x.confirm, "the inline Confirm");
  assert.equal(s.forgot, 0, "nothing forgotten before confirming");
  await app.press("escape");
  s = await untilDom(app, (x) => !x.confirm && x.forget, "Esc cancels the Confirm");
  assert.equal(s.forgot, 0, "Esc forgets nothing");
  assert.equal((await app.state()).settingsSection, "AI", "Esc on the Confirm leaves Settings open");
  await app.click('[data-setting-id="ai.chipsForget"] button');
  await untilDom(app, (x) => !!x.confirm, "the inline Confirm again");
  await app.click(".set-confirm .set-btn--danger");
  await untilDom(app, (x) => x.forgot === 1 && x.avoided.length === 0, "forgotten: the list is empty");
});

const focusRow = (app) => app.eval(() => document.activeElement?.closest("[data-setting-id]")?.getAttribute("data-setting-id") ?? null);
async function untilFocusRow(app, pred, what, timeout = 4000) {
  const t0 = Date.now();
  for (;;) {
    const id = await focusRow(app);
    if (pred(id)) return id;
    if (Date.now() - t0 > timeout) throw new Error(`Timed out waiting for: ${what} (focus on ${id})`);
    await sleep(25);
  }
}

async function chipsSettingsOpen(app) {
  await app.press("mod+k");
  await app.until((s) => s.focus?.cls?.includes("pal-input"), "palette open");
  await app.type("suggest answers");
  for (let i = 0; i < 20; i++) {
    const t = await app.eval(() => document.querySelector(".pal-list [role=option][aria-selected=true] .pal-title")?.textContent ?? null);
    if (t === "Settings: Suggest answers with summaries") break;
    await app.press("down");
  }
  await app.press("enter");
  await app.until((s) => s.settingsSection === "AI", "Settings → AI");
  await untilFocusRow(app, (id) => id === "ai.chipsEnabled", "the cursor on Suggest answers");
}

async function settingsJump(app, query, row) {
  await app.press("mod+f");
  await app.until((s) => s.focus?.label === "Search settings", "the cursor in Search settings");
  await app.type(query);
  await app.page.waitForSelector(".set-result.is-active", { timeout: 4000 });
  await app.press("enter");
  await untilFocusRow(app, (id) => id === row, `↵ landed on ${row}`);
}

test("Settings › AI › Answer chips by keyboard: ↓/↑ through the switches; Space on one that needs summaries says so; jumps to a number land; Remove and Forget keep the cursor", { query: Q }, async (app) => {
  await chipsSettingsOpen(app);
  await app.press("down");
  await untilFocusRow(app, (id) => id === "ai.chipsPrepare", "↓: Prepare the likely reply");
  await app.press("down");
  await untilFocusRow(app, (id) => id === "ai.chipsAuto", "↓: the auto switch is reachable while automatic summaries are off");
  await app.press("space");
  await app.page.waitForSelector('[data-setting-id="ai.chipsAuto"] .set-row-err', { timeout: 4000 });
  let s = await app.eval(chipsSettings);
  assert.equal(s.auto.checked, false, "Space did not turn it on");
  assert.match(await app.eval(() => document.querySelector('[data-setting-id="ai.chipsAuto"] .set-row-err')?.textContent ?? ""), /Automatic › Summaries first/);
  await app.press("down");
  await untilFocusRow(app, (id) => id === "ai.chipsLearn", "↓: Learn (no daily limit while auto is off)");
  await app.press("up");
  await untilFocusRow(app, (id) => id === "ai.chipsAuto", "↑: back on the auto switch");

  // A jump to a number (nothing to press) opens the fold and puts the cursor on the row itself.
  await settingsJump(app, "Indexed", "ai.chipsIndexed");
  assert.equal(await app.eval(() => document.activeElement?.getAttribute("data-setting-id")), "ai.chipsIndexed", "the row itself has the cursor");
  await app.press("down");
  // ↓ goes on from there to the next row with something to press (the numbers are read-only).
  await untilFocusRow(app, (id) => id === "ai.chipsAvoided:1", "↓ goes on from the number to the first phrase");

  // Remove a phrase with ↵: the cursor goes to the next phrase, not to the page.
  await settingsJump(app, "Phrases it avoids", "ai.chipsAvoided");
  await app.press("down");
  await untilFocusRow(app, (id) => id === "ai.chipsAvoided:1", "↓: the first phrase");
  await app.press("enter");
  await untilDom(app, (x) => x.avoided.length === 1 && x.removed === 1, "one phrase removed");
  await untilFocusRow(app, (id) => id === "ai.chipsAvoided:2", "the cursor on the next phrase");
  await app.press("enter");
  await untilDom(app, (x) => x.avoided.length === 0 && x.removed === 2, "both removed");
  await untilFocusRow(app, (id) => id !== null && id.startsWith("ai.chips"), "the cursor stays in the list");

  // Forget by keyboard: after it is done, the cursor is back on its row (not on the section list).
  await settingsJump(app, "Forget everything learned", "ai.chipsForget");
  await app.press("enter");
  await untilDom(app, (x) => !!x.confirm, "the inline Confirm");
  await app.page.waitForFunction(() => document.activeElement?.classList.contains("set-btn--danger"), null, { timeout: 4000 });
  await sleep(80); // a fresh ↵, not the one that opened it
  await app.press("enter");
  await untilDom(app, (x) => x.forgot === 1 && !x.confirm, "forgotten");
  await untilFocusRow(app, (id) => id === "ai.chipsForget", "the cursor back on Forget everything learned");
  assert.equal((await app.state()).settingsSection, "AI");
});

// ── speed (docs/ai-speed-and-cost.md §2, §6.3) ─────────────────────────────

test("⇧S on a conversation whose chips are stored and current: the row is there, nothing is requested", { query: Q, covers: ["ai.summarize@thread"] }, async (app) => {
  let s = await openFixture(app);
  const before = count(s.aiLog, "chips");
  await app.press("shift+s");
  await app.settle(300);
  s = await cp(app);
  assert.equal(s.state, "ready");
  assert.equal(s.chips.length, 4);
  assert.equal(count(s.aiLog, "chips"), before, "no chips request");
});

const STREAM = { chips: "stream" };
const streaming = () => !!document.querySelector("[data-pg-chiprow][data-pg-chip-streaming]");

test("Streamed chips (?chips=stream): they paint as they arrive; 3 before chip 3 is painted does nothing; once painted 3 works", { query: STREAM, covers: ["chips.pick3@chips"] }, async (app) => {
  await app.openThread();
  await app.press("shift+s");
  let s = await cpUntil(app, (x) => x.state === "loading", "loading row");
  // "Approve" waits for a chip that sets a condition ("Approve, cap at…"): both paint at once.
  s = await cpUntil(app, (x) => x.state === "ready" && x.chips.length >= 1, "first chips painted", 4000);
  assert.ok(await app.eval(streaming), "the row says it is still streaming");
  assert.deepEqual(s.chips.map((c) => c.label), ["Approve PO-4471", "Approve, cap at…"]);
  // A chip that needs his fact asks before it drafts, even before its plan has arrived.
  assert.equal(s.chips[1].marker, "?");
  // 3 is not on screen yet: nothing anywhere.
  s = await chipKeysInert(app, "chip 3 not painted", ["3"]);
  assert.equal(s.chips.length < 3, true);
  // The hand-off is never painted early (its recipient comes with the plan): chip 3 is the hold.
  s = await cpUntil(app, (x) => x.chips.length >= 3, "chip 3 painted", 4000);
  const painted = s.chips.slice(0, 3).map((c) => c.label);
  assert.equal(painted[2], "Hold, need the GRN");
  await app.press("3");
  s = await cpUntil(app, (x) => x.composer?.title === "Reply", "3 opened the hold reply", 4000);
  await app.press("mod+shift+backspace");
  // The whole set lands: the painted chips keep their digits, the hand-off follows.
  s = await cpUntil(app, (x) => !x.composer && x.state === "ready" && x.chips.length === 4, "the whole set", 6000);
  assert.ok(!(await app.eval(streaming)), "done streaming");
  assert.deepEqual(s.chips.slice(0, 3).map((c) => c.label), painted, "digits 1–3 as painted");
  assert.equal(s.chips[3].label, "Ask Sita to release");
});

test("Streamed chips: 1 as soon as chip 1 is painted opens its composer at once", { query: STREAM, covers: ["chips.pick1@chips"] }, async (app) => {
  await app.openThread();
  await app.press("shift+s");
  await cpUntil(app, (x) => x.state === "ready" && x.chips.length >= 1, "chip 1 painted", 4000);
  await app.press("1");
  const s = await cpUntil(app, (x) => x.composer?.title === "Reply all", "Reply all opened", 4000);
  assert.ok(s.picks >= 1, "a pick logged");
  await cpUntil(app, (x) => (x.composer?.own ?? "").length > 0, "the draft streams in", 6000);
});

test("Streamed chips: ⇧S again while they stream sends nothing more (one request in total)", { query: STREAM }, async (app) => {
  await app.openThread();
  await app.press("shift+s");
  await cpUntil(app, (x) => x.state === "ready" && x.chips.length >= 1, "chip 1 painted", 4000);
  await app.press("shift+s");
  let s = await cpUntil(app, (x) => x.state === "ready" && x.chips.length === 4 && !x.composer, "the whole set", 6000);
  await app.settle(200);
  s = await cp(app);
  assert.equal(count(s.aiLog, "chips"), 1, "one chips request");
});

test("Streamed chips: ⇧S while a background chips call runs joins it; its chips paint as they stream (one request in total)", { query: STREAM, covers: ["ai.summarize@thread"] }, async (app) => {
  const open = await app.openThread();
  const tid = open.thread.id;
  // The automatic queue's call (ai.chips.auto) on this conversation, started behind the screen.
  await app.eval((id) => window.__peregrineMock.chipsBackground(id), tid);
  await app.settle(100);
  await app.press("shift+s");
  let s = await cpUntil(app, (x) => x.state === "ready" && x.chips.length >= 1, "the joined call's chips painted", 4000);
  assert.ok(await app.eval(streaming), "painted while it streams");
  s = await cpUntil(app, (x) => x.state === "ready" && x.chips.length === 4 && !(x.composer), "the whole set", 6000);
  await app.settle(200);
  s = await cp(app);
  assert.equal(count(s.aiLog, "chips"), 1, "one chips request: ⇧S joined the background call");
});
