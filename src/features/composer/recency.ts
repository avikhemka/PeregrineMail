// What a recipient suggestion says about how you use the address (CMP-5): a quiet note
// ("You emailed 2d ago", "Wrote to you yesterday", "No mail in 6 months"), a "Recent" badge on the
// address of a person you are using now when several of theirs are listed, and the detail
// line of the highlighted row (the last conversations). Pure: RecipientField renders them.

import type { ContactRecency, ContactSuggestion } from "../../lib/contacts";

const DAY = 86_400;

/** "today", "yesterday", "3d ago", "2w ago", "5mo ago", "2y ago" (calendar days, local time). */
export function ago(at: number, now: number): string {
  const day = (t: number) => new Date(t * 1000).toDateString();
  if (day(at) === day(now) || at > now) return "today";
  if (day(at) === day(now - DAY)) return "yesterday";
  const days = Math.max(2, Math.round((now - at) / DAY));
  if (days < 14) return `${days}d ago`;
  if (days < 60) return `${Math.floor(days / 7)}w ago`;
  if (days < 365) return `${Math.floor(days / 30)}mo ago`;
  return `${Math.floor(days / 365)}y ago`;
}

/** Most recent use either way (unix s), or 0. */
export function lastUsed(r: ContactRecency | undefined): number {
  return Math.max(r?.lastSent ?? 0, r?.lastReceived ?? 0);
}

/** The quiet note under / beside an address; null when nothing is known (index not built). */
export function recencyNote(r: ContactRecency | undefined, now: number): { text: string; tone: "fresh" | "stale" | "none" } | null {
  if (!r) return null;
  const last = lastUsed(r);
  if (!last) return { text: "No mail yet", tone: "none" };
  const days = (now - last) / DAY;
  if (days > 365) return { text: "No mail in over a year", tone: "stale" };
  if (days > 180) return { text: "No mail in 6 months", tone: "stale" };
  // The more recent direction; a tie (same day) says you wrote, the stronger signal.
  const sent = r.lastSent ?? 0;
  const got = r.lastReceived ?? 0;
  if (sent && (sent >= got || ago(sent, now) === ago(got, now))) return { text: `You emailed ${ago(sent, now)}`, tone: "fresh" };
  return { text: `Wrote to you ${ago(got, now)}`, tone: "fresh" };
}

/** "3 Dec" this year, "3 Dec 2024" otherwise (local time). */
export function shortDate(at: number, now: number): string {
  const d = new Date(at * 1000);
  const n = new Date(now * 1000);
  const md = d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
  return d.getFullYear() === n.getFullYear() ? md : `${md} ${d.getFullYear()}`;
}

/** Subject without reply / forward prefixes. */
export function cleanSubject(s: string): string {
  const t = s.replace(/^\s*((re|fwd?|aw|wg|sv|vs)\s*(\[\d+\])?\s*:\s*)+/i, "").trim();
  return t || "(no subject)";
}

/** The highlighted row's detail: the last conversations, with how often lately. */
export function detailParts(r: ContactRecency | undefined, now: number): { threads: { subject: string; date: string }[]; counts: string | null } | null {
  if (!r || (!r.threads.length && !r.sent90 && !r.received90)) return null;
  const n = (k: number) => (k >= 24 ? "24+" : String(k));
  const counts = [r.sent90 ? `you wrote ${n(r.sent90)}×` : null, r.received90 ? `they wrote ${n(r.received90)}×` : null].filter(Boolean).join(", ");
  return {
    threads: r.threads.slice(0, 2).map((t) => ({ subject: cleanSubject(t.subject), date: shortDate(t.date, now) })),
    counts: counts ? `${counts} in 90 days` : null,
  };
}

/** Group key of a person: the display name, lower-cased and squashed; null without one. */
function personKey(s: ContactSuggestion): string | null {
  const n = (s.name ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  return n && !n.includes("@") ? n : null;
}

/** A badge only for use within this window (older reads "No mail in 6 months": not current). */
export const BADGE_WINDOW_DAYS = 180;

/**
 * The addresses that get a "Recent" badge: for each person (same display name) listed with two or
 * more addresses, the one you emailed last; when you emailed none of them lately, the one they
 * last wrote from. Only use within `BADGE_WINDOW_DAYS` counts (the same signal the ranking weighs
 * most: sending), so the badge never sits on a dead address or argues with the order.
 */
export function recentBadges(list: readonly ContactSuggestion[], now: number): Set<string> {
  const since = now - BADGE_WINDOW_DAYS * DAY;
  const latest = (g: ContactSuggestion[], at: (r: ContactRecency) => number | undefined): ContactSuggestion | null => {
    let best: ContactSuggestion | null = null;
    let bestAt = since;
    for (const s of g) {
      const t = s.recency ? at(s.recency) ?? 0 : 0;
      if (t >= bestAt && (!best || t > bestAt)) {
        best = s;
        bestAt = t;
      }
    }
    return best;
  };
  const groups = new Map<string, ContactSuggestion[]>();
  for (const s of list) {
    const k = personKey(s);
    if (k) groups.set(k, [...(groups.get(k) ?? []), s]);
  }
  const out = new Set<string>();
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    const best = latest(g, (r) => r.lastSent) ?? latest(g, (r) => r.lastReceived);
    if (best) out.add(best.email.toLowerCase());
  }
  return out;
}
