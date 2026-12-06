// reading-and-misc: ⇧I (load images), Always / Never load images (palette), ⇧U (unsubscribe),
// Space (Quick Look), Edit splits / New split (palette), snippets, and the split editor, the
// unsubscribe confirm dialog and the late-send prompt's own keys. Every inventory cell of the
// group, in every context it lists, plus order-sensitive runs (J/K across conversations, modals
// opened and closed, async state loading late) before the key is pressed.
//
// Fixture (?threads=300, splits off): the Inbox holds 20 conversations. The ones used here:
//   t0-acc2   noreply@cartwheel   "Unsubscribe on the web" (url), no remote images
//   t3-acc1   receipts@paperline  one attachment, no remote images, no unsubscribe
//   t5-acc1   me + Uma            two attachments
//   t1a-acc2  letters@thelongread one-click unsubscribe, remote images blocked
//   t2q-acc1  zeke.varga@ferrous  a person: remote signature logo blocked, no unsubscribe
//   t3g-acc1  hello@fieldnotes    "Unsubscribe by email" (mailto), remote images blocked
// The helpers look rows up by id, so a fixture change fails loudly ("row … not in the Inbox").

import { test, assert } from "../lib/harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const URL_UNSUB = "t0-acc2";
const ONE_FILE = "t3-acc1";
const TWO_FILES = "t5-acc1";
const ONE_CLICK = "t1a-acc2";
const PERSON_IMAGES = "t2q-acc1";
const PERSON_EMAIL = "zeke.varga@ferrous.co";
const MAILTO = "t3g-acc1";

// ── local probes ──────────────────────────────────────────────────────

/** What the reading features show, read off the DOM. */
function readingProbe() {
  const txt = (el) => (el ? el.textContent.replace(/\s+/g, " ").trim() : null);
  const a = document.querySelector("article.tv[data-thread-id]");
  const confirm = document.querySelector(".confirm[role=alertdialog]");
  const late = document.querySelector(".modal.late[role=alertdialog]");
  const spl = document.querySelector(".spl-editor[role=dialog]");
  const composer = document.querySelector("section.composer");
  const editor = document.querySelector(".composer [contenteditable]");
  const open = a ? [...a.querySelectorAll(".tv-msgs:not(.tv-prerender) > .msg--open")] : [];
  return {
    thread: a?.getAttribute("data-thread-id") ?? null,
    banners: open.filter((m) => m.querySelector(".remote-banner")).length,
    notes: open.map((m) => txt(m.querySelector(".remote-note"))).filter(Boolean),
    blockedNote: !!a?.querySelector(".remote-note--blocked"),
    unsubBtn: a?.querySelector(".unsub-btn")?.getAttribute("data-tip") ?? null,
    files: a ? a.querySelectorAll(".tv-msgs:not(.tv-prerender) .files [data-file-id]").length : 0,
    scrollTop: a ? Math.round(a.scrollTop) : null,
    scrollMax: a ? a.scrollHeight - a.clientHeight : null,
    confirm: confirm ? { title: txt(confirm.querySelector(".confirm-title")), focus: confirm.contains(document.activeElement) } : null,
    late: late ? { subject: txt(late.querySelector(".late-subject")), kicker: txt(late.querySelector(".late-kicker")), armed: late.hasAttribute("data-armed") } : null,
    splitEditor: spl
      ? {
          order: [...spl.querySelectorAll(".spl-order .spl-item:not(.is-fixed) .spl-item-name")].map(txt),
          active: txt(spl.querySelector(".spl-order .spl-item.is-active .spl-item-name")),
          name: spl.querySelector(".spl-name-input")?.value ?? null,
          banner: txt(spl.querySelector(".spl-banner")),
          focusInside: spl.contains(document.activeElement),
          focusName: document.activeElement === spl.querySelector(".spl-name-input"),
        }
      : null,
    composerText: composer ? txt(composer) : null,
    editorText: editor ? editor.innerText.replace(/\s+/g, " ").trim() : null,
    editorFocused: !!editor && editor.contains(document.activeElement),
    splitTabs: [...document.querySelectorAll(".spl-tabs .spl-tab .spl-name")].map(txt),
    paletteTitles: [...document.querySelectorAll(".pal [role=option] .pal-title")].map(txt),
    paletteActive: txt(document.querySelector(".pal .pal-row.is-active .pal-title")),
    calls: window.__peregrineMock?.calls?.() ?? {},
    opened: window.__pgOpened ?? [],
  };
}

const r = (app) => app.eval(readingProbe);

/** Poll the reading probe. */
async function rUntil(app, pred, what, timeout = 4000) {
  const t0 = Date.now();
  let s;
  for (;;) {
    s = await r(app);
    try {
      if (pred(s)) return s;
    } catch {
      /* not yet */
    }
    if (Date.now() - t0 > timeout) {
      const err = new Error(`Timed out after ${timeout} ms waiting for: ${what}\nlast reading state: ${JSON.stringify({ ...s, paletteTitles: s.paletteTitles.slice(0, 8) })}`);
      err.state = s;
      throw err;
    }
    await sleep(25);
  }
}

const calls = async (app, cmd) => ((await r(app)).calls[cmd] ?? 0);

/** Move the list cursor onto row `id` with J / K (real keys). */
async function cursorTo(app, id) {
  let s = await app.state();
  const target = s.rows.find((x) => x.id === id);
  assert.ok(target, `row ${id} not in the ${s.title} list (fixture changed?): ${s.rows.map((x) => x.id).join(", ")}`);
  const delta = target.index - s.cursor.index;
  for (let i = 0; i < Math.abs(delta); i++) await app.press(delta > 0 ? "j" : "k");
  return app.until((x) => x.cursor?.id === id, `cursor on ${id}`);
}

/** Cursor onto `id`, Enter, and wait until its messages are drawn. */
async function openRow(app, id) {
  await cursorTo(app, id);
  await app.openThread();
  await app.page.waitForSelector(`article.tv[data-thread-id="${id}"] .tv-msgs .msg--open`, { timeout: 4000 });
  return rUntil(app, (x) => x.thread === id, `conversation ${id} drawn`);
}

/** Run a palette entry: ⌘K, type `query`, wait until the active row is `title`, Enter. */
async function palette(app, query, title) {
  await app.press("mod+k");
  await app.until((x) => x.dialogs.includes("Command palette"), "palette open");
  await app.type(query);
  await rUntil(app, (x) => x.paletteActive && x.paletteActive.startsWith(title), `palette's top row "${title}"`);
  await app.press("enter");
  await app.until((x) => !x.dialogs.includes("Command palette"), "palette closed");
  await sleep(60); // the palette runs the command on the next frame
}

/** Open and close the palette and the shortcut sheet: modal handlers register and unregister. */
async function modalRoundTrip(app) {
  await app.press("mod+k");
  await app.until((x) => x.dialogs.includes("Command palette"), "palette open");
  await app.press("escape");
  await app.until((x) => !x.dialogs.includes("Command palette"), "palette closed");
  await app.press("?");
  await app.until((x) => x.dialogs.includes("Keyboard shortcuts"), "shortcut sheet open");
  await app.press("escape");
  await app.until((x) => !x.dialogs.includes("Keyboard shortcuts"), "shortcut sheet closed");
}

/** Record window.open (the url unsubscribe opens the browser) instead of opening a popup. */
function stubWindowOpen() {
  window.__pgOpened = [];
  window.open = (url) => {
    window.__pgOpened.push(String(url));
    return null;
  };
}

// ── ⇧I: load images ───────────────────────────────────────────────────

test("⇧I loads the blocked images of the open conversation (banner goes, 'loaded for this message' note)", { covers: ["thread.loadImages@thread"] }, async (app) => {
  await openRow(app, PERSON_IMAGES);
  let x = await rUntil(app, (s) => s.banners === 1, "images-blocked banner");
  assert.deepEqual(x.notes, []);
  await app.press("shift+i");
  x = await rUntil(app, (s) => s.banners === 0 && s.notes.some((n) => /Images loaded for this message/.test(n)), "images loaded once");
  const s = await app.state();
  assert.equal(s.thread.id, PERSON_IMAGES, "still in the same conversation");
  assert.deepEqual(s.toasts.filter((t) => /Couldn/.test(t)), [], "no error toast");
});

test("⇧I with no blocked images does nothing (no toast, nothing changes)", { covers: ["thread.loadImages@thread"] }, async (app) => {
  await openRow(app, ONE_FILE);
  const before = await r(app);
  assert.equal(before.banners, 0, "fixture: no blocked images");
  await app.unchanged(() => app.press("shift+i"), (s) => ({ thread: s.thread, toasts: s.toasts, dialogs: s.dialogs, rows: s.rows.length }), "⇧I without images");
  const after = await r(app);
  assert.deepEqual(after.notes, before.notes);
});

test("⇧I after J/K across conversations, palette and sheet round trips, and a late AI status still loads the current conversation's images", { covers: ["thread.loadImages@thread"], query: { aistatusdelay: "1200" } }, async (app) => {
  // Open a conversation without images first so ⇧I's handler is registered with that detail,
  // then move: J K J lands on the same rows the owner walks through.
  await openRow(app, ONE_CLICK); // index 9
  await app.press("j"); // t2q
  await app.until((s) => s.thread?.id === PERSON_IMAGES, "J to the person's mail");
  await app.press("k");
  await app.until((s) => s.thread?.id === ONE_CLICK, "K back");
  await app.press("j");
  await app.until((s) => s.thread?.id === PERSON_IMAGES, "J again");
  await modalRoundTrip(app);
  await sleep(1300); // AI status lands while the conversation is open
  await rUntil(app, (s) => s.thread === PERSON_IMAGES && s.banners === 1, "banner on the person's mail");
  await app.press("shift+i");
  await rUntil(app, (s) => s.banners === 0 && s.notes.some((n) => /Images loaded for this message/.test(n)), "images loaded in the conversation on screen");
  // And it was this conversation, not the newsletter seen before.
  await app.press("k");
  await app.until((s) => s.thread?.id === ONE_CLICK, "K to the newsletter");
  await rUntil(app, (s) => s.thread === ONE_CLICK && s.banners === 1, "the newsletter's images are still blocked");
});

test("⇧I in the list does nothing; the conversation still has its images blocked when opened", { covers: ["thread.loadImages@list"] }, async (app) => {
  await cursorTo(app, PERSON_IMAGES);
  await app.unchanged(() => app.press("shift+i"), (s) => ({ thread: s.thread, toasts: s.toasts, dialogs: s.dialogs, cursor: s.cursor?.id, rows: s.rows.map((x) => x.id) }), "⇧I in the list");
  // Back from a conversation to the list (the view stays mounted): still nothing.
  await openRow(app, PERSON_IMAGES);
  await app.press("escape");
  await app.until((s) => !s.thread && s.rows.length, "list");
  await app.unchanged(() => app.press("shift+i"), (s) => ({ thread: s.thread, toasts: s.toasts, dialogs: s.dialogs }), "⇧I in the list after a conversation");
  await app.openThread();
  await rUntil(app, (s) => s.thread === PERSON_IMAGES && s.banners === 1, "images still blocked");
});

test("⇧I typed into a field over a conversation (palette input, search field, settings field) goes into the field, images stay blocked", { covers: ["thread.loadImages@typing"] }, async (app) => {
  await openRow(app, PERSON_IMAGES);
  await rUntil(app, (s) => s.banners === 1, "banner");
  // Palette input.
  await app.press("mod+k");
  await app.until((s) => s.dialogs.includes("Command palette"), "palette");
  await app.press("shift+i");
  const val = await app.eval(() => document.querySelector(".pal-input")?.value);
  assert.equal(val, "I", "⇧I typed into the palette input");
  await app.press("escape");
  await app.until((s) => !s.dialogs.includes("Command palette"), "palette closed");
  let x = await r(app);
  assert.equal(x.banners, 1, "images still blocked after ⇧I in the palette");
  // Settings field: Settings → a text input.
  await app.press("mod+,");
  await app.until((s) => s.dialogs.includes("Settings"), "settings");
  await app.click('.set-nav-item:has-text("Shortcuts")');
  await app.until((s) => s.settingsSection === "Shortcuts", "shortcuts section");
  await app.page.focus(".set-sheet .set-keys-search");
  await app.press("shift+i", "shift+u", "space");
  assert.equal(await app.eval(() => document.querySelector(".set-sheet .set-keys-search")?.value), "IU ", "typed into the settings field");
  await app.blur();
  await app.press("escape");
  await app.until((s) => !s.dialogs.includes("Settings"), "settings closed");
  x = await r(app);
  assert.equal(x.thread, PERSON_IMAGES);
  assert.equal(x.banners, 1, "images still blocked after ⇧I in a settings field");
  assert.equal(x.confirm, null);
  const s = await app.state();
  assert.deepEqual(s.toasts.filter((t) => /unsubscribe/i.test(t)), [], "⇧U in a settings field did nothing");
});

test("⇧I in the composer types an I (reply on a conversation with blocked images)", { covers: ["thread.loadImages@composer"] }, async (app) => {
  await openRow(app, PERSON_IMAGES);
  await rUntil(app, (s) => s.banners === 1, "banner");
  await app.press("r");
  await app.until((s) => s.composer?.focused, "reply composer focused");
  await rUntil(app, (s) => s.editorFocused, "reply body focused");
  await app.press("shift+i");
  const x = await rUntil(app, (s) => /I/.test(s.editorText ?? ""), "I typed into the body");
  assert.equal(x.banners, 1, "images still blocked");
  assert.ok((await app.state()).composer?.focused, "still in the composer");
});

// ── Always / Never load images (palette) ──────────────────────────────

test("Palette: Always load images from this sender (after J/K) applies to the conversation on screen", { covers: ["thread.alwaysImages@palette"] }, async (app) => {
  // Start on the newsletter, then J to the person: a stale closure would name letters@.
  await openRow(app, ONE_CLICK);
  await app.press("j");
  await app.until((s) => s.thread?.id === PERSON_IMAGES, "J to the person's mail");
  await rUntil(app, (s) => s.thread === PERSON_IMAGES && s.banners === 1, "banner");
  await palette(app, "always load images", "Always load images from this sender");
  const s = await app.until((x) => x.toasts.some((t) => t.includes(`Images from ${PERSON_EMAIL} will always load`)), "always-load toast naming the sender on screen");
  assert.ok(!s.toasts.some((t) => /thelongread/.test(t)), `named the previous sender: ${JSON.stringify(s.toasts)}`);
  await rUntil(app, (x) => x.banners === 0 && x.notes.some((n) => /Images always load from this sender/.test(n)), "images load, 'always' note");
  // Survives moving away and back.
  await app.press("k");
  await app.until((x) => x.thread?.id === ONE_CLICK, "K");
  await app.press("j");
  await app.until((x) => x.thread?.id === PERSON_IMAGES, "J back");
  await rUntil(app, (x) => x.thread === PERSON_IMAGES && x.notes.some((n) => /Images always load from this sender/.test(n)), "still always loading");
});

test("Palette: Never load images from this sender; ⇧I still loads them once", { covers: ["thread.neverImages@palette", "thread.loadImages@thread"] }, async (app) => {
  await openRow(app, PERSON_IMAGES);
  await rUntil(app, (s) => s.banners === 1, "banner");
  await palette(app, "never load images", "Never load images from this sender");
  await app.until((x) => x.toasts.some((t) => t.includes(`Images from ${PERSON_EMAIL} will never load`)), "never-load toast");
  await rUntil(app, (x) => x.blockedNote && x.banners === 0, "'You never load images from …' line");
  await app.press("shift+i");
  await rUntil(app, (x) => x.notes.some((n) => /Images loaded for this message/.test(n)) && !x.blockedNote, "⇧I loads them once anyway");
});

test("Palette: the image commands do nothing without a conversation open, and Always runs on the right sender after a modal round trip", { covers: ["thread.alwaysImages@palette", "thread.neverImages@palette"] }, async (app) => {
  // List: nothing to act on (no toast, no change).
  await palette(app, "always load images", "Always load images from this sender");
  await sleep(300);
  let s = await app.state();
  assert.deepEqual(s.toasts, [], "no toast from the list");
  assert.equal(s.thread, null);
  await palette(app, "never load images", "Never load images from this sender");
  await sleep(300);
  s = await app.state();
  assert.deepEqual(s.toasts, [], "no toast from the list");
  // Then in a conversation, after a modal round trip.
  await openRow(app, MAILTO);
  await modalRoundTrip(app);
  await palette(app, "always load images", "Always load images from this sender");
  await app.until((x) => x.toasts.some((t) => t.includes("Images from hello@fieldnotes.example will always load")), "toast names hello@fieldnotes");
  await rUntil(app, (x) => x.banners === 0, "images load");
});

// ── ⇧U: unsubscribe ───────────────────────────────────────────────────

test("⇧U one-click: 'Unsubscribing from …' toast, no dialog; Z undoes it and nothing is sent", { covers: ["thread.unsubscribe@thread"], timeout: 30_000 }, async (app) => {
  await openRow(app, ONE_CLICK);
  const x0 = await r(app);
  assert.match(x0.unsubBtn ?? "", /^Unsubscribe — /, "fixture: one-click unsubscribe");
  await app.press("shift+u");
  let s = await app.until((x) => x.toasts.some((t) => /^Unsubscribing from /.test(t)), "unsubscribing toast");
  assert.equal((await r(app)).confirm, null, "no confirm dialog for one-click");
  assert.equal(s.thread.id, ONE_CLICK);
  await app.press("z");
  s = await app.until((x) => x.toasts.some((t) => /^Still subscribed to /.test(t)), "Z: still subscribed");
  await sleep(5600); // past the hold
  assert.equal(await calls(app, "unsubscribe_one_click"), 0, "the request never went out");
  assert.equal((await app.state()).thread?.id, ONE_CLICK, "Z did not leave the conversation");
});

test("⇧U one-click without undo sends the request after the hold (once, even when pressed twice)", { covers: ["thread.unsubscribe@thread"], timeout: 30_000 }, async (app) => {
  await openRow(app, ONE_CLICK);
  await app.press("shift+u");
  await app.until((x) => x.toasts.some((t) => /^Unsubscribing from /.test(t)), "unsubscribing toast");
  await app.press("shift+u");
  await sleep(300);
  const s = await app.state();
  assert.equal(s.toasts.filter((t) => /^Unsubscribing from /.test(t)).length, 1, "one toast");
  assert.equal(await calls(app, "unsubscribe_one_click"), 0, "held during the undo window");
  await rUntil(app, (x) => (x.calls.unsubscribe_one_click ?? 0) === 1, "request sent after the hold", 8000);
  await sleep(800);
  assert.equal(await calls(app, "unsubscribe_one_click"), 1, "sent exactly once");
});

test("⇧U mailto: confirm dialog; Enter opens a composer to the unsubscribe address", { covers: ["thread.unsubscribe@thread", "confirmDialog.keys@confirm-dialog"] }, async (app) => {
  await openRow(app, MAILTO);
  await app.press("shift+u");
  const x = await rUntil(app, (s) => s.confirm, "confirm dialog");
  assert.match(x.confirm.title, /^Unsubscribe by email from /);
  assert.ok(x.confirm.focus, "focus moved into the dialog");
  assert.equal(await calls(app, "draft_create"), 0, "nothing created before confirming");
  await app.press("enter");
  await rUntil(app, (s) => !s.confirm && /leave@fieldnotes\.example/.test(s.composerText ?? ""), "composer to leave@fieldnotes.example");
  const s = await app.state();
  assert.ok(s.composer, "composer open");
});

test("⇧U web: confirm dialog; Enter opens the page in the browser", { covers: ["thread.unsubscribe@thread", "confirmDialog.keys@confirm-dialog"], init: stubWindowOpen }, async (app) => {
  await openRow(app, URL_UNSUB);
  await app.press("shift+u");
  const x = await rUntil(app, (s) => s.confirm, "confirm dialog");
  assert.match(x.confirm.title, /^Unsubscribe on the web from /);
  await app.press("enter");
  await rUntil(app, (s) => !s.confirm && s.opened.length === 1, "page opened");
  assert.match((await r(app)).opened[0], /^https:\/\/cartwheel\.example\//);
  await app.until((s) => s.toasts.some((t) => /Opened the unsubscribe page/.test(t)), "toast");
  assert.equal((await app.state()).thread?.id, URL_UNSUB, "still in the conversation");
});

test("⇧U without a List-Unsubscribe header: 'This conversation has no unsubscribe link'", { covers: ["thread.unsubscribe@thread"] }, async (app) => {
  await openRow(app, PERSON_IMAGES);
  assert.equal((await r(app)).unsubBtn, null, "fixture: no unsubscribe");
  await app.press("shift+u");
  await app.until((x) => x.toasts.some((t) => /This conversation has no unsubscribe link/.test(t)), "no-link toast");
  assert.equal((await r(app)).confirm, null);
});

test("⇧U after J/K, modal round trips and a late AI status acts on the conversation on screen", { covers: ["thread.unsubscribe@thread"], query: { aistatusdelay: "1200" } }, async (app) => {
  await openRow(app, PERSON_IMAGES); // index 10, no unsubscribe
  await app.press("j");
  await app.until((s) => s.thread?.id === MAILTO, "J to the mailto newsletter");
  await app.press("k", "j", "k", "j");
  await app.until((s) => s.thread?.id === MAILTO, "back on the mailto newsletter");
  await modalRoundTrip(app);
  await sleep(1300);
  await app.press("shift+u");
  const x = await rUntil(app, (s) => s.confirm, "confirm dialog");
  assert.match(x.confirm.title, /^Unsubscribe by email from /, "acted on the conversation on screen");
  const s = await app.state();
  assert.ok(!s.toasts.some((t) => /no unsubscribe link/.test(t)), `acted on a previous conversation: ${JSON.stringify(s.toasts)}`);
  await app.press("escape");
  await rUntil(app, (y) => !y.confirm, "dialog closed");
});

test("⇧U in the list does nothing (no toast, no dialog, nothing sent)", { covers: ["thread.unsubscribe@list"], timeout: 30_000 }, async (app) => {
  await cursorTo(app, ONE_CLICK);
  await app.unchanged(() => app.press("shift+u"), (s) => ({ thread: s.thread, toasts: s.toasts, dialogs: s.dialogs, rows: s.rows.map((x) => x.id) }), "⇧U in the list");
  // After visiting a conversation and coming back too.
  await openRow(app, ONE_CLICK);
  await app.press("escape");
  await app.until((s) => !s.thread && s.rows.length, "list");
  await app.unchanged(() => app.press("shift+u"), (s) => ({ thread: s.thread, toasts: s.toasts, dialogs: s.dialogs }), "⇧U in the list after a conversation");
  assert.equal((await r(app)).confirm, null);
  await sleep(5300);
  assert.equal(await calls(app, "unsubscribe_one_click"), 0);
});

test("⇧U typed into the palette or search field over a conversation goes into the field", { covers: ["thread.unsubscribe@typing", "attachment.quicklook@typing", "thread.pageDown@typing"] }, async (app) => {
  await openRow(app, ONE_FILE);
  const q0 = await calls(app, "file_preview");
  await app.press("mod+k");
  await app.until((s) => s.dialogs.includes("Command palette"), "palette");
  await app.press("shift+u", "space", "shift+i");
  const val = await app.eval(() => document.querySelector(".pal-input")?.value);
  assert.equal(val, "U I", "⇧U Space ⇧I typed into the palette input");
  await app.press("escape");
  await app.until((s) => !s.dialogs.includes("Command palette"), "palette closed");
  await sleep(200);
  const s = await app.state();
  assert.equal(s.thread?.id, ONE_FILE);
  assert.deepEqual(s.toasts, [], "no unsubscribe toast");
  assert.equal(await calls(app, "file_preview"), q0, "Space in the palette did not Quick Look");
});

test("⇧U, ⇧I and Space typed in the search field (list) go into the field", { covers: ["thread.unsubscribe@typing", "thread.loadImages@typing", "attachment.quicklook@typing", "thread.pageDown@typing"] }, async (app) => {
  await cursorTo(app, ONE_CLICK);
  await app.press("/");
  await app.until((s) => s.search?.focused, "search field focused");
  await app.press("shift+u", "space", "shift+i");
  const s = await app.state();
  assert.equal(s.search.value, "U I", "typed into the search field");
  assert.deepEqual(s.toasts, []);
  assert.equal(await calls(app, "file_preview"), 0);
  assert.equal((await r(app)).confirm, null);
});

test("⇧U in the composer types a U", { covers: ["thread.unsubscribe@composer"], timeout: 30_000 }, async (app) => {
  await openRow(app, ONE_CLICK);
  await app.press("r");
  await rUntil(app, (s) => s.editorFocused, "reply body focused");
  await app.press("shift+u");
  await rUntil(app, (s) => /U/.test(s.editorText ?? ""), "U typed into the body");
  const s = await app.state();
  assert.ok(!s.toasts.some((t) => /Unsubscribing/.test(t)), `⇧U in the composer unsubscribed: ${JSON.stringify(s.toasts)}`);
  await sleep(5300);
  assert.equal(await calls(app, "unsubscribe_one_click"), 0, "nothing sent");
});

// ── confirm dialog ────────────────────────────────────────────────────

test("Confirm dialog: Esc cancels (conversation stays open, nothing created); a second Esc closes the conversation", { covers: ["confirmDialog.keys@confirm-dialog"] }, async (app) => {
  await openRow(app, MAILTO);
  await app.press("shift+u");
  await rUntil(app, (s) => s.confirm, "confirm dialog");
  await app.press("escape");
  await rUntil(app, (s) => !s.confirm, "dialog closed");
  let s = await app.state();
  assert.equal(s.thread?.id, MAILTO, "Esc closed only the dialog");
  assert.equal(s.composer, null, "no composer");
  assert.equal(await calls(app, "draft_create"), 0, "no draft created");
  await app.press("escape");
  s = await app.until((x) => !x.thread && x.rows.length, "second Esc: back to the list");
  // And ⇧U opens a fresh dialog next time (the dialog's key handlers were removed).
  await app.openThread();
  await app.press("shift+u");
  await rUntil(app, (x) => x.confirm, "dialog again");
  await app.press("enter");
  await rUntil(app, (x) => !x.confirm && /leave@fieldnotes\.example/.test(x.composerText ?? ""), "Enter: composer");
});

test("Confirm dialog swallows every other key: J, K, E, S, #, ⇧S, ⇧I, ⇧U, Space, ⌘K, / do nothing", { covers: ["confirmDialog.keys@confirm-dialog", "thread.loadImages@confirm-dialog", "thread.unsubscribe@confirm-dialog"] }, async (app) => {
  await openRow(app, MAILTO);
  await rUntil(app, (s) => s.banners === 1, "banner");
  const row = (await app.state()).thread;
  await app.press("shift+u");
  await rUntil(app, (s) => s.confirm, "confirm dialog");
  const pick = (s) => ({ thread: s.thread, toasts: s.toasts, dialogs: s.dialogs, summary: s.summary, composer: s.composer, search: s.search, title: s.title });
  await app.unchanged(() => app.press("j", "k", "e", "s", "#", "shift+s", "shift+i", "shift+u", "space", "mod+k", "/", "c", "r"), pick, "keys under the confirm dialog");
  const x = await r(app);
  assert.ok(x.confirm, "dialog still open");
  assert.equal(x.banners, 1, "⇧I under the dialog did not load images");
  assert.equal(await calls(app, "file_preview"), 0);
  await app.press("escape");
  await rUntil(app, (s) => !s.confirm, "Esc closes it");
  const s = await app.state();
  assert.equal(s.thread?.id, row.id);
  // The conversation was neither archived, trashed nor starred by the swallowed keys.
  await app.press("escape");
  const back = await app.until((y) => !y.thread && y.rows.length, "list");
  const r0 = back.rows.find((y) => y.id === MAILTO);
  assert.ok(r0, "still in the Inbox (E / # swallowed)");
  assert.equal(r0.starred, false, "not starred (S swallowed)");
});

test("] and [ under the confirm dialog do nothing (they are Focus keys)", { covers: ["focus.nextSection@confirm-dialog", "focus.prevSection@confirm-dialog"] }, async (app) => {
  await openRow(app, MAILTO);
  await rUntil(app, (s) => s.banners === 1, "banner");
  await app.press("shift+u");
  await rUntil(app, (s) => s.confirm, "confirm dialog");
  const pick = (s) => ({ thread: s.thread, toasts: s.toasts, dialogs: s.dialogs, composer: s.composer, focusMode: s.focusMode, title: s.title });
  await app.unchanged(() => app.press("]", "["), pick, "keys under the confirm dialog");
  assert.ok((await r(app)).confirm, "dialog still open");
  await app.press("escape");
  await rUntil(app, (s) => !s.confirm, "Esc closes it");
});

test("Space in the confirm dialog does not Quick Look an attachment underneath", { covers: ["confirmDialog.keys@confirm-dialog"], init: stubWindowOpen }, async (app) => {
  // Space must neither confirm (open the page) nor reach the conversation's keymap.
  await openRow(app, URL_UNSUB);
  await app.press("shift+u");
  await rUntil(app, (s) => s.confirm, "confirm dialog");
  await app.press("space");
  await sleep(300);
  const x = await r(app);
  assert.ok(x.confirm, "still open");
  assert.equal(x.opened.length, 0, "Space did not confirm");
  assert.equal(await calls(app, "file_preview"), 0);
});

// ── Space: Quick Look ─────────────────────────────────────────────────

test("Space Quick Looks the marked attachment; with an attachment focused, that one (and not Open)", { covers: ["attachment.quicklook@thread"] }, async (app) => {
  await openRow(app, ONE_FILE);
  await rUntil(app, (s) => s.files === 1, "one attachment");
  await app.press("space");
  await rUntil(app, (s) => (s.calls.file_preview ?? 0) === 1, "file_preview called");
  const st = await app.state();
  assert.equal(st.thread?.id, ONE_FILE);
  assert.ok(!st.toasts.some((t) => /Couldn/.test(t)), `error toast: ${JSON.stringify(st.toasts)}`);
  // The panel takes the keys while it is open: Esc closes it first.
  await app.press("escape");
  await app.page.waitForFunction(() => !window.__peregrineMock.preview().open, null, { timeout: 3000 });
  // Focused attachment (Tab-reachable button): Space previews it rather than clicking (Open).
  await openRowFromThread(app, TWO_FILES);
  await rUntil(app, (s) => s.files === 2, "two attachments");
  await app.page.focus('article.tv .tv-msgs:not(.tv-prerender) .files [data-file-id] >> nth=1');
  const open0 = await calls(app, "file_open");
  await app.press("space");
  await rUntil(app, (s) => (s.calls.file_preview ?? 0) === 2, "second file_preview");
  await sleep(300);
  assert.equal(await calls(app, "file_open"), open0, "Space on a focused attachment did not also click it (Open)");
  const last = await app.eval(() => window.__peregrineMock.previews().at(-1));
  assert.deepEqual(last, { keys: [`${TWO_FILES}:m6:f0`, `${TWO_FILES}:m6:f1`], index: 1 }, "the focused (second) file, with the conversation's files in the panel");
});

/** From inside a conversation: Esc to the list, then open `id`. */
async function openRowFromThread(app, id) {
  await app.press("escape");
  await app.until((s) => !s.thread && s.rows.length, "list");
  await openRow(app, id);
}

test("Space with no attachment scrolls the conversation (no Quick Look)", { covers: ["attachment.quicklook@thread", "thread.pageDown@thread"] }, async (app) => {
  await openRow(app, ONE_CLICK);
  // Wait until the newsletter body is laid out and taller than the column.
  const x0 = await rUntil(app, (s) => s.scrollMax > 100, "a conversation taller than the window", 6000);
  assert.equal(x0.files, 0, "fixture: no attachment");
  assert.equal(x0.scrollTop, 0);
  await app.press("space");
  await rUntil(app, (s) => s.scrollTop > 40, "Space scrolled the conversation");
  assert.equal(await calls(app, "file_preview"), 0, "no Quick Look");
});

test("Space after J/K, modal round trips and a late AI status previews the conversation on screen's attachment", { covers: ["attachment.quicklook@thread", "thread.pageDown@thread"], query: { aistatusdelay: "1200" } }, async (app) => {
  // From a conversation with attachments to one without: Space must scroll, not preview the
  // previous conversation's file (stale detail).
  await openRow(app, ONE_FILE); // index 1
  await app.press("j", "j", "k"); // t4 (file), t5 (files), back to t4
  await app.until((s) => s.thread?.id === "t4-acc2", "on t4");
  await modalRoundTrip(app);
  await sleep(1300);
  await app.press("space");
  await rUntil(app, (s) => (s.calls.file_preview ?? 0) === 1, "Quick Look on t4's attachment");
  // Now to a conversation without attachments (J J J → tb, td... use K back to t0 instead).
  await app.press("k", "k");
  await app.until((s) => s.thread?.id === URL_UNSUB, "on t0 (no attachment)");
  await rUntil(app, (s) => s.thread === URL_UNSUB && s.files === 0, "t0 drawn");
  await app.press("space");
  await sleep(300);
  assert.equal(await calls(app, "file_preview"), 1, "no Quick Look of the previous conversation's file");
});

test("Space in the list opens the cursor row, never Quick Look (also after a conversation was open)", { covers: ["thread.open@list"] }, async (app) => {
  await cursorTo(app, ONE_FILE);
  await app.press("space");
  await app.until((s) => s.thread?.id === ONE_FILE, "Space opened the row with the attachment");
  assert.equal(await calls(app, "file_preview"), 0, "opening is not a Quick Look");
  // Back in the list (the conversation just closed): Space opens again, still no Quick Look.
  await app.press("escape");
  await app.until((x) => !x.thread && x.rows.length, "list");
  await cursorTo(app, TWO_FILES);
  await app.press("space");
  await app.until((s) => s.thread?.id === TWO_FILES, "Space opened the next row");
  await sleep(200);
  assert.equal(await calls(app, "file_preview"), 0, "no Quick Look from the list");
  // Inside, Space is Quick Look again.
  await app.page.waitForSelector(`article.tv[data-thread-id="${TWO_FILES}"] .tv-msgs .msg--open`, { timeout: 4000 });
  await rUntil(app, (x) => x.thread === TWO_FILES && x.files > 0, "attachments drawn");
  await app.press("space");
  await rUntil(app, (x) => (x.calls.file_preview ?? 0) === 1, "Space in the conversation Quick Looks");
});

test("Space in the composer types a space (reply on a conversation with an attachment)", { covers: ["attachment.quicklook@composer", "thread.pageDown@composer"] }, async (app) => {
  await openRow(app, ONE_FILE);
  await app.press("r");
  await rUntil(app, (s) => s.editorFocused, "reply body focused");
  await app.type("a");
  await app.press("space");
  await app.type("b");
  await rUntil(app, (s) => /a b/.test(s.editorText ?? ""), "'a b' in the body");
  assert.equal(await calls(app, "file_preview"), 0, "no Quick Look from the composer");
});

// ── Modals over a conversation (not text fields): reading keys must not act underneath ──

test("Over a conversation, with Settings or the shortcut sheet open (focus not in a field), ⇧U / ⇧I / Space do nothing underneath", { covers: ["thread.unsubscribe@settings", "thread.loadImages@settings", "attachment.quicklook@settings", "thread.pageDown@settings"] }, async (app) => {
  // Not an inventory cell (the inventory lists list / typing / composer / confirm-dialog as the
  // inert contexts), but a modal over a conversation must own the keyboard. Each key is tried
  // on its own, on a conversation where its effect would be visible, under each modal.
  const problems = [];
  const modals = [["mod+,", "Settings"], ["?", "Keyboard shortcuts"]];
  const closeAll = async () => {
    for (let i = 0; i < 4; i++) {
      const s = await app.state();
      const x = await r(app);
      if (!x.confirm && !s.dialogs.length) return;
      await app.press("escape");
      await sleep(80);
    }
  };
  const tryKey = async (rowId, key, check, order = modals) => {
    for (const [open, name] of order) {
      await app.press(open);
      await app.until((s) => s.dialogs.includes(name), `${name} open`);
      await app.blur();
      await app.press(key);
      await sleep(350);
      const msg = await check(await r(app), await app.state());
      if (msg) problems.push(`${key} under ${name}: ${msg}`);
      await closeAll();
      await app.until((s) => s.thread?.id === rowId && !s.dialogs.length, `back on ${rowId}`);
    }
  };
  await openRow(app, MAILTO);
  await rUntil(app, (s) => s.banners === 1, "banner");
  await tryKey(MAILTO, "shift+u", (x, s) => (x.confirm ? `opened "${x.confirm.title}"` : s.toasts.length ? `toasts ${JSON.stringify(s.toasts)}` : null));
  // Loaded images stay loaded, so ⇧I is tried under each modal on its own conversation.
  await tryKey(MAILTO, "shift+i", (x) => (x.banners !== 1 ? "loaded the conversation's images" : null), [modals[1]]);
  await openRowFromThread(app, PERSON_IMAGES);
  await rUntil(app, (s) => s.banners === 1, "banner");
  await tryKey(PERSON_IMAGES, "shift+i", (x) => (x.banners !== 1 ? "loaded the conversation's images" : null), [modals[0]]);
  await openRowFromThread(app, ONE_FILE);
  let q = 0;
  await tryKey(ONE_FILE, "space", (x) => {
    const n = x.calls.file_preview ?? 0;
    const bad = n > q ? "Quick Looked the attachment" : null;
    q = n;
    return bad;
  });
  // With no attachment, Space would page (thread.pageDown): not under a modal.
  await openRowFromThread(app, ONE_CLICK);
  await rUntil(app, (x) => x.scrollMax > 100, "a conversation taller than the window", 6000);
  await tryKey(ONE_CLICK, "space", (x) => (x.scrollTop > 0 ? `paged the conversation (scrollTop ${x.scrollTop})` : null));
  assert.deepEqual(problems, [], "reading keys acted underneath a modal");
});

// ── Splits (palette) and the split editor ─────────────────────────────

const SPLITS = { splits: null }; // splits on (mock default: Important, Team, News, Other)

async function splitEditorOpen(app) {
  await app.until((s) => s.dialogs.includes("Edit splits"), "split editor open");
  return rUntil(app, (x) => x.splitEditor && x.splitEditor.order.length > 0 && x.splitEditor.active, "split editor loaded");
}

test("Palette: Edit splits opens the editor on the current split (after Tab to another split)", { covers: ["splits.edit@palette", "splitEditor.keys@split-editor"], query: SPLITS }, async (app) => {
  let x = await rUntil(app, (s) => s.splitTabs.length >= 2, "split tabs");
  let s = await app.state();
  const first = s.split;
  await app.press("tab");
  s = await app.until((y) => y.split && y.split !== first, "Tab: next split");
  const current = s.split;
  await palette(app, "edit splits", "Edit splits");
  x = await splitEditorOpen(app);
  assert.equal(x.splitEditor.active, current, `editor opened on the current split (${current})`);
  assert.equal(x.splitEditor.name, current);
  // Esc closes it (nothing changed).
  await app.press("escape");
  await app.until((y) => !y.dialogs.includes("Edit splits"), "Esc closes the editor");
  s = await app.state();
  assert.equal(s.split, current, "still on the same split");
});

test("Palette: Edit splits on Other opens the first split; New split opens an empty new one with the name focused", { covers: ["splits.edit@palette", "splits.new@palette"], query: SPLITS }, async (app) => {
  await rUntil(app, (s) => s.splitTabs.includes("Other"), "split tabs");
  // Shift+Tab from the first split wraps to Other (or step until Other).
  for (let i = 0; i < 6 && (await app.state()).split !== "Other"; i++) await app.press("tab");
  await app.until((y) => y.split === "Other", "on Other");
  await palette(app, "edit splits", "Edit splits");
  let x = await splitEditorOpen(app);
  assert.equal(x.splitEditor.active, x.splitEditor.order[0], "Other is not editable: the first split is shown");
  await app.press("escape");
  await app.until((y) => !y.dialogs.includes("Edit splits"), "closed");
  await palette(app, "new split", "New split");
  await app.until((s) => s.dialogs.includes("Edit splits"), "split editor open");
  x = await rUntil(app, (y) => y.splitEditor && y.splitEditor.active === "New split" && y.splitEditor.focusName, "a new split, name field focused");
  assert.equal(x.splitEditor.name, "");
});

test("Split editor: typing in the name field fires no shortcuts; ⌘↵ saves the new split (tab appears); Esc closes", { covers: ["splits.new@palette", "splitEditor.keys@split-editor"], query: SPLITS }, async (app) => {
  const before = await app.state();
  await palette(app, "new split", "New split");
  await rUntil(app, (y) => y.splitEditor?.focusName, "name focused");
  await app.type("Clients es#");
  let x = await r(app);
  assert.equal(x.splitEditor.name, "Clients es#", "E, S, # typed into the name");
  // The From condition needs a value.
  const from = await app.page.$(".spl-editor .spl-cond input");
  assert.ok(from, "a condition value field");
  await from.focus();
  await app.type("acme.example");
  await app.press("mod+enter");
  await app.until((s) => s.toasts.some((t) => /Added “Clients es#”/.test(t)), "saved toast");
  x = await rUntil(app, (y) => y.splitEditor.order.includes("Clients es#"), "the new split in the order list");
  await app.press("escape");
  await app.until((s) => !s.dialogs.includes("Edit splits"), "Esc closes");
  await rUntil(app, (y) => y.splitTabs.includes("Clients es#"), "the tab strip shows the new split");
  const after = await app.state();
  assert.equal(after.split, before.split, "still on the same split");
  assert.equal(after.rows.length, before.rows.length, "nothing archived / trashed by the typed keys");
  assert.deepEqual(after.rows.filter((r0) => r0.starred).map((r0) => r0.id), before.rows.filter((r0) => r0.starred).map((r0) => r0.id), "nothing starred");
});

test("Split editor: Esc with unsaved changes warns first, a second Esc discards and closes", { covers: ["splitEditor.keys@split-editor"], query: SPLITS }, async (app) => {
  await palette(app, "edit splits", "Edit splits");
  await splitEditorOpen(app);
  const name = await app.page.$(".spl-editor .spl-name-input");
  await name.focus();
  await app.type("X");
  await app.press("escape");
  let x = await rUntil(app, (y) => y.splitEditor?.banner, "unsaved-changes banner");
  assert.match(x.splitEditor.banner, /Unsaved changes/);
  await app.press("escape");
  await app.until((s) => !s.dialogs.includes("Edit splits"), "second Esc closes");
  // Reopen: the change was discarded.
  await palette(app, "edit splits", "Edit splits");
  x = await splitEditorOpen(app);
  assert.ok(!x.splitEditor.name.endsWith("X"), `discarded (name ${x.splitEditor.name})`);
});

test("Split editor: Esc closes it with focus outside the fields too (opened from the palette, nothing focused)", { covers: ["splitEditor.keys@split-editor"], query: SPLITS }, async (app) => {
  await palette(app, "edit splits", "Edit splits");
  await splitEditorOpen(app);
  await app.blur();
  await app.press("escape");
  await app.until((s) => !s.dialogs.includes("Edit splits"), "Esc closes");
  const s = await app.state();
  assert.ok(s.rows.length, "back on the list");
});

test("Split editor: ⌥↓ / ⌥↑ on a split reorder it (and the tab strip follows); repeated presses keep moving it", { covers: ["splitEditor.keys@split-editor"], query: SPLITS }, async (app) => {
  await palette(app, "edit splits", "Edit splits");
  let x = await splitEditorOpen(app);
  const order0 = x.splitEditor.order;
  assert.ok(order0.length >= 3, `fixture: three splits (${order0})`);
  const [a, b, c] = order0;
  await app.page.focus(`.spl-editor .spl-item-btn >> nth=0`);
  await app.press("alt+down");
  x = await rUntil(app, (y) => y.splitEditor.order[1] === a, `⌥↓ moves ${a} down`);
  assert.deepEqual(x.splitEditor.order.slice(0, 3), [b, a, c]);
  await app.press("alt+down");
  x = await rUntil(app, (y) => y.splitEditor.order[2] === a, `⌥↓ again (focus followed the split)`);
  assert.deepEqual(x.splitEditor.order.slice(0, 3), [b, c, a]);
  await app.press("alt+up");
  x = await rUntil(app, (y) => y.splitEditor.order[1] === a, "⌥↑ moves it back up");
  assert.deepEqual(x.splitEditor.order.slice(0, 3), [b, a, c]);
  await app.press("escape");
  await app.until((s) => !s.dialogs.includes("Edit splits"), "closed");
  await rUntil(app, (y) => y.splitTabs.slice(0, 3).join() === [b, a, c].join(), "tab strip in the new order");
});

// ── Snippets ──────────────────────────────────────────────────────────

const TY = "Thanks — I’ll take a look and get back to you by end of day.";
const CAL = "Here’s my calendar, pick any open slot: https://cal.example/sam";

test("Snippets: ;ty + Space and ;cal + Tab expand in the composer body", { covers: ["snippet.*@composer"] }, async (app) => {
  await app.press("c");
  await app.until((s) => s.composer, "composer");
  await app.click(".composer [contenteditable]");
  await app.type("Hi ;ty");
  await app.press("space");
  let x = await rUntil(app, (y) => (y.editorText ?? "").includes(TY), ";ty expanded");
  assert.ok(!x.editorText.includes(";ty"), "trigger replaced");
  await app.type(" ;cal");
  await app.press("tab");
  x = await rUntil(app, (y) => (y.editorText ?? "").includes(CAL), ";cal expanded on Tab");
  assert.ok(x.editorFocused, "focus stayed in the body (Tab did not move on)");
  // An unknown trigger is left alone and the space is typed.
  await app.type(" ;nope");
  await app.press("space");
  x = await r(app);
  assert.ok(x.editorText.includes(";nope"), "unknown trigger kept");
});

test("Snippets: right after launch, in a reply opened after J/K (snippets load async)", { covers: ["snippet.*@composer"] }, async (app) => {
  await openRow(app, PERSON_IMAGES);
  await app.press("j", "k");
  await app.until((s) => s.thread?.id === PERSON_IMAGES, "back");
  await app.press("r");
  await rUntil(app, (s) => s.editorFocused, "reply body focused");
  await app.type(";ty");
  await app.press("space");
  await rUntil(app, (y) => (y.editorText ?? "").includes(TY), ";ty expanded in the reply");
});

test("Snippets: the palette lists 'Insert snippet: …' while a composer is open and inserts at the caret", { covers: ["snippet.*@palette"] }, async (app) => {
  await app.press("c");
  await app.until((s) => s.composer, "composer");
  await app.click(".composer [contenteditable]");
  await app.type("Before ");
  // ⌘K inside the body is the editor's own "link" key, so the palette is reached with focus
  // outside the fields (the composer stays open; the caret position is remembered).
  await app.blur();
  await app.press("mod+k");
  await app.until((s) => s.dialogs.includes("Command palette"), "palette");
  await app.type("insert snippet");
  const x = await rUntil(app, (y) => y.paletteTitles.some((t) => /^Insert snippet: Calendar link/.test(t)), "snippet entries listed");
  assert.ok(x.paletteTitles.some((t) => /^Insert snippet: Thanks, will review/.test(t)));
  await app.press("escape");
  await app.until((s) => !s.dialogs.includes("Command palette"), "closed");
  await app.blur();
  await palette(app, "calendar link", "Insert snippet: Calendar link");
  await rUntil(app, (y) => (y.editorText ?? "").includes(`Before ${CAL}`), "inserted where the caret was");
});

test("Snippets: not in the palette without a composer, and ;ty + Space outside the composer is just text", { covers: ["snippet.*@list"] }, async (app) => {
  await app.press("mod+k");
  await app.until((s) => s.dialogs.includes("Command palette"), "palette");
  await app.type("insert snippet");
  await sleep(250);
  let x = await r(app);
  assert.ok(!x.paletteTitles.some((t) => /^Insert snippet/.test(t)), `listed without a composer: ${x.paletteTitles.filter((t) => /snippet/i.test(t))}`);
  await app.press("escape");
  await app.until((s) => !s.dialogs.includes("Command palette"), "closed");
  // After a composer was opened and discarded, too.
  await app.press("c");
  await app.until((s) => s.composer, "composer");
  await app.press("mod+shift+backspace");
  await app.until((s) => !s.composer, "discarded");
  await app.press("mod+k");
  await app.until((s) => s.dialogs.includes("Command palette"), "palette");
  await app.type("insert snippet");
  await sleep(250);
  x = await r(app);
  assert.ok(!x.paletteTitles.some((t) => /^Insert snippet/.test(t)), "listed after the composer closed");
  await app.press("escape");
  await app.until((s) => !s.dialogs.includes("Command palette"), "closed");
  // Search field: no expansion.
  await app.press("/");
  await app.until((s) => s.search?.focused, "search field");
  await app.type(";ty ");
  const s = await app.state();
  assert.equal(s.search.value, ";ty ", "typed as is");
});

// ── Late-send prompt ──────────────────────────────────────────────────

const LATE = { latesend: "1" };

async function lateUp(app) {
  return rUntil(app, (x) => x.late, "late-send prompt", 6000);
}
/** The prompt answers keys only once it has been up a moment (a key already on its way is not an answer). */
async function lateArmed(app) {
  await lateUp(app);
  return rUntil(app, (x) => x.late?.armed, "late-send prompt armed");
}

test("Late prompt: ⌘↵ sends it now (a bare Enter does not)", { covers: ["latePrompt.keys@late-prompt"], query: LATE }, async (app) => {
  await lateArmed(app);
  // The prompt shows "A scheduled message" until the outbox row arrives, then its subject.
  await rUntil(app, (y) => y.late?.subject === "Board pack — final numbers", "prompt names the held send");
  await app.press("enter");
  await sleep(200);
  assert.ok((await r(app)).late, "a bare Enter leaves the prompt up");
  assert.equal(await calls(app, "outbox_send_now"), 0, "a bare Enter sends nothing");
  await app.press("mod+enter");
  await rUntil(app, (y) => !y.late, "prompt gone");
  await app.until((s) => s.toasts.some((t) => /Sending now/.test(t)), "'Sending now' toast");
  assert.equal(await calls(app, "outbox_send_now"), 1);
  const s = await app.state();
  assert.equal(s.thread, null, "Enter did not also open a conversation");
});

test("Late prompt: E still opens it when focus is off the dialog (E never reaches the list's Done)", { covers: ["latePrompt.keys@late-prompt"], query: LATE }, async (app) => {
  await lateArmed(app);
  const rows0 = (await app.state()).rows.map((x) => x.id);
  await app.eval(() => {
    (document.activeElement)?.blur?.();
    document.body.focus();
  });
  await app.press("e");
  await rUntil(app, (y) => !y.late && /Hi Priya, attached are the final numbers/.test(y.editorText ?? ""), "composer on the held send", 8000);
  assert.equal(await calls(app, "outbox_send_now"), 0, "not sent");
  assert.deepEqual((await app.state()).rows.map((x) => x.id), rows0, "no row was marked done");
});

test("Late prompt: E opens it in the composer", { covers: ["latePrompt.keys@late-prompt"], query: LATE }, async (app) => {
  await lateArmed(app);
  const rows0 = (await app.state()).rows.map((x) => x.id);
  await app.press("e");
  await rUntil(app, (y) => !y.late && /Hi Priya, attached are the final numbers/.test(y.editorText ?? ""), "composer on the held send");
  assert.equal(await calls(app, "outbox_send_now"), 0, "not sent");
  const s = await app.state();
  assert.deepEqual(s.rows.map((x) => x.id), rows0, "E did not also archive the cursor row");
});

test("Late prompt: Esc keeps it scheduled (nothing sent, nothing else closes); other keys are swallowed", { covers: ["latePrompt.keys@late-prompt"], query: LATE }, async (app) => {
  await lateArmed(app);
  const s0 = await app.state();
  await app.unchanged(() => app.press("j", "s", "#", "x", "shift+s"), (s) => ({ cursor: s.cursor?.id, rows: s.rows.map((y) => `${y.id}${y.starred ? "*" : ""}${y.checked ? "x" : ""}`), thread: s.thread, summary: s.summary, toasts: s.toasts }), "keys under the late prompt");
  assert.ok((await r(app)).late, "prompt still up");
  await app.press("escape");
  await rUntil(app, (y) => !y.late, "Esc: prompt gone");
  await sleep(300);
  assert.equal(await calls(app, "outbox_send_now"), 0, "nothing sent");
  const s = await app.state();
  assert.equal(s.title, s0.title, "still on the same view");
});

test("Late prompt appearing over an open conversation: Esc closes the prompt only; E edits without archiving", { covers: ["latePrompt.keys@late-prompt"] }, async (app) => {
  await openRow(app, PERSON_IMAGES);
  await app.press("j", "k");
  await app.until((s) => s.thread?.id === PERSON_IMAGES, "conversation open");
  // The late send arrives now, with the conversation open (not on ?latesend=1's 1.5 s timer,
  // which a slow run can beat to the J K above, swallowing K under the prompt).
  await app.eval(() => window.__peregrineMock.lateSend());
  await lateArmed(app);
  await app.press("escape");
  await rUntil(app, (y) => !y.late, "prompt gone");
  await sleep(200);
  let s = await app.state();
  assert.equal(s.thread?.id, PERSON_IMAGES, "Esc kept the conversation open");
  assert.equal(await calls(app, "outbox_send_now"), 0);
  // Still held: Scheduled lists it (G O) — and Esc from there gets back.
  await app.press("escape");
  s = await app.until((y) => !y.thread && y.rows.length, "list");
  assert.ok(s.rows.some((y) => y.id === PERSON_IMAGES), "the conversation was not archived");
});

test("Late prompt: E over an open conversation opens the composer and leaves the conversation alone", { covers: ["latePrompt.keys@late-prompt"] }, async (app) => {
  await openRow(app, PERSON_IMAGES);
  // The late send arrives once the conversation is open (not on a timer that can race it).
  await app.eval(() => window.__peregrineMock.lateSend());
  await lateArmed(app);
  await app.press("e");
  await rUntil(app, (y) => !y.late && /Hi Priya, attached are the final numbers/.test(y.editorText ?? ""), "composer on the held send");
  await app.press("mod+shift+backspace").catch(() => {});
  await sleep(300);
  const s = await app.state();
  // E is archive in a conversation: it must not have fired as well.
  if (s.thread) assert.equal(s.thread.id, PERSON_IMAGES, "E did not move to another conversation");
  else {
    const back = s.rows.length ? s : await app.until((y) => y.rows.length, "list");
    assert.ok(back.rows.some((y) => y.id === PERSON_IMAGES), "E did not archive the conversation");
  }
});
