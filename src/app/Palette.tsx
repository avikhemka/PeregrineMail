// Cmd+K hook point. M1: a plain filterable list of keymap commands, so the
// wiring (command ids → titles → shortcuts → run) is real. M3 replaces the
// matcher with fuzzy search over commands, folders, labels and contacts.

import { useMemo, useRef, useState } from "react";
import { displayKeys, keymap } from "../lib/keys";
import { useCommand } from "./keyboard";

export function Palette({ onClose }: { onClose: () => void }) {
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);
  const commands = useMemo(() => keymap.commands().filter((c) => c.id !== "palette.open"), []);
  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    return s ? commands.filter((c) => c.title.toLowerCase().includes(s) || c.id.includes(s)) : commands;
  }, [q, commands]);

  useCommand("nav.back", () => onClose());

  const run = (id: string) => {
    onClose();
    // after the palette unmounts, so its own handlers are gone
    requestAnimationFrame(() => keymap.run(id));
  };

  return (
    <div className="modal-scrim palette-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="palette" role="dialog" aria-label="Command palette">
        <input
          className="palette-input"
          autoFocus
          placeholder="Type a command…"
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) {
              e.preventDefault();
              setActive((a) => Math.min(shown.length - 1, a + 1));
            } else if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) {
              e.preventDefault();
              setActive((a) => Math.max(0, a - 1));
            } else if (e.key === "Enter" && shown[active]) {
              e.preventDefault();
              run(shown[active].id);
            }
          }}
          aria-activedescendant={shown[active] ? `pc-${shown[active].id}` : undefined}
          aria-controls="palette-list"
        />
        <ul className="palette-list scroll" id="palette-list" ref={listRef} role="listbox">
          {shown.length === 0 && <li className="palette-empty">No command matches “{q}”.</li>}
          {shown.map((c, i) => (
            <li
              key={c.id}
              id={`pc-${c.id}`}
              role="option"
              aria-selected={i === active}
              className={`palette-item${i === active ? " is-active" : ""}`}
              onMouseMove={() => setActive(i)}
              onClick={() => run(c.id)}
            >
              <span className="palette-group">{c.group}</span>
              <span className="palette-title">{c.title}</span>
              <span className="palette-keys">
                {c.keys[0] &&
                  displayKeys(c.keys[0]).map((k, j) => <kbd key={j}>{k}</kbd>)}
              </span>
            </li>
          ))}
        </ul>
        <div className="palette-foot">Full command palette arrives with the speed layer (M3).</div>
      </div>
    </div>
  );
}
