// Settings › AI › Automatic (AI-5, AI-8, SPL-6): the two opt-in background features with today's
// status, and, folded, the daily limits and the AI categories split rules can use. Everything is
// off by default.

import { useEffect, useState } from "react";
import { api, type AiAutoStatus } from "../../../lib/api";
import { isImeKey } from "../../../lib/keys";
import { registerSettingsGroup } from "../../settings/registry";
import { MAX_AI_CATEGORIES, newCategoryId, validateCategories, type AiCategoryDef } from "../../settings/schema";
import { setSetting, useSettings } from "../../settings/store";
import { PROVIDER_INFO } from "../settingsForm";
import { useAiSettingsCtx } from "./state";
import { Empty, Fold, NumberField, Row, Switch, useSetting, useSettingWriter } from "../../settings/ui";

registerSettingsGroup({
  id: "ai.auto",
  section: "ai",
  order: 50,
  title: "Automatic",
  when: (c) => c.ai.configured,
  fallback: "ai.key",
  rows: [
    { id: "ai.autoSummaries", label: "Summaries", tip: "Summarises new mail in the background, using your key within the daily limits.", keywords: ["automatic", "background", "one-line summary"], keys: ["ai.auto.summaries"] },
    { id: "ai.autoCategories", label: "Categories", tip: "Sorts new mail into your AI categories in the background.", keywords: ["automatic", "sort", "classify"], keys: ["ai.auto.categorize"] },
    { id: "ai.autoRequests", label: "Requests a day", tip: "Background AI stops for the day at this limit.", keywords: ["limit", "cap"], fold: "ai.limits", keys: ["ai.auto.maxRequestsPerDay"] },
    { id: "ai.autoTokens", label: "Tokens a day", tip: "Background AI stops for the day at this limit.", keywords: ["limit", "cap"], fold: "ai.limits", keys: ["ai.auto.maxTokensPerDay"] },
    { id: "ai.autoBattery", label: "Pause on low battery", tip: "Waits while the Mac is on battery at 20% or less.", keywords: ["battery", "power"], fold: "ai.limits", keys: ["ai.auto.pauseOnLowBattery"] },
    { id: "ai.categories", label: "AI categories", tip: "The categories the sorter chooses from.", keywords: ["category", "split rule", "labels"], fold: "ai.categories", keys: ["ai.categories"] },
  ],
  render: () => <Auto />,
});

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

/** The full status: state, today's usage against the limits (the short value's tip). */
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

const SHORT: Partial<Record<AiAutoStatus["state"], string>> = {
  "no-key": "no key",
  "no-model": "no model",
  working: "working",
  "paused-battery": "paused",
  backoff: "paused",
  "cap-reached": "limit reached",
};

/** The muted value on the Summaries row: "12 today · paused". */
export function autoStatusShort(s: AiAutoStatus | null): string | undefined {
  if (!s || (!s.summaries && !s.categorize)) return undefined;
  const n = `${s.usage.requests.toLocaleString("en-US")} today`;
  const st = SHORT[s.state];
  return st ? `${n} · ${st}` : n;
}

function useAutoStatus(): AiAutoStatus | null {
  const { values } = useSettings();
  const [status, setStatus] = useState<AiAutoStatus | null>(null);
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
  return status;
}

function Auto() {
  const sum = useSetting("ai.auto.summaries");
  const cat = useSetting("ai.auto.categorize");
  const limits = useSettingWriter();
  const { values } = useSettings();
  const status = useAutoStatus();
  const svc = PROVIDER_INFO[useAiSettingsCtx().provider].label;
  return (
    <>
      <Row id="ai.autoSummaries" state={sum.state} value={autoStatusShort(status) && <span data-tip={autoStatusLine(status)}>{autoStatusShort(status)}</span>}>
        <Switch label={`Automatic summaries (sends mail to ${svc})`} checked={sum.value} onChange={(v) => void sum.set(v)} />
      </Row>
      <Row id="ai.autoCategories" state={cat.state}>
        <Switch label={`Automatic AI categories (sends mail to ${svc})`} checked={cat.value} onChange={(v) => void cat.set(v)} />
      </Row>
      <Fold id="ai.limits" label="Limits">
        {() => (
          <>
            <Row id="ai.autoRequests" state={limits.state}>
              <NumberField label="Requests a day" value={values["ai.auto.maxRequestsPerDay"]} min={1} max={5000} onCommit={(n) => void limits.write("ai.auto.maxRequestsPerDay", n)} />
            </Row>
            <Row id="ai.autoTokens" state={limits.state}>
              <NumberField label="Tokens a day" value={values["ai.auto.maxTokensPerDay"]} min={1000} max={10_000_000} onCommit={(n) => void limits.write("ai.auto.maxTokensPerDay", n)} />
            </Row>
            <BatteryRow />
          </>
        )}
      </Fold>
      <Fold id="ai.categories" rowId="ai.categories" label="AI categories" count={values["ai.categories"].length || undefined}>
        {() => <CategoryEditor categories={values["ai.categories"]} />}
      </Fold>
    </>
  );
}

function BatteryRow() {
  const s = useSetting("ai.auto.pauseOnLowBattery");
  return (
    <Row id="ai.autoBattery" state={s.state}>
      <Switch label="Pause on low battery" checked={s.value} onChange={(v) => void s.set(v)} />
    </Row>
  );
}

/** SPL-6 categories: name + a short text of what belongs. Saved on blur / Enter / remove. */
/** Settings › AI › Automatic, for tests: the group's rows as rendered. */
export function AutoRows() {
  return <Auto />;
}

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
    <div className="ai-cats" data-setting-id="ai.categories">
      {draft.length === 0 && <Empty>No categories yet</Empty>}
      {draft.map((c, i) => (
        <div key={c.id || `new-${i}`} className="set-row ai-cat">
          <div className="set-row-line">
            <input className="set-field ai-cat-name" value={c.name} maxLength={40} placeholder="Name" aria-label="Category name" onChange={(e) => patch(i, { name: e.target.value })} onBlur={() => void save(draft)} onKeyDown={keyDown} />
            <input
              className="set-field ai-cat-desc"
              value={c.description}
              maxLength={300}
              placeholder="What belongs here, e.g. invoices, receipts"
              aria-label={`What belongs in ${c.name || "this category"}`}
              onChange={(e) => patch(i, { description: e.target.value })}
              onBlur={() => void save(draft)}
              onKeyDown={keyDown}
            />
            <button
              className="set-chip-x set-cat-x"
              type="button"
              data-tip="Remove (splits that use it then match nothing for it)"
              aria-label={`Remove ${c.name || "category"}`}
              onClick={() => {
                const next = draft.filter((_, j) => j !== i);
                setDraft(next);
                void save(next);
              }}
            />
          </div>
        </div>
      ))}
      <div className="set-row">
        <div className="set-row-line">
          <button className="set-row-btn" type="button" disabled={draft.length >= MAX_AI_CATEGORIES} onClick={() => setDraft((d) => [...d, { id: "", name: "", description: "" }])}>
            Add category…
          </button>
        </div>
      </div>
      {err && (
        <div className="set-row-err" role="alert">
          {err}
        </div>
      )}
    </div>
  );
}
