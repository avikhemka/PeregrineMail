// Bench hooks for opening conversations (dev and bench builds only; bench/ui/run.mjs):
//   window.__pgThreadStable     keydown → every open body of the conversation now on screen
//                               loaded at its final height, painted (ms; ui.thread_open_to_stable)
//   window.__pgThreadSkeletons  times the conversation skeleton was shown (ui.open_thread_fast_j)

declare global {
  interface Window {
    __pgThreadStable?: number[];
    __pgThreadSkeletons?: number;
  }
}

const on = import.meta.env.DEV;
let lastKeyAt = -1;
if (on && typeof window !== "undefined") {
  window.addEventListener("keydown", () => (lastKeyAt = performance.now()), true);
}

/** After the next paint (rAF, then a task): the "visible" moment, as __pgKeyTimings. */
function afterPaint(fn: () => void) {
  requestAnimationFrame(() => {
    const ch = new MessageChannel();
    ch.port1.onmessage = fn;
    ch.port2.postMessage(0);
  });
}

export function noteThreadSkeleton(): void {
  if (on) window.__pgThreadSkeletons = (window.__pgThreadSkeletons ?? 0) + 1;
}

/** Tracks one conversation view: the keypress that brought the conversation on screen, and
 *  when its open bodies have all loaded. */
export class StableTracker {
  private id = "";
  private want = new Set<string>();
  private got = new Set<string>();
  private keyAt = -1;
  private done = true;

  expect(id: string, ids: string[]): void {
    if (!on) return;
    if (id !== this.id) {
      this.id = id;
      this.got = new Set();
      this.keyAt = lastKeyAt;
      this.done = false;
    }
    this.want = new Set(ids);
    this.check();
  }

  loaded(messageId: string | undefined): void {
    if (!on || !messageId) return;
    this.got.add(messageId);
    this.check();
  }

  private check() {
    if (this.done || !this.want.size) return;
    for (const m of this.want) if (!this.got.has(m)) return;
    this.done = true;
    const at = this.keyAt;
    if (at < 0) return;
    afterPaint(() => {
      const arr = (window.__pgThreadStable ??= []);
      arr.push(performance.now() - at);
      if (arr.length > 500) arr.shift();
    });
  }
}
