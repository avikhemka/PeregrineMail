// Settings › Shortcuts: the global New email hotkey, then every command and its keys (SET-4).

import { NewEmailHotkey } from "../NativeSettings";
import { registerSettingsGroup } from "../registry";
import { ResetShortcuts, Shortcuts } from "../Shortcuts";

registerSettingsGroup({
  id: "shortcuts.global",
  section: "shortcuts",
  order: 10,
  rows: [{ id: "shortcuts.global", label: "New email from anywhere", tip: "Works even when Peregrine is in the background.", keywords: ["hotkey", "global shortcut", "compose"], keys: ["app.newEmailHotkey"], palette: true }],
  render: () => <NewEmailHotkey />,
});

registerSettingsGroup({
  id: "shortcuts.list",
  section: "shortcuts",
  order: 20,
  bare: true,
  rows: [{ id: "shortcuts.list", label: "Keyboard shortcuts", tip: "Click a key to change it; plain letters can be a sequence (G, then I).", keywords: ["keys", "bindings", "rebind", "keymap"], keys: ["keys.bindings"] }],
  action: () => <ResetShortcuts />,
  render: () => <Shortcuts />,
});
