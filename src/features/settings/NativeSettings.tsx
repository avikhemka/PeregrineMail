// Settings → General, macOS: the global "New Email" shortcut (off until you record one) and the
// default mail app (Peregrine becomes the mailto: handler only when you click "Make default").

import { useEffect, useState } from "react";
import { api, type MailAppStatus } from "../../lib/api";
import { chordFromEvent, displayKeys, isImeKey } from "../../lib/keys";
import { validateHotkey } from "./schema";
import { Row, SaveNote, type SaveState } from "./ui";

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
  return chord ? displayKeys(chord).join("") : "None";
}

export function NewEmailHotkeyView({
  value,
  recording,
  state,
  onRecord,
  onClear,
}: {
  value: string | null;
  recording: boolean;
  state: SaveState;
  onRecord: () => void;
  onClear: () => void;
}) {
  return (
    <Row
      title="New Email from anywhere"
      help="A shortcut that works in every app: it opens Peregrine with a new email. Use two of ⌘, ⌃ and ⌥ with a letter or digit (for example ⌃⌥N). Off until you record one."
      aside={<SaveNote state={state} />}
    >
      <span className="set-hotkey">
        <kbd className="set-hotkey-keys" aria-label="Current shortcut">
          {recording ? "Press a shortcut…" : hotkeyLabel(value)}
        </kbd>
        <button type="button" className="set-btn" onClick={onRecord} aria-pressed={recording}>
          {recording ? "Cancel" : value ? "Change…" : "Record shortcut…"}
        </button>
        {value && !recording && (
          <button type="button" className="set-btn" onClick={onClear}>
            Turn off
          </button>
        )}
      </span>
    </Row>
  );
}

export function NewEmailHotkey({ value, write, state, fail }: { value: string | null; write: (v: string | null) => Promise<unknown>; state: SaveState; fail: (reason: string) => void }) {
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
      if (step.kind === "set") void write(step.chord);
      else if (step.kind === "reject") fail(step.reason);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [recording, write, fail]);
  return <NewEmailHotkeyView value={value} recording={recording} state={state} onRecord={() => setRecording((r) => !r)} onClear={() => void write(null)} />;
}

export function DefaultMailAppView({ status, busy, error, onMakeDefault }: { status: MailAppStatus | null; busy: boolean; error: string | null; onMakeDefault: () => void }) {
  const help = !status
    ? "Checking…"
    : status.isDefault
      ? "Peregrine opens email links (mailto:) from every app."
      : `Email links (mailto:) open in ${status.current ? appName(status.current) : "no app"}. Make Peregrine the default to write them here.`;
  return (
    <Row title="Default mail app" help={help} aside={error ? <span className="set-note is-bad" role="alert">{error}</span> : undefined}>
      {status?.isDefault ? (
        <span className="set-note">Peregrine is the default</span>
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
