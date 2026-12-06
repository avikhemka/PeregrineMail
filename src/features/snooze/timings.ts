// Bench hooks for Remind me (dev and bench builds only; bench/ui/run.mjs, docs/remind-me.md §6.4):
//   window.__pgRemindApply    the key that applied a reminder (↵ or ⌘N in the picker) → the rows
//                             gone from the list, or the bell painted (ms; ui.remind_apply)
//   window.__pgRemindersOpen  G H → the Reminders list painted with its rows (ms; ui.reminders_view_open)

declare global {
  interface Window {
    __pgRemindApply?: number[];
    __pgRemindersOpen?: number[];
  }
}

const on = import.meta.env.DEV;
let lastKeyAt = -1;
if (on && typeof window !== "undefined") {
  window.addEventListener("keydown", () => (lastKeyAt = performance.now()), true);
}

/** After the next paint (rAF, then a task): the "visible" moment, as __pgKeyTimings. */
function afterPaint(name: "__pgRemindApply" | "__pgRemindersOpen") {
  if (!on || lastKeyAt < 0) return;
  const t0 = lastKeyAt;
  lastKeyAt = -1;
  requestAnimationFrame(() => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => {
      const arr = (window[name] ??= []);
      arr.push(performance.now() - t0);
      if (arr.length > 500) arr.shift();
    };
    ch.port2.postMessage(0);
  });
}

/** Called right after Remind me changed the list (in the same task as the key). */
export const noteRemindApplied = () => afterPaint("__pgRemindApply");
/** Called when the Reminders view first renders its rows. */
export const noteRemindersShown = () => afterPaint("__pgRemindersOpen");
