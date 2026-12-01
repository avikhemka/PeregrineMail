// Fuzzy matching and ranking for the command palette (NAV-3).
//
// `match(query, text)` scores how well `query` fits `text` in [0, 1] (null = no match) and
// returns the matched character positions for highlighting. Tiers, best first:
//   exact title · title prefix · word-start prefix · substring · word initials ("gtd" →
//   "Go to Drafts") · scattered subsequence (penalised by gaps).
// `rank()` combines that with a per-item weight and a recency boost from usage history.

export interface Match {
  score: number;
  /** Indexes into `text` of the matched characters (for <mark>). */
  hits: number[];
}

const isWordStart = (t: string, i: number) => i === 0 || /[\s/._\-–—:(]/.test(t[i - 1]) || (/[a-z]/.test(t[i - 1]) && /[A-Z]/.test(t[i]));

const range = (from: number, n: number) => Array.from({ length: n }, (_, k) => from + k);

/** Word initials: every query char starts a word, in order (spaces in the query are ignored). */
function initials(q: string, text: string, lower: string): number[] | null {
  const hits: number[] = [];
  let ti = 0;
  for (const ch of q) {
    let found = -1;
    for (let i = ti; i < lower.length; i++) {
      if (lower[i] === ch && isWordStart(text, i)) {
        found = i;
        break;
      }
    }
    if (found < 0) return null;
    hits.push(found);
    ti = found + 1;
  }
  return hits;
}

/** Each query word must prefix some word of the text, in any order ("drafts go" → "Go to Drafts"). */
function wordPrefixes(words: string[], text: string, lower: string): number[] | null {
  const hits: number[] = [];
  const used = new Set<number>();
  for (const w of words) {
    let found = -1;
    for (let i = lower.indexOf(w); i >= 0; i = lower.indexOf(w, i + 1)) {
      if (isWordStart(text, i) && !used.has(i)) {
        found = i;
        break;
      }
    }
    if (found < 0) return null;
    used.add(found);
    hits.push(...range(found, w.length));
  }
  return hits.sort((a, b) => a - b);
}

export function match(query: string, text: string): Match | null {
  const q = query.trim().toLowerCase();
  if (!q) return { score: 0.5, hits: [] };
  const lower = text.toLowerCase();
  if (lower === q) return { score: 1, hits: range(0, text.length) };
  if (lower.startsWith(q)) return { score: 0.95 - Math.min(0.1, (text.length - q.length) * 0.002), hits: range(0, q.length) };

  const sub = lower.indexOf(q);
  if (sub >= 0) {
    // prefer a word-start occurrence
    for (let i = sub; i >= 0; i = lower.indexOf(q, i + 1)) {
      if (isWordStart(text, i)) return { score: 0.88 - Math.min(0.08, i * 0.004), hits: range(i, q.length) };
    }
    return { score: 0.7 - Math.min(0.1, sub * 0.004), hits: range(sub, q.length) };
  }

  const words = q.split(/\s+/).filter(Boolean);
  if (words.length > 1) {
    const wp = wordPrefixes(words, text, lower);
    if (wp) return { score: 0.8, hits: wp };
  }

  const compact = q.replace(/\s+/g, "");
  const ini = initials(compact, text, lower);
  if (ini) return { score: 0.76 - Math.min(0.06, (text.length - compact.length) * 0.002), hits: ini };

  // Scattered subsequence; contiguous runs and word starts score better.
  const hits: number[] = [];
  let ti = 0;
  let penalty = 0;
  for (const ch of compact) {
    const i = lower.indexOf(ch, ti);
    if (i < 0) return null;
    if (hits.length) {
      const gap = i - hits[hits.length - 1] - 1;
      penalty += gap === 0 ? 0 : isWordStart(text, i) ? 0.02 : Math.min(0.08, 0.02 + gap * 0.01);
    } else {
      penalty += isWordStart(text, i) ? 0 : 0.05;
    }
    hits.push(i);
    ti = i + 1;
  }
  const score = 0.6 - penalty;
  return score > 0.15 ? { score, hits } : null;
}

// ── usage history (recency boost) ──────────────────────────────────────

export interface Usage {
  /** Times chosen. */
  n: number;
  /** Last chosen, ms since epoch. */
  at: number;
}

export type UsageMap = Record<string, Usage>;

const DAY = 86_400_000;

/** Boost in [0, 0.35]: frequent and recent picks rise, decaying with a ~3-day half-life. */
export function recencyBoost(u: Usage | undefined, now: number): number {
  if (!u) return 0;
  const age = Math.max(0, now - u.at);
  const decay = Math.pow(0.5, age / (3 * DAY));
  const freq = Math.min(1, Math.log2(1 + u.n) / 4);
  return 0.35 * decay * (0.5 + 0.5 * freq);
}

export function recordUse(map: UsageMap, key: string, now: number): UsageMap {
  const prev = map[key];
  const next: UsageMap = { ...map, [key]: { n: (prev?.n ?? 0) + 1, at: now } };
  // keep the 200 most recent
  const keys = Object.keys(next);
  if (keys.length > 200) {
    keys.sort((a, b) => next[b].at - next[a].at);
    for (const k of keys.slice(200)) delete next[k];
  }
  return next;
}

export interface Rankable {
  key: string;
  title: string;
  /** Extra words that match but aren't shown (aliases, ids, addresses). */
  keywords?: string;
  /** Multiplies the text score (kinds that should rank lower get < 1). */
  weight?: number;
}

export interface Ranked<T> {
  item: T;
  score: number;
  hits: number[];
}

/**
 * Items matching `query`, best first. With an empty query everything matches and order
 * is recency first, then the input order (stable).
 */
export function rank<T extends Rankable>(items: readonly T[], query: string, usage: UsageMap, now: number): Ranked<T>[] {
  const q = query.trim();
  const out: Ranked<T>[] = [];
  items.forEach((item) => {
    let m = match(q, item.title);
    if (q && item.keywords) {
      // Keywords match by words (prefix / substring / initials), never scattered letters:
      // an address in the keywords would otherwise match almost anything.
      const k = match(q, item.keywords);
      // a keyword hit counts a bit less than a title hit, and highlights nothing
      if (k && k.score >= 0.7 && (!m || k.score * 0.92 > m.score)) m = { score: k.score * 0.92, hits: [] };
    }
    if (!m) return;
    const w = item.weight ?? 1;
    const boost = recencyBoost(usage[item.key], now);
    out.push({ item, score: (q ? m.score * w : 0) + boost, hits: m.hits });
  });
  // Array.prototype.sort is stable: ties keep input order.
  return out.sort((a, b) => b.score - a.score);
}
