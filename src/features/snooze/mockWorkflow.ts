// Browser mock for the M4 workflow commands (installed from src/lib/mock.ts):
// Remind me (remind_set / remind_edit / remind_cancel / remind_restore / reminders_list,
// docs/remind-me.md §6), the older snooze_* and follow_up_* commands, snooze:returned, and the
// split inbox (splits_list, split_create /
// update / delete / reorder, split_preview, threads_pages({kind:"split"})).
//
// Knobs: ?snoozefast=1 makes every snooze return after 8 s; ?splits=0 starts
// with no splits. Console: __peregrineMock.wakeSnoozes() returns everything now.

import type { MailChangedEvent, Mailbox, Participant, SplitRule, ThreadRow } from "../../lib/api";
import { mockAiCategoryOf } from "../ai/mockAuto";
import { usesAi } from "../splits/rules";

export interface MockThreadLike {
  row: ThreadRow;
  role: string;
  kind: string;
  seed: number;
  labels: string[];
  senders: Participant[];
}

interface Deps {
  register: (cmd: string, h: (args: Record<string, unknown>) => unknown) => void;
  emit: (event: string, payload: unknown) => void;
  emitChanged: (e: MailChangedEvent) => void;
  threads: () => MockThreadLike[];
  byId: (id: string) => MockThreadLike | undefined;
  moveToTop: (t: MockThreadLike) => void;
  invalidate: () => void;
  accounts: () => { id: string; email: string }[];
  mailboxes: () => Mailbox[];
  setSplitOf: (f: (t: MockThreadLike) => string) => void;
  setSnoozed: (f: (t: MockThreadLike) => boolean) => void;
  latency: (lo: number, hi: number) => Promise<void>;
  params: URLSearchParams;
}

const nowSec = () => Math.floor(Date.now() / 1000);

export interface MockFollowUp {
  id: string;
  accountId: string;
  threadId: string;
  due: number;
  createdAt: number;
  subject: string;
  cancelOnReply: boolean;
  sentAt: number | null;
  recipients: Participant[];
}

export function installWorkflowMock(d: Deps): {
  wakeSnoozes: () => void;
  refreshSplits: () => void;
  /** A send confirmed with a reminder (the outbox mock): start it like the backend does. */
  startFollowUp: (f: Omit<MockFollowUp, "id" | "createdAt">) => void;
  /** __peregrineMock.fireFollowUps(): every reminder is due now (nobody replied). */
  fireFollowUps: () => void;
  followUps: () => MockFollowUp[];
} {
  // ── snooze ─────────────────────────────────────────────────────────
  type Snz = { id: string; accountId: string; threadId: string; until: number; createdAt: number; ifNoReply: boolean; timer?: ReturnType<typeof setTimeout> };
  const snoozes = new Map<string, Snz>(); // by thread id
  let seq = 0;
  const FAST = d.params.get("snoozefast") === "1";
  d.setSnoozed((t) => snoozes.has(t.row.id));

  const changed = (accountId: string, threadIds: string[]) =>
    d.emitChanged({ accountId, classes: ["Thread"], threadIds, messageIds: [] });

  const wake = (threadIds: string[], reason: "snooze" | "reply" = "snooze") => {
    const items = [];
    for (const id of threadIds) {
      const s = snoozes.get(id);
      if (!s) continue;
      clearTimeout(s.timer);
      snoozes.delete(id);
      const t = d.byId(id);
      if (t) {
        t.role = "inbox";
        t.row.lastMessageAt = nowSec();
        d.moveToTop(t);
      }
      const item = { accountId: s.accountId, threadId: id, returnedAt: nowSec(), reason };
      returned.set(id, item);
      items.push(item);
    }
    if (!items.length) return;
    d.invalidate();
    d.emit("snooze:returned", { threadIds: items.map((i) => i.threadId), items });
    changed(items[0].accountId, items.map((i) => i.threadId));
  };
  const arm = (s: Snz) => {
    clearTimeout(s.timer);
    const ms = FAST ? 8000 : Math.max(0, s.until * 1000 - Date.now());
    if (ms < 2 ** 31 - 1) s.timer = setTimeout(() => wake([s.threadId]), ms);
  };

  d.register("snooze_set", async ({ items, until }) => {
    await d.latency(2, 8);
    const at = Number(until);
    if (!(at > nowSec())) throw { code: "invalid", message: "Pick a time in the future" };
    const list = (items ?? []) as { accountId: string; threadId: string }[];
    for (const it of list) {
      const t = d.byId(it.threadId);
      if (!t) throw { code: "not-found", message: "That conversation is gone" };
      const prev = snoozes.get(it.threadId);
      const s: Snz = { id: prev?.id ?? `snz-${++seq}`, accountId: it.accountId, threadId: it.threadId, until: at, createdAt: nowSec(), ifNoReply: true };
      clearTimeout(prev?.timer);
      snoozes.set(it.threadId, s);
      t.role = "archive"; // SNZ-2: moved out of the inbox on the server
      arm(s);
    }
    d.invalidate();
    // The server move lands a little later, like the engine's Task round trip.
    setTimeout(() => list.length && changed(list[0].accountId, list.map((i) => i.threadId)), 250);
    return null;
  });
  d.register("snooze_cancel", async ({ threadIds }) => {
    await d.latency(2, 8);
    const ids = (threadIds ?? []) as string[];
    for (const id of ids) {
      const s = snoozes.get(id);
      if (!s) continue;
      clearTimeout(s.timer);
      snoozes.delete(id);
      const t = d.byId(id);
      if (t) t.role = "inbox";
    }
    d.invalidate();
    if (ids.length) changed(d.byId(ids[0])?.row.accountId ?? "", ids);
    return null;
  });
  d.register("snooze_edit", async ({ id, until }) => {
    await d.latency(2, 6);
    const s = [...snoozes.values()].find((x) => x.id === id);
    if (!s) throw { code: "not-found", message: "That snooze already ended" };
    const at = Number(until);
    if (!(at > nowSec())) throw { code: "invalid", message: "Pick a time in the future" };
    s.until = at;
    arm(s);
    return null;
  });
  d.register("snoozes_list", async () => {
    await d.latency(1, 5);
    return [...snoozes.values()]
      .map((s) => {
        const t = d.byId(s.threadId);
        return {
          id: s.id,
          accountId: s.accountId,
          threadId: s.threadId,
          until: s.until,
          createdAt: s.createdAt,
          subject: t?.row.subject ?? "",
          participants: t?.row.participants ?? [],
          lastMessageAt: t?.row.lastMessageAt ?? 0,
          snippet: t?.row.snippet ?? "",
        };
      })
      .sort((a, b) => a.until - b.until);
  });
  type Returned = { accountId: string; threadId: string; returnedAt: number; reason: string; sentAt?: number; regardless?: boolean; sentByMe?: boolean };
  const returned = new Map<string, Returned>();
  const returnedDrop = (ids: string[]) =>
    ids.flatMap((id) => {
      const r = returned.get(id);
      return r && returned.delete(id) ? [r] : [];
    });
  d.register("snooze_returned_list", async () => [...returned.values()]);
  d.register("snooze_returned_clear", async ({ threadIds }) => {
    for (const id of (threadIds ?? []) as string[]) returned.delete(id);
    return null;
  });
  // ── follow-ups (SNZ-5, "remind me") ─────────────────────────────────
  const followUps = new Map<string, MockFollowUp & { timer?: ReturnType<typeof setTimeout> }>(); // by thread id
  const fireFollowUp = (threadId: string) => {
    const f = followUps.get(threadId);
    if (!f) return;
    clearTimeout(f.timer);
    followUps.delete(threadId);
    const t = d.byId(threadId);
    if (t) {
      t.role = "inbox";
      t.row.lastMessageAt = nowSec();
      d.moveToTop(t);
    }
    // "No reply · sent …" only when it waited on a message the user sent (sentAt is null otherwise).
    const item = { accountId: f.accountId, threadId, returnedAt: nowSec(), reason: "followUp", sentAt: f.sentAt ?? undefined, regardless: !f.cancelOnReply, sentByMe: f.sentAt != null };
    returned.set(threadId, item);
    d.invalidate();
    d.emit("snooze:returned", { threadIds: [threadId], items: [item] });
    d.emit("snooze:changed", {});
    changed(f.accountId, [threadId]);
  };
  const armFollowUp = (f: MockFollowUp & { timer?: ReturnType<typeof setTimeout> }) => {
    clearTimeout(f.timer);
    const ms = Math.max(0, f.due * 1000 - Date.now());
    if (ms < 2 ** 31 - 1) f.timer = setTimeout(() => fireFollowUp(f.threadId), ms);
  };
  const putFollowUp = (f: Omit<MockFollowUp, "id" | "createdAt">, quiet = false) => {
    const prev = followUps.get(f.threadId);
    if (prev) clearTimeout(prev.timer);
    const row = { ...f, id: `fu-${++seq}`, createdAt: nowSec() };
    followUps.set(f.threadId, row);
    armFollowUp(row);
    if (!quiet) d.emit("snooze:changed", {});
    return row;
  };
  const fuView = ({ timer: _t, ...f }: MockFollowUp & { timer?: unknown }) => f;
  d.register("follow_up_set", async ({ threadId, accountId, due, cancelOnReply }) => {
    await d.latency(2, 8);
    const t = d.byId(String(threadId));
    if (!t) throw { code: "not-found", message: `thread ${threadId}` };
    const at = Number(due);
    if (!(at > nowSec())) throw { code: "invalid", message: "the reminder time has passed" };
    return fuView(
      putFollowUp({
        accountId: String(accountId ?? t.row.accountId),
        threadId: String(threadId),
        due: at,
        subject: t.row.subject,
        cancelOnReply: cancelOnReply !== false,
        sentAt: t.row.lastMessageAt,
        recipients: t.row.participants,
      }),
    );
  });
  d.register("follow_ups_list", async () => [...followUps.values()].map(fuView).sort((a, b) => a.due - b.due));
  d.register("follow_up_cancel", async ({ threadIds }) => {
    for (const id of (threadIds ?? []) as string[]) {
      clearTimeout(followUps.get(id)?.timer);
      followUps.delete(id);
    }
    d.emit("snooze:changed", {});
    return null;
  });

  // ── Remind me (docs/remind-me.md §6.1): one command over both kinds ────────
  type Rem = { kind: "away" | "watch"; id: string; accountId: string; threadId: string; due: number; ifNoReply: boolean; createdAt: number; subject: string; participants: Participant[]; lastMessageAt: number; snippet: string; sentAt?: number | null };
  const awayView = (s: Snz): Rem => {
    const t = d.byId(s.threadId);
    return { kind: "away", id: s.id, accountId: s.accountId, threadId: s.threadId, due: s.until, ifNoReply: s.ifNoReply, createdAt: s.createdAt, subject: t?.row.subject ?? "", participants: t?.row.participants ?? [], lastMessageAt: t?.row.lastMessageAt ?? 0, snippet: t?.row.snippet ?? "" };
  };
  const watchView = (f: MockFollowUp): Rem => {
    const t = d.byId(f.threadId);
    return { kind: "watch", id: f.id, accountId: f.accountId, threadId: f.threadId, due: f.due, ifNoReply: f.cancelOnReply, createdAt: f.createdAt, subject: f.subject || t?.row.subject || "", participants: t?.row.participants ?? f.recipients, lastMessageAt: t?.row.lastMessageAt ?? 0, snippet: t?.row.snippet ?? "", sentAt: f.sentAt };
  };
  const dropFollowUp = (id: string) => {
    const f = followUps.get(id);
    if (!f) return null;
    clearTimeout(f.timer);
    followUps.delete(id);
    return f;
  };
  const checkDue = (due: unknown) => {
    const at = Number(due);
    if (!(at > nowSec())) throw { code: "invalid", message: "pick a time in the future" };
    if (at - nowSec() > 365 * 86400) throw { code: "invalid", message: "a reminder must be within 365 days" };
    return at;
  };
  d.register("remind_set", async ({ items, due, ifNoReply }) => {
    await d.latency(2, 8);
    const at = checkDue(due);
    const mode = ifNoReply !== false;
    const list = (items ?? []) as { accountId: string; threadId: string }[];
    for (const it of list) if (!d.byId(it.threadId)) throw { code: "not-found", message: `thread ${it.threadId}` };
    const reminders: Rem[] = [];
    const replaced: Rem[] = [];
    const moved: string[] = [];
    for (const it of list) {
      const t = d.byId(it.threadId)!;
      const s = snoozes.get(it.threadId);
      if (s) {
        // Already away: time and mode change in place.
        replaced.push(awayView(s));
        const f = dropFollowUp(it.threadId);
        if (f) replaced.push(watchView(f));
        s.until = at;
        s.ifNoReply = mode;
        arm(s);
        reminders.push(awayView(s));
      } else if (t.role === "inbox") {
        const f = dropFollowUp(it.threadId);
        if (f) replaced.push(watchView(f));
        const n: Snz = { id: `snz-${++seq}`, accountId: it.accountId, threadId: it.threadId, until: at, createdAt: nowSec(), ifNoReply: mode };
        snoozes.set(it.threadId, n);
        t.role = "archive"; // out of the inbox on the server
        arm(n);
        moved.push(it.threadId);
        reminders.push(awayView(n));
      } else {
        const f = followUps.get(it.threadId);
        if (f) replaced.push(watchView(f));
        // The baseline is my latest message; a conversation I never wrote in has none.
        const mine = new Set(d.accounts().map((a) => a.email.toLowerCase()));
        const sentByMe = t.senders.some((p) => mine.has(p.email.toLowerCase()));
        const row = putFollowUp({ accountId: it.accountId, threadId: it.threadId, due: at, subject: t.row.subject, cancelOnReply: mode, sentAt: sentByMe ? t.row.lastMessageAt : null, recipients: t.row.participants }, true);
        reminders.push(watchView(row));
      }
    }
    const cleared = returnedDrop(list.map((i) => i.threadId));
    d.invalidate();
    d.emit("snooze:changed", {});
    // The server move lands a little later, like the engine's Task round trip.
    if (moved.length) setTimeout(() => changed(list[0].accountId, moved), 250);
    return { reminders, replaced, returned: cleared };
  });
  d.register("remind_edit", async ({ threadId, due, ifNoReply }) => {
    await d.latency(2, 6);
    const at = checkDue(due);
    const id = String(threadId);
    const s = snoozes.get(id);
    if (s) {
      s.until = at;
      s.ifNoReply = ifNoReply !== false;
      arm(s);
      d.emit("snooze:changed", {});
      return awayView(s);
    }
    const f = followUps.get(id);
    if (!f) throw { code: "not-found", message: `reminder for ${id}` };
    f.due = at;
    f.cancelOnReply = ifNoReply !== false;
    armFollowUp(f);
    d.emit("snooze:changed", {});
    return watchView(f);
  });
  const backToInbox = (id: string) => {
    const s = snoozes.get(id);
    if (!s) return null;
    clearTimeout(s.timer);
    snoozes.delete(id);
    const t = d.byId(id);
    if (t) t.role = "inbox";
    return s;
  };
  d.register("remind_cancel", async ({ threadIds }) => {
    await d.latency(2, 6);
    const ids = (threadIds ?? []) as string[];
    const out: Rem[] = [];
    for (const id of ids) {
      const s = backToInbox(id);
      if (s) out.push(awayView(s));
      const f = dropFollowUp(id);
      if (f) out.push(watchView(f));
    }
    d.invalidate();
    d.emit("snooze:changed", {});
    if (ids.length) changed(d.byId(ids[0])?.row.accountId ?? "", ids);
    return out;
  });
  d.register("remind_restore", async ({ threadIds, previous, returned: marks }) => {
    await d.latency(2, 6);
    const ids = (threadIds ?? []) as string[];
    const prev = (previous ?? []) as Rem[];
    for (const id of ids) {
      const before = prev.filter((p) => p.threadId === id);
      const s = snoozes.get(id);
      const away = before.find((p) => p.kind === "away" && s && p.id === s.id);
      const removed = !s ? before.find((p) => p.kind === "away") : undefined;
      if (s && away) {
        s.until = away.due;
        s.ifNoReply = away.ifNoReply;
        arm(s);
      } else if (removed) {
        // Remove undone: the snooze is active again and the conversation leaves the inbox.
        const n: Snz = { id: removed.id, accountId: removed.accountId, threadId: id, until: removed.due, createdAt: removed.createdAt, ifNoReply: removed.ifNoReply };
        snoozes.set(id, n);
        const t = d.byId(id);
        if (t) t.role = "archive";
        arm(n);
      } else backToInbox(id);
      dropFollowUp(id);
      for (const p of before.filter((x) => x.kind === "watch")) {
        const row = { id: p.id, accountId: p.accountId, threadId: id, due: p.due, createdAt: p.createdAt, subject: p.subject, cancelOnReply: p.ifNoReply, sentAt: p.sentAt ?? null, recipients: p.participants };
        followUps.set(id, row);
        armFollowUp(row);
      }
    }
    for (const m of (marks ?? []) as Returned[]) returned.set(m.threadId, m);
    d.invalidate();
    d.emit("snooze:changed", {});
    if (ids.length) changed(d.byId(ids[0])?.row.accountId ?? "", ids);
    return null;
  });
  d.register("reminders_list", async () => {
    await d.latency(1, 5);
    const m = new Map<string, Rem>();
    for (const r of [...[...snoozes.values()].map(awayView), ...[...followUps.values()].map(watchView)]) {
      const cur = m.get(r.threadId);
      if (!cur || r.due < cur.due) m.set(r.threadId, r);
    }
    return [...m.values()].sort((a, b) => a.due - b.due || a.threadId.localeCompare(b.threadId));
  });

  // ── splits ─────────────────────────────────────────────────────────
  type Split = { id: string; name: string; rules: SplitRule };
  const INTERNAL = ["larkhill.co", "halyard.io"];
  let splits: Split[] =
    d.params.get("splits") === "0"
      ? []
      : [
          { id: "spl-important", name: "Important", rules: { all: [{ addressedToMe: true }, { not: { mailingList: true } }] } },
          { id: "spl-team", name: "Team", rules: { internal: "sender" } },
          { id: "spl-news", name: "News", rules: { mailingList: true } },
        ];
  let splitSeq = 0;
  const mine = () => new Set(d.accounts().map((a) => a.email.toLowerCase()));
  const domainOf = (e: string) => e.toLowerCase().split("@")[1] ?? "";
  const addrMatch = (email: string, pats: string[]) => {
    const e = email.toLowerCase();
    const dom = domainOf(e);
    return pats.some((p0) => {
      const p = p0.trim().toLowerCase().replace(/^@/, "");
      if (!p) return false;
      if (p.includes("@")) return p === e;
      return dom === p || dom.endsWith(`.${p}`);
    });
  };
  const evalRule = (r: SplitRule, t: MockThreadLike, me: Set<string>): boolean => {
    const others = t.senders.filter((s) => !me.has(s.email.toLowerCase()));
    if ("all" in r) return r.all.every((x) => evalRule(x, t, me));
    if ("any" in r) return r.any.some((x) => evalRule(x, t, me));
    if ("not" in r) return !evalRule(r.not, t, me);
    if ("account" in r) return r.account.includes(t.row.accountId);
    if ("from" in r) return others.some((s) => addrMatch(s.email, r.from));
    if ("to" in r) return false;
    if ("addressedToMe" in r) return (t.kind === "personal" && Math.abs(t.seed) % 10 < 8) === r.addressedToMe;
    if ("mailbox" in r) return r.mailbox.some((id) => t.labels.includes(id) || id === `${t.row.accountId}:${t.role}`);
    if ("hasAttachment" in r) return t.row.hasAttachments === r.hasAttachment;
    if ("mailingList" in r) return (t.kind === "newsletter" || t.kind === "notification") === r.mailingList;
    if ("internal" in r) return others.some((s) => addrMatch(s.email, INTERNAL));
    if ("aiCategory" in r) {
      const c = mockAiCategoryOf(t.row);
      return c !== null && r.aiCategory.includes(c);
    }
    return false;
  };
  // SPL-6: a rule with an AI condition never takes a thread the classifier hasn't sorted.
  const matches = (r: SplitRule, t: MockThreadLike, me: Set<string>) => (!usesAi(r) || mockAiCategoryOf(t.row) !== null) && evalRule(r, t, me);
  const splitOf = (t: MockThreadLike): string => {
    const me = mine();
    for (const s of splits) if (matches(s.rules, t, me)) return s.id;
    return "other";
  };
  // Memoised per thread until the next split edit (the list asks per row).
  let memo = new Map<string, string>();
  d.setSplitOf((t) => {
    let v = memo.get(t.row.id);
    if (v === undefined) memo.set(t.row.id, (v = splitOf(t)));
    return v;
  });
  const splitsChanged = () => {
    memo = new Map();
    d.invalidate();
    const acc = d.accounts()[0];
    if (acc) changed(acc.id, []);
  };
  const inboxThreads = () => d.threads().filter((t) => t.role === "inbox" && !snoozes.has(t.row.id));
  const summaries = () => {
    const counts = new Map<string, { unread: number; total: number }>();
    for (const t of inboxThreads()) {
      const id = memo.get(t.row.id) ?? splitOf(t);
      const c = counts.get(id) ?? { unread: 0, total: 0 };
      c.total++;
      if (t.row.unread) c.unread++;
      counts.set(id, c);
    }
    const c = (id: string) => counts.get(id) ?? { unread: 0, total: 0 };
    return [
      // ?spliterror=1: the first split's rule can't be read (Settings › Notifications shows it).
      ...splits.map((s, i) => ({ id: s.id, name: s.name, ...c(s.id), rules: structuredClone(s.rules), error: i === 0 && d.params.get("spliterror") === "1" ? "Rule references a label that no longer exists." : null })),
      { id: "other", name: "Other", ...c("other"), rules: null, error: null },
    ];
  };
  const validate = (name: unknown, rules: unknown) => {
    if (!String(name ?? "").trim()) throw { code: "invalid", message: "A split needs a name" };
    if (!rules || typeof rules !== "object") throw { code: "invalid", message: "The rule is not valid JSON" };
  };

  d.register("splits_list", async () => {
    await d.latency(1, 3);
    return summaries();
  });
  d.register("split_create", async ({ name, rules }) => {
    await d.latency(2, 6);
    validate(name, rules);
    const s: Split = { id: `spl-${++splitSeq}-${Date.now().toString(36)}`, name: String(name).trim(), rules: rules as SplitRule };
    splits.push(s);
    splitsChanged();
    return summaries().find((x) => x.id === s.id);
  });
  d.register("split_update", async ({ id, name, rules }) => {
    await d.latency(2, 6);
    validate(name, rules);
    const s = splits.find((x) => x.id === id);
    if (!s) throw { code: "not-found", message: "That split no longer exists" };
    s.name = String(name).trim();
    s.rules = rules as SplitRule;
    splitsChanged();
    return summaries().find((x) => x.id === s.id);
  });
  d.register("split_delete", async ({ id }) => {
    await d.latency(2, 6);
    splits = splits.filter((x) => x.id !== id);
    splitsChanged();
    return null;
  });
  d.register("split_reorder", async ({ ids }) => {
    await d.latency(2, 6);
    const order = (ids ?? []) as string[];
    splits = [...order.map((id) => splits.find((s) => s.id === id)).filter((s): s is Split => !!s), ...splits.filter((s) => !order.includes(s.id))];
    splitsChanged();
    return null;
  });
  d.register("split_preview", async ({ rules }) => {
    await d.latency(1, 4);
    if (!rules || typeof rules !== "object") throw { code: "invalid", message: "The rule is not valid" };
    const me = mine();
    const hits = inboxThreads().filter((t) => matches(rules as SplitRule, t, me));
    return { count: hits.length, sample: hits.slice(0, 20).map((t) => ({ ...t.row })) };
  });

  // ?reminders=N: N reminders at start, half away (from the inbox), half watched (elsewhere),
  // an hour apart from an hour from now (bench ui.reminders_view_open; e2e).
  const seedN = Number(d.params.get("reminders") ?? 0);
  if (seedN > 0) {
    const t0 = nowSec();
    let away = 0;
    let watch = 0;
    for (const t of d.threads()) {
      if (away + watch >= seedN) break;
      const due = t0 + 3600 * (1 + away + watch);
      if (t.role === "inbox" && away < Math.ceil(seedN / 2)) {
        const n: Snz = { id: `snz-${++seq}`, accountId: t.row.accountId, threadId: t.row.id, until: due, createdAt: t0, ifNoReply: true };
        snoozes.set(t.row.id, n);
        t.role = "archive";
        arm(n);
        away++;
      } else if (t.role !== "inbox" && t.role !== "trash" && t.role !== "spam" && watch < Math.floor(seedN / 2)) {
        putFollowUp({ accountId: t.row.accountId, threadId: t.row.id, due, subject: t.row.subject, cancelOnReply: watch % 3 !== 0, sentAt: t.row.lastMessageAt, recipients: t.row.participants }, true);
        watch++;
      }
    }
    d.invalidate();
  }

  return {
    wakeSnoozes: () => wake([...snoozes.keys()]),
    refreshSplits: splitsChanged,
    startFollowUp: (f) => void putFollowUp(f),
    fireFollowUps: () => {
      for (const id of [...followUps.keys()]) fireFollowUp(id);
    },
    followUps: () => [...followUps.values()].map(fuView),
  };
}
