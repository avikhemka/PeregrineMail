// Settings › AI: the provider (OpenRouter or the Claude API) and its key. A key goes straight to
// the Keychain (ai_key_set) and is never read back: the row only knows "a key is saved". Each
// provider keeps its own key, default model and per-job models.

import { useRef, useState } from "react";
import { api, type AiProvider } from "../../../lib/api";
import { registerSettingsGroup } from "../../settings/registry";
import { Confirm, Empty, Row, RowMenu, useSaver } from "../../settings/ui";
import { activeProvider, checkKey, PROVIDER_INFO, PROVIDERS, providerStatus } from "../settingsForm";
import { refreshAiStatus, useAiStatus } from "../store";
import { setPickedProvider, useAiSettingsCtx } from "./state";
import { bumpKeyGen } from "./usage";

registerSettingsGroup({
  id: "ai.provider",
  section: "ai",
  order: 10,
  rows: [
    { id: "ai.provider", label: "Provider", tip: "Where AI requests go; nothing else leaves your Mac.", keywords: ["openrouter", "claude", "anthropic"], keys: ["ai.provider"] },
    { id: "ai.key", label: "API key", tip: "Kept in the macOS Keychain and never shown again.", keywords: ["openrouter key", "claude key", "token", "keychain"], palette: true },
  ],
  render: () => <ProviderRows />,
});

let switchSeq = 0;

function ProviderRows() {
  const status = useAiStatus();
  const { provider: prov, configured } = useAiSettingsCtx();
  const info = PROVIDER_INFO[prov];
  const sw = useSaver();
  const key = useSaver();
  const [replacing, setReplacing] = useState(false);
  const [text, setText] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [unchecked, setUnchecked] = useState(false);
  const field = useRef<HTMLInputElement>(null);

  const switchTo = (p: AiProvider) => {
    if (p === prov) return;
    setPickedProvider(p);
    setReplacing(false);
    setText(""); // a half-typed key never follows to the other provider
    setConfirm(false);
    key.clear();
    // Only the latest switch settles the optimistic choice (quick ← → presses overlap).
    const seq = ++switchSeq;
    void sw.run(() =>
      api
        .aiSettingsSet({ provider: p })
        .then(refreshAiStatus)
        .then(
          () => {
            if (seq === switchSeq) setPickedProvider(null);
          },
          (e) => {
            if (seq === switchSeq) setPickedProvider(null);
            throw e;
          },
        ),
    );
  };

  const save = async () => {
    const c = checkKey(text, prov);
    if (!c.ok) {
      key.fail(c.reason);
      field.current?.focus();
      return;
    }
    const ok = await key.run(async () => {
      try {
        const r = await api.aiKeySet(c.key, prov);
        setUnchecked(prov === "anthropic" && !r?.verified);
      } catch (e) {
        const err = e as { code?: string; message?: string };
        throw { message: err?.code === "invalid-key" || err?.code === "forbidden" ? (err.message ?? "The key was rejected.") : String(err?.message ?? e) };
      }
      bumpKeyGen();
      setText(""); // never kept, never echoed
      setReplacing(false);
      await refreshAiStatus();
    });
    if (ok) setTimeout(() => (document.querySelector('[data-jump="ai.model"]') as HTMLElement | null)?.focus(), 0);
    else field.current?.focus();
  };

  const remove = () =>
    void key.run(async () => {
      setConfirm(false);
      await api.aiKeySet(null, prov);
      bumpKeyGen();
      await refreshAiStatus();
    });

  const showField = !configured || replacing;
  return (
    <>
      <Row id="ai.provider" state={sw.state} menu={showField ? undefined : <RowMenu label="" items={[]} keepSlot />}>
        <div
          className="set-seg"
          role="radiogroup"
          aria-label="Provider"
          onKeyDown={(e) => {
            if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
            e.preventDefault();
            e.stopPropagation();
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
                className={on ? "is-on" : undefined}
                onClick={() => switchTo(p)}
                data-tip={has ? "Key saved" : "No key yet"}
              >
                {PROVIDER_INFO[p].label}
                <span className={`set-keydot${has ? " has-key" : ""}`} aria-label={has ? "key saved" : "no key"} />
              </button>
            );
          })}
        </div>
      </Row>
      {confirm ? (
        <Confirm
          text={`Remove the ${info.keyName}?${prov === activeProvider(status) ? " AI hides until there is a key again." : ""}`}
          action="Remove"
          onCancel={() => setConfirm(false)}
          onConfirm={remove}
        />
      ) : showField ? (
        <Row id="ai.key" label={info.keyName} tip={info.keyHelp} state={key.state}>
          <form
            className="set-inline"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape" && replacing) {
                e.preventDefault();
                e.stopPropagation();
                setReplacing(false);
                setText("");
                key.clear();
              }
            }}
          >
            <input
              ref={field}
              // Replace…: the field mounts with the cursor in it (keyboard-first).
              autoFocus={replacing}
              data-jump="ai.key"
              className={`set-field set-field--text${key.state.kind === "error" ? " is-bad" : ""}`}
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder={info.placeholder}
              aria-label={`${info.label} API key`}
              aria-invalid={key.state.kind === "error"}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                if (key.state.kind === "error") key.clear();
              }}
            />
            <button className="set-btn set-btn--go" type="submit" disabled={key.state.kind === "saving" || !text.trim()}>
              {key.state.kind === "saving" ? (prov === "anthropic" ? "Checking…" : "Saving…") : "Save"}
            </button>
          </form>
        </Row>
      ) : (
        <Row
          id="ai.key"
          label={info.keyName}
          state={key.state}
          value={unchecked ? <span data-tip="It will be checked on first use.">Saved, not yet checked</span> : "Saved"}
          menu={<RowMenu label={`More for the ${info.keyName}`} shown items={[{ label: "Remove…", danger: true, onSelect: () => setConfirm(true) }]} />}
        >
          <button type="button" className="set-btn" data-jump="ai.key" onClick={() => setReplacing(true)}>
            Replace…
          </button>
        </Row>
      )}
      {!configured && <Empty>Add a key to turn on AI.</Empty>}
    </>
  );
}
