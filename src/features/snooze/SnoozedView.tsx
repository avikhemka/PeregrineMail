// Reminders view (G H; SNZ-6, 0.2.11): everything snoozed and every reminder ("remind me",
// SNZ-5) with its due time, soonest first, each marked by kind, grouped Today / Tomorrow /
// This week / Later. J/K move, Enter opens, H changes the time, Backspace unsnoozes (back to
// the inbox now) or removes the reminder (the thread was never moved).

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, type AccountSummary, type Participant } from "../../lib/api";
import { accountColor, participantsLabel } from "../../lib/format";
import { nextFrame } from "../../lib/frame";
import { formatFull } from "../../lib/time";
import { useCommand } from "../../app/keyboard";
import { loadThread, peekThread } from "../thread/threadCache";
import { IconBell, IconClockSmall } from "./icons";
import { workflowApi, type FollowUpItem, type SnoozeItem } from "./api";
import { cancelSnoozes, cancelThreadReminders, editSnooze, setThreadReminder } from "./controller";
import { remindStore, useReminders } from "./remindStore";
import { REMIND_PRESETS, modeText, remindValidator } from "./remind";
import { keymap, chordFromEvent } from "../../lib/keys";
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
  /** The cursor's conversation whenever it changes (null: none): the reading pane follows it. */
  onCursor?: (threadId: string | null) => void;
}

type Entry = SnoozeItem & { kind: "snooze" | "remind"; cancelOnReply?: boolean };
type Display = Entry & { subject: string; snippet: string; participants: Participant[] };

function fromReminder(f: FollowUpItem): Entry {
  return { id: `fu:${f.id}`, accountId: f.accountId, threadId: f.threadId, until: f.due, createdAt: f.createdAt, subject: f.subject || undefined, participants: f.recipients?.length ? f.recipients : undefined, kind: "remind", cancelOnReply: f.cancelOnReply };
}

function withDetail(s: Entry): Display {
  const d = peekThread(s.threadId);
  const last = d?.messages[d.messages.length - 1];
  return {
    ...s,
    subject: s.subject ?? d?.subject ?? "",
    snippet: s.snippet ?? last?.snippet ?? "",
    participants: s.participants ?? (d ? [...new Map(d.messages.flatMap((m) => m.from).map((p) => [p.email, p])).values()] : []),
  };
}

export function SnoozedView({ accounts, mine, now, active, openId = null, following = false, onOpen, onOrder, onCursor }: Props) {
  const [items, setItems] = useState<SnoozeItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cursor, setCursor] = useState(0);
  const [editing, setEditing] = useState<Entry | null>(null);
  const [editMode, setEditMode] = useState(true);
  const remindVersion = useReminders();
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

  // Started once for the app; refreshed whenever the view opens (a reminder a send started
  // while it was closed is listed even if its change event was missed).
  useEffect(() => {
    remindStore.start();
    void remindStore.refresh();
  }, []);
  const shown = useMemo(() => {
    if (!items) return [];
    const all: Entry[] = [...items.map((s) => ({ ...s, kind: "snooze" as const })), ...remindStore.list().map(fromReminder)];
    all.sort((a, b) => a.until - b.until || a.threadId.localeCompare(b.threadId) || a.kind.localeCompare(b.kind));
    return all.map(withDetail);
  }, [items, now, remindVersion]); // eslint-disable-line react-hooks/exhaustive-deps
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
  /** ⌘⇧H / Tab → mode on a reminder being edited: saved at once, at its current time. */
  const applyEditMode = (m: boolean) => {
    if (m === editMode) return;
    setEditMode(m);
    const t = editing;
    if (t && t.kind === "remind" && t.until * 1000 > Date.now()) {
      setEditing({ ...t, cancelOnReply: m });
      void setThreadReminder({ id: t.threadId, accountId: t.accountId, subject: t.subject ?? "" }, new Date(t.until * 1000), m);
    }
  };
  const edit = (s: Entry) => {
    setEditMode(s.cancelOnReply !== false);
    setEditing(s);
  };
  useCommand("snooze.open", () => (cur ? (edit(cur), true) : false), keys);
  const unsnooze = (s: Entry | undefined) => {
    if (!s) return false;
    if (s.kind === "remind") {
      void cancelThreadReminders([s.threadId]);
      return true;
    }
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
        <p className="empty-title">Nothing snoozed, no reminders.</p>
        <p className="empty-body">
          Press <kbd>H</kbd> on a conversation to put it away until you need it, or <kbd>⌘⇧H</kbd> while writing to be reminded if nobody replies. Either way it comes back to the top of your Inbox.
        </p>
      </div>
    );
  }

  let lastBucket = "";
  return (
    <div className="snz-list scroll" ref={listRef} role="listbox" aria-label="Snoozed conversations and reminders">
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
              className={`snz-row${isCur ? " is-active" : ""}${s.kind === "remind" ? " snz-row--remind" : ""}`}
              data-kind={s.kind}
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
              <span className="snz-kind">{s.kind === "remind" ? `Reminder · ${modeText(s.cancelOnReply !== false)}` : "Snoozed"}</span>
              <span className="snz-due" data-tip={`${s.kind === "remind" ? "Reminds" : "Returns"} ${formatFull(s.until)}`}>
                {s.kind === "remind" ? <IconBell /> : <IconClockSmall />}
                {dueLabel(s.until, now)}
              </span>
              <span className="snz-acts" onMouseDown={(e) => e.stopPropagation()}>
                <button className="row-act" data-tip="Change time" data-cmd={isCur ? "snooze.open" : undefined} aria-label="Change time" onClick={() => { setCursor(i); edit(s); }}>
                  <IconClockSmall />
                </button>
                <button className="row-act snz-act-text" data-tip={s.kind === "remind" ? "Remove the reminder" : "Unsnooze — back to the Inbox now"} data-cmd={isCur ? "snooze.cancel" : undefined} onClick={() => unsnooze(s)}>
                  {s.kind === "remind" ? "Remove" : "Unsnooze"}
                </button>
              </span>
            </div>
          </div>
        );
      })}
      {editing && editing.kind === "remind" && (
        <WhenPicker
          title="Change reminder"
          verb="Remind"
          headerNote={modeText(editMode)}
          current={editing.until}
          presetInputs={REMIND_PRESETS}
          validate={remindValidator()}
          onKey={(e) => {
            const c = chordFromEvent(e.nativeEvent);
            if (c && keymap.keysFor("composer.remind").includes(c)) {
              applyEditMode(!editMode);
              return true;
            }
            return false;
          }}
          options={[
            { id: "ifNoReply", label: "If no reply", pressed: editMode, onSelect: () => applyEditMode(true) },
            { id: "regardless", label: "Regardless", pressed: !editMode, onSelect: () => applyEditMode(false) },
            { id: "remove", label: "Remove reminder", onSelect: () => { const t = editing; setEditing(null); void cancelThreadReminders([t.threadId]); } },
          ]}
          onClose={() => setEditing(null)}
          onPick={(at) => {
            const target = editing;
            setEditing(null);
            void setThreadReminder({ id: target.threadId, accountId: target.accountId, subject: target.subject ?? "" }, at, editMode);
          }}
        />
      )}
      {editing && editing.kind === "snooze" && (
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
