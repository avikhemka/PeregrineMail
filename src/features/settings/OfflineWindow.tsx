// ACC-7: how much mail keeps its full body on this Mac. Default "All mail" (the app
// overrides the engine's three-month default); a shorter window saves disk space and
// older bodies are fetched when opened. Changing it restarts sync for every account.

import { BODY_WINDOW_CHOICES, type BodyWindow } from "./schema";
import { useSettings } from "./store";
import { Group, Row, SaveNote, useSettingWriter, type SaveState } from "./ui";

export function bodyWindowLabel(v: BodyWindow): string {
  const known = BODY_WINDOW_CHOICES.find(([c]) => c === v);
  if (known) return known[1];
  return v === 1 ? "1 day" : `${v} days`;
}

/** `<select>` value ↔ setting value. */
export function parseBodyWindow(s: string): BodyWindow {
  return s === "all" ? "all" : Number(s);
}

export function OfflineWindowView({ value, state, onChange }: { value: BodyWindow; state: SaveState; onChange: (v: BodyWindow) => void }) {
  const choices = BODY_WINDOW_CHOICES.some(([c]) => c === value) ? BODY_WINDOW_CHOICES : [...BODY_WINDOW_CHOICES, [value, bodyWindowLabel(value)] as [BodyWindow, string]];
  return (
    <Group title="Offline mail" id="set-offline" aside={<SaveNote state={state} />}>
      <Row
        title="Keep message bodies for"
        htmlFor="set-body-window"
        help={
          value === "all"
            ? "Every message is readable offline, whatever its age. A shorter window saves disk space; older messages are then fetched from the server when you open them."
            : `Messages from the last ${bodyWindowLabel(value).toLowerCase()} are readable offline. Older bodies are cleared from this Mac over time and fetched from the server when you open them, so they need a connection. Changing this restarts sync.`
        }
      >
        <select
          id="set-body-window"
          className="set-field set-select"
          value={String(value)}
          onChange={(e) => onChange(parseBodyWindow(e.target.value))}
        >
          {choices.map(([v, label]) => (
            <option key={String(v)} value={String(v)}>
              {label}
            </option>
          ))}
        </select>
      </Row>
    </Group>
  );
}

export function OfflineWindow() {
  const { values } = useSettings();
  const w = useSettingWriter();
  return <OfflineWindowView value={values["sync.bodyWindowDays"]} state={w.state} onChange={(v) => void w.write("sync.bodyWindowDays", v)} />;
}
