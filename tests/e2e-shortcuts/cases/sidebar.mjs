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
  // An account disc opens its flyout; the folders there carry their path and counts in the tooltip.
  await app.click(`${NAV} .sb-acc-head`);
  await app.page.waitForSelector(".sb-flyout[data-for^='acc:'] .sb-subitem");
  const subs = await app.eval(() => [...document.querySelectorAll(".sb-flyout .sb-subitem")].map((b) => b.getAttribute("data-tip")));
  assert.ok(subs.length >= 3, `account folders in the flyout (${subs.length})`);
  for (const t of subs) assert.match(t ?? "", / · [\d,]+ conversations/, `folder tooltip has its path and size (${t})`);
  await app.press("escape");
  await app.page.waitForSelector(".sb-flyout", { state: "detached" });
  // No sub-list ever renders on the rail; the footer is the mark alone, at the bottom.
  const foot = await app.eval((nav) => {
    const n = document.querySelector(nav);
    const vis = (s) => [...n.querySelectorAll(s)].some((e) => e.getClientRects().length > 0);
    const nb = n.getBoundingClientRect();
    const t = n.querySelector(".sb-toggle").getBoundingClientRect();
    return {
      subs: vis(".sb-subitem") || vis(".sb-tree") || vis(".sb-fold-body"),
      mark: Math.round(n.querySelector(".sb-brand svg").getBoundingClientRect().width),
      wordmark: getComputedStyle(n.querySelector(".sb-wordmark")).display,
      fromBottom: Math.round(nb.bottom - t.bottom),
    };
  }, NAV);
  assert.equal(foot.subs, false, "no sub-lists on the rail");
  assert.ok(foot.mark > 10, `the mark is visible on the rail (${foot.mark})`);
  assert.equal(foot.wordmark, "none", "the wordmark is hidden on the rail");
  assert.ok(foot.fromBottom <= 60, `the toggle sits at the bottom (${foot.fromBottom} px up)`);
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
  const mark = await app.eval((nav) => Math.round(document.querySelector(`${nav} .sb-foot-mark svg`).getBoundingClientRect().width), NAV);
  assert.ok(mark > 10, `the static mark stands in for the toggle (${mark})`);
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

// ── The redesign (docs/sidebar-redesign.md): footer brand, G hints, More, keys inside the nav,
// Labels, accounts and rail flyouts. Every step waits for the UI to settle (CI is slow).

const navState = (app) =>
  app.eval((nav) => {
    const n = document.querySelector(nav);
    const a = document.activeElement;
    return {
      chord: n.getAttribute("data-chord"),
      focusInNav: n.contains(a),
      focusLabel: a?.getAttribute("aria-label") ?? null,
      focusTip: a?.getAttribute("data-tip") ?? null,
      moreOpen: n.querySelector("[data-fold=more] > .sb-fold-head")?.getAttribute("aria-expanded") ?? null,
      moreLabel: n.querySelector("[data-fold=more] > .sb-fold-head")?.getAttribute("aria-label") ?? null,
      moreCurrent: n.querySelector("[data-fold=more] > .sb-fold-head")?.getAttribute("aria-current") ?? null,
      current: n.querySelector("[aria-current=page]")?.getAttribute("aria-label") ?? null,
      keys: [...n.querySelectorAll(".sb-item.has-key .sb-key")].filter((k) => getComputedStyle(k).visibility === "visible").map((k) => k.textContent),
      flyout: document.querySelector(".sb-flyout")?.getAttribute("data-for") ?? null,
    };
  }, NAV);

async function navUntil(app, pred, what, timeout = 4000) {
  const t0 = Date.now();
  for (;;) {
    const s = await navState(app);
    if (pred(s)) return s;
    if (Date.now() - t0 > timeout) throw new Error(`Timed out waiting for ${what}: ${JSON.stringify(s)}`);
    await sleep(25);
  }
}

/** Put keyboard focus on a sidebar row (the "sidebar" context). */
const focusRow = (app, sel) => app.eval((s) => document.querySelector(s).focus(), `${NAV} ${sel}`);

test("The footer brand collapses and expands; Space afterwards does not toggle again; ⌘\\ does the same", { covers: ["layout.toggleSidebar@list"] }, async (app) => {
  const foot = () => app.eval((nav) => ({ word: getComputedStyle(document.querySelector(`${nav} .sb-wordmark`)).display, mark: Math.round(document.querySelector(`${nav} .sb-brand svg`).getBoundingClientRect().width) }), NAV);
  let f = await foot();
  assert.notEqual(f.word, "none", "Peregrine beside the mark when expanded");
  await app.click(`${NAV} .sb-toggle`);
  await collapsedIs(app, true, "clicked the brand");
  f = await foot();
  assert.equal(f.word, "none", "the mark alone on the rail");
  assert.ok(f.mark > 10, "the mark stays");
  await app.press("space");
  await app.until((s) => !!s.thread, "Space opens the cursor row, not the toggle");
  assert.equal((await sb(app)).collapsed, true, "still collapsed");
  await app.press("escape");
  await app.until((s) => !s.thread, "back to the list");
  await app.click(`${NAV} .sb-toggle`);
  await collapsedIs(app, false, "clicked the brand again");
  await app.press("mod+backslash");
  await collapsedIs(app, true, "⌘\\ collapses too");
});

test("G shows each row's second key in the sidebar (remaps too); they clear on completion and after the timeout", { covers: ["sidebar.chordHints@list", "go.trash@list"] }, async (app) => {
  await app.press("g");
  let s = await navUntil(app, (x) => x.chord === "g" && x.keys.length >= 7, "G hints");
  for (const k of ["I", "L", "H", "S", "D", "T", "A"]) assert.ok(s.keys.includes(k), `key ${k} shown (${s.keys})`);
  assert.ok(s.keys.some((k) => k.includes("#") && k.includes("!")), `closed More shows # ! (${s.keys})`);
  await app.press("i");
  await navUntil(app, (x) => !x.chord, "hints clear on completion");
  await app.press("g");
  await navUntil(app, (x) => x.chord === "g", "G hints again");
  await navUntil(app, (x) => !x.chord, "hints clear after the sequence timeout", 5000);
});

test("G hints follow a remap (Trash on G X)", { covers: ["sidebar.chordHints@list"], init: (v) => localStorage.setItem("pg.mock.settings", JSON.stringify({ values: v })), initArg: { "keys.bindings": { "go.trash": ["g x"] } } }, async (app) => {
  await app.press("g");
  const s = await navUntil(app, (x) => x.chord === "g", "G hints");
  assert.ok(s.keys.some((k) => k.startsWith("X") && k.includes("!")), `closed More shows the remapped key (${s.keys})`);
  await app.press("x");
  await app.until((x) => x.title === "Trash", "G X opens Trash");
});

test("G # / G ! / G A / G O with More closed open the view; a folded one names itself on the More head", { covers: ["go.trash@list", "go.spam@list", "go.all@list", "go.scheduled@list"] }, async (app) => {
  await app.press("g #");
  await app.until((s) => s.title === "Trash", "G #: Trash");
  let n = await navUntil(app, (x) => x.moreCurrent === "page", "More head current");
  assert.equal(n.moreOpen, "false", "More stays closed");
  assert.equal(n.moreLabel, "More, Trash");
  await app.press("g !");
  await app.until((s) => s.title === "Spam", "G !: Spam");
  n = await navUntil(app, (x) => x.moreLabel === "More, Spam", "More, Spam");
  await app.press("g a");
  await app.until((s) => s.title === "All mail", "G A: All mail");
  n = await navUntil(app, (x) => x.current === "All mail" && !x.moreCurrent, "All mail row current");
  await app.press("g o");
  await app.until((s) => s.title === "Scheduled", "G O: Scheduled");
  n = await navUntil(app, (x) => x.moreLabel === "More, Scheduled", "Scheduled is under More while empty");
});

test("More opens by click and by →, closes by ←, and stays as left after a reload", { covers: ["sidebar.navKeys@sidebar"] }, async (app) => {
  await app.click(`${NAV} [data-fold=more] > .sb-fold-head`);
  await navUntil(app, (x) => x.moreOpen === "true", "More open by click");
  await app.page.waitForSelector(`${NAV} .sb-item[data-cmd="go.trash"]`);
  await app.click(`${NAV} [data-fold=more] > .sb-fold-head`);
  await navUntil(app, (x) => x.moreOpen === "false", "More closed by click");
  await focusRow(app, "[data-fold=more] > .sb-fold-head");
  await app.press("right");
  await navUntil(app, (x) => x.moreOpen === "true" && x.focusInNav, "→ opens More");
  await app.press("right");
  await navUntil(app, (x) => /^Trash/.test(x.focusTip ?? ""), "→ again: its first row");
  await app.press("left");
  await navUntil(app, (x) => x.focusLabel === "More", "← from a child: its head");
  await app.press("left");
  await navUntil(app, (x) => x.moreOpen === "false", "← closes More");
  await app.press("right");
  await navUntil(app, (x) => x.moreOpen === "true", "open again");
  await app.page.reload();
  await app.page.waitForSelector(".tl [role=option][data-thread-id]", { timeout: 15_000 });
  await navUntil(app, (x) => x.moreOpen === "true", "More still open after a reload");
});

test("Keys inside the sidebar: ↑ ↓ Home End move, ↵ opens, Esc gives focus back with the view unchanged; J still moves the list", { covers: ["sidebar.navKeys@sidebar"] }, async (app) => {
  await focusRow(app, ".sb-item[data-cmd='go.inbox']");
  await app.press("down");
  await navUntil(app, (x) => /^Think later/.test(x.focusTip ?? ""), "↓ to Think later");
  await app.press("down", "down");
  await navUntil(app, (x) => x.focusLabel === "Starred", "↓↓ to Starred (past the gap)");
  await app.press("up");
  await navUntil(app, (x) => /^Reminders/.test(x.focusTip ?? ""), "↑ to Reminders");
  await app.press("end");
  await navUntil(app, (x) => /sidebar$/.test(x.focusLabel ?? ""), "End: the footer toggle");
  await app.press("home");
  await navUntil(app, (x) => /^Inbox/.test(x.focusLabel ?? ""), "Home: Inbox");
  await app.press("down", "down", "down", "down");
  await navUntil(app, (x) => x.focusLabel === "Drafts", "on Drafts");
  await app.press("enter");
  await app.until((s) => s.title === "Drafts", "↵ opens Drafts");
  await app.press("escape");
  await navUntil(app, (x) => !x.focusInNav, "Esc: focus out of the sidebar");
  assert.equal((await app.state()).title, "Drafts", "Esc did not change the view");
  await app.press("g i");
  await app.until((s) => s.title === "Inbox" && s.rows.length, "back to Inbox");
  // J with focus on a sidebar row still moves the list.
  await focusRow(app, ".sb-item[data-cmd='go.starred']");
  const c0 = (await app.state()).cursor?.index ?? 0;
  await app.press("j");
  await app.until((s) => s.cursor?.index === c0 + 1, "J moved the list cursor");
  // After a mouse click on a row, ↓ moves the list, not the sidebar.
  await app.click(`${NAV} .sb-item[data-cmd='go.inbox']`);
  const c1 = (await app.state()).cursor?.index ?? 0;
  await app.press("down");
  await app.until((s) => s.cursor?.index === c1 + 1, "↓ after a click moves the list cursor");
  assert.equal((await navState(app)).focusInNav, false, "a click left no focus in the sidebar");
});

test("Labels: → opens a parent, ↵ on a leaf opens it; a label in two accounts shows one child per account", { covers: ["sidebar.navKeys@sidebar"], query: { sharedlabel: "1" } }, async (app) => {
  await focusRow(app, "[data-fold=labels] .sb-fold-head");
  await app.press("right");
  await app.page.waitForSelector(`${NAV} .sb-tree`);
  // Projects is synthesised (Projects/Atlas, Projects/Kestrel): → opens it, → again goes in.
  await focusRow(app, ".sb-labelrow[data-path='Projects']");
  await app.press("right");
  await app.page.waitForSelector(`${NAV} .sb-labelrow[data-path='Projects/Atlas']`);
  await app.press("right");
  await navUntil(app, (x) => x.focusLabel === "Atlas", "→ again: first child");
  await app.press("enter");
  await app.until((s) => s.title === "Atlas", "↵ on a leaf opens it");
  await app.press("left");
  await navUntil(app, (x) => x.focusLabel === "Projects", "← to the parent");
  // Receipts is in both accounts: one row, opening to one child per account.
  await focusRow(app, ".sb-labelrow[data-path='Receipts']");
  await app.press("enter");
  await app.page.waitForSelector(`${NAV} .sb-labelrow--acc`);
  const kids = await app.eval((nav) => [...document.querySelectorAll(`${nav} .sb-labelrow--acc .sb-label`)].map((e) => e.textContent), NAV);
  assert.deepEqual(kids, ["northwind.dev", "larkhill.co"]);
  await app.click(`${NAV} .sb-labelrow--acc`);
  await app.until((s) => s.title === "Receipts", "a child opens that account's Receipts");
});

test("Clicking an account opens that account's inbox; its chevron shows its folders", { covers: [] }, async (app) => {
  await app.click(`${NAV} [data-fold=accounts] .sb-fold-head`);
  await app.page.waitForSelector(`${NAV} .sb-acc-head`);
  await app.click(`${NAV} .sb-acc-head`);
  await app.until((s) => s.title === "Inbox" && s.rows.length, "account inbox");
  const cur = await app.eval((nav) => document.querySelector(`${nav} .sb-acc-head`).getAttribute("aria-current"), NAV);
  assert.equal(cur, "page", "the account row is current");
  await app.click(`${NAV} .sb-acc-fold`);
  await app.page.waitForSelector(`${NAV} .sb-subitem`);
  const tips = await app.eval((nav) => [...document.querySelectorAll(`${nav} .sb-subitem`)].map((b) => b.getAttribute("data-tip")), NAV);
  for (const t of tips) assert.match(t ?? "", / · [\d,]+ conversations/, `folder tooltip (${t})`);
});

test("Rail flyouts: More (Esc returns focus, Trash opens Trash), an account (↵ opens its inbox), Labels (the tree)", { covers: ["sidebar.flyout@sidebar"] }, async (app) => {
  await app.press("mod+backslash");
  await collapsedIs(app, true, "collapsed");
  await app.click(`${NAV} [data-flyout=more]`);
  await navUntil(app, (x) => x.flyout === "more", "More flyout");
  await app.press("escape");
  await navUntil(app, (x) => !x.flyout && x.focusLabel === "More", "Esc closes, focus on More");
  await app.press("enter");
  await navUntil(app, (x) => x.flyout === "more", "↵ opens it again");
  await app.click(".sb-flyout .sb-item[data-cmd='go.trash']");
  await app.until((s) => s.title === "Trash", "Trash from the flyout");
  await navUntil(app, (x) => !x.flyout, "choosing a row closes it");
  await focusRow(app, "[data-flyout^='acc:']");
  await app.press("right");
  await navUntil(app, (x) => x.flyout?.startsWith("acc:"), "→ opens the account flyout");
  await app.press("enter");
  await app.until((s) => s.title === "Inbox" && s.rows.length, "↵ on its first row: that account's inbox");
  await app.click(`${NAV} [data-flyout=labels]`);
  await app.page.waitForSelector(".sb-flyout[data-for=labels] .sb-tree");
  await app.press("left");
  await navUntil(app, (x) => !x.flyout, "← closes it");
});
