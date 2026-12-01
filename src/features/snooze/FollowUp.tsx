// SNZ-5 in the composer footer: "Remind me if no reply in N days".
// A native select (Tab reaches it; arrows change it) plus ⌥⌘R to step through
// the choices from anywhere in the composer. Off by default; quiet until set.

import { FOLLOW_UP_DAYS, followUpText } from "./model";
import { IconBell } from "./icons";
import "./snooze.css";

export function FollowUpControl({ days, onChange, keys }: { days: number | null; onChange: (d: number | null) => void; keys?: string[] }) {
  const on = days != null;
  return (
    <label
      className={`fu${on ? " is-on" : ""}`}
      title={`${on ? followUpText(days) : "Get this conversation back if nobody replies"}. It cancels itself when someone answers.${keys?.length ? ` (${keys.join("")})` : ""}`}
    >
      <IconBell />
      <select
        className="fu-select"
        value={days ?? ""}
        onChange={(e) => onChange(e.target.value ? Number(e.target.value) : null)}
        aria-label="Remind me if no reply"
      >
        <option value="">Remind me if no reply…</option>
        {FOLLOW_UP_DAYS.map((d) => (
          <option key={d} value={d}>
            {d === 1 ? "No reply in 1 day" : `No reply in ${d} days`}
          </option>
        ))}
      </select>
    </label>
  );
}
