// Automatic AI (AI-5, AI-8, SPL-6) in Settings → AI: the two opt-in background features,
// the daily limits with today's usage, the battery pause, and the AI categories that split
// rules can use. Everything is off by default; each switch says plainly that mail content
// goes to the chosen provider without asking each time.

import { useEffect, useState } from "react";
import { api, type AiAutoStatus, type AiProvider } from "../../lib/api";
import { setSetting, useSettings } from "../settings/store";
import { MAX_AI_CATEGORIES, newCategoryId, validateCategories, type AiCategoryDef } from "../settings/schema";
import { PROVIDER_INFO } from "./settingsForm";
import { isImeKey } from "../../lib/keys";

const STATE_TEXT: Record<AiAutoStatus["state"], string> = {
  off: "Off.",
  "no-key": "Waiting for a key.",
  "no-model": "Pick a default model first.",
  idle: "Up to date.",
  working: "Working through your newest conversations…",
  "paused-battery": "Paused: the Mac is on battery at 20% or less.",
  backoff: "Paused after an error from the provider; it retries on its own.",
  "cap-reached": "Today’s limit is reached; it starts again tomorrow.",
};

/** One status line: state, today's usage against the limits. */
export function autoStatusLine(s: AiAutoStatus | null, now = Date.now()): string {
  if (!s) return "";
  if (!s.summaries && !s.categorize) return "Off. Nothing is sent in the background.";
  let state = STATE_TEXT[s.state] ?? "";
  if (s.state === "backoff" && s.resumeAt) {
    const mins = Math.max(1, Math.ceil((s.resumeAt * 1000 - now) / 60000));
    state = `Paused after an error${s.detail ? ` (${s.detail})` : ""}; retrying in ${mins} min.`;
  }
  return `${state} Today: ${s.usage.requests.toLocaleString("en-US")} of ${s.maxRequests.toLocaleString("en-US")} requests, ${s.usage.tokens.toLocaleString("en-US")} of ${s.maxTokens.toLocaleString("en-US")} tokens.`;
}

export function AutoAiSettings({ provider }: { provider: AiProvider }) {
  const { values } = useSettings();
  const svc = PROVIDER_INFO[provider].label;
  const [status, setStatus] = useState<AiAutoStatus | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const load = () =>
      api.aiAutoStatus().then(
        (s) => live && setStatus(s),
        () => {},
      );
    void load();
    const t = setInterval(load, 5000);
    const un = api.onAiAuto(() => void load());
    return () => {
      live = false;
      clearInterval(t);
      void un.then((f) => f());
    };
  }, [values["ai.auto.summaries"], values["ai.auto.categorize"], values["ai.auto.maxRequestsPerDay"], values["ai.auto.maxTokensPerDay"]]);

  const set = async <K extends "ai.auto.summaries" | "ai.auto.categorize" | "ai.auto.pauseOnLowBattery" | "ai.auto.maxRequestsPerDay" | "ai.auto.maxTokensPerDay">(
    key: K,
    v: (typeof values)[K],
  ) => {
    const r = await setSetting(key, v);
    setErr(r.ok ? null : r.reason);
  };

  return (
    <section className="ai-set-sec ai-auto" aria-labelledby="ai-auto-h">
      <h3 id="ai-auto-h">Automatic AI</h3>
      <p className="ai-help ai-auto-warn" id="ai-auto-warn">
        Off by default. When you switch one on, Peregrine sends the text of your newest Inbox conversations to {svc} in the
        background, without asking each time, within the daily limits below. Accounts with AI off are never included,
        and an account you add while a switch here is on starts with AI off: turn it on under Accounts above to include it.
      </p>
      <label className="ai-acc ai-auto-row">
        <span className="ai-auto-label">
          One-line summaries of long conversations
          <span className="ai-auto-sub">4 or more messages, or a lot of text. Shown in the list; redone when new mail arrives.</span>
        </span>
        <span className="ai-spacer" />
        <span className="ai-switch ai-switch--only">
          <input
            type="checkbox"
            aria-describedby="ai-auto-warn"
            aria-label={`Automatic one-line summaries (sends mail to ${svc})`}
            checked={values["ai.auto.summaries"]}
            onChange={(e) => void set("ai.auto.summaries", e.target.checked)}
          />
          <span className="ai-switch-track" aria-hidden="true" />
        </span>
      </label>
      <label className="ai-acc ai-auto-row">
        <span className="ai-auto-label">
          Sort conversations into AI categories
          <span className="ai-auto-sub">For splits with the “AI category is” condition. Uses the categories below.</span>
        </span>
        <span className="ai-spacer" />
        <span className="ai-switch ai-switch--only">
          <input
            type="checkbox"
            aria-describedby="ai-auto-warn"
            aria-label={`Automatic AI categories (sends mail to ${svc})`}
            checked={values["ai.auto.categorize"]}
            onChange={(e) => void set("ai.auto.categorize", e.target.checked)}
          />
          <span className="ai-switch-track" aria-hidden="true" />
        </span>
      </label>

      <div className="ai-auto-limits">
        <NumberField
          label="Requests a day"
          value={values["ai.auto.maxRequestsPerDay"]}
          min={1}
          max={5000}
          onCommit={(n) => void set("ai.auto.maxRequestsPerDay", n)}
        />
        <NumberField
          label="Tokens a day"
          value={values["ai.auto.maxTokensPerDay"]}
          min={1000}
          max={10_000_000}
          onCommit={(n) => void set("ai.auto.maxTokensPerDay", n)}
        />
        <label className="ai-auto-check">
          <input type="checkbox" checked={values["ai.auto.pauseOnLowBattery"]} onChange={(e) => void set("ai.auto.pauseOnLowBattery", e.target.checked)} />
          Pause on low battery
        </label>
      </div>
      <p className="ai-help ai-auto-status" role="status" aria-live="polite">
        {autoStatusLine(status)}
      </p>
      {err && (
        <p className="ai-help is-bad" role="alert">
          {err}
        </p>
      )}
      <CategoryEditor categories={values["ai.categories"]} />
    </section>
  );
}

function NumberField({ label, value, min, max, onCommit }: { label: string; value: number; min: number; max: number; onCommit: (n: number) => void }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const n = Number(text.replace(/[,\s]/g, ""));
    if (Number.isInteger(n) && n >= min && n <= max) {
      if (n !== value) onCommit(n);
    } else setText(String(value));
  };
  return (
    <label className="ai-auto-num">
      <span>{label}</span>
      <input
        className="ai-field"
        inputMode="numeric"
        value={text}
        aria-label={label}
        data-tip={`${min.toLocaleString("en-US")}–${max.toLocaleString("en-US")}`}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !isImeKey(e.nativeEvent)) {
            e.preventDefault();
            commit();
          }
        }}
      />
    </label>
  );
}

/** SPL-6 categories: name + a short text of what belongs. Saved on blur / Enter / remove. */
export function CategoryEditor({ categories }: { categories: AiCategoryDef[] }) {
  const [draft, setDraft] = useState<AiCategoryDef[]>(categories);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => setDraft(categories), [categories]);

  const save = async (list: AiCategoryDef[]) => {
    // New rows get an id from their name (kept from then on, so renaming keeps split rules).
    const clean: AiCategoryDef[] = [];
    for (const x of list.filter((c) => c.name.trim())) {
      clean.push(x.id ? x : { ...x, id: newCategoryId(x.name, [...list.map((y) => y.id), ...clean.map((y) => y.id)].filter(Boolean)) });
    }
    const c = validateCategories(clean);
    if (!c.ok) {
      setErr(c.reason);
      return;
    }
    setErr(null);
    if (JSON.stringify(c.value) === JSON.stringify(categories)) return;
    const r = await setSetting("ai.categories", c.value);
    if (!r.ok) setErr(r.reason);
  };
  const patch = (i: number, p: Partial<AiCategoryDef>) => setDraft((d) => d.map((c, j) => (j === i ? { ...c, ...p } : c)));
  const keyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !isImeKey(e.nativeEvent)) {
      e.preventDefault();
      void save(draft);
    }
  };

  return (
    <div className="ai-cats" aria-labelledby="ai-cats-h">
      <h4 id="ai-cats-h">AI categories</h4>
      <p className="ai-help">
        Name a category and say in a few words what belongs in it. Editing a category sorts its conversations again,
        about a minute after your last change; each one sorted again counts against today’s limit.
      </p>
      {draft.length === 0 && <p className="ai-help ai-help--empty">No categories yet, e.g. “Receipts” or “Recruiting”.</p>}
      <ul className="ai-cat-list">
        {draft.map((c, i) => (
          <li key={c.id || `new-${i}`} className="ai-cat">
            <input
              className="ai-field ai-cat-name"
              value={c.name}
              maxLength={40}
              placeholder="Name"
              aria-label="Category name"
              onChange={(e) => patch(i, { name: e.target.value })}
              onBlur={() => void save(draft)}
              onKeyDown={keyDown}
            />
            <input
              className="ai-field ai-cat-desc"
              value={c.description}
              maxLength={300}
              placeholder="What belongs here, e.g. invoices, receipts, order confirmations"
              aria-label={`What belongs in ${c.name || "this category"}`}
              onChange={(e) => patch(i, { description: e.target.value })}
              onBlur={() => void save(draft)}
              onKeyDown={keyDown}
            />
            <button
              className="ai-btn ai-btn--quiet"
              type="button"
              data-tip="Remove this category (splits that use it then match nothing for it)"
              aria-label={`Remove ${c.name || "category"}`}
              onClick={() => {
                const next = draft.filter((_, j) => j !== i);
                setDraft(next);
                void save(next);
              }}
            >
              ×
            </button>
          </li>
        ))}
      </ul>
      <button
        className="ai-btn ai-btn--quiet"
        type="button"
        disabled={draft.length >= MAX_AI_CATEGORIES}
        onClick={() => setDraft((d) => [...d, { id: "", name: "", description: "" }])}
      >
        + Add category
      </button>
      {err && (
        <p className="ai-help is-bad" role="alert">
          {err}
        </p>
      )}
    </div>
  );
}
