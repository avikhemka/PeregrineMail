// Scheduled view (SND-3): mail you scheduled, and sends that need you — late sends
// waiting for you and failed sends, scheduled sends soonest first, scheduled sends in
// flight, and the last day's sent scheduled mail. An ordinary send in its undo window
// never shows here (its toast is the only place it lives; model.ts sectionOf). J/K move;
// Enter edits (back to the composer), H reschedules, ⌘↵ sends now (or retries
// a failed send), Backspace cancels (it stays in Drafts).

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, type AccountSummary, type DraftState } from "../../lib/api";
import { accountColor } from "../../lib/format";
import { nextFrame } from "../../lib/frame";
import { formatFull } from "../../lib/time";
import { useCommand } from "../../app/keyboard";
import { keymap } from "../../lib/keys";
import { workflowApi, type OutboxItemM4 } from "../snooze/api";
import { IconClockSmall } from "../snooze/icons";
import { WhenPicker } from "../snooze/WhenPicker";
import { justAnsweredLate } from "./answered";
import { cancelSend, editSend, rescheduleSend, retrySend, sendNow } from "./actions";
import { canEdit, canReschedule, canSendNow, dueAt, duplicateWarning, flatOutbox, isLate, mayHaveBeenDelivered, outboxSections, recipientsText, stateText } from "./model";
import "./scheduled.css";

/** ⌘↵ (Send now) rests this long after the list gets the keyboard back (a composer closed). */
export const SEND_NOW_ARM_MS = 700;

interface Props {
  accounts: Map<string, AccountSummary>;
  now: Date;
  active: boolean;
  onEdit: (d: DraftState) => void;
}

export function ScheduledView({ accounts, now, active, onEdit }: Props) {
  const [items, setItems] = useState<OutboxItemM4[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cursor, setCursor] = useState(0);
  const [picking, setPicking] = useState<OutboxItemM4 | null>(null);
  // SND-6: a retry that may duplicate needs a second, explicit press.
  const [confirmRetry, setConfirmRetry] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      setItems(await workflowApi.outboxList());
      setError(null);
    } catch (e) {
      setError(e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e));
    }
  }, []);

  useEffect(() => {
    void load();
    // P6: coalesced on nextFrame, so it still runs while the window is hidden.
    let cancel: (() => void) | null = null;
    const again = () => {
      cancel?.();
      cancel = nextFrame(() => void load());
    };
    const un = [api.onOutboxUpdate(again), workflowApi.onOutboxLate(again)];
    return () => {
      cancel?.();
      for (const p of un) void p.then((f) => f()).catch(() => {});
    };
  }, [load]);

  const sections = useMemo(() => outboxSections(items ?? [], now), [items, now]);
  const flat = useMemo(() => flatOutbox(items ?? [], now), [items, now]);
  const cur = flat[Math.min(cursor, flat.length - 1)];

  useEffect(() => {
    if (cursor > 0 && cursor >= flat.length) setCursor(Math.max(0, flat.length - 1));
  }, [flat.length, cursor]);
  useEffect(() => {
    listRef.current?.querySelector(".sch-row.is-active")?.scrollIntoView({ block: "nearest" });
  }, [cursor]);

  const drop = (o: OutboxItemM4) => setItems((l) => l?.filter((x) => x.id !== o.id) ?? l);
  // Edit takes the send out of the outbox before the composer shows it. Until it does, the
  // list keys rest: a second Enter would take the next send out too (and only one can show).
  // "shown": the draft was handed to the composer, but the render that makes this list
  // inactive may not have committed yet; the keys rest until the next commit (below).
  const editing = useRef<boolean | "shown">(false);
  const doEdit = (o: OutboxItemM4 | undefined) => {
    if (editing.current) return true;
    if (!o || !canEdit(o)) return false;
    drop(o);
    editing.current = true;
    void editSend(o.id, onEdit)
      .finally(() => (editing.current = "shown"))
      .then(load);
    return true;
  };
  useLayoutEffect(() => {
    if (editing.current === "shown") editing.current = false;
  });
  const doCancel = (o: OutboxItemM4 | undefined) => {
    if (!o || !canEdit(o)) return false;
    drop(o);
    void cancelSend(o.id, onEdit).then(load);
    return true;
  };
  const doNow = (o: OutboxItemM4 | undefined) => {
    if (!o) return false;
    if (o.state === "failed" || o.state === "unknown") {
      const dup = mayHaveBeenDelivered(o);
      if (dup && confirmRetry !== o.id) {
        setConfirmRetry(o.id);
        return true;
      }
      setConfirmRetry(null);
      void retrySend(o.id, dup).then(load);
    }
    else if (canSendNow(o)) void sendNow(o.id).then(load);
    else return false;
    return true;
  };

  // ⌘↵ is also the composer's Send: a send from a composer opened here hands the keyboard back
  // to this list at once, so a second press (or the key's repeat) must not send the cursor row.
  // Send now by key waits SEND_NOW_ARM_MS after the list becomes active again (audit #9); a
  // repeat never reaches it (Keymap.handle runs only `repeat` commands on auto-repeat), so the
  // duplicate-retry confirmation (SND-6) needs a fresh press too. The late-send prompt answers
  // ⌘↵ over this list without making it inactive: a second press right after it closed rests too.
  // The palette's Send now and the row button are deliberate and act at once.
  const armedAt = useRef(0);
  const wasActive = useRef(active);
  useLayoutEffect(() => {
    if (active && !wasActive.current) armedAt.current = performance.now() + SEND_NOW_ARM_MS;
    wasActive.current = active;
  }, [active]);
  const keyNow = () => {
    // Judged by when the key was pressed, not when this runs: on a busy Mac the second press of
    // a double ⌘↵ can be handled after the window although it was pressed well inside it.
    const at = keymap.currentPressAt ?? performance.now();
    if (keymap.currentChord !== null && (at < armedAt.current || justAnsweredLate(at))) return true;
    if (editing.current) return true;
    return doNow(cur);
  };

  const keys = active && !picking;
  const step = (d: number) => {
    setConfirmRetry(null);
    setCursor((c) => Math.max(0, Math.min(flat.length - 1, c + d)));
    return true;
  };
  useCommand("nav.down", () => step(1), keys);
  useCommand("nav.up", () => step(-1), keys);
  // Enter edits (which takes the send out of the outbox); Space and O, thread.open's other keys,
  // are a look elsewhere and must never un-schedule a send by accident, so they are inert here.
  useCommand("thread.open", () => (keymap.currentChord === "space" || keymap.currentChord === "o" ? false : doEdit(cur)), keys);
  useCommand("snooze.open", () => (cur && canReschedule(cur) ? (setPicking(cur), true) : false), keys);
  useCommand("scheduled.cancel", () => (editing.current ? true : doCancel(cur)), keys);
  useCommand("scheduled.sendNow", keyNow, keys);

  if (error && !items) {
    return (
      <div className="empty">
        <p className="empty-title">Couldn’t load the outbox.</p>
        <p className="empty-body">{error}</p>
        <button className="btn" onClick={() => void load()}>Try again</button>
      </div>
    );
  }
  if (!items) return <div className="sch-list" aria-busy="true" />;
  if (!flat.length) {
    return (
      <div className="empty">
        <p className="empty-title">Nothing scheduled.</p>
        <p className="empty-body">
          In the composer, <kbd>⌘</kbd><kbd>⇧</kbd><kbd>L</kbd> sends a message later. It waits here until then, and you can edit or cancel it.
        </p>
      </div>
    );
  }

  let i = -1;
  return (
    <div className="sch-list scroll" ref={listRef} role="listbox" aria-label="Scheduled and outgoing messages">
      {sections.map(({ section, items: list }) => (
        <div key={section} className="sch-section">
          <div className={`sch-bucket${section === "Needs you" ? " is-warn" : ""}`}>{section}</div>
          {list.map((o) => {
            i++;
            const idx = i;
            const acc = accounts.get(o.accountId);
            const late = isLate(o);
            const bad = o.state === "failed" || o.state === "unknown";
            const due = dueAt(o);
            return (
              <div
                key={o.id}
                className={`sch-row${idx === cursor ? " is-active" : ""}${late || bad ? " is-attn" : ""}${o.state === "sent" ? " is-done" : ""}`}
                role="option"
                aria-selected={idx === cursor}
                onMouseDown={() => setCursor(idx)}
                onDoubleClick={() => doEdit(o)}
              >
                <span className="acc-dot" style={{ ["--acc" as string]: accountColor(acc?.color) }} data-tip={acc?.email} />
                <span className="sch-to" data-tip={o.to.map((p) => p.email).join(", ")}>
                  To {recipientsText(o)}
                </span>
                <span className="sch-text">
                  <span className="sch-subject">{o.subject || "(no subject)"}</span>
                  {(bad || late) && <span className="sch-error">{late ? "Held — your Mac was off at send time" : o.error ?? ""}</span>}
                  {o.waitingEngine && <span className="sch-error">Waiting to send — mail engine is restarting</span>}
                  {o.state === "failed" && o.autoRetryAt ? <span className="sch-error">Not sent yet — trying again by itself</span> : null}
                  {confirmRetry === o.id && (
                    <span className="sch-dup" role="alert">
                      {duplicateWarning(o)} Press <kbd>⌘</kbd><kbd>↵</kbd> or Send again to send it anyway.
                    </span>
                  )}
                </span>
                <span className={`sch-state sch-state--${late ? "late" : o.state}`} data-tip={due ? `Scheduled for ${formatFull(due)}` : o.state}>
                  {o.state === "scheduled" && !late && <IconClockSmall />}
                  {stateText(o, now)}
                </span>
                <span className="sch-acts" onMouseDown={(e) => e.stopPropagation()}>
                  {(canSendNow(o) || bad) && (
                    <button
                      className={`row-act sch-act${confirmRetry === o.id ? " is-confirm" : ""}`}
                      data-tip={bad ? (mayHaveBeenDelivered(o) ? "Send again — it may already have been delivered" : "Try again") : "Send now"}
                      data-cmd={idx === cursor ? "scheduled.sendNow" : undefined}
                      onClick={() => doNow(o)}
                    >
                      {confirmRetry === o.id ? "Send again" : bad ? "Retry" : "Send now"}
                    </button>
                  )}
                  {canReschedule(o) && (
                    <button className="row-act" data-tip="Reschedule" data-cmd={idx === cursor ? "snooze.open" : undefined} aria-label="Reschedule" onClick={() => { setCursor(idx); setPicking(o); }}>
                      <IconClockSmall size={14} />
                    </button>
                  )}
                  {canEdit(o) && (
                    <>
                      <button className="row-act sch-act" data-tip="Edit — back to the composer" data-keys={idx === cursor ? "enter" : undefined} onClick={() => doEdit(o)}>Edit</button>
                      <button className="row-act sch-act" data-tip="Cancel the send; it stays in Drafts" data-cmd={idx === cursor ? "scheduled.cancel" : undefined} onClick={() => doCancel(o)}>Cancel</button>
                    </>
                  )}
                </span>
              </div>
            );
          })}
        </div>
      ))}
      {picking && (
        <WhenPicker
          title="Reschedule"
          verb="Schedule"
          current={dueAt(picking)}
          onClose={() => setPicking(null)}
          onPick={(at, label) => {
            const o = picking;
            setPicking(null);
            setItems((l) => l?.map((x) => (x.id === o.id ? { ...x, state: "scheduled", needsConfirmation: false, sendAt: Math.floor(at.getTime() / 1000) } : x)) ?? l);
            void rescheduleSend(o.id, at, label).then(load);
          }}
        />
      )}
    </div>
  );
}
