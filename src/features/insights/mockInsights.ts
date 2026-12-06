// Browser mock of the Insights commands (installed from src/lib/mock.ts), over the delight
// mock's ledger. Knob ?insights=:
//   (absent)  a new user: no ledger history yet (what you do now counts), 14 months of mail
//   rich      a seasoned user: 120 days of ledger, an inbox going down from 2,051, chips,
//             summaries, two chapters, and 14 months of mail with faster replies since Peregrine
//   empty     day 0 with no mail history either: every card's empty state
// Names and addresses are fictional (example domains).

import type { DelightMockHandle } from "../delight/mockDelight";
import { localDay } from "../delight/api";
import type { Chapter, InsightsData, MailDay, Note, People, Records } from "./api";
import { REPLY_EDGES, mergeRecords } from "./metrics";

interface Deps {
  register: (cmd: string, h: (args: Record<string, unknown>) => unknown) => void;
  ledger: DelightMockHandle;
  params: URLSearchParams;
  inbox: () => { inbox: number; backlog: number };
}

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const dayAt = (today: string, k: number) => {
  const d = new Date(`${today}T12:00:00`);
  d.setDate(d.getDate() + k);
  return localDay(d);
};

/** A reply latency bucket for a median of `median` seconds (log-normal-ish spread). */
function bucketFor(r: () => number, median: number): number {
  const secs = median * Math.exp((r() - 0.5) * 2.6);
  const i = REPLY_EDGES.findIndex((e) => secs < e);
  return i < 0 ? 15 : i;
}

function mailHistory(today: string, days: number, startBack: number, seed: number): MailDay[] {
  const r = rng(seed);
  const out: MailDay[] = [];
  for (let k = -(days - 1); k <= 0; k++) {
    const day = dayAt(today, k);
    const wd = new Date(`${day}T12:00:00`).getDay();
    const weekend = wd === 0 || wd === 6;
    const recv = Math.round((weekend ? 9 : 34) + r() * (weekend ? 8 : 22));
    const sent = Math.round((weekend ? 0.4 : 3) + r() * (weekend ? 1.2 : 4));
    const replies = Math.min(sent, Math.round(sent * (0.55 + r() * 0.3)));
    const hist = new Array(16).fill(0);
    const median = -k > startBack ? 52 * 3600 : 15 * 3600;
    for (let i = 0; i < replies; i++) hist[bucketFor(r, median)]++;
    const hours = new Array(24).fill(0);
    for (let i = 0; i < sent; i++) {
      const h = r() < 0.35 ? 10 : Math.min(21, Math.max(7, Math.round(9 + r() * 9)));
      hours[h]++;
    }
    out.push({ day, recv, recvPerson: Math.round(recv * (0.22 + r() * 0.1)), recvAttach: Math.round(recv * (0.5 + r() * 0.12)), sent, replies, replyHist: hist, sentHours: hours });
  }
  return out;
}

const PEOPLE: People = {
  received: 3204,
  capped: false,
  senders: [
    { email: "approvals@ledger.example", name: "Ledger Approvals", count: 412, share: 0.129, person: false },
    { email: "priya@acme.example", name: "Priya Raman", count: 288, share: 0.09, person: true },
    { email: "noreply@builds.example", name: "Build Bot", count: 260, share: 0.081, person: false },
    { email: "invoices@vendor.example", name: "Vendor Invoices", count: 214, share: 0.067, person: false },
    { email: "sam@acme.example", name: "Sam Okafor", count: 167, share: 0.052, person: true },
    { email: "news@digest.example", name: "Weekly Digest", count: 131, share: 0.041, person: false },
    { email: "lena@partner.example", name: "Lena Vogel", count: 98, share: 0.031, person: true },
    { email: "ravi@acme.example", name: "Ravi Menon", count: 84, share: 0.026, person: true },
  ],
  halfSenders: 14,
  halfShare: 0.52,
  replied: [
    { email: "priya@acme.example", name: "Priya Raman", replies: 48, medianSecs: 3 * 3600 },
    { email: "sam@acme.example", name: "Sam Okafor", replies: 31, medianSecs: 5 * 3600 },
    { email: "lena@partner.example", name: "Lena Vogel", replies: 17, medianSecs: 26 * 3600 },
    { email: "ravi@acme.example", name: "Ravi Menon", replies: 9, medianSecs: 2 * 3600 },
    { email: "mei@studio.example", name: "Mei Tanaka", replies: 4, medianSecs: null },
  ],
  splits: [
    { id: "approvals", name: "Approvals", share: 0.31 },
    { id: "invoices", name: "Invoices", share: 0.22 },
    { id: "other", name: "Other", share: 0.47 },
  ],
};

export function installInsightsMock(d: Deps): void {
  const variant = d.params.get("insights") ?? "new";
  const today = localDay();
  const START_BACK = 120;
  let mail: MailDay[] = variant === "empty" ? [] : mailHistory(today, 425, START_BACK, 11);
  let records: Records = {};
  let chapters: Chapter[] = [];
  let tips: string[] = [];
  let recapWeek: string | null = null;
  let snapshot: { json: string; inputs: string } | null = null;
  let seq = 0;

  if (variant === "rich") {
    const r = rng(29);
    const kinds = ["done", "done", "done", "done", "trash", "trash", "moved", "snoozed", "thinking", "spam", "muted"];
    let inbox = 2051;
    for (let k = -(START_BACK - 1); k <= -1; k++) {
      const day = dayAt(today, k);
      const wd = new Date(`${day}T12:00:00`).getDay();
      const off = r() < (wd === 0 || wd === 6 ? 0.55 : 0.08);
      const n = off ? 0 : Math.round(18 + r() * 52 + (k > -30 ? 12 : 0));
      const counts: { kind: string; surface: string; via: string; n: number }[] = [];
      const tally = new Map<string, number>();
      for (let i = 0; i < n; i++) {
        const kind = kinds[Math.floor(r() * kinds.length)];
        const surface = r() < 0.62 ? "focus" : r() < 0.7 ? "list" : "thread";
        const via = r() < 0.94 ? "key" : r() < 0.6 ? "click" : "bulk";
        const key = `${kind}|${surface}|${via}`;
        tally.set(key, (tally.get(key) ?? 0) + 1);
      }
      // A habit the tip can name: moving with the mouse.
      if (!off && k > -30 && r() < 0.5) tally.set("moved|list|click", (tally.get("moved|list|click") ?? 0) + 2);
      for (const [key, v] of tally) {
        const [kind, surface, via] = key.split("|");
        counts.push({ kind, surface, via, n: v });
      }
      if (!off) {
        const replied = Math.round(n / 9);
        counts.push({ kind: "replied", surface: "thread", via: "key", n: replied });
        const words = replied * Math.round(24 + r() * 30);
        counts.push({ kind: "words_sent", surface: "compose", via: "auto", n: words });
        counts.push({ kind: "words_replied", surface: "compose", via: "auto", n: Math.round(words * 0.85) });
        if (r() < 0.5) counts.push({ kind: "chip_sent", surface: "compose", via: "auto", n: 1 }, { kind: "chip_words", surface: "compose", via: "auto", n: 36 });
        if (r() < 0.18) counts.push({ kind: "fix_fact", surface: "compose", via: "auto", n: 1 });
        if (r() < 0.1) counts.push({ kind: "fix_unsupported", surface: "compose", via: "auto", n: 1 });
        if (r() < 0.08) counts.push({ kind: "fix_promise", surface: "compose", via: "auto", n: 1 });
        if (r() < 0.05) counts.push({ kind: "fix_style", surface: "compose", via: "auto", n: 1 });
        const sums = Math.round(r() * 5);
        if (sums) counts.push({ kind: "summary_shown", surface: "thread", via: "auto", n: sums }, { kind: "summary_msgs", surface: "thread", via: "auto", n: sums * 6 });
      }
      const arrived = Math.round(30 + r() * 12);
      inbox = Math.max(60, inbox + arrived - Math.round(n * 1.25));
      const low = k === -6 ? 0 : inbox;
      if (k === -6) inbox = 0;
      d.ledger.bump(
        { day, counts, daily: { focusSessions: off ? 0 : 1, focusMs: off ? 0 : Math.round(n * (14000 + r() * 6000)), caughtUp: !off && r() < 0.45, zeros: low === 0 ? 1 : 0 } },
        { inbox: low, backlog: Math.max(0, Math.round(low * 0.62)) },
      );
      if (low === 0) inbox = Math.round(40 + r() * 30);
    }
    d.ledger.setStart({ day: dayAt(today, -(START_BACK - 1)), inbox: 2051 });
    chapters = [
      { id: 1, at: Math.floor(new Date(`${dayAt(today, -104)}T12:00:00`).getTime() / 1000), decisions: 500, json: { recvPerDay: 31, sentPerDay: 3, attachPct: 54, writeHour: 10, decisions90: 512, traits: ["keyboard", "focus"], trait_keyboard: 95, trait_focus: 61 }, aiText: null, aiModel: null },
      { id: 2, at: Math.floor(new Date(`${dayAt(today, -40)}T12:00:00`).getTime() / 1000), decisions: 3000, json: { recvPerDay: 33, sentPerDay: 4, halfSenders: 14, halfSharePct: 52, attachPct: 55, writeHour: 10, decisions90: 3012, traits: ["keyboard", "focus", "steady"], trait_keyboard: 96, trait_focus: 63, trait_steady: 25 }, aiText: null, aiModel: null },
    ];
  }

  const data = (): InsightsData => {
    const from = dayAt(today, -399);
    const a = d.ledger.range(from, localDay());
    return {
      today: localDay(),
      activity: { from, to: localDay(), ...a },
      mail,
      records,
      chapters,
      tipsDismissed: tips,
      offRanges: [],
      recapWeek,
      mailDone: true,
      mailBackTo: mail[0]?.day ?? null,
      mailReady: mail.length > 0,
      computedAt: Math.floor(Date.now() / 1000),
    };
  };

  d.register("insights_snapshot", async () => snapshot);
  d.register("insights_refresh", async () => {
    const out = data();
    const inputs = `mock-${++seq}`;
    snapshot = { json: JSON.stringify(out), inputs };
    return { data: out, inputs };
  });
  d.register("insights_close", async () => null);
  d.register("insights_people", async (args) => {
    if (variant === "empty") return null;
    const p = variant === "rich" ? PEOPLE : { ...PEOPLE, senders: PEOPLE.senders.slice(0, 5), replied: PEOPLE.replied.slice(0, 3) };
    // insights.people off: counts only, as the core.
    return (args?.args as { names?: boolean } | undefined)?.names === false ? { ...p, senders: [], replied: [], splits: [] } : p;
  });
  d.register("insights_note", async (args) => {
    const n = args.note as Note;
    if (n.kind === "records") {
      records = mergeRecords(records, n.records, n.today);
      return { records, chapterId: null };
    }
    if (n.kind === "chapter") {
      const have = chapters.find((c) => c.decisions === n.decisions);
      if (have) return { records: null, chapterId: have.id };
      const id = chapters.length + 1;
      chapters = [...chapters, { id, at: Math.floor(Date.now() / 1000), decisions: n.decisions, json: n.json, aiText: null, aiModel: null }];
      return { records: null, chapterId: id };
    }
    if (n.kind === "tip") tips = [...new Set([...tips, n.id])];
    if (n.kind === "recapWeek") recapWeek = n.week;
    return { records: null, chapterId: null };
  });
  d.register("insights_reset", async (args) => {
    snapshot = null;
    if (args.disable) {
      records = {};
      chapters = [];
      tips = [];
      mail = [];
    }
    return null;
  });
  d.register("insights_ai", async (args) => {
    const a = args.args as { action: string; chapterId: number };
    if (a.action === "preview") {
      const ch = chapters.find((c) => c.id === a.chapterId);
      const { writeHour, ...rest } = (ch?.json ?? {}) as Record<string, unknown>;
      const payload = typeof writeHour === "number" ? { ...rest, writeFrom: writeHour % 12 || 12, writeTo: (writeHour + 1) % 12 || 12, windowDays: 90 } : { ...rest, windowDays: 90 };
      return { preview: { provider: "openrouter", model: "example/model-small", estCostUsd: 0.0004, payload }, text: null, model: null };
    }
    if (a.action === "remove") {
      chapters = chapters.map((c) => (c.id === a.chapterId ? { ...c, aiText: null, aiModel: null } : c));
      return { preview: null, text: null, model: null };
    }
    const ch = chapters.find((c) => c.id === a.chapterId);
    const j = (ch?.json ?? {}) as Record<string, number>;
    const text = `You receive about ${j.recvPerDay ?? 0} messages a day and send ${j.sentPerDay ?? 0}. ${j.trait_keyboard ?? 0}% of your decisions are made from the keyboard, and you write most around ${j.writeHour ?? 0} in the morning.`;
    chapters = chapters.map((c) => (c.id === a.chapterId ? { ...c, aiText: text, aiModel: "example/model-small" } : c));
    return { preview: null, text, model: "example/model-small" };
  });
}
