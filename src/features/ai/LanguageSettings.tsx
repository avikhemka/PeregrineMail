// Settings → AI → Languages (owner request, 4 Dec 2026): summaries are always written in one
// language (English by default) whatever the mail's language, and Translate translates into
// one ("Translate to", English by default). "Offer translation" shows the quiet "Written in
// Nepali · Translate" line; detection runs on this Mac and nothing is sent until you press it.

import { useState } from "react";
import { setSetting, useSettings } from "../settings/store";
import { AI_LANGUAGES } from "../settings/schema";

function LanguageSelect({ id, label, help, value, onChange }: { id: string; label: string; help: string; value: string; onChange: (v: string) => void }) {
  // A language set in settings.json that is not in the list still shows as chosen.
  const options = AI_LANGUAGES.includes(value) ? AI_LANGUAGES : [value, ...AI_LANGUAGES];
  return (
    <label className="ai-acc ai-auto-row" htmlFor={id}>
      <span className="ai-auto-label">
        {label}
        <span className="ai-auto-sub">{help}</span>
      </span>
      <span className="ai-spacer" />
      <select id={id} className="ai-lang-select" value={value} onChange={(e) => onChange(e.target.value)}>
        {options.map((l) => (
          <option key={l} value={l}>
            {l}
          </option>
        ))}
      </select>
    </label>
  );
}

export function LanguageSettings() {
  const { values } = useSettings();
  const [err, setErr] = useState<string | null>(null);
  const set = async <K extends "ai.summaryLanguage" | "ai.translateTo" | "ai.offerTranslation">(key: K, v: (typeof values)[K]) => {
    const r = await setSetting(key, v);
    setErr(r.ok ? null : r.reason);
  };
  return (
    <section className="ai-set-sec ai-lang" aria-labelledby="ai-lang-h">
      <h3 id="ai-lang-h">Languages</h3>
      <LanguageSelect
        id="ai-summary-language"
        label="Summary language"
        help="Summaries and Ask-your-inbox answers are written in it, whatever language the mail is in."
        value={values["ai.summaryLanguage"] || "English"}
        onChange={(v) => void set("ai.summaryLanguage", v)}
      />
      <LanguageSelect
        id="ai-translate-to"
        label="Translate to"
        help="Translate (⇧T) turns a conversation into this language, using the model chosen for Translation."
        value={values["ai.translateTo"] || "English"}
        onChange={(v) => void set("ai.translateTo", v)}
      />
      <label className="ai-acc ai-auto-row">
        <span className="ai-auto-label">
          Offer translation
          <span className="ai-auto-sub">Mail in another language shows “Translate” above it. The language is detected on this Mac; nothing is sent until you press it.</span>
        </span>
        <span className="ai-spacer" />
        <span className="ai-switch ai-switch--only">
          <input
            type="checkbox"
            aria-label="Offer to translate mail in another language"
            checked={values["ai.offerTranslation"] !== false}
            onChange={(e) => void set("ai.offerTranslation", e.target.checked)}
          />
          <span className="ai-switch-track" aria-hidden="true" />
        </span>
      </label>
      {err && (
        <p className="ai-help is-bad" role="alert">
          {err}
        </p>
      )}
    </section>
  );
}
