// Settings → Reading → Remote images (READ-3): the policy ("people you know" by default), its
// two rules with what they cover right now, and the always / never sender lists.

import { useEffect, useState } from "react";
import { readingApi, type ImageTrustInfo } from "../thread/readingApi";
import { refreshImagePolicy } from "../thread/threadCache";
import { normalizeAddress, type ImagePolicy, type SettingsValues } from "./schema";
import { useSettings } from "./store";
import { ChipList, Group, Row, SaveNote, Toggle, useSettingWriter } from "./ui";

export const IMAGE_POLICY_OPTIONS: { v: ImagePolicy; title: string; help: string }[] = [
  { v: "trusted", title: "Load for people you know (recommended)", help: "Your organisation and people you email often. Everyone else stays blocked until you load them." },
  { v: "block", title: "Block all", help: "Load them per message, or always for a sender, from the banner above the mail." },
  { v: "allow", title: "Load all", help: "Every message loads its images. Known tracking pixels are still removed." },
];

/** One short line on what the organisation rule can't check (no auth results in the mail DB). */
export const SPOOF_NOTE =
  "Peregrine can’t see sender authentication, so a forged sender in your domain or posing as someone you email often could still load images (not in Spam, and not with a Reply-To elsewhere).";

/** What “people you know” covers right now (the detected domains, the frequent count). */
export function trustSummary(info: ImageTrustInfo | null, min: number): { org: string; frequent: string } {
  const org = !info
    ? "Looking at your accounts…"
    : info.domains.length
      ? info.domains.join(", ")
      : "No organisation domain found (public providers such as gmail.com don’t count).";
  const n = info?.frequentCount ?? 0;
  const now = !info || !info.ready ? "Counting your sent mail…" : n === 1 ? "1 person right now." : `${n.toLocaleString("en-US")} people right now.`;
  return { org, frequent: `People you’ve sent mail to at least ${min === 1 ? "once" : `${min} times`}. ${now}` };
}

type ImageKey =
  | "reading.remoteImages"
  | "reading.trustOrganization"
  | "reading.trustFrequent"
  | "reading.trustFrequentMin"
  | "reading.imageAllowSenders"
  | "reading.imageBlockSenders";

/** `info`: seed (tests); otherwise `image_trust_info` is asked when the section opens. */
export function ImageSettings({ info: seed = null }: { info?: ImageTrustInfo | null }) {
  const { values } = useSettings();
  const policy = useSettingWriter();
  const allowList = useSettingWriter();
  const blockList = useSettingWriter();
  const [info, setInfo] = useState<ImageTrustInfo | null>(seed);
  const mode = values["reading.remoteImages"];
  const min = values["reading.trustFrequentMin"];
  const internal = values.internalDomains.join(",");
  useEffect(() => {
    let live = true;
    readingApi.imageTrustInfo().then(
      (i) => live && setInfo(i),
      () => live && setInfo({ domains: [], frequentCount: 0, ready: false }),
    );
    return () => {
      live = false;
    };
  }, [min, internal]);
  // Every image setting changes which render a conversation gets: re-render cached ones.
  const write = async <K extends ImageKey>(w: ReturnType<typeof useSettingWriter>, key: K, v: SettingsValues[K]) => {
    await w.write(key, v);
    refreshImagePolicy();
  };
  const sum = trustSummary(info, min);
  const freqOn = values["reading.trustFrequent"];
  return (
    <>
      <Group title="Remote images" id="set-img" aside={<SaveNote state={policy.state} />}>
        <div className="set-choices set-choices--3" role="radiogroup" aria-label="Remote images">
          {IMAGE_POLICY_OPTIONS.map((o) => (
            <label key={o.v} className={`set-choice${mode === o.v ? " is-on" : ""}`}>
              <input type="radio" name="set-img" value={o.v} checked={mode === o.v} onChange={() => void write(policy, "reading.remoteImages", o.v)} />
              <span className="set-choice-title">{o.title}</span>
              <span className="set-help">{o.help}</span>
            </label>
          ))}
        </div>
        {mode === "trusted" && (
          <div className="set-sub" role="group" aria-label="People you know">
            <Row title="Your organisation" help={sum.org}>
              <Toggle label="Load images from your organisation" checked={values["reading.trustOrganization"]} onChange={(v) => void write(policy, "reading.trustOrganization", v)} />
            </Row>
            <Row
              title="People you email often"
              help={sum.frequent}
              aside={
                <label className="set-inline">
                  At least
                  <select
                    className="set-field set-select set-select--sm"
                    aria-label="Sent messages before someone counts"
                    value={min}
                    disabled={!freqOn}
                    onChange={(e) => void write(policy, "reading.trustFrequentMin", Number(e.target.value))}
                  >
                    {Array.from({ length: 10 }, (_, i) => i + 1).map((n) => (
                      <option key={n} value={n}>
                        {n}
                      </option>
                    ))}
                  </select>
                  sent {min === 1 ? "message" : "messages"}
                </label>
              }
            >
              <Toggle label="Load images from people you email often" checked={freqOn} onChange={(v) => void write(policy, "reading.trustFrequent", v)} />
            </Row>
            <p className="set-help set-help--note">{SPOOF_NOTE}</p>
          </div>
        )}
      </Group>
      <Group title="Always load images from" id="set-allow" aside={<SaveNote state={allowList.state} />}>
        <p className="set-help set-help--lead">
          {mode === "allow" ? "Images load for everyone right now; this list applies when you switch back." : "Senders you trust. Add one here or with “Always for …” on a message."}
        </p>
        <ChipList
          label="Senders whose images load"
          values={values["reading.imageAllowSenders"]}
          onChange={(v) => void write(allowList, "reading.imageAllowSenders", v)}
          normalize={normalizeAddress}
          placeholder="name@example.com"
          invalidText={(s) => `“${s}” isn’t an email address.`}
          empty="No senders yet."
        />
      </Group>
      <Group title="Never load images from" id="set-block" aside={<SaveNote state={blockList.state} />}>
        <p className="set-help set-help--lead">Overrides everything above. Add one here or with “Never for …” on a message.</p>
        <ChipList
          label="Senders whose images never load"
          values={values["reading.imageBlockSenders"]}
          onChange={(v) => void write(blockList, "reading.imageBlockSenders", v)}
          normalize={normalizeAddress}
          placeholder="name@example.com"
          invalidText={(s) => `“${s}” isn’t an email address.`}
          empty="No senders."
        />
      </Group>
    </>
  );
}
