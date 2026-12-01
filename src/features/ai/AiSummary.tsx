// AI-4: summary card above the thread, on ⇧S (or the palette). Streams in,
// dismissible (Esc or ×), cached per thread for the session: invoking it again
// shows the cached summary at once; ↻ asks again.

import { useEffect, useRef, useState } from "react";
import { api, type AiPreview, type AiUsage, type ThreadDetail } from "../../lib/api";
import { useCommand } from "../../app/keyboard";
import { displayKeys, keymap } from "../../lib/keys";
import { describeAiError, type AiErrorView } from "./errors";
import { accountEnabled } from "./settingsForm";
import { aiBus, summaryCache, useAiStatus } from "./store";
import type { AiRun } from "./stream";
import { AiErrorCard, ContextSent, IconCopy, IconQuill, IconRefresh, shortModel, usageLabel } from "./ui";
import "./ai.css";

type State =
  | { k: "hidden" }
  | { k: "loading"; text: string }
  | { k: "done"; text: string; usage: AiUsage | null; model: string; messageCount: number; cached: boolean }
  | { k: "error"; err: AiErrorView };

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
  const count = detail ? detail.messages.filter((m) => !m.draft).length : 0;

  useEffect(() => () => run.current?.cancel(), []);

  const request = () => {
    run.current?.cancel();
    setPreview(null);
    setSt({ k: "loading", text: "" });
    const messageCount = count;
    run.current = aiBus.run(() => api.aiSummarize({ threadId }), {
      onPreview: setPreview,
      onChunk: (text) => setSt({ k: "loading", text }),
      onDone: (text, usage) => {
        run.current = null;
        const model = status?.defaultModel ?? "";
        summaryCache.set(threadId, { text, messageCount, model, at: Date.now() });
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
    if (st.k === "loading") return true;
    const c = summaryCache.get(threadId);
    if (c && st.k === "hidden") setSt({ k: "done", text: c.text, usage: null, model: c.model, messageCount: c.messageCount, cached: true });
    else request();
    return true;
  };
  useCommand("ai.summarize", summon, usable);

  const dismiss = () => {
    // Esc inside the composer belongs to the composer.
    if (document.activeElement?.closest(".composer")) return false;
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
    <section className={`ai-sum ai-sum--${st.k}`} aria-label="Summary" aria-busy={st.k === "loading"}>
      <header className="ai-sum-head">
        <IconQuill size={14} className="ai-sum-mark" />
        <span className="ai-sum-title">Summary</span>
        <span className="ai-sum-meta">
          {st.k === "loading" && (text ? "Writing…" : "Reading the conversation…")}
          {st.k === "done" && (
            <span title={st.cached ? "Saved from earlier in this session — nothing was sent" : usageLabel(st.usage) || undefined}>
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
        {st.k !== "loading" && (
          <button className="ai-icon" onClick={request} title="Summarise again (sends the thread to OpenRouter)" aria-label="Summarise again">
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
