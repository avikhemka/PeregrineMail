// Native macOS group: what the menu bar, the Dock menu, the menu-bar icon, mailto: /
// peregrine:// links and notification actions do once they reach the UI (`native:intent`,
// src/app/nativeBridge.ts; the mock emits them as the Rust side would), ⌘N (File → New Email's
// key equivalent, a keymap default of compose.new), and the menu-bar state the UI reports.
// The menu spec itself is checked against the keymap by inventory.mjs --check.

import { test, assert } from "../lib/harness.mjs";

const intent = (app, i) => app.page.evaluate((x) => window.__peregrineMock.nativeIntent(x), i);

/** The open composer's To chips, Cc chips, subject and body text (null when none). */
function composerProbe() {
  const c = document.querySelector("section.composer");
  if (!c) return null;
  const chips = (label) => {
    const inp = c.querySelector(`input[aria-label="${label}"]`);
    return inp ? [...inp.parentElement.querySelectorAll(".token:not(.token--pending) .token-x")].map((b) => b.getAttribute("aria-label").replace(/^Remove /, "")) : null;
  };
  return {
    title: c.getAttribute("aria-label"),
    to: chips("To"),
    cc: chips("Cc"),
    subject: c.querySelector("#cmp-subject")?.value ?? null,
    body: (c.querySelector(".ed-body")?.textContent ?? "").replace(/\s+/g, " ").trim(),
  };
}

async function composerUntil(app, pred, what, ms = 4000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await app.page.evaluate(composerProbe);
    if (pred(last)) return last;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`timed out waiting for: ${what} (last: ${JSON.stringify(last)})`);
}

test("⌘N opens 'New message' like C (File → New Email in the menu bar)", { covers: ["compose.new@list", "compose.new@thread"] }, async (app) => {
  await app.press("mod+n");
  await composerUntil(app, (c) => c?.title === "New message", "⌘N opened the composer");
  await app.press("escape");
  await composerUntil(app, (c) => c === null, "composer closed");
  await app.openThread();
  await app.press("mod+n");
  await composerUntil(app, (c) => c?.title === "New message", "⌘N in a conversation");
});

test("menu-bar commands run the keymap command: New Email, Go to Reminders, Keyboard Shortcuts", {}, async (app) => {
  await intent(app, { kind: "command", id: "compose.new" });
  await composerUntil(app, (c) => c?.title === "New message", "File → New Email");
  await app.press("escape");
  await composerUntil(app, (c) => c === null, "composer closed");
  await intent(app, { kind: "command", id: "go.snoozed" });
  await app.until((s) => s.title === "Reminders", "View → Go to Reminders");
  await intent(app, { kind: "command", id: "go.inbox" });
  await app.until((s) => s.title === "Inbox", "Dock → Open Inbox");
  await intent(app, { kind: "command", id: "help.shortcuts" });
  await app.until((s) => s.dialogs.includes("Keyboard shortcuts"), "Help → Keyboard Shortcuts");
});

test("Edit → Find opens search; peregrine://search searches", {}, async (app) => {
  await intent(app, { kind: "command", id: "edit.find" });
  await app.until((s) => s.search?.focused, "Find focused the search field");
  await intent(app, { kind: "search", q: "invoice" });
  await app.until((s) => s.search?.value === "invoice", "peregrine://search?q=invoice");
});

test("a mailto: link opens a composer with To, Cc, Subject and body filled in (nothing is sent)", {}, async (app) => {
  await intent(app, { kind: "compose", to: ["ana@example.com"], cc: ["ben@example.com"], bcc: [], subject: "Lunch on Friday?", body: "Hi Ana,\nare you free?" });
  const c = await composerUntil(app, (x) => x?.subject === "Lunch on Friday?" && x.to?.length && x.body.includes("are you free"), "mailto composer");
  assert.ok(c.to.some((t) => t.includes("ana@example.com")), JSON.stringify(c.to));
  assert.ok(c.cc?.some((t) => t.includes("ben@example.com")), JSON.stringify(c.cc));
  assert.ok(c.body.startsWith("Hi Ana,"), c.body);
  const calls = await app.page.evaluate(() => window.__peregrineMock.calls());
  assert.ok(!calls.draft_send, "nothing was sent");
});

test("notification click / peregrine://open opens the conversation; Reply opens a reply to it", {}, async (app) => {
  const s = await app.state();
  const target = s.rows[3];
  await intent(app, { kind: "openThread", threadId: target.id });
  await app.until((x) => x.thread?.id === target.id, "the notified conversation opens");
  await app.press("escape");
  await app.until((x) => !x.thread, "back to the list");
  await intent(app, { kind: "reply", threadId: target.id });
  await composerUntil(app, (c) => c?.title === "Reply", "notification Reply opens the composer");
});

test("the UI reports which menu commands are live and their keys", {}, async (app) => {
  await app.page.waitForFunction(() => window.__peregrineMock.menuState()?.enabled?.["compose.new"] !== undefined, null, { timeout: 5000 });
  const st = await app.page.evaluate(() => window.__peregrineMock.menuState());
  assert.equal(st.enabled["compose.new"], true);
  assert.deepEqual(st.keys["compose.new"], ["c", "mod+n"]);
  assert.equal(st.enabled["palette.open"], true);
  assert.deepEqual(st.keys["layout.toggleSidebar"], ["mod+b", "mod+backslash"]);
  assert.deepEqual(st.keys["layout.toggleReadingPane"], ["mod+shift+backslash"]);
});

test("a mailto: link never replaces an open composer: the new draft waits in Drafts with an Open toast", {}, async (app) => {
  await app.press("c");
  await composerUntil(app, (c) => c?.title === "New message", "composer open");
  await app.page.locator("#cmp-subject").fill("Half-written reply");
  await intent(app, { kind: "compose", to: ["ana@example.com"], cc: [], bcc: [], subject: "From a web page", body: "hello" });
  await app.until((s) => s.toasts.some((t) => t?.includes("From a web page")), "toast names the new draft");
  const c = await app.page.evaluate(composerProbe);
  assert.equal(c?.subject, "Half-written reply", "the open composer kept its edits");
});

test("Dock / menu-bar icon / hotkey New Email over Settings or the palette closes it and opens the composer", {}, async (app) => {
  await app.press("mod+,");
  await app.until((s) => s.dialogs.includes("Settings"), "Settings open");
  await intent(app, { kind: "command", id: "compose.new" });
  await composerUntil(app, (c) => c?.title === "New message", "New Email opened over Settings");
  await app.until((s) => !s.dialogs.includes("Settings"), "Settings closed");
  await app.press("escape");
  await composerUntil(app, (c) => c === null, "composer closed");
  await app.press("mod+k");
  await app.until((s) => s.dialogs.length > 0, "palette open");
  await intent(app, { kind: "command", id: "go.snoozed" });
  await app.until((s) => s.title === "Reminders" && s.dialogs.length === 0, "Open a view over the palette");
});

test("Dock / menu-bar icon / hotkey New Email over the Remind me picker or the composer's Remind picker closes it and opens the composer", {}, async (app) => {
  await app.until((s) => s.rows.length > 0, "rows");
  await app.press("h");
  await app.until((s) => s.dialogs.includes("Remind me"), "Remind me picker open");
  await intent(app, { kind: "command", id: "compose.new" });
  await composerUntil(app, (c) => c?.title === "New message", "New Email over the Remind me picker");
  await app.until((s) => !s.dialogs.includes("Remind me"), "Remind me picker closed");
  await app.press("escape");
  await composerUntil(app, (c) => c === null, "composer closed");

  await app.press("g t");
  await app.until((s) => s.title === "Sent" && s.rows.length > 0, "Sent");
  await app.press("h");
  await app.until((s) => s.dialogs.includes("Remind me"), "Remind picker open");
  await intent(app, { kind: "command", id: "compose.new" });
  await composerUntil(app, (c) => c?.title === "New message", "New Email over the Remind picker");
  await app.until((s) => !s.dialogs.includes("Remind me"), "Remind picker closed");
});
