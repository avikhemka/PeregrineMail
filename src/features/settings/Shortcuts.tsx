// SET-4: every command with its shortcuts; click a shortcut (or "+") and press the new keys.
// Sequences ("G then I") are recorded as consecutive chords; the recording ends 0.9 s after
// the last key. Conflicts are shown inline with "Use here instead" (moves the key).

import { useEffect, useMemo, useRef, useState } from "react";
import { chordFromEvent, displayKeys, isEditableTarget, isImeKey, keymap, normalizeSequence } from "../../lib/keys";
import { allConflicts, bindReplacing, bindingProblem, effectiveKeys, findConflicts, knownOverrides, resetCommand, withKeys, type Conflict, type Overrides } from "./keymapEdit";
import { setSetting, useSettings } from "./store";
import { Confirm, Kbd, useSaver, useSettingWriter } from "./ui";

const STEP_MS = 900;
/** A recording nobody types into ends by itself (no key at all for this long). */
const IDLE_MS = 8000;

interface Recording {
  id: string;
  /** The shortcut being replaced (undefined = adding). */
  replace?: string;
  chords: string[];
}

interface Pending {
  id: string;
  replace?: string;
  seq: string;
  conflicts: Conflict[];
}

export function Shortcuts() {
  const { values } = useSettings();
  const defs = useMemo(() => keymap.definitions(), []);
  const overrides = knownOverrides(defs, values["keys.bindings"]);
  const writer = useSettingWriter();
  const [q, setQ] = useState("");
  const [rec, setRec] = useState<Recording | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [problem, setProblem] = useState<{ id: string; text: string } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const recRef = useRef<Recording | null>(null);
  recRef.current = rec;

  const save = (next: Overrides) => writer.write("keys.bindings", next);

  const finish = (r: Recording) => {
    setRec(null);
    const seq = normalizeSequence(r.chords.join(" "));
    if (!r.chords.length) return;
    const why = bindingProblem(r.id, seq);
    if (why) {
      setProblem({ id: r.id, text: why });
      return;
    }
    const conflicts = findConflicts(defs, overrides, r.id, seq);
    if (conflicts.length) {
      setPending({ id: r.id, replace: r.replace, seq, conflicts });
      return;
    }
    void save(bindReplacing(defs, overrides, r.id, seq, r.replace));
  };

  const cancel = () => {
    clearTimeout(timer.current);
    setRec(null);
  };

  // Capture keys while recording, before the app keymap sees them. The recording ends (nothing
  // bound) when the owner clicks anywhere but the row being recorded, when focus goes to a text
  // field (the search box: its letters are typing, not a shortcut), or after IDLE_MS with no key.
  useEffect(() => {
    if (!rec) return;
    timer.current = setTimeout(cancel, IDLE_MS);
    const onKey = (e: KeyboardEvent) => {
      const r = recRef.current;
      if (!r) return;
      e.preventDefault();
      e.stopPropagation();
      // A held key records once (its auto-repeat is not a sequence); an IME key is not a chord.
      if (e.repeat || isImeKey(e)) return;
      if (e.key === "Escape" && !r.chords.length) {
        cancel();
        return;
      }
      const chord = chordFromEvent(e);
      if (!chord || chord === "+") return;
      clearTimeout(timer.current);
      const next = { ...r, chords: [...r.chords, chord] };
      // A modified chord is usually complete; plain keys may start a sequence (G then I).
      if (next.chords.length >= 3) return finish(next);
      setRec(next);
      timer.current = setTimeout(() => finish(next), /^(mod|ctrl|alt)\+/.test(chord) ? STEP_MS / 2 : STEP_MS);
    };
    const onPointer = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (!t?.closest?.(".set-key-row.is-recording")) cancel();
    };
    const onFocus = (e: FocusEvent) => {
      if (isEditableTarget(e.target)) cancel();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onPointer, true);
    window.addEventListener("focusin", onFocus, true);
    return () => {
      clearTimeout(timer.current);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", onPointer, true);
      window.removeEventListener("focusin", onFocus, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!!rec]);
  useEffect(() => () => clearTimeout(timer.current), []);

  const start = (id: string, replace?: string) => {
    setProblem(null);
    setPending(null);
    setRec({ id, replace, chords: [] });
  };

  const warnings = useMemo(() => allConflicts(defs, overrides), [defs, overrides]);
  const query = q.trim().toLowerCase();
  const shown = defs.filter((d) => !query || d.title.toLowerCase().includes(query) || d.id.includes(query) || effectiveKeys(d, overrides).some((k) => displayKeys(k).join("").toLowerCase().includes(query)));
  const groups = new Map<string, typeof defs>();
  for (const d of shown) groups.set(d.group ?? "Other", [...(groups.get(d.group ?? "Other") ?? []), d]);

  return (
    <div className="set-keys">
      <div className="set-keys-bar">
        <input className="set-field set-keys-search" placeholder="Find a command or key" aria-label="Find a command or key" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      {writer.state.kind === "error" && (
        <div className="set-row-err" role="alert">
          {writer.state.reason}
        </div>
      )}
      {shown.length === 0 && (
        <div className="set-noresult">
          <span>No match for “{q.trim()}”</span>
          <button type="button" className="set-link" onClick={() => setQ("")}>
            Clear
          </button>
        </div>
      )}
      {[...groups].map(([group, list]) => (
        <section key={group} className="set-keys-group">
          <h3 className="set-group-h">{group}</h3>
          <ul>
            {list.map((d) => {
              const keys = effectiveKeys(d, overrides);
              const changed = d.id in overrides;
              const recording = rec?.id === d.id;
              const warn = warnings.get(d.id);
              return (
                <li key={d.id} data-setting-id={`shortcuts.cmd:${d.id}`} className={`set-key-row${recording ? " is-recording" : ""}${changed ? " is-changed" : ""}`}>
                  <div className="set-key-line">
                    <span className="set-key-title" data-tip={d.id}>
                      {changed && <span className="set-key-dot" data-tip="Changed from the default" />}
                      {d.title}
                      {warn && (
                        <span className="set-key-warn" data-tip={`Also bound: ${warn.map((c) => `${displayKeys(c.seq).join(" ")} → ${c.title}`).join("; ")}`}>
                          clash
                        </span>
                      )}
                    </span>
                    <span className="set-key-chips">
                      {keys.map((k) =>
                        recording && rec?.replace === k ? null : (
                          <span key={k} className="set-key-chip">
                            <button className="set-key-btn" onClick={() => start(d.id, k)} data-tip="Click to change.">
                              <Kbd seq={displayKeys(k)} />
                            </button>
                            <button className="set-key-x" onClick={() => void save(withKeys(defs, overrides, d.id, keys.filter((x) => x !== k)))} data-tip={`Remove ${displayKeys(k).join(" ")}`} aria-label={`Remove ${displayKeys(k).join(" ")}`}>
                              ×
                            </button>
                          </span>
                        ),
                      )}
                      {recording ? (
                        <span className="set-key-rec" aria-live="polite">
                          {rec!.chords.length ? <Kbd seq={displayKeys(rec!.chords.join(" "))} /> : "Press keys…"}
                          <button className="set-btn set-btn--quiet set-btn--tiny" onClick={cancel} onMouseDown={(e) => e.preventDefault()}>
                            Cancel
                          </button>
                        </span>
                      ) : keys.length === 0 ? (
                        <button className="set-key-add is-empty" onClick={() => start(d.id)} data-tip="Add a shortcut">
                          Add shortcut
                        </button>
                      ) : (
                        keys.length < 4 && (
                          <button className="set-key-add" onClick={() => start(d.id)} data-tip="Add another shortcut" aria-label={`Add another shortcut for ${d.title}`}>
                            +
                          </button>
                        )
                      )}
                      {changed && !recording && (
                        <button className="set-key-reset" onClick={() => void save(resetCommand(defs, overrides, d.id))} data-tip={`Back to ${d.keys.length ? d.keys.map((k) => displayKeys(k).join("")).join(", ") : "no shortcut"}`}>
                          Reset
                        </button>
                      )}
                    </span>
                  </div>
                  {problem?.id === d.id && (
                    <div className="set-key-msg is-bad" role="alert">
                      {problem.text}
                      <button className="set-btn set-btn--quiet set-btn--tiny" onClick={() => setProblem(null)}>
                        OK
                      </button>
                    </div>
                  )}
                  {pending?.id === d.id && (
                    <div className="set-key-msg" role="alert">
                      <span>
                        <Kbd seq={displayKeys(pending.seq)} />{" "}
                        {pending.conflicts[0].kind === "same" ? "is already" : "overlaps"}{" "}
                        <strong>{[...new Set(pending.conflicts.map((c) => c.title))].join(", ")}</strong>
                        {pending.conflicts[0].kind === "prefix" && <> ({displayKeys(pending.conflicts[0].seq).join(" ")})</>}.
                      </span>
                      <button
                        className="set-btn set-btn--go set-btn--tiny"
                        autoFocus
                        onClick={() => {
                          void save(bindReplacing(defs, overrides, pending.id, pending.seq, pending.replace));
                          setPending(null);
                        }}
                      >
                        Use here instead
                      </button>
                      <button className="set-btn set-btn--quiet set-btn--tiny" onClick={() => setPending(null)}>
                        Cancel
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}

/** Header action: every command back to its default keys, after an inline confirm. */
export function ResetShortcuts() {
  const { values } = useSettings();
  const [confirm, setConfirm] = useState(false);
  const saver = useSaver();
  const modified = Object.keys(knownOverrides(keymap.definitions(), values["keys.bindings"])).length;
  // After a reset the button goes; the ✓ stays for its moment.
  if (!modified) return saver.state.kind === "ok" ? <span key={saver.state.n} className="set-tick" role="img" aria-label="Saved" /> : null;
  if (confirm)
    return (
      <Confirm
        text="Reset every shortcut to its default?"
        action="Reset all"
        onCancel={() => setConfirm(false)}
        onConfirm={() => {
          setConfirm(false);
          void saver.run(() => setSetting("keys.bindings", {}));
        }}
      />
    );
  return (
    <>
      {saver.state.kind === "error" && (
        <span className="set-row-err set-head-err" role="alert">
          {saver.state.reason}
        </span>
      )}
      <button type="button" className="set-btn set-btn--quiet" onClick={() => setConfirm(true)} data-tip={`${modified} changed`}>
        Reset all…
      </button>
    </>
  );
}
