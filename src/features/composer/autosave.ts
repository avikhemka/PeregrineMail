// CMP-7 autosave: debounce edits (500 ms) into one draftUpdate at a time.
// Patches merge while waiting; a save in flight is never doubled up — edits
// that arrive meanwhile are sent right after it. flush() saves now (Esc,
// send); cancel() drops pending work (discard).

export interface Autosave<P> {
  /** Merge a patch into the pending one and (re)start the debounce. */
  schedule(patch: P): void;
  /** Save anything pending now; resolves once nothing is pending or in flight. */
  flush(): Promise<void>;
  cancel(): void;
  readonly pending: boolean;
}

export function createAutosave<P extends object>(
  save: (patch: P) => Promise<unknown>,
  opts: {
    delayMs?: number;
    onError?: (e: unknown) => void;
    onSaved?: () => void;
    setTimer?: (fn: () => void, ms: number) => unknown;
    clearTimer?: (h: unknown) => void;
  } = {},
): Autosave<P> {
  const delay = opts.delayMs ?? 500;
  const setT = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearT = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  let pending: P | null = null;
  let timer: unknown = null;
  let inflight: Promise<void> | null = null;
  let dead = false;

  const run = (): Promise<void> => {
    if (timer !== null) clearT(timer);
    timer = null;
    if (inflight) return inflight.then(() => (pending && !dead ? run() : undefined));
    if (!pending || dead) return Promise.resolve();
    const patch = pending;
    pending = null;
    inflight = save(patch).then(
      () => opts.onSaved?.(),
      (e) => {
        // Keep the unsaved fields so the next attempt carries them.
        pending = pending ? ({ ...patch, ...pending } as P) : patch;
        opts.onError?.(e);
      },
    ).finally(() => {
      inflight = null;
    });
    return inflight;
  };

  return {
    schedule(patch) {
      if (dead) return;
      pending = pending ? ({ ...pending, ...patch } as P) : { ...patch };
      if (timer !== null) clearT(timer);
      timer = setT(() => {
        timer = null;
        void run();
      }, delay);
    },
    flush: () => run(),
    cancel() {
      dead = true;
      pending = null;
      if (timer !== null) clearT(timer);
      timer = null;
    },
    get pending() {
      return pending !== null || inflight !== null;
    },
  };
}
