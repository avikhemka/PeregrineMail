// Snooze state the list needs synchronously (no React, no bridge):
//
//  - hidden:   threads snoozed from this window, taken out of every list but
//              Snoozed at once (SNZ-1 optimistic removal). An entry stays until
//              the thread returns, the snooze is cancelled/undone, or snooze_set
//              fails, so a list requery that still has the row (the server move
//              is in flight) never flashes it back.
//  - returned: threads that came back from a snooze (SNZ-3 "returned" badge),
//              cleared when the thread is opened or acted on. Kept in
//              localStorage so the badge survives a reload.
//  - last:     when the newest Remind me happened, for Z (controller.ts keeps what it replaced).

const RETURNED_KEY = "peregrine.snooze.returned";
const RETURNED_TTL_MS = 3 * 86400_000;

type Listener = () => void;

export interface SnoozeRecord {
  threadIds: string[];
  until: number;
  at: number;
}

/** Why a thread came back: a follow-up nobody answered shows "No reply · sent 3 days ago". */
export interface ReturnedWhy {
  reason: string;
  sentAt?: number;
  unchecked?: boolean;
  /** A "regardless" reminder: "Reminder", not "No reply". */
  regardless?: boolean;
  /** It waited on a message the user sent; otherwise "Reminder", not "No reply · sent …". */
  sentByMe?: boolean;
}

export class SnoozeStore {
  private hidden = new Map<string, number>();
  private returned = new Map<string, number>();
  private why = new Map<string, ReturnedWhy>();
  private listeners = new Set<Listener>();
  last: SnoozeRecord | null = null;
  version = 0;

  constructor(private storage: Pick<Storage, "getItem" | "setItem"> | null = safeStorage()) {
    try {
      const raw = this.storage?.getItem(RETURNED_KEY);
      const now = Date.now();
      if (raw) for (const [id, at] of JSON.parse(raw) as [string, number][]) if (now - at < RETURNED_TTL_MS) this.returned.set(id, at);
    } catch {
      /* ignore */
    }
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit() {
    this.version++;
    for (const l of this.listeners) l();
  }

  isHidden(id: string): boolean {
    return this.hidden.has(id);
  }

  hiddenCount(): number {
    return this.hidden.size;
  }

  /** Ids hidden from the lists (a select all leaves them out). */
  hiddenIds(): string[] {
    return [...this.hidden.keys()];
  }

  hide(ids: string[], now = Date.now()) {
    for (const id of ids) {
      this.hidden.set(id, now);
      this.returned.delete(id);
    }
    this.persist();
    this.emit();
  }

  unhide(ids: string[]) {
    let changed = false;
    for (const id of ids) changed = this.hidden.delete(id) || changed;
    if (changed) this.emit();
  }

  /** snooze:returned — the thread is back in the inbox, badged. */
  markReturned(ids: string[], now = Date.now(), items?: (ReturnedWhy & { threadId: string })[]) {
    for (const id of ids) {
      this.hidden.delete(id);
      this.returned.set(id, now);
    }
    for (const it of items ?? []) this.why.set(it.threadId, { reason: it.reason, sentAt: it.sentAt, unchecked: it.unchecked, regardless: it.regardless, sentByMe: it.sentByMe });
    this.persist();
    this.emit();
  }

  isReturned(id: string): boolean {
    return this.returned.has(id);
  }

  /** Why it came back (known for returns seen in this run or listed at launch). */
  returnedWhy(id: string): ReturnedWhy | undefined {
    return this.returned.has(id) ? this.why.get(id) : undefined;
  }

  clearReturned(id: string) {
    this.why.delete(id);
    if (!this.returned.delete(id)) return;
    this.persist();
    this.emit();
  }

  remember(rec: SnoozeRecord) {
    this.last = rec;
  }

  private persist() {
    try {
      this.storage?.setItem(RETURNED_KEY, JSON.stringify([...this.returned]));
    } catch {
      /* ignore */
    }
  }
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** The app-wide instance (read by the thread list projection and the row badge). */
export const snoozeStore = new SnoozeStore();
