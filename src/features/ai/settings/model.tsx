// Settings › AI › Model: the default model (the row shows it; opening it shows the searchable list)
// and, folded, a model for each job. One `ai_models` call per Settings › AI open feeds both.

import { useEffect, useMemo, useRef, useState } from "react";
import { api, type AiModel, type AiProvider } from "../../../lib/api";
import { isImeKey } from "../../../lib/keys";
import { registerSettingsGroup } from "../../settings/registry";
import { Fold, useSaver, type Saver } from "../../settings/ui";
import { describeAiError } from "../errors";
import { JobModels } from "../JobModels";
import { filterModels, formatContext, isFree, priceLabel, provider as idPrefix, PROVIDER_INFO, providerStatus } from "../settingsForm";
import { refreshAiStatus, useAiStatus } from "../store";
import { IconRefresh } from "../ui";
import { useAiSettingsCtx } from "./state";

registerSettingsGroup({
  id: "ai.model",
  section: "ai",
  order: 20,
  when: (c) => c.ai.configured,
  fallback: "ai.key",
  rows: [
    { id: "ai.model", label: "Model", tip: "Used for every AI job unless one is set under Per job.", keywords: ["default model", "llm"], fold: "ai.model", keys: ["ai.defaultModel", "ai.anthropic.defaultModel"], palette: true },
    { id: "ai.jobs", label: "Per job", tip: "Use a different model for one job.", keywords: ["model for each job", "summaries model", "draft model"], fold: "ai.jobs", keys: ["ai.models", "ai.anthropic.models"] },
  ],
  render: () => <ModelRows />,
});

interface ModelList {
  models: AiModel[] | null;
  error: string | null;
  refreshing: boolean;
  load: (refresh?: boolean) => void;
}

function useModelList(provider: AiProvider): ModelList {
  const [models, setModels] = useState<AiModel[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const load = (refresh = false) => {
    setError(null);
    if (refresh) setRefreshing(true);
    api.aiModels(refresh, provider).then(
      (m) => {
        setModels(m);
        setRefreshing(false);
        // A refresh also refreshes the status, so a job whose model was dropped shows at once.
        if (refresh) void refreshAiStatus();
      },
      (e) => {
        setRefreshing(false);
        setError(describeAiError(String(e?.code ?? ""), String(e?.message ?? ""), provider)?.detail ?? "Couldn’t load the model list.");
      },
    );
  };
  useEffect(() => {
    setModels(null);
    load();
  }, [provider]); // eslint-disable-line react-hooks/exhaustive-deps
  return { models, error, refreshing, load };
}

function ModelRows() {
  const status = useAiStatus();
  const { provider } = useAiSettingsCtx();
  const list = useModelList(provider);
  const current = providerStatus(status, provider).defaultModel;
  const cur = list.models?.find((m) => m.id === current);
  const jobsSet = Object.values(status?.providers?.[provider]?.jobModels ?? {}).filter(Boolean).length;
  const saver = useSaver();
  return (
    <>
      <Fold
        id="ai.model"
        rowId="ai.model"
        label="Model"
        changed={false}
        state={saver.state}
        count={
          current ? (
            <span className="ai-model-sum" data-tip={current}>
              {cur?.name.replace(/^[^:]+:\s*/, "") ?? current}
              {cur && (
                <span className="ai-model-sum-meta">
                  {" "}
                  · {formatContext(cur.contextLength)} · {priceLabel(cur)}
                </span>
              )}
            </span>
          ) : (
            <span className="ai-need">Pick one</span>
          )
        }
      >
        {() => <ModelPicker provider={provider} current={current} list={list} saver={saver} />}
      </Fold>
      <Fold id="ai.jobs" rowId="ai.jobs" label="Per job" count={jobsSet ? `${jobsSet} set` : undefined}>
        {() => <JobModels provider={provider} status={status} models={list.models} />}
      </Fold>
    </>
  );
}

function ModelPicker({ provider, current, list, saver }: { provider: AiProvider; current: string | null; list: ModelList; saver: Saver }) {
  const info = PROVIDER_INFO[provider];
  const { models, error, refreshing, load } = list;
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const [saving, setSaving] = useState<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const shown = useMemo(() => (models ? filterModels(models, q, current) : []), [models, q, current]);

  useEffect(() => {
    listRef.current?.querySelector(".is-active")?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const choose = async (m: AiModel) => {
    setSaving(m.id);
    try {
      await saver.run(async () => {
        await api.aiSettingsSet({ defaultModel: m.id, modelProvider: provider });
        await refreshAiStatus();
      });
    } finally {
      setSaving(null);
    }
  };

  return (
    <div className="ai-model-pick">
      <div className="ai-model-search">
        <input
          data-jump="ai.model"
          className="set-field"
          placeholder={provider === "anthropic" ? "Search: opus, sonnet, haiku" : "Search: haiku, gpt mini, free"}
          aria-label={`Search ${info.label} models`}
          aria-controls="ai-model-list"
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            if (isImeKey(e.nativeEvent)) return;
            if (e.key === "ArrowDown") {
              e.preventDefault();
              e.stopPropagation();
              setActive((a) => Math.min(shown.length - 1, a + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              e.stopPropagation();
              setActive((a) => Math.max(0, a - 1));
            } else if (e.key === "Enter" && shown[active]) {
              e.preventDefault();
              void choose(shown[active]);
            }
          }}
        />
        <button className="ai-icon" onClick={() => load(true)} disabled={refreshing} data-tip={`Refresh the list from ${info.label}`} aria-label="Refresh model list">
          <span className={refreshing ? "ai-spin" : undefined}>
            <IconRefresh />
          </span>
        </button>
      </div>
      {error && !models ? (
        <div className="set-noresult">
          <span>{error}</span>
          <button type="button" className="set-link" onClick={() => load(true)}>
            Try again
          </button>
        </div>
      ) : !models ? (
        <ul className="ai-models" aria-busy="true" aria-label="Loading models">
          {[64, 52, 70, 46].map((w, i) => (
            <li key={i} className="ai-model ai-model--skel">
              <span className="skel" style={{ width: `${w}%` }} />
            </li>
          ))}
        </ul>
      ) : shown.length === 0 ? (
        <div className="set-noresult">
          <span>No match for “{q}”</span>
          <button type="button" className="set-link" onClick={() => setQ("")}>
            Clear
          </button>
        </div>
      ) : (
        <ul className="ai-models scroll" id="ai-model-list" role="listbox" ref={listRef} aria-label={`${info.label} models`}>
          {shown.map((m, i) => (
            <li
              key={m.id}
              role="option"
              aria-selected={m.id === current}
              className={`ai-model${i === active ? " is-active" : ""}${m.id === current ? " is-current" : ""}`}
              onMouseMove={() => setActive(i)}
              onClick={() => void choose(m)}
              data-tip={m.id}
            >
              <span className="ai-model-name">
                <span className="ai-model-title">{m.name.replace(/^[^:]+:\s*/, "")}</span>
                <span className="ai-model-id">
                  {provider === "anthropic" ? m.id : idPrefix(m.id)}
                  {saving === m.id && " · saving…"}
                </span>
              </span>
              <span className="ai-model-ctx" data-tip={`Context: ${m.contextLength.toLocaleString("en-US")} tokens`}>
                {formatContext(m.contextLength)}
              </span>
              <span className={`ai-model-price${isFree(m) ? " is-free" : ""}`} data-tip={isFree(m) ? "Free models are often rate-limited and may log prompts" : "USD per million tokens, in / out"}>
                {priceLabel(m)}
              </span>
            </li>
          ))}
        </ul>
      )}
      {error && models && (
        <div className="set-row-err" role="alert">
          Couldn’t refresh; showing the saved list. {error}
        </div>
      )}
    </div>
  );
}
