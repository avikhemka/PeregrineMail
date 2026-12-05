// macOS rows: the global "New email from anywhere" shortcut (Settings › Shortcuts; off until you
// record one) and the default mail app (Settings › General; Peregrine becomes the mailto:
// handler only when you click "Make default").

import { useEffect, useState } from "react";
import { api, type MailAppStatus } from "../../lib/api";
import { chordFromEvent, displayKeys, isImeKey } from "../../lib/keys";
import { validateHotkey } from "./schema";
import { RowMenu, Row, useSetting, type SaveState } from "./ui";

/** A keydown while recording → what to do with it. */
export type RecordStep = { kind: "ignore" } | { kind: "cancel" } | { kind: "set"; chord: string } | { kind: "reject"; reason: string };

export function recordStep(e: { key: string; code?: string; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean; shiftKey?: boolean }): RecordStep {
  if (e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey) return { kind: "cancel" };
  const chord = chordFromEvent(e);
  if (!chord) return { kind: "ignore" }; // a modifier on its own: keep waiting
  const c = validateHotkey(chord);
  return c.ok && c.value ? { kind: "set", chord: c.value } : { kind: "reject", reason: c.ok ? "Press a key combination." : c.reason };
}

export function hotkeyLabel(chord: string | null): string {
  return chord ? displayKeys(chord).join("") : "Off";
}

export function NewEmailHotkeyView({ value, recording, state, onRecord, onClear }: { value: string | null; recording: boolean; state: SaveState; onRecord: () => void; onClear: () => void }) {
  return (
    <Row id="shortcuts.global" state={state} menu={value && !recording ? <RowMenu label="More for New email from anywhere" items={[{ label: "Turn off", onSelect: onClear }]} /> : undefined}>
      <kbd className={`set-hotkey${value ? "" : " is-off"}`} aria-label="Current shortcut">
        {recording ? "Press keys…" : hotkeyLabel(value)}
      </kbd>
      <button type="button" className="set-btn" onClick={onRecord} aria-pressed={recording} data-tip={recording ? undefined : "Use two of ⌘ ⌃ ⌥ with a letter or digit"}>
        {recording ? "Cancel" : value ? "Change" : "Record"}
      </button>
    </Row>
  );
}

export function NewEmailHotkey() {
  const s = useSetting("app.newEmailHotkey");
  const [recording, setRecording] = useState(false);
  useEffect(() => {
    if (!recording) return;
    // Capture phase, ahead of the keymap: the recorded keys must not run commands.
    const onKey = (e: KeyboardEvent) => {
      if (isImeKey(e)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const step = recordStep(e);
      if (step.kind === "ignore") return;
      setRecording(false);
      if (step.kind === "set") void s.set(step.chord);
      else if (step.kind === "reject") s.saver.fail(step.reason);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [recording]); // eslint-disable-line react-hooks/exhaustive-deps
  return <NewEmailHotkeyView value={s.value} recording={recording} state={s.state} onRecord={() => setRecording((r) => !r)} onClear={() => void s.set(null)} />;
}

export function DefaultMailAppView({ status, busy, error, onMakeDefault }: { status: MailAppStatus | null; busy: boolean; error: string | null; onMakeDefault: () => void }) {
  const state: SaveState | undefined = error ? { kind: "error", reason: error, n: 1 } : undefined;
  return (
    <Row
      id="general.defaultMail"
      state={state}
      tip={status && !status.isDefault && status.current ? `mailto: links open in ${appName(status.current)} now.` : undefined}
      value={status && !status.isDefault && status.current ? appName(status.current) : undefined}
    >
      {status?.isDefault ? (
        <span className="set-ok">Peregrine ✓</span>
      ) : (
        <button type="button" className="set-btn" disabled={!status || !status.canSet || busy} onClick={onMakeDefault} data-tip={status && !status.canSet ? "Only the installed Peregrine.app can be the default." : undefined}>
          Make default
        </button>
      )}
    </Row>
  );
}

const KNOWN: Record<string, string> = {
  "com.apple.mail": "Mail",
  "com.google.chrome": "Chrome",
  "com.microsoft.outlook": "Outlook",
  "com.readdle.smartemail-mac": "Spark",
  "com.superhuman.electron": "Superhuman",
};

/** Bundle id → a name to show ("com.apple.mail" → "Mail"). */
export function appName(bundleId: string): string {
  return KNOWN[bundleId.toLowerCase()] ?? bundleId;
}

export function DefaultMailApp() {
  const [status, setStatus] = useState<MailAppStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const load = () =>
      void api.nativeMailAppStatus().then(
        (s) => live && setStatus(s),
        () => {},
      );
    load();
    // Changed in Mail's settings while this is open: pick it up on return.
    window.addEventListener("focus", load);
    return () => {
      live = false;
      window.removeEventListener("focus", load);
    };
  }, []);
  const make = async () => {
    setBusy(true);
    setError(null);
    try {
      setStatus(await api.nativeMailAppMakeDefault());
    } catch (e) {
      setError(String((e as { message?: string })?.message ?? e));
    } finally {
      setBusy(false);
    }
  };
  return <DefaultMailAppView status={status} busy={busy} error={error} onMakeDefault={() => void make()} />;
}
