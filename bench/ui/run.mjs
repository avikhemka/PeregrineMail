// End-to-end UI budget run (PRD §8) in headless Chromium against a production build
// with the in-browser mock at 100k threads. Chromium is a proxy for WKWebView: the
// numbers rank regressions, they are not the shipped app's absolute latency
// (see docs/m1-design.md, "Performance").
//
//   node bench/ui/run.mjs [--out file.json] [--threads 100000] [--headed] [--no-build] [--auto-ai]
//
// --auto-ai: run with the automatic AI features on (AI-8 one-line summaries in the rows,
// SPL-6 categories), to check they don't cost the list its budgets.
//
// Exits 0 always; the budget gate is bench/check.py (scripts/bench.sh --ui).

import { chromium } from "playwright-core";
import { createServer } from "node:http";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { extname, join, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "../..");
const args = process.argv.slice(2);
const opt = (k, d) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : d;
};
const flag = (k) => args.includes(k);
const OUT = opt("--out", join(repo, "bench/results/ui-latest.json"));
const THREADS = Number(opt("--threads", "100000"));
const AUTO_AI = flag("--auto-ai");
const DIST = join(repo, "build/bench-dist");
process.env.BENCH_DIST = DIST;

// ── build ───────────────────────────────────────────────────────────────
if (!flag("--no-build") || !existsSync(join(DIST, "index.html"))) {
  const t = Date.now();
  execFileSync(join(repo, "node_modules/.bin/vite"), ["build", "--config", join(here, "vite.bench.config.mjs")], {
    cwd: repo,
    stdio: ["ignore", "inherit", "inherit"],
  });
  console.error(`ui: production build in ${((Date.now() - t) / 1000).toFixed(1)} s`);
}

// ── static server (SPA fallback) ────────────────────────────────────────
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".json": "application/json" };
const server = createServer(async (req, res) => {
  const p = decodeURIComponent(new URL(req.url, "http://x").pathname);
  let f = join(DIST, p === "/" ? "index.html" : p);
  if (!f.startsWith(DIST) || !existsSync(f)) f = join(DIST, "index.html");
  try {
    const body = await readFile(f);
    res.writeHead(200, { "content-type": MIME[extname(f)] ?? "application/octet-stream" });
    res.end(body);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

// ── helpers ─────────────────────────────────────────────────────────────
const pct = (xs, p) => {
  if (!xs.length) return null;
  const v = [...xs].sort((a, b) => a - b);
  return +v[Math.round((v.length - 1) * p)].toFixed(2);
};
const stats = (xs) => ({ n: xs.length, p50: pct(xs, 0.5), p95: pct(xs, 0.95), max: pct(xs, 1) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({ headless: !flag("--headed") });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));

const results = { env: { browser: `chromium ${browser.version()}`, threads: THREADS, viewport: "1440x900", mockLatency: "default (list 2-8 ms, thread 8-25 ms, search 2-6 ms)" }, metrics: {}, notes: [] };

if (AUTO_AI) {
  results.env.autoAi = "on (ai.auto.summaries, ai.auto.categorize, 2 categories)";
  await page.addInitScript(() => {
    const cats = [
      { id: "receipts", name: "Receipts", description: "invoice order receipt payment" },
      { id: "recruiting", name: "Recruiting", description: "candidate interview hiring offer" },
    ];
    localStorage.setItem("pg.mock.settings", JSON.stringify({ values: { "ai.auto.summaries": true, "ai.auto.categorize": true, "ai.categories": cats } }));
  });
}
const t0 = Date.now();
await page.goto(`${base}/?threads=${THREADS}&newmail=0`);
await page.waitForSelector(".tl [role=option], .tl .row, .tl-spacer", { timeout: 60_000 });
await page.waitForFunction(() => document.querySelectorAll(".tl .row-main").length > 5, null, { timeout: 60_000 });
results.metrics["ui.first_rows_ms"] = { value: Date.now() - t0, note: "navigation → first list rows (mock generates 100k threads in-page)" };
await sleep(500);

/** Read new entries of a window array hook after running `act`. */
async function hook(name, act, settle = 150) {
  // Start the hook array afresh: the app caps each at 500 entries (shift() past that), so a
  // length taken from a full array never grows and slice(before) would come back empty.
  const before = await page.evaluate((n) => (window[n] = []).length, name);
  await act();
  await sleep(settle);
  return page.evaluate(([n, b]) => (window[n] ?? []).slice(b), [name, before]);
}
async function keys(key, n, { settle = 120, between } = {}) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const got = await hook("__pgKeyTimings", () => page.keyboard.press(key), settle);
    out.push(...got);
    if (between) await between(i);
  }
  return out;
}
const focusList = () => page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined));
const record = (name, samples, budget) => {
  results.metrics[name] = { ...stats(samples), budget_p95: budget };
  console.error(`${name.padEnd(30)} p50 ${String(stats(samples).p50).padStart(6)}  p95 ${String(stats(samples).p95).padStart(6)}  max ${String(stats(samples).max).padStart(6)} ms (n=${samples.length})`);
};

// Sidebar (docs/sidebar-redesign.md §10.4): 3 accounts × 300 labels (?imap=1&labels=300,
// about 500 merged rows). window.__pgSidebarRender: each Sidebar render, its render start to its
// layout effect (the subtree's render and the DOM commit; an upper bound, as the rest of that
// commit is in it too). ui.sidebar_load: the worst sidebar subtree render alone
// (__pgSidebarRenderOnly: the whole app mounts in the same commit) while a fresh window loads
// (accounts, mailboxes, sync states arrive) with every fold closed;
// ui.sidebar_count_change: U on the cursor row (inbox unread moves) with Labels closed;
// ui.sidebar_labels_toggle: a click on Labels opening the ~500-row tree.
async function sidebarBench() {
  const load = [];
  for (let i = 0; i < 8; i++) {
    const p5 = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await p5.goto(`${base}/?threads=2000&newmail=0&imap=1&labels=300`);
    await p5.waitForFunction(() => document.querySelectorAll(".tl .row-main").length > 5 && document.querySelector("nav.sb [data-fold=labels]"), null, { timeout: 60_000 });
    await sleep(600);
    const xs = await p5.evaluate(() => window.__pgSidebarRenderOnly ?? []);
    if (xs.length) load.push(Math.max(...xs));
    if (i < 7) await p5.close();
    else {
      const hook5 = async (act, settle = 120) => {
        await p5.evaluate(() => (window.__pgSidebarRender = []));
        await act();
        await sleep(settle);
        return p5.evaluate(() => window.__pgSidebarRender ?? []);
      };
      await p5.evaluate(() => document.activeElement?.blur?.());
      const counts = [];
      for (let k = 0; k < 30; k++) counts.push(...(await hook5(() => p5.keyboard.press("u"))));
      const toggle = [];
      for (let k = 0; k < 12; k++) {
        const got = await hook5(() => p5.click("nav.sb [data-fold=labels] .sb-fold-head"), 200);
        if (k % 2 === 0) toggle.push(...got);
      }
      record("ui.sidebar_count_change", counts, 2);
      record("ui.sidebar_labels_toggle", toggle, 16);
      await p5.close();
    }
  }
  record("ui.sidebar_load", load, 8);
}
// Focus and the delight layer only (their own pages on a 3k mock; Your week on the main page).
if (flag("--delight-only")) {
  await page.goto(`${base}/?threads=3000&newmail=0&splits=0`);
  await page.waitForFunction(() => document.querySelectorAll(".tl .row-main").length > 5, null, { timeout: 60_000 });
  await delightBench();
  await browser.close();
  server.close();
  console.log(JSON.stringify(results.metrics, null, 2));
  process.exit(0);
}
// Reading pane (docs/reading-pane.md §10): the pane on (?pane=right), a 2,000-thread inbox.
// ui.pane_follow_j: J in the list, next row warm -> cursor moved and the pane painted with it
// (__pgKeyTimings; the switch is in the keypress commit, checked by data-pane-id);
// ui.pane_follow_to_stable: the same to every open body at its final height (__pgThreadStable);
// ui.pane_hold_j: pane switches during 20 auto-repeat J at 33 ms (value);
// ui.key_e_done_pane: E in the list -> row gone, cursor on the next, the pane painted with it;
// ui.pane_focus_enter: Enter -> the region switch committed (__pgPaneFocus; no remount);
// ui.pane_divider_frame: the work per divider pointermove (__pgPaneDivider: a CSS variable write).
async function paneBench() {
  const p6 = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await p6.goto(`${base}/?threads=2000&newmail=0&pane=right&reject=0`);
  await p6.waitForFunction(() => document.querySelectorAll(".tl .row-main").length > 5 && document.querySelector("section.pane article.tv"), null, { timeout: 60_000 });
  await sleep(600);
  await p6.evaluate(() => document.activeElement?.blur?.());
  const hook6 = async (name, act, settle = 150) => {
    await p6.evaluate((n) => (window[n] = []), name);
    await act();
    await sleep(settle);
    return p6.evaluate((n) => window[n] ?? [], name);
  };
  const synced = () => p6.evaluate(() => document.querySelector("section.pane")?.dataset.paneId === document.querySelector(".tl [aria-selected=true]")?.getAttribute("data-thread-id"));
  for (let i = 0; i < 5; i++) await p6.keyboard.press("j");
  await sleep(300);
  const follow = [];
  let lagged = 0;
  for (let i = 0; i < 40; i++) {
    follow.push(...(await hook6("__pgKeyTimings", () => p6.keyboard.press("j"), 150)));
    if (!(await synced())) lagged++;
  }
  record("ui.pane_follow_j", follow, 50);
  if (lagged) results.notes.push(`ui.pane_follow_j: the pane was behind the cursor after ${lagged} of 40 presses`);
  const stable = [];
  for (let i = 0; i < 30; i++) stable.push(...(await hook6("__pgThreadStable", () => p6.keyboard.press("j"), 300)));
  record("ui.pane_follow_to_stable", stable, 100);
  // Held J: 20 auto-repeats 33 ms apart, then let go.
  const sw0 = await p6.evaluate(() => window.__pgPaneSwitches?.() ?? 0);
  await p6.keyboard.down("j");
  for (let i = 0; i < 20; i++) {
    await sleep(33);
    await p6.keyboard.down("j");
  }
  await p6.keyboard.up("j");
  await sleep(300);
  const holdSwitches = (await p6.evaluate(() => window.__pgPaneSwitches?.() ?? 0)) - sw0;
  results.metrics["ui.pane_hold_j"] = { value: holdSwitches, budget: 2, note: "pane switches during 20 held-J repeats (trailing 90 ms rule)" };
  console.error(`${"ui.pane_hold_j".padEnd(30)} value ${holdSwitches} switches`);
  record("ui.key_e_done_pane", await (async () => {
    const out = [];
    for (let i = 0; i < 30; i++) out.push(...(await hook6("__pgKeyTimings", () => p6.keyboard.press("e"), 150)));
    return out;
  })(), 50);
  const focus = [];
  for (let i = 0; i < 30; i++) {
    focus.push(...(await hook6("__pgPaneFocus", () => p6.keyboard.press("Enter"), 80)));
    await p6.keyboard.press("Escape");
    await sleep(80);
  }
  record("ui.pane_focus_enter", focus, 16);
  const box = await p6.locator(".pane-divider").boundingBox();
  const y = box.y + box.height / 2;
  const frames = await hook6("__pgPaneDivider", async () => {
    for (let r = 0; r < 3; r++) {
      await p6.mouse.move(box.x + 4, y);
      await p6.mouse.down();
      for (let i = 1; i <= 30; i++) {
        await p6.mouse.move(box.x + 4 + (i % 15) * 12, y);
        await sleep(16);
      }
      await p6.mouse.up();
    }
  }, 200);
  record("ui.pane_divider_frame", frames, 4);
  await p6.close();
}
if (flag("--pane-only")) {
  await paneBench();
  await browser.close();
  server.close();
  console.log(JSON.stringify(results.metrics, null, 2));
  process.exit(0);
}
if (flag("--insights-only")) {
  await insightsBench();
  await browser.close();
  server.close();
  console.log(JSON.stringify(results.metrics, null, 2));
  process.exit(0);
}
if (flag("--remind-only")) {
  await remindBench();
  await browser.close();
  server.close();
  console.log(JSON.stringify(results.metrics, null, 2));
  process.exit(0);
}
if (flag("--sidebar-only")) {
  await sidebarBench();
  await browser.close();
  server.close();
  console.log(JSON.stringify(results.metrics, null, 2));
  process.exit(0);
}

// Attachments (docs/attachments.md §4): A / → in a conversation with files on two messages
// (?attach=multi, t5-acc1: 7 messages, the first folded) -> the focused chip painted (focus ring,
// Space keycap, a folded message expanded on the way). keydown -> post-paint (__pgKeyTimings).
{
  const p6 = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await p6.goto(`${base}/?threads=300&newmail=0&splits=0&attach=multi`);
  await p6.waitForFunction(() => document.querySelectorAll(".tl .row-main").length > 5, null, { timeout: 60_000 });
  await sleep(400);
  await p6.evaluate(() => document.activeElement?.blur?.());
  const idx = await p6.evaluate(() => [...document.querySelectorAll(".tl [role=option][data-thread-id]")].findIndex((r) => r.getAttribute("data-thread-id") === "t5-acc1"));
  for (let i = 0; i < idx; i++) await p6.keyboard.press("j");
  await p6.keyboard.press("Enter");
  await p6.waitForSelector('article.tv[data-thread-id="t5-acc1"] [data-file-id]');
  await sleep(400);
  const hook6 = async (act, settle = 80) => {
    await p6.evaluate(() => (window.__pgKeyTimings = []));
    await act();
    await sleep(settle);
    return p6.evaluate(() => window.__pgKeyTimings ?? []);
  };
  const cursor = [];
  for (let i = 0; i < 24; i++) cursor.push(...(await hook6(() => p6.keyboard.press(i % 3 === 2 ? "ArrowRight" : "a"))));
  record("ui.attachment_cursor", cursor.slice(1), 50);
  await p6.close();
}


await focusList();

// J / K in the list (warm-up a few first).
await keys("j", 5);
record("ui.key_j_list", await keys("j", 40), 50);
await keys("k", 20);

// S (star toggle) on the cursor row: pairs leave the data unchanged.
record("ui.key_s_star", await keys("s", 30), 50);

// E (mark done): removes the row; the next becomes the cursor.
record("ui.key_e_done", await keys("e", 30, { settle: 150 }), 50);

// H opens the When picker (Snooze); typing a time paints its preview (0.2.11 parser with zones).
{
  const opens = [];
  const typed = [];
  for (let i = 0; i < 12; i++) {
    opens.push(...(await hook("__pgKeyTimings", () => page.keyboard.press("h"), 150)));
    for (const ch of "tom 10 edt") typed.push(...(await hook("__pgWhenPreview", () => page.keyboard.press(ch === " " ? "Space" : ch), 30)));
    await page.keyboard.press("Escape");
    await sleep(120);
    await focusList();
  }
  record("ui.key_h_picker_open", opens, 50);
  record("ui.when_keystroke_preview", typed, 16);
}

// Open a thread (Enter), then J inside it = open the next (pre-loaded, cached) thread.
const enter = await keys("Enter", 1, { settle: 400 });
await sleep(300);
const inThread = await keys("j", 30, { settle: 250 });
record("ui.open_cached_thread_j", inThread, 50);
results.metrics["ui.open_first_thread_enter"] = { value: enter[0] ?? null, note: "first Enter (thread_get round trip through the mock, not cached)" };

// B6: J inside a thread → every open body's iframe loaded at its final height, painted
// (window.__pgThreadStable, src/features/thread/openTimings.ts).
const stable = [];
for (let i = 0; i < 30; i++) stable.push(...(await hook("__pgThreadStable", () => page.keyboard.press("j"), 300)));
record("ui.thread_open_to_stable", stable, 100);
await page.keyboard.press("Escape");
await sleep(300);

// Focus mode (docs/focus-mode.md): G F, then each decision (E) and skip (J) opens the walk's
// next conversation (warmed ahead of the cursor, as J in a conversation).
{
  await focusList();
  await page.keyboard.press("g");
  await page.keyboard.press("f");
  await sleep(1200);
  await keys("j", 3, { settle: 250 });
  // Smart's checkpoint after this week's sections takes no decision keys: ↵ carries on.
  const pastCheckpoint = async () => {
    if (await page.$(".fx-card--checkpoint")) {
      await page.keyboard.press("Enter");
      await sleep(300);
    }
  };
  record("ui.focus_decide", await keys("e", 20, { settle: 250, between: pastCheckpoint }), 50);
  record("ui.focus_skip", await keys("j", 20, { settle: 250, between: pastCheckpoint }), 50);
  await page.keyboard.press("Escape");
  await sleep(300);
  await focusList();
}

// Smart routing and delight (docs/delight-and-focus.md §14), on a fresh page each so every
// session starts the same. paintAfter: keydown (or click) -> `cond` true -> the next paint.
async function paintAfter(p, act, cond, timeout = 3000) {
  const armed = p.evaluate(
    ([c, ms]) =>
      new Promise((res) => {
        const f = new Function(`return (${c})`);
        const t0 = performance.now();
        const start = () => window.__pgBenchT0 ?? t0;
        const tick = () => {
          if (performance.now() - t0 > ms) return res(null);
          if (window.__pgBenchT0 !== undefined && f()) {
            requestAnimationFrame(() => {
              const ch = new MessageChannel();
              ch.port1.onmessage = () => res(performance.now() - start());
              ch.port2.postMessage(0);
            });
          } else requestAnimationFrame(tick);
        };
        tick();
      }),
    [cond, timeout],
  );
  await p.evaluate(() => {
    delete window.__pgBenchT0;
    const mark = () => (window.__pgBenchT0 = performance.now());
    window.addEventListener("keydown", mark, { capture: true, once: true });
    window.addEventListener("pointerdown", mark, { capture: true, once: true });
  });
  await act();
  return armed;
}
// Insights (docs/insights.md §6): G Y -> every card painted from the snapshot; ] -> numbers
// swapped (pure TypeScript); a map hover's read-out; Esc -> the previous view painted. Rich mock.
async function insightsBench() {
  const allCards = 'document.querySelector(".ins-page:not([hidden]) .ins-grid [data-insights-card=records]") && document.querySelector(".ins-page:not([hidden]) [data-insights-card=year] .ins-map")';
  const freshPage = async () => {
    const p = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await p.goto(`${base}/?threads=3000&newmail=0&splits=0&insights=rich`);
    await p.waitForFunction(() => document.querySelectorAll(".tl .row-main").length > 5, null, { timeout: 60_000 });
    await sleep(500);
    await p.evaluate(() => document.activeElement?.blur?.());
    return p;
  };
  // The first open of a session: the lazy chunk, the mount, the snapshot parse and every card's
  // figures (the opens after it are a visibility flip). A fresh window each.
  const first = [];
  for (let i = 0; i < 5; i++) {
    const p = await freshPage();
    await p.keyboard.press("g");
    const t = await paintAfter(p, () => p.keyboard.press("y"), allCards, 8000);
    if (t !== null) first.push(t);
    await p.close();
  }
  record("ui.insights_first_open", first, 250);
  const p2 = await freshPage();
  const gy = async () => {
    await p2.keyboard.press("g");
    await p2.keyboard.press("y");
  };
  // J in the list before Insights was ever opened, and again after it has been opened and
  // closed (it stays mounted, hidden): §6, nothing added to a key handler outside its view.
  const keysOn = async (key, n) => {
    const out = [];
    for (let i = 0; i < n; i++) {
      await p2.evaluate(() => (window.__pgKeyTimings = []));
      await p2.keyboard.press(key);
      await sleep(120);
      out.push(...(await p2.evaluate(() => window.__pgKeyTimings ?? [])));
    }
    return out;
  };
  await keysOn("j", 5);
  const jBefore = await keysOn("j", 40);
  await keysOn("k", 40);
  // First open: the chunk and the first snapshot (measured above on fresh windows).
  await gy();
  await p2.waitForSelector("[data-insights-ready]", { timeout: 10_000 });
  await p2.keyboard.press("Escape");
  await sleep(300);
  const open = [];
  const range = [];
  const back = [];
  const hover = [];
  // keydown -> the condition holds in a DOM mutation callback: to the commit (the paint then
  // waits for the next vsync, up to 16.7 ms whatever the work), as ui.when_keystroke_preview.
  const commitAfter = async (act, cond) => {
    await p2.evaluate((c) => {
      const f = new Function(`return (${c})`);
      window.__pgCommit = { t0: null, t1: null };
      const st = window.__pgCommit;
      // React commits a key's update in a microtask at the end of the event; a task queued from
      // the keydown runs after it, so the first check that sees the condition is the commit.
      const check = (n) => {
        if (f()) st.t1 = performance.now();
        else if (n < 500) setTimeout(() => check(n + 1), 0);
      };
      window.addEventListener(
        "keydown",
        () => {
          st.t0 ??= performance.now();
          setTimeout(() => check(0), 0);
        },
        { capture: true, once: true },
      );
    }, cond);
    await act();
    for (let k = 0; k < 100; k++) {
      const v = await p2.evaluate(() => (window.__pgCommit.t1 !== null ? window.__pgCommit.t1 - window.__pgCommit.t0 : null));
      if (v !== null) return v;
      await sleep(20);
    }
    return null;
  };
  for (let i = 0; i < 10; i++) {
    // G first, then the measured Y (the command runs on Y).
    await p2.keyboard.press("g");
    const t = await paintAfter(p2, () => p2.keyboard.press("y"), allCards);
    if (t !== null) open.push(t);
    await p2.waitForSelector("[data-insights-ready]", { timeout: 10_000 });
    await sleep(150);
    for (const [k, want] of [["]", "year"], ["[", "month"]]) {
      const r = await commitAfter(() => p2.keyboard.press(k), `document.querySelector(".ins-page:not([hidden])")?.getAttribute("data-insights-range") === "${want}"`);
      if (r !== null) range.push(r);
      await sleep(80);
    }
    hover.push(
      ...(await p2.evaluate(() => {
        const out = document.querySelector("[data-insights-readout]");
        const rects = [...document.querySelectorAll(".ins-map rect[data-i]")].slice(200, 230);
        return rects.map((r) => {
          const t0 = performance.now();
          r.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
          void out?.textContent;
          return performance.now() - t0;
        });
      })),
    );
    const b = await commitAfter(() => p2.keyboard.press("Escape"), '!document.querySelector(".ins-page:not([hidden])") && !!document.querySelector(".tl .row-main")');
    if (b !== null) back.push(b);
    await sleep(200);
  }
  record("ui.insights_open", open, 50);
  record("ui.insights_range", range, 16);
  record("ui.insights_map_hover", hover, 4);
  record("ui.insights_back", back, 16);
  // The spec's numbers hold at the median (budgets.json, stat p50); these keep the tail in check.
  for (const k of ["ui.insights_open", "ui.insights_range", "ui.insights_back"]) results.metrics[`${k}_p95`] = results.metrics[k];
  await p2.evaluate(() => document.activeElement?.blur?.());
  await keysOn("j", 5);
  const jAfter = await keysOn("j", 40);
  record("ui.key_j_after_insights", jAfter, 50);
  const before = stats(jBefore);
  const after = stats(jAfter);
  results.metrics["ui.insights_hidden_overhead"] = { value: +(after.p50 - before.p50).toFixed(2), note: `J p50 after an Insights open and close minus before (${after.p50} - ${before.p50} ms)` };
  console.error(`ui.insights_hidden_overhead      ${results.metrics["ui.insights_hidden_overhead"].value} ms (J p50 ${before.p50} -> ${after.p50})`);
  await p2.close();
}

async function delightBench() {
  const fresh = async (q = "", init) => {
    const p2 = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    if (init) await p2.addInitScript(init);
    await p2.goto(`${base}/?threads=3000&newmail=0&splits=0${q}`);
    await p2.waitForFunction(() => document.querySelectorAll(".tl .row-main").length > 5, null, { timeout: 60_000 });
    await sleep(500);
    await p2.evaluate(() => document.activeElement?.blur?.());
    return p2;
  };
  const startF = async (p2) => {
    await p2.keyboard.press("g");
    await p2.keyboard.press("f");
    await p2.waitForSelector("[data-focus-section] ~ .fx-left, .fx-left[data-focus-left]", { timeout: 5000 });
    await p2.waitForSelector("article.tv[data-thread-id]", { timeout: 5000 });
    await sleep(300);
  };
  const cur = 'document.querySelector("article.tv[data-thread-id]")?.getAttribute("data-thread-id")';
  const reorder = [];
  const back = [];
  const jump = [];
  const endCard = [];
  const full = [];
  const off = [];
  for (let i = 0; i < 6; i++) {
    const p2 = await fresh();
    await startF(p2);
    // E at level full (the default): key -> next conversation painted.
    for (let k = 0; k < 4; k++) {
      const was = await p2.evaluate(new Function(`return ${cur}`));
      const t = await paintAfter(p2, () => p2.keyboard.press("e"), `${cur} && ${cur} !== ${JSON.stringify(was)}`);
      if (t !== null) full.push(t);
    }
    // Newest (first load), then Smart again (loaded: no request).
    let t = await paintAfter(p2, () => p2.click(".fx-order-btn:nth-child(2)"), `document.querySelector(".fx-order-btn.is-on")?.textContent === "Newest" && !document.querySelector(".fx-card--loading") && ${cur}`);
    if (t !== null) reorder.push(t);
    await sleep(150);
    t = await paintAfter(p2, () => p2.click(".fx-order-btn:nth-child(1)"), `document.querySelector(".fx-order-btn.is-on")?.textContent === "Smart" && ${cur}`);
    if (t !== null) back.push(t);
    await sleep(150);
    // ] -> the next section's first conversation painted.
    for (let k = 0; k < 2; k++) {
      const sec = await p2.evaluate(() => document.querySelector("[data-focus-section]")?.getAttribute("data-focus-section"));
      t = await paintAfter(p2, () => p2.keyboard.press("]"), `document.querySelector("[data-focus-section]")?.getAttribute("data-focus-section") !== ${JSON.stringify(sec)} && ${cur}`);
      if (t !== null) jump.push(t);
      await sleep(200);
    }
    await p2.close();
  }
  // Level off: the same E, for the delight layer's overhead.
  for (let i = 0; i < 3; i++) {
    const p2 = await fresh("", () => localStorage.setItem("pg.mock.settings", JSON.stringify({ values: { "delight.level": "off" } })));
    await startF(p2);
    for (let k = 0; k < 4; k++) {
      const was = await p2.evaluate(new Function(`return ${cur}`));
      const t = await paintAfter(p2, () => p2.keyboard.press("e"), `${cur} && ${cur} !== ${JSON.stringify(was)}`);
      if (t !== null) off.push(t);
    }
    await p2.close();
  }
  // The last decision -> the end card (or checkpoint) painted, on a small inbox.
  for (let i = 0; i < 5; i++) {
    const p2 = await fresh().catch(() => null);
    if (!p2) continue;
    await p2.goto(`${base}/?threads=40&newmail=0&splits=0`);
    await p2.waitForFunction(() => document.querySelectorAll(".tl .row-main").length > 0, null, { timeout: 30_000 });
    await sleep(300);
    await p2.evaluate(() => document.activeElement?.blur?.());
    await startF(p2).catch(() => undefined);
    for (let k = 0; k < 12; k++) {
      const done = await p2.evaluate(() => !!document.querySelector(".fx-card--end, .fx-card--checkpoint"));
      if (done) break;
      const left = await p2.evaluate(() => Number(document.querySelector("[data-focus-left]")?.getAttribute("data-focus-left") ?? 0));
      if (left <= 1) {
        const t = await paintAfter(p2, () => p2.keyboard.press("e"), `!!document.querySelector(".fx-card--end, .fx-card--checkpoint")`);
        if (t !== null) endCard.push(t);
        break;
      }
      await p2.keyboard.press("e");
      await sleep(120);
      if (await p2.evaluate(() => !!document.querySelector(".fx-card--checkpoint"))) {
        await p2.keyboard.press("Enter");
        await sleep(150);
      }
    }
    await p2.close();
  }
  // Zero state: the last E in a small inbox list -> the zero state painted.
  const zero = [];
  for (let i = 0; i < 5; i++) {
    const p2 = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await p2.goto(`${base}/?threads=40&newmail=0&splits=0`);
    await p2.waitForFunction(() => document.querySelectorAll(".tl .row-main").length > 0, null, { timeout: 30_000 });
    await sleep(300);
    await p2.evaluate(() => document.activeElement?.blur?.());
    for (let k = 0; k < 10; k++) {
      const n = await p2.evaluate(() => document.querySelectorAll(".tl .row-main").length);
      if (n === 1) {
        const t = await paintAfter(p2, () => p2.keyboard.press("e"), `!!document.querySelector(".dl-zero")`);
        if (t !== null) zero.push(t);
        break;
      }
      await p2.keyboard.press("e");
      await sleep(150);
    }
    await p2.close();
  }
  // Your week from the palette: Enter on "Show your week" -> the dialog painted.
  const week = [];
  for (let i = 0; i < 8; i++) {
    await page.evaluate(() => document.activeElement?.blur?.());
    await page.keyboard.press("Meta+k");
    await page.waitForSelector('[role=dialog][aria-label="Command palette"]', { timeout: 3000 });
    await page.keyboard.type("Show your week");
    await sleep(150);
    const t = await paintAfter(page, () => page.keyboard.press("Enter"), `!!document.querySelector('[role=dialog][aria-label="Your week"]')`);
    if (t !== null) week.push(t);
    await page.keyboard.press("Escape");
    await sleep(150);
  }
  record("ui.focus_reorder", reorder, 50);
  record("ui.focus_reorder_back", back, 16);
  record("ui.focus_section_jump", jump, 50);
  record("ui.focus_end_card", endCard, 50);
  record("ui.zero_state", zero, 50);
  record("ui.week_popover", week, 50);
  const p50 = (xs) => stats(xs).p50 ?? 0;
  results.metrics["ui.delight_overhead"] = { value: +Math.max(0, p50(full) - p50(off)).toFixed(2), budget: 3, note: `E in Focus: p50 at level full ${p50(full)} ms minus level off ${p50(off)} ms (n=${full.length}/${off.length})` };
  console.error(`${"ui.delight_overhead".padEnd(30)} ${results.metrics["ui.delight_overhead"].value} ms (full ${p50(full)} − off ${p50(off)})`);
  // The tail too: p95 at level full minus level off (a slot line or a ledger flush on a slow key).
  const p95 = (xs) => stats(xs).p95 ?? 0;
  results.metrics["ui.delight_overhead_p95"] = { value: +Math.max(0, p95(full) - p95(off)).toFixed(2), budget: 8, note: `E in Focus: p95 at level full ${p95(full)} ms minus level off ${p95(off)} ms (n=${full.length}/${off.length})` };
  console.error(`${"ui.delight_overhead_p95".padEnd(30)} ${results.metrics["ui.delight_overhead_p95"].value} ms (full ${p95(full)} − off ${p95(off)})`);
}
await delightBench();
await insightsBench();
await focusList();
await focusList();

// Q4: J J then Enter 30 ms later from the list: the thread must paint from the prefetch cache,
// never the skeleton (window.__pgThreadSkeletons counts skeleton mounts).
{
  const skel = () => page.evaluate(() => window.__pgThreadSkeletons ?? 0);
  const before = await skel();
  const opens = [];
  for (let i = 0; i < 20; i++) {
    // Fast J: two rows on (past the neighbour the open thread warmed), Enter 30 ms later.
    await page.keyboard.press("j");
    await sleep(10);
    await page.keyboard.press("j");
    await sleep(30);
    opens.push(...(await hook("__pgKeyTimings", () => page.keyboard.press("Enter"), 200)));
    await page.keyboard.press("Escape");
    await sleep(150);
    await focusList();
  }
  const n = (await skel()) - before;
  results.metrics["ui.open_thread_fast_j"] = { value: n, budget_max: 0, enter: stats(opens), note: "skeleton mounts over 20 × (J, 10 ms, J, 30 ms, Enter) from the list" };
  console.error(`${"ui.open_thread_fast_j".padEnd(30)} ${n} skeletons in 20 opens; Enter p95 ${stats(opens).p95} ms`);
}
await focusList();

// Palette (⌘K) open; Escape closes.
const pal = [];
for (let i = 0; i < 15; i++) {
  pal.push(...(await hook("__pgKeyTimings", () => page.keyboard.press("Meta+k"), 150)));
  await page.keyboard.press("Escape");
  await sleep(120);
}
record("ui.palette_open", pal, 50);
await focusList();

// Shortcut sheet ("?") open; Escape closes.
const sheet = [];
for (let i = 0; i < 15; i++) {
  sheet.push(...(await hook("__pgKeyTimings", () => page.keyboard.press("?"), 150)));
  await page.keyboard.press("Escape");
  await sleep(120);
}
record("ui.shortcuts_open", sheet, 50);
await focusList();

// Composer (C) open + autocomplete keystrokes in To; Escape closes and keeps the draft.
const comp = [];
const auto = [];
for (let i = 0; i < 8; i++) {
  comp.push(...(await hook("__pgComposerOpen", () => page.keyboard.press("c"), 300)));
  const to = page.locator('input[aria-label="To"]').first();
  if (await to.count()) {
    for (const ch of ["m", "a", "y"]) {
      const got = await hook("__pgAutocompleteTimings", () => page.keyboard.type(ch), 120);
      auto.push(...got.map((g) => g.keyToCommit));
    }
    await to.fill("");
  }
  await page.keyboard.press("Escape");
  await sleep(150);
  await page.keyboard.press("Escape");
  await sleep(250);
  await focusList();
}
record("ui.composer_open", comp.slice(1), 50); // first open is cold (code + layout warm-up)
results.metrics["ui.composer_open_first"] = { value: comp[0] ?? null, note: "first composer open (cold)" };
record("ui.autocomplete_keystroke", auto, 30);
if (!auto.length) results.notes.push("autocomplete: no samples (To field not found or no suggestions)");

// Split Tab: next split.
await focusList();
record("ui.key_tab_split", await keys("Tab", 20, { settle: 200 }), 50);
await page.keyboard.press("g");
await page.keyboard.press("i");
await sleep(300);

// B2: view switch -> the new view's real rows painted (window.__pgViewRows: keydown to the
// post-paint of the first frame holding them; a skeleton frame doesn't count). Warm: the
// per-view first-page cache as the app keeps it (the views visited plus idle prefetch).
// Cold: the cache emptied right before each key, so every switch reads the view (report only).
const SWITCHES = [["Tab"], ["Tab"], ["Shift+Tab"], ["g", "s"], ["g", "i"], ["g", "t"], ["g", "i"], ["g", "d"], ["g", "i"]];
async function viewSwitches(rounds, { cold = false } = {}) {
  const out = [];
  for (let r = 0; r < rounds; r++) {
    for (const seq of SWITCHES) {
      if (cold) await page.evaluate(() => window.__pgViewCacheClear?.());
      const before = await page.evaluate(() => (window.__pgViewRows = []).length);
      for (const k of seq) await page.keyboard.press(k);
      await sleep(cold ? 250 : 400);
      out.push(...(await page.evaluate((b) => (window.__pgViewRows ?? []).slice(b), before)));
    }
  }
  return out;
}
await focusList();
await viewSwitches(1); // warm-up: visits each view once (and lets idle prefetch run)
record("ui.view_switch_to_rows", await viewSwitches(3), 50);
record("ui.view_switch_to_rows_cold", await viewSwitches(2, { cold: true }), null);
await page.keyboard.press("g");
await page.keyboard.press("i");
await sleep(300);

// Q3: J while the engine syncs (the mock emits mail:changed at 5 Hz: thread commits near the
// top of the inbox, bodies, folder status; accounts "syncing", so lists refresh <= 5x/s).
await focusList();
await page.evaluate(() => window.__peregrineMock?.syncStorm?.(5));
await sleep(500);
await keys("j", 5);
const callsAt = await page.evaluate(() => window.__peregrineMock?.calls?.() ?? {});
const stormT0 = Date.now();
record("ui.key_j_during_sync", await keys("j", 40, { settle: 120 }), 50);
const callsEnd = await page.evaluate(() => window.__peregrineMock?.calls?.() ?? {});
const stormSec = (Date.now() - stormT0) / 1000;
await keys("k", 20);
await page.evaluate(() => window.__peregrineMock?.syncStorm?.(0));
await sleep(300);
// Q3: list, split and sidebar reads per second during the storm (report only).
{
  const per = (c) => +(((callsEnd[c] ?? 0) - (callsAt[c] ?? 0)) / stormSec).toFixed(2);
  const reads = { threads_pages: per("threads_pages"), splits_list: per("splits_list"), mailboxes_list: per("mailboxes_list") };
  results.metrics["ui.sync_storm_reads_per_s"] = { value: +(reads.threads_pages + reads.splits_list + reads.mailboxes_list).toFixed(2), ...reads, note: "backend reads per second while the mock emits mail:changed at 5 Hz (1/3 thread commits, 1/3 bodies, 1/3 folder status); report only" };
  console.error(`${"ui.sync_storm_reads_per_s".padEnd(30)} ${JSON.stringify(reads)}`);
}

// Search: '/', type queries char by char, one key every 180 ms (Q2: no debounce, so each
// key is sent at once with nothing in flight; latest wins). The mock's search_threads is a linear JS scan + sort of every thread per
// keystroke (~60-90 ms at 100k), so at 100k this measures the mock, not Peregrine: the
// 100k number is report-only and the gated one runs against a 12k-thread mock (scan
// ~8 ms, about the Rust engine's p50). The core 100k search cost is gated by
// search.keystroke in the Rust suite.
async function searchRun(pg) {
  const out = [];
  for (const q of ["budget", "from:ana", "kickoff notes", "is:unread", "invoice"]) {
    await pg.keyboard.press("/");
    await sleep(250);
    for (const ch of q) {
      const before = await pg.evaluate(() => (window.__pgSearchTimings = []).length);
      await pg.keyboard.type(ch);
      await sleep(180);
      out.push(...(await pg.evaluate((b) => (window.__pgSearchTimings ?? []).slice(b), before)));
    }
    await pg.keyboard.press("Escape");
    await sleep(100);
    await pg.keyboard.press("Escape");
    await sleep(250);
    await pg.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined));
  }
  return out;
}
// Burst: a fast typist (one key every BURST_KEY_MS) types a whole query, so keys arrive while
// a query is in flight and Q2's trailing coalescing runs. One sample per query: last key ->
// results for the final text painted (the newest timing; it is measured from the newest key).
const BURST_KEY_MS = 30;
async function searchBurst(pg, rounds = 3) {
  const out = [];
  for (let r = 0; r < rounds; r++) {
    for (const q of ["budget", "from:ana", "kickoff notes", "is:unread", "invoice"]) {
      await pg.keyboard.press("/");
      await sleep(250);
      const before = await pg.evaluate(() => (window.__pgSearchTimings = []).length);
      for (const ch of q) {
        await pg.keyboard.type(ch);
        await sleep(BURST_KEY_MS);
      }
      await sleep(700);
      const got = await pg.evaluate((b) => (window.__pgSearchTimings ?? []).slice(b), before);
      if (got.length) out.push(got[got.length - 1]);
      await pg.keyboard.press("Escape");
      await sleep(100);
      await pg.keyboard.press("Escape");
      await sleep(250);
      await pg.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined));
    }
  }
  return out;
}
record("ui.search_keystroke_mock100k", await searchRun(page), null);
record("ui.search_burst_mock100k", await searchBurst(page, 1), null);

// Scroll: drive the list's scrollTop from rAF (main-thread scroll, the worst case) and
// count frames that missed the 16.7 ms vsync.
await page.keyboard.press("g");
await page.keyboard.press("a");
await sleep(500);
const scroll = await page.evaluate(async () => {
  const el = document.querySelector(".tl");
  if (!el) return null;
  el.scrollTop = 0;
  await new Promise((r) => setTimeout(r, 200));
  const ts = [];
  const STEP = 240; // px per frame ≈ 14,400 px/s: a fast flick, re-windows every frame
  const FRAMES = 600;
  await new Promise((resolve) => {
    let n = 0;
    const tick = (t) => {
      ts.push(t);
      el.scrollTop += STEP;
      if (++n < FRAMES) requestAnimationFrame(tick);
      else resolve();
    };
    requestAnimationFrame(tick);
  });
  const dts = ts.slice(1).map((t, i) => t - ts[i]);
  const vsync = [...dts].sort((a, b) => a - b)[Math.floor(dts.length / 2)];
  const dropped = dts.reduce((s, d) => s + Math.max(0, Math.round(d / vsync) - 1), 0);
  return { frames: dts.length, vsync_ms: vsync, dropped, p95_frame_ms: [...dts].sort((a, b) => a - b)[Math.floor(dts.length * 0.95)], max_frame_ms: Math.max(...dts), scrolled_px: el.scrollTop, rows_in_dom: el.querySelectorAll(".row-main").length };
});
if (scroll) {
  const fps = 1000 / scroll.vsync_ms;
  results.metrics["ui.scroll_dropped_frames_pct"] = { value: +((100 * scroll.dropped) / (scroll.frames + scroll.dropped)).toFixed(2), budget_max: 1, ...scroll, effective_fps: +((1000 * scroll.frames) / (scroll.frames * scroll.vsync_ms + scroll.dropped * scroll.vsync_ms)).toFixed(1), display_hz: +fps.toFixed(1) };
  console.error(`ui.scroll                      ${scroll.frames} frames, ${scroll.dropped} dropped, p95 frame ${scroll.p95_frame_ms.toFixed(1)} ms, max ${scroll.max_frame_ms.toFixed(1)} ms, ${scroll.rows_in_dom} rows in DOM`);
}

// Bulk actions (ACT-4): keydown → the list repainted, from local data.
//  ui.bulk_done_100    E on 100 checked rows of the inbox (Z puts them back between samples)
//  ui.bulk_done_1000   S on 1,000 checked rows of All Mail (S again toggles back)
//  ui.select_all_done  ⌘A in All Mail (~90k threads; the selection stays in Rust), then S
//  ui.select_all_key   the ⌘A keypress itself (rows checked, bar updated)
//  ui.select_all_resolve  ⌘A → Rust's count in the bar (report only; the mock answers in 2-6 ms)
//  ui.select_all_hold  S pressed right after ⌘A, before the selection is in (overlay hold)
/** Wait until the page is quiet (the mock engine has worked through the last bulk action: at
 *  ~90k threads that is seconds of in-page JS that would otherwise land in the next sample). */
async function quiet(maxMs = 20_000) {
  await page.evaluate(async (max) => {
    const t0 = performance.now();
    let calm = 0;
    while (calm < 6 && performance.now() - t0 < max) {
      const s = performance.now();
      await new Promise((r) => setTimeout(r, 50));
      calm = performance.now() - s < 60 ? calm + 1 : 0;
    }
  }, maxMs);
}
async function selectFirst(n) {
  return page.evaluate((k) => window.__pgSelectFirst?.(k) ?? 0, n);
}
{
  await page.keyboard.press("Escape");
  await page.keyboard.press("g");
  await page.keyboard.press("i");
  await sleep(600);
  await focusList();
  const e100 = [];
  for (let i = 0; i < 12; i++) {
    const got = await selectFirst(100);
    await sleep(150);
    if (got < 100) results.notes.push(`bulk_done_100: only ${got} rows checked`);
    e100.push(...(await hook("__pgKeyTimings", () => page.keyboard.press("e"), 200)));
    await page.keyboard.press("z");
    await sleep(900);
  }
  record("ui.bulk_done_100", e100, 50);

  await page.keyboard.press("g");
  await page.keyboard.press("a");
  await sleep(800);
  await focusList();
  const s1000 = [];
  for (let i = 0; i < 10; i++) {
    const got = await selectFirst(1000);
    await sleep(200);
    if (got < 1000) results.notes.push(`bulk_done_1000: only ${got} rows checked`);
    s1000.push(...(await hook("__pgKeyTimings", () => page.keyboard.press("s"), 250)));
    await page.keyboard.press("Escape");
    await sleep(1200);
  }
  record("ui.bulk_done_1000", s1000, 50);

  const all = [];
  const resolve = [];
  const cmdA = [];
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press("Escape");
    await sleep(300);
    await quiet();
    const before = await page.evaluate(() => (window.__pgKeyTimings = []).length); // fresh: see hook()
    const t = await page.evaluate(() => performance.now());
    await page.keyboard.press("Meta+a");
    // The Rust (mock) selection answers while the user reaches for the next key.
    await page.waitForFunction(() => /selected/.test(document.querySelector(".main-selected")?.textContent ?? ""), null, { timeout: 10_000 });
    resolve.push((await page.evaluate(() => performance.now())) - t);
    await sleep(400);
    cmdA.push(...(await page.evaluate((b) => (window.__pgKeyTimings ?? []).slice(b, b + 1), before)));
    await quiet();
    all.push(...(await hook("__pgKeyTimings", () => page.keyboard.press("s"), 300)));
    await quiet(); // the mock engine works through the tasks
  }
  record("ui.select_all_done", all, 50);
  record("ui.select_all_key", cmdA, 50);
  results.metrics["ui.select_all_resolve"] = { ...stats(resolve), note: "Cmd+A -> Rust (mock) count in the bar, incl. polling; report only" };
  console.error(`${"ui.select_all_resolve".padEnd(30)} p50 ${String(stats(resolve).p50).padStart(6)}  p95 ${String(stats(resolve).p95).padStart(6)} ms`);

  // S right after ⌘A: shown at once on the loaded rows (hold) while the selection resolves.
  const hold = [];
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press("Escape");
    await sleep(300);
    await quiet();
    await page.keyboard.press("Meta+a");
    const got = await hook("__pgKeyTimings", () => page.keyboard.press("s"), 300);
    hold.push(...got.slice(-1));
    await quiet();
  }
  record("ui.select_all_hold", hold, 50);
  results.metrics["ui.select_all_total"] = { value: await page.evaluate(() => window.__peregrineMock?.threadCount?.() ?? null), note: "threads in the mock; select all runs in All Mail" };
  await page.keyboard.press("Escape");
  await page.keyboard.press("g");
  await page.keyboard.press("i");
  await sleep(300);
}

// Gated search run against a 12k-thread mock (see searchRun).
{
  const p2 = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await p2.goto(`${base}/?threads=12000&newmail=0`);
  await p2.waitForFunction(() => document.querySelectorAll(".tl .row-main").length > 5, null, { timeout: 60_000 });
  await sleep(500);
  record("ui.search_keystroke", await searchRun(p2), 60);
  record("ui.search_burst", await searchBurst(p2), 60);
  await p2.close();
}

// Remind me (docs/remind-me.md §6.4), on a 12k-thread mock with the plain inbox (no splits).
//  ui.remind_apply           ↵ in the Remind picker -> the rows gone from the inbox list,
//                            painted (__pgRemindApply): one row, and a 500-row selection
//  ui.reminders_view_open    G H -> the Reminders list painted with 2,000 reminders, half that
//                            left the inbox, half watched elsewhere (?reminders=2000; __pgRemindersOpen)
async function remindBench() {
  const p3 = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await p3.goto(`${base}/?threads=12000&newmail=0&splits=0`);
  await p3.waitForFunction(() => document.querySelectorAll(".tl .row-main").length > 5, null, { timeout: 60_000 });
  await sleep(500);
  const hook3 = async (name, act, settle = 200) => {
    await p3.evaluate((n) => (window[n] = []), name);
    await act();
    await sleep(settle);
    return p3.evaluate((n) => window[n] ?? [], name);
  };
  const pickerOpen = () => p3.waitForSelector("[role=dialog].when input.when-input", { timeout: 15000 });
  const apply = [];
  for (let i = 0; i < 20; i++) {
    await p3.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    await p3.keyboard.press("h");
    await pickerOpen();
    apply.push(...(await hook3("__pgRemindApply", () => p3.keyboard.press("Enter"))));
  }
  const bulk = [];
  for (let i = 0; i < 4; i++) {
    await p3.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    await p3.keyboard.press("x");
    for (let k = 0; k < 499; k++) await p3.keyboard.press("Shift+J");
    await p3.waitForFunction(() => /500 conversations selected/.test(document.body.textContent ?? ""), null, { timeout: 20_000 }).catch(() => {});
    await p3.keyboard.press("h");
    await pickerOpen();
    bulk.push(...(await hook3("__pgRemindApply", () => p3.keyboard.press("Enter"), 400)));
  }
  record("ui.remind_apply", apply, 50);
  record("ui.remind_apply_500", bulk, 50);
  await p3.close();

  const p4 = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await p4.goto(`${base}/?threads=12000&newmail=0&splits=0&reminders=2000`);
  await p4.waitForFunction(() => document.querySelectorAll(".tl .row-main").length > 5, null, { timeout: 60_000 });
  await sleep(800);
  const open = [];
  for (let i = 0; i < 14; i++) {
    await p4.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    const got = await (async () => {
      await p4.evaluate(() => (window.__pgRemindersOpen = []));
      await p4.keyboard.press("g");
      await p4.keyboard.press("h");
      await p4.waitForSelector(".snz-list .snz-row", { timeout: 10_000 });
      await sleep(200);
      return p4.evaluate(() => window.__pgRemindersOpen ?? []);
    })();
    if (i > 1) open.push(...got); // two warm-ups
    await p4.keyboard.press("g");
    await p4.keyboard.press("i");
    await p4.waitForFunction(() => !document.querySelector(".snz-list"), null, { timeout: 10_000 });
    await sleep(150);
  }
  record("ui.reminders_view_open", open, 50);
  await p4.close();
}
await remindBench();

// AI bar v3 (⌘J card + quick bar) on a 20,000-character body, against the mock provider.
{
  const p3 = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await p3.goto(`${base}/?threads=2000&newmail=0&ai=configured&aifail=0&reject=0`);
  await p3.waitForFunction(() => document.querySelectorAll(".tl .row-main").length > 5, null, { timeout: 60_000 });
  await sleep(400);
  const hook3 = async (name, act, settle = 150) => {
    const before = await p3.evaluate((n) => (window[n] = []).length, name);
    await act();
    await sleep(settle);
    return p3.evaluate(([n, b]) => (window[n] ?? []).slice(b), [name, before]);
  };
  // Thread opens with a key set: every open and prefetch also reads ai_thread_extras (held for at
  // most EXTRAS_WAIT_MS). The same J-in-a-thread and fast-J checks as above, on this page.
  {
    await p3.evaluate(() => document.activeElement?.blur?.());
    const keys3 = async (key, n, settle) => {
      const out = [];
      for (let i = 0; i < n; i++) out.push(...(await hook3("__pgKeyTimings", () => p3.keyboard.press(key), settle)));
      return out;
    };
    await keys3("Enter", 1, 400);
    await sleep(300);
    record("ui.open_cached_thread_j_ai", await keys3("j", 30, 250), 50);
    await p3.keyboard.press("Escape");
    await sleep(300);
    await p3.evaluate(() => document.activeElement?.blur?.());
    const skel = () => p3.evaluate(() => window.__pgThreadSkeletons ?? 0);
    const before = await skel();
    for (let i = 0; i < 20; i++) {
      await p3.keyboard.press("j");
      await sleep(10);
      await p3.keyboard.press("j");
      await sleep(30);
      await keys3("Enter", 1, 200);
      await p3.keyboard.press("Escape");
      await sleep(150);
      await p3.evaluate(() => document.activeElement?.blur?.());
    }
    const n = (await skel()) - before;
    results.metrics["ui.open_thread_fast_j_ai"] = { value: n, budget_max: 0, note: "as ui.open_thread_fast_j, with an AI key (extras read with every open and prefetch)" };
    console.error(`${"ui.open_thread_fast_j_ai".padEnd(30)} ${n} skeletons in 20 opens`);
  }
  await p3.evaluate(() => document.activeElement?.blur?.());
  await p3.keyboard.press("c");
  await p3.waitForSelector("section.composer .ed-body");
  // 20,000 characters of own text (paragraphs) before the signature.
  await p3.evaluate(() => {
    const b = document.querySelector("section.composer .ed-body");
    const para = "We can take delivery on Friday morning; the customs paperwork is with the broker and the invoice total is $4,000. ";
    const own = Array.from({ length: 40 }, (_, i) => `<p>${para.repeat(4).slice(0, 500)} ${i}</p>`).join("");
    b.insertAdjacentHTML("afterbegin", own);
    b.dispatchEvent(new Event("input", { bubbles: true }));
    b.focus();
  });
  const caretIn = (k) =>
    p3.evaluate((i) => {
      const b = document.querySelector("section.composer .ed-body");
      const t = b.children[i].firstChild;
      const r = document.createRange();
      r.setStart(t, 10);
      r.collapse(true);
      getSelection().removeAllRanges();
      getSelection().addRange(r);
    }, k);
  const selectIn = (k) =>
    p3.evaluate((i) => {
      const b = document.querySelector("section.composer .ed-body");
      b.focus();
      const t = b.children[i].firstChild;
      const r = document.createRange();
      r.setStart(t, 0);
      r.setEnd(t, 120);
      getSelection().removeAllRanges();
      getSelection().addRange(r);
    }, k);
  const open = [];
  for (let i = 0; i < 24; i++) {
    if (i % 2) await selectIn(i);
    else await caretIn(i);
    await sleep(60);
    open.push(...(await hook3("__pgAiOpen", () => p3.keyboard.press("Meta+j"), 120)));
    await p3.keyboard.press("Escape");
    await sleep(80);
  }
  record("ui.ai_bar_open", open.slice(2), 50);
  const start = [];
  const action = [];
  const chunk = [];
  for (let i = 0; i < 8; i++) {
    await selectIn(i);
    await sleep(60);
    await p3.keyboard.press("Meta+j");
    await sleep(80);
    await p3.keyboard.type("change Friday to Monday everywhere");
    await p3.evaluate(() => (window.__pgAiChunk = []));
    start.push(...(await hook3("__pgAiStreamStart", () => p3.keyboard.press("Enter"), 60)));
    await p3.waitForSelector(".ai-bar--result", { timeout: 10_000 });
    chunk.push(...(await p3.evaluate(() => window.__pgAiChunk ?? [])));
    action.push(...(await hook3("__pgAiAction", () => p3.keyboard.press("Meta+4"), 80))); // tone menu
    await p3.keyboard.press("Escape"); // closes the menu
    action.push(...(await hook3("__pgAiAction", () => p3.keyboard.press("Meta+z"), 80))); // undo
    await p3.keyboard.press("Escape"); // close (prompt)
    await sleep(100);
  }
  record("ui.ai_bar_stream_start", start, 50);
  record("ui.ai_bar_chunk_work", chunk, 4);
  record("ui.ai_bar_action", action, 16);
  const quick = [];
  for (let i = 0; i < 16; i++) {
    await caretIn(i);
    await sleep(80);
    quick.push(...(await hook3("__pgAiQuick", () => selectIn(i + 1), 120)));
  }
  record("ui.ai_quick_bar", quick, 33);
  await p3.close();
}

// ⌘F: find in a long conversation (?findthread=1: 24 messages, the newest open; the rest are
// searched from their stored bodies, read once when the bar opens). ui.find_open: ⌘F keydown ->
// bar committed, field focused (__pgFindOpen); ui.find_keystroke: input -> every match found,
// highlights painted in the frames' registries, "N of M" committed (__pgFindKeystroke). Both
// synchronous work, one frame.
{
  const p4 = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await p4.goto(`${base}/?threads=2000&newmail=0&findthread=1`);
  await p4.waitForFunction(() => document.querySelectorAll(".tl .row-main").length > 5, null, { timeout: 60_000 });
  await sleep(400);
  const hook4 = async (name, act, settle = 120) => {
    const before = await p4.evaluate((n) => (window[n] = []).length, name);
    await act();
    await sleep(settle);
    return p4.evaluate(([n, b]) => (window[n] ?? []).slice(b), [name, before]);
  };
  await p4.evaluate(() => document.activeElement?.blur?.());
  await p4.keyboard.press("Enter");
  await p4.waitForSelector("article.tv .tv-msgs .msg--open iframe");
  await sleep(500);
  const open = [];
  const typed = [];
  const words = ["kestrel", "the delivery", "invoice", "the", "बैठक", "creme brulee"];
  for (let i = 0; i < 18; i++) {
    open.push(...(await hook4("__pgFindOpen", () => p4.keyboard.press("Meta+f"), 150)));
    if (i === 0) await sleep(300); // the stored bodies land and are indexed once
    await p4.keyboard.press("Backspace");
    for (const ch of words[i % words.length]) typed.push(...(await hook4("__pgFindKeystroke", () => p4.keyboard.type(ch), 40)));
    await p4.keyboard.press("Escape");
    await sleep(100);
  }
  record("ui.find_open", open.slice(1), 16);
  record("ui.find_keystroke", typed, 16);
  await p4.close();
}

await sidebarBench();
await paneBench();

// Answer chips (docs/answer-chips.md §14), on the mock's fixtures (?chips=1: PO approval on top,
// the three-ask group thread fourth). Digit keydown -> composer painted with the prepared body
// (ui.chip_pick_prepared) or with the greeting / ghost and the request sent
// (ui.chip_pick_stream_start); -> the question / the answer-each sheet committed, focus in it
// (ui.chip_question_open, ui.chip_combine_open); ⌘' -> the next blank selected (ui.chip_next_flag).
{
  const p5 = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await p5.goto(`${base}/?threads=2000&newmail=0&ai=configured&aifail=0&reject=0&chips=1`);
  await p5.waitForFunction(() => document.querySelectorAll(".tl .row-main").length > 5, null, { timeout: 60_000 });
  await sleep(400);
  const hook5 = async (name, act, settle = 120) => {
    const before = await p5.evaluate((n) => (window[n] = []).length, name);
    await act();
    await sleep(settle);
    return p5.evaluate(([n, b]) => (window[n] ?? []).slice(b), [name, before]);
  };
  const blur5 = () => p5.evaluate(() => document.activeElement?.blur?.());
  const discard = async () => {
    await p5.keyboard.press("Meta+Shift+Backspace");
    await p5.waitForFunction(() => !document.querySelector("section.composer"), null, { timeout: 10_000 });
    await sleep(120);
    await blur5();
  };
  await blur5();
  await p5.keyboard.press("Enter");
  await p5.waitForSelector("[data-pg-chiprow][data-pg-chip-state=ready]", { timeout: 10_000 });
  await sleep(300);
  const prepared = [];
  const stream = [];
  const question = [];
  const combine = [];
  const flag = [];
  for (let i = 0; i < 12; i++) {
    prepared.push(...(await hook5("__pgChipPickPrepared", () => p5.keyboard.press("1"), 200)));
    await discard();
  }
  for (let i = 0; i < 12; i++) {
    question.push(...(await hook5("__pgChipQuestionOpen", () => p5.keyboard.press("2"), 100)));
    await p5.keyboard.press("Escape");
    await sleep(80);
  }
  for (let i = 0; i < 8; i++) {
    stream.push(...(await hook5("__pgChipPickStream", () => p5.keyboard.press("4"), 200)));
    await discard();
  }
  await p5.keyboard.press("2");
  await sleep(100);
  await p5.keyboard.press("Meta+2");
  await p5.waitForSelector("[data-pg-chip-status=flags]", { timeout: 10_000 });
  for (let i = 0; i < 12; i++) flag.push(...(await hook5("__pgChipNextFlag", () => p5.keyboard.press("Meta+'"), 60)));
  await discard();
  await p5.keyboard.press("Escape");
  await sleep(200);
  for (const k of ["j", "j", "j"]) await p5.keyboard.press(k);
  await p5.keyboard.press("Enter");
  await p5.waitForSelector("[data-pg-chiprow][data-pg-chip-state=ready]", { timeout: 10_000 });
  await sleep(300);
  for (let i = 0; i < 12; i++) {
    combine.push(...(await hook5("__pgChipCombineOpen", () => p5.keyboard.press("1"), 100)));
    await p5.keyboard.press("Escape");
    await sleep(80);
  }
  record("ui.chip_pick_prepared", prepared.slice(1), 50);
  record("ui.chip_pick_stream_start", stream, 50);
  record("ui.chip_question_open", question.slice(1), 16);
  record("ui.chip_combine_open", combine.slice(1), 16);
  record("ui.chip_next_flag", flag, 16);
  await p5.close();
}

results.metrics["ui.js_heap_mb"] = { value: +((await page.evaluate(() => performance.memory?.usedJSHeapSize ?? 0)) / 1048576).toFixed(1), note: "includes the 100k-thread mock dataset" };
if (errors.length) results.notes.push(...errors.slice(0, 5).map((e) => `page error: ${e}`));

await browser.close();
server.close();
await mkdir(dirname(OUT), { recursive: true });
await writeFile(OUT, JSON.stringify(results, null, 2));
console.error(`ui: wrote ${OUT}`);
