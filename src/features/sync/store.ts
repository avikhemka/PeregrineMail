// Background sync indicator (bottom right): what is still on its way to the server.
//
// Inputs (all optional, wired by Shell):
//   overlay        changes the engine or the server has not confirmed (Overlay.pending())
//   notices        overlay failures (red until dismissed, retried or 30 s old); slow notices
//                  need nothing: pending() marks entries past the ack timeout
//   outbox         sends queued / sending / confirming (scheduled ones are listed, not "work")
//   work           other calls in flight (snooze), via track()
//   engine         `engine:sync-state` per account (syncing / offline / error): the
//                  `engine_sync_states` snapshot plus events (engineState, newest `at` wins);
//                  until an account has one, its `account:state` (setAccounts) stands in, so
//                  a build without the emitter still shows sync and offline. Only listed
//                  accounts count (a removed account's last state is ignored).
//
// Quiet by design: hidden when idle; shown only after SHOW_AFTER_MS of continuous work (a fast
// ack never flickers it), at once for a failure or an engine error, and when offline with
// changes waiting. An `engine:sync-state` "syncing" is already debounced by the core
// (SYNCING_SHOWN_AFTER, engine-protocol §4.4), so it shows at once rather than waiting again. Once shown for work it stays at least MIN_VISIBLE_MS (no blink when the work
// ends just after it appeared). Pure TypeScript with injectable clock and timers (tests drive it).

import type { EngineSyncState, OutboxItem, OutboxState, Provider, SyncState } from "../../lib/api";
import type { Action, Notice, Overlay, PendingInfo } from "../../lib/overlay";
import { percent } from "../../lib/syncStatus";

export const SHOW_AFTER_MS = 1000;
/** Once shown for work, the indicator stays at least this long. */
export const MIN_VISIBLE_MS = 700;
/** A failure stays listed (and the indicator red) this long unless dismissed or retried. */
export const FAILURE_TTL_MS = 30_000;

export interface SyncAccount {
  id: string;
  email: string;
  provider: Provider;
  color?: string;
  /** Initial-sync progress (0..1) while syncing, when the engine reports it. */
  progress?: number | null;
  /** The offline body download's progress (0..1) while it runs (`account:state.bodies`).
   *  Listed as a quiet info row; it never makes the indicator busy or visible. */
  bodies?: number | null;
  /** `account:state`: stands in for `engine:sync-state` until the account has one. */
  state?: SyncState;
  detail?: string | null;
}

export interface Failure {
  id: string;
  accountId: string | null;
  text: string;
  detail: string | null;
  at: number;
  /** Re-run on Retry. */
  action?: Action;
  outboxId?: string;
}

export interface SyncRow {
  key: string;
  accountId: string | null;
  text: string;
  tone: "busy" | "offline" | "error" | "info";
}

export type SyncTone = "busy" | "offline" | "error";

export interface SyncView {
  visible: boolean;
  tone: SyncTone;
  /** One line: the button's label and the popover's title. */
  headline: string;
  rows: SyncRow[];
  failures: Failure[];
  /** Changes waiting (overlay + outbox + other work). */
  waiting: number;
  /** Z would undo a failed action that is still in the undo history (a partial failure).
   *  A failure that was put back entirely left the history, and Z would undo something else. */
  canUndo: boolean;
}

export interface SyncHandlers {
  retry(f: Failure): void;
  undo(): void;
}

interface Work {
  id: number;
  accountIds: string[];
  text: string;
}

const PENDING_OUTBOX: ReadonlySet<OutboxState> = new Set(["queued", "sending", "confirm-pending"]);

/** "Archived 3 conversations" → "Archiving 3 conversations" (the action as in progress). */
export function progressive(label: string, count?: number): string {
  let s = label.startsWith("Undo: ") ? `Undoing “${label.slice(6)}”` : label;
  s = s.replace(/^(Archived|Trashed|Marked|Starred|Unstarred|Moved|Changed)\b/, (w) =>
    ({ Archived: "Archiving", Trashed: "Trashing", Marked: "Marking", Starred: "Starring", Unstarred: "Unstarring", Moved: "Moving", Changed: "Changing" })[w]!,
  );
  if (count !== undefined && !label.startsWith("Undo: ")) s = s.replace(/\b\d[\d,]* conversations?\b/, plural(count));
  return s;
}

function plural(n: number, what = "conversation"): string {
  return `${n.toLocaleString("en-US")} ${what}${n === 1 ? "" : "s"}`;
}

export interface SyncStoreOptions {
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (h: unknown) => void;
}

export class SyncStore {
  private overlay: Overlay | null = null;
  private accounts: SyncAccount[] = [];
  private engine = new Map<string, EngineSyncState>();
  private outbox = new Map<string, Pick<OutboxItem, "id" | "accountId" | "subject" | "state" | "error" | "sendAt">>();
  private work = new Map<number, Work>();
  private workSeq = 0;
  private failures: Failure[] = [];
  private failSeq = 0;
  private listeners = new Set<() => void>();
  private busySince: number | null = null;
  /** Shown for work that has ended: stays until then (MIN_VISIBLE_MS). */
  private lingerUntil: number | null = null;
  private timer: unknown = null;
  private cached: SyncView | null = null;
  handlers: SyncHandlers | null = null;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (h: unknown) => void;

  constructor(opts: SyncStoreOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  /** The current view (stable object until something changes). */
  snapshot = (): SyncView => {
    if (!this.cached) this.cached = this.compute();
    return this.cached;
  };

  attachOverlay(o: Overlay): () => void {
    this.overlay = o;
    const un = o.subscribe(() => this.changed());
    this.changed();
    return () => {
      un();
      if (this.overlay === o) this.overlay = null;
      this.changed();
    };
  }

  setAccounts(list: SyncAccount[]): void {
    // An account that left the list (removed) stops counting: engines() skips ids not listed.
    // The core sends nothing when it forgets one, so its last "error" would otherwise stay
    // red. Entries are kept, not deleted, so a list that is briefly empty loses nothing.
    this.accounts = list;
    this.changed();
  }

  /** An `engine:sync-state` event or a snapshot entry; an older one than held is ignored. */
  engineState(e: EngineSyncState): void {
    const cur = this.engine.get(e.accountId);
    if (cur && cur.at > e.at) return;
    this.engine.set(e.accountId, e);
    this.changed();
  }

  /** The `engine_sync_states` snapshot (read once the listener is attached). */
  engineStates(list: readonly EngineSyncState[]): void {
    for (const e of list) {
      const cur = this.engine.get(e.accountId);
      if (!cur || cur.at <= e.at) this.engine.set(e.accountId, e);
    }
    this.changed();
  }

  outboxItems(items: Pick<OutboxItem, "id" | "accountId" | "subject" | "state" | "error" | "sendAt">[]): void {
    this.outbox = new Map(items.map((i) => [i.id, i]));
    this.changed();
  }

  outboxUpdate(u: { outboxId: string; accountId: string; state: OutboxState | "cancelled"; error: string | null }): void {
    if (u.state === "cancelled" || u.state === "sent") this.outbox.delete(u.outboxId);
    else {
      const cur = this.outbox.get(u.outboxId);
      this.outbox.set(u.outboxId, { id: u.outboxId, accountId: u.accountId, subject: cur?.subject ?? "", sendAt: cur?.sendAt ?? null, state: u.state, error: u.error });
    }
    if (u.state === "failed") {
      this.addFailure({ accountId: u.accountId, text: `Couldn’t send${this.outbox.get(u.outboxId)?.subject ? ` “${this.outbox.get(u.outboxId)!.subject}”` : ""}`, detail: u.error, outboxId: u.outboxId });
    }
    this.changed();
  }

  /** Other work in flight (snooze set, …): shown until `p` settles. */
  track<T>(p: Promise<T>, text: string, accountIds: string[] = []): Promise<T> {
    const id = ++this.workSeq;
    this.work.set(id, { id, accountIds, text });
    this.changed();
    const done = () => {
      this.work.delete(id);
      this.changed();
    };
    p.then(done, done);
    return p;
  }

  /** An overlay notice. Failed: listed (red); slow: nothing to add (pending() has it). */
  notice(n: Notice): void {
    if (n.kind !== "failed") {
      this.changed();
      return;
    }
    const why = n.error?.offline ? "You’re offline." : n.error?.what || n.error?.key || "The server rejected it.";
    const what = n.action.label.replace(/ 1 conversation\b/, "").replace(/^Undo: /, "Undo of ");
    this.addFailure({ accountId: n.action.targets[0]?.accountId ?? null, text: `${what} didn’t go through — put back`, detail: why, action: n.action });
  }

  dismiss(id: string): void {
    this.failures = this.failures.filter((f) => f.id !== id);
    this.changed();
  }

  /** Retry every listed failure (the handler re-runs it) and drop them from the list. */
  retryAll(): void {
    const fs = this.failures;
    this.failures = [];
    for (const f of fs) this.handlers?.retry(f);
    this.changed();
  }

  undo(): void {
    this.handlers?.undo();
  }

  private addFailure(f: Omit<Failure, "id" | "at">): void {
    this.failures = [...this.failures, { ...f, id: `f${++this.failSeq}`, at: this.now() }].slice(-8);
    this.changed();
  }

  private changed(): void {
    this.cached = null;
    this.rearm();
    for (const l of this.listeners) l();
  }

  /** Wake up when the 1 s threshold passes, the minimum visible time ends or the oldest
   *  failure expires. */
  private rearm(): void {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    const now = this.now();
    const busy = this.isBusy();
    if (this.lingerUntil !== null && now >= this.lingerUntil) this.lingerUntil = null;
    if (busy) {
      // New work while still showing for the last: continuous, stay up.
      if (this.busySince === null) this.busySince = this.lingerUntil !== null ? now - SHOW_AFTER_MS : now;
      // The core only reports "syncing" once it has lasted 1 s: no second wait here.
      if (this.engineSyncing()) this.busySince = Math.min(this.busySince, now - SHOW_AFTER_MS);
      this.lingerUntil = null;
    } else if (this.busySince !== null) {
      const shownAt = this.busySince + SHOW_AFTER_MS;
      if (now >= shownAt && shownAt + MIN_VISIBLE_MS > now) this.lingerUntil = shownAt + MIN_VISIBLE_MS;
      this.busySince = null;
    }
    const at: number[] = [];
    if (this.busySince !== null && now - this.busySince < SHOW_AFTER_MS) at.push(this.busySince + SHOW_AFTER_MS);
    if (this.lingerUntil !== null) at.push(this.lingerUntil);
    if (this.failures.length) at.push(Math.min(...this.failures.map((f) => f.at)) + FAILURE_TTL_MS);
    if (!at.length) return;
    this.timer = this.setTimer(() => {
      this.timer = null;
      const t = this.now();
      this.failures = this.failures.filter((f) => t - f.at < FAILURE_TTL_MS);
      this.changed();
    }, Math.max(0, Math.min(...at) - now));
  }

  private pending(): PendingInfo[] {
    return this.overlay?.pending() ?? [];
  }

  private known(id: string): boolean {
    return this.accounts.some((a) => a.id === id);
  }

  /** An `engine:sync-state` "syncing" for a listed account (not the account:state stand-in). */
  private engineSyncing(): boolean {
    for (const [id, e] of this.engine) if (e.state === "syncing" && this.known(id)) return true;
    return false;
  }

  /** Engine state per account: `engine:sync-state` once the account has one, else its
   *  `account:state`. Only accounts in the list count. */
  private engines(): Map<string, Pick<EngineSyncState, "state" | "detail">> {
    const out = new Map<string, Pick<EngineSyncState, "state" | "detail">>();
    for (const a of this.accounts) {
      const s = a.state;
      if (!s) continue;
      const state: EngineSyncState["state"] | null =
        s === "syncing" || s === "starting" ? "syncing" : s === "offline" ? "offline" : s === "error" ? "error" : s === "idle" ? "idle" : null;
      if (state) out.set(a.id, { state, detail: state === "error" ? (a.detail ?? null) : null });
    }
    for (const [id, e] of this.engine) if (this.known(id)) out.set(id, e);
    return out;
  }

  private isBusy(): boolean {
    if (this.work.size) return true;
    for (const o of this.outbox.values()) if (PENDING_OUTBOX.has(o.state)) return true;
    for (const e of this.engines().values()) if (e.state === "syncing") return true;
    return this.pending().length > 0;
  }

  private accountName(id: string | null): string {
    if (!id) return "";
    const a = this.accounts.find((x) => x.id === id);
    if (!a) return "";
    const same = this.accounts.filter((x) => x.provider === a.provider).length > 1;
    if (same || a.provider === "imap") return a.email;
    return a.provider === "google" ? "Gmail" : "Microsoft 365";
  }

  private compute(): SyncView {
    const now = this.now();
    const rows: SyncRow[] = [];
    const engines = this.engines();
    const offline = (aid: string | null) => !!aid && engines.get(aid)?.state === "offline";
    const where = (aid: string | null) => {
      const n = this.accountName(aid);
      return n ? ` in ${n}` : "";
    };

    // Overlay changes, grouped per action and account.
    // Same kind of change in one account is one row ("Archiving 3 conversations in Gmail…"),
    // however many actions and engine tasks it took; one action's tasks are counted once.
    const groups = new Map<string, { label: string; accountId: string; actions: Map<Action, number> }>();
    let waiting = 0;
    const seen = new Set<Action>();
    for (const p of this.pending()) {
      if (!seen.has(p.action)) {
        seen.add(p.action);
        waiting++;
      }
      const key = `${groupKey(p.action)}|${p.accountId}`;
      const g = groups.get(key) ?? { label: p.action.label, accountId: p.accountId, actions: new Map<Action, number>() };
      groups.set(key, g);
      g.actions.set(p.action, Math.max(g.actions.get(p.action) ?? 0, p.count));
    }
    const waitingByAccount = new Map<string, number>();
    for (const [key, g] of groups) {
      waitingByAccount.set(g.accountId, (waitingByAccount.get(g.accountId) ?? 0) + g.actions.size);
      const count = [...g.actions.values()].reduce((a, b) => a + b, 0);
      rows.push({
        key: `p:${key}`,
        accountId: g.accountId,
        text: `${progressive(g.label, count)}${where(g.accountId)}…`,
        tone: offline(g.accountId) ? "offline" : "busy",
      });
    }

    for (const o of this.outbox.values()) {
      if (PENDING_OUTBOX.has(o.state)) {
        waiting++;
        waitingByAccount.set(o.accountId, (waitingByAccount.get(o.accountId) ?? 0) + 1);
        rows.push({ key: `o:${o.id}`, accountId: o.accountId, text: `Sending${o.subject ? ` “${o.subject}”` : ""}${where(o.accountId)}…`, tone: offline(o.accountId) ? "offline" : "busy" });
      }
    }
    const scheduled = [...this.outbox.values()].filter((o) => o.state === "scheduled").length;
    for (const w of this.work.values()) {
      waiting++;
      rows.push({ key: `w:${w.id}`, accountId: w.accountIds[0] ?? null, text: `${w.text}…`, tone: "busy" });
    }

    // Engines.
    let anyError = false;
    let anyOffline = false;
    for (const [aid, e] of engines) {
      const name = this.accountName(aid) || "Mail";
      if (e.state === "error") {
        anyError = true;
        rows.push({ key: `e:${aid}`, accountId: aid, text: `${name}: ${e.detail || "the mail engine stopped"}`, tone: "error" });
      } else if (e.state === "offline") {
        anyOffline = true;
        const n = waitingByAccount.get(aid) ?? 0;
        rows.push({
          key: `e:${aid}`,
          accountId: aid,
          text: n ? `Offline — ${plural(n, "change")} will sync when you reconnect` : `${name} is offline`,
          tone: "offline",
        });
      } else if (e.state === "syncing") {
        const prog = this.accounts.find((a) => a.id === aid)?.progress;
        rows.push({ key: `e:${aid}`, accountId: aid, text: `Syncing ${name}${prog != null && prog < 1 ? ` · ${percent(prog)}%` : ""}…`, tone: "busy" });
      }
      // The offline body download: information, not work (patch 0016, engine-protocol §4.4).
      const dl = this.accounts.find((a) => a.id === aid)?.bodies;
      if (dl != null && dl < 1 && (e.state === "idle" || e.state === "syncing")) {
        rows.push({ key: `b:${aid}`, accountId: aid, text: `Downloading ${name} for offline · ${percent(dl)}%`, tone: "info" });
      }
    }
    if (scheduled) rows.push({ key: "o:scheduled", accountId: null, text: `${plural(scheduled, "scheduled send")}`, tone: "info" });

    const failures = this.failures.filter((f) => now - f.at < FAILURE_TTL_MS);
    const busy = this.isBusy();
    const shownForBusy = (busy && this.busySince !== null && now - this.busySince >= SHOW_AFTER_MS) || (this.lingerUntil !== null && now < this.lingerUntil);
    const visible = failures.length > 0 || anyError || (anyOffline && waiting > 0) || shownForBusy;
    const tone: SyncTone = failures.length || anyError ? "error" : anyOffline && waiting > 0 ? "offline" : "busy";

    let headline: string;
    if (failures.length) headline = failures.length === 1 ? failures[0].text : `${failures.length} changes didn’t go through`;
    else if (anyError) headline = rows.find((r) => r.tone === "error")!.text;
    else if (anyOffline && waiting) headline = `Offline — ${plural(waiting, "change")} will sync when you reconnect`;
    else if (waiting === 1) headline = rows.find((r) => r.tone === "busy" && !r.key.startsWith("e:"))?.text ?? "1 change waiting";
    else if (waiting > 1) headline = `${plural(waiting, "change")} waiting`;
    else headline = rows.find((r) => r.key.startsWith("e:"))?.text ?? "Up to date";

    const newest = this.overlay?.newestAction ?? null;
    const canUndo = newest !== null && failures.some((f) => f.action === newest);
    return { visible, tone, headline, rows, failures, waiting, canUndo };
  }
}

/** Kind plus label without its count ("Moved # to Receipts"). */
function groupKey(a: Action): string {
  return `${a.kind}:${a.label.replace(/\b\d[\d,]* conversations?\b/, "#")}`;
}

export const syncStore = new SyncStore();
