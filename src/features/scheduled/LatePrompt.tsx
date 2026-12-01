// SND-5: a scheduled send found too late (the Mac was off) is held and the user
// is asked: Send now (↵) / Keep scheduled (Esc — it waits in Scheduled) / Edit (E).
// Several late sends queue up and are asked one at a time.

import { useEffect, useState } from "react";
import type { DraftState } from "../../lib/api";
import { useCommand } from "../../app/keyboard";
import { workflowApi, type OutboxItemM4, type OutboxLateEvent } from "../snooze/api";
import { editSend, sendNow } from "./actions";
import { dueAt, lateSentence, recipientsText } from "./model";
import "./scheduled.css";

export function LatePrompt({ onEdit }: { onEdit: (d: DraftState) => void }) {
  const [queue, setQueue] = useState<{ ev: OutboxLateEvent; item: OutboxItemM4 | null }[]>([]);

  useEffect(() => {
    const un = workflowApi.onOutboxLate((ev) => {
      setQueue((q) => (q.some((x) => x.ev.outboxId === ev.outboxId) ? q : [...q, { ev, item: null }]));
      void workflowApi
        .outboxList()
        .then((list) => {
          const item = list.find((o) => o.id === ev.outboxId) ?? null;
          setQueue((q) => q.map((x) => (x.ev.outboxId === ev.outboxId ? { ...x, item } : x)));
        })
        .catch(() => {});
    });
    return () => void un.then((f) => f()).catch(() => {});
  }, []);

  const head = queue[0];
  const next = () => setQueue((q) => q.slice(1));
  const keep = () => {
    next();
    return true;
  };
  useCommand("nav.back", keep, !!head);

  if (!head) return null;
  const { ev, item } = head;
  const due = ev.sendAt ?? (item ? dueAt(item) : null);
  const now = new Date();

  const onKey = (e: React.KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "Enter") {
      e.preventDefault();
      next();
      void sendNow(ev.outboxId);
    } else if (e.key === "e" || e.key === "E") {
      e.preventDefault();
      next();
      void editSend(ev.outboxId, onEdit);
    } else if (e.key === "Escape") {
      e.preventDefault();
      keep();
    }
    e.stopPropagation();
  };

  return (
    <div className="modal-scrim" onMouseDown={(e) => e.target === e.currentTarget && keep()}>
      <div className="modal late" role="alertdialog" aria-labelledby="late-title" aria-describedby="late-body" tabIndex={-1} ref={(el) => el?.focus()} onKeyDown={onKey}>
        <p className="late-kicker">Scheduled send held{queue.length > 1 ? ` · 1 of ${queue.length}` : ""}</p>
        <h2 id="late-title" className="late-subject">{item?.subject || (item ? "(no subject)" : "A scheduled message")}</h2>
        {item && <p className="late-to">To {recipientsText(item)}</p>}
        <p id="late-body" className="late-body">
          {lateSentence(due, now)} It hasn’t been sent. Send it now, or keep it waiting?
        </p>
        <div className="late-actions">
          <button className="btn btn-primary" onClick={() => { next(); void sendNow(ev.outboxId); }}>
            Send now <kbd>↵</kbd>
          </button>
          <button className="btn" onClick={keep} title="It stays held in Scheduled until you send, edit or reschedule it">
            Keep scheduled <kbd>Esc</kbd>
          </button>
          <button className="btn" onClick={() => { next(); void editSend(ev.outboxId, onEdit); }}>
            Edit <kbd>E</kbd>
          </button>
        </div>
      </div>
    </div>
  );
}
