// Compose group, typing safety: keys typed while writing must never send, discard, re-address
// or triage something the owner did not mean to. The late-send prompt never steals the keyboard
// (⌘↵ sends, after an arming delay, never on a repeat), ⌘↵ after editing a scheduled send never
// sends the next one, confirmations need a fresh press, Tab stays in the body, a complete typed
// address beats a lookalike suggestion, ⌘⇧⌫ can be undone, and closing a composer popover or
// clicking its chrome keeps focus in the composer.

import { test, assert } from "../lib/harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── probes ──────────────────────────────────────────────────────────────

function probe() {
  const txt = (el) => (el ? el.textContent.replace(/\s+/g, " ").trim() : null);
  const c = document.querySelector("section.composer");
  const late = document.querySelector(".modal.late[role=alertdialog]");
  const act = document.activeElement;
  let focus = "outside";
  if (c && act && c.contains(act)) {
    if (act.classList.contains("ed-body")) focus = "body";
    else if (act.id === "cmp-subject") focus = "subject";
    else if (act.tagName === "INPUT" && act.getAttribute("aria-label")) focus = act.getAttribute("aria-label").toLowerCase();
    else focus = act.tagName.toLowerCase();
  } else if (late && late.contains(act)) focus = "late";
  else if (!act || act === document.body) focus = "nowhere";
  const field = (label) => {
    const inp = c?.querySelector(`input[aria-label="${label}"]`);
    if (!inp) return null;
    return {
      chips: [...inp.parentElement.querySelectorAll(".token:not(.token--pending) .token-x")].map((b) => b.getAttribute("aria-label").replace(/^Remove /, "")),
      pending: inp.parentElement.querySelectorAll(".token--pending").length,
      text: inp.value,
      sugs: [...c.querySelectorAll(`#sug-${label} li`)].map((li) => li.querySelector(".sug-email")?.textContent ?? li.textContent),
    };
  };
  const body = c?.querySelector(".ed-body");
  return {
    composer: c ? { title: c.getAttribute("aria-label"), subject: c.querySelector("#cmp-subject")?.value ?? null, bodyText: body ? body.innerText.replace(/\s+/g, " ").trim() : "", bodyHtml: body?.innerHTML ?? "", to: field("To"), warning: txt(c.querySelector(".from-warning")), confirm: !!c.querySelector(".from-warning.is-confirm"), later: !!c.querySelector(".when--inline"), switcher: !!c.querySelector(".from-pop") } : null,
    focus,
    late: late ? { subject: txt(late.querySelector(".late-subject")), kicker: txt(late.querySelector(".late-kicker")), armed: late.hasAttribute("data-armed") } : null,
    sch: [...document.querySelectorAll(".sch-row")].map((r) => ({ subject: r.querySelector(".sch-subject")?.textContent ?? null, active: r.classList.contains("is-active"), state: (/sch-state--([\w-]+)/.exec(r.querySelector(".sch-state")?.className ?? "") ?? [])[1] ?? null, dup: !!r.querySelector(".sch-dup") })),
    calls: window.__peregrineMock?.calls?.() ?? {},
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
    if (Date.now() - t0 > timeout) throw Object.assign(new Error(`Timed out after ${timeout} ms waiting for: ${what} (${JSON.stringify({ ...s, composer: s.composer && { ...s.composer, bodyHtml: undefined } }).slice(0, 900)})`), { state: s });
    await sleep(25);
  }
}
const calls = async (app, cmd) => (await p(app)).calls[cmd] ?? 0;

/** Hold a chord: the first keydown, then `repeats` auto-repeat keydowns (repeat=true), release. */
async function hold(app, key, { mods = [], repeats = 3, gap = 70 } = {}) {
  const kb = app.page.keyboard;
  for (const m of mods) await kb.down(m);
  await kb.down(key);
  for (let i = 0; i < repeats; i++) {
    await sleep(gap);
    await kb.down(key);
  }
  await kb.up(key);
  for (const m of [...mods].reverse()) await kb.up(m);
  await app.settle();
}

async function compose(app) {
  await app.press("c");
  return pUntil(app, (s) => s.composer?.title === "New message" && s.focus === "to", "New message, focus in To");
}
async function addRecipient(app, email) {
  await app.type(email);
  await app.press("enter");
  return pUntil(app, (s) => s.composer.to.chips.includes(email) && s.composer.to.text === "", `${email} became a chip`);
}
async function focusBody(app) {
  await app.page.focus("section.composer .ed-body");
  await app.settle();
}
/** R on the open conversation (or the cursor row), focus in the body. */
async function reply(app) {
  await app.press("r");
  return pUntil(app, (s) => s.composer?.title === "Reply" && s.focus === "body", "Reply, focus in the body");
}
/** A late send arrives now (the mock's outbox:late) and the prompt is up and armed. */
async function lateArmed(app) {
  await app.eval(() => window.__peregrineMock.lateSend());
  return pUntil(app, (s) => s.late?.armed && s.late.subject === "Board pack — final numbers", "late prompt up and armed", 5000);
}
/** n held late sends kept (Esc): n rows in Scheduled. */
async function heldSends(app, n) {
  for (let i = 0; i < n; i++) {
    await app.eval(() => window.__peregrineMock.lateSend());
    await pUntil(app, (s) => s.late?.armed, `late prompt ${i + 1} armed`, 5000);
    await app.press("escape");
    await pUntil(app, (s) => !s.late, `late prompt ${i + 1} kept`);
  }
  await app.press("g o");
  await app.until((x) => x.title === "Scheduled", "Scheduled");
  const s = await pUntil(app, (x) => x.sch.length === n, `${n} rows in Scheduled`);
  // ⌘↵ rests 700 ms after the prompt was answered (answered.ts).
  await sleep(700);
  return s;
}

// ── late-send prompt ────────────────────────────────────────────────────

test("Late prompt never takes the keyboard from the composer: typing (Enter, e) goes on in the body; it asks once the draft is closed", { covers: ["latePrompt.keys@late-prompt"] }, async (app) => {
  await compose(app);
  await addRecipient(app, "someone@example.com");
  await focusBody(app);
  await app.type("Hello ");
  await app.eval(() => window.__peregrineMock.lateSend());
  await app.until((x) => x.toasts.some((t) => /scheduled send is held/i.test(t)), "a toast says a send is held");
  await app.type("there");
  await app.press("enter");
  await app.type("see you");
  await app.press("e", "enter");
  await sleep(700);
  let s = await p(app);
  assert.equal(s.late, null, "no prompt over the composer");
  assert.equal(s.focus, "body", "focus stayed in the body");
  assert.match(s.composer.bodyText, /Hello there see youe/, "every key landed in the body");
  assert.equal(s.composer.title, "New message", "E did not swap the composer for the held send");
  assert.equal(await calls(app, "outbox_send_now"), 0, "nothing sent");
  assert.equal(await calls(app, "send_undo"), 0, "the held send was not taken out of the outbox");
  // Closing the draft: now it asks (focus on the prompt), and Esc keeps it scheduled.
  await app.press("escape");
  s = await pUntil(app, (x) => !x.composer && x.late?.armed && x.focus === "late", "prompt asks once the composer is closed");
  await app.press("escape");
  await pUntil(app, (x) => !x.late, "kept");
  assert.equal(await calls(app, "outbox_send_now"), 0);
});

test("Late prompt in a field outside the composer waits too, and asks when the owner leaves the field", { covers: ["latePrompt.keys@late-prompt"] }, async (app) => {
  await app.press("/");
  await app.until((x) => x.search?.focused, "search field");
  await app.type("ab");
  await app.eval(() => window.__peregrineMock.lateSend());
  await sleep(400);
  await app.type("c");
  const s = await p(app);
  assert.equal(s.late, null, "no prompt while typing in search");
  assert.equal(await calls(app, "outbox_send_now"), 0);
  const st = await app.state();
  assert.equal(st.search?.value, "abc", "typing went on in the search field");
  await app.press("enter");
  // Enter ran the search and left the field: the prompt asks now.
  await pUntil(app, (x) => x.late && x.focus === "late", "prompt asks after leaving the field", 5000);
});

test("Late prompt: a bare Enter never sends; ⌘↵ and E do nothing until it is armed, then ⌘↵ sends; focus goes back", { covers: ["latePrompt.keys@late-prompt"] }, async (app) => {
  // Focus on a control outside any field: it must come back there.
  const back = await app.eval(() => {
    const b = [...document.querySelectorAll("nav button, aside button")].find((x) => x.offsetParent);
    b?.focus();
    return b ? b.outerHTML.slice(0, 80) : null;
  });
  await app.eval(() => window.__peregrineMock.lateSend());
  await pUntil(app, (s) => s.late && s.focus === "late", "prompt up with focus");
  await app.press("mod+enter", "e", "enter");
  let s = await p(app);
  assert.ok(s.late && !s.composer, "keys right after it appeared did nothing");
  s = await pUntil(app, (x) => x.late?.armed, "armed");
  await app.press("enter");
  await sleep(200);
  assert.ok((await p(app)).late, "a bare Enter does not answer it");
  assert.equal(await calls(app, "outbox_send_now"), 0, "nothing sent");
  await app.press("mod+enter");
  await pUntil(app, (x) => !x.late, "⌘↵ answered it");
  await app.until((x) => x.toasts.some((t) => /Sending now/.test(t)), "'Sending now'");
  assert.equal(await calls(app, "outbox_send_now"), 1);
  if (back) {
    const now = await app.eval(() => (document.activeElement ? document.activeElement.outerHTML.slice(0, 80) : null));
    assert.equal(now, back, "focus went back to where it was");
  }
});

test("Late prompt: two held sends — a double ⌘↵ or a held ⌘↵ answers only the first; the second must be read first", { covers: ["latePrompt.keys@late-prompt"] }, async (app) => {
  await app.eval(() => window.__peregrineMock.lateSend());
  await app.eval(() => window.__peregrineMock.lateSend());
  await pUntil(app, (s) => s.late?.armed && /1 of 2/.test(s.late.kicker ?? ""), "1 of 2, armed", 5000);
  await hold(app, "Enter", { mods: ["Meta"], repeats: 4 });
  await app.press("mod+enter");
  let s = await pUntil(app, (x) => x.late && !/1 of 2/.test(x.late.kicker ?? ""), "on to the second");
  assert.equal(await calls(app, "outbox_send_now"), 1, "only the first was sent");
  s = await pUntil(app, (x) => x.late?.armed, "the second arms");
  await app.press("escape");
  await pUntil(app, (x) => !x.late, "second kept");
  assert.equal(await calls(app, "outbox_send_now"), 1);
});

test("Late prompt: E (once armed) opens the held send in the composer", { covers: ["latePrompt.keys@late-prompt"] }, async (app) => {
  await lateArmed(app);
  await hold(app, "e", { repeats: 0 });
  await pUntil(app, (s) => !s.late && /Hi Priya, attached are the final numbers/.test(s.composer?.bodyText ?? ""), "composer on the held send");
  assert.equal(await calls(app, "outbox_send_now"), 0);
});

// ── Scheduled: ⌘↵ after editing a send, Enter twice, confirmations ───────

test("Scheduled: ⌘↵ held or pressed twice in a composer opened from Scheduled sends only that message, never the next row", { covers: ["scheduled.sendNow@scheduled", "composer.send@composer"] }, async (app) => {
  await heldSends(app, 2);
  await app.press("enter");
  await pUntil(app, (s) => s.composer && s.sch.length === 1, "first send open in the composer");
  await hold(app, "Enter", { mods: ["Meta"], repeats: 4, gap: 80 });
  await pUntil(app, (s) => !s.composer, "composer sent");
  await app.press("mod+enter");
  await sleep(400);
  const s = await p(app);
  assert.equal(await calls(app, "outbox_send_now"), 0, "the other scheduled send was not sent now");
  assert.ok(s.sch.some((r) => r.state === "late" || r.state === "scheduled"), `the other send still waits (${JSON.stringify(s.sch)})`);
});

test("Scheduled: Enter pressed twice while the first edit is on its way takes out only one send", { covers: ["thread.open@scheduled"], query: { latency: "40" } }, async (app) => {
  await heldSends(app, 2);
  await app.page.keyboard.press("Enter");
  await sleep(30);
  await app.page.keyboard.press("Enter");
  await pUntil(app, (s) => s.composer, "composer open");
  await sleep(500);
  const s = await p(app);
  assert.equal(await calls(app, "send_undo"), 1, "only one send left the outbox");
  assert.equal(s.sch.length, 1, "the other is still in Scheduled");
});

test("Scheduled: a held ⌘↵ on a send that may have been delivered only asks; the retry needs a fresh press", { covers: ["scheduled.sendNow@scheduled"] }, async (app) => {
  await heldSends(app, 1);
  await app.eval(() => window.__peregrineMock.unknownNextSend());
  await app.press("mod+enter");
  await pUntil(app, (s) => s.sch[0]?.state === "unknown", "the send ended unknown", 6000);
  await hold(app, "Enter", { mods: ["Meta"], repeats: 4 });
  await pUntil(app, (s) => s.sch[0].dup, "duplicate warning shown");
  await sleep(300);
  assert.equal(await calls(app, "outbox_retry"), 0, "the repeat did not confirm the retry");
  await app.press("mod+enter");
  await app.until((x) => x.toasts.some((t) => /Trying again/.test(t)), "a fresh ⌘↵ retries");
});

test("Wrong From: a held ⌘↵ shows the warning but does not send; a fresh ⌘↵ sends", { covers: ["composer.send@composer"] }, async (app) => {
  await app.openThread();
  await reply(app);
  await app.press("mod+shift+f");
  await pUntil(app, (s) => s.composer.switcher, "From switcher");
  const pick = await app.eval(() => {
    const opts = [...document.querySelectorAll(".from-pop .from-opt")];
    const cur = document.querySelector(".from-btn .from-email")?.textContent;
    return opts.findIndex((o) => o.querySelector(".from-opt-email")?.textContent !== cur) + 1;
  });
  await app.press(String(pick));
  await pUntil(app, (s) => s.composer.warning, "From warning", 4000);
  await focusBody(app);
  await app.type("ok");
  await hold(app, "Enter", { mods: ["Meta"], repeats: 4 });
  let s = await pUntil(app, (x) => x.composer?.confirm, "asks to press again");
  await sleep(300);
  s = await p(app);
  assert.ok(s.composer, "not sent by the repeat");
  await app.press("mod+enter");
  await app.until((x) => !x.composer && x.toasts.some((t) => /^Sent/.test(t)), "a fresh ⌘↵ sends");
});

// ── body Tab ────────────────────────────────────────────────────────────

test("Tab in the body never reaches Send: it types a tab stop; then Space / Enter keep typing", { covers: ["composer.bodyTab@composer"] }, async (app) => {
  await compose(app);
  await addRecipient(app, "someone@example.com");
  await focusBody(app);
  await app.type("Items:");
  await app.press("enter", "tab");
  await app.type(" first item");
  await app.press("tab", "enter");
  await app.type("x");
  await sleep(300);
  const s = await p(app);
  assert.ok(s.composer, "the composer is still open (nothing sent)");
  assert.equal(s.focus, "body");
  assert.match(s.composer.bodyText, /Items:\s+first item\s+x/);
  const st = await app.state();
  assert.ok(!st.toasts.some((t) => /^Sent/.test(t)), "no Sent toast");
});

test("Tab in a reply body then Enter does not send", { covers: ["composer.bodyTab@composer"] }, async (app) => {
  await app.openThread();
  await reply(app);
  await app.type("Thanks");
  await app.press("tab", "enter", " ");
  await sleep(300);
  const s = await p(app);
  assert.ok(s.composer && s.focus === "body", "still writing");
  assert.match(s.composer.bodyText, /Thanks/);
});

test("Tab / ⇧Tab in a list item indent and outdent it", { covers: ["composer.bodyTab@composer"] }, async (app) => {
  await compose(app);
  await addRecipient(app, "someone@example.com");
  await focusBody(app);
  await app.press("mod+shift+8");
  await app.type("one");
  await app.press("enter", "tab");
  await app.type("two");
  let s = await pUntil(app, (x) => /<(ul|ol)>.*<(ul|ol|blockquote)[^>]*>.*two/s.test(x.composer.bodyHtml), "the second item is nested");
  assert.equal(s.focus, "body");
  await app.press("shift+tab");
  s = await pUntil(app, (x) => !/<(ul|ol)>.*<(ul|ol|blockquote)[^>]*>.*two/s.test(x.composer.bodyHtml), "outdented again");
  assert.equal(s.focus, "body");
});

// ── recipients ──────────────────────────────────────────────────────────

test("To: a complete typed address beats a lookalike suggestion (Enter and Tab); ↓ then Enter still takes the suggestion", { covers: ["recipient.suggest@composer", "recipient.commit@composer"] }, async (app) => {
  await compose(app);
  await app.type("ana.haddad@northfold.or");
  await pUntil(app, (s) => s.composer.to.sugs.some((e) => /ana\.haddad@northfold\.org/.test(e)), "the .org contact is suggested");
  await app.press("enter");
  let s = await pUntil(app, (x) => x.composer.to.chips.length === 1, "a chip");
  assert.deepEqual(s.composer.to.chips, ["ana.haddad@northfold.or"], "the typed address, not the contact");
  await app.type("n@larkhill.co");
  await pUntil(app, (x) => x.composer.to.sugs.some((e) => /priya\.n@larkhill\.co/.test(e)), "priya.n suggested");
  await app.press("tab");
  s = await pUntil(app, (x) => x.composer.to.chips.length === 2, "second chip");
  assert.equal(s.composer.to.chips[1], "n@larkhill.co", "Tab committed the typed address");
  // Moving the highlight is a choice: then the suggestion wins.
  await app.page.focus("section.composer input[aria-label=To]");
  await app.type("n@larkhill.co");
  await pUntil(app, (x) => x.composer.to.sugs.some((e) => /priya\.n@larkhill\.co/.test(e)), "priya.n suggested again");
  // n@larkhill.co is already a chip, so remove it from the picture: pick explicitly.
  await app.press("down", "enter");
  s = await pUntil(app, (x) => x.composer.to.chips.length === 3, "third chip");
  assert.equal(s.composer.to.chips[2], "priya.n@larkhill.co", "↓ Enter took the suggestion");
});

test("To: Enter right after typing on past a stale suggestion commits what is typed", { covers: ["recipient.commit@composer"] }, async (app) => {
  await compose(app);
  await app.type("an");
  await pUntil(app, (s) => s.composer.to.sugs.length > 0, "suggestions for 'an'");
  await app.page.keyboard.type("dy@zzz-corp.com");
  await app.page.keyboard.press("Enter");
  const s = await pUntil(app, (x) => x.composer.to.chips.length === 1, "a chip");
  assert.deepEqual(s.composer.to.chips, ["andy@zzz-corp.com"]);
});

// ── discard undo ────────────────────────────────────────────────────────

test("⌘⇧⌫ can be undone: Z brings the draft back (recipient, subject, body); the Undo button too; nothing is deleted meanwhile", { covers: ["composer.discard@composer"] }, async (app) => {
  await compose(app);
  await addRecipient(app, "someone@example.com");
  await app.page.focus("section.composer #cmp-subject");
  await app.type("Long careful draft");
  await focusBody(app);
  await app.type("A paragraph I worked on.");
  await app.press("mod+shift+backspace");
  await app.until((x) => !x.composer && x.toasts.some((t) => /Draft discarded/.test(t)), "discarded, with a toast");
  assert.equal(await calls(app, "draft_discard"), 0, "not deleted during the undo window");
  await app.press("z");
  let s = await pUntil(app, (x) => x.composer?.subject === "Long careful draft", "Z restored the draft");
  assert.match(s.composer.bodyText, /A paragraph I worked on\./);
  assert.deepEqual(s.composer.to.chips, ["someone@example.com"]);
  // Again, with the toast's Undo button.
  await focusBody(app);
  await app.press("mod+shift+backspace");
  await app.until((x) => !x.composer && x.toasts.some((t) => /Draft discarded/.test(t)), "discarded again");
  await app.click(".toast .toast-action");
  s = await pUntil(app, (x) => x.composer?.subject === "Long careful draft", "Undo restored it");
  assert.equal(await calls(app, "draft_discard"), 0);
});

test("⌘⇧⌫: the draft is deleted once the undo window closes; a held ⌘⇧⌫ discards once", { covers: ["composer.discard@composer"], timeout: 30_000 }, async (app) => {
  await compose(app);
  await addRecipient(app, "someone@example.com");
  await focusBody(app);
  await app.type("Gone soon");
  await hold(app, "Backspace", { mods: ["Meta", "Shift"], repeats: 3 });
  await app.until((x) => !x.composer && x.toasts.some((t) => /Draft discarded/.test(t)), "discarded");
  const t0 = Date.now();
  await pUntil(app, (x) => (x.calls.draft_discard ?? 0) === 1, "deleted after the window", 12_000);
  assert.ok(Date.now() - t0 > 5000, "not before the undo window closed");
  await sleep(200);
  assert.equal(await calls(app, "draft_discard"), 1, "deleted once");
});

// ── focus stays in the composer ─────────────────────────────────────────

test("Esc from Send later or the From switcher puts focus back in the composer: the next letters are text, never list commands", { covers: ["composer.sendLater@composer", "from.switcher@composer"] }, async (app) => {
  const st = await app.openThread();
  const thread = st.thread.id;
  await reply(app);
  await app.type("Hi ");
  await app.press("mod+shift+l");
  await pUntil(app, (s) => s.composer.later, "Send later open");
  await app.press("escape");
  await pUntil(app, (s) => !s.composer.later && s.focus === "body", "back in the body");
  await app.type("e");
  await app.press("mod+shift+f");
  await pUntil(app, (s) => s.composer.switcher, "From switcher open");
  await app.press("escape");
  await pUntil(app, (s) => !s.composer.switcher && s.focus === "body", "back in the body again");
  await app.type("s#");
  const s = await p(app);
  assert.ok(/^Hi es#/.test(s.composer.bodyText), `the letters were typed: ${s.composer.bodyText.slice(0, 80)}`);
  assert.equal((await app.state()).thread?.id, thread, "the conversation was not archived or trashed");
  // From To: Esc from the switcher goes back to To.
  await app.press("escape");
  await pUntil(app, (x) => !x.composer, "reply closed");
  await app.press("escape");
  await app.until((x) => !x.thread, "list");
  await compose(app);
  await app.press("mod+shift+f");
  await pUntil(app, (x) => x.composer.switcher, "switcher");
  await app.press("escape");
  await pUntil(app, (x) => !x.composer.switcher && x.focus === "to", "back in To");
});

test("Clicking composer chrome (Later twice, Signature closed) keeps focus in the composer: typing goes on in the body", { covers: ["composer.listKeysBlocked@composer"] }, async (app) => {
  const st = await app.openThread();
  const thread = st.thread.id;
  await reply(app);
  await app.type("Hi ");
  await app.click(".composer .cmp-sig");
  await app.press("escape");
  await pUntil(app, (x) => x.focus === "body", "signature picker closed, back in the body");
  await app.type("e");
  await app.click(".composer .cmp-later");
  await pUntil(app, (s) => s.composer.later, "Later open");
  await app.click(".composer .cmp-later");
  await pUntil(app, (s) => !s.composer.later, "Later closed");
  await app.type("s");
  const s = await p(app);
  assert.equal(s.focus, "body", "focus is in the body");
  assert.match(s.composer.bodyText, /^Hi es/, "the letters were typed into the reply");
  assert.equal((await app.state()).thread?.id, thread, "no list command ran on the conversation");
});

// ── late prompt, round 2: Review, Edit with more held, Esc-Esc, Scheduled behind it ──

/** A late send while writing: the held-send toast, then a click on its Review. */
async function review(app) {
  await app.eval(() => window.__peregrineMock.lateSend());
  await app.until((x) => x.toasts.some((t) => /scheduled send is held/i.test(t)), "a toast says a send is held");
  await app.click('.toast .toast-action:has-text("Review")');
  return pUntil(app, (s) => s.late?.armed && s.focus === "late", "prompt up (Review) and armed", 5000);
}

test("Late prompt opened with Review over a reply: after Esc, typing goes on in the reply body, never to the list", { covers: ["latePrompt.keys@late-prompt"] }, async (app) => {
  const st = await app.openThread();
  const thread = st.thread.id;
  await reply(app);
  await app.type("Hi ");
  await review(app);
  await app.press("escape");
  await pUntil(app, (s) => !s.late && s.focus === "body", "prompt kept, focus back in the reply body");
  await app.type("see#");
  const s = await p(app);
  assert.match(s.composer.bodyText, /^Hi see#/, `the letters were typed into the reply: ${s.composer.bodyText.slice(0, 60)}`);
  assert.equal((await app.state()).thread?.id, thread, "no list command ran on the conversation");
  assert.equal(await calls(app, "outbox_send_now"), 0);
});

test("Late prompt opened with Review over a reply: a double ⌘↵ sends the held mail once and never the half-written reply", { covers: ["latePrompt.keys@late-prompt", "composer.send@composer"] }, async (app) => {
  const st = await app.openThread();
  const thread = st.thread.id;
  await reply(app);
  await app.type("Hi ");
  await review(app);
  const kb = app.page.keyboard;
  await kb.down("Meta");
  await kb.press("Enter");
  await sleep(120);
  await kb.press("Enter");
  await kb.up("Meta");
  await app.settle();
  await pUntil(app, (s) => !s.late && s.focus === "body", "answered, focus back in the reply");
  await sleep(300);
  assert.equal(await calls(app, "outbox_send_now"), 1, "the held mail was sent once");
  assert.equal(await calls(app, "draft_send"), 0, "the reply was not sent");
  await app.type("s#");
  const s = await p(app);
  assert.ok(s.composer, "the reply is still open");
  assert.match(s.composer.bodyText, /^Hi s#/, "letters land in the reply");
  assert.equal((await app.state()).thread?.id, thread, "nothing starred or trashed");
});

test("Late prompt opened with Review from the search field: after Esc, typing goes on in the field", { covers: ["latePrompt.keys@late-prompt"] }, async (app) => {
  await app.press("/");
  await app.until((x) => x.search?.focused, "search field");
  await app.type("ab");
  await review(app);
  await app.press("escape");
  await pUntil(app, (s) => !s.late, "kept");
  await app.type("e");
  const st = await app.state();
  assert.equal(st.search?.value, "abe", "the letter was typed into search");
  assert.ok(!st.toasts.some((t) => /Archived/.test(t)), "nothing archived");
});

test("Late prompt: E on '1 of 2' opens the composer; the second held send waits behind it (no prompt over the composer) and asks once it closes", { covers: ["latePrompt.keys@late-prompt"] }, async (app) => {
  await app.eval(() => window.__peregrineMock.lateSend());
  await app.eval(() => window.__peregrineMock.lateSend());
  await pUntil(app, (s) => s.late?.armed && /1 of 2/.test(s.late.kicker ?? ""), "1 of 2, armed", 5000);
  await app.press("e");
  await pUntil(app, (s) => s.composer && /Hi Priya, attached are the final numbers/.test(s.composer.bodyText), "composer on the first held send");
  await sleep(900);
  let s = await p(app);
  assert.equal(s.late, null, "no prompt over the composer the Edit opened");
  assert.ok(s.focus !== "late" && s.focus !== "nowhere", `focus in the composer (${s.focus})`);
  assert.ok((await app.state()).toasts.some((t) => /scheduled send is held/i.test(t)), "a toast says another send is held");
  assert.equal(await calls(app, "outbox_send_now"), 0);
  // ⌘↵ here is the composer's own Send (the owner sees the composer, not a prompt).
  await app.press("escape", "escape");
  s = await pUntil(app, (x) => !x.composer && x.late && x.focus === "late", "the second held send asks once the composer is closed", 5000);
  assert.equal(await calls(app, "draft_send"), 0, "nothing sent");
});

test("Late prompt: an Esc-Esc (close the reply, then the conversation) never answers a prompt that appeared in between", { covers: ["latePrompt.keys@late-prompt"] }, async (app) => {
  await app.openThread();
  await reply(app);
  await app.type("Hi");
  await app.eval(() => window.__peregrineMock.lateSend());
  await app.until((x) => x.toasts.some((t) => /scheduled send is held/i.test(t)), "held toast");
  await app.press("escape");
  await sleep(350);
  await app.press("escape");
  await sleep(700);
  const s = await p(app);
  assert.ok(s.late, "the prompt is still asking");
  assert.equal(await calls(app, "outbox_send_now"), 0);
  await pUntil(app, (x) => x.late?.armed, "armed");
  await app.press("escape");
  await pUntil(app, (x) => !x.late, "kept on a deliberate Esc");
});

test("Late prompt over Scheduled: a double ⌘↵ sends the prompted send only, never the cursor row behind it", { covers: ["latePrompt.keys@late-prompt", "scheduled.sendNow@scheduled"] }, async (app) => {
  await heldSends(app, 2);
  await app.eval(() => window.__peregrineMock.lateSend());
  await pUntil(app, (s) => s.late?.armed, "third held send asks, armed", 5000);
  const kb = app.page.keyboard;
  await kb.down("Meta");
  await kb.press("Enter");
  await sleep(60);
  await kb.press("Enter");
  await kb.up("Meta");
  await app.settle();
  await pUntil(app, (s) => !s.late, "answered");
  await sleep(500);
  assert.equal(await calls(app, "outbox_send_now"), 1, "only the prompted send was sent now");
});

// ── discard undo survives typing on ──────────────────────────────────────

test("⌘⇧⌫ then typing on (E archives a row): the discard toast stays; Z undoes the archive, Z again brings the draft back", { covers: ["composer.discard@composer", "triage.undo@list"] }, async (app) => {
  await compose(app);
  await addRecipient(app, "someone@example.com");
  await app.page.focus("section.composer #cmp-subject");
  await app.type("Long careful draft");
  await focusBody(app);
  await app.type("A paragraph.");
  await app.press("mod+shift+backspace");
  await app.until((x) => !x.composer && x.toasts.some((t) => /Draft discarded/.test(t)), "discarded");
  const top = (await app.state()).rows[0].id;
  await app.press("e");
  await app.until((x) => x.rows[0].id !== top, "E archived the top row");
  assert.ok((await app.state()).toasts.some((t) => /Draft discarded/.test(t)), "the discard toast is still there");
  await app.press("z");
  await app.until((x) => x.rows[0].id === top, "Z put the row back");
  assert.equal((await p(app)).composer, null, "the first Z undid the archive, not the discard");
  await app.press("z");
  const s = await pUntil(app, (x) => x.composer?.subject === "Long careful draft", "the second Z brought the draft back");
  assert.match(s.composer.bodyText, /A paragraph\./);
  assert.equal(await calls(app, "draft_discard"), 0, "never deleted");
});

// ── footer controls from the keyboard ───────────────────────────────────

test("⌥Tab from the body reaches the footer (never either Send half): Tab steps to Attach, Tab past the end is back in the body; ⌘⇧↵ from the body sends without marking done", { covers: ["composer.footerKeys@composer", "composer.sendAlt@composer"] }, async (app) => {
  const st = await app.openThread();
  const tid = st.thread.id;
  await reply(app);
  await app.type("Thanks");
  const where = () => app.eval(() => {
    const a = document.activeElement;
    return a?.classList.contains("ed-body") ? "body" : a ? `${a.tagName.toLowerCase()}.${a.className || a.getAttribute("type") || ""}` : "nowhere";
  });
  await app.press("alt+tab");
  const seen = [await where()];
  for (let i = 0; i < 12 && seen[seen.length - 1] !== "body"; i++) {
    await app.press("tab");
    seen.push(await where());
  }
  assert.match(seen[0], /cmp-later/, `⌥Tab lands on Later (${seen.join(" → ")})`);
  assert.ok(!seen.some((x) => /cmp-send/.test(x)), `neither Send half is a stop (${seen.join(" → ")})`);
  assert.ok(!(await app.eval(() => !!document.querySelector(".cmp-done"))), "no Mark done checkbox any more");
  assert.ok(seen.some((x) => /cmp-icon/.test(x)), "Attach is a stop");
  assert.equal(seen[seen.length - 1], "body", "Tab past the end goes back to the body");
  // ⇧Tab from Later goes back to the body.
  await app.press("alt+tab");
  await app.press("shift+tab");
  assert.equal(await where(), "body", "⇧Tab from the first stop is back in the body");
  await app.type("!");
  const s = await p(app);
  assert.ok(s.composer, "nothing sent");
  assert.match(s.composer.bodyText, /Thanks!/, "typing goes on at the caret");
  // ⌘⇧↵ from the body: sent, and the conversation stays on screen (not marked done).
  await app.press("mod+shift+enter");
  const after = await app.until((x) => !x.composer && x.toasts.some((t) => t === "Sent"), "sent with ⌘⇧↵", 8000);
  assert.equal(after.thread?.id, tid, "still on the conversation");
});

// ── Scheduled lists only mail you scheduled ─────────────────────────────

const outbox = (app) => app.eval(() => window.__peregrineMock.outbox());

test("Scheduled (G O) never lists an ordinary ⌘↵ send, in its undo window or once sent", { covers: ["go.scheduled@list"], init: (v) => localStorage.setItem("pg.mock.settings", JSON.stringify({ values: v })), initArg: { undoSendSeconds: 3 }, timeout: 30_000 }, async (app) => {
  await app.press("c");
  await pUntil(app, (x) => x.composer && x.focus === "to", "composer");
  await app.type("oskar@larkhill.co");
  await app.press("enter");
  await app.page.focus("section.composer .ed-body");
  await app.type("Plain send");
  await app.press("mod+enter");
  await app.until((x) => !x.composer && x.toasts.some((t) => t === "Sent"), "sent");
  // Inside the undo window: not in Scheduled.
  await app.press("g o");
  await app.until((x) => x.title === "Scheduled", "Scheduled");
  await app.page.waitForSelector(".main-body .empty-title", { timeout: 8000 });
  assert.equal(await app.eval(() => document.querySelector(".main-body .empty-title")?.textContent), "Nothing scheduled.", "empty while the send is held");
  assert.equal((await p(app)).sch.length, 0, "no row while held");
  // Once it has gone: still not listed.
  const end = Date.now() + 15_000;
  for (;;) {
    const o = await outbox(app);
    if (o.length && o.every((x) => x.state === "sent")) break;
    if (Date.now() > end) throw new Error(`timed out waiting for the send to go out (${JSON.stringify(o.map((x) => x.state))})`);
    await sleep(100);
  }
  assert.ok((await outbox(app)).every((x) => x.state === "sent" && x.scheduledFor === null), "the send went out, with no schedule");
  await app.press("g i");
  await app.until((x) => x.title === "Inbox", "Inbox");
  await app.press("g o");
  await app.page.waitForSelector(".main-body .empty-title", { timeout: 8000 });
  assert.equal((await p(app)).sch.length, 0, "no row once sent");
  assert.equal((await app.state()).title, "Scheduled");
});

test("Scheduled (G O) lists a Send later row, and a failed plain send under Needs you", { covers: ["go.scheduled@list"], init: (v) => localStorage.setItem("pg.mock.settings", JSON.stringify({ values: v })), initArg: { undoSendSeconds: 1 }, timeout: 30_000 }, async (app) => {
  // A Send later.
  await app.press("c");
  await pUntil(app, (x) => x.composer && x.focus === "to", "composer");
  await app.type("priya.n@larkhill.co");
  await app.press("enter");
  await app.page.focus("section.composer #cmp-subject");
  await app.type("Later one");
  await app.press("mod+shift+l");
  await pUntil(app, (x) => x.composer?.later, "Send later picker");
  await app.press("mod+1");
  await app.until((x) => !x.composer && x.toasts.some((t) => /^Scheduled for/.test(t)), "scheduled");
  // A plain send that fails after its window.
  await app.eval(() => window.__peregrineMock.failNextSend());
  await app.press("c");
  await pUntil(app, (x) => x.composer && x.focus === "to", "composer");
  await app.type("oskar@larkhill.co");
  await app.press("enter");
  await app.page.focus("section.composer #cmp-subject");
  await app.type("Plain fails");
  await app.press("mod+enter");
  await app.until((x) => !x.composer && x.toasts.some((t) => t === "Couldn’t send your message"), "the failure is reported", 10_000);
  await app.press("g o");
  const s = await pUntil(app, (x) => x.sch.length === 2, "two rows in Scheduled", 8000);
  assert.deepEqual(s.sch.map((r) => r.subject).sort(), ["Later one", "Plain fails"]);
  const heads = await app.eval(() => [...document.querySelectorAll(".sch-bucket")].map((h) => h.textContent.trim()));
  assert.deepEqual(heads, ["Needs you", "Scheduled"], "the failure needs you; the Send later waits");
});
