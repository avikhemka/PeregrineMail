// Settings › Reading › Progress and celebration (docs/delight-and-focus.md §12).

import { useState } from "react";
import { registerSettingsGroup } from "../settings/registry";
import { Row, Segmented, useSetting } from "../settings/ui";
import { activityApi } from "./api";
import { HowWeCountButton } from "./HowWeCount";
import { ledger } from "./ledger";
import { applyMotion } from "./momentum";
import { resetSummary } from "./summary";
import { insightsApi } from "../insights/api";
import { insightsStore } from "../insights/store";
import { insights as icopy } from "./copy";
import { localDay } from "./api";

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
    // docs/insights.md §5.5: sub-heading "Insights".
    {
      id: "reading.insightsEnabled",
      label: "Insights",
      tip: "Turns off the Insights page and stops reading your mail history for it.",
      keywords: ["insights", "stats", "progress", "year", "reply time", "records"],
      keys: ["insights.enabled"],
      palette: true,
    },
    {
      id: "reading.insightsPeople",
      label: "Who fills your inbox",
      tip: "The two people lists in Insights, worked out on this Mac when the page opens and never saved.",
      keywords: ["insights", "senders", "people"],
      keys: ["insights.people"],
    },
    {
      id: "reading.insightsRecap",
      label: "Last week line",
      tip: "A one-line recap of last week, the first time you open Insights in a new week.",
      keywords: ["insights", "recap", "last week"],
      keys: ["insights.recap"],
    },
    {
      id: "reading.insightsRebuild",
      label: "Rebuild mail history",
      tip: "Empties Insights' mail history and reads it again the next time the page opens.",
      keywords: ["insights", "rebuild", "mail history"],
    },
  ],
  render: () => <DelightSettings />,
});

function DelightSettings() {
  const ins = useSetting("insights.enabled");
  const people = useSetting("insights.people");
  const recap = useSetting("insights.recap");
  const [rebuilt, setRebuilt] = useState(false);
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
            // Insights: an off stretch never breaks the best run (docs/insights.md §3 card 7).
            void insightsApi.note({ kind: "level", level: v, today: localDay() }).catch(() => {});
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
            { value: "shortcuts", label: "Shortcuts" },
            { value: "none", label: "No estimate" },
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
            <span>This clears your Insights history too. It can’t be undone.</span>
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
      <h3 className="set-group-h" style={{ marginTop: 14 }}>
        Insights
      </h3>
      <Row
        id="reading.insightsEnabled"
        state={ins.state}
        menu={
          ins.value ? (
            <button type="button" className="set-btn" data-tip="Open the Insights page" data-cmd="go.insights" onClick={() => insightsStore.show()}>
              {icopy.openInsights}
            </button>
          ) : undefined
        }
      >
        <Segmented<"on" | "off">
          label="Insights"
          value={ins.value ? "on" : "off"}
          onChange={(v) => {
            void ins.set(v === "on");
            if (v === "off") void insightsApi.reset(true).catch(() => {});
          }}
          options={[
            { value: "on", label: "On" },
            { value: "off", label: "Off" },
          ]}
        />
      </Row>
      <Row id="reading.insightsPeople" state={people.state}>
        <Segmented<"on" | "off">
          label="Who fills your inbox"
          value={people.value ? "on" : "off"}
          onChange={(v) => void people.set(v === "on")}
          options={[
            { value: "on", label: "Show" },
            { value: "off", label: "Hide" },
          ]}
        />
      </Row>
      <Row id="reading.insightsRecap" state={recap.state}>
        <Segmented<"on" | "off">
          label="Last week line"
          value={recap.value ? "on" : "off"}
          onChange={(v) => void recap.set(v === "on")}
          options={[
            { value: "on", label: "Show" },
            { value: "off", label: "Hide" },
          ]}
        />
      </Row>
      <Row id="reading.insightsRebuild">
        <button
          type="button"
          className="set-btn"
          data-tip="Empty Insights' mail history; it is read again when the page next opens"
          onClick={() => {
            void insightsApi.reset(false).then(() => setRebuilt(true)).catch(() => {});
          }}
        >
          {rebuilt ? "Will rebuild on the next open" : "Rebuild mail history"}
        </button>
      </Row>
    </>
  );
}
