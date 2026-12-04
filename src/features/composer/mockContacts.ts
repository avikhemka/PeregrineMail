// Browser mock of the core's recipient recency (src-tauri/src/compose/recency.rs): every mock
// contact gets a stable, made-up history, and one person has three addresses with distinct
// recency (the e2e and the owner's demo of "which address do I use for Mira?"):
//   mira@castell.studio      you emailed her 2 days ago (and often), she wrote 4 days ago
//   mira.castell@fastmail.example  she wrote to you 3 weeks ago
//   mcastell@oldagency.example     you last emailed it 8 months ago
// Ranking mirrors `recency::rank`: the exact address first, then use (sending weighs most) plus a
// small bonus for a name or address that starts with the query, then frequency.

import type { Participant } from "../../lib/api";
import type { ContactRecency, ContactSuggestion } from "../../lib/contacts";

const D = 86_400;

export const MIRA: { p: Participant; r: (now: number) => ContactRecency }[] = [
  {
    p: { name: "Mira Castell", email: "mira@castell.studio" },
    r: (now) => ({ lastSent: now - 2 * D, lastReceived: now - 4 * D, sent90: 9, received90: 7, threads: [{ threadId: "mock-mira-1", subject: "Re: Brand refresh — round 2", date: now - 2 * D }, { threadId: "mock-mira-2", subject: "Studio invoice #118", date: now - 12 * D }] }),
  },
  {
    p: { name: "Mira Castell", email: "mira.castell@fastmail.example" },
    r: (now) => ({ lastReceived: now - 21 * D, sent90: 0, received90: 1, threads: [{ threadId: "mock-mira-3", subject: "Photos from the weekend", date: now - 21 * D }] }),
  },
  {
    p: { name: "Mira Castell", email: "mcastell@oldagency.example" },
    r: (now) => ({ lastSent: now - 240 * D, lastReceived: now - 250 * D, sent90: 0, received90: 0, threads: [{ threadId: "mock-mira-4", subject: "Fwd: Pitch deck v3", date: now - 240 * D }] }),
  },
];

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** A stable made-up history for a mock contact seen in `n` conversations. */
export function mockRecency(email: string, n: number, now: number): ContactRecency {
  const mira = MIRA.find((m) => m.p.email === email);
  if (mira) return mira.r(now);
  const h = hash(email);
  const recvDays = 1 + (h % 200);
  const sends = h % 3 !== 0; // two in three you have written to
  const sentDays = 1 + ((h >>> 8) % 300);
  const subject = ["Quick question", "Re: Notes from Tuesday", "Draft for review", "Re: Plans", "Contract renewal", "Fwd: Slides"][(h >>> 4) % 6];
  const r: ContactRecency = {
    lastReceived: now - recvDays * D - (h % 7200),
    sent90: sends && sentDays <= 90 ? Math.min(24, 1 + (n % 9)) : 0,
    received90: recvDays <= 90 ? Math.min(24, 1 + (n % 12)) : 0,
    threads: [{ threadId: `mock-${h}`, subject, date: now - Math.min(recvDays, sends ? sentDays : recvDays) * D }],
  };
  if (sends) r.lastSent = now - sentDays * D - ((h >>> 3) % 7200);
  return r;
}

function useScore(r: ContactRecency | undefined, now: number): number {
  if (!r) return 0;
  const fresh = (d?: number) => (d ? 1 / (1 + Math.max(0, now - d) / D / 14) : 0);
  return 3 * fresh(r.lastSent) + fresh(r.lastReceived) + 0.8 * Math.log(1 + r.sent90) + 0.3 * Math.log(1 + r.received90);
}

/** recency::rank's EXACT and PREFIX_BONUS. */
function matchBonus(p: Participant, q: string): number {
  const e = p.email.toLowerCase();
  if (e === q) return 100;
  if (e.startsWith(q) || (p.name ?? "").toLowerCase().startsWith(q)) return 1;
  return 0;
}

/** Order matches like the core: exact address, use plus prefix bonus, then the mock's frequency order. */
export function rankMock(rows: ContactSuggestion[], query: string, now: number): ContactSuggestion[] {
  const q = query.trim().toLowerCase();
  return rows
    .map((s, i) => ({ s, i, k: matchBonus(s, q) + useScore(s.recency, now) }))
    .sort((a, b) => b.k - a.k || a.i - b.i)
    .map((x) => x.s);
}
