// "?" anywhere outside a text field: every shortcut on one sheet, with the keys that work now
// (the user's remaps from Settings → Keyboard shortcuts included). Type to filter by name or
// key; Esc or ? closes. Commands that do nothing in the view it was opened from are dimmed.
// Everything it shows is in memory (keymap + settings store), so the first frame is complete.

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { displayKeys, keymap, type Keymap } from "../../lib/keys";
import { useSettings } from "../settings/store";
import { Kbd } from "../settings/ui";
import { COMPOSER_GROUP, filterKeyCloses, filterRows, groupRows, sheetRows, type SheetRow } from "./sheet";
import "./sheet.css";

/** The close keys while the sheet is open (Esc and the sheet's own key), as keymap handlers. */
export function attachSheetKeys(map: Keymap, onClose: () => void): () => void {
  const close = () => {
    onClose();
    return true;
  };
  const a = map.on("nav.back", close);
  const b = map.on("help.shortcuts", close);
  return () => {
    a();
    b();
  };
}

interface Props {
  /** Command ids that had a live handler when the sheet was opened (others are dimmed). */
  live: ReadonlySet<string> | null;
  onClose: () => void;
  onOpenSettings: () => void;
}

export function ShortcutSheet({ live, onClose, onOpenSettings }: Props) {
  const { values } = useSettings();
  const [q, setQ] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // Registered after Shell's handlers, so these run first; Shell's "?" is off while the sheet is up.
  useEffect(() => attachSheetKeys(keymap, () => closeRef.current()), []);

  const rows = useMemo(
    () => sheetRows(keymap.definitions(), values["keys.bindings"], (id) => (live ? live.has(id) : true)),
    [values, live],
  );
  const groups = useMemo(() => groupRows(filterRows(rows, q)), [rows, q]);
  const settingsKey = rows.find((r) => r.id === "settings.open")?.keys[0];

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (filterKeyCloses(e.key, q)) {
      e.preventDefault();
      onClose();
      return;
    }
    const el = listRef.current;
    if (!el) return;
    const step = e.key === "ArrowDown" ? 48 : e.key === "ArrowUp" ? -48 : e.key === "PageDown" ? el.clientHeight - 40 : e.key === "PageUp" ? -(el.clientHeight - 40) : 0;
    if (step) {
      e.preventDefault();
      el.scrollBy({ top: step });
    }
  };

  return (
    <div className="modal-scrim sks-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="sks" role="dialog" aria-label="Keyboard shortcuts">
        <div className="sks-head">
          <h2 className="sks-title">Keyboard shortcuts</h2>
          <input
            className="sks-filter"
            autoFocus
            spellCheck={false}
            autoComplete="off"
            placeholder="Filter by name or key"
            aria-label="Filter shortcuts by name or key"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={onKey}
          />
          <button className="sks-close" onClick={onClose} title="Close (Esc or ?)">
            <kbd>Esc</kbd>
          </button>
        </div>
        <div className="sks-body scroll" ref={listRef}>
          {groups.length === 0 ? (
            <div className="sks-empty">
              <p>No shortcut matches “{q.trim()}”.</p>
              <button className="sks-link" onClick={() => setQ("")}>
                Clear filter
              </button>
            </div>
          ) : (
            <div className="sks-cols">
              {groups.map((g) => (
                <section key={g.name} className={`sks-group${g.name === COMPOSER_GROUP ? " sks-group--composer" : ""}`}>
                  <h3>{g.name}</h3>
                  <ul>
                    {g.rows.map((r) => (
                      <SheetLine key={r.id} r={r} />
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          )}
        </div>
        <div className="sks-foot">
          <button
            className="sks-link"
            onClick={() => {
              onClose();
              onOpenSettings();
            }}
          >
            Change shortcuts in Settings{settingsKey ? ` (${displayKeys(settingsKey).join("")})` : ""}
          </button>
          <span className="sks-foot-hint">
            Dimmed: not available here · <kbd>Esc</kbd> or <kbd>?</kbd> close
          </span>
        </div>
      </div>
    </div>
  );
}

function SheetLine({ r }: { r: SheetRow }) {
  const operator = r.group === "Search operators";
  return (
    <li className={`sks-row${r.live ? "" : " is-dim"}`} title={r.live ? undefined : "Not available in this view"} data-cmd={r.id}>
      <span className="sks-row-title">
        {operator && r.note ? <code className="sks-op">{r.note}</code> : null}
        {r.title}
        {!operator && r.note && <span className="sks-note">{r.note}</span>}
      </span>
      <span className="sks-keys">
        {r.keys.length === 0 && !operator ? (
          <span className="sks-none">—</span>
        ) : (
          r.keys.map((k, i) => (
            <span key={k} className="sks-key">
              {i > 0 && <span className="sks-or">or</span>}
              <Kbd seq={displayKeys(k)} />
            </span>
          ))
        )}
      </span>
    </li>
  );
}
