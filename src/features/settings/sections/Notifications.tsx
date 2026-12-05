// Settings › Notifications (NAV-7): notifications on or off, which splits notify (each split's
// unread count and rule error on its row), and the split editor.

import { useMemo } from "react";
import { keymap } from "../../../lib/keys";
import { useSplits } from "../../splits/useSplits";
import { registerSettingsGroup } from "../registry";
import { shellCallbacks } from "../shell";
import { Empty, Row, Skeleton, Switch, useSetting } from "../ui";

registerSettingsGroup({
  id: "notify.main",
  section: "notifications",
  order: 10,
  rows: [{ id: "notify.enabled", label: "Notifications", tip: "One banner per new conversation in the splits below; muted ones never notify.", keywords: ["banner", "alert", "dock badge"], keys: ["notify.enabled"], palette: true }],
  render: () => <Enabled />,
});

registerSettingsGroup({
  id: "notify.for",
  section: "notifications",
  order: 20,
  title: "Notify for",
  rows: [
    { id: "notify.splits", label: "Everything in the inbox", tip: "Every new conversation, whatever its split.", keywords: ["splits", "inbox", "notify for"], keys: ["notify.splits"] },
    { id: "notify.editSplits", label: "Splits", tip: "Opens the split editor and closes Settings.", keywords: ["split editor", "tabs", "new split"] },
  ],
  render: () => <NotifyFor />,
});

function Enabled() {
  const on = useSetting("notify.enabled");
  return (
    <Row id="notify.enabled" state={on.state}>
      <Switch label="Show notifications" checked={on.value} onChange={(v) => void on.set(v)} />
    </Row>
  );
}

function NotifyFor() {
  const enabled = useSetting("notify.enabled").value;
  const which = useSetting("notify.splits");
  const { splits } = useSplits();
  const chosen = which.value.map((s) => s.toLowerCase());
  const all = chosen.includes("inbox");
  const picks = useMemo(() => (splits ?? []).map((s) => ({ id: s.id, name: s.id === "other" ? "Other" : s.name, unread: s.unread, error: s.error })), [splits]);
  const isOn = (p: { id: string; name: string }) => all || chosen.includes(p.id.toLowerCase()) || chosen.includes(p.name.toLowerCase());
  const toggle = (p: { id: string; name: string }, v: boolean) => {
    const keep = which.value.filter((s) => s.toLowerCase() !== p.id.toLowerCase() && s.toLowerCase() !== p.name.toLowerCase() && s.toLowerCase() !== "inbox");
    const base = all ? picks.map((x) => x.id).filter((id) => id !== p.id) : keep;
    void which.set(v ? [...base, p.id] : base);
  };
  const open = (cmd: "splits.edit" | "splits.new") => {
    shellCallbacks.close();
    setTimeout(() => keymap.run(cmd), 0);
  };
  return (
    <>
      {splits === null ? (
        <Skeleton label="Loading splits" />
      ) : (
        <>
          <Row id="notify.splits" state={which.state}>
            <Switch label="Everything in the inbox" disabled={!enabled} checked={all} onChange={(v) => void which.set(v ? ["inbox"] : [])} />
          </Row>
          {picks.map((p) => (
            <Row
              key={p.id}
              id={`notify.split:${p.id}`}
              label={p.name}
              tip={null}
              nested
              value={
                <>
                  {p.error && (
                    <span className="set-pill set-pill--warn" data-tip={p.error}>
                      Rule error
                    </span>
                  )}
                  {p.unread > 0 && `${p.unread.toLocaleString("en-US")} unread`}
                </>
              }
            >
              <Switch label={`Notify for ${p.name}`} disabled={!enabled || all} checked={isOn(p)} onChange={(v) => toggle(p, v)} />
            </Row>
          ))}
          {enabled && !all && chosen.length === 0 && <Empty>No splits are on, so nothing will notify you.</Empty>}
        </>
      )}
      <Row id="notify.editSplits">
        <button type="button" className="set-btn set-btn--quiet" onClick={() => open("splits.new")}>
          New split…
        </button>
        <button type="button" className="set-btn" onClick={() => open("splits.edit")}>
          Edit…
        </button>
      </Row>
    </>
  );
}
