// Settings › General: appearance, the sidebar, open at login, the default mail app, and the
// settings file.

import { showToast } from "../../../app/toasts";
import { errorText, settingsApi } from "../api";
import { DefaultMailApp } from "../NativeSettings";
import { registerSettingsGroup } from "../registry";
import { useSettings } from "../store";
import { Row, Segmented, Switch, TextField, useSetting } from "../ui";
import type { ReadingPane, Theme } from "../schema";

registerSettingsGroup({
  id: "general.main",
  section: "general",
  order: 10,
  rows: [
    { id: "general.theme", label: "Appearance", tip: "Auto follows macOS.", keywords: ["theme", "dark mode", "light mode"], keys: ["appearance.theme"] },
    { id: "general.sidebar", label: "Collapse sidebar", tip: "Shrinks the sidebar to a rail of icons.", keywords: ["layout", "rail"], keys: ["layout.sidebarCollapsed"] },
    { id: "general.readingPane", label: "Reading pane", tip: "Shows the conversation beside the list; narrow windows show one column.", keywords: ["layout", "preview", "three pane", "split view", "columns"], keys: ["layout.readingPane", "layout.paneListWidth"], palette: true },
    { id: "general.openAtLogin", label: "Open at login", tip: "Scheduled sends and reminders only run while Peregrine is open.", keywords: ["startup", "launch", "login items"], keys: ["app.launchAtLogin"], palette: true },
    { id: "general.saveFolder", label: "Save attachments to", tip: "Where ⌘S and ⇧⌘S save attachments; empty means your Downloads folder.", keywords: ["attachments", "download", "folder", "save"], keys: ["attachments.saveFolder"] },
    { id: "general.quickLook", label: "Preview attachments in Quick Look", tip: "Off: Space opens attachments in their own app, as videos and audio always do.", keywords: ["attachments", "preview", "space", "quick look", "quicklook"], keys: ["attachments.quickLook"] },
    { id: "general.defaultMail", label: "Default mail app", tip: "mailto: links open in Peregrine.", keywords: ["mailto", "handler"] },
    { id: "general.settingsFile", label: "Settings file", tip: "settings.json holds these settings; keys and tokens stay in the Keychain.", keywords: ["settings.json", "backup", "finder"] },
  ],
  render: () => <General />,
});

function General() {
  const theme = useSetting("appearance.theme");
  const sidebar = useSetting("layout.sidebarCollapsed");
  const pane = useSetting("layout.readingPane");
  const login = useSetting("app.launchAtLogin");
  const saveFolder = useSetting("attachments.saveFolder");
  const quickLook = useSetting("attachments.quickLook");
  const { path } = useSettings();
  return (
    <>
      <Row id="general.theme" state={theme.state}>
        <Segmented<Theme>
          label="Appearance"
          value={theme.value}
          onChange={(v) => void theme.set(v)}
          options={[
            { value: "system", label: "Auto" },
            { value: "light", label: "Light" },
            { value: "dark", label: "Dark" },
          ]}
        />
      </Row>
      <Row id="general.sidebar" state={sidebar.state} cmd="layout.toggleSidebar">
        <Switch label="Collapse sidebar" checked={sidebar.value} onChange={(v) => void sidebar.set(v)} />
      </Row>
      <Row id="general.readingPane" state={pane.state} cmd="layout.toggleReadingPane">
        <Segmented<ReadingPane>
          label="Reading pane"
          value={pane.value}
          onChange={(v) => void pane.set(v)}
          options={[
            { value: "off", label: "Off" },
            { value: "right", label: "On" },
          ]}
        />
      </Row>
      <Row id="general.openAtLogin" state={login.state}>
        <Switch label="Open at login" checked={login.value} onChange={(v) => void login.set(v)} />
      </Row>
      <Row id="general.saveFolder" state={saveFolder.state} cmd="attachment.save">
        <TextField label="Save attachments to" value={saveFolder.value ?? ""} placeholder="~/Downloads" onCommit={(v) => void saveFolder.set(v.trim() ? v.trim() : null)} />
      </Row>
      <Row id="general.quickLook" state={quickLook.state}>
        <Switch label="Preview attachments in Quick Look" checked={quickLook.value} onChange={(v) => void quickLook.set(v)} />
      </Row>
      <DefaultMailApp />
      <Row id="general.settingsFile">
        <button
          type="button"
          className="set-btn"
          data-tip={path || undefined}
          onClick={() => void settingsApi.revealFile().catch((e) => showToast({ text: "Couldn’t show the file", detail: errorText(e), tone: "danger" }))}
        >
          Show in Finder
        </button>
      </Row>
    </>
  );
}
