// A recipient chip's menu (Enter / Space / a click on a selected chip, or a right-click):
// move it to the other fields, copy the address, edit it, remove it. Keyboard: ↑/↓ (Home/End),
// ↵ / Space, Esc back to the chip; the chip's own keys (⌥⌘T/C/B, ⌘C, ⌫) work here too.

import { useEffect, useRef, useState } from "react";
import { chordFromEvent, displayKeys, isImeKey } from "../../lib/keys";
import { FIELD_LABEL, FIELDS, MOVE_KEYS, type Field } from "./recipientMoves";

export type ChipAction = { kind: "move"; to: Field } | { kind: "copy" } | { kind: "edit" } | { kind: "remove" };

interface Item {
  id: string;
  label: string;
  keys: string[];
  act: ChipAction;
}

export function chipMenuItems(field: Field): Item[] {
  return [
    ...FIELDS.filter((f) => f !== field).map((f): Item => ({ id: `move-${f}`, label: `Move to ${FIELD_LABEL[f]}`, keys: displayKeys(MOVE_KEYS[f]), act: { kind: "move", to: f } })),
    { id: "copy", label: "Copy address", keys: displayKeys("mod+c"), act: { kind: "copy" } },
    { id: "edit", label: "Edit", keys: [], act: { kind: "edit" } },
    { id: "remove", label: "Remove", keys: displayKeys("backspace"), act: { kind: "remove" } },
  ];
}

/** The chip-local chord's action, if any (shared by the chip and its menu). */
export function chipChordAction(chord: string | null, field: Field): ChipAction | null {
  if (!chord) return null;
  const to = FIELDS.find((f) => MOVE_KEYS[f] === chord);
  if (to) return to === field ? null : { kind: "move", to };
  if (chord === "mod+c") return { kind: "copy" };
  if (chord === "backspace" || chord === "delete") return { kind: "remove" };
  return null;
}

interface Props {
  field: Field;
  email: string;
  left: number;
  top: number;
  onAction: (a: ChipAction) => void;
  /** Closed without an action: `refocus` puts focus back on the chip (Esc), not on a click away. */
  onClose: (refocus: boolean) => void;
}

export function ChipMenu({ field, email, left, top, onAction, onClose }: Props) {
  const items = chipMenuItems(field);
  const [active, setActive] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>(".chip-menu-item")?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    ref.current?.querySelectorAll<HTMLElement>(".chip-menu-item")[active]?.focus({ preventScroll: true });
  }, [active]);
  return (
    <div
      ref={ref}
      className="chip-menu"
      role="menu"
      aria-label={`Actions for ${email}`}
      style={{ left, top }}
      onMouseDown={(e) => e.preventDefault()}
      onBlur={(e) => {
        if (!ref.current?.contains(e.relatedTarget as Node | null)) onClose(false);
      }}
      onKeyDown={(e) => {
        // The menu is the composer's: no key leaves it for the composer's commands (Esc would close it).
        e.stopPropagation();
        if (isImeKey(e.nativeEvent)) return;
        const chord = chordFromEvent(e.nativeEvent);
        const direct = chipChordAction(chord, field);
        if (direct) {
          e.preventDefault();
          onAction(direct);
          return;
        }
        if (chord === "down" || chord === "up") {
          e.preventDefault();
          setActive((a) => (a + (chord === "down" ? 1 : items.length - 1)) % items.length);
        } else if (chord === "home" || chord === "end") {
          e.preventDefault();
          setActive(chord === "home" ? 0 : items.length - 1);
        } else if (chord === "enter" || chord === "space") {
          e.preventDefault();
          onAction(items[active].act);
        } else if (chord === "escape" || chord === "tab" || chord === "shift+tab") {
          e.preventDefault();
          onClose(true);
        } else if (chord && !chord.includes("+") && chord.length === 1) {
          e.preventDefault(); // a letter does nothing here (never types into the body behind)
        } else if (chord?.startsWith("mod+") && !["mod+enter"].includes(chord)) {
          e.preventDefault();
        }
      }}
    >
      {items.map((it, i) => (
        <button
          key={it.id}
          type="button"
          role="menuitem"
          tabIndex={i === active ? 0 : -1}
          className={`chip-menu-item${i === active ? " is-active" : ""}${it.act.kind === "remove" ? " is-danger" : ""}`}
          data-action={it.id}
          onMouseMove={() => i !== active && setActive(i)}
          onClick={() => onAction(it.act)}
        >
          <span className="chip-menu-label">{it.label}</span>
          {it.keys.length > 0 && <span className="chip-menu-keys">{it.keys.map((k) => <kbd key={k}>{k}</kbd>)}</span>}
        </button>
      ))}
    </div>
  );
}
