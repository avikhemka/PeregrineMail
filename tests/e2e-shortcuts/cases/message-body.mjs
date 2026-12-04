// Message bodies: links, keys after a click into the body, selection and ⌘C.
//
// A message renders in an <iframe sandbox> without allow-scripts (MailFrame.tsx). WebKit — the
// engine the app runs in — never runs listeners on such a frame, wherever they were added, so
// nothing here may rely on the frame's events (Chromium would run them; these cases run in
// both engines so a Chromium-only path cannot pass unnoticed):
//   - a link click is a new-window request (target=_blank); the app (links.rs) opens it in the
//     default browser. In the browser it is a popup page with the link's URL; the app's own page
//     never navigates.
//   - a click into the body moves focus into the frame; the app hands it back at once, so every
//     shortcut keeps working, and the selection inside the frame survives (⌘C copies it).
//
// Fixture: t1a-acc2 (letters@thelongread) is a newsletter with "Read more" links and text.

import { test, assert } from "../lib/harness.mjs";

const NEWSLETTER = "t1a-acc2";
const URL_UNSUB = "t0-acc2";

/** External hosts answer with a stub page: a popup has the link's URL and loads nothing real. */
async function stubExternal(app) {
  await app.page.context().route(/^https?:\/\/(?!127\.0\.0\.1[:/])/, (r) => r.fulfill({ contentType: "text/html", body: "<title>external</title>external" }));
}

async function cursorTo(app, id) {
  const s = await app.state();
  const target = s.rows.find((x) => x.id === id);
  assert.ok(target, `row ${id} not in the list (fixture changed?): ${s.rows.map((x) => x.id).join(", ")}`);
  const delta = target.index - s.cursor.index;
  for (let i = 0; i < Math.abs(delta); i++) await app.press(delta > 0 ? "j" : "k");
  return app.until((x) => x.cursor?.id === id, `cursor on ${id}`);
}

/** The newest open message's frame in the visible conversation (not the hidden pre-render). */
const FRAME = "article.tv .tv-msgs:not(.tv-prerender) .msg--open .mail-frame iframe";

async function openRow(app, id) {
  await cursorTo(app, id);
  await app.openThread();
  await app.page.waitForSelector(`article.tv[data-thread-id="${id}"] ${FRAME.slice("article.tv ".length)}`, { timeout: 4000 });
  const frame = app.page.frameLocator(FRAME).last();
  await frame.locator("#pg-root").waitFor({ timeout: 4000 });
  return frame;
}

const frameFocused = (app) => app.eval(() => document.activeElement instanceof HTMLIFrameElement);
const pageUrl = (app) => app.page.url();

/** A mouse click on text in the open message, then wait until the app has focus again. */
async function clickBody(app) {
  const frame = app.page.frameLocator(FRAME).last();
  await frame.locator("#pg-root").waitFor({ timeout: 4000 });
  const text = frame.locator("#pg-root p:not(:has(a)), #pg-root div:not(:has(*))").first();
  await text.click({ position: { x: 4, y: 4 } });
  await app.page.waitForFunction(() => !(document.activeElement instanceof HTMLIFrameElement), null, { timeout: 2000 });
}

/** Click a link with `opts` and return the page it opened (and that the app did not move). */
async function clickLink(app, link, opts) {
  const before = pageUrl(app);
  const href = await link.evaluate((a) => a.href);
  const popup = app.page.context().waitForEvent("page", { timeout: 5000 });
  await link.click(opts);
  const p = await popup;
  await p.waitForURL((u) => u.href === href, { timeout: 5000, waitUntil: "commit" }).catch((e) => {
    throw new Error(`the new window shows ${p.url()}, not ${href} (${opts ? JSON.stringify(opts) : "click"}): ${e.message.split("\n")[0]}`);
  });
  assert.equal(pageUrl(app), before, "the app page did not navigate");
  await p.close();
  return href;
}

test("A link in a message opens in a new browser window with its URL; the app stays on the conversation", async (app) => {
  await stubExternal(app);
  const frame = await openRow(app, NEWSLETTER);
  const link = frame.locator("#pg-root a[href]").first();
  const href = await clickLink(app, link);
  assert.match(href, /^https:\/\//);
  const s = await app.state();
  assert.equal(s.thread?.id, NEWSLETTER, "still in the conversation");
  // And the keys still work afterwards.
  await app.press("escape");
  await app.until((x) => !x.thread, "Esc back to the list");
});

test("⌘-click and middle-click on a message link open it too", async (app) => {
  await stubExternal(app);
  const frame = await openRow(app, NEWSLETTER);
  const link = frame.locator("#pg-root a[href]").first();
  // Playwright's WebKit loads a ⌘-click window outside request routing, so a link to a host
  // that does not resolve (the fixture's *.example) never commits there. Point the link at the
  // test server instead (a page that is not the app's): the click → new window → URL path is
  // the same, and nothing leaves the machine.
  await link.evaluate((a) => (a.href = `${location.origin}/__external/link.txt`));
  await clickLink(app, link, { modifiers: ["Meta"] });
  await clickLink(app, link, { button: "middle" });
  assert.equal((await app.state()).thread?.id, NEWSLETTER, "still in the conversation");
});

test("After a click on text in a message: S, J, K, E, #, Esc all work", async (app) => {
  let s = await app.state();
  const [a, b, c] = s.rows;
  await app.openThread();
  await clickBody(app);
  await app.press("s");
  await app.until((x) => x.openFlags?.headerStar, "S starred the open conversation");
  await clickBody(app);
  await app.press("j");
  await app.until((x) => x.thread?.id === b.id, "J opened the next conversation");
  await clickBody(app);
  await app.press("k");
  await app.until((x) => x.thread?.id === a.id, "K went back");
  await clickBody(app);
  await app.press("e");
  s = await app.until((x) => x.thread && x.thread.id !== a.id, "E archived and moved on");
  assert.equal(s.thread.id, b.id);
  await clickBody(app);
  await app.press("#");
  await app.until((x) => x.thread && x.thread.id === c.id, "# trashed and moved on");
  await clickBody(app);
  await app.press("escape");
  s = await app.until((x) => !x.thread && x.rows.length, "Esc back to the list");
  assert.ok(!s.rows.some((r) => r.id === a.id || r.id === b.id), "archived and trashed rows left the Inbox");
});

/** Drag-select the first plain paragraph of the newsletter; returns its locator and the text. */
async function selectInMessage(app) {
  const frame = await openRow(app, NEWSLETTER);
  const p = frame.locator("#pg-root p:not(:has(a))").first();
  const box = await p.boundingBox();
  assert.ok(box && box.width > 60, "a paragraph to select");
  const y = box.y + Math.min(8, box.height / 2);
  await app.drag({ x: box.x + 2, y }, { x: box.x + box.width - 2, y });
  await app.page.waitForFunction(() => !(document.activeElement instanceof HTMLIFrameElement), null, { timeout: 2000 });
  const selected = await p.evaluate((el) => el.ownerDocument.getSelection().toString());
  assert.ok(selected.trim().length > 10, `text selected in the message (got ${JSON.stringify(selected)})`);
  assert.equal(await frameFocused(app), false, "focus is back in the app");
  return { p, selected };
}

/** ⌘C, and what the copy put on the clipboard: read off the copy event (the app's handler runs
 *  on the document; this one on the window, after it), so the test never touches the real
 *  clipboard. `prevented` = the app filled the clipboard itself. */
async function copyNow(app) {
  await app.eval(() => {
    window.__pgCopied = null;
    if (!window.__pgCopyHooked) {
      window.__pgCopyHooked = true;
      window.addEventListener("copy", (e) => {
        const t = e.target;
        window.__pgCopied = { text: e.clipboardData?.getData("text/plain") ?? null, prevented: e.defaultPrevented, target: t?.tagName ?? null };
      });
    }
  });
  await app.press("mod+c");
  const copied = await app.eval(() => window.__pgCopied);
  assert.ok(copied, "⌘C fired a copy");
  return copied;
}

test("Drag-select text in a message, ⌘C copies that text; J still works after", async (app) => {
  const { p, selected } = await selectInMessage(app);
  const copied = await copyNow(app);
  assert.equal(copied.text, selected, "the message selection is what was copied");
  assert.ok(copied.prevented, "the app filled the clipboard itself");
  // The selection is still there, and the keys still work.
  assert.equal(await p.evaluate((el) => el.ownerDocument.getSelection().toString()), selected, "selection kept");
  const s = await app.state();
  await app.press("j");
  await app.until((x) => x.thread && x.thread.id !== s.thread.id, "J moved on");
});

test("With text selected in a message, ⌘C in a field copies the field's text, not the message", async (app) => {
  await selectInMessage(app);
  // ⌘K: the palette input takes focus by keyboard (no mouse press in the app).
  await app.press("mod+k");
  await app.until((x) => x.focus?.editable, "focus in the palette input");
  await app.page.keyboard.type("zebra");
  await app.press("mod+a");
  const sel = await app.eval(() => {
    const a = document.activeElement;
    return { tag: a.tagName, text: a.value?.slice(a.selectionStart, a.selectionEnd) };
  });
  assert.deepEqual(sel, { tag: "INPUT", text: "zebra" }, "the typed text is selected in the input");
  const copied = await copyNow(app);
  assert.equal(copied.target, "INPUT", "the copy is the input's");
  assert.equal(copied.prevented, false, "the browser copies the input's selection; the app stays out of it");
});

test("Text selected in a message stays copyable after a click elsewhere in the conversation", async (app) => {
  const { p, selected } = await selectInMessage(app);
  // A press on the conversation header: not a field, no text of the app's own selected.
  const head = await app.page.locator("article.tv .tv-head").first().boundingBox();
  assert.ok(head, "the conversation header");
  await app.page.mouse.click(head.x + head.width - 4, head.y + 2);
  assert.equal(await app.eval(() => document.getSelection().toString()), "", "no app selection");
  assert.equal(await p.evaluate((el) => el.ownerDocument.getSelection().toString()), selected, "the message text is still selected");
  const copied = await copyNow(app);
  assert.equal(copied.text, selected, "⌘C copies what is still highlighted");
  assert.ok(copied.prevented, "the app filled the clipboard itself");
});

test("Links Peregrine draws outside the message open in the browser: the unsubscribe page", async (app) => {
  await stubExternal(app);
  await cursorTo(app, URL_UNSUB);
  await app.openThread();
  await app.page.waitForSelector("article.tv .unsub-btn", { timeout: 4000 });
  const popup = app.page.context().waitForEvent("page", { timeout: 5000 });
  const before = pageUrl(app);
  await app.page.click("article.tv .unsub-btn");
  // The confirm dialog: Enter opens the page (window.open in the browser, the opener plugin in the app).
  await app.page.waitForSelector(".confirm[role=alertdialog]", { timeout: 4000 });
  await app.press("enter");
  const p = await popup;
  await p.waitForURL(/^https:\/\/cartwheel\.example\//, { timeout: 5000 });
  assert.equal(pageUrl(app), before, "the app page did not navigate");
});

test("Links Peregrine draws outside the message open in the browser: an invitation's Join button", async (app) => {
  await stubExternal(app);
  // Calendar reminders carry an invitation (a cancelled one has no Join button): the first one with it.
  let join = null;
  for (const id of ["t0-acc2", "t4r-acc2", "t87-acc1"]) {
    await cursorTo(app, id);
    await app.openThread();
    await app.page.waitForSelector("article.tv .invite", { timeout: 4000 });
    if (await app.page.$("article.tv .invite-join")) {
      join = id;
      break;
    }
    await app.press("escape");
    await app.until((x) => !x.thread, "back to the list");
  }
  assert.ok(join, "a reminder with a Join button in the fixture");
  const url = (await app.page.getAttribute("article.tv .invite-join", "data-tip")).replace(/^Open (\S+) in your browser$/, "$1");
  const before = pageUrl(app);
  const popup = app.page.context().waitForEvent("page", { timeout: 5000 });
  await app.page.click("article.tv .invite-join");
  const p = await popup;
  await p.waitForURL(url, { timeout: 5000, waitUntil: "commit" });
  assert.equal(pageUrl(app), before, "the app page did not navigate");
  assert.equal((await app.state()).thread?.id, join, "still in the conversation");
});
