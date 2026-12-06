// AI-4: summary card above the thread. Summaries are kept (owner request, 4 Dec 2026: "the
// moment I leave the email, it's gone … I'm using twice the amount of tokens"): the app DB
// holds the newest one made by hand (any provider or model: the model is metadata), else the
// automatic one-line summary (AI-8), and the card shows it as soon as the conversation opens,
// with no request. One written before newer mail is marked "Before the latest N messages ·
// Update"; only the user's Update, ⇧S on it, or ↻ "Summarise again" asks the model again.
// ⇧S on a conversation whose summary is current shows and focuses it, never re-asks.
// A card that opened by itself leaves Esc to the conversation; once the user summons it
// (⇧S, Update, ↻) Esc closes it first, as before.
// The stored summary is read with the thread detail (openExtras.ts), so the card is there on
// the first frame. A summary being written keeps going when the conversation closes
// (summaryRuns.ts): it is stored once finished, and the card re-attaches when it opens again.

import { ledger } from "../delight/ledger";
import { localDay } from "../delight/api";
import { useEffect, useRef, useState } from "react";
import { api, type AiCachedSummary, type AiSummaryAction, type ThreadDetail } from "../../lib/api";
import { useCommand } from "../../app/keyboard";
import { useSettings } from "../settings/store";
import { displayKeys, keymap } from "../../lib/keys";
import type { AiErrorView } from "./errors";
import { accountEnabled, activeProvider, jobModel } from "./settingsForm";
import { markSummaryCard, summaryTakesEsc } from "./escOrder";
import { summaryCache, useAiStatus, type CachedSummary } from "./store";
import { dropSummary, startSummary, summaryRunOf, useSummaryRuns } from "./summaryRuns";
import { cachedFrom } from "./openExtras";
import { ACTION_WORD, actionLine, splitAction } from "./summaryAction";
import { AiErrorCard, IconCopy, IconQuill, IconRefresh } from "./ui";
import { ChipRow } from "../chips/ChipRow";
import { chipEntry, requestChips, rowState } from "../chips/chipsStore";
import "./ai.css";
import "./translate.css";

type Done = {
  k: "done";
  text: string;
  messageCount: number;
  cached: boolean;
  current: boolean;
  auto: boolean;
  model: string;
  /** Messages that arrived since (the backend's count; else from the counts). */
  newer?: number;
  /** Written in another language than the Summary language setting. */
  otherLanguage?: boolean;
  /** "Action for you" (null: a summary stored before it, or the model left it out). */
  action?: AiSummaryAction | null;
};
type State =
  | { k: "hidden" }
  /** Looking up a stored summary (local, a few ms). */
  | { k: "checking" }
  | { k: "loading"; text: string }
  | Done
  | { k: "error"; err: AiErrorView };

/** A stored summary as the card shows it, given the thread's current non-draft count. One
 *  made by hand is current while its count is the thread's; an automatic one stores the list
 *  row's count (drafts included), so the backend's `current` decides, for the count it saw. */
export function asDone(c: CachedSummary, count: number | null): Done {
  const same = count === null || (c.auto ? c.seenCount === undefined || c.seenCount === count : c.messageCount === count);
  const current = c.current && same;
  const newer = c.current && !same && count !== null ? Math.max(1, count - (c.seenCount ?? c.messageCount)) : c.newer;
  return { k: "done", text: c.text, messageCount: c.messageCount, cached: true, current, auto: c.auto, model: c.model, newer, otherLanguage: c.otherLanguage, action: c.action ?? null };
}

/**
 * The stored summary of a thread: the in-memory front cache first, then the app DB (the
 * newest summary made by hand, by any provider or model, else the automatic one-line
 * summary; also one written before newer messages, marked not current). Local only — never
 * sends anything. A failed lookup is "none".
 */
export async function findCachedSummary(
  threadId: string,
  deps: { memory: Map<string, CachedSummary>; load: (threadId: string) => Promise<AiCachedSummary | null> } = { memory: summaryCache, load: api.aiCachedSummary },
): Promise<CachedSummary | null> {
  const m = deps.memory.get(threadId);
  if (m) return m;
  try {
    const c = await deps.load(threadId);
    if (!c) return null;
    const v: CachedSummary = { ...cachedFrom(c, 0), seenCount: undefined };
    deps.memory.set(threadId, v);
    return v;
  } catch {
    return null;
  }
}

/** Overview sentence + "- " lines. */
export function parseSummary(text: string): { lead: string; points: string[] } {
  const lines = text.split(/\n+/).map((l) => l.trim()).filter(Boolean);
  const points: string[] = [];
  const lead: string[] = [];
  for (const l of lines) {
    const m = l.match(/^[-•*]\s+(.*)$/);
    if (m) points.push(m[1]);
    else if (!points.length) lead.push(l);
    else points[points.length - 1] += ` ${l}`;
  }
  return { lead: lead.join(" "), points };
}

/** The summary's "Action for you" footer: the label, a badge (Yes accent, Waiting on you amber,
 *  None muted) and the detail. */
export function ActionRow({ action, stale = false }: { action: AiSummaryAction; stale?: boolean }) {
  return (
    <div className={`ai-sum-action ai-sum-action--${action.action}${stale ? " ai-sum-action--stale" : ""}`} data-action={action.action} data-stale={stale || undefined}>
      <span className="ai-sum-action-label">Action for you</span>
      <span className={`ai-sum-badge ai-sum-badge--${action.action}`}>{ACTION_WORD[action.action]}</span>
      {action.detail && <span className="ai-sum-action-detail">{action.detail}</span>}
      {/* Stale: muted (the list row hides its marker by the same message-count rule). */}
      {stale && <span className="ai-sum-action-stale">as of before the latest message</span>}
    </div>
  );
}

/** `keysActive` false: a shell modal is open over the conversation, ⇧S must not start a summary
 *  behind it (the card itself stays as it is). */
export const SUMMARY_SHOWN_MS = 1500;
/** Today's counted summaries, kept across a relaunch (localStorage, today only, as short hashes:
 *  no thread id is stored). */
const SHOWN_KEY = "pg.summaryShown";
const SHOWN_MAX = 2000;
let shown: { day: string; h: Set<number> } | null = null;
function shownToday(day: string): Set<number> {
  if (shown?.day === day) return shown.h;
  let h = new Set<number>();
  try {
    const v = JSON.parse(localStorage.getItem(SHOWN_KEY) ?? "null") as { day?: string; h?: number[] } | null;
    if (v?.day === day && Array.isArray(v.h)) h = new Set(v.h);
  } catch {
    /* none kept */
  }
  shown = { day, h };
  return h;
}
function hash(s: string): number {
  let x = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) x = Math.imul(x ^ s.charCodeAt(i), 0x01000193);
  return x >>> 0;
}
/** Count a summary seen (once per thread per local day, a relaunch included). */
export function noteSummaryShown(threadId: string, messages: number): boolean {
  const day = localDay();
  const set = shownToday(day);
  const k = hash(threadId);
  if (set.has(k)) return false;
  if (set.size < SHOWN_MAX) set.add(k);
  try {
    localStorage.setItem(SHOWN_KEY, JSON.stringify({ day, h: [...set] }));
  } catch {
    /* counted for this run only */
  }
  ledger.recordAuto("summary_shown", "thread", 1);
  ledger.recordAuto("summary_msgs", "thread", messages);
  return true;
}

export function AiSummary({ threadId, detail, keysActive = true }: { threadId: string; detail: ThreadDetail | undefined; keysActive?: boolean }) {
  const status = useAiStatus();
  const { values } = useSettings();
  useSummaryRuns();
  const usable = !!detail && accountEnabled(status, detail.accountId);
  const count = detail ? detail.messages.filter((m) => !m.draft).length : 0;
  // A stored summary (read with the detail, or kept from earlier) shows on the first frame.
  const [base, setSt] = useState<State>(() => {
    const m = summaryCache.get(threadId);
    return m ? asDone(m, detail ? count : null) : { k: "hidden" };
  });
  const r = summaryRunOf(threadId);
  /** False when this card opened on a summary that had already finished (asked for before the
   *  conversation was left): it shows as written earlier, like a stored one. */
  const fresh = useRef(r?.status !== "done");
  /** A summary asked for here or before the conversation was left (still writing, or done). */
  const st: State =
    base.k === "checking"
      ? base
      : r?.status === "loading"
        ? { k: "loading", text: r.text }
        : r?.status === "error" && r.err
          ? { k: "error", err: r.err }
          : r?.status === "done"
            ? { k: "done", text: r.text, messageCount: r.messageCount, cached: !fresh.current, current: true, auto: false, model: r.model, action: r.action ?? null }
            : base;
  /** The user asked for the card (⇧S, Update, ↻): Esc closes it before the conversation. */
  const [summoned, setSummoned] = useState(() => r?.status === "loading");
  const [flash, setFlash] = useState(false);
  const [copied, setCopied] = useState(false);
  const lookup = useRef(0);
  const card = useRef<HTMLElement | null>(null);
  const prov = activeProvider(status);

  // Show a stored summary when the conversation opens, when it was not read with the detail
  // (it took longer than the wait): local lookup, no request, no spend. Safe to run twice
  // (StrictMode): each run checks its own generation.
  useEffect(() => {
    if (!usable) return;
    const gen = ++lookup.current;
    void findCachedSummary(threadId).then((c) => {
      if (gen !== lookup.current || !c) return; // summoned, dismissed or unmounted meanwhile
      setSt((s) => (s.k === "hidden" ? asDone(c, count) : s));
    });
    return () => {
      lookup.current++;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [usable, threadId]);

  /** Answer chips ride on the summary's trigger (docs/answer-chips.md §5.1): ⇧S, ↻, Update. */
  const chipsOn = status?.chips?.enabled === true;
  const askChips = (reason: "summary" | "manual") => {
    if (detail) requestChips(threadId, detail.accountId, reason, chipsOn);
  };
  const request = () => {
    lookup.current++;
    fresh.current = true;
    setSummoned(true);
    setSt({ k: "hidden" });
    // Keeps going if the conversation is left: stored once finished (summaryRuns.ts).
    startSummary(threadId, count, { model: jobModel(status, prov, "summarize") ?? "", provider: prov });
    askChips("summary");
  };

  const focusCard = () => {
    setSummoned(true);
    setFlash(true);
    setTimeout(() => setFlash(false), 700);
    card.current?.scrollIntoView?.({ block: "nearest" });
  };

  const isCurrent = (s: State) => s.k === "done" && !s.auto && s.current && s.messageCount === count;

  const summon = () => {
    if (!usable) return false;
    if (st.k === "loading" || st.k === "checking") return true;
    // Current summary on screen: show it, never re-spend (chips only when there are none, or
    // they are older than the newest mail).
    if (isCurrent(st)) {
      focusCard();
      const cs = rowState(threadId, chipEntry(threadId));
      if (cs === "hidden" || cs === "stale" || cs === "error") askChips("manual");
      return true;
    }
    if (st.k !== "hidden") {
      request(); // older than the newest mail, the one-line automatic one, or an error
      return true;
    }
    setSt({ k: "checking" });
    setSummoned(true);
    const gen = ++lookup.current;
    void findCachedSummary(threadId).then((c) => {
      if (gen !== lookup.current) return; // dismissed, re-asked or unmounted meanwhile
      const d = c && asDone(c, count);
      if (d && isCurrent(d)) {
        setSt(d);
        const cs = rowState(threadId, chipEntry(threadId));
        if (cs === "hidden" || cs === "stale" || cs === "error") askChips("manual");
      } else request();
    });
    return true;
  };
  useCommand("ai.summarize", summon, usable && keysActive);

  const dismiss = () => {
    lookup.current++;
    dropSummary(threadId);
    setSummoned(false);
    setSt({ k: "hidden" });
    return true;
  };
  // Esc closes a card the user summoned before it closes the thread, and before a composer
  // unless focus is in it (src/features/ai/escOrder.ts: the rule holds whichever handler
  // registered last). A card that opened by itself with the conversation leaves Esc alone.
  const shown = usable && st.k !== "hidden"; // what renders (below)
  const takesEsc = shown && (summoned || st.k === "loading" || st.k === "checking" || st.k === "error");
  useEffect(() => (takesEsc ? markSummaryCard() : undefined), [takesEsc]);
  useCommand("nav.back", () => (summaryTakesEsc() ? dismiss() : false), takesEsc);

  // Insights (docs/insights.md §5.1): a summary on screen 1.5 s or more counts, once per thread
  // per day; a timer, never a key handler.
  const shownMsgs = usable && st.k === "done" ? st.messageCount : 0;
  useEffect(() => {
    if (!shownMsgs) return;
    const t = setTimeout(() => noteSummaryShown(threadId, shownMsgs), SUMMARY_SHOWN_MS);
    return () => clearTimeout(t);
  }, [threadId, shownMsgs]);

  if (!usable || st.k === "hidden") return null;

  const keys = displayKeys(keymap.keysFor("ai.summarize")[0] ?? "shift+s").join("");
  // The "Action for you" line is a footer row, never body text: held back while it streams in.
  const { body: text, action } =
    st.k === "loading" ? splitAction(st.text, true) : st.k === "done" ? { body: st.text, action: st.action ?? null } : { body: "", action: null };
  const { lead, points } = parseSummary(text);
  const stale = st.k === "done" && (!st.current || (!st.auto && st.messageCount !== count));
  const newer = st.k !== "done" ? 0 : !st.current && st.newer !== undefined ? st.newer : Math.max(0, count - st.messageCount);
  const otherLang = st.k === "done" && !!st.otherLanguage && newer === 0;
  const summaryLang = values["ai.summaryLanguage"] || "English";
  const auto = st.k === "done" && st.auto;

  const copy = () => {
    void navigator.clipboard?.writeText(action ? `${text}\n\n${actionLine(action)}` : text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    });
  };

  const cls = `ai-sum ai-sum--${st.k === "checking" ? "loading" : st.k}${auto ? " ai-sum--auto" : ""}${flash ? " ai-sum--flash" : ""}`;
  return (
    <section ref={card} className={cls} aria-label="Summary" aria-busy={st.k === "loading" || st.k === "checking"} data-stale={stale || undefined}>
      <header className="ai-sum-head">
        <IconQuill size={14} className="ai-sum-mark" />
        <span className="ai-sum-title">{auto ? "Automatic summary" : "Summary"}</span>
        <span className="ai-sum-meta">
          {st.k === "checking" && "Looking for an earlier summary…"}
          {st.k === "loading" && (text ? "Writing…" : "Reading the conversation…")}
          {st.k === "done" && !stale && !auto && (
            <span data-tip={st.cached ? `Written earlier${st.model ? ` by ${st.model}` : ""} and kept on this Mac` : undefined}>
              {st.messageCount} {st.messageCount === 1 ? "message" : "messages"}
              {st.cached && " · from earlier"}
            </span>
          )}
          {st.k === "done" && !stale && auto && <span data-tip="Written in the background (Automatic AI) and kept on this Mac">One line</span>}
        </span>
        {stale && (
          <button className="ai-sum-stale" onClick={request} data-tip={otherLang ? `Summarise again in ${summaryLang} (asks the model)` : "Summarise again with the newer messages (asks the model)"}>
            {otherLang ? `Not in ${summaryLang}` : `Before the latest ${newer <= 1 ? "message" : `${newer} messages`}`} · Update
          </button>
        )}
        <span className="ai-spacer" />
        {st.k === "done" && auto && !stale && (
          <button className="ai-sum-more" onClick={request} data-tip="Write a full summary (asks the model)">
            Full summary
          </button>
        )}
        {st.k === "done" && (
          <button className="ai-icon" onClick={copy} data-tip={copied ? "Copied" : "Copy summary"} aria-label="Copy summary">
            {copied ? <span className="ai-copied">Copied</span> : <IconCopy />}
          </button>
        )}
        {st.k !== "loading" && st.k !== "checking" && (
          <button className="ai-icon" onClick={request} data-tip="Summarise again (asks the model)" aria-label="Summarise again">
            <IconRefresh />
          </button>
        )}
        <button className="ai-x" onClick={dismiss} data-tip={`Dismiss · bring back with ${keys}`} data-keys={takesEsc ? "escape" : undefined} aria-label="Dismiss summary">
          {takesEsc ? <kbd>Esc</kbd> : <span aria-hidden="true">×</span>}
        </button>
      </header>

      {st.k === "error" ? (
        <AiErrorCard err={st.err} onRetry={request} compact />
      ) : (
        <div className="ai-sum-body selectable">
          {!text ? (
            <div className="ai-sum-skel" aria-hidden="true">
              <span className="skel" style={{ width: "94%" }} />
              <span className="skel" style={{ width: "72%" }} />
              <span className="skel" style={{ width: "58%" }} />
            </div>
          ) : (
            <>
              {lead && <p className="ai-sum-lead">{lead}{st.k === "loading" && !points.length && <span className="ai-caret" aria-hidden="true" />}</p>}
              {points.length > 0 && (
                <ul className="ai-sum-points">
                  {points.map((p, i) => (
                    <li key={i}>
                      {p}
                      {st.k === "loading" && !action && i === points.length - 1 && <span className="ai-caret" aria-hidden="true" />}
                    </li>
                  ))}
                </ul>
              )}
              {action && <ActionRow action={action} stale={stale} />}
            </>
          )}
          {detail && <ChipRow threadId={threadId} detail={detail} keysActive={keysActive} summaryStale={stale || (st.k === "done" && !st.auto)} />}
        </div>
      )}
    </section>
  );
}
