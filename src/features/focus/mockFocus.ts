// Browser mock for focus mode and Think later (installed from src/lib/mock.ts): focus_queue,
// think_later_set / remove / list, `thinklater:changed`, and the pile's effect on the views
// (parked threads leave the inbox and the splits; `thinklater` lists the pile).
//
// Signals come from the mock's own thread kinds: personal mail is from a person, the rest
// (newsletters, receipts, notifications) is automated; "to you", "known" and "asks" are
// derived from the thread's seed so the order is stable between runs. Knob: ?pile=N parks the
// N newest personal inbox threads at start (screenshots, e2e).

import type { ThreadRow, View } from "../../lib/api";
import type { FocusItem, FocusSignals, ThinkLaterEntry } from "./api";

export interface MockFocusThread {
  row: ThreadRow;
  role: string;
  kind: string;
  seed: number;
  senders: { email: string }[];
}

interface Deps {
  register: (cmd: string, h: (args: Record<string, unknown>) => unknown) => void;
  emit: (event: string, payload: unknown) => void;
  threads: () => MockFocusThread[];
  threadsFor: (v: View) => MockFocusThread[];
  byId: (id: string) => MockFocusThread | undefined;
  rowOf: (t: MockFocusThread) => ThreadRow;
  invalidate: () => void;
  accounts: () => { id: string; email: string }[];
  setParked: (f: (t: MockFocusThread) => boolean) => void;
  setInPile: (f: (t: MockFocusThread) => boolean) => void;
  latency: (lo: number, hi: number) => Promise<void>;
  params: URLSearchParams;
}

const nowSec = () => Math.floor(Date.now() / 1000);

export function mockSignals(t: MockFocusThread, me: Set<string>): FocusSignals {
  const person = t.kind === "personal";
  const last = t.senders[t.senders.length - 1];
  const s: FocusSignals = {
    person,
    direct: person ? t.seed % 4 !== 0 : t.seed % 5 === 0,
    waiting: !!last && !me.has(last.email.toLowerCase()),
    ask: person && t.seed % 7 === 0,
    known: person && t.seed % 3 === 0,
    unread: t.row.unread,
    score: 0,
  };
  s.score = (s.person ? 32 : 0) + (s.direct ? 16 : 0) + (s.waiting ? 8 : 0) + (s.ask ? 4 : 0) + (s.known ? 2 : 0) + (s.unread ? 1 : 0);
  return s;
}

export function installFocusMock(d: Deps): { pile: () => ThinkLaterEntry[]; drop: (ids: string[]) => ThinkLaterEntry[]; repark: (entries: ThinkLaterEntry[]) => void } {
  const pile = new Map<string, ThinkLaterEntry>();
  const parked = (id: string) => {
    const e = pile.get(id);
    return !!e && e.backAt === null;
  };
  d.setParked((t) => parked(t.row.id));
  d.setInPile((t) => pile.has(t.row.id) && t.role === "inbox");
  const me = () => new Set(d.accounts().map((a) => a.email.toLowerCase()));
  const changed = () => {
    d.invalidate();
    d.emit("thinklater:changed", {});
  };

  // ?pile=N: start with N personal inbox conversations parked (newest first).
  const seed = Number(d.params.get("pile") ?? 0);
  if (seed > 0) {
    const now = nowSec();
    for (const t of d.threads().filter((x) => x.role === "inbox" && x.kind === "personal").slice(0, seed)) {
      pile.set(t.row.id, { accountId: t.row.accountId, threadId: t.row.id, addedAt: now - 3600, resurfaceAt: pile.size === 1 ? now + 2 * 86400 : null, backAt: null, backReason: null, unread: t.row.unread });
    }
    d.invalidate();
  }

  d.register("focus_queue", async (args) => {
    await d.latency(4, 12);
    const view = args.view as View;
    if (view.kind === "role" && !["inbox", "thinklater"].includes(view.role)) throw { code: "invalid", message: "focus works on Inbox, a split, a mailbox or Think later" };
    const skip = new Set((args.skip as string[] | undefined) ?? []);
    const limit = Number(args.limit ?? 50);
    const order = String(args.order ?? "smart");
    const mine = me();
    const ranked = d
      .threadsFor(view)
      .filter((t) => !skip.has(t.row.id))
      .map((t) => ({ t, s: mockSignals(t, mine) }));
    if (order === "smart") ranked.sort((a, b) => b.s.score - a.s.score || b.t.row.lastMessageAt - a.t.row.lastMessageAt);
    else if (order === "oldest") ranked.sort((a, b) => a.t.row.lastMessageAt - b.t.row.lastMessageAt);
    else ranked.sort((a, b) => b.t.row.lastMessageAt - a.t.row.lastMessageAt);
    const items: FocusItem[] = ranked.slice(0, limit).map(({ t, s }) => ({ row: d.rowOf(t), signals: s }));
    return { total: ranked.length, items };
  });

  d.register("think_later_set", async (args) => {
    await d.latency(4, 12);
    const items = (args.items as { accountId: string; threadId: string }[]) ?? [];
    const at = (args.resurfaceAt as number | null | undefined) ?? null;
    if (at !== null && at <= nowSec()) throw { code: "invalid", message: "the time to bring it back has already passed" };
    const out: ThinkLaterEntry[] = [];
    for (const i of items) {
      const t = d.byId(i.threadId);
      if (!t || t.row.accountId !== i.accountId) throw { code: "not-found", message: `thread ${i.threadId}` };
      if (t.role !== "inbox") throw { code: "invalid", message: "Only conversations in the Inbox can go on Think later" };
      const prev = pile.get(i.threadId);
      const e: ThinkLaterEntry = {
        accountId: i.accountId,
        threadId: i.threadId,
        addedAt: prev && prev.backAt === null ? prev.addedAt : nowSec(),
        resurfaceAt: at,
        backAt: null,
        backReason: null,
        unread: t.row.unread,
      };
      pile.set(i.threadId, e);
      out.push(e);
    }
    changed();
    return out;
  });

  d.register("think_later_remove", async (args) => {
    await d.latency(4, 12);
    for (const id of (args.threadIds as string[]) ?? []) pile.delete(id);
    changed();
    return null;
  });

  d.register("think_later_restore", async (args) => {
    await d.latency(4, 12);
    for (const id of (args.threadIds as string[]) ?? []) pile.delete(id);
    for (const e of (args.entries as ThinkLaterEntry[]) ?? []) pile.set(e.threadId, { ...e });
    changed();
    return null;
  });

  d.register("think_later_list", async () => {
    await d.latency(2, 6);
    const now = nowSec();
    let due = false;
    for (const e of pile.values()) {
      if (e.backAt === null && e.resurfaceAt !== null && e.resurfaceAt <= now) {
        e.backAt = now;
        e.backReason = "time";
        due = true;
      }
    }
    if (due) d.invalidate();
    return [...pile.values()]
      .filter((e) => d.byId(e.threadId)?.role === "inbox")
      .map((e) => ({ ...e, unread: d.byId(e.threadId)?.row.unread ?? false }))
      .sort((a, b) => (b.backAt ?? b.addedAt) - (a.backAt ?? a.addedAt));
  });

  return {
    pile: () => [...pile.values()],
    /** Snoozing takes a conversation off the pile (as `Workflow::snooze_set` does). */
    drop: (ids: string[]) => {
      const out = ids.flatMap((id) => {
        const e = pile.get(id);
        return e && pile.delete(id) ? [{ ...e }] : [];
      });
      if (out.length) changed();
      return out;
    },
    /** Z after a reminder took these off the pile (as `Workflow::tl_repark` does). */
    repark: (entries: ThinkLaterEntry[]) => {
      let any = false;
      for (const e of entries) {
        if (pile.has(e.threadId)) continue;
        pile.set(e.threadId, { ...e });
        any = true;
      }
      if (any) changed();
    },
  };
}
