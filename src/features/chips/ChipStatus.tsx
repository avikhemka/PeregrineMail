// The chip draft's line in the composer footer (docs/answer-chips.md §3.6): what it is writing
// from, whether the facts were checked, what is left to look at, the two-step ⌘↵ line, a flag's
// source and fix, and a silent fix's undo. ⓘ (hover) lists what was sent and what was checked.

import type { ChipDraftView } from "./chipDraft";
import { cents } from "./chipDraft";
import "./chips.css";

/** The ⓘ tooltip: sources, each checked fact's source, the model and the cost. */
export function sourcesTip(v: ChipDraftView): string {
  const ver = v.verify;
  if (!ver) return "Nothing was checked yet.";
  const lines = ["What was sent and what was checked:"];
  for (const s of ver.sources) lines.push(`${s.id} · ${s.label}: ${s.snippet.length > 80 ? `${s.snippet.slice(0, 79)}…` : s.snippet}`);
  lines.push(`${ver.factsChecked} ${ver.factsChecked === 1 ? "fact" : "facts"} checked${ver.fixed ? `, ${ver.fixed} fixed` : ""}`);
  if (v.model) lines.push(`Model: ${v.model}`);
  if (ver.costUsd !== null) lines.push(`Cost: ≈ ${cents(ver.costUsd)} (Settings › AI › Spend)`);
  return lines.join("\n");
}

export function ChipStatus({ view }: { view: ChipDraftView }) {
  if (!view.active) return null;
  const tone = view.phase === "flags" ? "warn" : view.phase === "unchecked" || view.phase === "local" || view.phase === "error" ? "muted" : view.phase === "checked" ? "ok" : "busy";
  return (
    <div className={`chip-status chip-status--${tone}`} data-pg-chip-status={view.phase} role="status" aria-live="polite">
      <span className="chip-status-line">{view.line}</span>
      {view.verify && (view.phase === "checked" || view.phase === "flags") && (
        <span className="chip-status-info" data-tip={sourcesTip(view)} data-tip-place="above" aria-label="What was sent and what was checked">
          ⓘ
        </span>
      )}
      {view.newer && <span className="chip-status-newer">New message since this draft</span>}
      {view.note && <span className="chip-status-note">{view.note}</span>}
      {view.fixed && <span className="chip-status-fixed">{view.fixed}</span>}
      {view.confirm && (
        <span className="chip-status-confirm" role="alert">
          {view.confirm}
        </span>
      )}
    </div>
  );
}
