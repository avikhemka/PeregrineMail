// Settings › What's New: the release notes, and whether they open after an update.

import { registerSettingsGroup } from "../registry";
import { Switch, useSetting } from "../ui";
import { WhatsNew } from "../WhatsNew";

registerSettingsGroup({
  id: "whatsnew.list",
  section: "whatsnew",
  order: 10,
  bare: true,
  rows: [
    { id: "whatsnew.show", label: "Show after updates", tip: "Opens the release notes once after each update.", keywords: ["release notes", "changelog", "update"], keys: ["app.showWhatsNew"] },
    { id: "whatsnew.list", label: "Release notes", keywords: ["changelog", "version", "what's new"] },
  ],
  action: () => <ShowAfterUpdates />,
  render: () => <WhatsNew />,
});

function ShowAfterUpdates() {
  const s = useSetting("app.showWhatsNew");
  return (
    <span className="set-row set-row--head" data-setting-id="whatsnew.show">
      <span className="set-row-line">
        <span className="set-row-label" data-tip="Opens the release notes once after each update.">
          <span className="set-row-text">Show after updates</span>
        </span>
        <span className="set-row-ctl">
          {s.state.kind === "ok" && <span className="set-tick" role="img" aria-label="Saved" />}
          <Switch label="Show what’s new after updates" checked={s.value} onChange={(v) => void s.set(v)} />
        </span>
      </span>
      {s.state.kind === "error" && (
        <span className="set-row-err" role="alert">
          {s.state.reason}
        </span>
      )}
    </span>
  );
}
