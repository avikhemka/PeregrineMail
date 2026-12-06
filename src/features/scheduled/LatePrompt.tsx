// SND-5: a scheduled send found too late (the Mac was off) is held and the user
// is asked: Send now (⌘↵) / Keep scheduled (Esc — it waits in Scheduled) / Edit (E).
// Several late sends queue up and are asked one at a time.
//
// The prompt appears on its own (an engine event, or a scan when the window comes back), so it
// must never act on keys meant for something else:
//   - it never takes focus from a field or an open composer: while the owner is typing it waits
//     (a toast says a send is held, with Review), and asks once they leave the field;
//   - Send now is ⌘↵, never a bare Enter; Enter, E and ⌘↵ do nothing for ARM_MS after a prompt
//     (or the next one in the queue) appears, and a held key's auto-repeat never answers it;
//   - Esc (Keep scheduled) waits for the arming too: the second Esc of an Esc-Esc meant for the
//     reply and the conversation must not answer a prompt that appeared in between;
//   - when the last prompt closes, focus goes back where it was: the field or composer the owner
//     was in when the send was held (a click on the toast's Review has no place of its own);
//   - Edit opens a composer: the next held send waits behind it like any other, never over it;
//   - nothing opens a composer under it (the shell reads `lateShown`: ⌘N / C are dead, a mailto:
//     draft waits in Drafts, a Reply asks to answer first); and if one appears anyway (a race with
//     a link opening the window), the prompt steps back behind it, as the "held" toast;
//   - ⌘↵ in Scheduled or a composer rests a moment after an answer (answered.ts).

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DraftState } from "../../lib/api";
import { useCommand } from "../../app/keyboard";
import { dismissToastKey, showToast } from "../../app/toasts";
import { isEditableTarget } from "../../lib/keys";
import { workflowApi, type OutboxItemM4, type OutboxLateEvent } from "../snooze/api";
import { editSend, sendNow } from "./actions";
import { noteLateAnswer } from "./answered";
import { lateShown } from "./lateShown";
import { dueAt, lateEventFor, lateHeld, lateSentence, recipientsText } from "./model";
import "./scheduled.css";

/** Keys that answer a prompt are ignored this long after it appears (a key already on its way). */
export const ARM_MS = 600;

/** The owner is typing somewhere, or has a draft open: a prompt must not take the keyboard. */
export function ownerIsBusy(active: Element | null = document.activeElement): boolean {
  return isEditableTarget(active) || !!document.querySelector("section.composer");
}

const TOAST_KEY = "late-held";

export function LatePrompt({ onEdit, composerOpen = false }: { onEdit: (d: DraftState) => void; composerOpen?: boolean }) {
  const [queue, setQueue] = useState<{ ev: OutboxLateEvent; item: OutboxItemM4 | null }[]>([]);
  // Held sends the user already answered with "Keep scheduled" this session (not re-asked on focus).
  const answered = useRef(new Set<string>());

  // At a cold launch the backend holds overdue sends before the webview listens, so the
  // outbox:late event is lost: ask about every held row on mount and whenever the window
  // comes back (wake, or the user opening the app from the notification).
  useEffect(() => {
    let dead = false;
    const scan = () =>
      void workflowApi
        .outboxList()
        .then((list) => {
          if (dead) return;
          const held = lateHeld(list).filter((o) => !answered.current.has(o.id));
          if (!held.length) return;
          setQueue((q) => [
            ...q,
            ...held
              .filter((o) => !q.some((x) => x.ev.outboxId === o.id))
              .map((o) => ({ ev: lateEventFor(o, Date.now() / 1000), item: o })),
          ]);
        })
        .catch(() => {});
    scan();
    const onFocus = () => scan();
    const onVis = () => document.visibilityState === "visible" && scan();
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      dead = true;
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, []);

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
  const headId = head?.ev.outboxId ?? null;
  // Shown: the dialog is up (it may wait while the owner types; `review` forces it).
  const [shown, setShown] = useState(false);
  const [review, setReview] = useState(false);
  // The shell knows while the dialog is up (no composer opens under it).
  useLayoutEffect(() => {
    lateShown.set(shown && !!head);
  }, [shown, head]);
  useEffect(() => () => lateShown.set(false), []);
  // A composer appeared while the dialog was up: never leave it focused under a prompt that
  // offers "Send now ⌘↵". The prompt waits behind it (the toast) like any other held send.
  // (Review on that toast may still bring the prompt up over a composer opened first: the
  // dialog then has the focus, so ⌘↵ answers it.)
  const hadComposer = useRef(composerOpen);
  useEffect(() => {
    const appeared = composerOpen && !hadComposer.current;
    hadComposer.current = composerOpen;
    if (!appeared || !shown) return;
    setReview(false);
    setShown(false);
  }, [composerOpen, shown]);
  // An Edit is opening its composer: the rest of the queue waits until it is up (then behind it).
  const editing = useRef(false);
  const [, setEditDone] = useState(0);
  const busy = () => editing.current || ownerIsBusy();
  // Where the owner was working when a send was held while they typed: focus goes back there.
  const busyIn = useRef<Element | null>(null);
  const noteBusy = () => {
    const a = document.activeElement;
    if (isEditableTarget(a)) busyIn.current = a;
  };
  useEffect(() => {
    if (!head) {
      setShown(false);
      setReview(false);
      dismissToastKey(TOAST_KEY);
      return;
    }
    if (shown) return;
    if (!editing.current && (review || !ownerIsBusy())) {
      dismissToastKey(TOAST_KEY);
      setShown(true);
      return;
    }
    noteBusy();
    showToast({
      key: TOAST_KEY,
      text: queue.length > 1 ? `${queue.length} scheduled sends held` : "A scheduled send is held",
      detail: "Your Mac was off at send time. It asks when you leave the field.",
      action: { label: "Review", run: () => setReview(true) },
      ttl: null,
    });
    // Ask as soon as the owner leaves the field or closes the draft.
    const t = setInterval(() => {
      if (!busy()) setReview(true);
      else noteBusy();
    }, 250);
    return () => clearInterval(t);
  }, [head, shown, review, queue.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // Arming: Enter / E / ⌘↵ wait ARM_MS after each prompt appears.
  const armedAt = useRef(Infinity);
  const [armed, setArmed] = useState(false);
  // Before paint: a new prompt never shows the previous one's armed state.
  useLayoutEffect(() => {
    setArmed(false);
    if (!shown || !headId) return;
    armedAt.current = performance.now() + ARM_MS;
    const t = setTimeout(() => setArmed(true), ARM_MS);
    return () => clearTimeout(t);
  }, [shown, headId]);

  // Focus: taken once when the dialog appears, given back when the last prompt closes.
  const dialogRef = useRef<HTMLDivElement>(null);
  const returnTo = useRef<Element | null>(null);
  useLayoutEffect(() => {
    if (!shown) return;
    const act = document.activeElement;
    returnTo.current = act && act !== document.body && !act.closest(".toast") ? act : busyIn.current;
    busyIn.current = null;
    dialogRef.current?.focus();
    return () => {
      const back = returnTo.current;
      returnTo.current = null;
      const now = document.activeElement;
      // Only when focus is nowhere (the dialog just unmounted): an Edit's composer keeps its own.
      if (now && now !== document.body && !dialogRef.current?.contains(now)) return;
      const composer = document.querySelector("section.composer");
      // Into an open composer: its own refocus puts the caret back where it was.
      if (composer && (!(back instanceof HTMLElement) || !back.isConnected || composer.contains(back))) {
        window.dispatchEvent(new Event("pg:composer-refocus"));
        if (composer.contains(document.activeElement)) return;
      }
      if (back instanceof HTMLElement && back.isConnected) back.focus({ preventScroll: true });
    };
  }, [shown]);
  useEffect(() => {
    if (shown && headId) dialogRef.current?.focus();
  }, [shown, headId]);

  const next = () => {
    noteLateAnswer();
    setQueue((q) => q.slice(1));
  };
  const keep = () => {
    if (head) answered.current.add(head.ev.outboxId);
    next();
    return true;
  };
  const isArmed = () => performance.now() >= armedAt.current;
  // Esc with focus outside the dialog: answers only once armed (a held Esc's repeat never gets
  // here: Keymap.handle runs only `repeat` commands on auto-repeat).
  useCommand("nav.back", () => (!isArmed() ? true : keep()), shown && !!head);

  // The prompt owns its keys while it is up, even when focus is elsewhere (a slow first render,
  // a click outside, focus restored late by something behind it): E / ⌘↵ must never fall
  // through to the list (where E is Done). Text fields keep their own typing.
  const keyRef = useRef<((e: KeyboardEvent) => void) | null>(null);
  useEffect(() => {
    if (!shown || !head) return;
    const onWin = (e: KeyboardEvent) => {
      const t = e.target as Node | null;
      if (t && dialogRef.current?.contains(t)) return; // the dialog's own handler runs
      const el = e.target as HTMLElement | null;
      if (el && (el.isContentEditable || el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT")) return;
      keyRef.current?.(e);
    };
    window.addEventListener("keydown", onWin, true);
    return () => window.removeEventListener("keydown", onWin, true);
  }, [shown, !!head]);

  if (!head || !shown) return null;
  const { ev, item } = head;
  const due = ev.sendAt ?? (item ? dueAt(item) : null);
  const now = new Date();

  const doSend = () => {
    next();
    void sendNow(ev.outboxId);
  };
  const doEdit = () => {
    if (document.querySelector("section.composer")) {
      showToast({ text: "Finish or close the open draft first", detail: "Esc keeps it in Drafts.", ttl: 3000 });
      return;
    }
    next();
    // The composer opens over the list: the next held send (if any) waits behind it.
    editing.current = true;
    setShown(false);
    setReview(false);
    void editSend(ev.outboxId, onEdit).finally(() => {
      editing.current = false;
      setEditDone((n) => n + 1);
    });
  };

  const onKey = (e: React.KeyboardEvent) => {
    const fresh = !e.repeat && isArmed();
    const mod = e.metaKey || e.ctrlKey;
    if (e.key === "Escape" && !mod && !e.altKey) {
      e.preventDefault();
      if (fresh) keep();
    } else if (e.key === "Enter" && mod && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      if (fresh) doSend();
    } else if ((e.key === "e" || e.key === "E") && !mod && !e.altKey) {
      e.preventDefault();
      if (fresh) doEdit();
    } else if (e.key === "Enter" || e.key === " ") {
      // A bare Enter never sends. On a button the owner moved to (Tab), it presses it, once armed.
      const onButton = e.target instanceof HTMLButtonElement && e.target !== e.currentTarget;
      if (!onButton || !fresh) e.preventDefault();
    } else if (mod || e.altKey) {
      return; // ⌘K, ⌘, … stay app shortcuts
    }
    e.stopPropagation();
  };
  // Window-level fallback for E and ⌘↵ (Esc already goes through nav.back).
  keyRef.current = (e: KeyboardEvent) => {
    const mod = e.metaKey || e.ctrlKey;
    const isE = (e.key === "e" || e.key === "E") && !mod && !e.altKey;
    const isSend = e.key === "Enter" && mod && !e.altKey && !e.shiftKey;
    // A bare Enter never sends, and must not reach the list behind the prompt either.
    if (e.key === "Enter" && !mod) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    if (!isE && !isSend) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.repeat || !isArmed()) return;
    if (isE) doEdit();
    else doSend();
  };

  return (
    <div className="modal-scrim" onMouseDown={(e) => e.target === e.currentTarget && keep()}>
      <div className="modal late" role="alertdialog" aria-labelledby="late-title" aria-describedby="late-body" tabIndex={-1} ref={dialogRef} onKeyDown={onKey} data-armed={armed ? "" : undefined}>
        <p className="late-kicker">Scheduled send held{queue.length > 1 ? ` · 1 of ${queue.length}` : ""}</p>
        <h2 id="late-title" className="late-subject">{item?.subject || (item ? "(no subject)" : "A scheduled message")}</h2>
        {item && <p className="late-to">To {recipientsText(item)}</p>}
        <p id="late-body" className="late-body">
          {lateSentence(due, now)} It hasn’t been sent. Send it now, or keep it waiting?
        </p>
        <div className="late-actions">
          <button className="btn btn-primary" onClick={doSend}>
            Send now <kbd>⌘</kbd><kbd>↵</kbd>
          </button>
          <button className="btn" onClick={keep} data-tip="It stays held in Scheduled until you send, edit or reschedule it">
            Keep scheduled <kbd>Esc</kbd>
          </button>
          <button className="btn" onClick={doEdit}>
            Edit <kbd>E</kbd>
          </button>
        </div>
      </div>
    </div>
  );
}
