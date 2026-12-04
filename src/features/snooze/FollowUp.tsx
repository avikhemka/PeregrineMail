// SNZ-5 in the composer footer: the reminder chip. A bell and "Mon 7 Dec, 09:00 · if no
// reply" when one is set (click or ⌘⇧H edits, × removes); a quiet "Remind me" button when
// not. With Send later set and a reminder that is not after the send time it turns to a
// warning (⌘↵ then opens the Remind picker instead of sending).

import { IconBell } from "./icons";
import { remindChipText, type RemindState } from "./remind";
import "./snooze.css";

export function RemindChip({
  remind,
  sendAt,
  conflict,
  open,
  onOpen,
  onRemove,
  keys,
}: {
  remind: RemindState | null;
  /** The scheduled send time (unix s), when Send later is set. */
  sendAt?: number;
  conflict: boolean;
  open: boolean;
  onOpen: () => void;
  onRemove: () => void;
  keys?: string[];
}) {
  const k = keys?.length ? ` (${keys.join("")})` : "";
  if (!remind) {
    return (
      <button type="button" className={`fu${open ? " is-open" : ""}`} onClick={onOpen} aria-haspopup="dialog" aria-expanded={open} title={`Get this conversation back at a time you pick, if nobody replies${k}`}>
        <IconBell /> Remind me
      </button>
    );
  }
  const text = remindChipText(remind, sendAt ?? Math.floor(Date.now() / 1000));
  return (
    <span className={`fu fu-chip is-on${conflict ? " is-warn" : ""}`} data-remind={text}>
      <button
        type="button"
        className="fu-edit"
        onClick={onOpen}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={conflict ? "The reminder is not after the send time: pick a new one" : `Reminder ${text}${remind.afterSendSecs != null ? " (counts from when it is sent)" : ""}. Edit${k}`}
      >
        <IconBell /> <span className="fu-text">{text}</span>
      </button>
      <button type="button" className="fu-x" onClick={onRemove} aria-label="Remove the reminder" title="Remove the reminder">
        ×
      </button>
    </span>
  );
}
