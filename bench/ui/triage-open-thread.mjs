// Regression check (not part of run.mjs): open the first inbox thread, press E N times (default 150)
// at 150 ms; the reading view must stay open (closedAt null). Usage: node triage-open-thread.mjs <dist> [N]
import { chromium } from "playwright-core";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { extname, join } from "node:path";
const DIST = process.argv[2];
const N = Number(process.argv[3] ?? 150);
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
const server = createServer(async (req, res) => {
  const p = decodeURIComponent(new URL(req.url, "http://x").pathname);
  let f = join(DIST, p === "/" ? "index.html" : p);
  if (!existsSync(f)) f = join(DIST, "index.html");
  res.writeHead(200, { "content-type": MIME[extname(f)] ?? "application/octet-stream" });
  res.end(await readFile(f));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.goto(`http://127.0.0.1:${server.address().port}/?threads=20000&newmail=0&reject=0`);
await page.waitForFunction(() => document.querySelectorAll(".tl .row-main").length > 5, null, { timeout: 60000 });
await new Promise((r) => setTimeout(r, 800));
await page.evaluate(() => document.activeElement?.blur?.());
for (const k of ["g", "s"]) await page.keyboard.press(k);
await new Promise((r) => setTimeout(r, 400));
for (const k of ["g", "i"]) await page.keyboard.press(k);
await new Promise((r) => setTimeout(r, 400));
await page.keyboard.press("Enter");
await new Promise((r) => setTimeout(r, 500));
const c0 = await page.evaluate(() => window.__peregrineMock.calls());
const seen = [];
let closedAt = null;
for (let i = 0; i < N; i++) {
  const s = await page.evaluate(() => document.querySelector(".tv")?.getAttribute("aria-label") ?? null);
  if (s === null && closedAt === null) closedAt = i;
  seen.push(s);
  await page.keyboard.press("e");
  await new Promise((r) => setTimeout(r, 150));
}
await new Promise((r) => setTimeout(r, 3000));
const c1 = await page.evaluate(() => window.__peregrineMock.calls());
const tp = (c1.threads_pages ?? 0) - (c0.threads_pages ?? 0);
const distinct = new Set(seen.filter(Boolean)).size;
console.log(JSON.stringify({ n: N, closedAt, distinctOpened: distinct, threadsPagesPerAction: +(tp / N).toFixed(2) }));
await browser.close();
server.close();
