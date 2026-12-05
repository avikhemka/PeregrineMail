// Settings › AI › Answer chips (docs/answer-chips.md §3.8, §10, §16.3): the four switches and
// the daily limit, each with what it costs, and what Peregrine has learned on this Mac: the
// local numbers, the phrases it avoids and the notes it proposes (each removable), Rebuild and
// Forget everything learned. Nothing here sends mail anywhere.

import { useEffect, useState } from "react";
import { api, type AiChipsSettings, type AiReplyMemoryStatus, type AiStatus } from "../../lib/api";
import { refreshAiStatus } from "../ai/store";
import { useSettings } from "../settings/store";
import { usd } from "../ai/spend";
import "./chips.css";

export const CHIPS_DEFAULTS: AiChipsSettings = { enabled: true, prepare: true, auto: false, autoPerDay: 10, learn: true };

/** The `ai_settings_set` input for one switch. */
export function chipsInput(patch: Partial<AiChipsSettings>): { chips: Partial<AiChipsSettings> } {
  return { chips: patch };
}

const pct = (n: number | null) => (n === null ? "—" : `${Math.round(n * 100)}%`);

/** The "Learned on this Mac" numbers, one line each. */
export function memoryLines(m: AiReplyMemoryStatus): string[] {
  if (m.state === "off") return ["Learning is off. Nothing new is learned from your picks and edits."];
  const out = [
    `${m.state === "building" ? "Building: " : ""}${m.pairs.toLocaleString("en-US")} replies indexed · ${m.contacts.toLocaleString("en-US")} contacts known · ${m.events.toLocaleString("en-US")} picks logged`,
    `Top suggestion picked: ${pct(m.top1PickRate)} · sent without edits: ${pct(m.sentUnedited)} · cost per sent reply: ${m.costPerSentUsd === null ? "—" : usd(m.costPerSentUsd)}`,
    `Prepared replies: ${m.preparedUsed} used, ${m.preparedUnused} unused`,
  ];
  return out;
}

export function ChipsSettings({ status }: { status: AiStatus | null }) {
  const cur: AiChipsSettings = { ...CHIPS_DEFAULTS, ...(status?.chips ?? {}) };
  const { values } = useSettings();
  const autoSummaries = !!values["ai.auto.summaries"];
  const [mem, setMem] = useState<AiReplyMemoryStatus | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const supported = !!status?.chips;

  const load = () =>
    api.aiReplyMemoryStatus().then(
      (m) => setMem(m),
      () => setMem(null),
    );
  useEffect(() => {
    if (supported) void load();
  }, [supported]);

  if (!supported) return null;
  const set = (patch: Partial<AiChipsSettings>) => void api.aiSettingsSet(chipsInput(patch)).then(refreshAiStatus, () => {});
  const row = (key: "enabled" | "prepare" | "auto" | "learn", title: string, sub: string, disabled = false) => (
    <label className={`ai-acc ai-auto-row${disabled ? " is-disabled" : ""}`}>
      <span className="ai-auto-label">
        {title}
        <span className="ai-auto-sub">{sub}</span>
      </span>
      <span className="ai-spacer" />
      <span className="ai-switch ai-switch--only">
        <input type="checkbox" aria-label={title} checked={cur[key]} disabled={disabled} onChange={(e) => set({ [key]: e.target.checked })} />
        <span className="ai-switch-track" aria-hidden="true" />
      </span>
    </label>
  );

  return (
    <section className="ai-set-sec ai-chips-set" aria-labelledby="ai-chips-h">
      <h3 id="ai-chips-h">Answer chips</h3>
      <p className="ai-help">Suggested replies under a conversation’s summary: press 1–4 and the reply opens written in your style and checked against the conversation. Nothing is ever sent for you.</p>
      {row("enabled", "Suggest answers with summaries", "When you summarise a conversation (⇧S), also suggest replies. One extra request; it includes a few short excerpts of your own earlier replies. ≈ 0.5–2¢ each.")}
      {row("prepare", "Prepare the likely reply", "Write and check the most likely reply right away so it opens instantly. ≈ 1–3¢ each; unused ones are shown in Spend.", !cur.enabled)}
      {row(
        "auto",
        "Prepare answers for mail that needs me",
        autoSummaries
          ? "For conversations the automatic summaries mark as needing you, suggest and prepare replies in the background. Uses the automatic-AI limits plus its own limit below."
          : "Needs automatic summaries (Automatic AI, below) on first.",
        !cur.enabled || !autoSummaries,
      )}
      <div className="ai-auto-limits">
        <label className="ai-auto-check">
          …at most
          <input
            type="number"
            className="ai-num"
            min={1}
            max={500}
            value={cur.autoPerDay}
            disabled={!cur.auto || !autoSummaries}
            aria-label="Prepared in the background, at most per day"
            onChange={(e) => {
              const n = Math.round(Number(e.target.value));
              if (Number.isFinite(n) && n >= 1 && n <= 500) set({ autoPerDay: n });
            }}
          />
          per day
        </label>
      </div>
      {row("learn", "Learn from my picks and edits", "Kept on this Mac. Never sent.")}

      <div className="ai-chips-learned" aria-labelledby="ai-chips-learned-h">
        <h4 id="ai-chips-learned-h">Learned on this Mac</h4>
        {mem ? memoryLines(mem).map((l) => <p key={l} className="ai-help">{l}</p>) : <p className="ai-help">Reading…</p>}
        {!!mem?.avoided.length && (
          <>
            <p className="ai-help">Phrases it avoids (you deleted them from drafts):</p>
            <ul className="ai-chips-list">
              {mem.avoided.map((a) => (
                <li key={a.id}>
                  <span>“{a.phrase}”</span>
                  <button className="ai-link" data-tip="Stop avoiding this phrase" onClick={() => void api.aiReplyLessonSet(a.id, "removed").then(load)}>
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
        {!!mem?.proposedNotes.length && (
          <>
            <p className="ai-help">Learned from your edits (add one to your writing style):</p>
            <ul className="ai-chips-list">
              {mem.proposedNotes.map((n) => (
                <li key={n.id}>
                  <span>{n.note}</span>
                  <button className="ai-link" data-tip="Add this note to your writing-style profile" onClick={() => void api.aiReplyLessonSet(n.id, "accepted").then(load)}>
                    Add
                  </button>
                  <button className="ai-link" data-tip="Dismiss this note" onClick={() => void api.aiReplyLessonSet(n.id, "removed").then(load)}>
                    Dismiss
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
        <div className="ai-row">
          <button
            className="ai-btn"
            disabled={busy !== null}
            data-tip="Index your sent mail again (on this Mac)"
            onClick={() => {
              setBusy("rebuild");
              void api.aiReplyMemoryRebuild().finally(() => {
                setBusy(null);
                void load();
              });
            }}
          >
            {busy === "rebuild" ? "Rebuilding…" : "Rebuild"}
          </button>
          <button
            className="ai-btn"
            disabled={busy !== null}
            data-tip="Clear picks, lessons, priors and calibration (your mail is not touched)"
            onClick={() => {
              setBusy("forget");
              void api.aiReplyMemoryForget().finally(() => {
                setBusy(null);
                void load();
              });
            }}
          >
            Forget everything learned
          </button>
        </div>
      </div>
    </section>
  );
}
