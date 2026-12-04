// Split tabs above the inbox list (SPL-1): name + unread count, Tab / ⇧Tab move
// between them. The active tab carries the accent (it is where you are).
// Editing is one quiet affordance at the end of the strip.

import { memo } from "react";
import { displayKeys, keymap } from "../../lib/keys";
import type { SplitSummary } from "./api";
import { describeRule } from "./rules";
import "./splits.css";

interface Props {
  splits: SplitSummary[];
  active: string;
  onSelect: (id: string) => void;
  onEdit: () => void;
  names?: Parameters<typeof describeRule>[1];
}

export const SplitTabs = memo(function SplitTabs({ splits, active, onSelect, onEdit, names }: Props) {
  const next = displayKeys(keymap.keysFor("split.next")[0] ?? "tab").join("");
  const prev = displayKeys(keymap.keysFor("split.prev")[0] ?? "shift+tab").join("");
  return (
    <div className="spl-tabs" role="tablist" aria-label="Inbox splits">
      {splits.map((s) => {
        const on = s.id === active;
        const rule = s.error ? `This split’s rule couldn’t be read (${s.error}); it matches nothing until it is fixed.` : describeRule(s.rules, names);
        return (
          <button
            key={s.id}
            role="tab"
            aria-selected={on}
            className={`spl-tab${on ? " is-active" : ""}${s.error ? " is-broken" : ""}`}
            onClick={() => onSelect(s.id)}
            data-tip={`${s.name} — ${rule}\n${s.unread.toLocaleString()} unread of ${s.total.toLocaleString()} · ${next} / ${prev} to switch`}
          >
            <span className="spl-name">{s.name}</span>
            {s.unread > 0 && <span className="spl-count">{s.unread > 999 ? "999+" : s.unread.toLocaleString()}</span>}
          </button>
        );
      })}
      <span className="spl-spacer" />
      <button className="spl-edit" onClick={onEdit} data-tip="Edit splits — add, rename, reorder or change rules">
        Edit splits
      </button>
    </div>
  );
});
