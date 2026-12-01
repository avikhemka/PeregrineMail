// AI-1 / AI-5: OpenRouter key, default model, per-account switches.
// The key goes straight to the Keychain via ai_key_set and is never read
// back: the panel only knows "a key is saved".

import { useEffect, useMemo, useRef, useState } from "react";
import { api, type AiModel } from "../../lib/api";
import { accountColor } from "../../lib/format";
import { useCommand } from "../../app/keyboard";
import type { AccountLive } from "../../app/data";
import { checkKey, filterModels, formatContext, isFree, priceLabel, provider } from "./settingsForm";
import { refreshAiStatus, useAiStatus, type SettingsFocus } from "./store";
import { describeAiError } from "./errors";
import { IconQuill, IconRefresh } from "./ui";
import "./ai.css";

/** `embedded`: rendered inside Settings (M6) — no modal chrome, Esc belongs to the host. */
export function AiSettings({ accounts, focus, onClose, embedded = false }: { accounts: AccountLive[]; focus?: SettingsFocus; onClose: () => void; embedded?: boolean }) {
  const status = useAiStatus();
  const configured = !!status?.configured;
  const [replacing, setReplacing] = useState(false);
  const [key, setKey] = useState("");
  const [keyErr, setKeyErr] = useState<string | null>(null);
  const [savingKey, setSavingKey] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const keyRef = useRef<HTMLInputElement>(null);
  const modelSearch = useRef<HTMLInputElement>(null);

  useCommand("nav.back", () => {
    onClose();
    return true;
  }, !embedded);

  useEffect(() => {
    if (embedded && !focus) return;
    if (focus === "model" && configured) modelSearch.current?.focus();
    else if (!configured || focus === "key") keyRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [configured]);

  const saveKey = async () => {
    const c = checkKey(key);
    if (!c.ok) {
      setKeyErr(c.reason);
      keyRef.current?.focus();
      return;
    }
    setSavingKey(true);
    setKeyErr(null);
    try {
      await api.aiKeySet(c.key);
      setKey(""); // never kept, never echoed
      setReplacing(false);
      setNote("Key saved in your Keychain.");
      await refreshAiStatus();
      setTimeout(() => modelSearch.current?.focus(), 0);
    } catch (e) {
      setKeyErr(String((e as { message?: string })?.message ?? e));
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
      await api.aiKeySet(null);
      setNote("Key removed. AI features are hidden until you add one.");
      await refreshAiStatus();
    } catch (e) {
      setNote(String((e as { message?: string })?.message ?? e));
    }
  };

  const showKeyField = !configured || replacing;

  const body = (
    <>
        <p className="ai-set-lede">
          Peregrine talks to <strong>OpenRouter</strong> with your own key. Nothing is sent unless you ask — a draft, an
          edit or a summary — and the composer shows what goes out first.
        </p>

        <section className="ai-set-sec" aria-labelledby="ai-key-h">
          <h3 id="ai-key-h">OpenRouter key</h3>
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
                className={`ai-field${keyErr ? " is-bad" : ""}`}
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder="sk-or-v1-…"
                aria-label="OpenRouter API key"
                aria-invalid={!!keyErr}
                aria-describedby="ai-key-help"
                value={key}
                onChange={(e) => {
                  setKey(e.target.value);
                  setKeyErr(null);
                }}
              />
              <button className="ai-btn ai-btn--go" type="submit" disabled={savingKey || !key.trim()}>
                {savingKey ? "Saving…" : "Save key"}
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
              <p id="ai-key-help" className={`ai-help${keyErr ? " is-bad" : ""}`} role={keyErr ? "alert" : undefined}>
                {keyErr ?? "Create one at openrouter.ai → Keys. It’s stored in the macOS Keychain and never shown again."}
              </p>
            </form>
          ) : (
            <div className="ai-key-saved">
              <span className="ai-key-dots" aria-hidden="true">••••••••••••</span>
              <span className="ai-key-state">Saved in Keychain</span>
              <span className="ai-spacer" />
              <button className="ai-btn ai-btn--quiet" onClick={() => setReplacing(true)}>
                Replace…
              </button>
              <button
                className={`ai-btn ${confirmRemove ? "ai-btn--danger" : "ai-btn--quiet"}`}
                onClick={() => void removeKey()}
                onBlur={() => setConfirmRemove(false)}
                title="Deletes the key from the Keychain and hides every AI feature"
              >
                {confirmRemove ? "Remove — sure?" : "Remove"}
              </button>
            </div>
          )}
          {note && <p className="ai-note" role="status">{note}</p>}
        </section>

        {configured && (
          <>
            <ModelPicker current={status?.defaultModel ?? null} searchRef={modelSearch} />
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
                        <label className="ai-acc" title={on ? `AI can use mail from ${a.email} when you ask` : `Nothing from ${a.email} is sent to OpenRouter`}>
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
          </>
        )}
    </>
  );
  if (embedded) return <div className="ai-set ai-set--embedded">{body}</div>;
  return (
    <div className="modal-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal ai-set" role="dialog" aria-label="AI settings">
        <div className="modal-head">
          <h2>
            <IconQuill size={17} className="ai-set-mark" /> AI
          </h2>
          <button className="modal-close" onClick={onClose} title="Close (Esc)">
            <kbd>Esc</kbd>
          </button>
        </div>
        {body}
      </div>
    </div>
  );
}

function ModelPicker({ current, searchRef }: { current: string | null; searchRef: React.RefObject<HTMLInputElement | null> }) {
  const [models, setModels] = useState<AiModel[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const [saving, setSaving] = useState<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);

  const load = (refresh = false) => {
    setError(null);
    if (refresh) setRefreshing(true);
    api.aiModels(refresh).then(
      (m) => {
        setModels(m);
        setRefreshing(false);
      },
      (e) => {
        setRefreshing(false);
        setError(describeAiError(String(e?.code ?? ""), String(e?.message ?? ""))?.detail ?? "Couldn’t load the model list.");
      },
    );
  };
  useEffect(() => load(), []);

  const shown = useMemo(() => (models ? filterModels(models, q, current) : []), [models, q, current]);
  const cur = models?.find((m) => m.id === current);

  useEffect(() => {
    listRef.current?.querySelector(".is-active")?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const choose = async (m: AiModel) => {
    setSaving(m.id);
    try {
      await api.aiSettingsSet({ defaultModel: m.id });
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
            <span title={current}>{cur?.name ?? current}</span>
          ) : (
            <span className="ai-need">Pick one to start</span>
          )}
        </span>
      </h3>
      <div className="ai-model-search">
        <input
          ref={searchRef}
          className="ai-field"
          placeholder="Search models — e.g. haiku, gpt mini, free"
          aria-label="Search models"
          aria-controls="ai-model-list"
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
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
        <button className="ai-icon" onClick={() => load(true)} disabled={refreshing} title="Refresh the list from OpenRouter (cached for a day)" aria-label="Refresh model list">
          <span className={refreshing ? "ai-spin" : undefined}>
            <IconRefresh />
          </span>
        </button>
      </div>
      <div className="ai-model-cols" aria-hidden="true">
        <span>Model</span>
        <span title="Context window: how much text the model can read at once">Context</span>
        <span title="USD per million tokens, prompt (in) and reply (out)">Price / M tokens</span>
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
        <ul className="ai-models scroll" id="ai-model-list" role="listbox" ref={listRef} aria-label="Models">
          {shown.map((m, i) => (
            <li
              key={m.id}
              role="option"
              aria-selected={m.id === current}
              className={`ai-model${i === active ? " is-active" : ""}${m.id === current ? " is-current" : ""}`}
              onMouseMove={() => setActive(i)}
              onClick={() => void choose(m)}
              title={m.id}
            >
              <span className="ai-model-name">
                <span className="ai-model-title">{m.name.replace(/^[^:]+:\s*/, "")}</span>
                <span className="ai-model-id">{provider(m.id)}{m.id === current && " · default"}{saving === m.id && " · saving…"}</span>
              </span>
              <span className="ai-model-ctx" title={`${m.contextLength.toLocaleString("en-US")} tokens`}>{formatContext(m.contextLength)}</span>
              <span className={`ai-model-price${isFree(m) ? " is-free" : ""}`} title="Free models are often rate-limited and may log prompts">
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
