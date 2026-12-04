// End-to-end shortcut suite: every shortcut, in every context, against the real UI build.
//
//   node tests/e2e-shortcuts/run.mjs [--grep text] [--jobs 4] [--headed] [--build] [--coverage] [--list]
//   pnpm e2e:shortcuts
//
//   --grep x     only tests whose "file › name" contains x (case-insensitive; several allowed)
//   --jobs n     tests run in parallel browser contexts (default 4)
//   --build      force a UI rebuild (otherwise only when src/ is newer than the build)
//   --coverage   also print which inventory cells (command × context) have a passing test; on a
//                full run (no --grep) an uncovered cell, or a `covers` naming no cell, fails the run
//   --list       list the tests and exit
//   --retries n  re-run a failed test up to n times before reporting it (default 0)
//   --browser b  chromium | webkit | both (default both). WebKit is the engine the real app runs
//                in (WKWebView); Chromium is what the UI bench uses. Each engine runs the whole
//                selection and, with --coverage, must cover the inventory on its own.
//
// Exits non-zero when any test fails. Failure screenshots and state dumps go to
// build/e2e-shortcuts/<engine>/. Needs playwright-core, Chromium and WebKit (bench/ui: `pnpm
// install --ignore-workspace`, then `node node_modules/playwright-core/cli.js install
// chromium-headless-shell webkit`).

import { createRequire } from "node:module";
import { readdirSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { App, DEFAULT_QUERY, oneUndoStepPerKey, registry, setCurrentFile } from "./lib/harness.mjs";
import { build, serve } from "./lib/server.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "../..");
const args = process.argv.slice(2);
const flag = (k) => args.includes(k);
const opts = (k) => args.flatMap((a, i) => (a === k && args[i + 1] ? [args[i + 1]] : []));
const opt = (k, d) => opts(k)[0] ?? d;
const GREP = opts("--grep").map((g) => g.toLowerCase());
const JOBS = Math.max(1, Number(opt("--jobs", "4")));
const RETRIES = Math.max(0, Number(opt("--retries", "0")));
const DIST = join(repo, "build/e2e-dist");
const OUT_ROOT = join(repo, "build/e2e-shortcuts");
const BROWSER = opt("--browser", "both");
const ENGINES = BROWSER === "both" ? ["chromium", "webkit"] : [BROWSER];
if (!ENGINES.every((e) => e === "chromium" || e === "webkit")) {
  console.error(`e2e: --browser must be chromium, webkit or both (got ${BROWSER})`);
  process.exit(2);
}

// ── load cases ─────────────────────────────────────────────────────────
const caseDir = join(here, "cases");
for (const f of readdirSync(caseDir).filter((f) => f.endsWith(".mjs")).sort()) {
  setCurrentFile(basename(f, ".mjs"));
  await import(pathToFileURL(join(caseDir, f)).href);
}
const label = (t) => `${t.file} › ${t.name}`;
const tests = registry.filter((t) => !GREP.length || GREP.some((g) => label(t).toLowerCase().includes(g)));
if (flag("--list")) {
  for (const t of tests) console.log(label(t));
  process.exit(0);
}
if (!tests.length) {
  console.error("e2e: no tests match");
  process.exit(1);
}

// ── build, serve, browser ──────────────────────────────────────────────
build(repo, DIST, { force: flag("--build") });
const server = await serve(DIST);
const playwright = createRequire(join(repo, "bench/ui/package.json"))("playwright-core");
let ENGINE;

// Playwright's WebKit (webkit-2215 on macOS 27) stops loading pages in a browser after 63
// contexts: the 64th context's first navigation never commits, with nothing leaked (no extra
// processes, no open sockets; reproduced with a one-line page and no app code). Every test is a
// fresh context, so the browser is relaunched every CONTEXTS_PER_BROWSER contexts; a retired
// browser closes once the tests still running in it finish. Harness only: the app has one
// document in one WKWebView for its whole life. Chromium has no such limit but takes the same path.
const CONTEXTS_PER_BROWSER = 48;
let pool = null; // { browser, made, live, retired }
let launching = null;
const launch = () => playwright[ENGINE].launch({ headless: !flag("--headed") });
async function newContext(options) {
  while (!pool || pool.made >= CONTEXTS_PER_BROWSER) {
    if (pool && !pool.retired) {
      pool.retired = true;
      if (!pool.live) void pool.browser.close().catch(() => {});
    }
    launching ??= launch().then((browser) => {
      pool = { browser, made: 0, live: 0, retired: false };
      launching = null;
    });
    await launching;
  }
  const p = pool;
  p.made++;
  p.live++;
  let context;
  try {
    context = await p.browser.newContext(options);
  } catch (e) {
    release(p);
    throw e;
  }
  return { context, close: () => context.close().catch(() => {}).finally(() => release(p)) };
}
function release(p) {
  p.live--;
  if (p.retired && !p.live) void p.browser.close().catch(() => {});
}
let OUT;

// Every test starts at the same wall-clock moment, in the same time zone: the When picker's
// presets, due buckets and "Later today" all depend on it, and a case written on a weekday
// morning must not fail on a Sunday evening (or on a UTC CI runner). Time still flows from
// there. A test can pick another start with `clock: "<ISO time>"`, or the real clock with
// `clock: null`.
const CLOCK = "2026-12-02T10:00:00Z"; // a Wednesday, 10:00
const TZ = "UTC";
function startClockAt(startMs) {
  const Real = Date;
  const offset = startMs - Real.now();
  class Shifted extends Real {
    constructor(...a) {
      if (a.length) super(...a);
      else super(Real.now() + offset);
    }
    static now() {
      return Real.now() + offset;
    }
  }
  // Date() called without new returns a string.
  globalThis.Date = new Proxy(Shifted, { apply: () => new Shifted().toString() });
}

async function runOne(t) {
  if (t.opts.skip) return { status: "skip", ms: 0, error: t.opts.skip };
  const { context, close } = await newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce", timezoneId: TZ });
  // Clipboard cases read the clipboard back: Chromium needs the grant (WebKit has no such permission).
  if (ENGINE === "chromium") await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const page = await context.newPage();
  const clock = t.opts.clock === undefined ? CLOCK : t.opts.clock;
  if (clock) await page.addInitScript(startClockAt, Date.parse(clock));
  if (ENGINE === "webkit") await page.addInitScript(oneUndoStepPerKey);
  const app = new App(page, server.base, { ...DEFAULT_QUERY, ...(t.opts.query ?? {}) }, ENGINE);
  page.on("pageerror", (e) => app.errors.push(String(e)));
  if (t.opts.init) await page.addInitScript(t.opts.init, t.opts.initArg);
  const t0 = Date.now();
  try {
    const timeout = t.opts.timeout ?? 20_000;
    await Promise.race([
      (async () => {
        if (t.opts.load !== false) await app.load(t.opts.load ?? {});
        await t.fn(app);
      })(),
      new Promise((_, rej) => setTimeout(() => rej(new Error(`test timed out after ${timeout} ms`)), timeout)),
    ]);
    if (app.errors.length) throw new Error(`page error: ${app.errors[0]}`);
    return { status: "pass", ms: Date.now() - t0 };
  } catch (e) {
    const slug = label(t).replace(/[^\w.-]+/g, "_").slice(0, 120);
    let state = e.state;
    try {
      state ??= await app.state();
      await page.screenshot({ path: join(OUT, `${slug}.png`) });
    } catch {
      /* page gone */
    }
    writeFileSync(join(OUT, `${slug}.json`), JSON.stringify({ error: String(e?.stack ?? e), keys: app.log, pageErrors: app.errors, state }, null, 2));
    return { status: "fail", ms: Date.now() - t0, error: e?.message ?? String(e), keys: app.log.join(" "), artifact: join(OUT, `${slug}.json`) };
  } finally {
    await close();
  }
}

let failed = false;
const summary = [];
for (const engine of ENGINES) {
  ENGINE = engine;
  OUT = join(OUT_ROOT, engine);
  mkdirSync(OUT, { recursive: true });
  if (ENGINES.length > 1) console.log(`\n== ${engine} ==`);
  pool = null;
  const results = new Array(tests.length);
  let next = 0;
  const tStart = Date.now();
  await Promise.all(
    Array.from({ length: Math.min(JOBS, tests.length) }, async () => {
      while (next < tests.length) {
        const i = next++;
        let r = await runOne(tests[i]);
        for (let k = 0; r.status === "fail" && k < RETRIES; k++) r = { ...(await runOne(tests[i])), retried: k + 1 };
        results[i] = r;
        process.stderr.write(r.status === "pass" ? "." : r.status === "skip" ? "s" : "F");
      }
    }),
  );
  process.stderr.write("\n");
  if (pool) await pool.browser.close().catch(() => {});
  pool = null;

  // ── report ─────────────────────────────────────────────────────────────
  const w = Math.min(90, Math.max(...tests.map((t) => label(t).length)));
  const mark = { pass: "PASS", fail: "FAIL", skip: "SKIP" };
  console.log(`${"Result".padEnd(6)}  ${"Test".padEnd(w)}  ${"ms".padStart(6)}`);
  console.log(`${"-".repeat(6)}  ${"-".repeat(w)}  ${"-".repeat(6)}`);
  tests.forEach((t, i) => {
    const r = results[i];
    console.log(`${(mark[r.status] + (r.retried ? "*" : "")).padEnd(6)}  ${label(t).slice(0, w).padEnd(w)}  ${String(r.ms).padStart(6)}`);
    if (r.status === "fail") {
      console.log(`        ${r.error.split("\n").join("\n        ")}`);
      console.log(`        keys: ${r.keys || "(none)"}   details: ${r.artifact}`);
    }
    if (r.status === "skip") console.log(`        ${r.error}`);
  });
  const count = (s) => results.filter((r) => r.status === s).length;
  if (results.some((r) => r.retried && r.status === "pass")) console.log("* passed on a retry (flaky: worth a look)");
  console.log(`\n[${ENGINE}] ${count("pass")} passed, ${count("fail")} failed, ${count("skip")} skipped (${tests.length} tests, ${((Date.now() - tStart) / 1000).toFixed(1)} s)`);

  let coverageGap = false;
  if (flag("--coverage")) {
    const inv = JSON.parse(readFileSync(join(here, "inventory.json"), "utf8"));
    const covered = new Set();
    tests.forEach((t, i) => results[i].status === "pass" && (t.opts.covers ?? []).forEach((c) => covered.add(c)));
    const byGroup = {};
    const cells = new Set();
    for (const e of [...inv.commands, ...inv.localKeys, ...inv.rebinding]) {
      const g = (byGroup[e.testGroup] ??= { cells: 0, covered: 0 });
      for (const c of [...e.works, ...e.inert]) {
        const cell = `${e.id}@${c}`;
        cells.add(cell);
        g.cells++;
        if (covered.has(cell)) g.covered++;
      }
    }
    console.log(`\n[${ENGINE}] Coverage (inventory cells with a passing test):`);
    for (const [g, v] of Object.entries(byGroup)) console.log(`  ${g.padEnd(20)} ${String(v.covered).padStart(4)} / ${v.cells}`);
    const unknown = [...covered].filter((c) => !cells.has(c));
    if (unknown.length) console.log(`  covers that match no inventory cell: ${unknown.join(", ")}`);
    const missing = [...cells].filter((c) => !covered.has(c));
    if (missing.length) console.log(`  cells with no passing test: ${missing.join(", ")}`);
    // Every shortcut in every context: a full run must cover the whole inventory.
    if (!args.includes("--grep") && (missing.length || unknown.length)) {
      coverageGap = true;
      console.log(`[${ENGINE}] Coverage incomplete: every inventory cell needs a passing test (cases/*.mjs \`covers\`).`);
    }
  }
  if (count("fail") || coverageGap) failed = true;
  summary.push(`${engine}: ${count("pass")} passed, ${count("fail")} failed, ${count("skip")} skipped${coverageGap ? ", coverage incomplete" : ""}`);
}
await server.close();
if (ENGINES.length > 1) console.log(`\n${summary.join("\n")}`);

process.exit(failed ? 1 : 0);
