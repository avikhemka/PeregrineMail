// Collapsible sidebar (inventory: layout.toggleSidebar, testGroup "navigation"): ⌘\ in the
// list, a conversation and search results; the palette's "Toggle sidebar"; inert while typing,
// in the composer and over the sheet / Settings; persisted across a reload and applied before
// the first paint; G-keys and the rail's own buttons on the collapsed rail; the traffic-light
// area stays clear.

import { test, assert } from "../lib/harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NAV = "nav.sb[aria-label=Mailboxes]";

/** Sidebar state: the root attribute, the rail's width, the main sheet's and list's widths. */
const sb = (app) =>
  app.eval((nav) => {
    const w = (s) => Math.round(document.querySelector(s)?.getBoundingClientRect().width ?? -1);
    return {
      collapsed: document.documentElement.dataset.sidebar === "collapsed",
      width: w(nav),
      main: w("main.main"),
      list: w(".tl"),
      article: w("article.tv[data-thread-id]"),
      toggle: document.querySelector(`${nav} .sb-toggle`)?.getAttribute("aria-label") ?? null,
    };
  }, NAV);

async function collapsedIs(app, want, what) {
  const t0 = Date.now();
  for (;;) {
    const s = await sb(app);
    if (s.collapsed === want && (want ? s.width <= 80 : s.width >= 200)) return s;
    if (Date.now() - t0 > 3000) throw new Error(`Timed out waiting for the sidebar ${want ? "collapsed" : "expanded"} (${what}): ${JSON.stringify(s)}`);
    await sleep(25);
  }
}

/** What else a stray toggle could disturb. */
const view = (s) => ({ title: s.title, thread: s.thread?.id ?? null, dialogs: s.dialogs, cursor: s.cursor?.id ?? null, search: s.search?.value ?? null, composer: s.composer?.title ?? null });

async function inertHere(app, what) {
  const before = await sb(app);
  const s0 = await app.state();
  await app.press("mod+backslash");
  await sleep(300);
  const after = await sb(app);
  assert.equal(after.collapsed, before.collapsed, `⌘\\ ${what} toggled the sidebar`);
  assert.equal(after.width, before.width, `⌘\\ ${what} changed the sidebar width`);
  assert.deepEqual(view(await app.state()), view(s0), `⌘\\ ${what} changed the view`);
}

test("⌘\\ in the list collapses the sidebar to the icon rail and back; the list keeps its cursor and widens", { covers: ["layout.toggleSidebar@list"] }, async (app) => {
  await app.press("j", "j");
  const s0 = await app.until((x) => x.cursor?.index === 2, "cursor on row 2");
  const open = await collapsedIs(app, false, "at start");
  assert.equal(open.toggle, "Collapse sidebar");
  await app.press("mod+backslash");
  const rail = await collapsedIs(app, true, "after ⌘\\");
  assert.equal(rail.toggle, "Expand sidebar");
  assert.ok(rail.main > open.main + 100, `the main sheet widened (${open.main} → ${rail.main})`);
  assert.ok(Math.abs(rail.list - (rail.main - 2)) <= 2, `the list re-measured to the sheet (${rail.list} vs ${rail.main})`);
  let s = await app.state();
  assert.equal(s.cursor?.id, s0.cursor.id, "cursor unchanged");
  assert.ok(s.rows.length >= 10, "rows still rendered");
  await app.press("j");
  s = await app.until((x) => x.cursor?.index === 3, "J still moves the cursor");
  await app.press("mod+backslash");
  const back = await collapsedIs(app, false, "after ⌘\\ again");
  assert.equal(back.main, open.main, "back to the original width");
});

test("⌘\\ in a conversation toggles the rail; the conversation stays open and re-measures", { covers: ["layout.toggleSidebar@thread"] }, async (app) => {
  const t = await app.openThread();
  const before = await sb(app);
  await app.press("mod+backslash");
  const rail = await collapsedIs(app, true, "in a conversation");
  assert.ok(rail.article > before.article + 100, `the conversation widened (${before.article} → ${rail.article})`);
  let s = await app.state();
  assert.equal(s.thread?.id, t.thread.id, "same conversation open");
  await app.press("j");
  await app.until((x) => x.thread && x.thread.id !== t.thread.id, "J opens the next conversation on the rail");
  await app.press("mod+backslash");
  await collapsedIs(app, false, "in a conversation, again");
  s = await app.state();
  assert.ok(s.thread, "still in a conversation");
});

test("⌘\\ over search results toggles the rail; the results and the query stay", { covers: ["layout.toggleSidebar@search"] }, async (app) => {
  const word = (await app.state()).rows[0].subject.split(/\W+/).find((w) => w.length > 3);
  await app.press("/");
  await app.until((x) => x.search?.focused, "search field focused");
  await app.type(word);
  await app.press("enter");
  const s0 = await app.until((x) => x.search && !x.search.focused && x.rows.length, "results, focus out of the field");
  await app.press("mod+backslash");
  await collapsedIs(app, true, "over search results");
  const s = await app.state();
  assert.equal(s.search?.value, word, "query kept");
  assert.deepEqual(s.rows.map((r) => r.id), s0.rows.map((r) => r.id), "same results");
  await app.press("mod+backslash");
  await collapsedIs(app, false, "over search results, again");
});

test('Palette "Toggle sidebar" collapses, and again expands', { covers: ["layout.toggleSidebar@palette"] }, async (app) => {
  for (const want of [true, false]) {
    await app.press("mod+k");
    await app.until((x) => x.dialogs.includes("Command palette") && x.focus?.editable, "palette input focused");
    await app.type("toggle sidebar");
    const active = await app.eval(() => document.querySelector(".pal-list [role=option][aria-selected=true] .pal-title")?.textContent ?? null);
    assert.equal(active, "Toggle sidebar", "first match");
    await app.press("enter");
    await app.until((x) => !x.dialogs.length, "palette closed");
    await collapsedIs(app, want, `palette run ${want ? "1" : "2"}`);
  }
});

test("⌘\\ while typing in the search field does nothing (the field keeps focus and text)", { covers: ["layout.toggleSidebar@typing"] }, async (app) => {
  await app.press("/");
  await app.until((x) => x.search?.focused, "search field focused");
  await app.type("abc");
  await inertHere(app, "in the search field");
  const s = await app.state();
  assert.equal(s.search.value, "abc");
  assert.ok(s.search.focused, "focus stays in the field");
});

test("⌘\\ in the composer body does nothing", { covers: ["layout.toggleSidebar@composer"] }, async (app) => {
  await app.press("c");
  await app.until((s) => s.composer?.focused, "composer open");
  await app.page.click("section.composer .ed-body > div:first-child");
  await app.until((s) => s.focus?.label === "Message", "focus in the body");
  await inertHere(app, "in the composer");
});

test("⌘\\ over the shortcut sheet and over Settings does nothing", { covers: ["layout.toggleSidebar@sheet", "layout.toggleSidebar@settings"] }, async (app) => {
  await app.press("?");
  await app.until((s) => s.dialogs.includes("Keyboard shortcuts"), "sheet open");
  await inertHere(app, "over the shortcut sheet");
  await app.press("escape");
  await app.until((s) => !s.dialogs.length, "sheet closed");
  await app.press("mod+,");
  await app.until((s) => s.dialogs.includes("Settings"), "Settings open");
  await inertHere(app, "over Settings");
  await app.press("escape");
  await app.until((s) => !s.dialogs.length, "Settings closed");
  await app.press("mod+backslash");
  await collapsedIs(app, true, "after the modals closed");
});

test("The choice survives a reload and is applied before the first paint (no expanded flash)", { covers: ["layout.toggleSidebar@list"] }, async (app) => {
  await app.press("mod+backslash");
  await collapsedIs(app, true, "before reload");
  // Record the attribute at the moment React first puts anything into #root.
  await app.page.addInitScript(() => {
    document.addEventListener("DOMContentLoaded", () => {
      const r = document.getElementById("root");
      window.__sbAtDom = document.documentElement.dataset.sidebar ?? null;
      new MutationObserver((_, o) => {
        if (!r.firstChild) return;
        window.__sbAtMount = document.documentElement.dataset.sidebar ?? null;
        o.disconnect();
      }).observe(r, { childList: true });
    });
  });
  await app.page.reload();
  await app.page.waitForSelector(".tl [role=option][data-thread-id]", { timeout: 15_000 });
  const at = await app.eval(() => ({ dom: window.__sbAtDom, mount: window.__sbAtMount }));
  assert.deepEqual(at, { dom: "collapsed", mount: "collapsed" }, "collapsed before React mounted");
  await collapsedIs(app, true, "after reload");
  await app.blur();
  await app.press("mod+backslash");
  await collapsedIs(app, false, "expanded again");
  await app.page.reload();
  await app.page.waitForSelector(".tl [role=option][data-thread-id]", { timeout: 15_000 });
  await collapsedIs(app, false, "expanded after the second reload");
});

test("Collapsed: G-keys still switch views and the active rail icon follows", { covers: ["go.inbox@list", "go.sent@list"] }, async (app) => {
  await app.press("mod+backslash");
  await collapsedIs(app, true, "collapsed");
  await app.press("g t");
  await app.until((s) => s.title === "Sent", "G T: Sent");
  let active = await app.eval((nav) => document.querySelector(`${nav} .sb-item[aria-current=page]`)?.getAttribute("data-tip") ?? null, NAV);
  assert.match(active ?? "", /^Sent/);
  await app.press("g i");
  await app.until((s) => s.title === "Inbox", "G I: Inbox");
  active = await app.eval((nav) => document.querySelector(`${nav} .sb-item[aria-current=page]`)?.getAttribute("data-tip") ?? null, NAV);
  assert.match(active ?? "", /^Inbox/);
  await app.press("g s");
  await app.until((s) => s.title === "Starred", "G S: Starred");
});

test("The rail: icons are clickable, tooltips name the view and its keys, unread shows as a badge, the toggle sits under the traffic lights", { covers: [] }, async (app) => {
  await app.press("mod+backslash");
  await collapsedIs(app, true, "collapsed");
  const info = await app.eval((nav) => {
    const n = document.querySelector(nav);
    const inbox = n.querySelector(".sb-item[data-tip^='Inbox']");
    const badge = inbox?.querySelector(".sb-count");
    const r = (el) => el.getBoundingClientRect();
    const tb = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--titlebar-h"));
    return {
      inboxTitle: inbox?.getAttribute("data-tip") ?? null,
      inboxCmd: inbox?.getAttribute("data-cmd") ?? null,
      inboxName: inbox?.getAttribute("aria-label") ?? null,
      badge: badge ? { short: badge.dataset.short, visible: r(badge).width > 0 && getComputedStyle(badge).display !== "none", fullTitle: badge.getAttribute("data-tip") } : null,
      labelsHidden: [...n.querySelectorAll(".sb-label")].every((l) => getComputedStyle(l).display === "none"),
      accountDot: !!n.querySelector(".sb-acc-head .sb-acc-dot") && r(n.querySelector(".sb-acc-dot")).width > 0,
      accountTitle: n.querySelector(".sb-acc-head")?.getAttribute("data-tip") ?? null,
      toggleTop: Math.round(r(n.querySelector(".sb-toggle")).top),
      firstItemTop: Math.round(r(n.querySelector(".sb-item")).top),
      titlebar: tb,
      overflowX: n.scrollWidth > n.clientWidth + 1,
    };
  }, NAV);
  assert.match(info.inboxTitle ?? "", /^Inbox {2}· {2}[\d,]+ unread$/, "Inbox tooltip with the full unread count");
  assert.equal(info.inboxCmd, "go.inbox", "Inbox tooltip shows G I (go.inbox's keys)");
  assert.equal(info.inboxName, info.inboxTitle, "the rail item keeps an accessible name with its label hidden");
  assert.ok(info.badge?.visible, `inbox unread badge visible (${JSON.stringify(info.badge)})`);
  assert.match(info.badge.short, /^(\d{1,2}|99\+)$/, "badge text is short");
  assert.match(info.badge.fullTitle ?? "", /unread$/, "badge tooltip has the full count");
  assert.ok(info.labelsHidden, "labels hidden on the rail");
  assert.ok(info.accountDot, "account dots stay");
  assert.match(info.accountTitle ?? "", /<.+@.+>/, "account tooltip has name and address");
  assert.ok(info.toggleTop >= info.titlebar, `toggle below the title bar (traffic lights): top ${info.toggleTop} ≥ ${info.titlebar}`);
  assert.ok(info.firstItemTop >= info.titlebar, "rail items below the title bar");
  assert.ok(!info.overflowX, "nothing overflows the rail");
  // Click a rail icon: the view switches.
  await app.click(`${NAV} .sb-item[data-tip^='Sent']`);
  await app.until((s) => s.title === "Sent", "clicked Sent on the rail");
  await app.click(`${NAV} .sb-item[data-tip^='Inbox']`);
  await app.until((s) => s.title === "Inbox" && s.rows.length, "clicked Inbox on the rail");
  // The rail's toggle expands; the sidebar's toggle collapses again.
  await app.click(`${NAV} .sb-toggle`);
  const open = await collapsedIs(app, false, "clicked Expand");
  assert.equal(open.toggle, "Collapse sidebar");
  const tip = await app.eval((nav) => {
    const t = document.querySelector(`${nav} .sb-toggle`);
    return [t.getAttribute("data-tip"), t.getAttribute("data-cmd")];
  }, NAV);
  assert.deepEqual(tip, ["Collapse sidebar", "layout.toggleSidebar"]);
  await app.click(`${NAV} .sb-toggle`);
  await collapsedIs(app, true, "clicked Collapse");
  // A pointer click leaves no focus on the toggle, so Space does not toggle it again.
  const focused = await app.eval(() => document.activeElement?.className ?? "");
  assert.ok(!String(focused).includes("sb-toggle"), `focus left on the toggle (${focused})`);
  // Space is the list's own shortcut (it opens the cursor row, like Enter), not the toggle's.
  await app.press("space");
  await app.until((s) => !!s.thread, "Space after clicking the toggle opens the cursor row");
  assert.equal((await sb(app)).collapsed, true, "Space after clicking the toggle did not expand");
  await app.press("escape");
  await app.until((s) => !s.thread && s.rows.length, "Esc back to the list");
  // Keys still reach the list after a click on the rail (focus on a sidebar button).
  await app.press("j");
  await app.until((s) => s.cursor?.index >= 1, "J after clicking the rail");
  // ⌘⇧\ is not an alias of ⌘\.
  await app.press("mod+shift+backslash");
  await sleep(250);
  assert.equal((await sb(app)).collapsed, true, "⌘⇧\\ did not toggle");
  // Sub-mailboxes on the rail carry their full unread count in the tooltip too.
  await app.click(`${NAV} .sb-acc-head`);
  const subs = await app.eval((nav) => [...document.querySelectorAll(`${nav} .sb-subitem`)].filter((b) => b.querySelector(".sb-count")).map((b) => b.getAttribute("data-tip")), NAV);
  for (const t of subs) assert.match(t ?? "", / · [\d,]+ unread$/, `sub-mailbox tooltip has its count (${t})`);
});

test("Narrow window: the rail is automatic and looks the same either way; ⌘\\ declines with a toast and keeps the setting", { covers: [] }, async (app) => {
  await app.page.setViewportSize({ width: 800, height: 800 });
  await app.settle(80);
  const layout = () =>
    app.eval((nav) => {
      const n = document.querySelector(nav);
      return {
        toggle: getComputedStyle(n.querySelector(".sb-toggle")).display !== "none",
        top: Math.round(n.querySelector(".sb-top").getBoundingClientRect().height),
        first: Math.round(n.querySelector(".sb-item").getBoundingClientRect().top),
        toast: [...document.querySelectorAll(".toast")].map((t) => t.textContent).join(" | "),
      };
    }, NAV);
  let s = await sb(app);
  assert.ok(!s.collapsed && s.width <= 80, `auto rail at 800 px (${JSON.stringify(s)})`);
  const before = await layout();
  assert.equal(before.toggle, false, "no toggle on the automatic rail");
  await app.press("mod+backslash");
  await sleep(250);
  s = await sb(app);
  assert.equal(s.collapsed, false, "the setting did not flip in a narrow window");
  const after = await layout();
  assert.match(after.toast, /too narrow/, `a toast says why (${after.toast})`);
  assert.equal(after.top, before.top, "the rail's top did not move");
  assert.equal(after.first, before.first, "the rail icons did not shift");
  // Collapsed by choice, then narrowed: the rail looks the same and the toggle still declines.
  await app.page.setViewportSize({ width: 1280, height: 800 });
  await app.press("mod+backslash");
  await collapsedIs(app, true, "collapsed when wide");
  await app.page.setViewportSize({ width: 800, height: 800 });
  await app.settle(80);
  const chosen = await layout();
  assert.deepEqual({ toggle: chosen.toggle, top: chosen.top, first: chosen.first }, { toggle: false, top: before.top, first: before.first }, "chosen rail at 800 px looks like the automatic one");
  await app.press("mod+backslash");
  await sleep(250);
  assert.equal((await sb(app)).collapsed, true, "still collapsed by choice");
  await app.page.setViewportSize({ width: 1280, height: 800 });
  await collapsedIs(app, true, "still collapsed when wide");
});
