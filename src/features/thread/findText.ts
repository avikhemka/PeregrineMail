// ⌘F in a conversation: the text matcher (pure, no DOM; see findDom.ts for the walk, the
// highlights and the scrolling).
//
// Text is folded once per source into one searchable string, with a map from every folded
// character back to its node and offset, so a keystroke is a plain `indexOf` loop:
//   - case-insensitive (toLowerCase, per character),
//   - diacritic-insensitive for Latin-script accents only (U+0300–U+036F after NFD: "creme"
//     finds "Crème", "é" too). Indic vowel signs, viramas and nuktas are combining marks
//     as well, but they change the word: Devanagari is matched as written (NFD on both sides).
//   - whitespace runs (spaces, newlines, NBSP) are one space; soft hyphens and zero-width
//     spaces vanish (ZWJ / ZWNJ stay: they shape Devanagari),
//   - typographic quotes match straight ones,
//   - blocks (paragraphs, cells, <br>) are separated by "\n", which no folded query contains,
//     so a match never runs from one paragraph into the next; inline tags (<b>, <a>, <span>)
//     don't break a match.

/** Folded text and, per folded UTF-16 unit, the offset in the original string (null: identity). */
export interface Folded {
  text: string;
  map: Int32Array | null;
  /** The folded text ends in a space (or is empty after one): the next part drops its leading whitespace. */
  endsSpace: boolean;
}

const COMBINING = /[̀-ͯ]/g;
const QUOTES: Record<string, string> = { "‘": "'", "’": "'", "‚": "'", "‛": "'", "′": "'", "“": '"', "”": '"', "„": '"', "‟": '"', "″": '"' };
const charCache = new Map<string, string>();

function foldChar(c: string): string {
  let f = charCache.get(c);
  if (f === undefined) {
    f = QUOTES[c] ?? c.toLowerCase().normalize("NFD").replace(COMBINING, "");
    if (charCache.size < 4096) charCache.set(c, f);
  }
  return f;
}

function isSpace(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13) || code === 0xa0 || (code >= 0x2000 && code <= 0x200a) || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0x1680;
}
/** Characters that vanish: soft hyphen, zero-width space, BOM. */
const isInvisible = (code: number) => code === 0xad || code === 0x200b || code === 0xfeff;

// Printable ASCII with no double space: folds to its lower case one for one.
const SIMPLE = /^[\x20-\x7e]*$/;

/** Fold `s`. `prevSpace`: the text before it ended in a space (or a block start). */
export function fold(s: string, prevSpace = false): Folded {
  if (SIMPLE.test(s) && !s.includes("  ") && !(prevSpace && s.charCodeAt(0) === 32)) {
    return { text: s.toLowerCase(), map: null, endsSpace: s.length ? s.charCodeAt(s.length - 1) === 32 : prevSpace };
  }
  let out = "";
  const map: number[] = [];
  let sp = prevSpace;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (isSpace(code)) {
      if (!sp) {
        out += " ";
        map.push(i);
        sp = true;
      }
      continue;
    }
    if (isInvisible(code)) continue;
    const f = code < 128 ? (code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : s[i]) : foldChar(s[i]);
    for (let k = 0; k < f.length; k++) {
      out += f[k];
      map.push(i);
    }
    if (f.length) sp = false;
  }
  return { text: out, map: Int32Array.from(map), endsSpace: sp };
}

/** The folded form of what was typed in the find field ("" when there is nothing to find). */
export function foldQuery(q: string): string {
  const t = fold(q, false).text;
  return t.trim() ? t : "";
}

/** Start offsets of every match of `needle` in `hay`, left to right, not overlapping ("aa" in
 *  "aaaa" is 2 matches, as browsers count). */
export function findAll(hay: string, needle: string, limit = Infinity): number[] {
  const out: number[] = [];
  if (!needle) return out;
  let i = hay.indexOf(needle);
  while (i >= 0 && out.length < limit) {
    out.push(i);
    i = hay.indexOf(needle, i + needle.length);
  }
  return out;
}

// ── an index over several text parts (DOM text nodes, or one string) ──────

export interface Part<N> {
  node: N;
  text: string;
  /** Parts with different block ids are separated (a match never spans them). */
  block: number;
  /** Inside folded quoted text (`.pg-quoted`). */
  quoted?: boolean;
}

export interface Seg<N> {
  node: N;
  /** Offset of this part's first folded unit in `TextIndex.text`. */
  start: number;
  len: number;
  map: Int32Array | null;
  quoted: boolean;
}

export interface TextIndex<N> {
  text: string;
  segs: Seg<N>[];
}

export function buildIndex<N>(parts: Iterable<Part<N>>): TextIndex<N> {
  let text = "";
  const segs: Seg<N>[] = [];
  let sp = true;
  let block: number | null = null;
  for (const p of parts) {
    if (block !== null && p.block !== block && text.length && text[text.length - 1] !== "\n") {
      // A block break: drop a trailing space, then the separator.
      if (sp && text.endsWith(" ") && segs.length && segs[segs.length - 1].start + segs[segs.length - 1].len === text.length) {
        text = text.slice(0, -1);
        if (--segs[segs.length - 1].len === 0) segs.pop();
      }
      text += "\n";
      sp = true;
    }
    block = p.block;
    const f = fold(p.text, sp);
    sp = f.endsSpace;
    if (!f.text.length) continue;
    segs.push({ node: p.node, start: text.length, len: f.text.length, map: f.map, quoted: !!p.quoted });
    text += f.text;
  }
  return { text, segs };
}

/** The index of the segment holding folded offset `pos` (segments are sorted by start). */
export function segAt<N>(idx: TextIndex<N>, pos: number): number {
  let lo = 0;
  let hi = idx.segs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (idx.segs[mid].start <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Folded offset → (node, offset in the node's original text). */
export function locate<N>(idx: TextIndex<N>, pos: number): { node: N; offset: number; seg: Seg<N> } | null {
  if (!idx.segs.length) return null;
  const seg = idx.segs[segAt(idx, pos)];
  const k = pos - seg.start;
  if (k < 0 || k >= seg.len) return null;
  return { node: seg.node, offset: seg.map ? seg.map[k] : k, seg };
}

/** A match [s, e) as node offsets: start at the first unit, end just after the last one. */
export function matchSpan<N>(idx: TextIndex<N>, s: number, e: number): { startNode: N; start: number; endNode: N; end: number; quoted: boolean } | null {
  const a = locate(idx, s);
  const b = locate(idx, e - 1);
  if (!a || !b) return null;
  // The last folded unit may come from a surrogate pair's high half: end after the pair.
  let end = b.offset + 1;
  const t = (b.node as unknown as { data?: string })?.data;
  if (typeof t === "string" && end < t.length) {
    const c = t.charCodeAt(end - 1);
    if (c >= 0xd800 && c <= 0xdbff) end++;
  }
  return { startNode: a.node, start: a.offset, endNode: b.node, end, quoted: a.seg.quoted || b.seg.quoted };
}
