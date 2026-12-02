// Small shared pieces for the AI surfaces: the quill mark, the calm error
// card, the "Context sent" disclosure (PRD §7.5).

import { useState } from "react";
import type { AiPreview, AiUsage } from "../../lib/api";
import type { AiErrorView } from "./errors";
import { activeProvider, providerLabel } from "./settingsForm";
import { openAiSettings, peekAiStatus, useAiStatus } from "./store";

/** Name of the provider a request goes to: the preview's, else the active one. */
export function sendsTo(preview: AiPreview | null | undefined): string {
  return providerLabel(preview?.provider ?? activeProvider(peekAiStatus()));
}

/** The active provider's name, kept current (for labels like "send to …"). */
export function useProviderLabel(): string {
  return providerLabel(activeProvider(useAiStatus()));
}

type P = { size?: number; className?: string };

/** A falcon's flight feather: Peregrine's mark for "written by the model". */
export const IconQuill = ({ size = 14, className }: P) => (
  <svg className={className} width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M2.5 13.5 9 7" />
    <path d="M4.2 11.8c-.6-3.9 1.6-7.6 5.6-9.1l3.7-1.2-1.2 3.7c-1.5 4-5.2 6.2-9.1 5.6" />
    <path d="M6.6 9.4h3.1M8.2 7.3h2.9" />
  </svg>
);

export const IconRefresh = ({ size = 13 }: P) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M13 8a5 5 0 1 1-1.5-3.6" />
    <path d="M13 2.5v3h-3" />
  </svg>
);

export const IconCopy = ({ size = 13 }: P) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" aria-hidden="true">
    <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
    <path d="M10.5 5.5v-2a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2" />
  </svg>
);

export function AiErrorCard({ err, onRetry, onDismiss, compact }: { err: AiErrorView; onRetry?: () => void; onDismiss?: () => void; compact?: boolean }) {
  const act = () => {
    if (err.next === "retry") onRetry?.();
    else if (err.next === "settings") openAiSettings("key");
    else if (err.next === "model") openAiSettings("model");
  };
  return (
    <div className={`ai-err${compact ? " ai-err--compact" : ""}`} role="alert">
      <span className="ai-err-dot" aria-hidden="true" />
      <div className="ai-err-text">
        <strong>{err.title}</strong>
        <span>{err.detail}</span>
      </div>
      {err.next && (err.next !== "retry" || onRetry) && (
        <button className="ai-btn ai-btn--quiet" onClick={act} data-ai-next>
          {err.nextLabel}
          {err.next === "retry" && <kbd>↵</kbd>}
        </button>
      )}
      {onDismiss && (
        <button className="ai-x" onClick={onDismiss} title="Dismiss (Esc)" aria-label="Dismiss">
          <kbd>Esc</kbd>
        </button>
      )}
    </div>
  );
}

export function tokensLabel(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n);
}

export function usageLabel(u: AiUsage | null): string {
  if (!u) return "";
  const cost = u.cost != null ? (u.cost < 0.01 ? `<$0.01` : `$${u.cost.toFixed(2)}`) : "";
  return [`${tokensLabel(u.totalTokens)} tokens`, cost].filter(Boolean).join(" · ");
}

export function shortModel(id: string): string {
  const s = id.split("/").pop() ?? id;
  return s.replace(/:free$/, " (free)");
}

export interface ContextPart {
  text: string;
  title: string;
  warn?: boolean;
}

/** The "Context sent" parts (PRD §7.5), from the request preview whenever there is one. */
export function contextParts({
  preview,
  messages,
  thread,
  selectionWords,
  kind,
}: {
  preview: AiPreview | null;
  messages?: number | null;
  thread?: boolean;
  selectionWords?: number;
  /** "style": generating a writing-style profile (AI-6) from sent mail. */
  kind?: "style";
}): ContextPart[] {
  const parts: ContextPart[] = [];
  if (kind === "style") {
    const n = preview?.voiceSamples ?? 0;
    parts.push({ text: `${n} of your sent ${n === 1 ? "email" : "emails"}`, title: "Your most recent sent emails from this account, as plain text with quoted history and signatures removed; who they went to is not sent, but names inside the emails are" });
    return parts;
  }
  // AI-7 ask: the numbered conversations found by local search.
  if (preview?.sources?.length) {
    const n = preview.sources.length;
    const m = preview.threadMessages ?? 0;
    parts.push({ text: `${n} ${n === 1 ? "conversation" : "conversations"} · ${m} ${m === 1 ? "message" : "messages"}`, title: "The conversations listed above, as plain text with quoted history removed, and your question" });
    if (preview.sourcesLeftOut) parts.push({ text: `${preview.sourcesLeftOut} more ${preview.sourcesLeftOut === 1 ? "match" : "matches"} not sent`, title: "Only the best matches that fit the model’s context are sent; threads on accounts with AI off never are", warn: true });
    if (preview.truncated) parts.push({ text: "trimmed to fit", title: "Long conversations were cut, newest messages first, to fit the model’s context", warn: true });
    return parts;
  }
  // PRD §7.5: the line describes the request itself (ai_preview / the started request), not
  // what the client happens to have cached. `messages` is only a fallback for an older backend.
  const fromPreview = preview?.threadMessages;
  const count = fromPreview !== undefined ? fromPreview : messages != null ? Math.max(0, messages - (preview?.omittedMessages ?? 0)) : null;
  if (selectionWords !== undefined) parts.push({ text: `selected text only · ${selectionWords} ${selectionWords === 1 ? "word" : "words"}`, title: "Only the text you selected is sent — not the conversation" });
  else if (count != null && (count > 0 || fromPreview === undefined)) {
    const n = count;
    parts.push({ text: `${n} ${n === 1 ? "message" : "messages"} from this thread`, title: "The conversation as plain text, quoted history removed" });
    if (preview?.omittedMessages) parts.push({ text: `${preview.omittedMessages} older left out`, title: "Didn’t fit the model’s context; the newest messages win", warn: true });
    if (preview?.truncated && !preview.omittedMessages) parts.push({ text: "trimmed to fit", title: "A long message was cut with […] to fit the model’s context", warn: true });
  } else if (selectionWords === undefined && (preview || !thread))
    parts.push({ text: "your instruction only", title: "No conversation: only the instruction is sent" });
  else if (selectionWords === undefined) parts.push({ text: "this thread", title: "The conversation as plain text, quoted history removed" });
  if (preview?.styleProfile) parts.push({ text: "your writing style notes", title: "AI-6: the notes from Settings → AI → Your writing style" });
  if (preview?.voiceSamples) {
    const m = preview.voiceMatched ?? 0;
    parts.push({
      text: `${preview.voiceSamples} of your sent emails as style samples${m ? ` (${m} to these recipients)` : ""}`,
      title: "AI-6: your own sent emails, quoted text and signatures removed; ones to the same people first, then the same kind (reply or new), then the newest",
    });
  }
  return parts;
}

/**
 * PRD §7.5: what will be (or was) sent, in one line, expandable to the exact
 * messages. `messages` = conversation messages included (null when there's no thread).
 */
export function ContextSent({
  preview,
  loading,
  messages,
  thread,
  selectionWords,
  sent,
  kind,
}: {
  preview: AiPreview | null;
  kind?: "style";
  loading?: boolean;
  messages?: number | null;
  /** A thread is attached to the request (shown until the preview says how much of it). */
  thread?: boolean;
  selectionWords?: number;
  sent?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const parts = contextParts({ preview, messages, thread, selectionWords, kind });
  return (
    <div className={`ai-ctx${open ? " is-open" : ""}`}>
      <button
        className="ai-ctx-line"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        title={open ? "Hide the exact request" : `Show exactly what is sent to ${sendsTo(preview)}`}
        tabIndex={-1}
      >
        <span className="ai-ctx-label">{sent ? "Sent" : "Sends"} to {sendsTo(preview)}</span>
        {loading && !preview ? (
          <span className="ai-ctx-part ai-ctx-part--muted">working out the context…</span>
        ) : (
          <>
            {parts.map((p) => (
              <span key={p.text} className={`ai-ctx-part${p.warn ? " ai-ctx-part--warn" : ""}`} title={p.title}>
                {p.text}
              </span>
            ))}
            {preview && (
              <span className="ai-ctx-part ai-ctx-part--muted" title={`Model ${preview.model}; prompt estimated at ${preview.estimatedPromptTokens} tokens, reply up to ${preview.maxTokens}`}>
                ≈{tokensLabel(preview.estimatedPromptTokens)} tokens · {shortModel(preview.model)}
              </span>
            )}
          </>
        )}
        <span className="ai-ctx-chev" aria-hidden="true">{open ? "Hide" : "Show"}</span>
      </button>
      {open && preview && (
        <div className="ai-ctx-body scroll selectable" aria-label="Exact request">
          {preview.messages.map((m, i) => (
            <div key={i} className="ai-ctx-msg">
              <span className="ai-ctx-role">{m.role}</span>
              <pre>{m.content}</pre>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
