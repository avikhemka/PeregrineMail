// Forwards UI failures to the core's log (target `ui`), so a debug session
// (scripts/debug-app.sh) sees them in one file with the engine and core logs. Release
// builds have no devtools. Forwards console.error / console.warn, uncaught errors and
// unhandled promise rejections; rate-limited so a render loop cannot flood the log.
// Only installed inside Tauri; the browser mock keeps the normal console.

import { inTauri } from "./api";

const WINDOW_MS = 10_000;
const MAX_PER_WINDOW = 50;

type Level = "error" | "warn" | "info" | "debug";

function describe(v: unknown): string {
  if (v instanceof Error) return v.stack || `${v.name}: ${v.message}`;
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

export function installLogForwarding(): void {
  if (!inTauri) return;
  let windowStart = 0;
  let sent = 0;
  let dropped = 0;
  let invokePromise: Promise<(cmd: string, args: Record<string, unknown>) => Promise<unknown>> | null = null;
  const invoker = () => (invokePromise ??= import("@tauri-apps/api/core").then((c) => c.invoke));

  const send = (level: Level, message: string) => {
    const now = performance.now();
    if (now - windowStart > WINDOW_MS) {
      if (dropped > 0) void forward("warn", `ui log: dropped ${dropped} message(s) (rate limit)`);
      windowStart = now;
      sent = 0;
      dropped = 0;
    }
    if (sent >= MAX_PER_WINDOW) {
      dropped++;
      return;
    }
    sent++;
    void forward(level, message);
  };
  const forward = async (level: Level, message: string) => {
    try {
      const invoke = await invoker();
      await invoke("ui_log", { level, message });
    } catch {
      // Never let logging fail loudly (and never recurse into console.error).
    }
  };

  for (const level of ["error", "warn"] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      original(...args);
      send(level, args.map(describe).join(" "));
    };
  }
  window.addEventListener("error", (e) => {
    send("error", `uncaught: ${e.error ? describe(e.error) : e.message} (${e.filename}:${e.lineno}:${e.colno})`);
  });
  window.addEventListener("unhandledrejection", (e) => {
    send("error", `unhandled rejection: ${describe(e.reason)}`);
  });
  send("info", `ui started (${navigator.userAgent})`);
}
