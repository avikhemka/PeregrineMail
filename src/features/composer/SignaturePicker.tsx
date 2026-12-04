// "Change signature…" (⌥⌘S, also in the palette): pick the signature for this email only,
// from the signature library. ↑/↓ (⌃N/⌃P) move, ↵ picks, Esc closes. "No signature" first.
// The list comes from the cached library (signatureLibrary.ts): opening never waits on a read.

import { useEffect, useRef, useState } from "react";
import { IconCheck } from "../../app/icons";
import type { Signature } from "../settings/api";
import { signaturePreview } from "../settings/signatureCache";

export type PickerKeyResult = { move: number } | { pick: number } | { close: true } | null;

/** The picker's keys: ↑/↓ (⌃P/⌃N) move within [0, len), ↵ picks, Esc closes; else null. */
export function pickerKey(e: { key: string; ctrlKey?: boolean }, active: number, len: number): PickerKeyResult {
  if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) return { move: Math.min(len - 1, active + 1) };
  if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) return { move: Math.max(0, active - 1) };
  if (e.key === "Enter" && active >= 0 && active < len) return { pick: active };
  if (e.key === "Escape") return { close: true };
  return null;
}

export function SignaturePicker({
  signatures,
  current,
  onPick,
  onClose,
  onBlur,
}: {
  signatures: Signature[] | null;
  /** Library id in the email now (null = none, undefined = not from the library). */
  current: string | null | undefined;
  onPick: (s: Signature | null) => void;
  /** Esc: close and put focus back. */
  onClose: () => void;
  /** Focus moved elsewhere (a click outside): just close. */
  onBlur: () => void;
}) {
  const list: (Signature | null)[] = [null, ...(signatures ?? [])];
  const popRef = useRef<HTMLDivElement>(null);
  useEffect(() => popRef.current?.focus(), []);
  const indexOfCurrent = () => Math.max(0, list.findIndex((s) => (s?.id ?? null) === current));
  const [active, setActiveRaw] = useState(indexOfCurrent);
  const moved = useRef(false);
  const setActive = (n: number) => {
    moved.current = true;
    setActiveRaw(n);
  };
  // The list arrived (or was refreshed) after opening: highlight the one in the email, unless
  // the user has already moved.
  useEffect(() => {
    if (!moved.current) setActiveRaw(indexOfCurrent());
    else setActiveRaw((a) => Math.min(a, list.length - 1));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signatures]);

  return (
    <div
      className="sig-pop"
      role="listbox"
      aria-label="Signature for this email"
      tabIndex={-1}
      ref={popRef}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) onBlur();
      }}
      onKeyDown={(e) => {
        const r = pickerKey(e, active, list.length);
        if (!r) return;
        e.preventDefault();
        e.stopPropagation();
        if ("move" in r) setActive(r.move);
        else if ("pick" in r) onPick(list[r.pick]);
        else onClose();
      }}
    >
      <div className="sig-pop-head">Signature for this email</div>
      {list.map((s, n) => {
        const isCur = (s?.id ?? null) === current;
        return (
          <div
            key={s?.id ?? "none"}
            role="option"
            aria-selected={n === active}
            className={`sig-opt${n === active ? " is-active" : ""}`}
            onMouseMove={() => setActive(n)}
            onMouseDown={(e) => {
              e.preventDefault();
              onPick(s);
            }}
            data-tip={s ? s.name : "Send this email without a signature"}
          >
            <span className="sig-opt-name">{s ? s.name : "No signature"}</span>
            <span className="sig-opt-preview">{s ? signaturePreview(s.html) || "Empty" : ""}</span>
            <span className="sig-opt-check">{isCur && <IconCheck size={13} />}</span>
          </div>
        );
      })}
      {signatures === null && <div className="sig-pop-empty">Loading saved signatures…</div>}
      {signatures !== null && signatures.length === 0 && (
        <div className="sig-pop-empty">No saved signatures yet. Add them in Settings → Identities.</div>
      )}
      <div className="sig-pop-foot">
        <kbd>↑</kbd>
        <kbd>↓</kbd> move · <kbd>↵</kbd> use for this email · <kbd>Esc</kbd> close
      </div>
    </div>
  );
}
