// AI-4: summary card above the thread, on ⇧S (or the palette). Streams in,
// dismissible (Esc or ×). Finished summaries are kept in the app DB (PRD §7.4 AI
// cache, per provider + model) and in memory: invoking it again — also after a
// restart — shows the stored summary at once, as long as no message arrived since;
// ↻ asks again.

import { useEffect, useRef, useState } from "react";
import { api, type AiCachedSummary, type AiPreview, type AiProvider, type AiUsage, type ThreadDetail } from "../../lib/api";
import { useCommand } from "../../app/keyboard";
import { displayKeys, keymap } from "../../lib/keys";
import { describeAiError, type AiErrorView } from "./errors";
import { accountEnabled, activeProvider, providerLabel } from "./settingsForm";
import { aiBus, summaryCache, summaryKey, useAiStatus, type CachedSummary } from "./store";
import type { AiRun } from "./stream";
import { AiErrorCard, ContextSent, IconCopy, IconQuill, IconRefresh, shortModel, usageLabel } from "./ui";
import "./ai.css";

type State =
  | { k: "hidden" }
  /** Looking up a stored summary (local, a few ms). */
  | { k: "checking" }
  | { k: "loading"; text: string }
  | { k: "done"; text: string; usage: AiUsage | null; model: string; messageCount: number; cached: boolean }
  | { k: "error"; err: AiErrorView };

/**
 * A stored summary for the active provider and model: the in-memory front cache first,
 * then the app DB (which only returns one written for the thread as it is now). The
 * in-memory entry is used only while the thread still has `messageCount` messages, so a
 * message that arrived during the session is not summarised from memory. Local only —
 * never sends anything. A failed lookup is "none".
 */
export async function findCachedSummary(
  threadId: string,
  provider: AiProvider,
  model: string | null,
  messageCount: number | null,
  deps: { memory: Map<string, CachedSummary>; load: (threadId: string) => Promise<AiCachedSummary | null> } = { memory: summaryCache, load: api.aiCachedSummary },
): Promise<CachedSummary | null> {
  if (model) {
    const k = summaryKey(provider, model, threadId);
    const m = deps.memory.get(k);
    if (m && (messageCount === null || m.messageCount === messageCount)) return m;
    if (m) deps.memory.delete(k); // the thread moved on
  }
  try {
    const c = await deps.load(threadId);
    if (!c) return null;
    const v: CachedSummary = { text: c.text, messageCount: c.messageCount, model: c.model, provider: c.provider, at: c.createdAt * 1000 };
    deps.memory.set(summaryKey(c.provider, c.model, threadId), v);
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

export function AiSummary({ threadId, detail }: { threadId: string; detail: ThreadDetail | undefined }) {
  const status = useAiStatus();
  const usable = !!detail && accountEnabled(status, detail.accountId);
  const [st, setSt] = useState<State>({ k: "hidden" });
  const [preview, setPreview] = useState<AiPreview | null>(null);
  const [copied, setCopied] = useState(false);
  const run = useRef<AiRun | null>(null);
  const lookup = useRef(0);
  const count = detail ? detail.messages.filter((m) => !m.draft).length : 0;
  const prov = activeProvider(status);

  useEffect(
    () => () => {
      lookup.current++;
      run.current?.cancel();
    },
    [],
  );

  const request = () => {
    lookup.current++;
    run.current?.cancel();
    setPreview(null);
    setSt({ k: "loading", text: "" });
    const messageCount = count;
    let sent: AiPreview | null = null;
    run.current = aiBus.run(() => api.aiSummarize({ threadId }), {
      onPreview: (p) => {
        sent = p;
        setPreview(p);
      },
      onChunk: (text) => setSt({ k: "loading", text }),
      onDone: (text, usage) => {
        run.current = null;
        const model = sent?.model ?? status?.defaultModel ?? "";
        const provider = sent?.provider ?? prov;
        summaryCache.set(summaryKey(provider, model, threadId), { text, messageCount, model, provider, at: Date.now() });
        setSt({ k: "done", text, usage, model, messageCount, cached: false });
      },
      onError: (e) => {
        run.current = null;
        const v = describeAiError(e.code, e.message);
        setSt(v ? { k: "error", err: v } : { k: "hidden" });
      },
    });
  };

  const summon = () => {
    if (!usable) return false;
    if (st.k === "loading" || st.k === "checking") return true;
    if (st.k !== "hidden") {
      request();
      return true;
    }
    setSt({ k: "checking" });
    const gen = ++lookup.current;
    void findCachedSummary(threadId, prov, status?.defaultModel ?? null, count).then((c) => {
      if (gen !== lookup.current) return; // dismissed, re-asked or unmounted meanwhile
      if (c) setSt({ k: "done", text: c.text, usage: null, model: c.model, messageCount: c.messageCount, cached: true });
      else request();
    });
    return true;
  };
  useCommand("ai.summarize", summon, usable);

  const dismiss = () => {
    // Esc inside the composer belongs to the composer.
    if (document.activeElement?.closest(".composer")) return false;
    lookup.current++;
    run.current?.cancel();
    run.current = null;
    setSt({ k: "hidden" });
    return true;
  };
  // Esc closes the card before it closes the thread.
  useCommand("nav.back", dismiss, st.k !== "hidden");

  if (!usable || st.k === "hidden") return null;

  const keys = displayKeys(keymap.keysFor("ai.summarize")[0] ?? "shift+s").join("");
  const text = st.k === "loading" || st.k === "done" ? st.text : "";
  const { lead, points } = parseSummary(text);
  const stale = st.k === "done" && st.messageCount !== count;

  const copy = () => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    });
  };

  return (
    <section className={`ai-sum ai-sum--${st.k === "checking" ? "loading" : st.k}`} aria-label="Summary" aria-busy={st.k === "loading" || st.k === "checking"}>
      <header className="ai-sum-head">
        <IconQuill size={14} className="ai-sum-mark" />
        <span className="ai-sum-title">Summary</span>
        <span className="ai-sum-meta">
          {st.k === "checking" && "Looking for an earlier summary…"}
          {st.k === "loading" && (text ? "Writing…" : "Reading the conversation…")}
          {st.k === "done" && (
            <span title={st.cached ? "Written earlier and kept on this Mac — nothing was sent" : usageLabel(st.usage) || undefined}>
              {st.messageCount} {st.messageCount === 1 ? "message" : "messages"}
              {st.model && ` · ${shortModel(st.model)}`}
              {st.cached && " · from earlier"}
            </span>
          )}
        </span>
        {stale && (
          <button className="ai-sum-stale" onClick={request} title="New messages arrived after this summary was written">
            New messages since — refresh
          </button>
        )}
        <span className="ai-spacer" />
        {st.k === "done" && (
          <button className="ai-icon" onClick={copy} title={copied ? "Copied" : "Copy summary"} aria-label="Copy summary">
            {copied ? <span className="ai-copied">Copied</span> : <IconCopy />}
          </button>
        )}
        {st.k !== "loading" && st.k !== "checking" && (
          <button className="ai-icon" onClick={request} title={`Summarise again (sends the thread to ${providerLabel(prov)})`} aria-label="Summarise again">
            <IconRefresh />
          </button>
        )}
        <button className="ai-x" onClick={dismiss} title={`Dismiss (Esc) · bring back with ${keys}`} aria-label="Dismiss summary">
          <kbd>Esc</kbd>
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
                      {st.k === "loading" && i === points.length - 1 && <span className="ai-caret" aria-hidden="true" />}
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      )}
      {st.k === "loading" && <ContextSent preview={preview} loading messages={count} sent />}
      {st.k === "done" && !st.cached && preview && <ContextSent preview={preview} messages={st.messageCount} sent />}
    </section>
  );
}
