// One place that routes ai:chunk / ai:done / ai:error to the request that
// started them (docs/m1-design.md "AI").
//
// - Events can arrive before the command's promise resolves with the request
//   id (the backend starts streaming at once), so events for unknown ids are
//   buffered briefly and replayed when the id is claimed.
// - A chunk may race a cancel: once a run is cancelled nothing more is
//   delivered for it, and its "cancelled" error is swallowed.
// - Command errors (no-key, no-model, ai-disabled, …) come back as `onError`
//   too, so callers have exactly one failure path.

import type { AiChunkEvent, AiDoneEvent, AiErrorEvent, AiStarted, AiUsage } from "../../lib/api";

export interface AiErr {
  code: string;
  message: string;
}

export interface RunCallbacks {
  /** `text` is everything received so far. */
  onChunk?: (text: string, delta: string) => void;
  /** `info.incomplete`: a translation that is not the whole message (not stored). */
  onDone?: (text: string, usage: AiUsage | null, info: { incomplete: boolean }) => void;
  onError?: (err: AiErr) => void;
  /** The request starts over (Shorten / Lengthen's second attempt): the text so far is void. */
  onReset?: () => void;
  /** The request started: its model, provider and (ask) sources. */
  onStarted?: (s: AiStarted) => void;
}

export interface AiRun {
  cancel(): void;
  readonly requestId: string | null;
}

export interface AiBusBackend {
  onChunk(cb: (e: AiChunkEvent) => void): Promise<() => void>;
  onDone(cb: (e: AiDoneEvent) => void): Promise<() => void>;
  onError(cb: (e: AiErrorEvent) => void): Promise<() => void>;
  cancel(requestId: string): Promise<boolean>;
}

type Ev = { t: "chunk"; e: AiChunkEvent } | { t: "done"; e: AiDoneEvent } | { t: "error"; e: AiErrorEvent };

interface Live {
  text: string;
  cb: RunCallbacks;
  finished: boolean;
}

export function toAiErr(e: unknown): AiErr {
  if (e && typeof e === "object" && "code" in e) {
    const o = e as { code: unknown; message?: unknown };
    return { code: String(o.code), message: String(o.message ?? "") };
  }
  return { code: "internal", message: e instanceof Error ? e.message : String(e) };
}

export class AiBus {
  private live = new Map<string, Live>();
  private early = new Map<string, { at: number; evs: Ev[] }>();
  private ready: Promise<void> | null = null;

  constructor(
    private backend: AiBusBackend,
    private now: () => number = () => Date.now(),
  ) {}

  /** Subscribe to the three events once (lazily, on the first run). */
  private ensure(): Promise<void> {
    this.ready ??= Promise.all([
      this.backend.onChunk((e) => this.route({ t: "chunk", e })),
      this.backend.onDone((e) => this.route({ t: "done", e })),
      this.backend.onError((e) => this.route({ t: "error", e })),
    ]).then(() => undefined);
    return this.ready;
  }

  private route(ev: Ev) {
    const id = ev.e.requestId;
    const l = this.live.get(id);
    if (l) return this.deliver(id, l, ev);
    // Not claimed yet: keep it for a few seconds.
    const t = this.now();
    for (const [k, v] of this.early) if (t - v.at > 10_000) this.early.delete(k);
    const slot = this.early.get(id) ?? { at: t, evs: [] };
    slot.evs.push(ev);
    this.early.set(id, slot);
  }

  private deliver(id: string, l: Live, ev: Ev) {
    if (l.finished) return;
    if (ev.t === "chunk") {
      if (ev.e.reset) {
        l.text = "";
        l.cb.onReset?.();
        if (!ev.e.delta) return;
      }
      l.text += ev.e.delta;
      l.cb.onChunk?.(l.text, ev.e.delta);
    } else if (ev.t === "done") {
      l.finished = true;
      this.live.delete(id);
      l.cb.onDone?.(ev.e.text || l.text, ev.e.usage, { incomplete: !!ev.e.incomplete });
    } else {
      l.finished = true;
      this.live.delete(id);
      l.cb.onError?.({ code: ev.e.code, message: ev.e.message });
    }
  }

  /** Start a request. `start` is api.aiDraft / aiEdit / aiSummarize bound to its args. */
  run(start: () => Promise<AiStarted>, cb: RunCallbacks): AiRun {
    let requestId: string | null = null;
    let cancelled = false;
    const bus = this;
    void (async () => {
      try {
        await this.ensure();
        const started = await start();
        requestId = started.requestId;
        if (cancelled) {
          void this.backend.cancel(started.requestId).catch(() => {});
          this.early.delete(started.requestId);
          return;
        }
        cb.onStarted?.(started);
        const l: Live = { text: "", cb, finished: false };
        this.live.set(started.requestId, l);
        const buffered = this.early.get(started.requestId);
        this.early.delete(started.requestId);
        for (const ev of buffered?.evs ?? []) this.deliver(started.requestId, l, ev);
      } catch (e) {
        if (!cancelled) cb.onError?.(toAiErr(e));
      }
    })();
    return {
      get requestId() {
        return requestId;
      },
      cancel() {
        if (cancelled) return;
        cancelled = true;
        if (requestId) {
          const l = bus.live.get(requestId);
          if (l) l.finished = true;
          bus.live.delete(requestId);
          void bus.backend.cancel(requestId).catch(() => {});
        }
      },
    };
  }
}
