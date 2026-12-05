// "?" anywhere outside a text field: every shortcut on one sheet, with the keys that work now
// (the user's remaps from Settings → Keyboard shortcuts included). Type to filter by name or
// key; Esc or the sheet's own key closes. Commands that do nothing in the view it was opened
// from are dimmed. Everything it shows is in memory (keymap + settings store), so the first
// frame is complete. While open the sheet owns the keyboard: no shortcut reaches the views
// behind it, wherever focus is inside the sheet.

import { useEffect, useMemo, useRef, useState } from "react";
import { displayKeys, isImeKey, keymap } from "../../lib/keys";
import { useSettings } from "../settings/store";
import { Kbd } from "../settings/ui";
import { COMPOSER_GROUP, commandKeys, filterRows, groupRows, sheetKeyAction, sheetKeys, sheetRows, type SheetRow } from "./sheet";
import "./sheet.css";

interface Props {
  /** Command ids that had a live handler when the sheet was opened (others are dimmed). */
  live: ReadonlySet<string> | null;
  onClose: () => void;
  onOpenSettings: () => void;
}

export interface SheetKeyState {
  q: string;
  closeKeys: readonly string[];
  onClose: () => void;
  input: Pick<HTMLInputElement, "focus"> | null;
  list: Pick<HTMLElement, "scrollBy" | "clientHeight"> | null;
  setQ: (f: (cur: string) => string) => void;
  /** Single-chord keys of "Settings" (⌘,), which the footer advertises: they open Settings → Shortcuts. */
  settingsKeys?: readonly string[];
  onOpenSettings?: () => void;
}

/** The sheet's window keydown listener (capture phase): it takes every key while the sheet is up. */
export function sheetKeyListener(get: () => SheetKeyState): (e: KeyboardEvent) => void {
  return (e) => {
    e.stopPropagation();
    if (isImeKey(e)) return;
    const { q, closeKeys, onClose, input, list, setQ, settingsKeys, onOpenSettings } = get();
    const a = sheetKeyAction(e, { inFilter: !!input && (e.target as unknown) === input, filter: q, closeKeys, settingsKeys });
    if (a.kind === "native") return;
    e.preventDefault();
    if (a.kind === "close") onClose();
    else if (a.kind === "settings") {
      onClose();
      onOpenSettings?.();
    }
    else if (a.kind === "scroll") list?.scrollBy({ top: a.dir * (a.by === "line" ? 48 : list.clientHeight - 40) });
    else {
      // Typing with focus elsewhere in the sheet goes to the filter box.
      setQ((cur) => (a.kind === "type" ? cur + a.text : cur.slice(0, -1)));
      input?.focus();
    }
  };
}

/** The sheet's key as shown ("?"), or null when "Keyboard shortcuts" is unbound. */
export function useSheetKey(): string | null {
  const { values } = useSettings();
  const k = sheetKeys(keymap.definitions(), values["keys.bindings"])[0];
  return k ? displayKeys(k).join(k.includes(" ") ? " " : "") : null;
}

/** "? for shortcuts", following the user's binding; nothing when the command is unbound. */
export function ShortcutsHint({ className }: { className?: string }) {
  const key = useSheetKey();
  if (!key) return null;
  return (
    <p className={className}>
      <kbd>{key}</kbd> for shortcuts
    </p>
  );
}

export function ShortcutSheet({ live, onClose, onOpenSettings }: Props) {
  const { values } = useSettings();
  const [q, setQ] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const overrides = values["keys.bindings"];
  const closeKeys = useMemo(() => sheetKeys(keymap.definitions(), overrides).filter((k) => !k.includes(" ")), [overrides]);
  const sheetKey = useSheetKey();

  // Latest state for the window listener, which is installed once.
  const settingsKeys = useMemo(() => commandKeys(keymap.definitions(), overrides, "settings.open").filter((k) => !k.includes(" ")), [overrides]);
  const state = useRef<SheetKeyState>({ q, closeKeys, onClose, input: null, list: null, setQ, settingsKeys, onOpenSettings });
  state.current = { q, closeKeys, onClose, input: inputRef.current, list: listRef.current, setQ, settingsKeys, onOpenSettings };
  useEffect(() => {
    // Capture phase on window runs before the keymap's listener (and the composer's scope), so
    // stopping the event here keeps every shortcut away from the views behind the sheet, even
    // after a click in the sheet has moved focus off the filter box.
    const onKeyDown = sheetKeyListener(() => ({ ...state.current, input: inputRef.current, list: listRef.current }));
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  const aiOn = keymap.isAvailable("ai.compose");
  const sendDone = values["compose.sendAndMarkDone"];
  const rows = useMemo(
    () => sheetRows(keymap.definitions(), overrides, (id) => (live ? live.has(id) : true), aiOn, sendDone),
    [overrides, live, aiOn, sendDone],
  );
  const groups = useMemo(() => groupRows(filterRows(rows, q)), [rows, q]);
  const settingsKey = rows.find((r) => r.id === "settings.open")?.keys[0];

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
            ref={inputRef}
            onChange={(e) => setQ(e.target.value)}
          />
          <button className="sks-close" onClick={onClose} data-tip="Close" data-keys="escape" data-cmd="help.shortcuts" aria-label="Close">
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
            Dimmed: not available here · <kbd>Esc</kbd>
            {sheetKey && (
              <>
                {" "}or <kbd>{sheetKey}</kbd>
              </>
            )}{" "}
            close
          </span>
        </div>
      </div>
    </div>
  );
}

function SheetLine({ r }: { r: SheetRow }) {
  const operator = r.group === "Search operators";
  return (
    <li className={`sks-row${r.live ? "" : " is-dim"}`} data-cmd={r.id}>
      {/* The tooltip sits on the title, not the row: the row's data-cmd (a test hook) would
          add the command's keycaps to it, as if they were the way out of "not available". */}
      <span className="sks-row-title" data-tip={r.live ? undefined : "Not available in this view"}>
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
