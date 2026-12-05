// Settings › AI › Language: the language summaries are written in, what Translate turns mail into,
// and whether mail in another language offers Translate (detected on this Mac).

import { registerSettingsGroup } from "../../settings/registry";
import { AI_LANGUAGES } from "../../settings/schema";
import { Row, Select, Switch, useSetting } from "../../settings/ui";

registerSettingsGroup({
  id: "ai.language",
  section: "ai",
  order: 40,
  title: "Language",
  when: (c) => c.ai.configured,
  fallback: "ai.key",
  rows: [
    { id: "ai.summaryLanguage", label: "Summary language", tip: "Summaries and answers are written in it, whatever the mail’s language.", keywords: ["language", "summaries"], keys: ["ai.summaryLanguage"] },
    { id: "ai.translateTo", label: "Translate to", tip: "The language ⇧T translates a conversation into.", keywords: ["translation", "language"], keys: ["ai.translateTo"] },
    { id: "ai.offerTranslation", label: "Offer translation", tip: "Shows Translate on mail that isn’t in your language.", keywords: ["translate", "foreign"], keys: ["ai.offerTranslation"] },
  ],
  render: () => <Language />,
});

/** The listed languages, with one set in settings.json that isn't listed kept as chosen. */
const langOptions = (v: string) => (AI_LANGUAGES.includes(v) ? AI_LANGUAGES : [v, ...AI_LANGUAGES]).map((l) => ({ value: l, label: l }));

function Language() {
  const sum = useSetting("ai.summaryLanguage");
  const to = useSetting("ai.translateTo");
  const offer = useSetting("ai.offerTranslation");
  return (
    <>
      <Row id="ai.summaryLanguage" state={sum.state}>
        <Select label="Summary language" value={sum.value || "English"} options={langOptions(sum.value || "English")} onChange={(v) => void sum.set(v)} />
      </Row>
      <Row id="ai.translateTo" state={to.state}>
        <Select label="Translate to" value={to.value || "English"} options={langOptions(to.value || "English")} onChange={(v) => void to.set(v)} />
      </Row>
      <Row id="ai.offerTranslation" state={offer.state}>
        <Switch label="Offer to translate mail in another language" checked={offer.value !== false} onChange={(v) => void offer.set(v)} />
      </Row>
    </>
  );
}
