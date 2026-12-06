// Settings › Reading: mark as read, remote images (READ-3: "people you know" by default, its two
// rules) and, folded, the always / never sender lists.

import { useEffect, useState } from "react";
import { readingApi, type ImageTrustInfo } from "../../thread/readingApi";
import { refreshImagePolicy } from "../../thread/threadCache";
import { registerSettingsGroup } from "../registry";
import { normalizeAddress, type ImagePolicy, type PaneReadDelay, type SettingKey, type SettingsValues } from "../schema";
import { useSettings } from "../store";
import { ChipList, Fold, Row, Segmented, Select, Switch, useSetting } from "../ui";

/** Reading pane mark-as-read delay (docs/reading-pane.md §6). */
export const PANE_READ_OPTIONS: { value: PaneReadDelay; label: string }[] = [
  { value: 0, label: "Right away" },
  { value: 1, label: "After 1 second" },
  { value: 2, label: "After 2 seconds" },
  { value: 5, label: "After 5 seconds" },
  { value: null, label: "Only when I open it ↵" },
];

export const IMAGE_POLICY_OPTIONS: { value: ImagePolicy; label: string }[] = [
  { value: "allow", label: "Always" },
  { value: "trusted", label: "People you know" },
  { value: "block", label: "Never" },
];

/** The organisation rule's tip: what it does, and the domains it covers right now. */
export function orgTip(info: ImageTrustInfo | null): string {
  const base = "Mail from your domains; a forged sender in them could still load images.";
  if (!info) return base;
  return info.domains.length ? `${base}\nNow: ${info.domains.join(", ")}` : `${base}\nNo organisation domain found (gmail.com and the like don’t count).`;
}

/** The frequent rule's muted value: how many people it covers right now. */
export function frequentValue(info: ImageTrustInfo | null): string | undefined {
  if (!info?.ready) return undefined;
  return info.frequentCount === 1 ? "1 person" : `${info.frequentCount.toLocaleString("en-US")} people`;
}

registerSettingsGroup({
  id: "reading.main",
  section: "reading",
  order: 10,
  rows: [
    { id: "reading.markRead", label: "Mark as read when opened", tip: "U marks a conversation unread again.", keywords: ["unread"], keys: ["reading.markReadOnOpen"] },
    { id: "reading.paneMarkRead", label: "In the reading pane", tip: "When a conversation shown beside the list counts as read.", keywords: ["unread", "preview", "reading pane", "delay"], keys: ["reading.paneMarkReadAfter"], parent: "reading.markRead" },
    { id: "reading.images", label: "Load remote images", tip: "Remote images can tell senders when and where you opened their mail.", keywords: ["tracking", "pixels", "privacy", "pictures"], keys: ["reading.remoteImages"], palette: true },
    { id: "reading.imagesOrg", label: "From your domains", tip: "Mail from your domains; a forged sender in them could still load images.", keywords: ["organisation", "organization", "images"], keys: ["reading.trustOrganization"], parent: "reading.images" },
    { id: "reading.imagesFrequent", label: "From people you email often", tip: "People you’ve sent at least this many messages to.", keywords: ["images", "frequent"], keys: ["reading.trustFrequent", "reading.trustFrequentMin"], parent: "reading.images" },
    { id: "reading.imagesAllow", label: "Always load from", tip: "Addresses whose images always load.", keywords: ["images", "allow", "trusted senders"], fold: "reading.exceptions", keys: ["reading.imageAllowSenders"] },
    { id: "reading.imagesBlock", label: "Never load from", tip: "Addresses whose images never load, whatever the rules above.", keywords: ["images", "block"], fold: "reading.exceptions", keys: ["reading.imageBlockSenders"] },
  ],
  render: () => <Reading />,
});

type ImageKey = "reading.remoteImages" | "reading.trustOrganization" | "reading.trustFrequent" | "reading.trustFrequentMin" | "reading.imageAllowSenders" | "reading.imageBlockSenders";

/** Every image setting changes which render a conversation gets: re-render cached ones. */
function useImageSetting<K extends ImageKey>(key: K) {
  const s = useSetting(key);
  return { ...s, set: (v: SettingsValues[K]) => s.set(v).then((ok) => (refreshImagePolicy(), ok)) };
}

function Reading() {
  const markRead = useSetting("reading.markReadOnOpen");
  const paneRead = useSetting("reading.paneMarkReadAfter");
  const mode = useImageSetting("reading.remoteImages");
  const org = useImageSetting("reading.trustOrganization");
  const freq = useImageSetting("reading.trustFrequent");
  const min = useImageSetting("reading.trustFrequentMin");
  const allow = useImageSetting("reading.imageAllowSenders");
  const block = useImageSetting("reading.imageBlockSenders");
  const { values } = useSettings();
  const [info, setInfo] = useState<ImageTrustInfo | null>(null);
  const internal = values.internalDomains.join(",");
  useEffect(() => {
    if (mode.value !== "trusted") return;
    let live = true;
    readingApi.imageTrustInfo().then(
      (i) => live && setInfo(i),
      () => live && setInfo({ domains: [], frequentCount: 0, ready: false }),
    );
    return () => {
      live = false;
    };
  }, [min.value, internal, mode.value]);
  const minState = min.state.kind === "idle" ? freq.state : min.state;
  return (
    <>
      <Row id="reading.markRead" state={markRead.state}>
        <Switch label="Mark as read when opened" checked={markRead.value} onChange={(v) => void markRead.set(v)} />
      </Row>
      {markRead.value && (
        <Row id="reading.paneMarkRead" nested state={paneRead.state}>
          <Select<PaneReadDelay>
            label="In the reading pane"
            value={paneRead.value}
            options={PANE_READ_OPTIONS}
            onChange={(v) => void paneRead.set(v)}
          />
        </Row>
      )}
      <Row id="reading.images" state={mode.state}>
        <Segmented<ImagePolicy> label="Load remote images" value={mode.value} options={IMAGE_POLICY_OPTIONS} onChange={(v) => void mode.set(v)} />
      </Row>
      {mode.value === "trusted" && (
        <>
          <Row id="reading.imagesOrg" nested tip={orgTip(info)} state={org.state}>
            <Switch label="Load images from your domains" checked={org.value} onChange={(v) => void org.set(v)} />
          </Row>
          <Row id="reading.imagesFrequent" nested value={freq.value ? frequentValue(info) : undefined} state={minState}>
            <span className="set-inline" aria-disabled={!freq.value || undefined}>
              after
              <Select<number>
                size="xs"
                label="Sent messages before someone counts"
                value={min.value}
                disabled={!freq.value}
                options={Array.from({ length: 10 }, (_, i) => ({ value: i + 1, label: String(i + 1) }))}
                onChange={(v) => void min.set(v)}
              />
              sent
            </span>
            <Switch label="Load images from people you email often" checked={freq.value} onChange={(v) => void freq.set(v)} />
          </Row>
        </>
      )}
      <Fold id="reading.exceptions" label="Exceptions" count={countOf(values, ["reading.imageAllowSenders", "reading.imageBlockSenders"])}>
        {() => (
          <>
            <SenderList id="reading.imagesAllow" s={allow} label="Senders whose images load" />
            <SenderList id="reading.imagesBlock" s={block} label="Senders whose images never load" />
          </>
        )}
      </Fold>
    </>
  );
}

function countOf(values: SettingsValues, keys: SettingKey[]): number | undefined {
  const n = keys.reduce((a, k) => a + ((values[k] as unknown[]) ?? []).length, 0);
  return n || undefined;
}

function SenderList({ id, s, label }: { id: string; s: ReturnType<typeof useImageSetting<"reading.imageAllowSenders">>; label: string }) {
  return (
    <Row
      id={id}
      state={s.state}
      below={<ChipList label={label} values={s.value} onChange={(v) => void s.set(v)} normalize={normalizeAddress} placeholder="name@example.com" invalidText={(x) => `“${x}” isn’t an email address.`} empty="None" />}
    />
  );
}
