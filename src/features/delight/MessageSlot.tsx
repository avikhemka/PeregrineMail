// Focus's message slot (§8.4): one short fact, only when it just became true. role="status",
// never focusable, pointer-events none; fades in and out (CSS, var(--dl-dur)).

import { useSyncExternalStore } from "react";
import { messageSlot } from "./momentum";

export function MessageSlot() {
  useSyncExternalStore(messageSlot.subscribe, messageSlot.getVersion, messageSlot.getVersion);
  const m = messageSlot.current;
  return (
    <span className="dl-slot" role="status" aria-live="polite">
      {m && (
        <span key={m.id} className="dl-slot-msg">
          {m.text}
          {m.next && <span className="dl-slot-next"> {m.next}</span>}
        </span>
      )}
    </span>
  );
}
