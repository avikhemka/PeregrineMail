// AI-1 / AI-5: the AI provider (OpenRouter or the Claude API), its key, its
// default model, a model for each job (JobModels.tsx), and per-account switches.
// Each provider has its own Keychain key, default model and per-job models; the
// switch picks which one every AI feature uses. A key goes straight to the
// Keychain via ai_key_set and is never read back: the panel only knows "a key is
// saved".

import { useEffect, useMemo, useRef, useState } from "react";
import { api, type AiModel, type AiProvider } from "../../lib/api";
import { accountColor } from "../../lib/format";
import type { AccountLive } from "../../app/data";
import { activeProvider, checkKey, filterModels, formatContext, isFree, priceLabel, provider as idPrefix, PROVIDER_INFO, PROVIDERS, providerStatus } from "./settingsForm";
import { refreshAiStatus, useAiStatus, type SettingsFocus } from "./store";
import { describeAiError } from "./errors";
import { IconRefresh } from "./ui";
import { AutoAiSettings } from "./AutoAiSettings";
import { StyleSettings } from "./style";
import { SpendSettings } from "./SpendSettings";
import { JobModels } from "./JobModels";
import { ChipsSettings } from "../chips/ChipsSettings";
import { LanguageSettings } from "./LanguageSettings";
import "./translate.css";
import "./ai.css";
import { isImeKey } from "../../lib/keys";

/** Settings → AI (M6). `focus` (from an AI card's "AI settings" / "Choose a model", or the
 *  composer's writing-style link) puts the cursor on that part when the section opens. */
export function AiSettings({
  accounts,
  focus,
  focusAccount,
}: {
  accounts: AccountLive[];
  focus?: SettingsFocus;
  /** With focus "style": the account whose writing-style box gets the cursor. */
  focusAccount?: string;
}) {
  const status = useAiStatus();
  // The switch is optimistic: the chosen provider shows at once, the backend follows.
  const [picked, setPicked] = useState<AiProvider | null>(null);
  const switchSeq = useRef(0);
  const prov = picked ?? activeProvider(status);
  const info = PROVIDER_INFO[prov];
  const configured = providerStatus(status, prov).configured;
  const currentModel = providerStatus(status, prov).defaultModel;
  const [replacing, setReplacing] = useState(false);
  const [key, setKey] = useState("");
  const [keyErr, setKeyErr] = useState<string | null>(null);
  const [savingKey, setSavingKey] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  /** Bumped on every key save or removal: Spend refetches OpenRouter's total for the new key. */
  const [keyGen, setKeyGen] = useState(0);
  const [note, setNote] = useState<string | null>(null);
  const keyRef = useRef<HTMLInputElement>(null);
  const modelSearch = useRef<HTMLInputElement>(null);
  const replaceRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!focus) return;
    if (focus === "style" && configured) return; // the style section focuses itself
    if (focus === "model" && configured) modelSearch.current?.focus();
    else if (!configured) keyRef.current?.focus();
    // A saved key the provider refused: the cursor on Replace… (↵ opens the key field).
    else if (focus === "key") replaceRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [configured]);

  const switchTo = (p: AiProvider) => {
    if (p === prov) return;
    setPicked(p);
    setReplacing(false);
    setKey(""); // a half-typed key never follows to the other provider
    setKeyErr(null);
    setNote(null);
    setConfirmRemove(false);
    // Only the latest switch settles the optimistic choice (quick ← → presses overlap).
    const seq = ++switchSeq.current;
    void api
      .aiSettingsSet({ provider: p })
      .then(refreshAiStatus)
      .then(
        () => {
          if (seq === switchSeq.current) setPicked(null);
        },
        (e) => {
          if (seq !== switchSeq.current) return;
          setPicked(null);
          setNote(String((e as { message?: string })?.message ?? e));
        },
      );
  };

  const saveKey = async () => {
    const c = checkKey(key, prov);
    if (!c.ok) {
      setKeyErr(c.reason);
      keyRef.current?.focus();
      return;
    }
    setSavingKey(true);
    setKeyErr(null);
    try {
      const r = await api.aiKeySet(c.key, prov);
      setKeyGen((g) => g + 1);
      setKey(""); // never kept, never echoed
      setReplacing(false);
      setNote(
        prov === "anthropic"
          ? r?.verified
            ? "Key checked with Anthropic and saved in your Keychain."
            : `Key saved in your Keychain, but it couldn’t be checked just now${r?.message ? ` (${r.message})` : ""}. It will be checked on first use.`
          : "Key saved in your Keychain.",
      );
      await refreshAiStatus();
      setTimeout(() => modelSearch.current?.focus(), 0);
    } catch (e) {
      const err = e as { code?: string; message?: string };
      setKeyErr(err?.code === "invalid-key" || err?.code === "forbidden" ? (err.message ?? "The key was rejected.") : String(err?.message ?? e));
      keyRef.current?.focus();
    } finally {
      setSavingKey(false);
    }
  };

  const removeKey = async () => {
    if (!confirmRemove) {
      setConfirmRemove(true);
      return;
    }
    setConfirmRemove(false);
    try {
      await api.aiKeySet(null, prov);
      setKeyGen((g) => g + 1);
      setNote(`Key removed. AI features are hidden until ${info.label} has a key again.`);
      await refreshAiStatus();
    } catch (e) {
      setNote(String((e as { message?: string })?.message ?? e));
    }
  };

  const showKeyField = !configured || replacing;
  const keyId = `ai-key-help-${prov}`;

  const body = (
    <>
        <p className="ai-set-lede">
          Peregrine talks to the AI provider you choose with your own key. Nothing is sent unless you ask — a draft, an
          edit, a summary or a question. The automatic features below are the only exception, and only once you switch
          them on. What it costs is counted under Spend.
        </p>

        <section className="ai-set-sec" aria-labelledby="ai-prov-h">
          <h3 id="ai-prov-h">Provider</h3>
          <div
            className="ai-seg"
            role="radiogroup"
            aria-labelledby="ai-prov-h"
            onKeyDown={(e) => {
              if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
              e.preventDefault();
              const i = PROVIDERS.indexOf(prov);
              const next = PROVIDERS[(i + (e.key === "ArrowRight" ? 1 : PROVIDERS.length - 1)) % PROVIDERS.length];
              switchTo(next);
              (e.currentTarget.querySelector(`[data-provider="${next}"]`) as HTMLElement | null)?.focus();
            }}
          >
            {PROVIDERS.map((p) => {
              const on = p === prov;
              const has = providerStatus(status, p).configured;
              return (
                <button
                  key={p}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  tabIndex={on ? 0 : -1}
                  data-provider={p}
                  className={`ai-seg-opt${on ? " is-on" : ""}`}
                  onClick={() => switchTo(p)}
                  data-tip={p === "anthropic" ? "Anthropic’s own API: Claude models only, billed by Anthropic" : "One key for models from many providers, billed by OpenRouter"}
                >
                  {PROVIDER_INFO[p].label}
                  <span className={`ai-seg-dot${has ? " has-key" : ""}`} aria-label={has ? "key saved" : "no key"} />
                </button>
              );
            })}
          </div>
          <p className="ai-help">
            {prov === "anthropic"
              ? "Requests go straight to Anthropic’s Claude API. Switching keeps the other provider’s key and model."
              : "Requests go to OpenRouter, which routes them to the model’s provider. Switching keeps the other provider’s key and model."}
          </p>
        </section>

        <section className="ai-set-sec" aria-labelledby="ai-key-h">
          <h3 id="ai-key-h">{info.keyName}</h3>
          {showKeyField ? (
            <form
              className="ai-key-form"
              onSubmit={(e) => {
                e.preventDefault();
                void saveKey();
              }}
            >
              <input
                ref={keyRef}
                // Replace…: the field mounts with the cursor in it (keyboard-first).
                autoFocus={replacing}
                className={`ai-field${keyErr ? " is-bad" : ""}`}
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder={info.placeholder}
                aria-label={`${info.label} API key`}
                aria-invalid={!!keyErr}
                aria-describedby={keyId}
                value={key}
                onChange={(e) => {
                  setKey(e.target.value);
                  setKeyErr(null);
                }}
              />
              <button className="ai-btn ai-btn--go" type="submit" disabled={savingKey || !key.trim()}>
                {savingKey ? (prov === "anthropic" ? "Checking…" : "Saving…") : "Save key"}
              </button>
              {replacing && (
                <button
                  className="ai-btn ai-btn--quiet"
                  type="button"
                  onClick={() => {
                    setReplacing(false);
                    setKey("");
                    setKeyErr(null);
                  }}
                >
                  Cancel
                </button>
              )}
              <p id={keyId} className={`ai-help${keyErr ? " is-bad" : ""}`} role={keyErr ? "alert" : undefined}>
                {keyErr ?? info.keyHelp}
              </p>
            </form>
          ) : (
            <div className="ai-key-saved">
              <span className="ai-key-dots" aria-hidden="true">••••••••••••</span>
              <span className="ai-key-state">Saved in Keychain</span>
              <span className="ai-spacer" />
              <button ref={replaceRef} className="ai-btn ai-btn--quiet" onClick={() => setReplacing(true)}>
                Replace…
              </button>
              <button
                className={`ai-btn ${confirmRemove ? "ai-btn--danger" : "ai-btn--quiet"}`}
                onClick={() => void removeKey()}
                onBlur={() => setConfirmRemove(false)}
                data-tip={`Deletes the ${info.keyName} from the Keychain${prov === activeProvider(status) ? " and hides every AI feature" : ""}`}
              >
                {confirmRemove ? "Remove — sure?" : "Remove"}
              </button>
            </div>
          )}
          {note && <p className="ai-note" role="status">{note}</p>}
        </section>

        {configured && (
          <>
            <ProviderModels key={prov} provider={prov}>
              {(list) => (
                <>
                  <ModelPicker provider={prov} current={currentModel} searchRef={modelSearch} list={list} />
                  <JobModels provider={prov} status={status} models={list.models} />
                </>
              )}
            </ProviderModels>
            <section className="ai-set-sec" aria-labelledby="ai-acc-h">
              <h3 id="ai-acc-h">Accounts</h3>
              <p className="ai-help">AI is on for every account until you turn it off. Off means nothing from that account is ever sent.</p>
              {accounts.length === 0 ? (
                <p className="ai-help ai-help--empty">No accounts yet.</p>
              ) : (
                <ul className="ai-accs">
                  {accounts.map((a) => {
                    const on = status?.perAccountEnabled[a.id] !== false;
                    return (
                      <li key={a.id}>
                        <label className="ai-acc" data-tip={on ? `AI can use mail from ${a.email} when you ask` : `Nothing from ${a.email} is sent to ${info.label}`}>
                          <span className="acc-dot" style={{ ["--acc" as string]: accountColor(a.color) }} />
                          <span className="ai-acc-email">{a.email}</span>
                          <span className="ai-spacer" />
                          <span className="ai-acc-state">{on ? "On" : "Off"}</span>
                          <span className="ai-switch ai-switch--only">
                            <input
                              type="checkbox"
                              checked={on}
                              onChange={(e) => void api.aiSettingsSet({ accountEnabled: { [a.id]: e.target.checked } }).then(refreshAiStatus)}
                            />
                            <span className="ai-switch-track" aria-hidden="true" />
                          </span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
            <StyleSettings accounts={accounts} status={status} provider={prov} autoFocus={focus === "style"} focusAccount={focusAccount} />
            <LanguageSettings />
            <ChipsSettings status={status} />
            <AutoAiSettings provider={prov} />
          </>
        )}
        {(configured || providerStatus(status, "openrouter").configured || providerStatus(status, "anthropic").configured) && (
          <SpendSettings openrouter={activeProvider(status) === "openrouter" && providerStatus(status, "openrouter").configured} keyGen={keyGen} />
        )}
    </>
  );
  return <div className="ai-set ai-set--embedded">{body}</div>;
}

/** One provider's model list, loaded once for the default-model picker and the per-job rows
 *  (one `ai_models` call per Settings → AI open). A refresh also refreshes the AI status, so
 *  a job whose model was dropped shows its warning at once. */
interface ModelList {
  models: AiModel[] | null;
  error: string | null;
  refreshing: boolean;
  load: (refresh?: boolean) => void;
}

function ProviderModels({ provider, children }: { provider: AiProvider; children: (list: ModelList) => React.ReactNode }) {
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
        if (refresh) void refreshAiStatus();
      },
      (e) => {
        setRefreshing(false);
        setError(describeAiError(String(e?.code ?? ""), String(e?.message ?? ""), provider)?.detail ?? "Couldn’t load the model list.");
      },
    );
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => load(), []);
  return <>{children({ models, error, refreshing, load })}</>;
}

function ModelPicker({ provider, current, searchRef, list }: { provider: AiProvider; current: string | null; searchRef: React.RefObject<HTMLInputElement | null>; list: ModelList }) {
  const info = PROVIDER_INFO[provider];
  const { models, error, refreshing, load } = list;
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const [saving, setSaving] = useState<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);

  const shown = useMemo(() => (models ? filterModels(models, q, current) : []), [models, q, current]);
  const cur = models?.find((m) => m.id === current);

  useEffect(() => {
    listRef.current?.querySelector(".is-active")?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const choose = async (m: AiModel) => {
    setSaving(m.id);
    try {
      await api.aiSettingsSet({ defaultModel: m.id, modelProvider: provider });
      await refreshAiStatus();
    } finally {
      setSaving(null);
    }
  };

  return (
    <section className="ai-set-sec" aria-labelledby="ai-model-h">
      <h3 id="ai-model-h">
        Default model
        <span className="ai-h-aside">
          {current ? (
            <span data-tip={current}>{cur?.name ?? current}</span>
          ) : (
            <span className="ai-need">Pick one to start</span>
          )}
        </span>
      </h3>
      <div className="ai-model-search">
        <input
          ref={searchRef}
          className="ai-field"
          placeholder={provider === "anthropic" ? "Search models — e.g. opus, sonnet, haiku" : "Search models — e.g. haiku, gpt mini, free"}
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
              setActive((a) => Math.min(shown.length - 1, a + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setActive((a) => Math.max(0, a - 1));
            } else if (e.key === "Enter" && shown[active]) {
              e.preventDefault();
              void choose(shown[active]);
            }
          }}
        />
        <button className="ai-icon" onClick={() => load(true)} disabled={refreshing} data-tip={`Refresh the list from ${info.label} (cached for a day)`} aria-label="Refresh model list">
          <span className={refreshing ? "ai-spin" : undefined}>
            <IconRefresh />
          </span>
        </button>
      </div>
      <div className="ai-model-cols" aria-hidden="true">
        <span>Model</span>
        <span data-tip="Context window: how much text the model can read at once">Context</span>
        <span data-tip={provider === "anthropic" ? "List price in USD per million tokens, prompt (in) and reply (out); — when not known" : "USD per million tokens, prompt (in) and reply (out)"}>Price / M tokens</span>
      </div>
      {error && !models ? (
        <div className="ai-model-state">
          <p>{error}</p>
          <button className="ai-btn ai-btn--quiet" onClick={() => load(true)}>
            Try again
          </button>
        </div>
      ) : !models ? (
        <ul className="ai-models" aria-busy="true" aria-label="Loading models">
          {[64, 52, 70, 46, 58].map((w, i) => (
            <li key={i} className="ai-model ai-model--skel">
              <span className="skel" style={{ width: `${w}%` }} />
            </li>
          ))}
        </ul>
      ) : shown.length === 0 ? (
        <div className="ai-model-state">
          <p>No model matches “{q}”.</p>
          <button className="ai-btn ai-btn--quiet" onClick={() => setQ("")}>
            Clear search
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
                  {m.id === current && " · default"}
                  {saving === m.id && " · saving…"}
                </span>
              </span>
              <span className="ai-model-ctx" data-tip={`${m.contextLength.toLocaleString("en-US")} tokens`}>{formatContext(m.contextLength)}</span>
              <span className={`ai-model-price${isFree(m) ? " is-free" : ""}`} data-tip={provider === "anthropic" ? "Anthropic list price" : "Free models are often rate-limited and may log prompts"}>
                {priceLabel(m)}
              </span>
            </li>
          ))}
        </ul>
      )}
      {error && models && <p className="ai-help is-bad">Couldn’t refresh — showing the saved list. {error}</p>}
    </section>
  );
}
