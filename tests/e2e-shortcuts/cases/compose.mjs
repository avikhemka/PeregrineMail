// Compose group: C / R / Enter (reply all) / F, the composer's own commands (⌘↵, ⌘⇧F, ⌥⌘S,
// ⌘⇧⌫, ⌘⇧L, ⌘⌥R), Scheduled (⌫, ⌘↵), and the composer-local keys (formatting, link, Subject
// Enter, recipients, From switcher, signature picker, snippets, list keys blocked). Every case presses real keys and
// checks what the owner would see.

import { test, assert } from "../lib/harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Poll an async probe until it returns something truthy. */
async function waitFor(app, fn, what, timeout = 4000) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

// ── local probes ────────────────────────────────────────────────────────

/** Everything about the open composer (null when none). */
function cmpProbe() {
  const all = document.querySelectorAll("section.composer");
  const c = all[0];
  if (!c) return null;
  const txt = (el) => (el ? el.textContent.replace(/\s+/g, " ").trim() : null);
  const act = document.activeElement;
  const inside = !!act && c.contains(act);
  let focus = "outside";
  if (inside) {
    if (act.classList.contains("ed-body")) focus = "body";
    else if (act.id === "cmp-subject") focus = "subject";
    else if (act.closest(".from-pop")) focus = "from";
    else if (act.closest(".sig-pop")) focus = "sig";
    else if (act.closest(".when")) focus = "when";
    else if (act.closest(".ed-link")) focus = "link";
    else if (act.tagName === "INPUT" && act.getAttribute("aria-label")) focus = act.getAttribute("aria-label").toLowerCase();
    else focus = act.tagName.toLowerCase();
  }
  const field = (label) => {
    const inp = c.querySelector(`input[aria-label="${label}"]`);
    if (!inp) return null;
    const box = inp.parentElement;
    return {
      chips: [...box.querySelectorAll(".token:not(.token--pending) .token-x")].map((b) => b.getAttribute("aria-label").replace(/^Remove /, "")),
      text: inp.value,
      sugs: [...c.querySelectorAll(`#sug-${label} li`)].map((li) => ({ email: li.querySelector(".sug-email")?.textContent ?? li.textContent, active: li.getAttribute("aria-selected") === "true" })),
    };
  };
  const body = c.querySelector(".ed-body");
  const pop = c.querySelector(".from-pop");
  const spop = c.querySelector(".sig-pop");
  // A wrapper emptied by "No signature" stays (hidden) so ⌘Z can bring the signature back.
  const SIG = "[data-peregrine-signature]:not([data-peregrine-signature-empty])";
  const sigEl = body?.querySelector(SIG);
  const sel = getSelection();
  const at = sel && sel.rangeCount ? sel.getRangeAt(0).startContainer : null;
  const atEl = at ? (at.nodeType === 1 ? at : at.parentElement) : null;
  return {
    count: all.length,
    title: c.getAttribute("aria-label"),
    context: txt(c.querySelector(".cmp-context")),
    focus,
    to: field("To"),
    cc: field("Cc"),
    subject: c.querySelector("#cmp-subject")?.value ?? null,
    bodyHtml: body?.innerHTML ?? "",
    bodyText: txt(body) ?? "",
    from: txt(c.querySelector(".from-btn .from-email")),
    fromReason: txt(c.querySelector(".from-reason")),
    switcher: pop ? { active: txt(pop.querySelector(".from-opt.is-active .from-opt-email")), options: [...pop.querySelectorAll(".from-opt .from-opt-email")].map(txt) } : null,
    sigPicker: spop
      ? {
          active: txt(spop.querySelector(".sig-opt.is-active .sig-opt-name")),
          checked: txt(spop.querySelector(".sig-opt:has(.sig-opt-check svg) .sig-opt-name")),
          options: [...spop.querySelectorAll(".sig-opt .sig-opt-name")].map(txt),
          previews: [...spop.querySelectorAll(".sig-opt .sig-opt-preview")].map(txt),
        }
      : null,
    /** Text of the signature block in the body (null: none). */
    sig: sigEl ? txt(sigEl) : null,
    sigCount: body ? body.querySelectorAll(SIG).length : 0,
    /** Where the caret is in the body: "text" (the user's), "sig", "quote", or null (none / outside). */
    caret: atEl && body?.contains(atEl) ? (atEl.closest("[data-peregrine-signature]") ? "sig" : atEl.closest("[data-peregrine-quote]") ? "quote" : "text") : null,
    later: !!c.querySelector('.when--inline[aria-label="Send later"]'),
    laterInput: c.querySelector('.when--inline[aria-label="Send later"] input')?.value ?? null,
    /** The Remind picker (⌘⇧H) and the footer chip ("Mon 7 Dec, 09:00 · if no reply", "" = none). */
    remindOpen: !!c.querySelector('.when--inline[aria-label="Remind me"]'),
    remindHead: txt(c.querySelector('.when--inline[aria-label="Remind me"] .when-head')),
    remind: txt(c.querySelector(".fu-chip .fu-text")),
    remindWarn: !!c.querySelector(".fu-chip.is-warn"),
    problem: txt(c.querySelector(".cmp-problem")),
    link: c.querySelector(".ed-link input") ? { value: c.querySelector(".ed-link input").value } : null,
    marks: Object.fromEntries([...c.querySelectorAll(".ed-tool")].map((b) => [b.getAttribute("aria-label"), b.getAttribute("aria-pressed") === "true"])),
  };
}

/** The Scheduled panel's rows. */
function schProbe() {
  const rows = [...document.querySelectorAll(".sch-row")];
  return rows.map((r) => ({
    subject: r.querySelector(".sch-subject")?.textContent ?? null,
    active: r.classList.contains("is-active"),
    state: (/sch-state--([\w-]+)/.exec(r.querySelector(".sch-state")?.className ?? "") ?? [])[1] ?? null,
    dup: !!r.querySelector(".sch-dup"),
  }));
}

const cmp = (app) => app.eval(cmpProbe);
const sch = (app) => app.eval(schProbe);

async function cmpUntil(app, pred, what, timeout = 4000) {
  const t0 = Date.now();
  let c;
  for (;;) {
    c = await cmp(app);
    try {
      if (pred(c)) return c;
    } catch {
      /* not yet */
    }
    if (Date.now() - t0 > timeout) throw Object.assign(new Error(`Timed out after ${timeout} ms waiting for: ${what} (composer: ${JSON.stringify(c)?.slice(0, 600)})`), { state: c });
    await sleep(25);
  }
}

async function schUntil(app, pred, what, timeout = 5000) {
  const t0 = Date.now();
  let s;
  for (;;) {
    s = await sch(app);
    try {
      if (pred(s)) return s;
    } catch {
      /* not yet */
    }
    if (Date.now() - t0 > timeout) throw new Error(`Timed out after ${timeout} ms waiting for: ${what} (scheduled: ${JSON.stringify(s)})`);
    await sleep(25);
  }
}

/** Compare subjects modulo whitespace and an Re:/Fwd: prefix. */
const bare = (s) => (s ?? "").replace(/^\s*((re|fwd?):\s*)+/i, "").replace(/\s+/g, " ").trim();

/** Wait until the list has settled (rows shown, no conversation). */
const listReady = (app) => app.until((s) => !s.thread && s.rows.length > 0 && s.cursor, "list with a cursor");

/** Open a composer with C and wait for focus in To. */
async function compose(app) {
  await app.press("c");
  return cmpUntil(app, (c) => c?.title === "New message" && c.focus === "to", "New message composer with focus in To");
}

/** Type an address into the focused recipient field and commit it with Enter. */
async function addRecipient(app, email, field = "to") {
  await app.type(email);
  await app.press("enter");
  return cmpUntil(app, (c) => c[field].chips.includes(email) && c[field].text === "", `${email} became a chip`);
}

async function focusSubject(app) {
  await app.page.focus("section.composer #cmp-subject");
  await app.settle();
}
async function focusBody(app) {
  // focus() puts the caret at the start of the body, above the signature (a click in the
  // middle of the box lands inside the signature).
  await app.page.focus("section.composer .ed-body");
  await app.settle();
}

/** A composer, a recipient, a subject, ⌘⇧L, ⌘1 (preset 1): one scheduled send in the outbox. */
async function scheduleOne(app, subject) {
  await compose(app);
  await addRecipient(app, "priya.n@larkhill.co");
  await focusSubject(app);
  await app.type(subject);
  await app.press("mod+shift+l");
  await cmpUntil(app, (c) => c.later && c.focus === "when", "Send later picker open");
  await app.press("mod+1");
  await app.until((s) => !s.composer && s.toasts.some((t) => /^Scheduled for/.test(t)), "scheduled toast, composer closed", 5000);
}

/** Close every modal / search / composer with Esc until the plain list is back. */
async function backToList(app) {
  for (let i = 0; i < 6; i++) {
    const s = await app.state();
    if (!s.dialogs.length && !s.search && !s.composer && !s.thread) return s;
    await app.press("escape");
    await sleep(60);
  }
  return app.until((s) => !s.dialogs.length && !s.search && !s.composer && !s.thread, "back to the plain list");
}

// Contexts where C / R / F / Enter must do nothing. Each opener returns a check that proves
// the key went to the context (or simply that the context is still showing).
function app_eval_focused() {
  const a = document.activeElement;
  return a && "value" in a ? a.value : null;
}

const CONTEXTS = {
  async typing(app) {
    await app.press("/");
    await app.until((s) => s.search?.focused, "search field focused");
    return { typed: true, still: (s) => s.search?.focused };
  },
  async palette(app) {
    await app.press("mod+k");
    await app.until((s) => s.dialogs.includes("Command palette"), "palette open");
    return { typed: true, still: (s) => s.dialogs.includes("Command palette") };
  },
  async sheet(app) {
    await app.press("?");
    await app.until((s) => s.dialogs.includes("Keyboard shortcuts"), "shortcut sheet open");
    return { typed: false, still: (s) => s.dialogs.includes("Keyboard shortcuts") };
  },
  async settings(app) {
    await app.press("mod+,");
    await app.until((s) => s.dialogs.includes("Settings"), "settings open");
    return { typed: false, still: (s) => s.dialogs.includes("Settings") };
  },
  async "move-picker"(app) {
    await app.press("l");
    await app.until((s) => s.dialogs.includes("Move or label"), "move picker open");
    return { typed: true, still: (s) => s.dialogs.includes("Move or label") };
  },
  async "when-picker"(app) {
    await app.press("h");
    await app.until((s) => s.dialogs.some((d) => /^Remind me/.test(d)), "snooze picker open");
    return { typed: true, still: (s) => s.dialogs.some((d) => /^Remind me/.test(d)) };
  },
  async "ai-ask"(app) {
    await app.press("shift+a");
    await app.until((s) => s.dialogs.includes("Ask your inbox"), "Ask your inbox open");
    return { typed: true, still: (s) => s.dialogs.includes("Ask your inbox") };
  },
  async "split-editor"(app) {
    await app.press("mod+k");
    await app.until((s) => s.dialogs.includes("Command palette"), "palette open");
    await app.type("edit splits");
    await app.press("enter");
    await app.until((s) => s.dialogs.includes("Edit splits"), "split editor open");
    return { typed: false, still: (s) => s.dialogs.includes("Edit splits") };
  },
};

/**
 * In each context, press `key` and prove nothing composer-ish happened: no composer, the
 * context still showing, and (for a printable key in a field) the key landed in that field.
 */
async function inertIn(app, contexts, key, { inThread = false, printable = true } = {}) {
  for (const ctx of contexts) {
    await backToList(app);
    if (inThread) await app.openThread();
    const before = await app.state();
    const c = await CONTEXTS[ctx](app);
    const valueBefore = await app.eval(app_eval_focused);
    await app.press(key);
    await sleep(250);
    const s = await app.state();
    assert.equal(s.composer, null, `${key} in ${ctx}: no composer may open (got ${JSON.stringify(s.composer)})`);
    // A field's own Enter (submit the search, run the palette item, pick, ask) may close it.
    if (printable || !c.typed) assert.ok(c.still(s), `${key} in ${ctx}: the ${ctx} is still showing (dialogs ${JSON.stringify(s.dialogs)}, search ${JSON.stringify(s.search)})`);
    if (c.typed && printable) {
      const v = await app.eval(app_eval_focused);
      assert.equal(v, `${valueBefore ?? ""}${key}`, `${key} in ${ctx}: typed into the field`);
    }
    if (inThread && (printable || !c.typed)) assert.equal(s.thread?.id, before.thread?.id, `${key} in ${ctx}: the conversation stays open`);
  }
  await backToList(app);
}

/** Press `key` and prove the list/thread did not change and no composer or dialog appeared. */
async function inertHere(app, key, what) {
  await app.unchanged(
    () => app.press(key),
    (s) => ({ composer: s.composer, dialogs: s.dialogs, title: s.title, thread: s.thread?.id ?? null, rows: s.rows.slice(0, 5).map((r) => [r.id, r.unread, r.starred, r.checked]), cursor: s.cursor?.id ?? null, toasts: s.toasts }),
    `${key} in ${what}`,
  );
}

// ── compose.new (C) ─────────────────────────────────────────────────────

test("C in the list opens 'New message' with focus in To; a second C (focus outside) refocuses the same composer; C inside it types a c", { covers: ["compose.new@list", "compose.new@composer"] }, async (app) => {
  let c = await compose(app);
  assert.equal(c.count, 1);
  assert.deepEqual(c.to.chips, []);
  await app.type("ana");
  await app.blur();
  c = await cmp(app);
  assert.equal(c.focus, "outside");
  await app.press("c");
  c = await cmpUntil(app, (x) => x.focus !== "outside", "C refocused the open composer");
  assert.equal(c.count, 1, "still one composer");
  assert.equal(c.title, "New message");
  assert.equal(c.to.text, "ana", "what was typed is kept");
  assert.equal(c.focus, "to");
  // C typed inside the composer is text, not a shortcut.
  await app.press("c");
  c = await cmp(app);
  assert.equal(c.count, 1);
  assert.equal(c.to.text, "anac", "C inside the composer types a c");
});

test("C in a conversation, in search results and with rows selected opens 'New message'", { covers: ["compose.new@thread", "compose.new@search", "compose.new@selection"] }, async (app) => {
  // thread
  let s = await app.openThread();
  const tid = s.thread.id;
  await compose(app);
  s = await app.state();
  assert.equal(s.thread?.id, tid, "the conversation stays open under the composer");
  await app.press("escape");
  await app.until((x) => !x.composer && x.thread?.id === tid, "Esc closed the empty composer, conversation still open");
  await app.press("escape");
  await listReady(app);

  // search: / text Enter → results, focus out of the field
  await app.press("/");
  await app.until((x) => x.search?.focused, "search focused");
  await app.type("a");
  await app.press("enter");
  s = await app.until((x) => x.search && !x.search.focused && x.rows.length, "search results, focus out");
  await compose(app);
  s = await app.state();
  assert.ok(s.search, "search stays active under the composer");
  await app.press("escape");
  await app.until((x) => !x.composer, "composer closed");
  await backToList(app);
  await app.blur();

  // selection: X, ⇧J
  await app.press("x", "shift+j");
  s = await app.until((x) => x.rows.filter((r) => r.checked).length === 2, "two rows checked");
  await compose(app);
  s = await app.state();
  assert.equal(s.rows.filter((r) => r.checked).length, 2, "the selection survives opening the composer");
});

test("C does nothing in a field, the palette, the sheet, Settings, the pickers, Ask and Edit splits", { covers: ["compose.new@typing", "compose.new@palette", "compose.new@sheet", "compose.new@settings", "compose.new@move-picker", "compose.new@when-picker", "compose.new@ai-ask", "compose.new@split-editor"], query: { splits: null }, timeout: 40_000 }, async (app) => {
  await inertIn(app, ["typing", "palette", "sheet", "settings", "move-picker", "when-picker", "ai-ask", "split-editor"], "c");
});

// C needs no row, so it works in Scheduled and Snoozed too (they run their own J/K/Enter/H/⌫).
// Esc then returns to the same panel.
test("C in Scheduled opens a new message", { covers: ["compose.new@scheduled"] }, async (app) => {
  await app.press("g o");
  await app.until((x) => x.title === "Scheduled", "Scheduled panel");
  await app.press("c");
  await cmpUntil(app, (c) => c?.title === "New message", "C in Scheduled opens the composer", 1500);
  await app.press("escape");
  await cmpUntil(app, (c) => c === null, "composer closed");
  assert.equal((await app.state()).title, "Scheduled", "back in Scheduled");
});

test("C in Snoozed opens a new message", { covers: ["compose.new@snoozed"] }, async (app) => {
  await app.press("g h");
  await app.until((x) => x.title === "Reminders", "Snoozed view");
  await app.press("c");
  await cmpUntil(app, (c) => c?.title === "New message", "C in Snoozed opens the composer", 1500);
  await app.press("escape");
  await cmpUntil(app, (c) => c === null, "composer closed");
  assert.equal((await app.state()).title, "Reminders", "back in Snoozed");
});

// ── compose.reply (R) ───────────────────────────────────────────────────

test("R in the list replies to the cursor row (focus in the body); R in the composer types r", { covers: ["compose.reply@list", "compose.reply@composer"] }, async (app) => {
  await app.press("j", "j");
  let s = await app.until((x) => x.cursor?.index === 2, "cursor on row 2");
  const row = s.cursor;
  await app.press("r");
  let c = await cmpUntil(app, (x) => x?.title === "Reply" && x.focus === "body", "Reply composer, focus in the body");
  c = await cmpUntil(app, (x) => bare(x.subject) === bare(row.subject) && /^re:/i.test(x.subject), `subject Re: ${row.subject}`);
  assert.ok(c.to.chips.length >= 1, "the reply is addressed");
  s = await app.state();
  assert.equal(s.cursor?.id, row.id, "cursor did not move");
  await app.press("r");
  c = await cmp(app);
  assert.equal(c.count, 1);
  assert.match(c.bodyText, /^r/, "R inside the body is text");
});

test("R in a conversation replies to it, after AI status loads late, a palette open/close and J/K", { covers: ["compose.reply@thread"], query: { aistatusdelay: "1500" } }, async (app) => {
  const t0 = Date.now();
  await app.openThread();
  await app.press("j", "j", "k");
  let s = await app.until((x) => x.thread, "a conversation");
  await app.press("mod+k");
  await app.until((x) => x.dialogs.includes("Command palette"), "palette");
  await app.press("escape");
  await app.until((x) => !x.dialogs.length, "palette closed");
  await sleep(Math.max(0, 1900 - (Date.now() - t0)));
  await app.press("j");
  s = await app.until((x) => x.thread && x.thread.id !== s.thread.id, "J opened the next conversation");
  const th = s.thread;
  await app.press("r");
  let c = await cmpUntil(app, (x) => x?.title === "Reply" && x.focus === "body", "Reply composer");
  c = await cmpUntil(app, (x) => bare(x.subject) === bare(th.subject), `reply to ${th.subject}`);
  assert.equal(bare(c.context), bare(th.subject), "the composer names the open conversation");
  // Esc closes the composer, not the conversation; the next Esc closes the conversation.
  await app.press("escape");
  s = await app.until((x) => !x.composer, "composer closed");
  assert.equal(s.thread?.id, th.id, "the conversation is still open after the composer's Esc");
  await app.press("escape");
  await listReady(app);
});

test("R in search results replies to the cursor result", { covers: ["compose.reply@search"] }, async (app) => {
  await app.press("/");
  await app.until((x) => x.search?.focused, "search focused");
  await app.type("a");
  await app.press("enter");
  let s = await app.until((x) => x.search && !x.search.focused && x.rows.length > 2, "results");
  await app.press("j");
  s = await app.until((x) => x.cursor?.index === 1, "cursor on result 1");
  const row = s.cursor;
  await app.press("r");
  await cmpUntil(app, (x) => x?.title === "Reply" && bare(x.subject) === bare(row.subject), `reply to ${row.subject}`);
});

test("R does nothing in a field, the palette, the sheet, Settings, the pickers, Ask and Edit splits", { covers: ["compose.reply@typing", "compose.reply@palette", "compose.reply@sheet", "compose.reply@settings", "compose.reply@move-picker", "compose.reply@when-picker", "compose.reply@ai-ask", "compose.reply@split-editor"], query: { splits: null }, timeout: 40_000 }, async (app) => {
  await inertIn(app, ["typing", "palette", "sheet", "settings", "move-picker", "when-picker", "ai-ask", "split-editor"], "r");
});

// ── compose.replyAll (Enter in a conversation) ──────────────────────────

test("Enter in a conversation opens 'Reply all'; in the list Enter opens instead; Enter in the body is a newline", { covers: ["compose.replyAll@thread", "compose.replyAll@list", "compose.replyAll@composer"] }, async (app) => {
  await app.press("enter");
  let s = await app.until((x) => x.thread, "Enter in the list opened the conversation");
  await sleep(250);
  assert.equal((await app.state()).composer, null, "Enter in the list opens, never replies");
  const th = s.thread;
  await app.press("enter");
  let c = await cmpUntil(app, (x) => x?.title === "Reply all" && x.focus === "body", "Reply all composer");
  c = await cmpUntil(app, (x) => bare(x.subject) === bare(th.subject), "reply all to the open conversation");
  await app.type("one");
  await app.press("enter");
  await app.type("two");
  c = await cmp(app);
  assert.equal(c.count, 1, "Enter in the body did not open another composer");
  assert.match(c.bodyHtml, /one[\s\S]*(<br>|<\/div>|<\/p>)[\s\S]*two/, "Enter made a new line");
});

test("Enter replies all after ⇧S, Esc on the card, and J/K between conversations", { covers: ["compose.replyAll@thread"] }, async (app) => {
  await app.openThread();
  await app.press("shift+s");
  await app.until((x) => x.summary, "summary card");
  await app.press("escape");
  await app.until((x) => !x.summary && x.thread, "card dismissed, conversation open");
  await app.press("j", "j", "k");
  let s = await app.until((x) => x.thread, "a conversation");
  await sleep(150);
  s = await app.state();
  const th = s.thread;
  await app.press("enter");
  await cmpUntil(app, (x) => x?.title === "Reply all" && bare(x.subject) === bare(th.subject), "Reply all to the current conversation");
});

test("Enter does nothing composer-ish in a field, the palette, the sheet, Settings, the pickers, Ask and Edit splits (from a conversation)", { covers: ["compose.replyAll@typing", "compose.replyAll@palette", "compose.replyAll@sheet", "compose.replyAll@settings", "compose.replyAll@move-picker", "compose.replyAll@when-picker", "compose.replyAll@ai-ask", "compose.replyAll@split-editor"], query: { splits: null }, timeout: 60_000 }, async (app) => {
  // Enter belongs to whatever has focus there (submit search, run the palette item, pick a
  // folder or time, ask): never "Reply all".
  await inertIn(app, ["palette", "sheet", "settings", "move-picker", "when-picker", "ai-ask"], "enter", { inThread: true, printable: false });
  // Typing in the search field (from the list: / leaves the conversation) and Edit splits.
  await inertIn(app, ["typing", "split-editor"], "enter", { printable: false });
});

// ── compose.forward (F) ─────────────────────────────────────────────────

test("F forwards the cursor row in the list and the open conversation; focus in To", { covers: ["compose.forward@list", "compose.forward@thread", "compose.forward@composer"] }, async (app) => {
  await app.press("j");
  let s = await app.until((x) => x.cursor?.index === 1, "row 1");
  const row = s.cursor;
  await app.press("f");
  let c = await cmpUntil(app, (x) => x?.title === "Forward" && x.focus === "to", "Forward composer, focus in To");
  c = await cmpUntil(app, (x) => /^fwd?:/i.test(x.subject) && bare(x.subject) === bare(row.subject), `Fwd: ${row.subject}`);
  assert.deepEqual(c.to.chips, [], "a forward starts with nobody in To");
  await app.press("f");
  c = await cmp(app);
  assert.equal(c.to.text, "f", "F in To types f");
  // Esc: closes the suggestions for "f", clears the text, then closes the composer.
  await app.press("escape", "escape", "escape");
  await app.until((x) => !x.composer, "closed");

  s = await app.openThread();
  const th = s.thread;
  await app.press("j", "k");
  s = await app.until((x) => x.thread?.id === th.id, "back on the same conversation");
  await app.press("f");
  await cmpUntil(app, (x) => x?.title === "Forward" && bare(x.subject) === bare(th.subject), "forward of the open conversation");
});

test("F does nothing in a field, the palette, the sheet, Settings, the pickers, Ask and Edit splits", { covers: ["compose.forward@typing", "compose.forward@palette", "compose.forward@sheet", "compose.forward@settings", "compose.forward@move-picker", "compose.forward@when-picker", "compose.forward@ai-ask", "compose.forward@split-editor"], query: { splits: null }, timeout: 40_000 }, async (app) => {
  await inertIn(app, ["typing", "palette", "sheet", "settings", "move-picker", "when-picker", "ai-ask", "split-editor"], "f");
});

// ── composer.send (⌘↵) ──────────────────────────────────────────────────

test("⌘↵ with no recipient explains and stays; with one it sends (Sent toast, composer gone)", { covers: ["composer.send@composer"] }, async (app) => {
  await compose(app);
  await focusBody(app);
  await app.type("hello");
  await app.press("mod+enter");
  let c = await cmpUntil(app, (x) => x?.problem, "inline problem");
  assert.match(c.problem, /Add at least one recipient/);
  assert.equal(c.focus, "to", "focus moved to To");
  assert.ok(!(await app.state()).toasts.some((t) => /^Sent/.test(t)), "nothing sent");
  await addRecipient(app, "oskar@larkhill.co");
  await app.press("mod+enter");
  const s = await app.until((x) => !x.composer && x.toasts.some((t) => /^Sent/.test(t)), "sent: composer closed, Sent toast");
  assert.ok(s.toasts.some((t) => /Sent/.test(t)));
});

test("⌘↵ sends a reply opened in a conversation after Settings open/close and J/K (the composer's own scope); it is marked done and the next opens", { covers: ["composer.send@composer"] }, async (app) => {
  await app.press("mod+,");
  await app.until((x) => x.dialogs.includes("Settings"), "settings");
  await app.press("escape");
  await app.until((x) => !x.dialogs.length, "settings closed");
  await app.blur();
  await app.openThread();
  await app.press("j", "k", "j");
  let s = await app.until((x) => x.thread, "conversation");
  const tid = s.thread.id;
  await app.press("r");
  await cmpUntil(app, (x) => x?.title === "Reply" && x.to.chips.length > 0 && x.focus === "body", "reply addressed");
  await app.type("Thanks");
  await app.press("mod+enter");
  s = await app.until((x) => !x.composer && x.toasts.includes("Sent and marked done") && x.thread && x.thread.id !== tid, "reply sent, marked done, the next conversation open", 8000);
});

test("⌘↵ does nothing in the list, a conversation, or the search field", { covers: ["composer.send@list", "composer.send@thread", "composer.send@typing"] }, async (app) => {
  await inertHere(app, "mod+enter", "the list");
  await app.openThread();
  await inertHere(app, "mod+enter", "a conversation");
  await app.press("escape");
  await listReady(app);
  await app.press("/");
  await app.until((x) => x.search?.focused, "search field");
  await app.type("a");
  await app.press("mod+enter");
  await sleep(300);
  const s = await app.state();
  assert.equal(s.composer, null);
  assert.ok(!s.toasts.some((t) => /^Sent|Scheduling|Sending/.test(t)), `no send toast (${JSON.stringify(s.toasts)})`);
});

// ── Send vs Send and mark done (CMP-8; docs/send-flow.md) ───────────────

/** Mock settings for the run (written before the app loads). */
const seedSettings = (values) => localStorage.setItem("pg.mock.settings", JSON.stringify({ values }));
/** The mock outbox (state per send). */
const outbox = (app) => app.eval(() => window.__peregrineMock.outbox());
/** Wait until every send so far has gone out (past its undo window and confirmed). */
const allSent = (app, timeout = 15_000) =>
  waitFor(app, async () => {
    const o = await outbox(app);
    return o.length > 0 && o.every((x) => x.state === "sent");
  }, "every send out of its undo window and sent", timeout);
/** The row after the cursor in the list (what E would land on). */
const nextRowId = (s) => {
  const i = s.rows.findIndex((r) => r.id === s.cursor?.id);
  return s.rows[i + 1]?.id ?? null;
};
/** Open the cursor's conversation, R, type: the reply is ready to send. Returns [thread, next row]. */
async function replyInThread(app) {
  const l = await listReady(app);
  const next = nextRowId(l);
  const s = await app.openThread();
  await app.press("r");
  await cmpUntil(app, (x) => x?.title === "Reply" && x.to.chips.length > 0 && x.focus === "body", "reply addressed", 8000);
  await app.type("Thanks");
  return [s.thread.id, next];
}
/** Esc back to the list and wait for it to show `pred`. */
async function listThen(app, pred, what) {
  await app.press("escape");
  return app.until((x) => !x.thread && x.rows.length > 0 && pred(x), what, 10_000);
}
const sendLabels = (app) =>
  app.eval(() => ({
    primary: document.querySelector("section.composer .cmp-send")?.textContent.replace(/\s+/g, "") ?? null,
    alt: document.querySelector("section.composer .cmp-send-alt")?.textContent.replace(/\s+/g, "") ?? null,
  }));

test("⌘↵ on a reply (Send and mark done on): the conversation leaves the inbox at once and the next opens; nothing moves when the send goes out", { covers: ["composer.send@composer"], init: seedSettings, initArg: { undoSendSeconds: 2 }, timeout: 40_000 }, async (app) => {
  const [tid, next] = await replyInThread(app);
  assert.deepEqual(await sendLabels(app), { primary: "Send&done⌘↵", alt: "Sendonly⌘⇧↵" }, "the split Send button shows both keys");
  await app.press("mod+enter");
  let s = await app.until((x) => !x.composer && x.thread?.id === next && x.toasts.includes("Sent and marked done"), "marked done on the keypress: the next conversation opens", 8000);
  await allSent(app);
  await app.settle(300);
  s = await app.state();
  assert.equal(s.thread?.id, next, "still reading the next conversation after the send went out (no jump to the list)");
  assert.ok(!s.toasts.some((t) => /marked done/.test(t) && t !== "Sent and marked done"), `one toast only (${JSON.stringify(s.toasts)})`);
  s = await listThen(app, (x) => !x.rows.some((r) => r.id === tid), "the replied conversation is out of the inbox");
});

test("⌘⇧↵ on a reply (setting on) just sends: you stay on the conversation, and it stays in the inbox", { covers: ["composer.sendAlt@composer"], init: seedSettings, initArg: { undoSendSeconds: 2 }, timeout: 40_000 }, async (app) => {
  const [tid] = await replyInThread(app);
  await app.press("mod+shift+enter");
  let s = await app.until((x) => !x.composer && x.toasts.includes("Sent"), "sent", 8000);
  assert.equal(s.thread?.id, tid, "the conversation stays open");
  await allSent(app);
  await app.settle(300);
  assert.equal((await app.state()).thread?.id, tid, "still there after the send went out");
  await listThen(app, (x) => x.rows.some((r) => r.id === tid), "the conversation is still in the inbox");
});

test("Send and mark done off: ⌘↵ just sends and stays; ⌘⇧↵ sends and moves on", { covers: ["composer.send@composer", "composer.sendAlt@composer"], init: seedSettings, initArg: { undoSendSeconds: 2, "compose.sendAndMarkDone": false }, timeout: 40_000 }, async (app) => {
  const [tid, next] = await replyInThread(app);
  assert.deepEqual(await sendLabels(app), { primary: "Send⌘↵", alt: "Send&done⌘⇧↵" }, "the halves swap");
  await app.press("mod+enter");
  let s = await app.until((x) => !x.composer && x.toasts.includes("Sent"), "sent", 8000);
  assert.equal(s.thread?.id, tid, "⌘↵ stays");
  await app.press("r");
  await cmpUntil(app, (x) => x?.title === "Reply" && x.to.chips.length > 0 && x.focus === "body", "second reply", 8000);
  await app.type("One more thing");
  await app.press("mod+shift+enter");
  s = await app.until((x) => !x.composer && x.thread?.id === next && x.toasts.includes("Sent and marked done"), "⌘⇧↵: marked done, the next opens", 8000);
});

test("Z right after ⌘↵ (done): the draft reopens, the conversation is back and open again, the send never goes", { covers: ["composer.send@composer", "triage.undo@thread"], timeout: 30_000 }, async (app) => {
  const [tid, next] = await replyInThread(app);
  await app.press("mod+enter");
  await app.until((x) => !x.composer && x.thread?.id === next && x.toasts.includes("Sent and marked done"), "marked done, the next opens", 8000);
  await waitFor(app, async () => (await outbox(app)).length === 1, "the send is in the outbox");
  await app.press("z");
  await cmpUntil(app, (x) => x?.title === "Reply" && /Thanks/.test(x.bodyText), "the draft reopened", 8000);
  const s = await app.until((x) => x.thread?.id === tid, "the replied conversation is open again", 8000);
  assert.ok(s.composer, "with its draft");
  assert.deepEqual(await outbox(app), [], "the send was taken back (send_undo)");
  await app.press("escape");
  await app.until((x) => !x.composer, "draft kept");
  await listThen(app, (x) => x.rows.some((r) => r.id === tid), "the conversation is back in the inbox");
});

test("Z after the undo window undoes only the mark done: the conversation is back, the mail stays sent", { covers: ["composer.send@composer", "triage.undo@thread"], init: seedSettings, initArg: { undoSendSeconds: 1 }, timeout: 40_000 }, async (app) => {
  const [tid, next] = await replyInThread(app);
  await app.press("mod+enter");
  await app.until((x) => !x.composer && x.thread?.id === next, "the next opens", 8000);
  await allSent(app);
  await app.press("z");
  await app.settle(300);
  let s = await app.state();
  assert.equal(s.composer, null, "no draft comes back: the mail has gone");
  assert.ok((await outbox(app)).every((x) => x.state === "sent"), "still sent");
  await listThen(app, (x) => x.rows.some((r) => r.id === tid), "the conversation is back in the inbox");
});

test("A send that fails after its window puts the conversation back in the inbox, says so, and does not move the view", { covers: ["composer.send@composer"], init: seedSettings, initArg: { undoSendSeconds: 1 }, timeout: 40_000 }, async (app) => {
  await app.eval(() => window.__peregrineMock.failNextSend());
  const [tid, next] = await replyInThread(app);
  await app.press("mod+enter");
  await app.until((x) => !x.composer && x.thread?.id === next, "the next opens", 8000);
  const s = await app.until((x) => x.toasts.includes("Couldn’t send your message"), "the failure toast", 15_000);
  assert.equal(s.thread?.id, next, "the view did not move");
  const t = await app.eval(() => {
    const el = [...document.querySelectorAll(".toasts .toast")].find((x) => /Couldn’t send/.test(x.textContent));
    return { detail: el?.textContent ?? "", action: el?.querySelector(".toast-action")?.textContent ?? null };
  });
  assert.match(t.detail, /back in your inbox/);
  assert.equal(t.action, "Open draft");
  await listThen(app, (x) => x.rows.some((r) => r.id === tid), "the conversation is back in the inbox");
});

test("A reply opened from the list, ⌘↵: the row leaves and the cursor moves to the next; no conversation opens", { covers: ["composer.send@composer"], timeout: 30_000 }, async (app) => {
  const l = await listReady(app);
  const tid = l.cursor.id;
  const next = nextRowId(l);
  await app.press("r");
  await cmpUntil(app, (x) => x?.title === "Reply" && x.to.chips.length > 0 && x.focus === "body", "reply from the list", 8000);
  await app.type("Thanks");
  await app.press("mod+enter");
  const s = await app.until((x) => !x.composer && !x.thread && x.cursor?.id === next && !x.rows.some((r) => r.id === tid), "the row left, the cursor on the next", 8000);
  assert.equal(s.thread, null);
});

test("⌘↵ (done) on the last row lands where E would: the row before it", { covers: ["composer.send@composer"], query: { threads: "40" }, timeout: 40_000 }, async (app) => {
  let l = await listReady(app);
  assert.ok(l.rows.length >= 2, `a short inbox with at least two rows (${l.rows.length})`);
  for (let i = 0; i < 60 && l.cursor.id !== l.rows[l.rows.length - 1].id; i++) {
    await app.press("j");
    l = await app.state();
  }
  assert.equal(l.cursor.id, l.rows[l.rows.length - 1].id, "on the last row");
  const tid = l.cursor.id;
  const prev = l.rows[l.rows.length - 2]?.id ?? null;
  await app.openThread();
  await app.press("r");
  await cmpUntil(app, (x) => x?.title === "Reply" && x.to.chips.length > 0 && x.focus === "body", "reply", 8000);
  await app.type("Thanks");
  await app.press("mod+enter");
  await app.until((x) => !x.composer && x.thread?.id === prev, "the previous conversation opens (as E does on the last row)", 8000);
  await listThen(app, (x) => !x.rows.some((r) => r.id === tid), "the last row left");
});

test("⌘⇧↵ does nothing in the list, a conversation, or the search field", { covers: ["composer.sendAlt@list", "composer.sendAlt@thread", "composer.sendAlt@typing"] }, async (app) => {
  await inertHere(app, "mod+shift+enter", "the list");
  await app.openThread();
  await inertHere(app, "mod+shift+enter", "a conversation");
  await app.press("escape");
  await listReady(app);
  await app.press("/");
  await app.until((x) => x.search?.focused, "search field");
  await app.type("a");
  await app.press("mod+shift+enter");
  await sleep(300);
  const s = await app.state();
  assert.equal(s.composer, null);
  assert.ok(!s.toasts.some((t) => /^Sent|Scheduling|Sending/.test(t)), `no send toast (${JSON.stringify(s.toasts)})`);
});

test("New mail: ⌘⇧↵ sends like ⌘↵ (nothing to mark done; no second half on the Send button)", { covers: ["composer.sendAlt@composer"] }, async (app) => {
  await compose(app);
  await addRecipient(app, "oskar@larkhill.co");
  await focusBody(app);
  await app.type("hello");
  assert.deepEqual(await sendLabels(app), { primary: "Send⌘↵", alt: null });
  await app.press("mod+shift+enter");
  const s = await app.until((x) => !x.composer && x.toasts.includes("Sent"), "sent", 8000);
  assert.ok(!s.toasts.some((t) => /marked done/.test(t)));
});

test("⌘⇧↵ in the Send later picker schedules with the other send (mark done on a reply)", { covers: ["composer.sendAlt@composer", "composer.sendLater@composer"], init: seedSettings, initArg: { "compose.sendAndMarkDone": false }, timeout: 30_000 }, async (app) => {
  const [, next] = await replyInThread(app);
  await app.press("mod+shift+l");
  await cmpUntil(app, (c) => c.later && c.focus === "when", "Send later picker open");
  await app.type("tom 9am");
  await app.press("mod+shift+enter");
  const s = await app.until((x) => !x.composer && x.toasts.some((t) => /^Scheduled for/.test(t)) && x.thread?.id === next, "scheduled and marked done: the next opens", 8000);
  assert.ok(s.toasts.length >= 1);
  const o = await outbox(app);
  assert.equal(o.length, 1);
  assert.equal(o[0].state, "scheduled");
  assert.ok(o[0].scheduledFor > 0, "an explicit schedule");
});

// ── Send and mark done: Undo, failures, order of Z, where it applies (review fixes) ──

/** Click the action button of the toast whose text matches `re`. */
async function toastAction(app, re, label) {
  await app.until((x) => x.toasts.some((t) => re.test(t)), `a toast matching ${re}`, 8000);
  await app.page.locator(".toasts .toast", { hasText: re }).locator(".toast-action", { hasText: label }).first().click();
  await app.settle();
}
/** Where a thread is in the mock (account provider, role). */
const threadInfo = (app, id) => app.eval((t) => window.__peregrineMock.threadInfo(t), id);
/** Move the list cursor onto `id` with J. */
async function cursorTo(app, id) {
  for (let i = 0; i < 80; i++) {
    const s = await app.state();
    if (s.cursor?.id === id) return s;
    await app.press("j");
  }
  return app.until((x) => x.cursor?.id === id, `cursor on ${id}`);
}
const replyReady = (app, text) =>
  cmpUntil(app, (x) => x?.title === "Reply" && x.to.chips.length > 0 && x.focus === "body", "reply addressed", 8000).then(() => app.type(text));

test("The Sent toast's Undo on ⌘↵ (done): the draft reopens and the conversation is back and open again", { covers: ["composer.send@composer"], init: seedSettings, initArg: { undoSendSeconds: 20 }, timeout: 30_000 }, async (app) => {
  const [tid, next] = await replyInThread(app);
  await app.press("mod+enter");
  await app.until((x) => !x.composer && x.thread?.id === next && x.toasts.includes("Sent and marked done"), "marked done, the next opens", 8000);
  await waitFor(app, async () => (await outbox(app)).length === 1, "the send is in the outbox");
  await toastAction(app, /^Sent and marked done/, "Undo");
  await cmpUntil(app, (x) => x?.title === "Reply" && /Thanks/.test(x.bodyText), "the draft reopened", 8000);
  await app.until((x) => x.thread?.id === tid, "the replied conversation is open again", 8000);
  assert.deepEqual(await outbox(app), [], "the send was taken back");
  await app.press("escape");
  await app.until((x) => !x.composer, "draft kept");
  await listThen(app, (x) => x.rows.some((r) => r.id === tid), "the conversation is back in the inbox");
});

for (const provider of ["google", "microsoft"]) {
  test(`Undo of ⌘↵ (done) after another action moves the conversation back to the inbox (${provider}); Z then undoes only that other action`, { covers: ["composer.send@composer", "triage.archive@thread", "triage.undo@list"], init: seedSettings, initArg: { undoSendSeconds: 25 }, timeout: 45_000 }, async (app) => {
    const l = await listReady(app);
    const infos = await app.eval((ids) => ids.map((id) => window.__peregrineMock.threadInfo(id)?.provider ?? null), l.rows.slice(0, 30).map((r) => r.id));
    const at = infos.findIndex((p, i) => p === provider && i < infos.length - 2);
    assert.ok(at >= 0, `a ${provider} conversation near the top (${JSON.stringify(infos)})`);
    await cursorTo(app, l.rows[at].id);
    const [tid, next] = await replyInThread(app);
    await app.press("mod+enter");
    await app.until((x) => !x.composer && x.thread?.id === next, "marked done, the next opens", 8000);
    // Another action after it: the send's mark done is no longer what Z undoes next.
    await app.press("e");
    await app.until((x) => x.thread && x.thread.id !== next, "E: the one after opens", 8000);
    await toastAction(app, /^Sent and marked done/, "Undo");
    await cmpUntil(app, (x) => x?.title === "Reply" && /Thanks/.test(x.bodyText), "the draft reopened", 8000);
    await app.until((x) => x.thread?.id === tid, "the replied conversation is open again", 8000);
    assert.deepEqual(await outbox(app), [], "the send was taken back");
    await app.press("escape");
    await app.until((x) => !x.composer, "draft kept");
    let s = await listThen(app, (x) => x.rows.some((r) => r.id === tid) && !x.rows.some((r) => r.id === next), "the replied conversation is back in the inbox; the E stays");
    // The list shows it back at once (optimistic); the mailbox move lands a moment later.
    await waitFor(app, async () => (await threadInfo(app, tid)).role === "inbox", "moved back in the mailbox too", 8000);
    await app.press("z");
    s = await app.until((x) => x.rows.some((r) => r.id === next), "Z undoes the E", 8000);
    await app.press("z");
    s = await app.until((x) => x.toasts.some((t) => /Nothing to undo/.test(t)), "a second Z has nothing left (the restored archive is not undone again)", 8000);
    assert.ok(!s.toasts.some((t) => /^Undone: Archived/.test(t)), JSON.stringify(s.toasts));
    assert.ok(s.rows.some((r) => r.id === tid));
  });
}

test("Send later with done (⌘⇧L, ↵): the toast's Undo cancels the schedule, brings the conversation back and reopens the draft", { covers: ["composer.sendLater@composer", "composer.send@composer"], timeout: 30_000 }, async (app) => {
  const [tid, next] = await replyInThread(app);
  await app.press("mod+shift+l");
  await cmpUntil(app, (c) => c.later && c.focus === "when", "Send later picker open");
  await app.type("tom 9am");
  await app.press("enter");
  await app.until((x) => !x.composer && x.thread?.id === next && x.toasts.some((t) => /^Scheduled for/.test(t)), "scheduled and marked done: the next opens", 8000);
  await waitFor(app, async () => (await outbox(app)).length === 1, "scheduled in the outbox");
  await toastAction(app, /^Scheduled for/, "Undo");
  await app.until((x) => x.thread?.id === tid, "the conversation is open again", 8000);
  await cmpUntil(app, (x) => x?.title === "Reply" && /Thanks/.test(x.bodyText), "the draft reopened", 8000);
  assert.deepEqual(await outbox(app), [], "the schedule was cancelled");
});

test("⌘↵ (done) on the last row of a split opens the split's previous conversation and the row leaves the split", { covers: ["composer.send@composer"], query: { splits: null, threads: "150" }, timeout: 45_000 }, async (app) => {
  let l = await app.until((x) => x.split && x.rows.length >= 2 && x.cursor, "a split with rows", 8000);
  assert.ok(l.rows.length < 40, `a short split, every row rendered (${l.rows.length})`);
  const split = l.split;
  const last = l.rows[l.rows.length - 1].id;
  l = await cursorTo(app, last);
  const prev = l.rows[l.rows.length - 2].id;
  await app.openThread();
  await app.press("r");
  await replyReady(app, "Thanks");
  await app.press("mod+enter");
  await app.until((x) => !x.composer && x.thread?.id === prev, "the split's previous conversation opens", 8000);
  const s = await listThen(app, (x) => !x.rows.some((r) => r.id === last), "the row left the split");
  assert.equal(s.split, split, "still in the same split");
});

test("Snoozed: ⌘↵ (done) on a reply opens the next snoozed conversation", { covers: ["composer.send@composer"], timeout: 45_000 }, async (app) => {
  for (let i = 0; i < 3; i++) {
    const row = (await listReady(app)).cursor;
    await app.press("h");
    await app.until((x) => x.dialogs.some((d) => /^Remind me/.test(d ?? "")), "snooze picker");
    await app.press(`mod+${i + 1}`);
    await app.until((x) => !x.dialogs.some((d) => /^Remind me/.test(d ?? "")) && !x.rows.some((r) => r.id === row.id), "snoozed away");
  }
  await app.press("g h");
  await app.until((x) => x.title === "Reminders", "Snoozed");
  const subjects = () => app.eval(() => [...document.querySelectorAll(".snz-list[role=listbox] .snz-row:not(.snz-row--skel) .snz-subject")].map((e) => e.textContent));
  const l = await waitFor(app, async () => {
    const v = await subjects();
    return v.length === 3 && v.every((x) => x && x !== "Loading…") ? v : null;
  }, "3 snoozed rows", 8000);
  await app.press("enter");
  await app.until((x) => x.thread?.subject === l[0], "the first snoozed one opens");
  await app.press("r");
  await replyReady(app, "Thanks");
  await app.press("mod+enter");
  await app.until((x) => !x.composer && x.thread?.subject === l[1] && x.toasts.includes("Sent and marked done"), "marked done: the next snoozed conversation opens", 8000);
});

test("Think later: ⌘↵ (done) on a reply takes it off the pile and opens the next, like E", { covers: ["composer.send@composer"], query: { pile: "3" }, timeout: 40_000 }, async (app) => {
  await app.until((x) => Array.isArray(x.pile) && x.pile.length >= 3, "pile loaded");
  await app.press("g l");
  let s = await app.until((x) => x.title === "Think later" && x.rows.length === 3 && x.cursor, "the pile lists three");
  const tid = s.cursor.id;
  s = await app.openThread();
  assert.equal(s.thread.id, tid);
  await app.press("r");
  await replyReady(app, "Thanks");
  await app.press("mod+enter");
  s = await app.until((x) => !x.composer && x.thread && x.thread.id !== tid && x.toasts.includes("Sent and marked done"), "marked done: the next on the pile opens", 8000);
  await app.press("escape");
  await app.until((x) => !x.thread && x.title === "Think later" && x.rows.length === 2 && !x.rows.some((r) => r.id === tid), "it left the pile view", 8000);
});

test("Z, Z after an E, a plain send and a send-and-done: the second Z unsends the plain send, not the older E", { covers: ["composer.sendAlt@composer", "composer.send@composer", "triage.undo@thread"], init: seedSettings, initArg: { undoSendSeconds: 25 }, timeout: 45_000 }, async (app) => {
  const l = await listReady(app);
  const x0 = l.cursor.id;
  await app.press("e");
  await app.until((x) => !x.rows.some((r) => r.id === x0), "E archives the top row");
  const [tid] = await replyInThread(app);
  await app.press("mod+shift+enter");
  await app.until((x) => !x.composer && x.thread?.id === tid && x.toasts.includes("Sent"), "plain send: stays", 8000);
  await app.press("r");
  await replyReady(app, "Second");
  await app.press("mod+enter");
  await app.until((x) => !x.composer && x.thread && x.thread.id !== tid, "send and done: the next opens", 8000);
  await waitFor(app, async () => (await outbox(app)).length === 2, "two sends held");
  await app.press("z");
  await cmpUntil(app, (x) => x?.title === "Reply" && /Second/.test(x.bodyText), "Z: the second draft reopens", 8000);
  await app.until((x) => x.thread?.id === tid, "and its conversation", 8000);
  await app.press("escape");
  await app.until((x) => !x.composer && x.thread?.id === tid, "draft kept");
  await app.press("z");
  await cmpUntil(app, (x) => x?.title === "Reply" && /Thanks/.test(x.bodyText) && !/Second/.test(x.bodyText), "Z again: the first draft reopens", 8000);
  assert.deepEqual(await outbox(app), [], "both sends taken back");
  await app.press("escape");
  await app.until((x) => !x.composer, "draft kept");
  await listThen(app, (x) => !x.rows.some((r) => r.id === x0), "the E is still in place");
});

test("⌘↵ (done), then J and K, then Z: the send and the mark done come back together", { covers: ["composer.send@composer", "triage.undo@thread"], init: seedSettings, initArg: { undoSendSeconds: 25 }, timeout: 40_000 }, async (app) => {
  const [tid, next] = await replyInThread(app);
  await app.press("mod+enter");
  await app.until((x) => !x.composer && x.thread?.id === next, "the next opens", 8000);
  await app.press("j");
  await app.until((x) => x.thread && x.thread.id !== next, "J: the one after", 8000);
  await app.press("k");
  await app.until((x) => x.thread?.id === next, "K: back", 8000);
  await waitFor(app, async () => (await outbox(app)).length === 1, "held");
  await app.press("z");
  await cmpUntil(app, (x) => x?.title === "Reply" && /Thanks/.test(x.bodyText), "the draft reopened", 8000);
  await app.until((x) => x.thread?.id === tid, "the replied conversation is open again", 8000);
  assert.deepEqual(await outbox(app), []);
});

test("Z after ⌘↵ (done) on a reply opened from the list: the row comes back with the cursor on it", { covers: ["composer.send@composer", "triage.undo@list"], init: seedSettings, initArg: { undoSendSeconds: 25 }, timeout: 30_000 }, async (app) => {
  const l = await listReady(app);
  const tid = l.cursor.id;
  const next = nextRowId(l);
  await app.press("r");
  await replyReady(app, "Thanks");
  await app.press("mod+enter");
  await app.until((x) => !x.composer && !x.thread && x.cursor?.id === next && !x.rows.some((r) => r.id === tid), "the row left, cursor on the next", 8000);
  await waitFor(app, async () => (await outbox(app)).length === 1, "held");
  await app.press("z");
  await cmpUntil(app, (x) => x?.title === "Reply" && /Thanks/.test(x.bodyText), "the draft reopened", 8000);
  const s = await app.until((x) => x.rows.some((r) => r.id === tid) && x.cursor?.id === tid, "the row is back with the cursor on it", 8000);
  assert.equal(s.thread, null, "no conversation opened");
});

test("Z too late to unsend (⌘↵ done): says so, and the conversation stays done", { covers: ["composer.send@composer", "triage.undo@thread"], init: seedSettings, initArg: { undoSendSeconds: 20 }, timeout: 30_000 }, async (app) => {
  await app.eval(() => window.__peregrineMock.tooLateNextUndo());
  const [tid, next] = await replyInThread(app);
  await app.press("mod+enter");
  await app.until((x) => !x.composer && x.thread?.id === next, "the next opens", 8000);
  await waitFor(app, async () => (await outbox(app)).length === 1, "held");
  await app.press("z");
  let s = await app.until((x) => x.toasts.some((t) => /Too late to undo/.test(t)), "Too late to undo", 8000);
  await app.settle(300);
  s = await app.state();
  assert.equal(s.thread?.id, next, "the view did not move");
  assert.equal(s.composer, null, "no draft reopened");
  await listThen(app, (x) => !x.rows.some((r) => r.id === tid), "the conversation stays out of the inbox");
});

test("Z the instant after ⌘↵ (done), before the send is registered: the send is taken back too, not only the mark done", { covers: ["composer.send@composer", "triage.undo@thread"], init: seedSettings, initArg: { undoSendSeconds: 20 }, timeout: 30_000 }, async (app) => {
  await app.eval(() => window.__peregrineMock.delayNextSend(1500));
  const [tid, next] = await replyInThread(app);
  await app.press("mod+enter");
  await app.until((x) => !x.composer && x.thread?.id === next, "the next opens", 8000);
  assert.equal((await outbox(app)).length, 0, "the send is not registered yet");
  await app.press("z");
  await cmpUntil(app, (x) => x?.title === "Reply" && /Thanks/.test(x.bodyText), "the draft reopens once the send is registered", 10_000);
  await app.until((x) => x.thread?.id === tid, "the replied conversation is open again", 8000);
  await waitFor(app, async () => (await outbox(app)).length === 0, "the send was taken back", 8000);
  await app.settle(1500);
  assert.deepEqual(await outbox(app), [], "nothing goes out");
});

test("A reply to an archived conversation (All mail): ⌘↵ just sends; it is not moved into the inbox", { covers: ["composer.send@composer", "go.all@list"], init: seedSettings, initArg: { undoSendSeconds: 1 }, timeout: 40_000 }, async (app) => {
  const l = await listReady(app);
  const tid = l.cursor.id;
  await app.press("e");
  await app.until((x) => !x.rows.some((r) => r.id === tid), "archived");
  await waitFor(app, async () => (await threadInfo(app, tid)).role !== "inbox", "archived in the mailbox", 8000);
  await app.press("g a");
  await app.until((x) => x.title !== "Inbox" && x.rows.some((r) => r.id === tid), "All mail lists it", 8000);
  await cursorTo(app, tid);
  await app.openThread();
  await app.press("r");
  await replyReady(app, "Thanks");
  await app.press("mod+enter");
  const s = await app.until((x) => !x.composer && x.toasts.includes("Sent"), "plain Sent", 8000);
  assert.ok(!s.toasts.some((t) => /marked done/.test(t)), JSON.stringify(s.toasts));
  assert.equal(s.thread?.id, tid, "stays on it");
  await allSent(app);
  assert.notEqual((await threadInfo(app, tid)).role, "inbox", "still not in the inbox");
});

// ── composer.from (⌘⇧F) and the From switcher ───────────────────────────

test("⌘⇧F opens the From switcher and closes it again; arrows / ⌃N ⌃P move, Enter picks, Esc closes", { covers: ["composer.from@composer", "from.switcher@composer"] }, async (app) => {
  let c = await compose(app);
  await cmpUntil(app, (x) => x.from && /@/.test(x.from), "From known");
  c = await cmp(app);
  const startFrom = c.from;
  await app.press("mod+shift+f");
  c = await cmpUntil(app, (x) => x.switcher && x.focus === "from", "switcher open and focused");
  assert.ok(c.switcher.options.length >= 2, `several identities (${c.switcher.options})`);
  assert.equal(c.switcher.active, startFrom, "the current address is highlighted");
  // second press closes
  await app.press("mod+shift+f");
  c = await cmpUntil(app, (x) => !x.switcher, "⌘⇧F again closed the switcher");
  assert.equal(c.count, 1);
  // reopen; move with arrows and ⌃N/⌃P
  await app.press("mod+shift+f");
  c = await cmpUntil(app, (x) => x.switcher, "reopened");
  const opts = c.switcher.options;
  await app.press("down");
  c = await cmpUntil(app, (x) => x.switcher.active === opts[1], "↓ moved to option 2");
  await app.press("up");
  c = await cmpUntil(app, (x) => x.switcher.active === opts[0], "↑ back to option 1");
  await app.press("ctrl+n");
  c = await cmpUntil(app, (x) => x.switcher.active === opts[1], "⌃N moved to option 2");
  await app.press("ctrl+n", "ctrl+p");
  c = await cmpUntil(app, (x) => x.switcher.active === opts[1], "⌃N then ⌃P: option 2");
  // Esc closes the switcher only
  await app.press("escape");
  c = await cmpUntil(app, (x) => !x.switcher, "Esc closed the switcher");
  assert.equal(c.count, 1, "the composer stays");
  assert.equal(c.from, startFrom, "nothing picked");
  // pick option 2 with Enter
  await app.press("mod+shift+f");
  await cmpUntil(app, (x) => x.switcher, "reopened");
  await app.press("down", "enter");
  c = await cmpUntil(app, (x) => !x.switcher && x.from === opts[1], `From is now ${opts[1]}`);
  assert.equal(c.focus, "body", "focus goes to the body after picking");
  assert.match(c.fromReason ?? "", /Chosen by you/);
});

test("⌘⇧F does nothing in the list or a conversation", { covers: ["composer.from@list", "composer.from@thread"] }, async (app) => {
  await inertHere(app, "mod+shift+f", "the list");
  await app.openThread();
  await inertHere(app, "mod+shift+f", "a conversation");
});

// ── composer.signature (⌥⌘S) and the signature picker ───────────────────

/** Open the picker with ⌥⌘S and wait until it is focused with the library loaded. */
async function openSig(app) {
  await app.press("mod+alt+s");
  return cmpUntil(app, (x) => x.sigPicker && x.focus === "sig" && x.sigPicker.options.length >= 3, "signature picker open, focused, with saved signatures");
}

/** Move the picker to the option named `name` with ↓ / ↑. */
async function sigMoveTo(app, name) {
  let c = await cmp(app);
  const want = c.sigPicker.options.indexOf(name);
  assert.ok(want >= 0, `${name} in ${c.sigPicker.options}`);
  for (let i = 0; i < 12 && c.sigPicker.active !== name; i++) {
    await app.press(c.sigPicker.options.indexOf(c.sigPicker.active) < want ? "down" : "up");
    c = await cmp(app);
  }
  return cmpUntil(app, (x) => x.sigPicker.active === name, `${name} active`);
}

test("⌥⌘S opens 'Signature for this email' from any field and closes again; ↑/↓ ⌃N/⌃P move, Esc closes, Enter replaces only the signature; ⌘Z puts it back", { covers: ["composer.signature@composer", "signature.picker@composer"] }, async (app) => {
  let c = await compose(app);
  await focusBody(app);
  await app.type("Hello there");
  c = await cmpUntil(app, (x) => x.sig && x.bodyText.startsWith("Hello there"), "typed above the default signature");
  const startSig = c.sig;
  // From the body: opens, focused; the current signature is checked and active.
  c = await openSig(app);
  assert.equal(c.sigPicker.options[0], "No signature", "No signature first");
  assert.ok(c.sigPicker.checked, "the signature in the email is checked");
  assert.equal(c.sigPicker.active, c.sigPicker.checked, "and highlighted");
  const opts = c.sigPicker.options;
  const startName = c.sigPicker.checked;
  // A second press closes it, back to the body.
  await app.press("mod+alt+s");
  c = await cmpUntil(app, (x) => !x.sigPicker && x.focus === "body", "⌥⌘S again closed it; focus back in the body");
  // Arrows and ⌃N / ⌃P move (clamped at the ends).
  await openSig(app);
  const at = opts.indexOf(startName);
  await app.press("up");
  c = await cmpUntil(app, (x) => x.sigPicker.active === opts[at - 1], "↑ moved up");
  await app.press("down");
  c = await cmpUntil(app, (x) => x.sigPicker.active === opts[at], "↓ moved back");
  await app.press("ctrl+p", "ctrl+p", "ctrl+p", "ctrl+p", "ctrl+p");
  c = await cmpUntil(app, (x) => x.sigPicker.active === "No signature", "⌃P to the top (clamped)");
  await app.press("ctrl+n");
  c = await cmpUntil(app, (x) => x.sigPicker.active === opts[1], "⌃N moved down");
  // Esc closes the picker only; nothing changed.
  await app.press("escape");
  c = await cmpUntil(app, (x) => !x.sigPicker && x.focus === "body", "Esc closed the picker");
  assert.equal(c.count, 1, "the composer stays");
  assert.equal(c.sig, startSig, "signature untouched");
  // Pick another saved signature with Enter.
  await openSig(app);
  const other = opts.find((o, i) => i > 0 && o !== startName);
  await sigMoveTo(app, other);
  await app.press("enter");
  c = await cmpUntil(app, (x) => !x.sigPicker && x.sig && x.sig !== startSig, `signature replaced by ${other}`);
  assert.equal(c.focus, "body", "focus back in the body");
  assert.ok(c.bodyText.startsWith("Hello there"), `your text untouched: ${c.bodyText}`);
  assert.equal(c.sigCount, 1, "one signature block");
  const otherSig = c.sig;
  // The picker now checks the one in the email.
  c = await openSig(app);
  assert.equal(c.sigPicker.checked, other);
  await app.press("escape");
  await cmpUntil(app, (x) => !x.sigPicker, "closed");
  // ⌘Z in the body puts the old signature back (one undo step), text untouched.
  await app.press("mod+z");
  c = await cmpUntil(app, (x) => x.sig === startSig, "⌘Z restored the previous signature");
  assert.ok(c.bodyText.startsWith("Hello there"), `text still there: ${c.bodyText}`);
  // The check mark follows the body, not the last pick.
  c = await openSig(app);
  assert.equal(c.sigPicker.checked, startName, "after ⌘Z the restored signature is checked");
  assert.equal(c.sigPicker.active, startName);
  await app.press("escape");
  await cmpUntil(app, (x) => !x.sigPicker && x.focus === "body", "closed");
  // No signature removes the block; ⌘Z brings it back with the text intact.
  await openSig(app);
  await sigMoveTo(app, "No signature");
  await app.press("enter");
  c = await cmpUntil(app, (x) => !x.sigPicker && x.sig === null && x.sigCount === 0, "no signature");
  assert.ok(c.bodyText.startsWith("Hello there"));
  assert.equal(c.bodyText, "Hello there", "only the user's text is left");
  await app.press("mod+z");
  c = await cmpUntil(app, (x) => x.sig === startSig && x.sigCount === 1, "⌘Z after No signature restored the signature");
  assert.equal(c.bodyText, `Hello there${startSig}`, `text intact: ${c.bodyText}`);
  await openSig(app);
  await sigMoveTo(app, "No signature");
  await app.press("enter");
  c = await cmpUntil(app, (x) => !x.sigPicker && x.sig === null && x.sigCount === 0, "no signature again");
  assert.equal(c.caret, "text", "caret back in the user's text");
  await openSig(app);
  c = await cmp(app);
  assert.equal(c.sigPicker.checked, "No signature");
  await sigMoveTo(app, other);
  await app.press("enter");
  c = await cmpUntil(app, (x) => !x.sigPicker && x.sig === otherSig && x.sigCount === 1, "signature back");
  assert.ok(c.bodyText.startsWith("Hello there") && c.bodyText.endsWith(otherSig), `after the text: ${c.bodyText}`);
  // ⌘Z after picking into an email with none: no stray block; typing goes into the user's text.
  await app.press("mod+z");
  c = await cmpUntil(app, (x) => x.sig === null && x.sigCount === 0, "⌘Z took the picked signature out again");
  assert.equal(c.caret, "text", "caret in the user's text, not in a leftover signature block");
  await app.type("!");
  c = await cmpUntil(app, (x) => x.bodyText.startsWith("Hello there!"), "typed into the user's text");
  assert.equal(c.sigCount, 0, "nothing typed into a signature block");
  const stored = await app.eval(() => document.querySelector("section.composer .ed-body").innerHTML);
  assert.ok(!/data-peregrine-signature-empty[^>]*>[^<]*<p>!/.test(stored), stored);
  await openSig(app);
  await sigMoveTo(app, other);
  await app.press("enter");
  c = await cmpUntil(app, (x) => !x.sigPicker && x.sig === otherSig && x.sigCount === 1, "signature back again");
  // From Subject too; Esc returns focus to Subject, and no "ß" was typed into it.
  await focusSubject(app);
  await app.press("mod+alt+s");
  c = await cmpUntil(app, (x) => x.sigPicker && x.focus === "sig", "opens from Subject");
  await app.press("escape");
  c = await cmpUntil(app, (x) => !x.sigPicker && x.focus === "subject", "focus back in Subject");
  assert.equal(c.subject, "");
});

test("⌥⌘S in a reply: the reply's signature sits above the quote, and swapping it never touches the quote", { covers: ["composer.signature@composer"] }, async (app) => {
  await listReady(app);
  await app.press("r");
  let c = await cmpUntil(app, (x) => x?.title === "Reply" && x.focus === "body" && x.sig, "Reply with a signature");
  await app.type("Thanks");
  const quote = await app.eval(() => document.querySelector("section.composer [data-peregrine-quote]")?.innerHTML ?? null);
  assert.ok(quote, "a quote");
  c = await openSig(app);
  const other = c.sigPicker.options.find((o, i) => i > 0 && o !== c.sigPicker.checked);
  await sigMoveTo(app, other);
  await app.press("enter");
  c = await cmpUntil(app, (x) => !x.sigPicker && x.sigCount === 1, "replaced");
  const after = await app.eval(() => {
    const b = document.querySelector("section.composer .ed-body");
    const sig = b.querySelector("[data-peregrine-signature]");
    const q = b.querySelector("[data-peregrine-quote]");
    return { quote: q?.innerHTML ?? null, sigBeforeQuote: !!(sig && q && sig.compareDocumentPosition(q) & Node.DOCUMENT_POSITION_FOLLOWING), sigInQuote: !!sig?.closest("[data-peregrine-quote]") };
  });
  assert.equal(after.quote, quote, "quote unchanged");
  assert.ok(after.sigBeforeQuote && !after.sigInQuote, JSON.stringify(after));
  assert.ok(c.bodyText.startsWith("Thanks"));
  const otherSig = c.sig;
  // No signature next to the quote: the attribution line and the quote stay as they were.
  await noSigKeepsQuote(app, quote, "Thanks", otherSig);
});

/** ⌥⌘S → No signature: the quote is untouched; ⌘Z puts the signature back; typing goes to the text. */
async function noSigKeepsQuote(app, quote, text, sig) {
  await openSig(app);
  await sigMoveTo(app, "No signature");
  await app.press("enter");
  let c = await cmpUntil(app, (x) => !x.sigPicker && x.sigCount === 0, "No signature");
  const q = () => app.eval(() => document.querySelector("section.composer [data-peregrine-quote]")?.innerHTML ?? null);
  assert.equal(await q(), quote, "quote unchanged after No signature (attribution / forward header kept)");
  assert.equal(c.focus, "body");
  assert.equal(c.caret, "text");
  await app.press("mod+z");
  c = await cmpUntil(app, (x) => x.sig === sig && x.sigCount === 1, "⌘Z restored the signature");
  assert.equal(await q(), quote, "quote unchanged after ⌘Z");
  assert.ok(c.bodyText.startsWith(text), c.bodyText);
}

test("⌥⌘S in a forward: No signature keeps the forwarded header; ⌘Z puts the signature back", { covers: ["composer.signature@composer"] }, async (app) => {
  await listReady(app);
  await app.press("f");
  let c = await cmpUntil(app, (x) => x?.title?.startsWith("Forward") && x.sig, "Forward with a signature");
  const quote = await app.eval(() => document.querySelector("section.composer [data-peregrine-quote]")?.innerHTML ?? null);
  assert.ok(quote && /Forwarded message/.test(quote), "a forwarded header");
  await focusBody(app);
  await app.type("FYI");
  c = await cmpUntil(app, (x) => x.bodyText.startsWith("FYI"), "typed");
  await noSigKeepsQuote(app, quote, "FYI", c.sig);
});

test("⌥⌘S → No signature keeps a paragraph written below the signature", { covers: ["composer.signature@composer"] }, async (app) => {
  await compose(app);
  await focusBody(app);
  await app.type("Hi");
  let c = await cmpUntil(app, (x) => x.sig && x.bodyText.startsWith("Hi"), "a signature");
  const sig = c.sig;
  // A PS below the signature (as if typed there).
  await app.eval(() => document.querySelector("section.composer [data-peregrine-signature]").insertAdjacentHTML("afterend", "<p>PS after sig</p>"));
  await openSig(app);
  await sigMoveTo(app, "No signature");
  await app.press("enter");
  c = await cmpUntil(app, (x) => !x.sigPicker && x.sigCount === 0, "No signature");
  assert.equal(c.bodyText, "HiPS after sig", c.bodyText);
  await app.press("mod+z");
  c = await cmpUntil(app, (x) => x.sig === sig, "⌘Z restored it");
  assert.equal(c.bodyText, `Hi${sig}PS after sig`, c.bodyText);
});

test("Signature button: picking a signature puts the caret back in the body, where it was", { covers: ["composer.signature@composer"] }, async (app) => {
  await compose(app);
  await focusBody(app);
  await app.type("Hello");
  let c = await cmpUntil(app, (x) => x.sig && x.bodyText.startsWith("Hello"), "a signature");
  const startSig = c.sig;
  await app.page.click("section.composer button.cmp-sig");
  c = await cmpUntil(app, (x) => x.sigPicker && x.sigPicker.options.length >= 3, "the picker opened from the button");
  const other = c.sigPicker.options.find((o, i) => i > 0 && o !== c.sigPicker.checked);
  await app.page.click(`section.composer .sig-pop .sig-opt:has(.sig-opt-name:text-is("${other}"))`);
  c = await cmpUntil(app, (x) => !x.sigPicker && x.sig && x.sig !== startSig, "replaced");
  assert.equal(c.focus, "body", "focus in the body");
  assert.equal(c.caret, "text", "caret in the user's text");
  await app.type("ZZ");
  c = await cmpUntil(app, (x) => x.bodyText.startsWith("HelloZZ"), "typing lands after Hello");
});

test("⌥⌘S in a reopened draft checks what the draft has, not the address's default", { covers: ["composer.signature@composer"] }, async (app) => {
  await app.press("g d");
  let s = await app.until((x) => x.title === "Drafts" && x.rows.length, "Drafts with rows");
  const row = s.cursor;
  await app.press("enter");
  let c = await cmpUntil(app, (x) => x && x.count === 1, "the draft resumed");
  await focusBody(app);
  await app.type("Hi");
  c = await openSig(app);
  if (c.sigCount === 0) assert.equal(c.sigPicker.checked, "No signature");
  // Pick a saved one, then No signature, and keep the draft.
  await sigMoveTo(app, c.sigPicker.options[1]);
  await app.press("enter");
  await cmpUntil(app, (x) => !x.sigPicker && x.sigCount === 1, "a signature");
  await openSig(app);
  await sigMoveTo(app, "No signature");
  await app.press("enter");
  await cmpUntil(app, (x) => !x.sigPicker && x.sigCount === 0, "No signature");
  await app.blur();
  await app.press("escape");
  s = await app.until((x) => !x.composer && x.cursor, "composer closed, draft kept");
  assert.equal(s.cursor.id, row.id);
  await app.press("enter");
  c = await cmpUntil(app, (x) => x && x.bodyText.startsWith("Hi"), "the draft resumed with the edit");
  assert.equal(c.sigCount, 0, "still no signature");
  await focusBody(app);
  c = await openSig(app);
  assert.equal(c.sigPicker.checked, "No signature", "the draft's own choice is checked");
  assert.equal(c.sigPicker.active, "No signature");
});

test("⌥⌘S does nothing in the list or a conversation", { covers: ["composer.signature@list", "composer.signature@thread"] }, async (app) => {
  await inertHere(app, "mod+alt+s", "the list");
  await app.openThread();
  await inertHere(app, "mod+alt+s", "a conversation");
});

test("Palette 'Change signature…' with a composer open opens the signature picker", { covers: ["composer.signature@palette"] }, async (app) => {
  await compose(app);
  await focusBody(app);
  await app.type("Hi");
  await app.blur();
  await app.press("mod+k");
  await app.until((x) => x.dialogs.includes("Command palette"), "palette");
  await app.type("change signature");
  for (let i = 0; ; i++) {
    const top = await app.eval(() => document.querySelector(".pal .pal-row.is-active .pal-title")?.textContent ?? "");
    if (top.startsWith("Change signature")) break;
    if (i > 160) throw new Error(`Change signature… never became the top row (${top})`);
    await sleep(25);
  }
  await app.press("enter");
  let c = await cmpUntil(app, (x) => x.sigPicker && x.focus === "sig", "the picker opened from the palette");
  await sigMoveTo(app, "No signature");
  await app.press("enter");
  c = await cmpUntil(app, (x) => !x.sigPicker && x.sigCount === 0, "no signature for this email");
  assert.ok(c.bodyText.startsWith("Hi"), c.bodyText);
  assert.equal(c.focus, "body", "focus back in the body");
  assert.equal(c.caret, "text");
  await app.type("ZZ");
  await cmpUntil(app, (x) => x.bodyText === "HiZZ", "typing lands after Hi");
});

// ── composer.discard (⌘⇧⌫) ──────────────────────────────────────────────

test("⌘⇧⌫ discards the draft: composer gone, 'Draft discarded'; works from To, Subject and the body", { covers: ["composer.discard@composer"] }, async (app) => {
  for (const where of ["to", "subject", "body"]) {
    await compose(app);
    await app.type("someone@example.com");
    if (where === "subject") {
      await focusSubject(app);
      await app.type("Plans");
    }
    if (where === "body") {
      await focusBody(app);
      await app.type("Draft text");
    }
    const c = await cmp(app);
    assert.equal(c.focus, where);
    await app.press("mod+shift+backspace");
    await app.until((x) => !x.composer && x.toasts.some((t) => /Draft discarded/.test(t)), `discarded from ${where}`);
    await app.until((x) => !x.toasts.length, "toast gone", 4000).catch(() => {});
  }
});

test("⌘⇧⌫ does nothing in the list or a conversation", { covers: ["composer.discard@list", "composer.discard@thread"] }, async (app) => {
  await inertHere(app, "mod+shift+backspace", "the list");
  await app.openThread();
  await inertHere(app, "mod+shift+backspace", "a conversation");
});

// ── composer.sendLater (⌘⇧L) ────────────────────────────────────────────

test("⌘⇧L opens Send later in the composer; Esc closes only the picker; picking a time schedules it", { covers: ["composer.sendLater@composer"] }, async (app) => {
  await compose(app);
  await addRecipient(app, "hana.mensah@larkhill.co");
  await focusSubject(app);
  await app.type("Later");
  await app.press("mod+shift+l");
  let c = await cmpUntil(app, (x) => x.later && x.focus === "when", "Send later picker open and focused");
  let s = await app.state();
  assert.ok(s.dialogs.includes("Send later"), `picker is a dialog named Send later (${s.dialogs})`);
  await app.press("escape");
  c = await cmpUntil(app, (x) => !x.later, "Esc closed the picker");
  assert.equal(c.count, 1, "the composer stays open");
  assert.equal(c.subject, "Later");
  // from the body this time
  await focusBody(app);
  await app.press("mod+shift+l");
  await cmpUntil(app, (x) => x.later && x.focus === "when", "picker again");
  await app.press("mod+1");
  s = await app.until((x) => !x.composer && x.toasts.some((t) => /^Scheduled for/.test(t)), "scheduled");
  await app.press("g o");
  await app.until((x) => x.title === "Scheduled", "Scheduled");
  const rows = await schUntil(app, (r) => r.some((x) => x.subject === "Later"), "the send is in Scheduled");
  assert.equal(rows.find((x) => x.subject === "Later").state, "scheduled");
});

/** The When picker's live line and preset labels (inline in the composer or the Snooze modal). */
const whenLine = (app) =>
  app.eval(() => {
    const w = document.querySelector("[role=dialog].when");
    const r = w?.querySelector(".when-resolved");
    return w
      ? {
          value: w.querySelector("input")?.value ?? null,
          ok: !!r?.classList.contains("is-ok"),
          bad: !!r?.classList.contains("is-bad"),
          text: (r?.textContent ?? "").replace(/\s+/g, " ").trim(),
          label: (w.querySelector(".when-resolved-label")?.textContent ?? "").replace(/\s+/g, " ").trim(),
          preview: (w.querySelector(".when-preview")?.textContent ?? "").replace(/\s+/g, " ").trim(),
          dataLabel: r?.getAttribute("data-label") ?? "",
          flags: [...w.querySelectorAll(".when-flag")].map((e) => e.textContent.trim()),
          title: (w.querySelector(".when-head")?.textContent ?? "").replace(/\s+/g, " ").trim(),
          options: [...w.querySelectorAll(".when-opt")].map((e) => `${e.getAttribute("data-opt")}:${e.getAttribute("aria-pressed")}`),
          presets: [...w.querySelectorAll(".when-item .when-at")].map((e) => e.textContent.trim()),
        }
      : null;
  });

test("Send later: digits type into the time field (2 never picks a preset); '2h' previews and ↵ schedules it; ⌘2 picks preset 2", { covers: ["composer.sendLater@composer", "whenPicker.typed@when-picker", "whenPicker.presets@when-picker"] }, async (app) => {
  await compose(app);
  await addRecipient(app, "hana.mensah@larkhill.co");
  await focusSubject(app);
  await app.type("Typed");
  await app.press("mod+shift+l");
  await cmpUntil(app, (x) => x.later && x.focus === "when", "Send later picker open");
  await app.type("2");
  await sleep(250);
  let c = await cmp(app);
  assert.ok(c.later && c.count === 1, `the 2 typed; the picker and composer stay (${JSON.stringify({ later: c.later, count: c.count })})`);
  assert.equal(c.laterInput, "2");
  let w = await whenLine(app);
  assert.ok(w.ok && /14:00/.test(w.preview), `"2" alone is a bare hour (14:00): ${w.text}`);
  await app.type("q");
  w = await whenLine(app);
  assert.ok(w.bad && /Can.t read/.test(w.text), `"2q" is not a time: ${w.text}`);
  await app.press("enter");
  await sleep(200);
  assert.ok((await cmp(app)).later, "↵ on an unreadable time does nothing (no preset)");
  await app.press("backspace");
  await app.type("h");
  w = await whenLine(app);
  assert.ok(w.ok && w.label.startsWith("2h →"), `preview: ${w.label}`);
  const label = w.dataLabel;
  await app.press("enter");
  let s = await app.until((x) => !x.composer && x.toasts.some((t) => /^Scheduled for/.test(t)), "scheduled");
  assert.ok(s.toasts.some((t) => t.includes(label)), `toast names the typed time ${label}: ${s.toasts}`);

  // ⌘2 picks preset 2
  await compose(app);
  await addRecipient(app, "hana.mensah@larkhill.co");
  await focusSubject(app);
  await app.type("Preset two");
  await app.press("mod+shift+l");
  await cmpUntil(app, (x) => x.later && x.focus === "when", "Send later picker again");
  const presets = (await whenLine(app)).presets;
  assert.ok(presets.length >= 2, `presets ${presets}`);
  await app.press("mod+2");
  s = await app.until((x) => !x.composer && x.toasts.some((t) => /^Scheduled for/.test(t) && t.includes(presets[1])), `scheduled for preset 2 (${presets[1]})`);
});

test("⌘⇧L does nothing in the list or a conversation", { covers: ["composer.sendLater@list", "composer.sendLater@thread"] }, async (app) => {
  await inertHere(app, "mod+shift+l", "the list");
  await app.openThread();
  await inertHere(app, "mod+shift+l", "a conversation");
});

// ── composer.remind (⌘⇧H, ⌘⌥R) ───────────────────────────────────────

test("⌘⇧H opens the Remind picker ('if no reply'); ⌘⇧H and Tab toggle 'regardless'; '2d' sets the chip; ⌘⌥R reopens it; ⇧Tab → Remove clears it", { covers: ["composer.remind@composer", "composer.remind@when-picker", "remindPicker.options@when-picker", "remindPicker.mode@when-picker", "whenPicker.typed@when-picker"] }, async (app) => {
  let c = await compose(app);
  assert.ok(!c.remind, "no reminder yet");
  await focusSubject(app);
  await app.press("mod+shift+h");
  c = await cmpUntil(app, (x) => x.remindOpen, "Remind picker open");
  assert.match(c.remindHead, /Remind me · if no reply/, c.remindHead);
  assert.equal(c.subject, "", "no H typed into Subject");
  await app.press("mod+shift+h");
  c = await cmpUntil(app, (x) => /regardless/.test(x.remindHead), "⌘⇧H toggled to regardless");
  await app.press("mod+shift+h");
  c = await cmpUntil(app, (x) => /if no reply/.test(x.remindHead), "and back");
  await app.press("tab");
  c = await cmpUntil(app, (x) => /regardless/.test(x.remindHead), "Tab toggles too (Superhuman's key)");
  await app.press("tab");
  c = await cmpUntil(app, (x) => /if no reply/.test(x.remindHead), "Tab back");
  await app.type("2d");
  const w = await whenLine(app);
  assert.ok(w.ok && w.label.startsWith("2d →"), `preview ${w.label}`);
  await app.press("enter");
  c = await cmpUntil(app, (x) => !x.remindOpen && /· if no reply$/.test(x.remind), "the chip shows the reminder");
  assert.match(c.remind, /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{1,2} [A-Z][a-z]{2}, \d{2}:\d{2} · if no reply$/);
  assert.equal(c.count, 1);

  // ⌘⌥R is an alias; with a reminder set the picker says what it is now and offers Remove.
  await app.press("mod+alt+r");
  c = await cmpUntil(app, (x) => x.remindOpen, "⌘⌥R reopens");
  let wl = await whenLine(app);
  assert.ok(/Now /.test(wl.title), `"Now …" line: ${wl.title}`);
  assert.deepEqual(wl.options, ["ifNoReply:true", "regardless:false", "remove:null"]);
  await app.press("shift+tab");
  assert.equal(await app.eval(() => document.activeElement?.getAttribute("data-opt")), "ifNoReply", "⇧Tab moves to the options row");
  await app.press("right");
  assert.equal(await app.eval(() => document.activeElement?.getAttribute("data-opt")), "regardless");
  await app.press("shift+tab");
  assert.equal(await app.eval(() => document.activeElement?.classList.contains("when-input")), true, "⇧Tab back to the field");
  await app.press("shift+tab");
  await app.press("right", "right");
  assert.equal(await app.eval(() => document.activeElement?.getAttribute("data-opt")), "remove");
  await app.press("enter");
  c = await cmpUntil(app, (x) => !x.remindOpen && !x.remind, "Remove cleared it");
  assert.equal(c.bodyText.includes("®"), false, "no ® typed into the body");
});

test("Remind presets: ⌘1–⌘4 are 1 day, 2 days, 3 days, 1 week, each showing its time", { covers: ["whenPicker.presets@when-picker", "composer.remind@composer"] }, async (app) => {
  await compose(app);
  await app.press("mod+shift+h");
  await cmpUntil(app, (x) => x.remindOpen, "Remind picker");
  const w = await whenLine(app);
  assert.equal(w.presets.length, 4, `presets ${w.presets}`);
  const names = await app.eval(() => [...document.querySelectorAll(".when-item .palette-title")].map((e) => e.textContent));
  assert.deepEqual(names, ["1 day", "2 days", "3 days", "1 week"]);
  await app.press("mod+3");
  const c = await cmpUntil(app, (x) => !x.remindOpen && !!x.remind, "⌘3 set it");
  const d = new Date(await app.eval(() => Date.now() + 3 * 86400_000));
  assert.ok(c.remind.startsWith(`${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getUTCDay()]} ${d.getUTCDate()} `), `${c.remind} is three days on`);
});

test("Owner examples read the same in Send later and Remind: tom, tom morn sg time, 2d3pmgmt, later, td3p, tom 10 EDT", { covers: ["composer.sendLater@composer", "composer.remind@composer", "whenPicker.typed@when-picker"] }, async (app) => {
  // The page clock: Wed 2 Dec 2026, 10:00 UTC, in UTC.
  const cases = [
    ["tom", /^Thu 3 Dec, 09:00 · tomorrow$/, []],
    ["tom morn sg time", /^Thu 3 Dec, 09:00 SGT · 01:00 your time \(UTC\)$/, []],
    ["2d3pmgmt", /^Fri 4 Dec, 15:00 GMT · in 2 days$/, []],
    ["later", /^Wed 2 Dec, 13:(00|15) · today$/, []],
    ["td3p", /^Wed 2 Dec, 15:00 · today$/, []],
    ["tom 10 EDT", /^Thu 3 Dec, 10:00 EST · 15:00 your time \(UTC\)$/, [/typed EDT; New York is on EST that day/]],
  ];
  await compose(app);
  for (const key of ["mod+shift+l", "mod+shift+h"]) {
    await app.press(key);
    await cmpUntil(app, (x) => (key === "mod+shift+l" ? x.later : x.remindOpen), `${key} picker`);
    for (const [input, want, flags] of cases) {
      await app.press("mod+a");
      await app.type(input);
      const w = await whenLine(app);
      assert.ok(w.ok, `${key} "${input}" reads: ${w.text}`);
      assert.match(w.preview, want, `${key} "${input}"`);
      for (const f of flags) assert.ok(w.flags.some((x) => f.test(x)), `${input} flags ${w.flags}`);
    }
    await app.press("mod+a");
    await app.type("tommorow");
    const bad = await whenLine(app);
    assert.ok(bad.bad && /Can.t read “tommorow” — unknown word/.test(bad.text), bad.text);
    await app.press("escape");
    await cmpUntil(app, (x) => !x.later && !x.remindOpen, "closed");
  }
});

test("A reply sent with a reminder: the toast says when; the reminder is listed in Reminders (G H); Z brings it back into the composer", { covers: ["composer.remind@composer", "composer.send@composer"], timeout: 40_000 }, async (app) => {
  await app.openThread();
  await app.press("r");
  await cmpUntil(app, (x) => x?.title === "Reply" && x.focus === "body", "reply");
  await app.type("Any news?");
  await app.press("mod+shift+h");
  await cmpUntil(app, (x) => x.remindOpen, "Remind picker");
  await app.type("tom 9am");
  await app.press("enter");
  let c = await cmpUntil(app, (x) => /^Thu 3 Dec, 09:00 · if no reply$/.test(x.remind), "chip");
  await app.press("mod+enter");
  let s = await app.until((x) => !x.composer && x.toasts.some((t) => t === "Sent and marked done. Reminder Thu 3 Dec, 09:00 if no reply."), "send toast names the reminder");
  // Z within the undo window: the composer comes back with the reminder (R14).
  await app.press("z");
  c = await cmpUntil(app, (x) => x?.remind === "Thu 3 Dec, 09:00 · if no reply", "reopened with the reminder");
  await app.press("mod+enter");
  s = await app.until((x) => !x.composer, "sent again");
  await app.press("escape");
  await app.press("g h");
  await app.until((x) => x.title === "Reminders", "Reminders view");
  const kinds = await waitFor(app, async () => {
    const k = await app.eval(() => [...document.querySelectorAll(".snz-row")].map((r) => `${r.getAttribute("data-kind")}|${r.querySelector(".snz-kind")?.textContent}`));
    return k.some((x) => x === "watch|if no reply") ? k : null;
  }, "the reminder is listed once the send is confirmed", 30_000);
  assert.ok(kinds.length >= 1);
});

test("⌘↵ with a reminder that is not after the Send later time opens the Remind picker instead of sending", { covers: ["composer.send@composer", "composer.remind@composer"] }, async (app) => {
  await compose(app);
  await addRecipient(app, "hana.mensah@larkhill.co");
  await focusSubject(app);
  await app.type("Check-in");
  await app.press("mod+shift+h");
  await cmpUntil(app, (x) => x.remindOpen, "Remind picker");
  await app.type("tom 9am");
  await app.press("enter");
  await cmpUntil(app, (x) => /^Thu 3 Dec, 09:00/.test(x.remind), "reminder tomorrow 09:00");
  await app.press("mod+shift+l");
  await cmpUntil(app, (x) => x.later, "Send later");
  await app.type("fri 5pm");
  await app.press("enter");
  const c = await cmpUntil(app, (x) => x?.remindOpen, "the Remind picker opened instead of scheduling");
  assert.match(c.problem ?? "", /not after the send time/);
  assert.equal(c.count, 1, "nothing was sent");
  await app.type("2d");
  await app.press("enter");
  await cmpUntil(app, (x) => !x.remindOpen && /if no reply$/.test(x.remind) && !x.remindWarn, "a relative reminder after the send");
  await app.press("mod+enter");
  await app.until((x) => !x.composer && x.toasts.some((t) => /^Scheduled for/.test(t)), "scheduled");
});

test("⌘⇧H and ⌘⌥R do nothing in the list or a conversation", { covers: ["composer.remind@list", "composer.remind@thread"] }, async (app) => {
  await inertHere(app, "mod+alt+r", "the list");
  await inertHere(app, "mod+shift+h", "the list");
  await app.openThread();
  await inertHere(app, "mod+alt+r", "a conversation");
  await inertHere(app, "mod+shift+h", "a conversation");
});

// ── Scheduled: ⌫ cancel, ⌘↵ send now ────────────────────────────────────

test("Scheduled: ⌫ cancels the cursor send (it leaves Scheduled, 'Send cancelled — it's in Drafts'); J moves first", { covers: ["scheduled.cancel@scheduled"] }, async (app) => {
  await scheduleOne(app, "First");
  await scheduleOne(app, "Second");
  await app.press("g o");
  await app.until((x) => x.title === "Scheduled", "Scheduled");
  let rows = await schUntil(app, (r) => r.filter((x) => x.state === "scheduled").length === 2, "two scheduled");
  assert.ok(rows[0].active);
  await app.press("j");
  rows = await schUntil(app, (r) => r[1].active, "cursor on the second");
  const victim = rows[1].subject;
  const keep = rows[0].subject;
  await app.press("backspace");
  await app.until((x) => x.toasts.some((t) => /Send cancelled/.test(t)), "cancel toast");
  rows = await schUntil(app, (r) => !r.some((x) => x.subject === victim), `${victim} left Scheduled`);
  assert.deepEqual(rows.map((x) => x.subject), [keep], "the other send is untouched");
  // The inventory's effect also says "opens as a draft": the app shows a toast with Open.
  assert.equal((await app.state()).composer, null, "⌫ cancels without opening the composer (toast offers Open)");
});

test("Scheduled: ⌘↵ sends the cursor send now", { covers: ["scheduled.sendNow@scheduled"] }, async (app) => {
  await scheduleOne(app, "Now please");
  await app.press("g o");
  await app.until((x) => x.title === "Scheduled", "Scheduled");
  await schUntil(app, (r) => r.length === 1 && r[0].state === "scheduled", "one scheduled");
  await app.press("mod+enter");
  await app.until((x) => x.toasts.some((t) => /Sending now/.test(t)), "Sending now toast");
  // Sent now: it is no longer a scheduled send, so it leaves Scheduled (it will be in Sent mail).
  await schUntil(app, (r) => r.length === 0, "no longer listed in Scheduled", 6000);
  assert.equal((await app.state()).composer, null);
});

test("Scheduled: ⌘↵ on a send that may have been delivered asks first, then retries on a second ⌘↵", { covers: ["scheduled.sendNow@scheduled"] }, async (app) => {
  await scheduleOne(app, "Maybe twice");
  await app.eval(() => window.__peregrineMock.unknownNextSend());
  await app.press("g o");
  await app.until((x) => x.title === "Scheduled", "Scheduled");
  await schUntil(app, (r) => r[0]?.state === "scheduled", "scheduled");
  await app.press("mod+enter");
  await schUntil(app, (r) => r[0].state === "unknown", "the send ended unknown", 6000);
  await app.press("mod+enter");
  let rows = await schUntil(app, (r) => r[0].dup, "duplicate warning shown");
  assert.equal(rows[0].state, "unknown", "first ⌘↵ only asks");
  await app.press("mod+enter");
  await app.until((x) => x.toasts.some((t) => /Trying again/.test(t)), "second ⌘↵ retries");
});

test("⌫ and ⌘↵ in the list, in Snoozed and in a field never touch a scheduled send", { covers: ["scheduled.cancel@list", "scheduled.cancel@snoozed", "scheduled.cancel@typing", "scheduled.sendNow@list", "scheduled.sendNow@snoozed"], query: { snoozefast: "1" } }, async (app) => {
  await scheduleOne(app, "Stay put");
  const check = async (what) => {
    await app.press("g o");
    await app.until((x) => x.title === "Scheduled", "Scheduled");
    const rows = await schUntil(app, (r) => r.length > 0, "outbox loaded");
    assert.deepEqual(rows.map((r) => [r.subject, r.state]), [["Stay put", "scheduled"]], `after ${what} the send is still scheduled`);
  };
  // list
  await app.press("g i");
  await listReady(app);
  await app.press("backspace", "mod+enter");
  await sleep(300);
  await check("⌫ / ⌘↵ in the list");
  // snoozed: snooze row 0 first
  await app.press("g i");
  await listReady(app);
  await app.press("h");
  await app.until((x) => x.dialogs.some((d) => /^Remind me/.test(d)), "snooze picker");
  await app.press("mod+1");
  await app.until((x) => !x.dialogs.length, "snoozed");
  await app.press("g h");
  await app.until((x) => x.title === "Reminders" && x.snoozed > 0, "Snoozed with one");
  await app.press("mod+enter");
  await sleep(300);
  await check("⌘↵ in Snoozed");
  await app.press("g h");
  await app.until((x) => x.title === "Reminders" && x.snoozed > 0, "Snoozed with one");
  await app.press("backspace"); // unsnoozes there (snooze.cancel), never cancels a send
  await sleep(300);
  await check("⌫ in Snoozed");
  // typing in the search field from Scheduled
  await app.press("/");
  await app.until((x) => x.search?.focused, "search field");
  await app.type("ab");
  await app.press("backspace", "backspace");
  let s = await app.state();
  assert.equal(s.search.value, "", "⌫ deleted the typed text");
  await app.press("escape", "escape");
  await app.blur();
  await check("⌫ in the search field");
});

// ── composer-local keys ─────────────────────────────────────────────────

test("⌘B ⌘I ⌘U format the selection in the body (toolbar shows it)", { covers: ["composer.bold@composer", "composer.italic@composer", "composer.underline@composer"] }, async (app) => {
  await compose(app);
  await focusBody(app);
  await app.type("hello");
  for (let i = 0; i < 5; i++) await app.page.keyboard.press("Shift+ArrowLeft");
  await app.press("mod+b");
  let c = await cmpUntil(app, (x) => /<(b|strong)>hello<\/(b|strong)>/.test(x.bodyHtml), "bold");
  assert.equal(c.marks.Bold, true, "Bold button pressed");
  await app.press("mod+i");
  c = await cmpUntil(app, (x) => /<(i|em)>/.test(x.bodyHtml), "italic");
  await app.press("mod+u");
  c = await cmpUntil(app, (x) => /<u>/.test(x.bodyHtml), "underline");
  assert.equal(c.count, 1);
  const s = await app.state();
  assert.deepEqual(s.dialogs, [], "⌘I / ⌘U opened nothing else");
  // ⌘B again removes bold
  await app.press("mod+b");
  await cmpUntil(app, (x) => !/<(b|strong)>/.test(x.bodyHtml), "⌘B toggled bold off");
});

test("⌘⇧8 bullets, ⌘⇧7 numbers, ⌘⇧9 quotes (and again un-quotes)", { covers: ["composer.bullets@composer", "composer.numbers@composer", "composer.quote@composer"] }, async (app) => {
  await compose(app);
  await focusBody(app);
  await app.type("item");
  await app.press("mod+shift+8");
  await cmpUntil(app, (x) => /<ul>[\s\S]*item/.test(x.bodyHtml), "bulleted list");
  await app.press("mod+shift+8");
  await cmpUntil(app, (x) => !/<ul>/.test(x.bodyHtml), "⌘⇧8 again removes the bullets");
  await app.press("mod+shift+7");
  await cmpUntil(app, (x) => /<ol>[\s\S]*item/.test(x.bodyHtml), "numbered list");
  await app.press("mod+shift+7");
  await cmpUntil(app, (x) => !/<ol>/.test(x.bodyHtml), "⌘⇧7 again removes the numbers");
  await app.press("mod+shift+9");
  await cmpUntil(app, (x) => /<blockquote>[\s\S]*item/.test(x.bodyHtml), "quote block");
  await app.press("mod+shift+9");
  await cmpUntil(app, (x) => !/<blockquote>[\s\S]*item/.test(x.bodyHtml), "⌘⇧9 again un-quotes");
  const c = await cmp(app);
  assert.ok(!/[*&(]/.test(c.bodyText.replace(/\(.*\)/g, "")), `no * & ( typed (${c.bodyText})`);
});

/** The user's own part of the body (before the signature / quote). */
const ownHtml = (html) => html.split(/<div[^>]*data-peregrine-(signature|quote)/)[0];
// The size lands on a <span style> (or, for what is typed at a sized caret, the <font style> /
// existing <b> the engine puts it on); always a px value, never a keyword marker.
const sizeSpan = (px, text) => new RegExp(`<(span|font|b) style="font-size: ${px}px;?">${text}</(span|font|b)>`);

test("Enter makes one <div> line, Enter Enter one blank line; never a <p>; the body shows the message font", async (app) => {
  await compose(app);
  await focusBody(app);
  await app.type("hello");
  await app.press("enter", "enter");
  await app.type("content");
  const c = await cmpUntil(app, (x) => /content/.test(x.bodyHtml), "typed");
  const own = ownHtml(c.bodyHtml);
  assert.ok(!/<p[\s>]/.test(own), `no <p> in the user's text: ${own}`);
  assert.match(own, /hello(<br>)?<\/div><div><br><\/div><div>content<\/div>|^hello<div><br><\/div><div>content<\/div>/, `one blank <div> line between: ${own}`);
  const font = await app.eval(() => {
    const b = document.querySelector("section.composer .ed-body");
    const cs = getComputedStyle(b);
    return { family: cs.fontFamily, size: cs.fontSize };
  });
  assert.match(font.family, /^Arial/, "message font (Arial by default)");
  assert.equal(font.size, "14px");
});

test("⌘⇧> / ⌘⇧< step the selection's size; back at the message size the span goes; at the caret it sizes what is typed next", { covers: ["composer.fontSize@composer"] }, async (app) => {
  await compose(app);
  await focusBody(app);
  await app.type("big");
  for (let i = 0; i < 3; i++) await app.page.keyboard.press("Shift+ArrowLeft");
  await app.press("mod+shift+.");
  await cmpUntil(app, (x) => sizeSpan(16, "big").test(x.bodyHtml), "16px");
  await app.press("mod+shift+.");
  await cmpUntil(app, (x) => sizeSpan(18, "big").test(x.bodyHtml), "18px");
  await app.press("mod+shift+,");
  await app.press("mod+shift+,");
  let c = await cmpUntil(app, (x) => !/font-size/.test(ownHtml(x.bodyHtml)) && /big/.test(x.bodyHtml), "back to 14px: no size span");
  assert.ok(!/xxx-large|size="7"/.test(c.bodyHtml), `no marker left: ${c.bodyHtml}`);
  assert.equal(c.count, 1, "the composer is still open");
  assert.ok(!/[<>]/.test(c.bodyText), `no < or > typed (${c.bodyText})`);
  // Collapsed caret: the next characters come out in the new size.
  await app.page.keyboard.press("ArrowRight");
  await app.press("mod+shift+,");
  await app.type("small");
  c = await cmpUntil(app, (x) => sizeSpan(12, "small").test(x.bodyHtml), "what is typed next is 12px");
  assert.ok(!/xxx-large|size="7"/.test(c.bodyHtml), `no marker left: ${c.bodyHtml}`);
  const s = await app.state();
  assert.deepEqual(s.dialogs, [], "⌘⇧, never opens Settings");
});

test("⌘⇧X clears bold, size and colour from the selection; links stay", { covers: ["composer.clearFormat@composer"] }, async (app) => {
  await compose(app);
  await focusBody(app);
  await app.type("plain words");
  for (let i = 0; i < 5; i++) await app.page.keyboard.press("Shift+ArrowLeft");
  await app.press("mod+b");
  await app.press("mod+shift+.");
  await cmpUntil(app, (x) => /<(b|strong)\b/.test(x.bodyHtml) && /font-size: 16px/.test(x.bodyHtml), "bold and 16px");
  await app.press("mod+shift+x");
  const c = await cmpUntil(app, (x) => !/<(b|strong)\b|font-size|font-weight/.test(ownHtml(x.bodyHtml)), "formatting cleared");
  assert.match(c.bodyText, /plain words/);
  assert.equal(c.count, 1);
});

test("Aa menu: larger, a colour, clear formatting; Esc closes the menu, not the composer", { covers: ["composer.formatMenu@composer"] }, async (app) => {
  await compose(app);
  await focusBody(app);
  await app.type("tone");
  for (let i = 0; i < 4; i++) await app.page.keyboard.press("Shift+ArrowLeft");
  const menuOpen = () => app.eval(() => !!document.querySelector("section.composer .ed-aa-menu"));
  await app.click('section.composer button[aria-label="Text format"]');
  assert.equal(await menuOpen(), true, "Aa opens the menu");
  assert.equal(await app.eval(() => document.querySelector("section.composer .ed-aa-size")?.textContent), "14", "shows the size at the selection");
  await app.click('section.composer .ed-aa-menu button[aria-label="Larger"]');
  await cmpUntil(app, (x) => sizeSpan(16, "tone").test(x.bodyHtml), "Larger: 16px");
  assert.equal(await app.eval(() => document.querySelector("section.composer .ed-aa-size")?.textContent), "16");
  await app.click('section.composer .ed-aa-menu button[aria-label="Blue text"]');
  await cmpUntil(app, (x) => /color: rgb\(26, 115, 232\)/.test(x.bodyHtml), "blue");
  assert.equal(await menuOpen(), false, "picking a colour closes the menu");
  await app.click('section.composer button[aria-label="Text format"]');
  await app.click('section.composer .ed-aa-menu button[aria-label="Default text"]');
  await cmpUntil(app, (x) => !/color:/.test(ownHtml(x.bodyHtml)), "default colour: no colour");
  await app.click('section.composer button[aria-label="Text format"]');
  await app.click("section.composer .ed-aa-clear");
  await cmpUntil(app, (x) => !/font-size|color:/.test(ownHtml(x.bodyHtml)), "cleared");
  await app.click('section.composer button[aria-label="Text format"]');
  assert.equal(await menuOpen(), true);
  await app.press("escape");
  let c = await cmp(app);
  assert.equal(await menuOpen(), false, "Esc closed the menu");
  assert.equal(c?.count, 1, "the composer is still open");
  assert.equal(c.focus, "body");
  await app.press("escape");
  await cmpUntil(app, (x) => x === null, "the next Esc closes the composer");
});

test("Paste from Google Docs / Word: <div> lines, bold kept, fonts / sizes / colours / margins dropped", async (app) => {
  await compose(app);
  await focusBody(app);
  await app.eval(() => {
    const docs =
      '<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-1"><p dir="ltr" style="line-height:1.38;margin-top:12pt;margin-bottom:12pt;"><span style="font-size:11pt;font-family:Calibri;color:#ff0000;font-weight:400;">Hi team,</span></p><br><p dir="ltr" style="margin-top:0pt;margin-bottom:0pt;"><span style="font-size:11pt;font-family:Calibri;font-weight:700;">Bold point</span><span style="font-size:11pt;font-style:italic;"> and more</span></p><h1 style="font-size:26pt">Heading</h1><p class="MsoNormal"><o:p>&nbsp;</o:p></p></b>';
    const body = document.querySelector("section.composer .ed-body");
    const ev = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "clipboardData", { value: { files: [], getData: (t) => (t === "text/html" ? docs : "Hi team,") } });
    body.dispatchEvent(ev);
  });
  const c = await cmpUntil(app, (x) => /Heading/.test(x.bodyHtml), "pasted");
  const own = ownHtml(c.bodyHtml);
  assert.ok(!/<p[\s>]/.test(own), `no <p>: ${own}`);
  assert.ok(!/Calibri|font-family|font-size|color|margin|line-height|docs-internal/i.test(own), `no foreign styling: ${own}`);
  assert.match(own, /<b>Bold point<\/b>/, "bold kept as <b>");
  assert.match(own, /<i> and more<\/i>/, "italic kept as <i>");
  assert.ok(!/<b>Hi team/.test(own), "Docs' outer <b style=font-weight:normal> is not bold");
  assert.match(own, /<b>Heading<\/b>/, "heading → a bold line");
});

const NO_MARKER = /xxx-large|size="7"|#010203|rgb\(1, 2, 3\)/;
const aaMenuOpen = (app) => app.eval(() => !!document.querySelector("section.composer .ed-aa-menu"));

test("Default colour at the caret: what is typed next has no colour at all (no marker)", { covers: ["composer.formatMenu@composer"] }, async (app) => {
  await compose(app);
  await focusBody(app);
  await app.type("abc def");
  for (let i = 0; i < 3; i++) await app.page.keyboard.press("Shift+ArrowLeft");
  await app.click('section.composer button[aria-label="Text format"]');
  await app.click('section.composer .ed-aa-menu button[aria-label="Red text"]');
  await cmpUntil(app, (x) => /color: rgb\(217, 48, 37\)/.test(x.bodyHtml), "red");
  await app.page.keyboard.press("ArrowRight");
  await app.press("enter");
  await app.click('section.composer button[aria-label="Text format"]');
  await app.click('section.composer .ed-aa-menu button[aria-label="Default text"]');
  await app.type("back to default");
  const c = await cmpUntil(app, (x) => /back to default/.test(x.bodyHtml), "typed");
  const own = ownHtml(c.bodyHtml);
  assert.ok(!NO_MARKER.test(own), `no marker colour: ${own}`);
  const line = own.slice(own.lastIndexOf("<div>"));
  assert.ok(!/color/.test(line), `the new line has no colour: ${line}`);
});

test("⌘⇧X after a size step at the caret: what is typed next is the message size", { covers: ["composer.clearFormat@composer"] }, async (app) => {
  await compose(app);
  await focusBody(app);
  await app.type("abc ");
  await app.press("mod+shift+.");
  await app.press("mod+shift+x");
  await app.type("typed");
  const c = await cmpUntil(app, (x) => /typed/.test(x.bodyHtml), "typed");
  const own = ownHtml(c.bodyHtml);
  assert.ok(!NO_MARKER.test(own) && !/font-size/.test(own), `no size: ${own}`);
  const px = await app.eval(() => {
    const w = document.createTreeWalker(document.querySelector("section.composer .ed-body"), NodeFilter.SHOW_TEXT);
    for (let t = w.nextNode(); t; t = w.nextNode()) if (/typed/.test(t.textContent)) return getComputedStyle(t.parentElement).fontSize;
    return null;
  });
  assert.equal(px, "14px");
});

test("A size chosen at the caret and not typed is forgotten when the caret moves (Aa shows the real size)", { covers: ["composer.fontSize@composer"] }, async (app) => {
  await compose(app);
  await focusBody(app);
  await app.type("one two");
  await app.press("mod+shift+.");
  await app.page.keyboard.press("ArrowLeft");
  await app.page.keyboard.press("ArrowLeft");
  await app.type("X");
  const c = await cmpUntil(app, (x) => /twXo|tXwo/.test(x.bodyText), "typed X");
  assert.ok(!/font-size|xxx-large|size="7"/.test(ownHtml(c.bodyHtml)), `X is 14px: ${ownHtml(c.bodyHtml)}`);
  await app.click('section.composer button[aria-label="Text format"]');
  assert.equal(await app.eval(() => document.querySelector("section.composer .ed-aa-size")?.textContent), "14", "Aa shows the caret's real size");
  await app.press("escape");
});

test("⌘A then ⌘⇧X clears the user's text and leaves the signature byte for byte", { covers: ["composer.clearFormat@composer"] }, async (app) => {
  await compose(app);
  const sig = await app.eval(() => {
    const body = document.querySelector("section.composer .ed-body");
    let w = body.querySelector("[data-peregrine-signature]");
    if (!w) {
      w = document.createElement("div");
      w.setAttribute("data-peregrine-signature", "me@example.com");
      body.append(w);
    }
    w.innerHTML = '<table style="font-family:Geist,Arial,sans-serif"><tbody><tr><td style="font-size:15px"><b>Best</b> Regards,</td></tr></tbody></table>';
    return w.innerHTML;
  });
  await focusBody(app);
  await app.type("mine");
  for (let i = 0; i < 4; i++) await app.page.keyboard.press("Shift+ArrowLeft");
  await app.press("mod+b");
  await cmpUntil(app, (x) => /<(b|strong)>mine/.test(x.bodyHtml), "bold");
  await app.press("mod+a");
  await app.press("mod+shift+x");
  const c = await cmpUntil(app, (x) => /mine/.test(x.bodyHtml) && !/<(b|strong)\b|font-weight/.test(ownHtml(x.bodyHtml)), "own text cleared");
  const now = await app.eval(() => document.querySelector("section.composer .ed-body [data-peregrine-signature]")?.innerHTML);
  assert.equal(now, sig, "the signature is unchanged");
  assert.equal(c.count, 1);
});

test("Aa menu opened with focus in To: Esc closes the menu, not the composer", { covers: ["composer.formatMenu@composer"] }, async (app) => {
  await compose(app);
  await app.click('section.composer button[aria-label="Text format"]');
  assert.equal(await aaMenuOpen(app), true, "Aa opens the menu");
  await app.press("escape");
  const c = await cmp(app);
  assert.equal(await aaMenuOpen(app), false, "Esc closed the menu");
  assert.equal(c?.count, 1, "the composer is still open");
  assert.equal(c.focus, "to", "focus stays in To");
});

test("Paste of web / ChatGPT / Word paragraphs keeps an empty line between them; Outlook's margin-0 lines do not get one", async (app) => {
  await compose(app);
  await focusBody(app);
  const paste = (html) =>
    app.eval((h) => {
      const body = document.querySelector("section.composer .ed-body");
      const ev = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "clipboardData", { value: { files: [], getData: (t) => (t === "text/html" ? h : "") } });
      body.dispatchEvent(ev);
    }, html);
  await paste("<p>First paragraph of text.</p><p>Second paragraph.</p>");
  let c = await cmpUntil(app, (x) => /Second paragraph/.test(x.bodyHtml), "pasted");
  assert.match(ownHtml(c.bodyHtml), /First paragraph of text\.<\/div><div><br><\/div><div>Second paragraph\.<\/div>/, `one empty line between: ${ownHtml(c.bodyHtml)}`);
  await paste('<style>p.MsoNormal, li.MsoNormal {margin:0in; font-size:11.0pt;}</style><p class="MsoNormal">Line one</p><p class="MsoNormal">Line two</p>');
  c = await cmpUntil(app, (x) => /Line two/.test(x.bodyHtml), "pasted Outlook");
  assert.match(ownHtml(c.bodyHtml), /Line one<\/div><div>Line two<\/div>/, `no gap between Outlook lines: ${ownHtml(c.bodyHtml)}`);
});

test("Settings signature editor: Match message font rewrites the fonts, and Undo puts them back", async (app) => {
  await app.press("mod+,");
  await app.until((s) => s.dialogs.includes("Settings"), "settings");
  await app.press("mod+2"); // Compose: the signatures are its first rows
  await app.page.click(".set-sig-row .set-row-btn");
  await app.page.waitForSelector(".set-sig-body");
  const before = '<span style="font-family: Geist, Arial; font-size: 15px; letter-spacing: 0.2px;">Best Regards,</span>';
  await app.eval((h) => {
    document.querySelector(".set-sig-body").innerHTML = h;
  }, before);
  await app.page.click(".set-sig-match");
  const after = await app.eval(() => document.querySelector(".set-sig-body").innerHTML);
  assert.match(after, /font-family: Arial, Helvetica, sans-serif/, `message font: ${after}`);
  assert.match(after, /font-size: 14px/, `message size: ${after}`);
  assert.ok(!/letter-spacing/.test(after), after);
  await app.page.click('.set-sig-undo button:has-text("Undo")');
  assert.equal(await app.eval(() => document.querySelector(".set-sig-body").innerHTML), before, "Undo restores the signature");
  assert.equal(await app.eval(() => !!document.querySelector(".set-sig-undo")), false, "the Undo note goes");
});

test("⌘\\ in the body clears bold and size like ⌘⇧X, and never toggles the sidebar", { covers: ["composer.clearFormat@composer"] }, async (app) => {
  await compose(app);
  await focusBody(app);
  await app.type("hello");
  for (let i = 0; i < 5; i++) await app.page.keyboard.press("Shift+ArrowLeft");
  const sidebar = () => app.eval(() => document.documentElement.dataset.sidebar ?? null);
  const before = await sidebar();
  await app.press("mod+shift+.");
  await cmpUntil(app, (x) => sizeSpan(16, "hello").test(x.bodyHtml), "⌘⇧> made it 16px");
  // The selection survives the step: bold applies to the same word.
  await app.press("mod+b");
  await cmpUntil(app, (x) => /<(b|strong)\b/.test(ownHtml(x.bodyHtml)), "bold on the still-selected word");
  await app.press("mod+backslash");
  const c = await cmpUntil(app, (x) => !/<(b|strong)\b|font-size|font-weight/.test(ownHtml(x.bodyHtml)) && /hello/.test(x.bodyHtml), "⌘\\ cleared bold and size");
  assert.equal(await sidebar(), before, "⌘\\ in the body left the sidebar alone");
  assert.equal(c.count, 1);
});

test("⌘⇧> twice at a bare caret steps twice: the text typed next is 18px", { covers: ["composer.fontSize@composer"] }, async (app) => {
  await compose(app);
  await focusBody(app);
  await app.type("a ");
  await app.press("mod+shift+.");
  await app.press("mod+shift+.");
  await app.type("big");
  await cmpUntil(app, (x) => sizeSpan(18, "big").test(x.bodyHtml), "second press counted from the first (18px)");
});

test("size steps and typing never touch the quoted mail's own <font size> or spans", { covers: [] }, async (app) => {
  await compose(app);
  await focusBody(app);
  await app.eval(() => {
    const body = document.querySelector("section.composer .ed-body");
    const q = document.createElement("div");
    q.setAttribute("data-peregrine-quote", "reply");
    q.innerHTML = '<blockquote><font size="3" face="Calibri">quoted line</font> <span style="font-size: 32px;">big</span></blockquote>';
    body.append(q);
  });
  await app.type("x");
  await app.press("mod+shift+.");
  await app.press("mod+shift+,");
  await app.type("y");
  const c = await cmpUntil(app, (x) => /y/.test(x.bodyHtml), "typed");
  assert.match(c.bodyHtml, /<font size="3" face="Calibri">quoted line<\/font> <span style="font-size: 32px;">big<\/span>/, c.bodyHtml);
});

test("a size step on the user's text never rewrites the quoted mail's own size 7, xxx-large or marker colour", { covers: ["composer.fontSize@composer", "composer.formatMenu@composer"] }, async (app) => {
  await compose(app);
  await focusBody(app);
  const QUOTED = '<blockquote><font size="7">LOUD</font> <span style="font-size: xxx-large;">HUGE</span> <span style="color: rgb(1, 2, 3);">ink</span></blockquote>';
  await app.eval((q) => {
    const body = document.querySelector("section.composer .ed-body");
    const d = document.createElement("div");
    d.setAttribute("data-peregrine-quote", "reply");
    d.innerHTML = q;
    body.append(d);
  }, QUOTED);
  await app.type("mine words");
  await selectText(app, "mine");
  await app.press("mod+shift+.");
  let c = await cmpUntil(app, (x) => sizeSpan(16, "mine").test(x.bodyHtml), "own text 16px");
  // Default colour on own text too (its marker colour is the quote's exact colour).
  await selectText(app, "words");
  await app.click('section.composer button[aria-label="Text format"]');
  await app.click('section.composer .ed-aa-menu button[aria-label="Default text"]');
  c = await cmp(app);
  const quote = await app.eval(() => document.querySelector("section.composer [data-peregrine-quote]").innerHTML);
  assert.equal(quote, QUOTED, "the quoted mail is byte for byte what it was");
});

test("⌘⇧> at a caret inside the quoted mail or the signature: the text typed there is 16px, and no size 7 is ever sent", { covers: ["composer.fontSize@composer"], timeout: 30_000 }, async (app) => {
  await listReady(app);
  await app.press("r");
  await cmpUntil(app, (x) => x?.title === "Reply" && x.focus === "body" && x.sig, "Reply with a signature and a quote");
  await app.type("Answers inline.");
  /** Collapsed caret after the first 3 characters of the first text in `sel`. */
  const caretIn = (sel) =>
    app.eval((q) => {
      const host = document.querySelector(`section.composer ${q}`);
      const w = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
      let t = w.nextNode();
      while (t && t.data.trim().length < 4) t = w.nextNode();
      const r = document.createRange();
      r.setStart(t, 3);
      r.collapse(true);
      document.querySelector("section.composer .ed-body").focus();
      getSelection().removeAllRanges();
      getSelection().addRange(r);
    }, sel);
  const sizeOf = (word) =>
    app.eval((wd) => {
      const b = document.querySelector("section.composer .ed-body");
      const w = document.createTreeWalker(b, NodeFilter.SHOW_TEXT);
      for (let t = w.nextNode(); t; t = w.nextNode()) if (t.data.includes(wd)) return getComputedStyle(t.parentElement).fontSize;
      return null;
    }, word);
  await caretIn("[data-peregrine-quote] blockquote");
  await app.press("mod+shift+.");
  await app.type(" INLINE");
  await cmpUntil(app, (x) => /INLINE/.test(x.bodyHtml), "typed in the quote");
  assert.equal(await sizeOf("INLINE"), "16px", "one step: 16px in the quote");
  await caretIn("[data-peregrine-signature]");
  await app.press("mod+shift+.");
  await app.type("ZZ");
  const c = await cmpUntil(app, (x) => /ZZ/.test(x.bodyHtml), "typed in the signature");
  assert.equal(await sizeOf("ZZ"), "16px", "one step: 16px in the signature");
  assert.ok(!/xxx-large|size="7"/.test(c.bodyHtml), `no size-7 marker in the body: ${c.bodyHtml}`);
  await app.press("mod+enter");
  await waitDom(app, () => !!window.__peregrineMock.lastSentBody(), "draft_send called", 6000);
  const html = await app.eval(() => window.__peregrineMock.lastSentBody());
  assert.match(html, /INLINE/);
  assert.match(html, /ZZ/);
  assert.ok(!/xxx-large|size="7"/.test(html), `no size-7 marker sent: ${html}`);
});

test("Aa menu over the AI quick bar: after Larger the bar stays aside, so a colour swatch and Clear formatting take the click", { covers: ["composer.formatMenu@composer", "aiBar.quickBar@composer"] }, async (app) => {
  await compose(app);
  await focusBody(app);
  await app.type("first line here");
  await app.press("enter");
  await app.type("second line here");
  await app.press("enter");
  await app.type("third line here");
  const quickShown = () => app.eval(() => { const q = document.querySelector(".ai-quick"); return !!q && getComputedStyle(q).visibility !== "hidden"; });
  for (const [needle, last] of [["first line here", "Red text"], ["third line here", null]]) {
    await selectText(app, needle);
    await waitQuick(app);
    await app.click('section.composer button[aria-label="Text format"]');
    await app.click('section.composer .ed-aa-menu button[aria-label="Larger"]');
    await cmpUntil(app, (x) => sizeSpan(16, needle).test(x.bodyHtml), `Larger on "${needle}"`);
    await sleep(150);
    assert.equal(await quickShown(), false, "the quick bar stays aside while the Aa menu is open");
    // Every control in the menu takes its own click (nothing on top of it).
    const covered = await app.eval(() =>
      [...document.querySelectorAll("section.composer .ed-aa-menu button")].filter((b) => {
        const r = b.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return !(hit && b.contains(hit));
      }).map((b) => b.getAttribute("aria-label") || b.textContent),
    );
    assert.deepEqual(covered, [], "no Aa control is covered");
    if (last) {
      await app.click(`section.composer .ed-aa-menu button[aria-label="${last}"]`);
      await cmpUntil(app, (x) => /color: rgb\(217, 48, 37\)/.test(x.bodyHtml), "red");
    } else {
      await app.click("section.composer .ed-aa-clear");
      await cmpUntil(app, (x) => !new RegExp(`font-size[^>]*>${needle}`).test(x.bodyHtml), "cleared");
    }
    const s = await app.state();
    assert.equal(s.aiBar, null, "no AI card opened, no AI round started");
  }
});

test("paste keeps a blank line between web paragraphs, none for Docs or blank-line sources", { covers: [] }, async (app) => {
  await compose(app);
  await focusBody(app);
  const paste = (html) =>
    app.eval((h) => {
      const body = document.querySelector("section.composer .ed-body");
      body.innerHTML = "<div><br></div>";
      body.focus();
      const s = getSelection();
      s.setBaseAndExtent(body.firstChild, 0, body.firstChild, 0);
      const ev = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "clipboardData", { value: { files: [], getData: (t) => (t === "text/html" ? h : "x") } });
      body.dispatchEvent(ev);
      return body.innerHTML;
    }, html);
  const lines = (h) => h.replace(/<br>/g, "").match(/<div>[^<]*<\/div>/g)?.join("") ?? h;
  let h = await paste("<p>One</p><p>Two</p><p>Three</p>");
  assert.equal(lines(h), "<div>One</div><div></div><div>Two</div><div></div><div>Three</div>", h);
  h = await paste('<p style="margin-top:0pt;margin-bottom:0pt">One</p><br><p style="margin-top:0pt;margin-bottom:0pt">Two</p>');
  assert.ok(!/<div><br><\/div><div><br><\/div>/.test(h) && /One[\s\S]*Two/.test(h), `Docs keeps its own single gap: ${h}`);
  h = await paste("<p>One</p><p>&nbsp;</p><p>Two</p><p>Three</p>");
  assert.ok(/Two<\/div><div>Three/.test(h), `blank-line source: no gaps added: ${h}`);
});

test("⌘K in the body opens the link field, never the palette; Enter applies; Esc cancels back to the body", { covers: ["composer.link@composer"] }, async (app) => {
  await compose(app);
  await focusBody(app);
  await app.type("see ");
  await app.press("mod+k");
  let c = await cmpUntil(app, (x) => x.link && x.focus === "link", "link field open and focused");
  let s = await app.state();
  assert.ok(!s.dialogs.includes("Command palette"), "⌘K in the body must not open the palette");
  await app.type("example.com");
  await app.press("enter");
  c = await cmpUntil(app, (x) => !x.link && /<a href="https:\/\/example\.com">example\.com<\/a>/.test(x.bodyHtml), "link inserted");
  assert.equal(c.focus, "body");
  await app.press("mod+k");
  await cmpUntil(app, (x) => x.link, "link field again");
  await app.type("nope.org");
  await app.press("escape");
  c = await cmpUntil(app, (x) => !x.link && x.focus === "body", "Esc cancelled back to the body");
  assert.equal(c.count, 1, "the composer is still open");
  assert.ok(!/nope\.org/.test(c.bodyHtml), "cancelled link not inserted");
  // ⌘K from To does not open the palette either
  await app.page.focus('section.composer input[aria-label="To"]');
  await app.press("mod+k");
  await sleep(250);
  s = await app.state();
  assert.ok(!s.dialogs.includes("Command palette"), "⌘K in the composer's To field must not open the palette");
});

test("Enter in Subject moves focus to the body (no send, no newline in Subject)", { covers: ["composer.subjectEnter@composer"] }, async (app) => {
  await compose(app);
  await focusSubject(app);
  await app.type("Quarterly");
  await app.press("enter");
  const c = await cmpUntil(app, (x) => x.focus === "body", "focus in the body");
  assert.equal(c.subject, "Quarterly");
  assert.equal(c.count, 1);
  assert.equal(c.problem, null, "Enter did not try to send");
});

test("List keys typed in the composer are text: E S J # G I / ? fire nothing", { covers: ["composer.listKeysBlocked@composer"] }, async (app) => {
  const before = await app.state();
  await compose(app);
  await focusBody(app);
  await app.type("esj#gi/?");
  // the sequence G I pressed as keys too
  await app.press("g i");
  await sleep(300);
  const s = await app.state();
  const c = await cmp(app);
  assert.match(c.bodyText, /esj#gi\/\?gi/, `all typed into the body (${c.bodyText})`);
  assert.equal(s.title, before.title);
  assert.deepEqual(s.dialogs, [], "no sheet / palette");
  assert.equal(s.search, null, "no search");
  assert.equal(s.chordHint, null, "no pending G");
  assert.deepEqual(s.rows.slice(0, 5).map((r) => [r.id, r.starred, r.unread]), before.rows.slice(0, 5).map((r) => [r.id, r.starred, r.unread]), "nothing archived / starred / marked");
  assert.equal(s.cursor?.id, before.cursor?.id, "J did not move the cursor");
  // and in To
  await app.page.focus('section.composer input[aria-label="To"]');
  await app.type("esj");
  const s2 = await app.state();
  assert.equal((await cmp(app)).to.text, "esj");
  assert.deepEqual(s2.rows.slice(0, 5).map((r) => r.id), before.rows.slice(0, 5).map((r) => r.id));
});

test("To autocomplete: ↓/↑ move the suggestion, Enter takes it; Tab takes it too", { covers: ["recipient.suggest@composer"] }, async (app) => {
  await compose(app);
  await app.type("larkhill");
  let c = await cmpUntil(app, (x) => x.to.sugs.length >= 2, "suggestions for larkhill");
  assert.ok(c.to.sugs[0].active);
  const second = c.to.sugs[1].email;
  await app.press("down");
  c = await cmpUntil(app, (x) => x.to.sugs[1]?.active, "↓ highlights the second");
  await app.press("down", "up");
  c = await cmpUntil(app, (x) => x.to.sugs[1]?.active, "↓↑ back on the second");
  await app.press("enter");
  c = await cmpUntil(app, (x) => x.to.chips.includes(second) && x.to.text === "", `Enter took ${second}`);
  assert.equal(c.focus, "to");
  await app.type("larkhill");
  c = await cmpUntil(app, (x) => x.to.sugs.length >= 1, "suggestions again (the chip is excluded)");
  const first = c.to.sugs[0].email;
  assert.notEqual(first, second);
  await app.press("tab");
  c = await cmpUntil(app, (x) => x.to.chips.includes(first), `Tab took ${first}`);
  assert.deepEqual(c.to.chips, [second, first]);
});

test("A typed address becomes a chip on Enter and on Tab; ⌫ in an empty field removes the last chip", { covers: ["recipient.commit@composer", "recipient.backspace@composer"] }, async (app) => {
  await compose(app);
  await addRecipient(app, "zed@nowhere.example");
  await app.type("yan@nowhere.example");
  await app.press("tab");
  let c = await cmpUntil(app, (x) => x.to.chips.includes("yan@nowhere.example"), "Tab committed the address");
  assert.notEqual(c.focus, "to", "Tab moved on");
  await app.page.focus('section.composer input[aria-label="To"]');
  await app.press("backspace");
  c = await cmpUntil(app, (x) => x.to.chips.length === 1, "⌫ removed the last chip");
  assert.deepEqual(c.to.chips, ["zed@nowhere.example"]);
  await app.press("backspace");
  c = await cmpUntil(app, (x) => x.to.chips.length === 0, "⌫ again removed the other");
  await app.press("backspace");
  c = await cmp(app);
  assert.equal(c.count, 1, "⌫ in an empty field with no chips does nothing");
});

test("Esc in To: closes suggestions, then clears the text, then closes the composer", { covers: ["recipient.escape@composer"] }, async (app) => {
  await compose(app);
  await app.type("larkhill");
  await cmpUntil(app, (x) => x.to.sugs.length > 0, "suggestions");
  await app.press("escape");
  let c = await cmpUntil(app, (x) => x.to.sugs.length === 0, "first Esc closed the suggestions");
  assert.equal(c.to.text, "larkhill", "text kept");
  assert.equal(c.count, 1);
  await app.press("escape");
  c = await cmpUntil(app, (x) => x.to.text === "", "second Esc cleared the text");
  assert.equal(c.count, 1);
  await app.press("escape");
  await app.until((x) => !x.composer, "third Esc closed the composer");
});

// ── long recipient lists (reply all to 130+ people) ──────────────────────

/** A recipient field's layout: visible chips, the "+N more" chip, its box, and the body's room. */
function rcptProbe(label) {
  const c = document.querySelector("section.composer");
  const inp = c?.querySelector(`input[aria-label="${label}"]`);
  if (!inp) return null;
  const row = inp.closest(".cf-rcpt");
  const box = inp.parentElement;
  const more = box.querySelector(".token--more");
  const wrap = c.querySelector(".ed-wrap");
  const r = wrap.getBoundingClientRect();
  const cr = c.getBoundingClientRect();
  const br = box.getBoundingClientRect();
  const texts = [...box.querySelectorAll(".token:not(.token--more) .token-text")];
  return {
    collapsed: row.classList.contains("is-collapsed"),
    chips: box.querySelectorAll(".token:not(.token--more):not(.token--pending)").length,
    // Folded: the +N chip is inside the box (not clipped off its right edge), and no chip is cut to "…".
    moreInside: more ? more.getBoundingClientRect().right <= br.right + 0.5 && more.getBoundingClientRect().left >= br.left : null,
    ellipsised: texts.filter((t) => t.scrollWidth > t.clientWidth + 1).map((t) => t.textContent),
    scrollTop: box.scrollTop,
    inputValue: inp.value,
    more: more ? { text: more.textContent, aria: more.getAttribute("aria-label") } : null,
    boxHeight: box.clientHeight,
    boxScroll: box.scrollHeight,
    lines: new Set([...box.querySelectorAll(".token")].map((t) => Math.round(t.getBoundingClientRect().top))).size,
    // The body's visible height inside the composer and the window.
    bodyVisible: Math.max(0, Math.min(r.bottom, cr.bottom, innerHeight) - Math.max(r.top, cr.top, 0)),
    focus: document.activeElement === inp ? label : document.activeElement?.classList.contains("ed-body") ? "body" : document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.tagName,
  };
}
const rcpt = (app, label) => app.eval(rcptProbe, label);
const BIG = { bigcc: "130" };

test("Reply all to 130+ people: Cc is one line + '+N more', the body keeps its room and the caret", { covers: ["compose.replyAll@thread", "recipient.expand@composer"], query: BIG }, async (app) => {
  await app.openThread();
  await app.press("enter");
  await cmpUntil(app, (x) => x?.title === "Reply all" && x.focus === "body", "Reply all composer, caret in the body");
  await app.settle(100);
  const cc = await rcpt(app, "Cc");
  assert.ok(cc, "the Cc field is shown");
  assert.ok(cc.collapsed, "Cc starts folded");
  assert.equal(cc.lines, 1, `one line of chips (${JSON.stringify(cc)})`);
  assert.ok(cc.more, "a +N more chip");
  const n = Number(/\+(\d+) more/.exec(cc.more.text)?.[1]);
  assert.ok(cc.chips >= 1 && n >= 100, `some chips and +N for the rest (${cc.chips} + ${n})`);
  assert.equal(cc.moreInside, true, "the +N chip sits inside the row, not clipped off its edge");
  assert.deepEqual(cc.ellipsised, [], "no visible chip is cut to an ellipsis");
  assert.match(cc.more.aria, new RegExp(`^${n} more recipients hidden`), "the +N chip announces the hidden count");
  assert.ok(cc.bodyVisible >= 160, `the body is visible (${cc.bodyVisible}px)`);
  assert.equal(cc.focus, "body", "caret stays in the body");
  // Typing goes into the body.
  await app.type("Thanks all");
  assert.match((await cmp(app)).bodyText, /Thanks all/);
  // N is the exact rest: expanded, the field holds exactly chips + N.
  await app.page.focus('section.composer input[aria-label="Cc"]');
  await app.settle();
  const open = await rcpt(app, "Cc");
  assert.ok(!open.collapsed);
  assert.equal(open.chips, cc.chips + n, `chips + N = every recipient (${cc.chips} + ${n} vs ${open.chips})`);
  assert.ok(open.chips >= 130, "all 130+ are there");
});

/** Reply all to 130+, then open Cc (focus); returns the expanded probe. */
async function bigCcOpen(app) {
  await app.openThread();
  await app.press("enter");
  await cmpUntil(app, (x) => x?.title === "Reply all" && x.focus === "body", "Reply all composer");
  await app.settle(60);
  await app.page.focus('section.composer input[aria-label="Cc"]');
  await app.settle();
  const cc = await rcpt(app, "Cc");
  assert.ok(!cc.collapsed && cc.boxScroll > cc.boxHeight, "Cc open and scrolling");
  return cc;
}

test("Long Cc: removing a chip with its × keeps the box where it was scrolled", { covers: ["recipient.expand@composer"], query: BIG }, async (app) => {
  const before = await bigCcOpen(app);
  await app.eval(() => {
    document.querySelector('section.composer input[aria-label="Cc"]').parentElement.scrollTop = 0;
  });
  await app.settle();
  const firstName = await app.eval(() => document.querySelector('section.composer input[aria-label="Cc"]').parentElement.querySelector(".token .token-text").textContent);
  await app.click('section.composer .cf-rcpt:has(input[aria-label="Cc"]) .token:first-child .token-x');
  const cc = await rcpt(app, "Cc");
  assert.equal(cc.chips, before.chips - 1, "one chip removed");
  assert.equal(cc.focus, "Cc", "the cursor stays in Cc");
  assert.ok(cc.scrollTop <= 2, `the box stays at the top (scrollTop ${cc.scrollTop})`);
  const next = await app.eval(() => document.querySelector('section.composer input[aria-label="Cc"]').parentElement.querySelector(".token .token-text").textContent);
  assert.notEqual(next, firstName, "the next chip is now first, under the pointer");
  // A second × right there works without re-scrolling.
  await app.click('section.composer .cf-rcpt:has(input[aria-label="Cc"]) .token:first-child .token-x');
  const cc2 = await rcpt(app, "Cc");
  assert.equal(cc2.chips, before.chips - 2);
  assert.ok(cc2.scrollTop <= 2, "still at the top");
  // Adding one (typing an address and a comma) scrolls to the end, where the cursor is.
  await app.type("new.person@example.com,");
  const cc3 = await rcpt(app, "Cc");
  assert.equal(cc3.chips, before.chips - 1, "added");
  assert.ok(cc3.boxScroll - cc3.boxHeight - cc3.scrollTop < 4, "the end (the new chip, the cursor) is in view");
});

test("Long Cc folded: clicking a visible chip opens the field with the cursor in it", { covers: ["recipient.expand@composer"], query: BIG }, async (app) => {
  await app.openThread();
  await app.press("enter");
  await cmpUntil(app, (x) => x?.title === "Reply all" && x.focus === "body", "Reply all composer");
  await app.settle(60);
  assert.ok((await rcpt(app, "Cc")).collapsed, "folded");
  await app.click('section.composer .cf-rcpt:has(input[aria-label="Cc"]) .token:first-child .token-text');
  const cc = await rcpt(app, "Cc");
  assert.equal(cc.focus, "Cc", "the cursor is in Cc (not lost)");
  assert.ok(!cc.collapsed && !cc.more, "every chip shown");
  await app.type("z");
  assert.equal((await rcpt(app, "Cc")).inputValue, "z", "typing goes into the field");
});

test("Long Cc: half-typed text keeps the field open on leaving it, readable and intact", { covers: ["recipient.expand@composer"], query: BIG }, async (app) => {
  await bigCcOpen(app);
  await app.type("zzqqxx partial name");
  await app.click("section.composer .ed-body > div:first-child");
  const cc = await rcpt(app, "Cc");
  assert.equal(cc.focus, "body", "focus moved to the body");
  assert.equal(cc.inputValue, "zzqqxx partial name", "the text is still there");
  assert.ok(!cc.collapsed && !cc.more, "the field stays open (not squeezed behind +N)");
  // Clear it: the field folds again on the next leave.
  await app.page.fill('section.composer input[aria-label="Cc"]', "");
  await app.settle();
  await app.click("section.composer .ed-body > div:first-child");
  assert.ok((await rcpt(app, "Cc")).collapsed, "with the text gone it folds");
});

test("Tab into a long Cc shows every chip in a scrolling box; Tab out folds it; ⇧Tab back in expands; ⌫ still removes the last", { covers: ["recipient.expand@composer", "recipient.backspace@composer"], query: BIG }, async (app) => {
  await app.openThread();
  await app.press("enter");
  await cmpUntil(app, (x) => x?.title === "Reply all" && x.focus === "body", "Reply all composer");
  const folded = await rcpt(app, "Cc");
  const total = folded.chips + Number(/\+(\d+) more/.exec(folded.more.text)[1]);
  await app.page.focus('section.composer input[aria-label="To"]');
  await app.settle();
  await app.press("tab");
  let cc = await rcpt(app, "Cc");
  assert.equal(cc.focus, "Cc", "Tab from To lands in Cc");
  assert.ok(!cc.collapsed && !cc.more, "Cc expanded: no +N chip");
  assert.equal(cc.chips, total, "every chip is there");
  assert.ok(cc.boxHeight <= 160, `the box is capped (~5 lines): ${cc.boxHeight}px`);
  assert.ok(cc.boxScroll > cc.boxHeight, "and scrolls inside");
  assert.ok(cc.bodyVisible >= 120, `the body keeps its room while Cc is open (${cc.bodyVisible}px)`);
  // ⌫ on the empty input removes the last chip, as before.
  await app.press("backspace");
  cc = await rcpt(app, "Cc");
  assert.equal(cc.chips, total - 1, "⌫ removed the last chip");
  await app.press("tab");
  cc = await rcpt(app, "Cc");
  assert.notEqual(cc.focus, "Cc", "Tab moved on");
  assert.ok(cc.collapsed && cc.more && cc.lines === 1, `Tab out folds Cc to one line (${JSON.stringify(cc)})`);
  assert.equal(cc.moreInside, true, "+N inside the row");
  assert.deepEqual(cc.ellipsised, [], "no chip cut to an ellipsis");
  assert.equal(cc.chips + Number(/\+(\d+) more/.exec(cc.more.text)[1]), total - 1, "+N counts what is hidden, exactly");
  await app.press("shift+tab");
  cc = await rcpt(app, "Cc");
  assert.equal(cc.focus, "Cc", "⇧Tab back into Cc");
  assert.ok(!cc.collapsed && cc.chips === total - 1, "expanded again");
  // Clicking +N (folded) expands with the cursor in the field.
  await app.press("tab");
  await app.click("section.composer .cf-rcpt .token--more");
  cc = await rcpt(app, "Cc");
  assert.equal(cc.focus, "Cc", "clicking +N puts the cursor in Cc");
  assert.ok(!cc.collapsed, "and shows every chip");
});

test("Autocomplete still works in an expanded long Cc", { covers: ["recipient.suggest@composer"], query: BIG }, async (app) => {
  await app.openThread();
  await app.press("enter");
  await cmpUntil(app, (x) => x?.title === "Reply all" && x.focus === "body", "Reply all composer");
  await app.page.focus('section.composer input[aria-label="Cc"]');
  await app.settle();
  await app.type("larkhill");
  let c = await cmpUntil(app, (x) => x.cc.sugs.length >= 1, "suggestions in Cc");
  const first = c.cc.sugs[0].email;
  await app.press("enter");
  c = await cmpUntil(app, (x) => x.cc.chips.includes(first), `Enter took ${first}`);
  const cc = await rcpt(app, "Cc");
  assert.equal(cc.focus, "Cc");
  assert.ok(cc.boxScroll - cc.boxHeight - (await app.eval(() => document.querySelector('section.composer input[aria-label="Cc"]').parentElement.scrollTop)) < 40, "the box shows its end, where the new chip and the cursor are");
});

test("Snippets: ;ty then Space and ;cal then Tab expand in the body; an unknown trigger stays", { covers: ["snippet.expand@composer"] }, async (app) => {
  await compose(app);
  await focusBody(app);
  await app.type(";ty");
  await app.press("space");
  let c = await cmpUntil(app, (x) => /I’ll take a look/.test(x.bodyText), ";ty expanded");
  assert.ok(!/;ty/.test(c.bodyText), "the trigger is replaced");
  await app.type(" ;cal");
  await app.press("tab");
  c = await cmpUntil(app, (x) => /cal\.example\/sam/.test(x.bodyText), ";cal expanded on Tab");
  assert.equal(c.focus, "body", "Tab expanding a snippet keeps focus in the body");
  await app.type(" ;nope");
  await app.press("space");
  c = await cmp(app);
  assert.match(c.bodyText, /;nope/, "an unknown trigger is left as typed");
});

// ── order-sensitive: Esc inside the composer after other nav.back owners came and went ───

test("Esc in a reply closes the composer even when the summary card was shown after the composer opened", { covers: ["composer.send@composer"] }, async (app) => {
  // Composer's nav.back is registered at mount; ⇧S (focus outside the composer) shows the
  // summary card, whose nav.back is newer. Back in the composer, Esc must still close it.
  let s = await app.openThread();
  const tid = s.thread.id;
  await app.press("r");
  await cmpUntil(app, (x) => x?.title === "Reply" && x.focus === "body", "reply open");
  await app.type("Draft");
  await app.blur();
  await app.press("shift+s");
  s = await app.until((x) => x.summary, "summary card shown");
  await focusBody(app);
  await app.press("escape");
  s = await app.until((x) => !x.composer || !x.summary, "Esc did something", 2000);
  assert.equal(s.composer, null, `Esc inside the composer must close the composer (summary ${s.summary}, composer ${JSON.stringify(s.composer)})`);
  assert.equal(s.thread?.id, tid);
});

test("Esc in the composer closes it after the shortcut sheet opened and closed over it", { covers: [] }, async (app) => {
  await compose(app);
  await app.type("x@y.example");
  await app.blur();
  await app.press("?");
  await app.until((x) => x.dialogs.includes("Keyboard shortcuts"), "sheet open");
  await app.press("escape");
  let s = await app.until((x) => !x.dialogs.length, "sheet closed");
  assert.ok(s.composer, "Esc on the sheet left the composer open");
  await focusBody(app);
  await app.press("escape");
  s = await app.until((x) => !x.composer, "Esc in the composer closed it", 2000);
});

test("Composer commands keep working when the AI status loads while the composer is open", { covers: ["composer.remind@composer", "composer.from@composer", "composer.send@composer"], query: { aistatusdelay: "1500" } }, async (app) => {
  const t0 = Date.now();
  await app.openThread();
  await app.press("enter");
  await cmpUntil(app, (x) => x?.title === "Reply all" && x.focus === "body" && x.to.chips.length > 0, "reply all addressed");
  await sleep(Math.max(0, 1900 - (Date.now() - t0)));
  await app.press("mod+alt+r");
  await cmpUntil(app, (x) => x.remindOpen, "⌘⌥R after AI status loaded");
  await app.press("escape");
  await cmpUntil(app, (x) => !x.remindOpen, "Remind picker closed");
  await app.press("mod+shift+f");
  await cmpUntil(app, (x) => x.switcher, "⌘⇧F after AI status loaded");
  await app.press("escape");
  await cmpUntil(app, (x) => !x.switcher, "switcher closed");
  await focusBody(app);
  await app.press("mod+enter");
  await app.until((x) => !x.composer && x.toasts.some((t) => /^Sent/.test(t)), "⌘↵ sent");
});

test("Repeated compose: R, Esc, F, Esc, C, Esc, then R again opens a fresh reply each time", { covers: ["compose.reply@thread", "compose.forward@thread", "compose.new@thread"] }, async (app) => {
  const s = await app.openThread();
  const tid = s.thread.id;
  for (const [key, title] of [["r", "Reply"], ["f", "Forward"], ["c", "New message"], ["r", "Reply"], ["enter", "Reply all"]]) {
    await app.press(key);
    const c = await cmpUntil(app, (x) => x?.title === title, `${key} → ${title}`);
    assert.equal(c.count, 1);
    // An untouched composer closes on one Esc (empty) — Forward/New focus To, still empty.
    await app.press("escape");
    const st = await app.until((x) => !x.composer, `${title} closed`);
    assert.equal(st.thread?.id, tid, "the conversation stays open");
    assert.ok(!st.toasts.some((t) => /discarded/i.test(t)), "closing an empty composer is silent");
  }
});

test("C, R, F and Enter do nothing behind the Add-account modal (list and conversation); Esc closes only the modal", { covers: ["compose.new@add-account", "compose.reply@add-account", "compose.forward@add-account", "compose.replyAll@add-account"] }, async (app) => {
  for (const inThread of [false, true]) {
    const t = inThread ? await app.openThread() : await app.state();
    await app.click(".sb-add");
    await app.until((x) => x.dialogs.includes("Add account"), "Add account open");
    // Enter (Reply all) only in the conversation: in the list it opens, which a modal also blocks.
    for (const k of inThread ? ["c", "r", "f", "enter"] : ["c", "r", "f"]) {
      await app.unchanged(() => app.press(k), (x) => ({ composer: x.composer, dialogs: x.dialogs, thread: x.thread?.id ?? null }), `${k} behind Add account`);
    }
    await app.press("escape");
    const s = await app.until((x) => !x.dialogs.length, "Esc closes Add account");
    assert.equal(s.composer, null, "no composer opened");
    assert.equal(s.thread?.id ?? null, inThread ? t.thread.id : null, "the conversation (if any) stays");
  }
});

// ── the whole composer, end to end: what draft_send gets ────────────────

/** Select the first occurrence of `needle` in the body's own text (not the signature / quote). */
async function selectText(app, needle) {
  await app.eval((n) => {
    const b = document.querySelector("section.composer .ed-body");
    b.focus();
    const w = document.createTreeWalker(b, NodeFilter.SHOW_TEXT);
    for (let t = w.nextNode(); t; t = w.nextNode()) {
      if (t.parentElement.closest("[data-peregrine-signature], [data-peregrine-quote]")) continue;
      const i = t.textContent.indexOf(n);
      if (i < 0) continue;
      const r = document.createRange();
      r.setStart(t, i);
      r.setEnd(t, i + n.length);
      getSelection().removeAllRanges();
      getSelection().addRange(r);
      document.dispatchEvent(new Event("selectionchange"));
      return;
    }
    throw new Error(`no ${n}`);
  }, needle);
  await app.settle();
}

/** Caret at the end of the user's own text (before the signature). */
async function caretAtOwnEnd(app) {
  await app.eval(() => {
    const b = document.querySelector("section.composer .ed-body");
    b.focus();
    const own = [...b.children].filter((c) => !c.matches("[data-peregrine-signature], [data-peregrine-quote]") && !c.querySelector("[data-peregrine-signature]"));
    const r = document.createRange();
    r.selectNodeContents(own[own.length - 1] ?? b);
    r.collapse(false);
    getSelection().removeAllRanges();
    getSelection().addRange(r);
  });
  await app.settle();
}

/** Wait for a DOM condition (evaluated in the page). */
async function waitDom(app, fn, what, timeout = 4000) {
  const t0 = Date.now();
  for (;;) {
    if (await app.eval(fn)) return;
    if (Date.now() - t0 > timeout) throw new Error(`Timed out after ${timeout} ms waiting for: ${what}`);
    await sleep(25);
  }
}

/** The AI quick bar under a body selection is up. */
const waitQuick = (app) => waitDom(app, () => !!document.querySelector(".ai-quick") && getComputedStyle(document.querySelector(".ai-quick")).visibility !== "hidden", "quick bar shown");

test("End to end: typing, Enter / Enter Enter, AI draft + refine, quick bar, sizes, Aa colour, paste, list Tab, ⌥⌘S, discard undo; draft_send gets <div> lines with no AI wrappers or format markers", { covers: [], timeout: 60_000 }, async (app) => {
  await compose(app);
  await addRecipient(app, "ana@example.com");
  await focusBody(app);
  await app.type("Hello Ana,");
  await app.press("enter", "enter");
  await app.type("First line here");
  await app.press("enter");
  await app.type("Second line here");
  let c = await cmpUntil(app, (x) => /Second line here/.test(x.bodyHtml), "typed");
  assert.ok(!/<p[\s>]/.test(ownHtml(c.bodyHtml)), `typed lines are <div>s: ${ownHtml(c.bodyHtml)}`);

  // AI: ⌘J (whole email) → ⌘I insert at the caret → a draft; then a refine round; ⌘↵ keeps.
  await app.press("mod+j");
  await app.until((s) => s.aiBar === "prompt:email", "AI card: whole email");
  await app.press("mod+i");
  await app.until((s) => s.aiBar === "prompt:draft", "insert at cursor");
  await app.type("add a closing line");
  await app.press("enter");
  await app.until((s) => s.aiBar === "result:draft", "AI draft inserted", 10_000);
  await app.type("make it longer");
  await app.press("enter");
  await app.until((s) => s.aiBar === "streaming:draft" || s.aiBar === "result:draft", "refine round started");
  await waitDom(app, () => /Round 2 ·/.test(document.querySelector(".ai-status-line")?.textContent ?? ""), "refined (round 2)", 10_000);
  await app.press("mod+enter");
  await app.until((s) => s.aiBar === null, "kept");
  assert.equal((await cmp(app)).count, 1, "⌘↵ in the card kept, never sent");

  // Quick bar on a selection: ⌘2 lengthens it in place, ⌘↵ keeps.
  await selectText(app, "First line here");
  await waitQuick(app);
  await app.press("mod+2");
  await app.until((s) => s.aiBar === "result:selection", "quick bar round", 10_000);
  await app.press("mod+enter");
  await app.until((s) => s.aiBar === null, "kept the quick edit");

  // Sizes, bold, a colour from the Aa menu on "Hello Ana,".
  await selectText(app, "Hello Ana,");
  await app.press("mod+shift+.");
  await app.press("mod+b");
  await app.click('section.composer button[aria-label="Text format"]');
  await app.click('section.composer .ed-aa-menu button[aria-label="Blue text"]');
  c = await cmpUntil(app, (x) => /font-size: 16px/.test(x.bodyHtml) && /color: rgb\(26, 115, 232\)/.test(x.bodyHtml), "16px, bold, blue");

  // Paste from a web page at the end of the text.
  await caretAtOwnEnd(app);
  await app.press("enter");
  await app.eval(() => {
    const body = document.querySelector("section.composer .ed-body");
    const ev = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "clipboardData", { value: { files: [], getData: (t) => (t === "text/html" ? '<p style="font-family:Times">Pasted one</p><p>Pasted two</p>' : "Pasted one") } });
    body.dispatchEvent(ev);
  });
  await cmpUntil(app, (x) => /Pasted two/.test(x.bodyHtml), "pasted");

  // A list: ⌘⇧8, an item, Enter, Tab indents the next one.
  await caretAtOwnEnd(app);
  await app.press("enter");
  await app.press("mod+shift+8");
  await app.type("item one");
  await app.press("enter", "tab");
  await app.type("nested");
  c = await cmpUntil(app, (x) => /<(ul|ol)[^>]*>(?:(?!<\/ul>)[\s\S])*<(ul|ol)[^>]*>\s*<li>nested/.test(x.bodyHtml) || /<li>[^<]*<(ul|ol)/.test(x.bodyHtml), "Tab nested the item");

  // ⌥⌘S: another saved signature.
  const sigBefore = (await cmp(app)).sig;
  c = await openSig(app);
  const pick = c.sigPicker.options.find((o, i) => i > 0 && o !== c.sigPicker.checked);
  await sigMoveTo(app, pick);
  await app.press("enter");
  c = await cmpUntil(app, (x) => !x.sigPicker && x.sig && x.sig !== sigBefore, "signature swapped");

  // ⌘⇧⌫ then Z: the draft comes back whole.
  const before = c.bodyText;
  await app.press("mod+shift+backspace");
  await app.until((x) => !x.composer && x.toasts.some((t) => /Draft discarded/.test(t)), "discarded");
  await app.press("z");
  c = await cmpUntil(app, (x) => x.bodyText === before, "Z restored the draft");

  // Send: what draft_send gets.
  await focusBody(app);
  await app.press("mod+enter");
  await waitDom(app, () => !!window.__peregrineMock.lastSentBody(), "draft_send called", 6000);
  const html = await app.eval(() => window.__peregrineMock.lastSentBody());
  assert.ok(html, "draft_send got a body");
  const own = ownHtml(html);
  assert.ok(!/<p[\s>]/.test(own), `no <p> in the user's text: ${own}`);
  assert.ok(!/data-pg-ai|pg-ai-live|pg-ai-region|data-pg-ai-mark/.test(html), `no AI wrappers or markers: ${html}`);
  assert.ok(!/xxx-large|rgb\(1, 2, 3\)|#010203|size="7"/.test(html), `no format markers: ${html}`);
  assert.match(own, /<div><br><\/div>/, "a blank line is <div><br></div>");
  assert.match(own, /font-size: 16px/, "the size survived");
  assert.match(own, /Pasted one[\s\S]*<div><br><\/div>[\s\S]*Pasted two/, "the web paste kept its paragraph gap");
  assert.ok(!/Times/.test(own), "the pasted font went");
  assert.match(html, /data-peregrine-signature/, "the signature is there");
  // For the Rust side (body_format golden check), the run prints the body once.
  if (process.env.PG_DUMP_SENT) console.log(`SENT_BODY ${JSON.stringify(html)}`);
});
