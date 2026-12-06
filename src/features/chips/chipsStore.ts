// Answer chips: what each conversation's chip row shows (docs/answer-chips.md §3.2, §13).
//
// Keyed by thread id. Seeded from the thread's extras (openExtras.ts: read with the detail, so
// the chips are on the first frame), replaced by `ai:chips` (a chips call landed, or a
// preparation finished), made stale by a newer message (the same message-count rule as the
// action row), and told when a composer holds a chip draft or keeps one. A plain module store
// (useSyncExternalStore), like the rest of the app's front state; nothing here sends anything.

import { useSyncExternalStore } from "react";
import { api, type AiChip, type AiChipHeadEvent, type AiChipNeed, type AiChipSet, type AiChipsEvent, type AiErrorEvent } from "../../lib/api";
import { describeAiError, type AiErrorView } from "../ai/errors";

/** §3.2: the row's state. */
export type ChipRowState = "hidden" | "loading" | "ready" | "lite" | "quiet" | "stale" | "local" | "error" | "question" | "combine" | "drafting" | "kept";

export interface ChipEntry {
  set: AiChipSet | null;
  /** The thread's non-draft message count when the set was stored (null: unknown). */
  seenCount: number | null;
  /** A chips call is out (⇧S / ↻ / Update). */
  loading: { requestId: string | null; since: number } | null;
  error: AiErrorView | null;
  /** Index of the highlighted chip (← / →; the preview line follows it). */
  highlight: number;
  /** The one question or the answer-each sheet, in place of the row. */
  view:
    | { kind: "row" }
    /** `need`: the question this pick asks (answer each: the kept value option's, §3.5). */
    | { kind: "question"; chipId: string; need?: AiChipNeed; answers?: { ask: string; option: string }[]; skipAsks?: string[] }
    | { kind: "combine"; chipId: string };
  /** A digit pressed while loading: picks that slot when the chips land (≤ 3 s). */
  pending: { digit: number; at: number } | null;
  /** He sent a reply from here (optimistic "You replied" until the extras say so). */
  replied: number | null;
  /** The thread's non-draft count last seen (a newer one from someone else ends "You replied"). */
  count: number | null;
  /** A reply from here is scheduled (Send later): its time, shown instead of "You replied". */
  scheduled: string | null;
  /** The chips call whose heads are painted while its reply streams (`ai:chip`, ai-speed §2.3),
   *  and the set shown before it (back on screen if the call fails). */
  streaming: { requestId: string; before: AiChipSet | null } | null;
}

const EMPTY: ChipEntry = { set: null, seenCount: null, loading: null, error: null, highlight: 0, view: { kind: "row" }, pending: null, replied: null, count: null, scheduled: null, streaming: null };

/** A digit pressed in `loading` picks when the chips land within this long. */
export const QUEUE_MS = 3000;

const entries = new Map<string, ChipEntry>();
const listeners = new Set<() => void>();
let version = 0;

function emit() {
  version++;
  for (const l of listeners) l();
}

export function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  ensureEvents();
  return () => listeners.delete(fn);
}

export function chipEntry(threadId: string): ChipEntry {
  return entries.get(threadId) ?? EMPTY;
}

export function patchEntry(threadId: string, p: Partial<ChipEntry> | ((e: ChipEntry) => Partial<ChipEntry>)): void {
  const cur = chipEntry(threadId);
  const next = { ...cur, ...(typeof p === "function" ? p(cur) : p) };
  entries.set(threadId, next);
  emit();
}

/** The extras' chip set (first frame). Never replaces a set while a question or sheet is open
 *  over the same version, nor one the store already holds for the same version (a kept draft id
 *  set here would be lost). */
export function seedChips(threadId: string, set: AiChipSet | null | undefined, nonDraft: number): void {
  const cur = entries.get(threadId);
  if (set === undefined) return;
  if (!set) {
    if (cur?.set && !cur.loading) entries.set(threadId, { ...cur, set: null, seenCount: null });
    else return;
    emit();
    return;
  }
  // "You replied" (optimistic) ends when the backend's current set says nothing of it: the
  // other side answered and new chips came for it.
  const replied = cur?.replied ?? null;
  const keepReplied = replied !== null && !(set.current && set.quiet === null && cur?.set?.version !== set.version);
  if (cur?.set && cur.set.version === set.version) {
    // Same plan: keep what the UI knows (highlight, a kept draft), take the backend's staleness.
    entries.set(threadId, {
      ...cur,
      set: { ...set, chips: set.chips.map((c) => ({ ...c, draftId: c.draftId ?? cur.set!.chips.find((x) => x.id === c.id)?.draftId ?? null })) },
      seenCount: set.current ? nonDraft : cur.seenCount,
      replied: keepReplied ? replied : null,
      scheduled: keepReplied ? cur.scheduled : null,
    });
  } else {
    const keepView = cur && cur.view.kind !== "row" && cur.set?.version === set.version;
    entries.set(threadId, {
      ...(cur ?? EMPTY),
      set,
      seenCount: set.current ? nonDraft : nonDraft - set.newerMessages,
      highlight: 0,
      view: keepView ? cur!.view : { kind: "row" },
      error: null,
      replied: keepReplied ? replied : null,
      scheduled: keepReplied ? (cur?.scheduled ?? null) : null,
    });
  }
  emit();
}

/** The thread's non-draft count changed (a delta): a set from fewer messages is stale, and a
 *  newer message that is not his own ends "You replied". `newestMine`: the newest non-draft
 *  message is his. */
export function noteCount(threadId: string, nonDraft: number, newestMine = false): void {
  const cur = entries.get(threadId);
  if (!cur) return;
  let next: ChipEntry = cur.count === nonDraft ? cur : { ...cur, count: nonDraft };
  let changed = false;
  if (cur.count !== null && nonDraft > cur.count && !newestMine && cur.replied !== null) {
    next = { ...next, replied: null, scheduled: null };
    changed = true;
  }
  if (next.set && next.seenCount !== null && next.set.current && nonDraft > next.seenCount) {
    // A question open on the old plan closes to the stale row (§18).
    next = { ...next, set: { ...next.set, current: false, newerMessages: nonDraft - next.seenCount }, view: { kind: "row" }, pending: null };
    changed = true;
  }
  if (next !== cur) entries.set(threadId, next);
  if (changed) emit();
}

export function startLoading(threadId: string, requestId: string | null): void {
  patchEntry(threadId, { loading: { requestId, since: Date.now() }, error: null, view: { kind: "row" } });
}

export function setRequestId(threadId: string, requestId: string): void {
  patchEntry(threadId, (e) => (e.loading ? { loading: { ...e.loading, requestId } } : {}));
}

export function failLoading(threadId: string, err: AiErrorView): void {
  // Heads painted from a call that then failed are not a set: the one before comes back.
  patchEntry(threadId, (e) => ({ loading: null, error: err, pending: null, streaming: null, ...(e.streaming ? { set: e.streaming.before } : {}) }));
}

/** `ai:chip`: the chips painted so far while the reply streams. Taken only while this call is
 *  the one loading; a painted chip keeps its slot (the backend never reorders them), so the
 *  highlight and digits stay put as more arrive. */
export function landHeads(e: AiChipHeadEvent, nonDraft?: number): void {
  const cur = chipEntry(e.threadId);
  if (!cur.loading || (cur.loading.requestId !== null && cur.loading.requestId !== e.requestId)) return;
  if (cur.view.kind !== "row" || !e.chips.chips.length) return;
  const count = nonDraft ?? cur.count;
  const streaming = cur.streaming?.requestId === e.requestId ? cur.streaming : { requestId: e.requestId, before: cur.set };
  entries.set(e.threadId, {
    ...cur,
    set: e.chips,
    seenCount: count ?? cur.seenCount,
    loading: { ...cur.loading, requestId: e.requestId },
    streaming,
    error: null,
    highlight: cur.streaming ? Math.min(cur.highlight, e.chips.chips.length - 1) : 0,
  });
  emit();
}

/** `ai:chips`: a chips call landed, or a preparation finished (same order, `prepared` set). A
 *  set the store already holds as stale stays stale (the event can be older than the newest
 *  message); `nonDraft` (else the count last seen) anchors staleness for event-borne sets. */
export function landChips(e: AiChipsEvent, nonDraft?: number): void {
  const cur = chipEntry(e.threadId);
  const same = cur.set?.version === e.chips.version;
  const staleHere = same && !!cur.set && !cur.set.current;
  const incoming = staleHere ? { ...e.chips, current: false, newerMessages: Math.max(cur.set!.newerMessages, e.chips.newerMessages) } : e.chips;
  const count = nonDraft ?? cur.count;
  const seen = incoming.current ? (count ?? cur.seenCount ?? null) : (cur.seenCount ?? (count !== null ? count - incoming.newerMessages : null));
  entries.set(e.threadId, {
    ...cur,
    set: same && cur.set ? { ...incoming, chips: keepSlots(cur.set.chips, incoming.chips).map((c) => ({ ...c, draftId: c.draftId ?? cur.set!.chips.find((x) => x.id === c.id)?.draftId ?? null })) } : incoming,
    seenCount: seen,
    loading: cur.loading && (e.requestId === null || cur.loading.requestId === null || cur.loading.requestId === e.requestId) ? null : cur.loading,
    streaming: cur.streaming && (e.requestId === null || cur.streaming.requestId === e.requestId) ? null : cur.streaming,
    error: null,
    highlight: same ? cur.highlight : 0,
    replied: same ? cur.replied : null,
  });
  emit();
}

/** The same plan again (a preparation finished, or the stored set re-sent in its ranked
 *  order): chips already on screen keep their digits, new ones follow (ai-speed §2.3; the ranked
 *  order shows from the next open). */
export function keepSlots(shown: AiChip[], incoming: AiChip[]): AiChip[] {
  const byId = new Map(incoming.map((c) => [c.id, c]));
  const kept = shown.map((c) => byId.get(c.id)).filter((c): c is AiChip => !!c);
  if (kept.length === 0) return incoming;
  return [...kept, ...incoming.filter((c) => !shown.some((x) => x.id === c.id))];
}

export function setHighlight(threadId: string, i: number): void {
  patchEntry(threadId, { highlight: i });
}

export function setView(threadId: string, view: ChipEntry["view"]): void {
  patchEntry(threadId, { view });
}

export function queueDigit(threadId: string, digit: number): void {
  patchEntry(threadId, { pending: { digit, at: Date.now() } });
}

export function clearPending(threadId: string): void {
  const cur = entries.get(threadId);
  if (cur?.pending) patchEntry(threadId, { pending: null });
}

/** A chip's composer draft was kept (Esc) or dropped (null). */
export function keepDraft(threadId: string, chipId: string, draftId: string | null): void {
  patchEntry(threadId, (e) => (e.set ? { set: { ...e.set, chips: e.set.chips.map((c) => (c.id === chipId ? { ...c, draftId } : c)) } } : {}));
}

/** ⌘↵ handed a reply to the send queue (`scheduledFor`: Send later, its time label). */
export function markReplied(threadId: string, scheduledFor: string | null = null): void {
  if (!entries.has(threadId)) return;
  patchEntry(threadId, { replied: Math.floor(Date.now() / 1000), scheduled: scheduledFor });
}

/** The send was undone (or it never went): the row is live again. */
export function clearReplied(threadId: string): void {
  const e = entries.get(threadId);
  if (e && (e.replied !== null || e.scheduled !== null)) patchEntry(threadId, { replied: null, scheduled: null });
}

/** The composer's chip draft is gone from it (whole-draft ⌘Z) or back: the row says so. */
export function setDraftingChip(chipId: string | null): void {
  if (!openComposer || openComposer.chipId === chipId) return;
  openComposer.chipId = chipId;
  emit();
}

// ── composers: one at a time; the chip row is inert while one is open ──

let openComposer: { threadId: string | null; chipId: string | null } | null = null;

/** A composer is on screen until the returned function runs (`chipId`: it holds a chip draft).
 *  Any composer opening drops a digit queued while chips were loading. */
export function markComposer(threadId: string | null, chipId: string | null): () => void {
  const mine = { threadId, chipId };
  openComposer = mine;
  for (const [id, e] of entries) if (e.pending) entries.set(id, { ...e, pending: null });
  emit();
  return () => {
    if (openComposer === mine) {
      openComposer = null;
      emit();
    }
  };
}

export function composerOpen(): boolean {
  return openComposer !== null;
}

/** The chip whose draft is open in a composer for this conversation. */
export function draftingChip(threadId: string): string | null {
  return openComposer?.threadId === threadId ? openComposer.chipId : null;
}

// ── derived ──

/** §3.2: the row's state from the entry. */
export function rowState(threadId: string, e: ChipEntry = chipEntry(threadId)): ChipRowState {
  if (e.view.kind === "question") return "question";
  if (e.view.kind === "combine") return "combine";
  if (e.set && draftingChip(threadId)) return "drafting";
  // Heads painted while the reply streams are a row he can pick from (ai-speed §2.3).
  if (e.loading && !(e.streaming && e.set?.chips.length)) return "loading";
  const set = e.set;
  if (e.error && (!set || !set.current)) return "error";
  if (!set) return "hidden";
  // A newer message than the plan: stale, even over "No reply needed" (never tell him to file
  // mail the row has not read); "You replied" stays while nothing newer came from the others.
  if (!set.current) return e.replied !== null ? "quiet" : "stale";
  if (set.quiet || e.replied !== null) return "quiet";
  if (!set.chips.length) return "hidden";
  if (set.source === "local") return "local";
  if (set.chips.some((c) => c.draftId)) return "kept";
  return set.source === "lite" ? "lite" : "ready";
}

/** Digits pick in these states (loading queues). */
export const PICKABLE: ReadonlySet<ChipRowState> = new Set(["ready", "lite", "local", "kept"]);
/** `0` works in every state but these. */
export const OTHER_OFF: ReadonlySet<ChipRowState> = new Set(["hidden", "drafting", "question", "combine"]);
/** ← / → move the highlight in these. */
export const MOVABLE: ReadonlySet<ChipRowState> = new Set(["ready", "lite", "local", "kept"]);

/** The chip marker (§3.1): `•` ready to insert, `?` asks first, `→` hand-off, `▸` answer each. */
export function chipMarker(c: AiChip, source: AiChipSet["source"]): "•" | "?" | "→" | "▸" | "" {
  if (c.combine) return "▸";
  if (c.needs) return "?";
  if (c.mode === "forward") return "→";
  if (c.prepared && source === "full" && preparedReady(c)) return "•";
  return "";
}

/** A prepared draft whose final check still has a high flag (other than a blank) is not ready. */
export function preparedReady(c: AiChip): boolean {
  return !!c.prepared && !c.prepared.verify.flags.some((f) => f.severity === "high" && f.kind !== "placeholder");
}

/** "Reply · Ravi", "Reply all · Ravi +2", "Forward · Sita". */
export function audience(c: AiChip): { text: string; wide: boolean } {
  const verb = c.mode === "forward" ? "Forward" : c.mode === "replyAll" ? "Reply all" : "Reply";
  const first = c.to[0] ?? c.cc[0];
  const name = first ? (first.name || first.email).split(/\s+/)[0] : "";
  const more = c.to.length + c.cc.length - (first ? 1 : 0);
  const all = [...c.to, ...c.cc];
  const wide = all.length > 10 || (c.mode === "replyAll" && all.some((p) => p.external) && all.length > 10);
  return { text: `${verb}${name ? ` · ${name}` : ""}${more > 0 ? ` +${more}` : ""}`, wide };
}

// ── events ──

let wired = false;
/** Chips calls in flight → their thread (ai:error routing). */
const inflight = new Map<string, string>();

export function trackRequest(requestId: string, threadId: string): void {
  inflight.set(requestId, threadId);
}

/** Subscribe to ai:chips and to ai:error for chips calls (once). */
function ensureEvents(): void {
  if (wired || typeof window === "undefined") return;
  wired = true;
  void api.onAiChips((e) => {
    if (e.requestId) inflight.delete(e.requestId);
    landChips(e);
  }).catch(() => {});
  void api.onAiChip((e) => landHeads(e)).catch(() => {});
  void api.onAiError((e: AiErrorEvent) => {
    const tid = inflight.get(e.requestId);
    if (!tid) return;
    inflight.delete(e.requestId);
    // Cancelled: heads painted from it are no set; the one before comes back.
    if (e.code === "cancelled") return patchEntry(tid, (x) => ({ loading: null, pending: null, streaming: null, ...(x.streaming?.requestId === e.requestId ? { set: x.streaming.before } : {}) }));
    failLoading(tid, chipsError(e.code, e.message));
  }).catch(() => {});
}

/** The row's error view (the AI error text for the code; a generic one when it has none). */
export function chipsError(code: string, message = ""): AiErrorView {
  return describeAiError(code, message) ?? { title: "Couldn’t suggest answers", detail: message, next: "retry", nextLabel: "Retry" };
}

export function useChipEntry(threadId: string): { entry: ChipEntry; state: ChipRowState; v: number } {
  const v = useSyncExternalStore(subscribe, () => version, () => version);
  const entry = chipEntry(threadId);
  return { entry, state: rowState(threadId, entry), v };
}

/** Tests: forget everything. */
export function resetChips(): void {
  entries.clear();
  inflight.clear();
  openComposer = null;
  emit();
}

// ── the chips call (⇧S / ↻ / Update; never anything else) ──

/** Ask for chips (the summary's trigger). Off unless the backend says chips are on. */
export function requestChips(threadId: string, accountId: string, reason: "summary" | "manual", enabled: boolean): void {
  if (!enabled) return;
  const cur = chipEntry(threadId);
  if (cur.loading) return;
  // ⇧S on a conversation whose full set is stored and current: it is already on screen, and
  // nothing is sent (ai-speed §6.3). ↻ / Update still ask again.
  if (reason === "summary" && cur.set?.current && cur.set.source === "full" && cur.set.chips.length > 0 && !cur.set.quiet) return;
  startLoading(threadId, null);
  api.aiChipsRequest({ accountId, threadId, reason }).then(
    (st) => {
      trackRequest(st.requestId, threadId);
      setRequestId(threadId, st.requestId);
    },
    (e: { code?: string; message?: string }) => {
      // Chips turned off since: nothing to show, nothing to say.
      if (e?.code === "chips-off") return patchEntry(threadId, { loading: null });
      failLoading(threadId, chipsError(String(e?.code ?? "internal"), String(e?.message ?? "")));
    },
  );
}

/** §6.7: no chips stored and the provider is out of reach (the backend decides): his own past
 *  replies to this sender. Local, never network; once per conversation open. */
export function loadLocalChips(threadId: string, nonDraft: number): void {
  const cur = chipEntry(threadId);
  if (cur.set || cur.loading) return;
  api.aiReplyLocal(threadId).then(
    (set) => {
      const now = chipEntry(threadId);
      if (set && !now.set && !now.loading) {
        entries.set(threadId, { ...now, set, seenCount: nonDraft, highlight: 0 });
        emit();
      }
    },
    () => {},
  );
}
