// Snoozed view (SNZ-6): everything snoozed with its due time, soonest first,
// grouped Today / Tomorrow / This week / Later. J/K move, Enter opens,
// H changes the time, Backspace unsnoozes (back to the inbox now).

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type AccountSummary, type Participant } from "../../lib/api";
import { accountColor, participantsLabel } from "../../lib/format";
import { nextFrame } from "../../lib/frame";
import { formatFull } from "../../lib/time";
import { useCommand } from "../../app/keyboard";
import { loadThread, peekThread } from "../thread/threadCache";
import { IconClockSmall } from "./icons";
import { workflowApi, type SnoozeItem } from "./api";
import { cancelSnoozes, editSnooze } from "./controller";
import { dueBucket, dueLabel, sortSnoozes } from "./model";
import { snoozeStore } from "./store";
import { WhenPicker } from "./WhenPicker";
import "./snooze.css";

interface Props {
  accounts: Map<string, AccountSummary>;
  mine: Set<string>;
  now: Date;
  /** Keys are live (no thread open, no modal). */
  active: boolean;
  /** The conversation open over this view (opened from it), if any. */
  openId?: string | null;
  /** J/K step through Snoozed's own order while a conversation opened from it is shown (no modal). */
  following?: boolean;
  onOpen: (threadId: string) => void;
  /** Snoozed's order (thread ids, soonest first) whenever it changes: the Shell picks the
   *  conversation E / # move on to from it, so triage follows the same order as J / K. */
  onOrder?: (threadIds: string[]) => void;
}

type Display = SnoozeItem & { subject: string; snippet: string; participants: Participant[] };

function withDetail(s: SnoozeItem): Display {
  const d = peekThread(s.threadId);
  const last = d?.messages[d.messages.length - 1];
  return {
    ...s,
    subject: s.subject ?? d?.subject ?? "",
    snippet: s.snippet ?? last?.snippet ?? "",
    participants: s.participants ?? (d ? [...new Map(d.messages.flatMap((m) => m.from).map((p) => [p.email, p])).values()] : []),
  };
}

export function SnoozedView({ accounts, mine, now, active, openId = null, following = false, onOpen, onOrder }: Props) {
  const [items, setItems] = useState<SnoozeItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cursor, setCursor] = useState(0);
  const [editing, setEditing] = useState<SnoozeItem | null>(null);
  const [, bump] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      const list = await workflowApi.snoozesList();
      setItems(sortSnoozes(list));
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
    const un = [api.onMailChanged(again), workflowApi.onSnoozeReturned(again)];
    const unStore = snoozeStore.subscribe(again);
    return () => {
      cancel?.();
      unStore();
      for (const p of un) void p.then((f) => f()).catch(() => {});
    };
  }, [load]);

  // Fetch thread details for items the backend sent without display fields.
  useEffect(() => {
    if (!items) return;
    const missing = items.filter((s) => s.subject === undefined && !peekThread(s.threadId)).slice(0, 40);
    if (!missing.length) return;
    let live = true;
    void Promise.allSettled(missing.map((s) => loadThread(s.threadId))).then(() => live && bump((n) => n + 1));
    return () => {
      live = false;
    };
  }, [items]);

  const shown = useMemo(() => (items ?? []).map(withDetail), [items, now]); // eslint-disable-line react-hooks/exhaustive-deps
  const cur = shown[Math.min(cursor, shown.length - 1)];
  const orderKey = shown.map((s) => s.threadId).join("\n");
  useEffect(() => {
    onOrder?.(orderKey ? orderKey.split("\n") : []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderKey]);

  useEffect(() => {
    if (cursor > 0 && cursor >= shown.length) setCursor(Math.max(0, shown.length - 1));
  }, [shown.length, cursor]);
  useEffect(() => {
    listRef.current?.querySelector(".snz-row.is-active")?.scrollIntoView({ block: "nearest" });
  }, [cursor]);

  // The open conversation keeps the cursor on its row, so Esc comes back to it.
  const openIndex = openId ? shown.findIndex((s) => s.threadId === openId) : -1;
  useEffect(() => {
    if (openIndex >= 0) setCursor(openIndex);
  }, [openIndex]);

  const keys = active && !editing;
  const step = (d: number) => {
    if (!shown.length) return true;
    setCursor((c) => Math.max(0, Math.min(shown.length - 1, c + d)));
    return true;
  };
  useCommand("nav.down", () => step(1), keys);
  useCommand("nav.up", () => step(-1), keys);
  // In a conversation opened from here, J/K open the next / previous snoozed one in place
  // (Snoozed's order, soonest first), like J/K in a conversation opened from a list.
  const follow = (d: number) => {
    if (!shown.length) return true;
    const last = shown.length - 1;
    // The open conversation left Snoozed (it returned, or was unsnoozed): the row that slid
    // under the cursor is the next one, so J opens it rather than skipping it.
    const to = openIndex >= 0 ? Math.max(0, Math.min(last, openIndex + d)) : Math.max(0, Math.min(last, d > 0 ? cursor : cursor - 1));
    if (shown[to].threadId === openId) return true;
    setCursor(to);
    onOpen(shown[to].threadId);
    return true;
  };
  useCommand("nav.down", () => follow(1), following && !editing);
  useCommand("nav.up", () => follow(-1), following && !editing);
  useCommand("thread.open", () => (cur ? (onOpen(cur.threadId), true) : false), keys);
  useCommand("snooze.open", () => (cur ? (setEditing(cur), true) : false), keys);
  const unsnooze = (s: SnoozeItem | undefined) => {
    if (!s) return false;
    setItems((list) => list?.filter((x) => x.id !== s.id) ?? list);
    void cancelSnoozes([s]).then(load);
    return true;
  };
  useCommand("snooze.cancel", () => unsnooze(cur), keys);

  if (error && !items) {
    return (
      <div className="empty">
        <p className="empty-title">Couldn’t load snoozes.</p>
        <p className="empty-body">{error}</p>
        <button className="btn" onClick={() => void load()}>Try again</button>
      </div>
    );
  }
  if (!items) {
    return (
      <div className="snz-list snz-list--loading" aria-busy="true">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="snz-row snz-row--skel">
            <span className="skel" style={{ width: 120 + i * 30 }} />
            <span className="skel" style={{ width: 90 }} />
          </div>
        ))}
      </div>
    );
  }
  if (!shown.length) {
    return (
      <div className="empty">
        <p className="empty-title">Nothing snoozed.</p>
        <p className="empty-body">
          Press <kbd>H</kbd> on a conversation to put it away until you need it. It comes back to the top of your Inbox.
        </p>
      </div>
    );
  }

  let lastBucket = "";
  return (
    <div className="snz-list scroll" ref={listRef} role="listbox" aria-label="Snoozed conversations">
      {shown.map((s, i) => {
        const bucket = dueBucket(s.until, now);
        const head = bucket !== lastBucket ? bucket : null;
        lastBucket = bucket;
        const acc = accounts.get(s.accountId);
        const isCur = i === cursor;
        return (
          <div key={s.id} className="snz-group">
            {head && <div className="snz-bucket">{head}</div>}
            <div
              className={`snz-row${isCur ? " is-active" : ""}`}
              role="option"
              aria-selected={isCur}
              onMouseDown={() => setCursor(i)}
              onDoubleClick={() => onOpen(s.threadId)}
            >
              <span className="acc-dot snz-dot" style={{ ["--acc" as string]: accountColor(acc?.color) }} title={acc?.email} />
              <span className="snz-from" title={s.participants.map((p) => p.email).join(", ")}>
                {s.participants.length ? participantsLabel(s.participants, mine) : "…"}
              </span>
              <span className="snz-text">
                <span className="snz-subject">{s.subject || (peekThread(s.threadId) ? "(no subject)" : "Loading…")}</span>
                {s.snippet && <span className="snz-snippet">{s.snippet}</span>}
              </span>
              <span className="snz-due" title={`Returns ${formatFull(s.until)}`}>
                <IconClockSmall />
                {dueLabel(s.until, now)}
              </span>
              <span className="snz-acts" onMouseDown={(e) => e.stopPropagation()}>
                <button className="row-act" title="Change time (H)" aria-label="Change time" onClick={() => { setCursor(i); setEditing(s); }}>
                  <IconClockSmall />
                </button>
                <button className="row-act snz-act-text" title="Unsnooze — back to the Inbox now (⌫)" onClick={() => unsnooze(s)}>
                  Unsnooze
                </button>
              </span>
            </div>
          </div>
        );
      })}
      {editing && (
        <WhenPicker
          title="Change snooze"
          verb="Snooze"
          current={editing.until}
          onClose={() => setEditing(null)}
          onPick={(at, label) => {
            const target = editing;
            setEditing(null);
            setItems((list) => (list ? sortSnoozes(list.map((x) => (x.id === target.id ? { ...x, until: Math.floor(at.getTime() / 1000) } : x))) : list));
            void editSnooze([target], at, label).then(load);
          }}
        />
      )}
    </div>
  );
}
