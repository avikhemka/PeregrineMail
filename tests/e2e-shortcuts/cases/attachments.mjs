// attachments (docs/attachments.md): the attachment cursor in a conversation (A, ← / →, Space,
// ⇧Space, Enter, ⌘S, ⇧⌘S), the Quick Look panel (the mock's stub: [data-mock-preview], which,
// like the real panel when it is key, takes every key), safe opening of programs, and the
// composer's attachment chips (a forward's chips, ⇧⌘A, ⌥⌘A, the chip keys, files still
// downloading, files on earlier messages).
//
// Fixture (?threads=300, splits off, ?attach=multi): t5-acc1 ("me + Uma") has 7 messages, the
// first and the latest shown (the rest behind "5 earlier messages"); its latest message carries
// two files and ?attach=multi gives its first (folded) message two more:
//   order in the conversation: m0:f0 (…_A.pdf), m0:f1 (…_B.xlsx), m6:f0, m6:f1.

import { test, assert } from "../lib/harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T = "t5-acc1";
const F = { a: `${T}:m0:f0`, b: `${T}:m0:f1`, c: `${T}:m6:f0`, d: `${T}:m6:f1` };
const ALL = [F.a, F.b, F.c, F.d];
const MULTI = { attach: "multi" };

/** What the attachment features show, read off the DOM and the mock. */
function attProbe() {
  const a = document.querySelector("article.tv[data-thread-id]");
  const act = document.activeElement;
  const m = window.__peregrineMock;
  const cmp = document.querySelector("section.composer");
  const txt = (el) => (el ? el.textContent.replace(/\s+/g, " ").trim() : null);
  return {
    thread: a?.getAttribute("data-thread-id") ?? null,
    focused: act?.closest?.("[data-file-id]")?.getAttribute("data-file-id") ?? null,
    keycap: a?.querySelector(".file--target [data-file-id]")?.getAttribute("data-file-id") ?? null,
    files: a ? [...a.querySelectorAll(".tv-msgs:not(.tv-prerender) [data-file-id]")].map((e) => e.getAttribute("data-file-id")) : [],
    openMsgs: a ? [...a.querySelectorAll(".tv-msgs:not(.tv-prerender) > .msg--open")].map((e) => e.getAttribute("data-mid")) : [],
    clips: a ? a.querySelectorAll(".msg-clip").length : 0,
    scrollTop: a ? Math.round(a.scrollTop) : null,
    previews: m.previews(),
    preview: m.preview(),
    opened: m.opened(),
    saved: m.saved(),
    calls: m.calls(),
    confirm: txt(document.querySelector(".confirm[role=alertdialog] .confirm-title")),
    composer: cmp?.getAttribute("aria-label") ?? null,
    chips: cmp ? [...cmp.querySelectorAll(".cmp-att:not(.cmp-att--earlier)")].map((li) => ({ name: txt(li.querySelector(".cmp-att-name")), state: /cmp-att--(\w+)/.exec(li.className)?.[1], id: li.querySelector("[data-att-id]")?.getAttribute("data-att-id") })) : [],
    earlier: txt(cmp?.querySelector(".cmp-att--earlier .cmp-att-name")),
    chipFocus: act?.closest?.(".cmp-att")?.querySelector(".cmp-att-name")?.textContent ?? null,
    bodyFocused: !!cmp && act?.isContentEditable === true,
    problem: txt(cmp?.querySelector(".cmp-problem")),
    note: txt(cmp?.querySelector(".cmp-atts-note")),
  };
}
const p = (app) => app.eval(attProbe);
async function pUntil(app, pred, what, timeout = 4000) {
  const end = Date.now() + timeout;
  let last;
  for (;;) {
    last = await p(app);
    if (pred(last)) return last;
    if (Date.now() > end) throw new Error(`Timed out after ${timeout} ms waiting for: ${what}\nlast: ${JSON.stringify({ ...last, calls: undefined })}`);
    await sleep(40);
  }
}

async function cursorTo(app, id) {
  const s = await app.until((x) => x.rows.some((r) => r.id === id), `row ${id} in the Inbox`);
  const idx = s.rows.findIndex((r) => r.id === id);
  const cur = s.rows.findIndex((r) => r.id === s.cursor?.id);
  for (let i = Math.max(0, cur); i < idx; i++) await app.press("j");
  await app.until((x) => x.cursor?.id === id, `cursor on ${id}`);
}
async function openRow(app, id) {
  await cursorTo(app, id);
  await app.openThread();
  await app.page.waitForSelector(`article.tv[data-thread-id="${id}"] .tv-msgs .msg--open`, { timeout: 4000 });
  return pUntil(app, (x) => x.thread === id && x.files.length > 0, `conversation ${id} with its attachments drawn`);
}

// ── the cursor, Space and the panel ───────────────────────────────────

test("Space previews the marked chip with every attachment in the panel; → then Space previews file 2; the panel's arrows move the cursor behind it", { query: MULTI, covers: ["attachment.quicklook@thread", "attachment.quicklook@attachments", "attachment.next@attachments", "previewPanel.keys@preview"] }, async (app) => {
  let s = await openRow(app, T);
  assert.deepEqual(s.files, [F.c, F.d], "the folded first message's files are not drawn");
  assert.equal(s.clips, 1, "the folded message shows a paperclip");
  assert.equal(s.keycap, F.c, "Space keycap on the latest message's first file");
  await app.press("space");
  s = await pUntil(app, (x) => x.preview.open, "Quick Look open");
  assert.deepEqual(s.previews.at(-1), { keys: ALL, index: 2 }, "the panel holds every attachment, opened at the marked one");
  assert.equal(s.focused, F.c, "the previewed chip has focus");
  // The panel is key: J, E do nothing underneath; Esc closes it and focus stays.
  await app.press("j", "e");
  await sleep(150);
  s = await p(app);
  assert.equal(s.thread, T, "J / E did nothing while the panel was open");
  assert.ok(s.preview.open);
  await app.press("escape");
  s = await pUntil(app, (x) => !x.preview.open, "Esc closed the panel");
  assert.equal(s.thread, T, "the conversation stays");
  assert.equal(s.focused, F.c, "focus stays on the chip last shown");
  // The owner's case: the second file.
  await app.press("right");
  s = await pUntil(app, (x) => x.focused === F.d && x.keycap === F.d, "→ moved to file 2; the keycap follows focus");
  await app.press("space");
  s = await pUntil(app, (x) => x.preview.open && x.preview.index === 3, "Space previews file 2");
  assert.deepEqual(s.previews.at(-1), { keys: ALL, index: 3 });
  // The panel's own → wraps to the first message's file: the cursor follows (that message opens).
  await app.press("right");
  s = await pUntil(app, (x) => x.preview.index === 0 && x.focused === F.a, "panel → : cursor on the first message's file");
  assert.ok(s.openMsgs.includes(`${T}:m0`), "the folded message expanded behind the panel");
  await app.press("left");
  s = await pUntil(app, (x) => x.preview.index === 3 && x.focused === F.d, "panel ← back");
  await app.press("space");
  s = await pUntil(app, (x) => !x.preview.open, "Space closed the panel");
  assert.equal(s.focused, F.d);
});

test("The eye on file 2 previews it and focuses it: Space then toggles file 2, never file 1", { query: MULTI, covers: ["attachment.quicklook@attachments"] }, async (app) => {
  await openRow(app, T);
  await app.page.hover(`[data-file-id="${F.d}"]`);
  await app.page.click(`li.file:has([data-file-id="${F.d}"]) .file-act >> nth=0`);
  let s = await pUntil(app, (x) => x.preview.open && x.preview.index === 3, "the eye previews file 2");
  assert.equal(s.focused, F.d);
  await app.press("space");
  s = await pUntil(app, (x) => !x.preview.open, "Space closes file 2's preview");
  await app.press("space");
  s = await pUntil(app, (x) => x.preview.open, "Space again");
  assert.equal(s.previews.at(-1).index, 3, "file 2 again, not file 1");
  assert.ok(!s.previews.some((v) => v.index === 2), "file 1 was never previewed");
});

test("A goes to the attachments, again moves on across messages and wraps; ← goes back", { query: MULTI, covers: ["attachment.focus@thread", "attachment.focus@attachments", "attachment.prev@attachments"] }, async (app) => {
  let s = await openRow(app, T);
  assert.equal(s.focused, null);
  await app.press("a");
  s = await pUntil(app, (x) => x.focused === F.c, "A: the current (latest) message's first file");
  await app.press("a");
  s = await pUntil(app, (x) => x.focused === F.d, "A again: the next");
  await app.press("a");
  s = await pUntil(app, (x) => x.focused === F.a, "A wraps to the first message's file");
  assert.ok(s.openMsgs.includes(`${T}:m0`), "its folded message expanded");
  await app.press("left");
  s = await pUntil(app, (x) => x.focused === F.d, "← wraps back to the last file");
  await app.press("left", "left");
  s = await pUntil(app, (x) => x.focused === F.b, "← twice: into the first message");
  // N (next message) drops the attachment cursor.
  await app.press("n");
  s = await pUntil(app, (x) => x.focused === null, "moving to another message drops chip focus");
});

test("Without a chip focused ← / → do nothing for attachments", { query: MULTI, covers: ["attachment.next@thread", "attachment.prev@thread"] }, async (app) => {
  await openRow(app, T);
  const pick = (x) => [x.focused, x.thread, x.openMsgs, x.previews.length];
  const before = pick(await p(app));
  await app.press("right", "left", "right");
  await sleep(400);
  assert.deepEqual(pick(await p(app)), before, "arrows with no chip focused changed nothing");
});

test("Space with the marked chip off screen pages down; once it is on screen Space previews; ⇧Space pages up", { query: MULTI, covers: ["thread.pageDown@thread", "thread.pageUp@thread", "attachment.quicklook@thread"] }, async (app) => {
  await app.page.setViewportSize({ width: 1100, height: 330 });
  let s = await openRow(app, T);
  await sleep(300);
  s = await p(app);
  const visible = await app.eval((id) => {
    const el = document.querySelector(`[data-file-id="${id}"]`);
    const pane = document.querySelector("article.tv");
    const r = el.getBoundingClientRect();
    const b = pane.getBoundingClientRect();
    return r.top >= b.top && r.bottom <= b.bottom;
  }, F.c);
  assert.equal(visible, false, "fixture: the attachments start below the fold");
  const top0 = s.scrollTop;
  await app.press("space");
  s = await pUntil(app, (x) => x.scrollTop > top0, "Space paged down");
  assert.equal(s.previews.length, 0, "no preview while the chip is off screen");
  for (let i = 0; i < 8 && !(await p(app)).previews.length; i++) {
    await app.press("space");
    await sleep(120);
  }
  s = await pUntil(app, (x) => x.previews.length === 1 && x.preview.open, "Space previewed once the chip came on screen");
  await app.press("escape");
  s = await pUntil(app, (x) => !x.preview.open, "panel closed");
  const top1 = s.scrollTop;
  await app.blur();
  await app.press("shift+space");
  await pUntil(app, (x) => x.scrollTop < top1, "⇧Space paged up");
});

test("⌘S saves the focused attachment, else the current message's; ⇧⌘S saves the whole conversation", { query: MULTI, covers: ["attachment.save@thread", "attachment.save@attachments", "attachment.saveAll@thread"] }, async (app) => {
  await openRow(app, T);
  await app.press("mod+s");
  let s = await pUntil(app, (x) => x.saved.length === 1, "⌘S with no chip focused");
  assert.deepEqual(s.saved[0], [F.c, F.d], "the current (latest) message's files");
  await app.until((x) => x.toasts.some((t) => /^Saved 2 attachments to Downloads/.test(t)), "toast: Saved 2 attachments to Downloads");
  await app.press("a", "a");
  await pUntil(app, (x) => x.focused === F.d, "chip 2 focused");
  await app.press("mod+s");
  s = await pUntil(app, (x) => x.saved.length === 2, "⌘S on a chip");
  assert.deepEqual(s.saved[1], [F.d], "only the focused file");
  await app.until((x) => x.toasts.some((t) => /^Saved .+ to Downloads/.test(t)), "toast names the file");
  await app.press("mod+shift+s");
  s = await pUntil(app, (x) => x.saved.length === 3, "⇧⌘S");
  assert.deepEqual(s.saved[2], ALL, "every attachment of the conversation");
  await app.until((x) => x.toasts.some((t) => /^Saved 4 attachments to Downloads/.test(t)), "toast: Saved 4 attachments");
});

test("Enter on a chip opens it; a program asks first, Enter and Esc cancel, Open anyway opens; Enter with no chip focused is Reply all", { query: { attach: "program" }, covers: ["attachmentChip.enter@attachments", "attachmentChip.enter@thread", "confirmDialog.keys@confirm-dialog"] }, async (app) => {
  await openRow(app, T);
  await app.press("a", "left");
  let s = await pUntil(app, (x) => x.focused === F.b, "on update.command");
  await app.press("enter");
  s = await pUntil(app, (x) => x.confirm === "Open “update.command”?", "Open asks first");
  await app.press("enter");
  s = await pUntil(app, (x) => !x.confirm, "Enter cancels (the safe default)");
  assert.deepEqual(s.opened, [], "nothing opened");
  await app.press("enter");
  await pUntil(app, (x) => !!x.confirm, "asks again");
  await app.press("escape");
  s = await pUntil(app, (x) => !x.confirm, "Esc cancels");
  assert.equal(s.thread, T, "Esc closed only the dialog");
  await app.press("enter");
  await pUntil(app, (x) => !!x.confirm, "asks again");
  await app.page.click(".confirm .btn:has-text('Open anyway')");
  s = await pUntil(app, (x) => x.opened.includes(F.b), "Open anyway opens it");
  // A document opens at once.
  await app.page.focus(`[data-file-id="${F.a}"]`);
  await app.press("enter");
  s = await pUntil(app, (x) => x.opened.includes(F.a), "Enter opens a PDF with no question");
  assert.equal(s.composer, null, "Enter on a chip is not Reply all");
  await app.blur();
  await app.press("enter");
  await pUntil(app, (x) => x.composer === "Reply all", "no chip focused: Enter is Reply all");
});

test("Palette: Open attachment and Save attachment as… act on the marked attachment", { query: MULTI, covers: ["attachment.open@palette", "attachment.saveAs@palette"] }, async (app) => {
  await openRow(app, T);
  const run = async (q, title) => {
    await app.press("mod+k");
    await app.until((x) => x.dialogs.includes("Command palette"), "palette open");
    await app.type(q);
    await app.page.waitForFunction((t) => document.querySelector(".pal .pal-row.is-active .pal-title")?.textContent?.startsWith(t), title, { timeout: 3000 });
    await app.press("enter");
    await app.until((x) => !x.dialogs.includes("Command palette"), "palette closed");
  };
  await run("Open attachment", "Open attachment");
  await pUntil(app, (x) => x.opened.includes(F.c), "opened the marked file");
  const n0 = (await p(app)).calls.file_save ?? 0;
  await run("Save attachment as", "Save attachment as");
  await pUntil(app, (x) => (x.calls.file_save ?? 0) === n0 + 1, "Save as… asked (file_save without a path)");
});

test("Attachment keys do nothing in the list, in a text field or in the composer", { query: MULTI, covers: ["attachment.focus@list", "attachment.focus@typing", "attachment.focus@composer", "attachment.next@list", "attachment.next@typing", "attachment.next@composer", "attachment.prev@list", "attachment.prev@typing", "attachment.prev@composer", "attachment.save@list", "attachment.save@typing", "attachment.save@composer", "attachment.saveAll@list", "attachment.saveAll@typing", "attachment.saveAll@composer", "thread.pageUp@list", "thread.pageUp@typing", "thread.pageUp@composer"] }, async (app) => {
  // List.
  await cursorTo(app, T);
  let s0 = await app.state();
  await app.press("a", "right", "left", "mod+s", "mod+shift+s", "shift+space");
  await sleep(200);
  let s = await p(app);
  let st = await app.state();
  assert.equal(st.thread, null, "nothing opened");
  assert.equal(st.cursor?.id, s0.cursor?.id, "the cursor did not move");
  assert.equal(s.saved.length, 0, "nothing saved");
  // A text field (search).
  await app.press("/");
  await app.until((x) => x.search?.focused, "search field focused");
  await app.type("a");
  await app.press("mod+s", "mod+shift+s", "shift+space");
  st = await app.until((x) => x.search?.value.startsWith("a"), "A typed into the field");
  assert.equal((await p(app)).saved.length, 0, "nothing saved from the field");
  await app.press("escape", "escape");
  await app.until((x) => !x.search?.focused, "search closed");
  // Composer over a conversation with attachments.
  await openRow(app, T);
  await app.press("r");
  await app.until((x) => x.composer?.focused, "reply composer");
  await app.type("hi");
  await app.press("a", "mod+s", "mod+shift+s", "shift+space", "left", "right");
  await sleep(200);
  s = await p(app);
  assert.equal(s.saved.length, 0, "nothing saved from the composer");
  assert.equal(s.focused, null, "no attachment chip took focus");
  assert.ok(s.composer, "the composer stays");
  const body = await app.eval(() => document.querySelector(".composer [contenteditable]").innerText);
  assert.match(body, /hia/, "A typed into the body");
});

// ── composer ──────────────────────────────────────────────────────────

/** t87-acc1: one message with two files. t5-acc1: F forwards Uma's latest message, which has
 *  none, while the conversation's latest (mine) has two: the "earlier messages" case. */
const FWD = "t87-acc1";
/** Forward `id` and wait for the composer's attachment strip. */
async function forward(app, id = FWD) {
  await openRow(app, id);
  await app.press("f");
  await app.until((x) => x.composer?.title === "Forward", "Forward composer");
  return pUntil(app, (x) => x.chips.length === 2 || !!x.earlier, "the forward's attachment strip");
}

test("F shows the forwarded attachments as chips; ⌥⌘A, ← / →, Space, ⌫ and Esc on them", { covers: ["composer.attachments@composer", "composerChip.keys@composer-attachments"] }, async (app) => {
  let s = await forward(app);
  assert.equal(s.chips.length, 2, "both files of the forwarded message are chips");
  assert.ok(s.chips.every((c) => c.state === "ready"));
  await app.press("mod+alt+a");
  s = await pUntil(app, (x) => x.chipFocus === s.chips[0].name, "⌥⌘A focuses the first chip");
  await app.press("right");
  s = await pUntil(app, (x) => x.chipFocus === x.chips[1].name, "→ the second chip");
  await app.press("space");
  s = await pUntil(app, (x) => x.preview.open, "Space previews the chip");
  assert.equal(s.previews.at(-1).index, 1);
  assert.equal(s.previews.at(-1).keys.length, 2, "the panel holds the draft's attachments");
  assert.ok(s.previews.at(-1).keys.every((k) => k.includes("/")), "draft items, not paths");
  await app.press("escape");
  s = await pUntil(app, (x) => !x.preview.open && x.composer === "Forward", "Esc closed the panel; the composer stays");
  await app.press("left");
  s = await pUntil(app, (x) => x.chipFocus === x.chips[0].name, "← back");
  const gone = s.chips[0].name;
  await app.press("backspace");
  s = await pUntil(app, (x) => x.chips.length === 1 && x.chipFocus === x.chips[0].name, "⌫ removed it; focus on the next chip");
  assert.ok(!s.chips.some((c) => c.name === gone));
  await pUntil(app, (x) => (x.calls.draft_detach ?? 0) === 1, "removed from the draft (not sent)");
  await app.press("escape");
  s = await pUntil(app, (x) => x.bodyFocused, "Esc: back to the body");
  assert.equal(s.composer, "Forward", "Esc on a chip never closes the composer");
});

test("⇧⌘A opens the file picker; ⇧⌘A and ⌥⌘A do nothing outside the composer", { covers: ["composer.attach@composer", "composer.attach@list", "composer.attach@thread", "composer.attachments@list", "composer.attachments@thread"] }, async (app) => {
  // Outside the composer: no picker, nothing focused.
  let chooser = false;
  app.page.on("filechooser", () => (chooser = true));
  await app.press("mod+shift+a", "mod+alt+a");
  await sleep(250);
  assert.equal(chooser, false, "no file picker from the list");
  await openRow(app, T);
  await app.press("mod+shift+a", "mod+alt+a");
  await sleep(250);
  assert.equal(chooser, false, "no file picker from a conversation");
  assert.equal((await p(app)).focused, null);
  await app.press("r");
  await app.until((x) => x.composer?.focused, "reply composer");
  const picked = app.page.waitForEvent("filechooser", { timeout: 3000 });
  await app.press("mod+shift+a");
  await picked;
});

test("A forwarded file still downloading holds the send, then goes", { query: { fwd: "pending" }, covers: ["composer.send@composer"] }, async (app) => {
  let s = await forward(app);
  s = await pUntil(app, (x) => x.chips.length === 2 && x.chips.every((c) => c.state === "fetching"), "chips say Downloading…");
  await app.type("dan@ext.test");
  await app.press("mod+enter");
  s = await pUntil(app, (x) => /still downloading/.test(x.problem ?? ""), "send held with a plain sentence");
  assert.equal(s.composer, "Forward");
  s = await pUntil(app, (x) => x.chips.every((c) => c.state === "ready"), "the files arrived", 8000);
  await app.press("mod+enter");
  await app.until((x) => !x.composer && x.toasts.some((t) => /^Sent/.test(t)), "sent", 8000);
});

test("A forwarded file that never downloads offers Retry; ⌘↵ asks, ⌘↵ again sends without it", { query: { fwd: "fail" }, init: () => (window.__pgFetchGiveUpMs = 1200), covers: ["composer.send@composer"] }, async (app) => {
  let s = await forward(app);
  s = await pUntil(app, (x) => x.chips.length === 2 && x.chips.every((c) => c.state === "error"), "chips offer Retry", 8000);
  await app.type("dan@ext.test");
  await app.press("mod+enter");
  s = await pUntil(app, (x) => /couldn’t be attached\. Press ⌘↵ again to send without them/.test(x.problem ?? ""), "the first ⌘↵ says so");
  assert.equal(s.composer, "Forward");
  await app.press("mod+enter");
  await app.until((x) => !x.composer && x.toasts.some((t) => /^Sent/.test(t)), "the second sends without them", 8000);
  s = await p(app);
  assert.ok((s.calls.draft_detach ?? 0) >= 2, "the failed files left the draft before sending");
});

test("Files on earlier messages are offered as one chip; Enter adds them", { covers: ["composer.attachments@composer"] }, async (app) => {
  let s = await forward(app, T);
  assert.equal(s.chips.length, 0, "never added silently");
  assert.match(s.earlier ?? "", /^\d+ from earlier messages?$/);
  await app.press("mod+alt+a");
  await app.page.waitForFunction(() => document.activeElement?.closest?.(".cmp-att--earlier"), null, { timeout: 3000 });
  await app.press("enter");
  s = await pUntil(app, (x) => x.chips.length > 0 && !x.earlier, "added as ordinary chips");
  assert.ok(s.chips.every((c) => c.state === "ready"));
});

// ── review fixes: the cases docs/attachments.md §5 promised ──────────────

/** Mock e2e hooks: what the last send carried. */
const sent = (app) => app.eval(() => ({ files: window.__peregrineMock.lastSentFiles(), body: window.__peregrineMock.lastSentBody() ?? "" }));
/** The composer's quote block, as text. */
const quoteText = (app) => app.eval(() => document.querySelector('section.composer [contenteditable] [data-peregrine-quote="forward"]')?.textContent?.replace(/\s+/g, " ").trim() ?? null);
const focusTo = (app) => app.page.focus('section.composer input[aria-label="To"]');

test("Arrows stay with the answer chips until A; after A they move between attachments and leave the chips alone", { query: { chips: "1", chipfiles: "1" }, covers: ["chips.next@chips", "chips.prev@chips", "attachment.focus@thread", "attachment.next@attachments", "attachment.prev@attachments"] }, async (app) => {
  const hi = () => app.eval(() => [...document.querySelectorAll("[data-pg-chiprow] [data-pg-chip]")].filter((b) => b.getAttribute("data-pg-chip") !== "0").findIndex((b) => b.classList.contains("chip--hi")));
  await app.openThread();
  await app.page.waitForSelector("[data-pg-chiprow] [data-pg-chip].chip--hi", { timeout: 6000 });
  let s = await pUntil(app, (x) => x.files.length > 0, "the PO conversation's attachments drawn");
  assert.equal(await hi(), 0);
  await app.press("right");
  await app.page.waitForFunction(() => document.querySelectorAll("[data-pg-chiprow] [data-pg-chip].chip--hi")[0]?.getAttribute("data-pg-chip") === "2", null, { timeout: 3000 });
  assert.equal((await p(app)).focused, null, "→ moved the chip highlight, not an attachment");
  await app.press("a");
  s = await pUntil(app, (x) => x.focused !== null, "A: an attachment chip");
  const first = s.focused;
  await app.press("right", "left", "right");
  await sleep(200);
  s = await p(app);
  assert.ok(s.files.includes(s.focused), "the arrows stayed on the attachments");
  assert.equal(await hi(), 1, "the answer-chip highlight did not move");
  await app.press("left");
  s = await pUntil(app, (x) => x.focused === first || x.files.length > 2, "← back");
});

test("Leaving the conversation drops a preview still waiting for its download", { query: MULTI, init: () => (window.__pgMockSlowDownloadMs = 1500), covers: ["attachment.quicklook@thread", "nav.back@thread"] }, async (app) => {
  await openRow(app, T);
  await app.press("space");
  await pUntil(app, (x) => x.previews.length === 1, "Space asked for a preview (the file is downloading)");
  await app.press("escape");
  await app.until((x) => x.thread === null, "back to the list");
  await sleep(2200);
  const s = await p(app);
  assert.equal(s.preview.open, false, "nothing popped up after leaving");
  assert.equal(s.previews.length, 1);
});

test("Space held down on a chip opens Quick Look once", { query: MULTI, covers: ["attachment.quicklook@attachments"] }, async (app) => {
  await openRow(app, T);
  await app.press("a");
  await pUntil(app, (x) => x.focused === F.c, "on the first chip");
  await app.page.keyboard.down(" ");
  for (let k = 0; k < 5; k++) {
    await sleep(40);
    await app.page.keyboard.down(" ");
  }
  await app.page.keyboard.up(" ");
  await app.settle(300);
  const s = await pUntil(app, (x) => x.preview.open, "the panel is open");
  assert.equal(s.previews.length, 1, "auto-repeat asked for one preview only");
});

test("Over 25 MB: the strip says so and ⌘↵ refuses until a file is removed; a removed chip is not sent", { query: { fwd: "big" }, covers: ["composer.send@composer", "composerChip.keys@composer-attachments"] }, async (app) => {
  let s = await forward(app);
  assert.match(s.note ?? "", /total 26 MB\. The limit is 25 MB/);
  await app.type("dan@ext.test");
  await app.press("mod+enter");
  s = await pUntil(app, (x) => /limit is 25 MB/.test(x.problem ?? ""), "send refused in plain words");
  await app.press("mod+enter");
  await sleep(300);
  s = await p(app);
  assert.equal(s.composer, "Forward", "a second ⌘↵ still refuses");
  const gone = s.chips[0].name;
  await app.press("mod+alt+a");
  await pUntil(app, (x) => x.chipFocus === gone, "on the first chip");
  await app.press("backspace");
  s = await pUntil(app, (x) => x.chips.length === 1 && !x.note, "removed: under the limit");
  await focusTo(app);
  await app.press("mod+enter");
  await app.until((x) => !x.composer && x.toasts.some((t) => /^Sent/.test(t)), "sent", 8000);
  const out = await sent(app);
  assert.ok(!out.files.includes(gone), `the removed file was not sent: ${out.files}`);
  assert.equal(out.files.length, 1);
});

test("A picture in the forwarded text stays in the text: it is never a chip, and it is sent", { query: { attach: "bodyimg" }, covers: ["composer.attachments@composer", "composer.send@composer"] }, async (app) => {
  let s = await openRow(app, FWD);
  assert.ok(!s.files.some((f) => f.endsWith(":img")), "the body picture is not an attachment chip in the conversation");
  await app.press("f");
  await app.until((x) => x.composer?.title === "Forward", "Forward composer");
  s = await pUntil(app, (x) => x.chips.length === 2, "the forward's chips");
  assert.ok(!s.chips.some((c) => c.name === "image001.png"), "no chip for the body picture");
  assert.equal(await app.eval(() => document.querySelectorAll('section.composer [data-peregrine-quote="forward"] img').length), 1, "the picture is in the quote");
  await app.type("dan@ext.test");
  await app.press("mod+enter");
  await app.until((x) => !x.composer && x.toasts.some((t) => /^Sent/.test(t)), "sent", 8000);
  assert.ok((await sent(app)).files.includes("image001.png"), "the picture went with it");
});

test("Forwarding a message not downloaded yet: the preview quote becomes the full original when it arrives, with its files", { query: { fwd: "source" }, covers: ["composer.send@composer"] }, async (app) => {
  await openRow(app, FWD);
  await app.press("f");
  await app.until((x) => x.composer?.title === "Forward", "Forward composer");
  let s = await pUntil(app, (x) => /Downloading the original message/.test(x.note ?? ""), "the strip says the original is downloading");
  assert.ok(!(await quoteText(app)).includes("Full text of the original"), "a preview quote first");
  await app.type("dan@ext.test");
  s = await pUntil(app, (x) => x.chips.length === 2 && !x.note, "the original's files arrived", 10000);
  await app.page.waitForFunction(() => document.querySelector('section.composer [data-peregrine-quote="forward"]')?.textContent.includes("Full text of the original"), null, { timeout: 3000 });
  await focusTo(app);
  await app.press("mod+enter");
  await app.until((x) => !x.composer && x.toasts.some((t) => /^Sent/.test(t)), "sent at once (nothing held)", 8000);
  const out = await sent(app);
  assert.match(out.body, /Full text of the original/, "the full original was sent");
  assert.equal(out.files.length, 2);
});

test("A preview quote edited before the original arrives is kept; ⌘↵ says it is only a preview, ⌘↵ again sends", { query: { fwd: "source" }, covers: ["composer.send@composer"] }, async (app) => {
  await openRow(app, FWD);
  await app.press("f");
  await app.until((x) => x.composer?.title === "Forward", "Forward composer");
  await pUntil(app, (x) => /Downloading the original/.test(x.note ?? ""), "downloading");
  await app.eval(() => {
    const q = document.querySelector('section.composer [contenteditable] [data-peregrine-quote="forward"]');
    q.append(" my note on this");
    q.closest("[contenteditable]").dispatchEvent(new InputEvent("input", { bubbles: true }));
  });
  await focusTo(app);
  await app.type("dan@ext.test");
  await pUntil(app, (x) => x.chips.length === 2 && !x.note, "the files arrived", 10000);
  assert.ok((await quoteText(app)).includes("my note on this"), "the edit stays");
  await focusTo(app);
  await app.press("mod+enter");
  let s = await pUntil(app, (x) => /only a preview/.test(x.problem ?? ""), "the first ⌘↵ says the quote is a preview");
  assert.equal(s.composer, "Forward");
  await app.press("mod+enter");
  await app.until((x) => !x.composer && x.toasts.some((t) => /^Sent/.test(t)), "the second sends", 8000);
  const out = await sent(app);
  assert.match(out.body, /my note on this/);
  assert.doesNotMatch(out.body, /Full text of the original/);
});

test("An original that never downloads: the strip offers Retry; ⌘↵ asks, ⌘↵ again sends the preview", { query: { fwd: "sourcefail" }, init: () => (window.__pgFetchGiveUpMs = 1200), covers: ["composer.send@composer"] }, async (app) => {
  await openRow(app, FWD);
  await app.press("f");
  await app.until((x) => x.composer?.title === "Forward", "Forward composer");
  await app.type("dan@ext.test");
  let s = await pUntil(app, (x) => /Couldn’t download the original message/.test(x.note ?? ""), "gave up: Retry offered", 8000);
  assert.equal(await app.eval(() => !!document.querySelector("section.composer .cmp-atts-retry")), true);
  await focusTo(app);
  await app.press("mod+enter");
  s = await pUntil(app, (x) => /couldn’t be downloaded/.test(x.problem ?? ""), "the first ⌘↵ says so");
  assert.equal(s.composer, "Forward");
  await app.press("mod+enter");
  await app.until((x) => !x.composer && x.toasts.some((t) => /^Sent/.test(t)), "the second sends", 8000);
});
