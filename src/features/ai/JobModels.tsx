// Settings › AI › Per job (owner request: different models for different jobs). One row per job;
// each opens a small searchable list of the provider's models (the same cached list the
// default-model picker shows) with "Default (…)" first. Choices are kept
// per provider; a choice the provider no longer offers falls back to the default and the row
// says so quietly. Model and provider names live only here in Settings.

import { useEffect, useMemo, useRef, useState } from "react";
import { api, type AiJob, type AiModel, type AiProvider, type AiStatus } from "../../lib/api";
import { filterModels, isFree, jobModelInput, jobRows, modelTitle, PROVIDER_INFO, priceLabel, providerStatus, resetJobModelsInput, type JobRow } from "./settingsForm";
import { refreshAiStatus } from "./store";
import { applyRecommendedModels, recommendedState, useMyDefaultModel } from "./recommended";
import { isImeKey } from "../../lib/keys";

/** Searching is offered once the list is longer than this. */
const SEARCH_FROM = 8;
/** At most this many models are listed at once (type to narrow). */
const SHOWN_MAX = 80;

/** `models`: the provider's model list, shared with the default-model picker (Settings › AI › Model
 *  loads it once; its Refresh reaches these rows too). null while loading. */
export function JobModels({ provider, status, models }: { provider: AiProvider; status: AiStatus | null; models: AiModel[] | null }) {
  // Optimistic: a pick shows at once; the status refresh settles it.
  const [pending, setPending] = useState<Partial<Record<AiJob, string | null>>>({});
  const [error, setError] = useState<string | null>(null);

  const save = (input: Parameters<typeof api.aiSettingsSet>[0], optimistic: Partial<Record<AiJob, string | null>>) => {
    setError(null);
    setPending((p) => ({ ...p, ...optimistic }));
    void api
      .aiSettingsSet(input)
      .then(refreshAiStatus)
      .catch((e) => setError(String((e as { message?: string })?.message ?? e)))
      .finally(() =>
        setPending((p) => {
          const n = { ...p };
          for (const k of Object.keys(optimistic) as AiJob[]) if (n[k] === optimistic[k]) delete n[k];
          return n;
        }),
      );
  };

  const rows = jobRows(status, provider, models).map((r): JobRow => {
    if (!(r.id in pending)) return r;
    const chosen = pending[r.id] ?? null;
    const def = providerStatus(status, provider).defaultModel;
    return { ...r, chosen, stale: false, model: models?.find((m) => m.id === (chosen ?? def)) ?? null };
  });

  // The button acts on the active provider only (the preset is one setting for both).
  const rec = provider === (status?.provider ?? "openrouter") ? recommendedState(status) : "unavailable";
  return (
    <JobModelsView
      provider={provider}
      defaultModel={providerStatus(status, provider).defaultModel}
      rows={rows}
      models={models}
      error={error}
      recommended={rec}
      presetOn={status?.modelPreset === "recommended" && rec !== "unavailable"}
      onRecommend={() => void applyRecommendedModels(status)}
      onUseDefault={() => void useMyDefaultModel()}
      onPick={(job, id) => save(jobModelInput(provider, job, id), { [job]: id })}
      onReset={() => save(resetJobModelsInput(provider), Object.fromEntries(rows.map((r) => [r.id, null])))}
    />
  );
}

/** The section without state (tests render it directly). */
export function JobModelsView({
  provider,
  defaultModel,
  rows,
  models,
  error,
  recommended = "unavailable",
  presetOn = false,
  onRecommend,
  onUseDefault,
  onPick,
  onReset,
}: {
  provider: AiProvider;
  defaultModel: string | null;
  rows: JobRow[];
  models: AiModel[] | null;
  error?: string | null;
  /** "Use recommended models" (ai-speed §6.2): off = the button acts; on = inert. */
  recommended?: "unavailable" | "on" | "off";
  /** The preset is on: "Use my default model" turns it off (the Model row's choice applies). */
  presetOn?: boolean;
  onRecommend?: () => void;
  onUseDefault?: () => void;
  onPick: (job: AiJob, model: string | null) => void;
  onReset: () => void;
}) {
  const any = rows.some((r) => r.chosen);
  const def = models?.find((m) => m.id === defaultModel) ?? null;
  return (
    <>
      {recommended !== "unavailable" && (
        <div className="set-row ai-jobs-rec" data-setting-id="ai.jobsRecommended">
          <div className="set-row-line">
            <span className="set-row-label">
              <span className="set-row-text">Recommended models</span>
            </span>
            <span className="set-row-ctl">
              <button
                className="set-btn ai-jobs-rec-btn"
                type="button"
                disabled={recommended === "on"}
                aria-disabled={recommended === "on"}
                onClick={recommended === "off" ? onRecommend : undefined}
                data-tip={recommended === "on" ? "Every job without its own choice uses the recommended model" : "Clears the choices below; Z undoes"}
              >
                {recommended === "on" ? "Recommended models are on" : "Use recommended models"}
              </button>
              {presetOn && (
                <button className="set-btn ai-jobs-rec-off" type="button" onClick={onUseDefault} data-tip="Every job without its own choice uses the Model above">
                  Use my default model
                </button>
              )}
            </span>
          </div>
          <div className="ai-jobs-rec-hint">
            Fast model for summaries, chips and checks; strong model for writing. About $3–9 a month for light to typical use.
            {presetOn ? " Choosing a Model above also turns this off." : ""}
          </div>
        </div>
      )}
      <ul className="ai-jobs">
        {rows.map((r) => (
          <JobModelRow key={r.id} row={r} provider={provider} models={models} defaultModel={defaultModel} defaultInfo={def} onPick={(id) => onPick(r.id, id)} />
        ))}
      </ul>
      {any && (
        <div className="set-row" data-setting-id="ai.jobsReset">
          <div className="set-row-line">
            <span />
            <span className="set-row-ctl">
              <button className="set-btn set-btn--quiet ai-jobs-reset" type="button" onClick={onReset} data-tip="Every job uses the default model again">
                Reset all
              </button>
            </span>
          </div>
        </div>
      )}
      {error && (
        <div className="set-row-err" role="alert">
          {error}
        </div>
      )}
    </>
  );
}

function JobModelRow({
  row,
  provider,
  models,
  defaultModel,
  defaultInfo,
  onPick,
}: {
  row: JobRow;
  provider: AiProvider;
  models: AiModel[] | null;
  defaultModel: string | null;
  defaultInfo: AiModel | null;
  onPick: (model: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const recInfo = row.recommended ? (models?.find((m) => m.id === row.recommended) ?? null) : null;
  const recName = row.recommended ? modelTitle(recInfo, row.recommended) : null;
  const defaultName = recName ?? (defaultModel ? modelTitle(defaultInfo, defaultModel) : "none chosen");
  const useDefault = !row.chosen || row.stale;
  // A job on the default model just says so (its name and price are on the Model row above);
  // only overridden jobs show a model and price, so they stand out. With the preset on, a job
  // without its own choice says which recommended model it uses.
  const shownName = useDefault ? (recName ? `Recommended · ${recName}` : "Default") : modelTitle(row.model, row.chosen);
  const differs = !useDefault && !!row.recommended && row.chosen !== row.recommended;
  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) btn.current?.focus();
  };
  return (
    <li className={`set-row ai-job${open ? " is-open" : ""}`} data-setting-id={`ai.job:${row.id}`}>
      <div className="set-row-line">
      <span className="set-row-label ai-job-label" data-tip={row.tip}>
        <span className="set-row-text">{row.label}</span>
        <span className="set-i" aria-hidden="true" />
      </span>
      <span className="set-row-ctl">
      <button
        ref={btn}
        type="button"
        className={`ai-job-pick${useDefault ? " is-default" : ""}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`${row.label}: ${shownName}`}
        data-tip={useDefault ? `${recName ? "Recommended" : "Default"}: ${defaultName}` : row.chosen ?? undefined}
        // While the list is open the button's mousedown would blur (and close) it and the
        // click reopen it: keep focus in the list so the click closes it instead.
        onMouseDown={(e) => open && e.preventDefault()}
        onClick={() => (open ? close(true) : setOpen(true))}
      >
        <span className="ai-job-model">{shownName}</span>
        {!useDefault && row.model && <span className={`ai-job-price${isFree(row.model) ? " is-free" : ""}`}>{priceLabel(row.model)}</span>}
        {differs && <span className="ai-job-differs">differs from recommended</span>}
        <span className="set-select-chev" aria-hidden="true" />
      </button>
      </span>
      </div>
      {row.stale && (
        <div className="set-row-err is-warn" role="note">
          {PROVIDER_INFO[provider].label} no longer offers {row.chosen}; using the default.
        </div>
      )}
      {open && <JobModelMenu provider={provider} models={models} current={useDefault ? null : row.chosen} defaultName={defaultName} defaultInfo={recInfo ?? defaultInfo} defaultWord={recName ? "Recommended" : "Default"} label={row.label} onPick={(id) => (onPick(id), close(true))} onClose={close} />}
    </li>
  );
}

function JobModelMenu({
  provider,
  models,
  current,
  defaultName,
  defaultInfo,
  defaultWord = "Default",
  label,
  onPick,
  onClose,
}: {
  provider: AiProvider;
  models: AiModel[] | null;
  current: string | null;
  defaultName: string;
  defaultInfo: AiModel | null;
  /** The first option's word: "Default", or "Recommended" while the preset is on. */
  defaultWord?: string;
  label: string;
  onPick: (model: string | null) => void;
  onClose: (refocus: boolean) => void;
}) {
  const [q, setQ] = useState("");
  // -1: not moved yet, so the cursor sits on the current choice (↵ right away keeps it).
  const [moved, setActive] = useState(-1);
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const searchable = (models?.length ?? 0) > SEARCH_FROM;
  const hits = useMemo(() => (models ? filterModels(models, q, current) : []), [models, q, current]);
  const shown = hits.slice(0, SHOWN_MAX);
  // Option 0 is "Default (…)" (hidden while searching); the rest are models.
  const withDefault = !q.trim();
  const options: (AiModel | null)[] = withDefault ? [null, ...shown] : shown;
  const active = moved >= 0 ? moved : Math.max(0, options.findIndex((m) => (m?.id ?? null) === current));

  // Keys go to the menu from the start, also while the list is loading: the root holds focus
  // until the list (or, for a long list, the search field, which focuses itself) appears.
  const loaded = models !== null;
  useEffect(() => {
    if (!searchable) (list.current ?? root.current)?.focus();
  }, [searchable, loaded]);
  useEffect(() => {
    list.current?.querySelector(".is-active")?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const onKey = (e: React.KeyboardEvent) => {
    if (isImeKey(e.nativeEvent)) return;
    if (e.key === "Escape") {
      // Closes the list only, not Settings.
      e.preventDefault();
      e.stopPropagation();
      onClose(true);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive(Math.min(options.length - 1, active + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive(Math.max(0, active - 1));
    } else if (e.key === "Enter" && active < options.length) {
      e.preventDefault();
      e.stopPropagation();
      // A held ↵ (the press that opened the list, repeating) never picks.
      if (!e.repeat) onPick(options[active]?.id ?? null);
    }
  };

  return (
    <div
      ref={root}
      className="ai-job-pop"
      tabIndex={-1}
      onKeyDown={onKey}
      onBlur={(e) => {
        if (!root.current?.contains(e.relatedTarget as Node | null)) onClose(false);
      }}
    >
      {searchable && (
        <input
          autoFocus
          className="set-field set-pop-search"
          placeholder="Search models"
          aria-label={`Search ${PROVIDER_INFO[provider].label} models for ${label}`}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setActive(0);
          }}
        />
      )}
      {!models ? (
        <div className="set-pop-empty">Loading models…</div>
      ) : options.length === 0 ? (
        <div className="set-pop-empty">No match for “{q}”</div>
      ) : (
        <ul className="ai-job-list scroll" role="listbox" aria-label={`Model for ${label}`} tabIndex={searchable ? -1 : 0} ref={list}>
          {options.map((m, i) => {
            const id = m?.id ?? null;
            const selected = id === current;
            const info = m ?? defaultInfo;
            return (
              <li
                key={id ?? "__default"}
                role="option"
                aria-selected={selected}
                className={`ai-job-opt${i === active ? " is-active" : ""}${selected ? " is-current" : ""}`}
                onMouseMove={() => setActive(i)}
                // Keep focus in the menu so the click lands before the blur closes it.
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onPick(id)}
                data-tip={m?.id}
              >
                <span className="ai-job-opt-name">{m ? modelTitle(m, m.id) : `${defaultWord} (${defaultName})`}</span>
                {info && <span className={`ai-job-price${isFree(info) ? " is-free" : ""}`}>{priceLabel(info)}</span>}
              </li>
            );
          })}
          {hits.length > SHOWN_MAX && <li className="ai-job-more">{hits.length - SHOWN_MAX} more — type to narrow</li>}
        </ul>
      )}
    </div>
  );
}
