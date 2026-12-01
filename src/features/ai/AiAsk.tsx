// AI-7: ask your inbox (⇧A, or the palette). A question is answered from mail
// found by local search, with links to the source threads.
//
//   type      → local search only: the matching conversations and the exact
//               request are shown as you type (nothing leaves the machine)
//   ↵         → sends that request to the AI provider (if the preview is out of
//               date, ↵ first refreshes it; a second ↵ sends)
//   × on a source drops it from the request before sending
//   [n] / ⌘1–9 open a source conversation; Esc stops a running answer, then closes
//
// The last question and answer stay for the session, so ⇧A brings them back.

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, type AccountSummary, type AiPreview, type AiSource, type AiUsage } from "../../lib/api";
import { accountColor } from "../../lib/format";
import { formatRelative } from "../../lib/time";
import { useCommand } from "../../app/keyboard";
import { answerForClipboard, askError, citedSources, lastAsk, parseAnswer, previewKey, rememberAsk, withoutSource } from "./ask";
import type { AiErrorView } from "./errors";
import { aiBus } from "./store";
import type { AiRun } from "./stream";
import { AiErrorCard, ContextSent, IconCopy, IconQuill, shortModel, usageLabel, useProviderLabel } from "./ui";
import "./ai.css";

type Phase = "prompt" | "streaming" | "done" | "error";

interface Props {
  accounts: AccountSummary[];
  onClose: () => void;
  /** Open a source conversation in the app (the panel closes; ⇧A brings it back). */
  onOpenThread: (threadId: string) => void;
}

export function AiAsk({ accounts, onClose, onOpenThread }: Props) {
  const svc = useProviderLabel();
  const saved = useRef(lastAsk()).current;
  const [question, setQuestion] = useState(saved?.question ?? "");
  const [pinned, setPinned] = useState<string[] | null>(saved?.pinned ?? null);
  const [preview, setPreview] = useState<AiPreview | null>(null);
  const [previewFor, setPreviewFor] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewErr, setPreviewErr] = useState<AiErrorView | null>(null);
  const [phase, setPhase] = useState<Phase>(saved?.answer ? "done" : "prompt");
  const [sent, setSent] = useState<AiPreview | null>(saved?.sent ?? null);
  const [answer, setAnswer] = useState(saved?.answer ?? "");
  const [usage, setUsage] = useState<AiUsage | null>(saved?.usage ?? null);
  const [stopped, setStopped] = useState(saved?.stopped ?? false);
  const [err, setErr] = useState<AiErrorView | null>(null);
  const [copied, setCopied] = useState(false);
  const run = useRef<AiRun | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const fetchNow = useRef<() => void>(() => {});
  const live = useRef({ question, pinned, sent, answer, usage, stopped, phase });
  live.current = { question, pinned, sent, answer, usage, stopped, phase };

  const key = previewKey(question, pinned);
  const current = !!preview && previewFor === key;

  useLayoutEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  // Keep the session on close; a running answer is stopped.
  useEffect(
    () => () => {
      const l = live.current;
      if (run.current) {
        run.current.cancel();
        run.current = null;
      }
      const hasAnswer = (l.phase === "done" || l.phase === "streaming") && !!l.answer;
      rememberAsk({ question: l.question, pinned: l.pinned, sent: hasAnswer ? l.sent : null, answer: hasAnswer ? l.answer : "", usage: l.usage, stopped: l.stopped || l.phase === "streaming" });
    },
    [],
  );

  // Local search + the exact request, refreshed as the question changes (PRD §7.5).
  useEffect(() => {
    if (phase !== "prompt") return;
    const q = question.trim();
    if (!q) {
      setPreview(null);
      setPreviewErr(null);
      setPreviewLoading(false);
      return;
    }
    let alive = true;
    const k = previewKey(question, pinned);
    const go = () => {
      clearTimeout(t);
      setPreviewLoading(true);
      api.aiPreview({ action: "ask", question: q, threadIds: pinned }).then(
        (p) => {
          if (!alive) return;
          setPreview(p);
          setPreviewFor(k);
          setPreviewErr(null);
          setPreviewLoading(false);
        },
        (e) => {
          if (!alive) return;
          setPreview(null);
          setPreviewFor(null);
          setPreviewLoading(false);
          setPreviewErr(askError(String(e?.code ?? ""), String(e?.message ?? "")));
        },
      );
    };
    const t = setTimeout(go, 280);
    fetchNow.current = go;
    return () => {
      alive = false;
      clearTimeout(t);
      fetchNow.current = () => {};
    };
  }, [phase, question, pinned]);

  const send = () => {
    if (!preview || !current || !preview.sources?.length) return;
    const ids = preview.sources.map((s) => s.threadId);
    run.current?.cancel();
    setAnswer("");
    setUsage(null);
    setStopped(false);
    setErr(null);
    setSent(preview);
    setPhase("streaming");
    // The previewed model too: what is sent is exactly what was shown (PRD §7.5).
    const model = preview.model;
    run.current = aiBus.run(() => api.aiAsk({ question: question.trim(), threadIds: ids, model }), {
      onPreview: setSent,
      onChunk: (text) => setAnswer(text),
      onDone: (text, u) => {
        run.current = null;
        setAnswer(text);
        setUsage(u);
        setPhase("done");
      },
      onError: (e) => {
        run.current = null;
        const v = askError(e.code, e.message);
        if (!v) return; // cancelled: stop() already settled the state
        setErr(v);
        setPhase("error");
      },
    });
  };

  const stop = () => {
    run.current?.cancel();
    run.current = null;
    setStopped(true);
    setPhase(live.current.answer ? "done" : "prompt");
  };

  const edit = (text: string) => {
    setQuestion(text);
    if (phase !== "prompt" && phase !== "streaming") {
      setPhase("prompt");
      setAnswer("");
      setErr(null);
    }
    setPinned(null);
  };

  // Sources on screen: the sent request's once there is an answer, else the preview's.
  const showingAnswer = phase === "streaming" || phase === "done" || (phase === "error" && !!answer);
  const sources: AiSource[] = (showingAnswer ? sent?.sources : preview?.sources) ?? [];
  const cited = showingAnswer ? citedSources(answer, sources.length) : [];

  const open = (n: number) => {
    const s = sources.find((x) => x.n === n);
    if (s) onOpenThread(s.threadId);
  };

  const remove = (threadId: string) => {
    const ids = withoutSource(preview, pinned, threadId);
    setPinned(ids);
    if (!ids.length) {
      setPreview(null);
      setPreviewErr({ title: "No conversations left", detail: "Edit the question to search again.", next: null });
    }
    inputRef.current?.focus();
  };

  useCommand("nav.back", () => {
    if (phase === "streaming") stop();
    else onClose();
    return true;
  });

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.metaKey && /^[1-9]$/.test(e.key)) {
      e.preventDefault();
      open(Number(e.key));
      return;
    }
    if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    if (phase === "streaming" || !question.trim()) return;
    if (phase === "error" && err?.next === "retry") return void (current ? send() : setPhase("prompt"));
    if (phase !== "prompt") {
      // Asking the same question again: back to the preview first.
      setPhase("prompt");
      setAnswer("");
      return;
    }
    if (current) send();
    else fetchNow.current();
  };

  const copy = () => {
    void navigator.clipboard?.writeText(answerForClipboard(answer, sources)).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    });
  };

  const color = (id: string) => accountColor(accounts.find((a) => a.id === id)?.color);
  const now = new Date();
  const blocks = parseAnswer(answer, sources.length);
  const canSend = phase === "prompt" && current && !!preview?.sources?.length;

  return (
    <div className="modal-scrim palette-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`ai-ask ai-ask--${phase}`} role="dialog" aria-label="Ask your inbox">
        <div className="ai-ask-q">
          <IconQuill size={16} className="ai-ask-mark" />
          <input
            ref={inputRef}
            className="ai-ask-input"
            value={question}
            placeholder="Ask your inbox — “when is the offsite?”, “what did legal say about the renewal?”"
            aria-label="Question"
            spellCheck={false}
            // The question can't drift from the answer being written for it (Esc stops first).
            readOnly={phase === "streaming"}
            onChange={(e) => edit(e.target.value)}
            onKeyDown={onKeyDown}
          />
          {phase === "streaming" ? (
            <button className="ai-btn" onClick={stop} title="Stop (Esc)">
              Stop <kbd>Esc</kbd>
            </button>
          ) : (
            <button
              className="ai-btn ai-btn--go"
              disabled={phase === "prompt" ? !canSend : !question.trim()}
              onClick={() => (phase === "prompt" ? send() : edit(question))}
              title={phase === "prompt" ? `Send the question and the conversations below to ${svc}` : "Ask again"}
            >
              {phase === "prompt" ? "Ask" : "Ask again"} <kbd>↵</kbd>
            </button>
          )}
        </div>

        {showingAnswer && (
          <section className="ai-ask-answer selectable" aria-live="polite" aria-busy={phase === "streaming"}>
            {!answer ? (
              <div className="ai-sum-skel" aria-hidden="true">
                <span className="skel" style={{ width: "88%" }} />
                <span className="skel" style={{ width: "64%" }} />
              </div>
            ) : (
              <>
                {blocks.map((b, i) => {
                  const body = b.parts.map((p, j) =>
                    p.t === "text" ? (
                      <span key={j}>{p.s}</span>
                    ) : (
                      <button key={j} className="ai-cite" onClick={() => open(p.n)} title={`${sources[p.n - 1]?.subject ?? ""} — open (⌘${p.n})`} tabIndex={-1}>
                        {p.n}
                      </button>
                    ),
                  );
                  const caret = phase === "streaming" && i === blocks.length - 1 ? <span className="ai-caret" aria-hidden="true" /> : null;
                  return b.kind === "li" ? (
                    <div key={i} className="ai-ask-point">
                      {body}
                      {caret}
                    </div>
                  ) : (
                    <p key={i} className="ai-ask-lead">
                      {body}
                      {caret}
                    </p>
                  );
                })}
              </>
            )}
            {phase !== "streaming" && answer && (
              <div className="ai-ask-meta">
                {stopped && <span className="ai-ctx-part--warn">Stopped</span>}
                {sent && <span>{shortModel(sent.model)}</span>}
                {usage && <span title={`Tokens reported by ${svc}`}>{usageLabel(usage)}</span>}
                <span className="ai-spacer" />
                <button className="ai-icon" onClick={copy} title={copied ? "Copied" : "Copy the answer with its sources"} aria-label="Copy answer">
                  {copied ? <span className="ai-copied">Copied</span> : <IconCopy />}
                </button>
              </div>
            )}
          </section>
        )}

        {phase === "error" && err && <AiErrorCard err={err} onRetry={current ? send : undefined} compact />}

        {phase === "prompt" && previewErr && !previewLoading &&
          (previewErr.next ? (
            <AiErrorCard err={previewErr} onRetry={() => fetchNow.current()} compact />
          ) : (
            <div className="ai-ask-empty" role="status">
              <strong>{previewErr.title}</strong>
              <span>{previewErr.detail}</span>
            </div>
          ))}

        {phase === "prompt" && !question.trim() && (
          <div className="ai-ask-hint">
            Peregrine searches your mail on this Mac, shows you which conversations it found, and sends them with your
            question to {svc} only when you press <kbd>↵</kbd>.
          </div>
        )}

        {sources.length > 0 && !(phase === "prompt" && previewErr) && (
          <ol className={`ai-ask-sources${phase === "prompt" && !current ? " is-stale" : ""}`} aria-label="Sources">
            {sources.map((s) => (
              <li key={s.threadId} className={`ai-src${showingAnswer && answer && !cited.includes(s.n) ? " is-uncited" : ""}`}>
                <button className="ai-src-open" onClick={() => open(s.n)} title={`Open this conversation (⌘${s.n})`} tabIndex={-1}>
                  <span className="ai-src-n">{s.n}</span>
                  <span className="ai-src-dot" style={{ background: color(s.accountId) }} aria-hidden="true" />
                  <span className="ai-src-subject">{s.subject}</span>
                  <span className="ai-src-meta">
                    {s.from}
                    {s.date > 0 && ` · ${formatRelative(s.date, now)}`}
                    {s.messages > 1 && ` · ${s.messages} messages`}
                    {s.truncated && <span className="ai-ctx-part--warn"> · trimmed</span>}
                  </span>
                </button>
                {phase === "prompt" && (
                  <button className="ai-src-x" onClick={() => remove(s.threadId)} title="Don’t send this conversation" aria-label={`Remove ${s.subject}`} tabIndex={-1}>
                    ×
                  </button>
                )}
              </li>
            ))}
          </ol>
        )}

        {phase === "prompt" && preview?.searchQueries?.length && current ? (
          <div className="ai-ask-searched" title="Local searches run on this Mac (nothing is sent)">
            Searched {preview.searchQueries.map((q) => `“${q}”`).join(", ")}
          </div>
        ) : null}

        {(phase === "prompt" ? question.trim() && !previewErr : !!sent) && (
          <ContextSent preview={phase === "prompt" ? (current ? preview : null) : sent} loading={phase === "prompt" && (previewLoading || !current)} sent={phase !== "prompt"} />
        )}

        <div className="ai-ask-foot">
          {phase === "prompt" && (canSend ? <><kbd>↵</kbd> send to {svc}</> : <><kbd>↵</kbd> find mail</>)}
          {phase === "streaming" && <><kbd>Esc</kbd> stop</>}
          {(phase === "done" || phase === "error") && <><kbd>↵</kbd> ask again</>}
          {sources.length > 0 && (
            <>
              {" · "}
              <kbd>⌘</kbd>
              <kbd>1</kbd>–<kbd>{Math.min(9, sources.length)}</kbd> open a source
            </>
          )}
          <span className="ai-spacer" />
          <kbd>Esc</kbd> {phase === "streaming" ? "stop" : "close"}
        </div>
      </div>
    </div>
  );
}
