// Build the UI against the in-browser mock (same config as the UI bench, bench/ui/run.mjs:
// production React with the dev-only hooks on) and serve it with an SPA fallback.

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync, statSync, readdirSync } from "node:fs";
import { extname, join } from "node:path";
import { execFileSync } from "node:child_process";

const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".json": "application/json", ".wasm": "application/wasm" };

/** Newest mtime under src/ (and index.html): rebuild only when the UI changed. */
function newestSource(repo) {
  let newest = statSync(join(repo, "index.html")).mtimeMs;
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else newest = Math.max(newest, statSync(p).mtimeMs);
    }
  };
  walk(join(repo, "src"));
  return newest;
}

export function build(repo, dist, { force = false } = {}) {
  const index = join(dist, "index.html");
  if (!force && existsSync(index) && statSync(index).mtimeMs > newestSource(repo)) return false;
  const t = Date.now();
  try {
    execFileSync(join(repo, "node_modules/.bin/vite"), ["build", "--config", join(repo, "bench/ui/vite.bench.config.mjs")], {
      cwd: repo,
      env: { ...process.env, BENCH_DIST: dist },
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    process.stderr.write(String(e.stdout ?? "") + String(e.stderr ?? ""));
    throw new Error("UI build failed");
  }
  console.error(`e2e: UI build in ${((Date.now() - t) / 1000).toFixed(1)} s → ${dist}`);
  return true;
}

export async function serve(dist) {
  const server = createServer(async (req, res) => {
    const p = decodeURIComponent(new URL(req.url, "http://x").pathname);
    let f = join(dist, p === "/" ? "index.html" : p);
    if (!f.startsWith(dist) || !existsSync(f) || statSync(f).isDirectory()) f = join(dist, "index.html");
    try {
      const body = await readFile(f);
      res.writeHead(200, { "content-type": MIME[extname(f)] ?? "application/octet-stream", "cache-control": "no-store" });
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}
