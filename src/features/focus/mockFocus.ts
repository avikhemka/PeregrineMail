// Browser mock for focus mode and Think later (installed from src/lib/mock.ts): focus_queue,
// think_later_set / remove / list, `thinklater:changed`, and the pile's effect on the views
// (parked threads leave the inbox and the splits; `thinklater` lists the pile).
//
// Signals come from the mock's own thread kinds: personal mail is from a person, the rest
// (newsletters, receipts, notifications) is automated; "to you", "known" and "asks" are
// derived from the thread's seed so the order is stable between runs. Knob: ?pile=N parks the
// N newest personal inbox threads at start (screenshots, e2e).

import type { ThreadRow, View } from "../../lib/api";
import type { FocusItem, FocusSection, FocusSignals, ThinkLaterEntry } from "./api";
import { route, sectionLabel, smartSection, type Clock, type RouteRow, type Routed } from "./routing";

export interface MockFocusThread {
  row: ThreadRow;
  role: string;
  kind: string;
  seed: number;
  senders: { email: string; name?: string | null }[];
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

export function mockSignals(t: MockFocusThread, me: Set<string>, t0: number): FocusSignals {
  const person = t.kind === "personal";
  const last = t.senders[t.senders.length - 1];
  const waiting = !!last && !me.has(last.email.toLowerCase());
  return {
    person,
    direct: person ? t.seed % 4 !== 0 : t.seed % 5 === 0,
    waiting,
    waitingSecs: waiting ? Math.max(0, t0 - t.row.lastMessageAt) : 0,
    ask: person && t.seed % 7 === 0,
    known: person && t.seed % 3 === 0,
    unread: t.row.unread,
  };
}

/** The latest sender who is not the user. */
function primaryOf(t: MockFocusThread, me: Set<string>): string | null {
  for (let i = t.senders.length - 1; i >= 0; i--) {
    const e = t.senders[i].email.toLowerCase();
    if (!me.has(e)) return e;
  }
  return null;
}

/** Shape the mock inbox for Focus (docs/delight-and-focus.md §3.1): 3 conversations that need
 *  you, 5 from today, 6 from this week, a run of 4 from one automated sender two months back,
 *  and the rest of the inbox at least 15 days old (two or more backlog months). Re-dates
 *  generated inbox threads only (before the fixtures are added); `?focusmix=0` turns it off. */
export function shapeForFocus(list: MockFocusThread[], me: Set<string>, now: number): void {
  const inbox = list.filter((t) => t.role === "inbox");
  const used = new Set<MockFocusThread>();
  const take = (n: number, ok: (t: MockFocusThread) => boolean) => {
    const out: MockFocusThread[] = [];
    for (const t of inbox) {
      if (out.length === n) break;
      if (!used.has(t) && ok(t)) {
        used.add(t);
        out.push(t);
      }
    }
    return out;
  };
  const sig = (t: MockFocusThread) => mockSignals(t, me, now);
  const waitsOnYou = (t: MockFocusThread) => {
    const x = sig(t);
    return x.person === true && x.waiting && (x.direct === true || x.ask);
  };
  const DAY = 86_400;
  take(3, waitsOnYou).forEach((t, i) => (t.row.lastMessageAt = now - [2, 5, 9][i] * DAY));
  take(5, (t) => !waitsOnYou(t)).forEach((t, i) => (t.row.lastMessageAt = now - (i + 1) * 600));
  take(6, (t) => !waitsOnYou(t)).forEach((t, i) => (t.row.lastMessageAt = now - Math.floor((1.5 + i * 0.9) * DAY)));
  const batch = take(4, (t) => t.kind !== "personal");
  const brand = batch[0]?.senders[batch[0].senders.length - 1];
  batch.forEach((t, i) => {
    if (brand) {
      t.senders = t.senders.map(() => ({ ...brand }));
      t.row.participants = [{ name: brand.name ?? null, email: brand.email }];
    }
    t.row.lastMessageAt = now - 60 * DAY - i * 3600;
  });
  let k = 0;
  for (const t of inbox) {
    if (used.has(t)) continue;
    if (t.row.lastMessageAt > now - 15 * DAY) t.row.lastMessageAt = now - 15 * DAY - ++k * 7200;
  }
}

interface MockSession {
  view: string;
  clock: Clock;
  rows: RouteRow[];
  orders: Map<string, Routed>;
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

  // Focus sessions (docs/delight-and-focus.md §3.1): captured once, frozen, LRU of 4.
  const sessions = new Map<string, MockSession>();
  const capture = (view: View, clock: Clock): RouteRow[] => {
    const mine = me();
    return d.threadsFor(view).map((t) => {
      const e = pile.get(t.row.id);
      return {
        id: t.row.id,
        ts: t.row.lastMessageAt,
        when: t.row.lastMessageAt,
        signals: mockSignals(t, mine, clock.t0),
        primary: t.kind === "personal" ? null : primaryOf(t, mine),
        pile: view.kind === "role" && view.role === "thinklater" ? ([e?.backAt ?? null, e?.addedAt ?? t.row.lastMessageAt] as [number | null, number]) : undefined,
      };
    });
  };
  d.register("focus_queue", async (args) => {
    await d.latency(4, 12);
    const view = args.view as View;
    if (view.kind === "role" && !["inbox", "thinklater"].includes(view.role)) throw { code: "invalid", message: "focus works on Inbox, a split, a mailbox or Think later" };
    const sa = args.session as { id: string; t0: number; tzOffsetMin: number };
    const order = String(args.order ?? "smart") as "smart" | "newest" | "oldest";
    const vkey = JSON.stringify(view);
    let s = sessions.get(sa.id);
    if (!s || s.view !== vkey) {
      const clock = { t0: Math.floor(sa.t0 / 1000), tzMin: sa.tzOffsetMin ?? 0 };
      s = { view: vkey, clock, rows: capture(view, clock), orders: new Map() };
      sessions.delete(sa.id);
      sessions.set(sa.id, s);
      while (sessions.size > 4) sessions.delete(sessions.keys().next().value as string);
    }
    let r = s.orders.get(order);
    if (!r) {
      r = route(s.rows, order, s.clock);
      s.orders.set(order, r);
    }
    const skip = new Set((args.skip as string[] | undefined) ?? []);
    const decided = new Set((args.decided as string[] | undefined) ?? []);
    const limit = Math.max(1, Math.min(200, Number(args.limit ?? 50)));
    const current = new Set(d.threadsFor(view).map((t) => t.row.id));
    const live = (id: string) => current.has(id) && !decided.has(id);
    const year = new Date(s.clock.t0 * 1000 + s.clock.tzMin * 60_000).getUTCFullYear();
    const sections: FocusSection[] = r.sections.map((x) => {
      let left = 0;
      for (let p = x.start; p < x.start + x.total; p++) if (live(r!.order[p].id)) left++;
      return { id: x.id, label: sectionLabel(x.id, year, order !== "smart"), total: x.total, left, start: x.start };
    });
    const from = args.from ? sections.find((x) => x.id === args.from) : undefined;
    const start = from?.start ?? 0;
    const items: FocusItem[] = [];
    const itemAt = (p: number): FocusItem => {
      const row = r!.order[p];
      const t = d.byId(row.id)!;
      const b = r!.batch[p];
      const sender = t.senders.find((x) => x.email.toLowerCase() === row.primary);
      return {
        row: d.rowOf(t),
        pos: p,
        section: r!.section[p],
        signals: row.signals,
        ...(b && row.primary ? { batch: { key: row.primary, label: sender?.name || row.primary.split("@")[0], index: b.index, size: b.size } } : {}),
      };
    };
    let end = r.order.length;
    for (let p = start; p < r.order.length; p++) {
      const row = r.order[p];
      if (!live(row.id) || skip.has(row.id)) continue;
      if (items.length === limit) {
        end = p;
        break;
      }
      items.push(itemAt(p));
    }
    // `include`: at their own position, outside the span (Z of one decided in another order).
    const include = new Set((args.include as string[] | null | undefined) ?? []);
    if (include.size) {
      for (let p = 0; p < r.order.length; p++) {
        if (include.has(r.order[p].id) && current.has(r.order[p].id) && !items.some((x) => x.pos === p)) items.push(itemAt(p));
      }
    }
    return { total: sections.reduce((n, x) => n + x.left, 0), version: 1, partial: false, sections, items, span: [start, end] };
  });

  d.register("focus_end", async (args) => {
    sessions.delete(String(args.session));
    return null;
  });

  d.register("focus_counts", async (args) => {
    await d.latency(2, 6);
    const clock = { t0: nowSec(), tzMin: Number(args.tzOffsetMin ?? 0) };
    const out = { needs: 0, today: 0, needsIds: [] as string[], todayIds: [] as string[] };
    for (const r of capture(args.view as View, clock)) {
      const s = smartSection(r, clock);
      if (s === "needs") {
        out.needs++;
        if (out.needsIds.length < 300) out.needsIds.push(r.id);
      } else if (s === "today") {
        out.today++;
        if (out.todayIds.length < 300) out.todayIds.push(r.id);
      }
    }
    return out;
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
    /** Remind me takes a conversation off the pile (as `Workflow::snooze_set` does). */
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
