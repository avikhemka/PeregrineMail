// AI-7: ask your inbox (⇧A, or the palette). A question is answered from mail
// found by local search, with links to the source threads.
//
//   ↵         → searches this Mac's mail and sends the best matches with the
//               question; the answer streams in with its sources below
//   [n] / ⌘1–9 open a source conversation; Esc stops a running answer, then closes
//
// The last question and answer stay for the session, so ⇧A brings them back.

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, type AccountSummary, type AiSource } from "../../lib/api";
import { accountColor } from "../../lib/format";
import { formatRelative } from "../../lib/time";
import { useCommand } from "../../app/keyboard";
import { isImeKey } from "../../lib/keys";
import { answerForClipboard, askError, citedSources, lastAsk, parseAnswer, rememberAsk, sessionOnClose } from "./ask";
import type { AiErrorView } from "./errors";
import { aiBus } from "./store";
import type { AiRun } from "./stream";
import { AiErrorCard, IconCopy, IconQuill } from "./ui";
import "./ai.css";

type Phase = "prompt" | "streaming" | "done" | "error";

interface Props {
  accounts: AccountSummary[];
  onClose: () => void;
  /** Open a source conversation in the app (the panel closes; ⇧A brings it back). */
  onOpenThread: (threadId: string) => void;
}

export function AiAsk({ accounts, onClose, onOpenThread }: Props) {
  const saved = useRef(lastAsk()).current;
  const [question, setQuestion] = useState(saved?.question ?? "");
  /** The question the shown answer was written for (the input can be edited after). */
  const [askedQ, setAskedQ] = useState(saved?.answer ? saved.question : "");
  const [phase, setPhase] = useState<Phase>(saved?.answer ? "done" : "prompt");
  const [sources, setSources] = useState<AiSource[]>(saved?.sources ?? []);
  const [answer, setAnswer] = useState(saved?.answer ?? "");
  const [stopped, setStopped] = useState(saved?.stopped ?? false);
  const [err, setErr] = useState<AiErrorView | null>(null);
  const [copied, setCopied] = useState(false);
  const run = useRef<AiRun | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const live = useRef({ question, asked: askedQ, sources, answer, stopped, phase });
  live.current = { question, asked: askedQ, sources, answer, stopped, phase };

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
      rememberAsk(sessionOnClose(l));
    },
    [],
  );

  const send = () => {
    const q = question.trim();
    if (!q) return;
    run.current?.cancel();
    setAskedQ(q);
    setAnswer("");
    setSources([]);
    setStopped(false);
    setErr(null);
    setPhase("streaming");
    run.current = aiBus.run(() => api.aiAsk({ question: q }), {
      onStarted: (s) => setSources(s.sources ?? []),
      onChunk: (text) => setAnswer(text),
      onDone: (text) => {
        run.current = null;
        setAnswer(text);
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
    if (phase === "error") {
      setPhase("prompt");
      setErr(null);
    }
  };

  const showingAnswer = phase === "streaming" || phase === "done" || (phase === "error" && !!answer);
  const cited = showingAnswer ? citedSources(answer, sources.length) : [];

  const open = (n: number) => {
    const s = sources.find((x) => x.n === n);
    if (s) onOpenThread(s.threadId);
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
    if (e.key !== "Enter" || e.shiftKey || isImeKey(e.nativeEvent)) return;
    e.preventDefault();
    if (phase === "streaming" || !question.trim()) return;
    send();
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
  const asked = phase !== "prompt";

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
            <button className="ai-btn" onClick={stop} data-tip="Stop" data-keys="escape">
              Stop <kbd>Esc</kbd>
            </button>
          ) : (
            <button className="ai-btn ai-btn--go" disabled={!question.trim()} onClick={send} data-tip={asked ? "Ask again" : "Ask"} data-keys="enter">
              {asked ? "Ask again" : "Ask"} <kbd>↵</kbd>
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
                      <button key={j} className="ai-cite" onClick={() => open(p.n)} data-tip={`${sources[p.n - 1]?.subject ?? ""} — open`} data-keys={`mod+${p.n}`} tabIndex={-1}>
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
                {stopped && <span className="ai-warn">Stopped</span>}
                <span className="ai-spacer" />
                <button className="ai-icon" onClick={copy} data-tip={copied ? "Copied" : "Copy the answer with its sources"} aria-label="Copy answer">
                  {copied ? <span className="ai-copied">Copied</span> : <IconCopy />}
                </button>
              </div>
            )}
          </section>
        )}

        {phase === "error" && err &&
          (err.next ? (
            <AiErrorCard err={err} onRetry={send} compact />
          ) : (
            <div className="ai-ask-empty" role="status">
              <strong>{err.title}</strong>
              <span>{err.detail}</span>
            </div>
          ))}

        {phase === "prompt" && !question.trim() && (
          <div className="ai-ask-hint">Peregrine finds the conversations on this Mac that answer your question, and cites them.</div>
        )}

        {showingAnswer && sources.length > 0 && (
          <ol className="ai-ask-sources" aria-label="Sources">
            {sources.map((s) => (
              <li key={s.threadId} className={`ai-src${answer && !cited.includes(s.n) ? " is-uncited" : ""}`}>
                <button className="ai-src-open" onClick={() => open(s.n)} data-tip="Open this conversation" data-keys={`mod+${s.n}`} tabIndex={-1}>
                  <span className="ai-src-n">{s.n}</span>
                  <span className="ai-src-dot" style={{ background: color(s.accountId) }} aria-hidden="true" />
                  <span className="ai-src-subject">{s.subject}</span>
                  <span className="ai-src-meta">
                    {s.from}
                    {s.date > 0 && ` · ${formatRelative(s.date, now)}`}
                    {s.messages > 1 && ` · ${s.messages} messages`}
                  </span>
                </button>
              </li>
            ))}
          </ol>
        )}

        <div className="ai-ask-foot">
          {phase === "streaming" ? (
            <>
              <kbd>Esc</kbd> stop
            </>
          ) : (
            <>
              <kbd>↵</kbd> {asked ? "ask again" : "ask"}
            </>
          )}
          {showingAnswer && sources.length > 0 && (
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
