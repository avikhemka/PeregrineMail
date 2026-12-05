// How we count (docs/delight-and-focus.md §7): the model in plain words, its table (the same
// rows the estimate is computed from), its version, and the open time measured on this Mac.

import { useCommand } from "../../app/keyboard";
import { getSetting } from "../settings/store";
import { copy } from "./copy";
import { closePopover, openPopover } from "./popovers";
import { medianOpenMs } from "./summary";
import { MODEL_ROWS, TIME_MODEL_V } from "./timeModel";

/** The ⓘ beside a time figure. */
export function HowWeCountButton() {
  return (
    <button
      type="button"
      className="dl-info"
      data-tip="How we count"
      aria-label="How we count"
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => {
        e.stopPropagation();
        openPopover("how");
      }}
    >
      i
    </button>
  );
}

export function HowWeCount() {
  useCommand("nav.back", () => {
    closePopover();
    return true;
  });
  const baseline = (() => {
    try {
      return getSetting("delight.baseline");
    } catch {
      return "mouse";
    }
  })();
  const ms = medianOpenMs();
  return (
    <div className="dl-pop dl-pop--how" role="dialog" aria-label="How we count" onMouseDown={(e) => e.stopPropagation()}>
      <div className="dl-pop-head">
        <span className="dl-pop-title">How we count</span>
        <button type="button" className="dl-pop-x" data-tip="Close" data-cmd="nav.back" aria-label="Close" onClick={closePopover}>
          <kbd>Esc</kbd>
        </button>
      </div>
      <p className="dl-pop-text">{baseline === "shortcuts" ? copy.howWeCountShortcuts : copy.howWeCount}</p>
      <table className="dl-model">
        <thead>
          <tr>
            <th>What you did</th>
            <th>With the mouse elsewhere</th>
            <th>Saved</th>
          </tr>
        </thead>
        <tbody>
          {MODEL_ROWS.map((r) => (
            <tr key={r.id} data-model-row={r.id}>
              <td>{r.event}</td>
              <td>{r.mouse}</td>
              <td className="dl-num">{r.secs === null ? (r.id === "bulk" ? "once" : "not counted") : `${r.secs} s${r.clicks ? ` · ${r.clicks} click${r.clicks > 1 ? "s" : ""}` : ""}`}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="dl-pop-foot">
        Model v{TIME_MODEL_V}. Rounded down.{ms !== null ? ` ${copy.measured(ms)}` : ""}
      </p>
    </div>
  );
}
