// ⌘F: find in the open conversation (src/features/thread/FindBar.tsx, findDom.ts).
//
// Fixture: ?findthread=1 puts a long, read conversation on top of the Inbox
// (src/features/thread/mockFind.ts): 24 messages, only the newest open. "kestrel" is in three
// collapsed messages (m0, m6, and m12 split across <b>), in the newest message's folded quoted
// text, and in m15's hidden preheader (never counted): 4 matches. "creme" / "cafe" are in m3
// (accented), "बैठक" in m10.
//
// Highlights are checked as the engine holds them: the CSS highlight registries of the page and
// of every message frame (`pg-find`, `pg-find-current`), read from the parent like the app does.

import { test, assert } from "../lib/harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FIND = { findthread: "1" };

/** The find bar, the highlights in every registry, which messages are open, where the current match is. */
function findProbe() {
  const article = document.querySelector("article.tv[data-thread-id]");
  const bar = article?.querySelector(".tv-find");
  const input = bar?.querySelector("input");
  const frames = article ? [...article.querySelectorAll(".tv-msgs:not(.tv-prerender) .msg-body iframe")] : [];
  let all = 0;
  let cur = 0;
  let curText = null;
  let curVisible = false;
  for (const f of [null, ...frames]) {
    let reg;
    try {
      reg = (f ? f.contentWindow : window).CSS?.highlights;
    } catch {
      continue;
    }
    if (!reg) continue;
    all += reg.get("pg-find")?.size ?? 0;
    const c = reg.get("pg-find-current");
    if (!c?.size) continue;
    cur += c.size;
    for (const r of c) {
      curText = r.toString();
      const b = r.getBoundingClientRect();
      const off = f ? f.getBoundingClientRect().top : 0;
      const sr = article.getBoundingClientRect();
      curVisible = b.height > 0 && b.top + off >= sr.top && b.bottom + off <= sr.bottom;
    }
  }
  const lis = article ? [...article.querySelectorAll(".tv-msgs:not(.tv-prerender) > li[data-mid]")] : [];
  return {
    thread: article?.getAttribute("data-thread-id") ?? null,
    open: !!bar,
    value: input?.value ?? null,
    focused: !!input && document.activeElement === input,
    selected: input && document.activeElement === input ? [input.selectionStart, input.selectionEnd] : null,
    count: bar?.querySelector(".tv-find-count")?.textContent.trim() ?? null,
    all,
    cur,
    curText,
    curVisible,
    openMsgs: lis.filter((li) => li.classList.contains("msg--open")).map((li) => li.getAttribute("data-mid").split(":").pop()),
    unfolded: article ? article.querySelectorAll(".quoted-toggle[aria-expanded=true]").length : 0,
    active: document.activeElement?.tagName ?? null,
  };
}
const fstate = (app) => app.eval(findProbe);
async function funtil(app, pred, what, timeout = 4000) {
  const t0 = Date.now();
  for (;;) {
    const s = await fstate(app);
    if (pred(s)) return s;
    if (Date.now() - t0 > timeout) throw Object.assign(new Error(`Timed out waiting for: ${what}`), { state: s });
    await sleep(25);
  }
}

/** Open the fixture conversation (row 0 of the Inbox). */
async function openFixture(app) {
  const s = await app.state();
  assert.ok(s.rows[0]?.id?.startsWith("find-long-"), `the find fixture is row 0 (got ${s.rows[0]?.id})`);
  await app.openThread();
  await app.page.waitForSelector("article.tv .tv-msgs .msg--open iframe", { timeout: 4000 });
  await funtil(app, (f) => f.openMsgs.join() === "m23", "only the newest message open");
  return s.rows[0].id;
}
async function openFind(app) {
  await app.press("mod+f");
  return funtil(app, (f) => f.open && f.focused, "find bar open, field focused");
}

test("⌘F in a conversation: finds in collapsed and quoted text; ↵ expands, unfolds and wraps; Esc clears and J works", { query: FIND, covers: ["thread.find@thread", "findBar.keys@find"] }, async (app) => {
  const id = await openFixture(app);
  await openFind(app);
  await app.type("kestrel");
  // Four matches: three collapsed messages and the folded quote; the hidden preheader isn't one.
  // Nothing is on screen yet, so the first match is current but not revealed (typing never
  // expands or unfolds).
  let f = await funtil(app, (x) => x.count === "1 of 4", "1 of 4");
  assert.deepEqual(f.openMsgs, ["m23"], "typing expanded nothing");
  assert.equal(f.unfolded, 0, "typing unfolded nothing");
  assert.equal(f.all, 1, "the quoted match (in the open frame) is highlighted");

  await app.press("enter");
  f = await funtil(app, (x) => x.openMsgs.includes("m0") && x.curText === "Kestrel" && x.curVisible, "↵ expands m0 and shows its match");
  assert.equal(f.count, "1 of 4");
  assert.equal(f.cur, 1);
  await app.press("enter");
  f = await funtil(app, (x) => x.count === "2 of 4" && x.openMsgs.includes("m6") && x.curText === "kestrel" && x.curVisible, "2 of 4 in m6");
  await app.press("enter");
  f = await funtil(app, (x) => x.count === "3 of 4" && x.openMsgs.includes("m12") && x.curText === "Kestrel" && x.curVisible, "3 of 4 across <b>Kes</b>trel in m12");
  await app.press("enter");
  f = await funtil(app, (x) => x.count === "4 of 4" && x.unfolded === 1 && x.curText === "kestrel" && x.curVisible, "4 of 4 in the unfolded quote");
  assert.equal(f.all + f.cur, 4, "every match highlighted once the messages are open");
  assert.ok(f.focused, "focus stays in the field");
  await app.press("enter");
  await funtil(app, (x) => x.count === "1 of 4" && x.curText === "Kestrel" && x.curVisible, "↵ wraps to the first");
  await app.press("shift+enter");
  await funtil(app, (x) => x.count === "4 of 4" && x.curVisible, "⇧↵ wraps back to the last");

  await app.press("escape");
  f = await funtil(app, (x) => !x.open, "Esc closes the bar");
  assert.equal(f.all + f.cur, 0, "every highlight cleared");
  assert.notEqual(f.active, "INPUT");
  const s = await app.state();
  assert.equal(s.thread?.id, id, "the conversation stays open");
  await app.press("j");
  await app.until((x) => x.thread && x.thread.id !== id, "J opens the next conversation at once");
});

test("⌘G / ⇧⌘G step from the field and from the conversation; Esc there closes the bar first; J closes it", { query: FIND, covers: ["find.next@find", "find.prev@find", "nav.back@find", "thread.find@find"] }, async (app) => {
  const id = await openFixture(app);
  await openFind(app);
  await app.type("kestrel");
  await funtil(app, (x) => x.count === "1 of 4", "1 of 4");
  await app.press("mod+g"); // reveals the first
  await funtil(app, (x) => x.count === "1 of 4" && x.openMsgs.includes("m0") && x.curVisible, "⌘G reveals the first match");
  await app.press("mod+g");
  await funtil(app, (x) => x.count === "2 of 4" && x.curVisible, "⌘G: 2 of 4");
  await app.press("mod+shift+g");
  await funtil(app, (x) => x.count === "1 of 4" && x.curVisible, "⇧⌘G: 1 of 4");
  await app.press("mod+shift+g");
  await funtil(app, (x) => x.count === "4 of 4" && x.unfolded === 1 && x.curVisible, "⇧⌘G wraps to the quote");
  // Focus back in the conversation (a click into a message hands focus to its wrapper).
  await app.blur();
  await app.press("mod+g");
  await funtil(app, (x) => x.count === "1 of 4" && !x.focused, "⌘G from the conversation steps on");
  await app.press("mod+shift+g");
  await funtil(app, (x) => x.count === "4 of 4", "⇧⌘G from the conversation");
  // ⌘F again: back in the field, its text selected.
  await app.press("mod+f");
  let f = await funtil(app, (x) => x.focused, "⌘F refocuses the field");
  assert.deepEqual(f.selected, [0, 7], "the typed text is selected");
  assert.equal(f.count, "4 of 4", "the search stays");
  await app.blur();
  await app.press("escape");
  f = await funtil(app, (x) => !x.open, "Esc outside the field closes the bar");
  assert.equal(f.all + f.cur, 0);
  assert.equal((await app.state()).thread?.id, id, "the conversation stays open");
  await app.press("escape");
  await app.until((x) => !x.thread, "the next Esc closes the conversation");
  // J with the bar open: the bar closes with the conversation it searched.
  await app.press("enter");
  await app.until((x) => x.thread?.id === id, "reopened");
  await openFind(app);
  await app.type("kestrel");
  await funtil(app, (x) => x.count === "1 of 4", "1 of 4");
  await app.blur();
  await app.press("j");
  await app.until((x) => x.thread && x.thread.id !== id, "J opens the next conversation");
  f = await funtil(app, (x) => !x.open, "the bar is gone");
  assert.equal(f.all + f.cur, 0, "no highlight left behind");
});

test("⌘F reopens with the last search selected and highlighted again", { query: FIND, covers: ["thread.find@thread"] }, async (app) => {
  await openFixture(app);
  await openFind(app);
  await app.type("kestrel");
  await funtil(app, (x) => x.count === "1 of 4", "1 of 4");
  await app.press("escape");
  await funtil(app, (x) => !x.open && x.all === 0, "closed, cleared");
  const f = await openFind(app);
  assert.equal(f.value, "kestrel");
  assert.deepEqual(f.selected, [0, 7], "the last search is selected (typing replaces it)");
  await funtil(app, (x) => x.count === "1 of 4" && x.all === 1, "found again on open");
  await app.type("nothing-like-this");
  await funtil(app, (x) => x.count === "No matches" && x.all + x.cur === 0, "No matches, no highlights");
});

/** The conversation's scroll position, and where a message's top is on screen. */
const scrollState = (app, mid = "m23") =>
  app.eval((m) => {
    const a = document.querySelector("article.tv[data-thread-id]");
    const li = [...a.querySelectorAll(".tv-msgs:not(.tv-prerender) > li[data-mid]")].find((x) => x.getAttribute("data-mid").endsWith(`:${m}`));
    return { top: a.scrollTop, max: a.scrollHeight - a.clientHeight, msgTop: li ? li.getBoundingClientRect().top : null };
  }, mid);
const scrollTo = (app, y) => app.eval((v) => (document.querySelector("article.tv[data-thread-id]").scrollTop = v), y);
/** Scroll so message `mid` starts just under the top of the conversation. */
const scrollToMsg = (app, mid) =>
  app.eval((m) => {
    const a = document.querySelector("article.tv[data-thread-id]");
    const li = [...a.querySelectorAll(".tv-msgs:not(.tv-prerender) > li[data-mid]")].find((x) => x.getAttribute("data-mid").endsWith(`:${m}`));
    a.scrollTop += li.getBoundingClientRect().top - a.getBoundingClientRect().top - 60;
    return a.scrollTop;
  }, mid);

/** Step "kestrel" through every match, so m0, m6 and m12 are open and the quote unfolded; Esc. */
async function openAllKestrel(app) {
  await openFind(app);
  await app.type("kestrel");
  await funtil(app, (x) => x.count === "1 of 4", "1 of 4");
  for (const n of [1, 2, 3, 4]) {
    await app.press("enter");
    await funtil(app, (x) => x.count === `${n} of 4` && x.curVisible, `${n} of 4 on screen`);
  }
  await app.press("escape");
  await funtil(app, (x) => !x.open, "closed");
  await app.settle(200);
}

test("⌘F reopened with the last search, and Esc, move nothing on screen", { query: FIND }, async (app) => {
  await openFixture(app);
  await openAllKestrel(app);
  // Reading in the middle: ⌘F finds the old query again (count, highlights) without scrolling,
  // and the bar floats over the conversation instead of pushing it down.
  for (const where of ["middle", "top"]) {
    const s0 = await scrollState(app);
    await scrollTo(app, where === "top" ? 0 : Math.round(s0.max / 2));
    await app.settle(100);
    const before = await scrollState(app);
    await app.press("mod+f");
    const f = await funtil(app, (x) => x.open && x.focused && /of 4$/.test(x.count ?? ""), `${where}: found again on open`);
    assert.ok(f.all + f.cur >= 4, "every match highlighted again");
    await app.settle(300); // past any deferred scroll
    const after = await scrollState(app);
    assert.equal(after.top, before.top, `${where}: ⌘F does not scroll to the old query's match`);
    assert.equal(after.msgTop, before.msgTop, `${where}: opening the bar shifts nothing`);
    await app.press("escape");
    await funtil(app, (x) => !x.open, "closed");
    await app.settle(100);
    const closed = await scrollState(app);
    assert.equal(closed.top, before.top, `${where}: Esc does not scroll`);
    assert.equal(closed.msgTop, before.msgTop, `${where}: closing the bar shifts nothing`);
  }
});

test("Typing starts at the first match where the owner is reading, not at the top of the conversation", { query: FIND }, async (app) => {
  await openFixture(app);
  await openAllKestrel(app);
  // m0, m6, m12 open. Reading m12: typing picks its match and the view stays there.
  await scrollToMsg(app, "m12");
  await app.settle(100);
  const before = await scrollState(app, "m12");
  await openFind(app);
  await app.press("mod+a");
  await app.type("kestrel");
  const f = await funtil(app, (x) => x.count === "3 of 4" && x.curVisible, "3 of 4: the match in m12, on screen");
  assert.equal(f.curText, "Kestrel");
  const after = await scrollState(app, "m12");
  assert.ok(Math.abs(after.top - before.top) < 2, `the view stays on m12 (scrollTop ${before.top} -> ${after.top})`);
  // Nothing at or below the reading position: wraps to the first match on screen.
  await app.press("escape");
  await funtil(app, (x) => !x.open, "closed");
  await scrollToMsg(app, "m23");
  await openFind(app);
  await app.type("roofer");
  await funtil(app, (x) => x.count === "1 of 1" && x.curVisible && x.curText === "roofer", "wraps up to m0's match and shows it");
});

test("↵ pressed fast lands on screen; class-hidden text isn't counted, mso-hide text is", { query: FIND }, async (app) => {
  await openFixture(app);
  await openFind(app);
  await app.type("kestrel");
  await funtil(app, (x) => x.count === "1 of 4", "1 of 4 (the class-hidden copy in m23 is not a match)");
  for (let i = 0; i < 4; i++) await app.page.keyboard.press("Enter");
  await funtil(app, (x) => x.count === "4 of 4" && x.unfolded === 1 && x.curVisible, "4 of 4 in the unfolded quote, on screen", 5000);
  await app.settle(400);
  const f = await fstate(app);
  assert.ok(f.curVisible, "still on screen once every body has settled");
  await app.press("mod+a");
  await app.type("mobile copy");
  await funtil(app, (x) => x.count === "No matches", "text the mail's stylesheet hides is not counted");
  await app.press("mod+a");
  await app.type("track your pallet");
  await funtil(app, (x) => x.count === "1 of 1" && x.curText === "Track your pallet" && x.curVisible, "mso-hide:all text (visible here) is found");
});

test("Find is accent-insensitive and finds Devanagari; ↵ opens the message", { query: FIND }, async (app) => {
  await openFixture(app);
  await openFind(app);
  await app.type("creme brulee");
  await funtil(app, (x) => x.count === "1 of 1", "creme brulee finds crème brûlée");
  await app.press("enter");
  await funtil(app, (x) => x.openMsgs.includes("m3") && x.curText === "crème brûlée" && x.curVisible, "m3 open on crème brûlée");
  await app.press("mod+a");
  await app.type("CAFE");
  await funtil(app, (x) => x.count === "1 of 1" && x.curText === "Café", "CAFE finds Café (m3 is open now)");
  await app.press("mod+a");
  await app.type("बैठक");
  await funtil(app, (x) => x.count === "1 of 1", "Devanagari found");
  await app.press("enter");
  await funtil(app, (x) => x.openMsgs.includes("m10") && x.curText === "बैठक" && x.curVisible, "m10 open on बैठक");
});

test("Typing in the find field never fires a shortcut", { query: FIND, covers: ["findBar.typing@find"] }, async (app) => {
  const id = await openFixture(app);
  await openFind(app);
  const before = await app.state();
  const text = "e#s!j/?gi kmulz";
  await app.type(text);
  await app.press("g i");
  const f = await fstate(app);
  assert.equal(f.value, `${text}gi`, "every key went into the field");
  assert.ok(f.focused);
  const s = await app.state();
  assert.equal(s.thread?.id, id, "still in the conversation");
  assert.deepEqual(s.dialogs, [], "no dialog opened");
  assert.equal(s.composer, null, "no composer");
  assert.deepEqual(s.toasts, before.toasts, "no triage toast");
  assert.equal(s.openFlags?.headerStar, before.openFlags?.headerStar, "not starred");
  assert.equal(s.search, before.search, "search not opened");
});

test("IME: ↵ / Esc confirming or cancelling a candidate in the find field neither steps nor closes", { query: FIND, covers: ["ime.keys@find"] }, async (app) => {
  await openFixture(app);
  await openFind(app);
  await app.type("kestrel");
  await funtil(app, (x) => x.count === "1 of 4", "1 of 4");
  for (const how of ["composing", "229"]) {
    for (const key of ["Enter", "Escape"]) {
      await app.eval(
        ([k, h]) => {
          const el = document.activeElement;
          if (h === "229") {
            el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
            el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "क" }));
          }
          const ev = new KeyboardEvent("keydown", { key: k, code: k, bubbles: true, cancelable: true, isComposing: h === "composing" });
          if (h === "229") Object.defineProperty(ev, "keyCode", { get: () => 229 });
          el.dispatchEvent(ev);
        },
        [key, how],
      );
      await app.settle(120);
    }
  }
  const f = await fstate(app);
  assert.ok(f.open && f.focused, "the bar stays open with focus");
  assert.deepEqual(f.openMsgs, ["m23"], "nothing expanded");
  assert.ok((await app.state()).thread, "the conversation stays open");
  await app.press("enter");
  await funtil(app, (x) => x.openMsgs.includes("m0"), "a real ↵ reveals");
});

test("⌘F in the list and in search results focuses mail search (as /)", { query: FIND, covers: ["thread.find@list", "thread.find@search"] }, async (app) => {
  await app.press("mod+f");
  let s = await app.until((x) => x.search?.focused, "search field focused");
  assert.equal(s.thread, null);
  await app.type("kestrel");
  await app.press("enter");
  s = await app.until((x) => x.search && !x.search.focused && x.rows.length > 0, "results, focus in the list");
  await app.press("mod+f");
  s = await app.until((x) => x.search?.focused, "⌘F in the results: back in the search field");
  assert.equal(s.search.value, "kestrel");
});

test("⌘F does nothing in another field, the composer, the sheet, Settings or the palette", { query: FIND, covers: ["thread.find@typing", "thread.find@composer", "thread.find@sheet", "thread.find@settings", "thread.find@palette"] }, async (app) => {
  const id = await openFixture(app);
  const noBar = async (what) => {
    const f = await fstate(app);
    assert.equal(f.open, false, `${what}: no find bar`);
    const s = await app.state();
    assert.equal(s.thread?.id ?? null, id, `${what}: the conversation is still the one open`);
  };
  // composer: R opens a reply with focus in its body.
  await app.press("r");
  await app.until((s) => s.composer?.focused, "reply composer focused");
  await app.press("mod+f");
  await noBar("composer");
  assert.ok((await app.state()).composer?.focused, "focus stays in the composer");
  await app.press("escape");
  await app.until((s) => !s.composer, "composer closed");
  await app.blur();
  // sheet
  await app.press("?");
  await app.until((s) => s.dialogs.includes("Keyboard shortcuts"), "sheet open");
  await app.press("mod+f");
  await noBar("sheet");
  assert.ok((await app.state()).dialogs.includes("Keyboard shortcuts"), "the sheet stays");
  await app.press("escape");
  await app.until((s) => !s.dialogs.length, "sheet closed");
  // Settings
  await app.press("mod+,");
  await app.until((s) => s.dialogs.includes("Settings"), "settings open");
  await app.press("mod+f");
  await noBar("settings");
  let s = await app.state();
  assert.ok(s.dialogs.includes("Settings") && !s.search, "Settings stays; search not opened");
  // Inside Settings ⌘F is Settings' own search: Esc leaves it, the next Esc closes Settings.
  assert.equal(s.focus?.label, "Search settings", "⌘F went to Search settings");
  await app.press("escape");
  await app.until((x) => !x.focus?.editable, "Esc leaves Search settings");
  await app.press("escape");
  await app.until((x) => !x.dialogs.length, "settings closed");
  await app.blur();
  // palette
  await app.press("mod+k");
  await app.until((x) => x.dialogs.includes("Command palette"), "palette open");
  await app.press("mod+f");
  await noBar("palette");
  s = await app.state();
  assert.ok(s.dialogs.includes("Command palette") && !s.search, "the palette stays; search not opened");
  await app.press("escape");
  await app.until((x) => !x.dialogs.length, "palette closed");
  // typing: the find field is the conversation's; another field (the search box) keeps ⌘F.
  await app.press("escape");
  await app.until((x) => !x.thread, "back to the list");
  await app.press("/");
  await app.until((x) => x.search?.focused, "search field");
  await app.type("x");
  await app.press("mod+f");
  s = await app.state();
  assert.ok(s.search?.focused && s.search.value === "x", "the search field keeps focus and its text");
});

test("⌘G / ⇧⌘G do nothing without a find bar, or in another field", { query: FIND, covers: ["find.next@thread", "find.prev@thread", "find.next@typing", "find.prev@typing"] }, async (app) => {
  const id = await openFixture(app);
  await app.unchanged(() => app.press("mod+g", "mod+shift+g"), (s) => JSON.stringify([s.thread, s.dialogs, s.composer, s.search]), "⌘G in a conversation");
  assert.equal((await fstate(app)).open, false);
  assert.equal((await app.state()).thread?.id, id);
  await app.press("escape");
  await app.press("/");
  await app.until((x) => x.search?.focused, "search field");
  await app.type("ab");
  await app.unchanged(() => app.press("mod+g", "mod+shift+g"), (s) => JSON.stringify([s.thread, s.dialogs, s.search]), "⌘G in the search field");
});
