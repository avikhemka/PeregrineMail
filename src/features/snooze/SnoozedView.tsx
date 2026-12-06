// Reminders view (G H; docs/remind-me.md §4): every reminder, one row per conversation, soonest
// first, grouped Today / Tomorrow / This week / Later, each with the bell, its time and its
// mode. J/K move, Enter opens, H changes the time, Backspace removes it (a conversation out
// of the inbox comes back now). Both mechanisms (snooze, follow-up) are one list here.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type AccountSummary, type Participant } from "../../lib/api";
import { accountColor, participantsLabel } from "../../lib/format";
import { formatFull } from "../../lib/time";
import { useCommand } from "../../app/keyboard";
import { loadThread, peekThread } from "../thread/threadCache";
import { IconBell, IconClockSmall } from "./icons";
import type { ReminderItem } from "./api";
import { editReminder, removeReminders } from "./controller";
import { remindStore, useReminders } from "./remindStore";
import { REMIND_TITLE_TIP, modeText, remindValidator, remindWhen } from "./remind";
import { dueBucket, dueLabel, reminderDueTip } from "./model";
import { WhenPicker } from "./WhenPicker";
import { noteRemindersShown } from "./timings";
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
  /** The cursor's conversation whenever it changes (null: none): the reading pane follows it. */
  onCursor?: (threadId: string | null) => void;
}

/** Rows rendered at first (2,000 reminders all at once would cost G H ~300 ms); more follow as
 *  the list scrolls or the cursor nears the end, behind a spacer that keeps the scrollbar true. */
const PAGE = 60;
const ROW_H = 48;

type Display = ReminderItem & { subject: string; snippet: string; participants: Participant[] };

function withDetail(s: ReminderItem): Display {
  const d = peekThread(s.threadId);
  const last = d?.messages[d.messages.length - 1];
  return {
    ...s,
    subject: s.subject || d?.subject || "",
    snippet: s.snippet ?? last?.snippet ?? "",
    participants: s.participants?.length ? s.participants : d ? [...new Map(d.messages.flatMap((m) => m.from).map((p) => [p.email, p])).values()] : [],
  };
}

export function SnoozedView({ accounts, mine, now, active, openId = null, following = false, onOpen, onOrder, onCursor }: Props) {
  const [cursor, setCursor] = useState(0);
  const [editing, setEditing] = useState<ReminderItem | null>(null);
  const [editMode, setEditMode] = useState(true);
  const version = useReminders();
  const [, bump] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  // Started once for the app; refreshed whenever the view opens (a reminder a send started
  // while it was closed is listed even if its change event was missed).
  useEffect(() => {
    remindStore.start();
    void remindStore.refresh();
  }, []);
  const items = remindStore.loaded ? remindStore.list() : null;

  // Fetch thread details for items the backend sent without display fields.
  useEffect(() => {
    if (!items) return;
    const missing = items.filter((s) => !s.subject && !peekThread(s.threadId)).slice(0, 40);
    if (!missing.length) return;
    let live = true;
    void Promise.allSettled(missing.map((s) => loadThread(s.threadId))).then(() => live && bump((n) => n + 1));
    return () => {
      live = false;
    };
  }, [items]);

  const shown = useMemo(() => (items ?? []).map(withDetail), [items, now, version]); // eslint-disable-line react-hooks/exhaustive-deps
  // Bench (ui.reminders_view_open): the first commit with the rows.
  const noted = useRef(false);
  useLayoutEffect(() => {
    if (noted.current || !items) return;
    noted.current = true;
    noteRemindersShown();
  }, [items]);
  const cur = shown[Math.min(cursor, shown.length - 1)];
  const curId = cur?.threadId ?? null;
  const onCursorRef = useRef(onCursor);
  onCursorRef.current = onCursor;
  useLayoutEffect(() => {
    onCursorRef.current?.(curId);
  }, [curId]);
  useEffect(() => () => onCursorRef.current?.(null), []);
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

  const [limit, setLimit] = useState(PAGE);
  const upto = Math.min(shown.length, Math.max(limit, cursor + PAGE / 2, openIndex + PAGE / 2));
  const onScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    if (upto < shown.length && el.scrollTop + el.clientHeight > el.scrollHeight - 12 * ROW_H) setLimit((l) => Math.max(l, upto) + PAGE * 2);
  };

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
  /** Tab / ⌘⇧H → mode on the reminder being edited: pending until ↵ (↵ alone keeps its time),
   *  Esc leaves it as it was. */
  const applyEditMode = (m: boolean) => setEditMode(m);
  const edit = (s: ReminderItem) => {
    setEditMode(s.ifNoReply);
    setEditing(s);
  };
  useCommand("snooze.open", () => (cur ? (edit(cur), true) : false), keys);
  const remove = (s: ReminderItem | undefined) => {
    if (!s) return false;
    void removeReminders([s.threadId]);
    return true;
  };
  useCommand("snooze.cancel", () => remove(cur), keys);

  const error = remindStore.error;
  if (error && !items) {
    return (
      <div className="empty">
        <p className="empty-title">Couldn’t load reminders.</p>
        <p className="empty-body">{error}</p>
        <button className="btn" onClick={() => void remindStore.refresh()}>Try again</button>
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
        <p className="empty-title">No reminders.</p>
        <p className="empty-body">
          Press <kbd>H</kbd> on a conversation to get it back at a time you pick, or <kbd>⌘⇧H</kbd> while writing. Not sure when? <kbd>T</kbd> puts it on Think later.
        </p>
      </div>
    );
  }

  let lastBucket = "";
  return (
    <div className="snz-list scroll" ref={listRef} role="listbox" aria-label="Reminders" onScroll={onScroll}>
      {shown.slice(0, upto).map((s, i) => {
        const bucket = dueBucket(s.due, now);
        const head = bucket !== lastBucket ? bucket : null;
        lastBucket = bucket;
        const acc = accounts.get(s.accountId);
        const isCur = i === cursor;
        return (
          <div key={s.threadId} className="snz-group">
            {head && <div className="snz-bucket">{head}</div>}
            <div
              className={`snz-row${isCur ? " is-active" : ""}`}
              data-kind={s.kind}
              data-mode={s.ifNoReply ? "ifNoReply" : "regardless"}
              role="option"
              aria-selected={isCur}
              onMouseDown={() => setCursor(i)}
              onDoubleClick={() => onOpen(s.threadId)}
            >
              <span className="acc-dot snz-dot" style={{ ["--acc" as string]: accountColor(acc?.color) }} data-tip={acc?.email} />
              <span className="snz-from" data-tip={s.participants.map((p) => p.email).join(", ")}>
                {s.participants.length ? participantsLabel(s.participants, mine) : "…"}
              </span>
              <span className="snz-text">
                <span className="snz-subject">{s.subject || (peekThread(s.threadId) ? "(no subject)" : "Loading…")}</span>
                {s.snippet && <span className="snz-snippet">{s.snippet}</span>}
              </span>
              <span className="snz-kind">{modeText(s.ifNoReply)}</span>
              <span className="snz-due" data-tip={`${reminderDueTip(remindWhen(s.due, now), s.ifNoReply)} (${formatFull(s.due)})`}>
                <IconBell />
                {dueLabel(s.due, now)}
              </span>
              <span className="snz-acts" onMouseDown={(e) => e.stopPropagation()}>
                <button className="row-act" data-tip="Change time" data-cmd={isCur ? "snooze.open" : undefined} aria-label="Change time" onClick={() => { setCursor(i); edit(s); }}>
                  <IconClockSmall />
                </button>
                <button className="row-act snz-act-text" data-tip={s.kind === "away" ? "Remove the reminder: back in your Inbox now" : "Remove the reminder"} data-cmd={isCur ? "snooze.cancel" : undefined} onClick={() => remove(s)}>
                  Remove
                </button>
              </span>
            </div>
          </div>
        );
      })}
      {upto < shown.length && <div className="snz-rest" style={{ height: (shown.length - upto) * ROW_H }} aria-hidden="true" />}
      {editing && (
        <WhenPicker
          title="Change reminder"
          titleTip={REMIND_TITLE_TIP}
          verb="Remind"
          mode={{ ifNoReply: editMode, set: applyEditMode }}
          current={editing.due}
          validate={remindValidator()}
          onRemove={() => {
            const t = editing;
            setEditing(null);
            void removeReminders([t.threadId]);
          }}
          onClose={() => setEditing(null)}
          onKeep={() => {
            const t = editing;
            setEditing(null);
            void editReminder(t, new Date(t.due * 1000), editMode);
          }}
          onPick={(at) => {
            const target = editing;
            setEditing(null);
            void editReminder(target, at, editMode);
          }}
        />
      )}
    </div>
  );
}
