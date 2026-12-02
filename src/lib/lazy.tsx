// P8: code-split panels that are not on the launch path (Settings, Onboarding, SplitEditor,
// the AI panels), each preloaded once the app is idle after launch, so opening one later is
// still synchronous: once loaded, the component renders directly, with no Suspense frame.

import { lazy, Suspense, useState, type ComponentType } from "react";

export interface Preloadable<P> {
  (props: P): React.ReactElement;
  /** Load the chunk now (idempotent); resolves when it can render without suspending. */
  preload(): Promise<unknown>;
}

const all: (() => Promise<unknown>)[] = [];

/** `load` resolves to the component (pick the named export). */
export function lazyPreload<P extends object>(load: () => Promise<ComponentType<P>>): Preloadable<P> {
  let loaded: ComponentType<P> | null = null;
  let pending: Promise<ComponentType<P>> | null = null;
  const preload = () =>
    (pending ??= load().then(
      (c) => (loaded = c),
      (e) => {
        pending = null; // a failed chunk load can be retried
        throw e;
      },
    ));
  const Lazy = lazy(() => preload().then((c) => ({ default: c })));
  function Panel(props: P) {
    // Decided once per mount: switching from Lazy to the loaded component would remount it.
    const [direct] = useState(() => loaded);
    if (direct) {
      const C = direct;
      return <C {...props} />;
    }
    return (
      <Suspense fallback={null}>
        <Lazy {...props} />
      </Suspense>
    );
  }
  Panel.preload = preload;
  all.push(preload);
  return Panel as Preloadable<P>;
}

type IdleWindow = Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number };

/** Load every split panel, one per idle slot (WKWebView has no requestIdleCallback: a timer). */
export function preloadAllAtIdle(delayMs = 400): void {
  const w = window as IdleWindow;
  const queue = [...all];
  const next = () => {
    const p = queue.shift();
    if (!p) return;
    void p().catch(() => {}).finally(schedule);
  };
  const schedule = () => {
    if (!queue.length) return;
    if (w.requestIdleCallback) w.requestIdleCallback(next, { timeout: 2000 });
    else setTimeout(next, 50);
  };
  setTimeout(schedule, delayMs);
}
