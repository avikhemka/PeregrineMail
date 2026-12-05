// Settings › Reading › Progress and celebration (docs/delight-and-focus.md §12).

import { useState } from "react";
import { registerSettingsGroup } from "../settings/registry";
import { Row, Segmented, useSetting } from "../settings/ui";
import { activityApi } from "./api";
import { HowWeCountButton } from "./HowWeCount";
import { ledger } from "./ledger";
import { applyMotion } from "./momentum";
import { resetSummary } from "./summary";

registerSettingsGroup({
  id: "reading.delight",
  section: "reading",
  order: 45,
  title: "Progress and celebration",
  rows: [
    {
      id: "reading.delightLevel",
      label: "Progress and celebration",
      tip: "Quiet keeps the numbers without motion; Off also stops counting, so Your week will have a gap.",
      keywords: ["delight", "celebration", "progress", "animation", "motion", "time saved", "bought back"],
      keys: ["delight.level"],
      palette: true,
    },
    {
      id: "reading.delightBaseline",
      label: "Time bought back compared with",
      tip: "The mouse in a typical web mail client, keyboard shortcuts, or no estimate at all.",
      keywords: ["time saved", "estimate", "how we count"],
      keys: ["delight.baseline"],
    },
    {
      id: "reading.delightToday",
      label: "Today line in the sidebar",
      tip: "What you got through today, under the sidebar.",
      keywords: ["today", "sidebar", "handled"],
      keys: ["delight.today"],
    },
    {
      id: "reading.delightClear",
      label: "Clear activity history",
      tip: "Deletes the counts behind Today, Your week and time bought back.",
      keywords: ["activity", "history", "clear", "privacy"],
    },
  ],
  render: () => <DelightSettings />,
});

function DelightSettings() {
  const lvl = useSetting("delight.level");
  const base = useSetting("delight.baseline");
  const today = useSetting("delight.today");
  const [confirm, setConfirm] = useState(false);
  const [cleared, setCleared] = useState(false);
  return (
    <>
      <Row id="reading.delightLevel" state={lvl.state}>
        <Segmented<"full" | "quiet" | "off">
          label="Progress and celebration"
          value={lvl.value}
          onChange={(v) => {
            void lvl.set(v).then(applyMotion);
          }}
          options={[
            { value: "full", label: "Full" },
            { value: "quiet", label: "Quiet" },
            { value: "off", label: "Off" },
          ]}
        />
      </Row>
      <Row id="reading.delightBaseline" state={base.state} menu={<HowWeCountButton />}>
        <Segmented<"mouse" | "shortcuts" | "none">
          label="Time bought back compared with"
          value={base.value}
          onChange={(v) => void base.set(v)}
          options={[
            { value: "mouse", label: "The mouse" },
            { value: "shortcuts", label: "Keyboard shortcuts" },
            { value: "none", label: "Don’t estimate time" },
          ]}
        />
      </Row>
      <Row id="reading.delightToday" state={today.state}>
        <Segmented<"on" | "off">
          label="Today line in the sidebar"
          value={today.value ? "on" : "off"}
          onChange={(v) => void today.set(v === "on")}
          options={[
            { value: "on", label: "Show" },
            { value: "off", label: "Hide" },
          ]}
        />
      </Row>
      <Row id="reading.delightClear">
        {confirm ? (
          <span className="dl-confirm">
            <span>This can’t be undone.</span>
            <button
              type="button"
              className="set-btn set-btn--danger"
              data-tip="Delete the activity counts"
              onClick={() => {
                ledger.clear();
                resetSummary();
                void activityApi.clear().then(() => setCleared(true));
                setConfirm(false);
              }}
            >
              Clear
            </button>
            <button type="button" className="set-btn" data-tip="Keep the history" onClick={() => setConfirm(false)}>
              Cancel
            </button>
          </span>
        ) : (
          <button type="button" className="set-btn" data-tip="Delete the counts behind Today, Your week and time bought back" onClick={() => setConfirm(true)}>
            {cleared ? "Cleared" : "Clear activity history"}
          </button>
        )}
      </Row>
    </>
  );
}
