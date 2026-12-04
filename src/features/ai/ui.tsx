// Small shared pieces for the AI surfaces: the quill mark, icons and the calm
// error card. Request details (model, provider, tokens, what is sent) are not
// shown on the AI surfaces; they live in Settings → AI.

import type { AiErrorView } from "./errors";
import { openAiSettings } from "./store";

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
        <button className="ai-x" onClick={onDismiss} data-tip="Dismiss" data-keys="escape" aria-label="Dismiss">
          <kbd>Esc</kbd>
        </button>
      )}
    </div>
  );
}
