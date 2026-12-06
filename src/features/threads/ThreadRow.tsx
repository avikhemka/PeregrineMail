import { memo, useEffect, useRef, useSyncExternalStore } from "react";
import type { ThreadRow as Row } from "../../lib/api";
import { accountColor, participantsLabel } from "../../lib/format";
import { formatFull, formatRelative } from "../../lib/time";
import { IconCheck, IconClip, IconEnvelope, IconStar, IconTrash } from "../../app/icons";
import { snoozeStore } from "../snooze/store";
import { remindStore } from "../snooze/remindStore";
import { thinkLaterStore } from "../focus/thinkLaterStore";
import { IconBell } from "../snooze/icons";
import { modeText, noReplyText, remindWhen, shortWhen } from "../snooze/remind";
import { muteStore } from "../thread/mute";
import { IconMute } from "../thread/ReadingParts";
import { autoSummaryStore } from "../ai/autoSummary";
import { ACTION_MARKER } from "../ai/summaryAction";
import { warmExtra } from "../thread/threadCache";
import { pointerMoved } from "../../lib/hoverIntent";
import "../snooze/snooze.css";

export type RowAction = "archive" | "trash" | "star" | "unread";

/** P7: a pointer resting this long on a row loads its thread (a pass over the list doesn't). */
export const HOVER_INTENT_MS = 65;

interface Props {
  row: Row | undefined;
  index: number;
  top: number;
  selected: boolean;
  color: string | undefined;
  accountLabel: string | undefined;
  mine: Set<string>;
  now: Date;
  onOpen: (index: number) => void;
  /** Double-click on the row itself (not its buttons or checkbox): the reading pane takes the
   *  keyboard on this conversation. Absent: a double-click is two clicks. */
  onOpenFocus?: (index: number) => void;
  /** Multi-selected (X). */
  checked?: boolean;
  onToggleCheck?: (index: number) => void;
  onAction?: (index: number, action: RowAction) => void;
  /** SRC-4: the first server-search row (draws the section rule above it). */
  serverFirst?: boolean;
  /** The list keys (E, S, U, #, X, M) act on this row: the cursor row with nothing checked. Only
   *  its buttons show those keys; another row's show the label alone (the key would act elsewhere). */
  keysHere?: boolean;
}

/** One fixed-height row. Positioned absolutely by the list (transform only). */
export const ThreadRowView = memo(function ThreadRowView({
  row,
  index,
  top,
  selected,
  color,
  accountLabel,
  mine,
  now,
  onOpen,
  onOpenFocus,
  checked = false,
  onToggleCheck,
  onAction,
  serverFirst = false,
  keysHere = false,
}: Props) {
  const style = { transform: `translateY(${top}px)` };
  // ACT-6 marker (the store changes without the row changing).
  const muted = useSyncExternalStore(muteStore.subscribe, () => (row ? muteStore.isMuted(row.accountId, row.id) : false));
  const reminder = useSyncExternalStore(remindStore.subscribe, () => (row ? remindStore.get(row.id) : undefined));
  // Think later (docs/focus-mode.md §5): "Back Tue 9:00" on a timed pile row, a marker on one
  // that came back.
  const pile = useSyncExternalStore(thinkLaterStore.subscribe, () => (row ? thinkLaterStore.get(row.id) : undefined));
  // AI-8: the automatic one-line summary replaces the snippet (same line, same height).
  const aiLine = useSyncExternalStore(autoSummaryStore.subscribe, () => (row ? autoSummaryStore.get(row.id, row.messageCount) : null));
  // "Action for you" of that line: a quiet marker after it when the owner has to act.
  const aiAct = useSyncExternalStore(autoSummaryStore.subscribe, () => (row ? autoSummaryStore.getAction(row.id, row.messageCount) : null));
  const hover = useRef<ReturnType<typeof setTimeout> | null>(null);
  const unhover = () => {
    if (hover.current) clearTimeout(hover.current);
    hover.current = null;
  };
  useEffect(
    () => () => {
      if (hover.current) clearTimeout(hover.current);
    },
    [],
  );
  if (!row) {
    return (
      <div className="row row--skeleton" style={style} aria-hidden="true">
        <span className="row-dot" />
        <div className="row-main">
          <div className="row-line1">
            <span className="skel" style={{ width: 90 + ((index * 37) % 70) }} />
            <span className="row-spacer" />
            <span className="skel" style={{ width: 38 }} />
          </div>
          <div className="row-line2">
            <span className="skel" style={{ width: `${45 + ((index * 53) % 40)}%` }} />
          </div>
        </div>
      </div>
    );
  }
  const from = participantsLabel(row.participants, mine);
  return (
    <div
      className={`row${row.unread ? " row--unread" : ""}${selected ? " row--selected" : ""}${checked ? " row--checked" : ""}${row.server ? " row--server" : ""}${serverFirst ? " row--server-first" : ""}`}
      style={style}
      role="option"
      aria-selected={selected}
      id={`row-${index}`}
      data-thread-id={row.id}
      onClick={() => onOpen(index)}
      onDoubleClick={
        onOpenFocus
          ? (e) => {
              if ((e.target as Element).closest("button, [role=checkbox]")) return;
              onOpenFocus(index);
            }
          : undefined
      }
      onMouseEnter={
        row.server
          ? undefined
          : () => {
              unhover();
              // P3: a row that scrolled under a resting pointer (keyboard navigation) is not
              // hover intent; WebKit sends synthetic mouse events for it.
              if (!pointerMoved()) return;
              const id = row.id;
              hover.current = setTimeout(() => {
                hover.current = null;
                if (pointerMoved()) warmExtra(id);
              }, HOVER_INTENT_MS);
            }
      }
      onMouseLeave={unhover}
    >
      <span
        className="row-dot"
        style={{ ["--acc" as string]: accountColor(color) }}
        data-tip={`${accountLabel ?? "Account"}${row.unread ? " · unread" : ""} — click to ${checked ? "deselect" : "select"}`}
        data-cmd={keysHere ? "select.toggle" : undefined}
        role="checkbox"
        aria-checked={checked}
        onClick={(e) => {
          if (!onToggleCheck) return;
          e.stopPropagation();
          onToggleCheck(index);
        }}
      >
        {checked && <IconCheck size={10} />}
      </span>
      <div className="row-main">
        <div className="row-line1">
          <span className="row-from" data-tip-slow="" data-tip={row.participants.map((p) => p.name ? `${p.name} <${p.email}>` : p.email).join(", ")}>
            {from}
          </span>
          {row.messageCount > 1 && <span className="row-count" data-tip={`${row.messageCount} messages`}>{row.messageCount}</span>}
          <span className="row-spacer" />
          {row.hasAttachments && (
            <span className="row-glyph" data-tip="Has attachments">
              <IconClip size={13} />
            </span>
          )}
          {muted && (
            <span className="row-glyph row-glyph--muted" data-tip={keysHere ? "Muted: later replies skip the inbox. Unmute:" : "Muted: later replies skip the inbox"} data-cmd={keysHere ? "thread.mute" : undefined}>
              <IconMute size={13} />
            </span>
          )}
          {row.starred && (
            <span className="row-glyph row-glyph--star" data-tip="Starred">
              <IconStar size={13} filled />
            </span>
          )}
          {reminder && (
            <span className="row-glyph row-remind" data-tip={`Reminder ${remindWhen(reminder.due)} · ${modeText(reminder.ifNoReply)}`} aria-label="Has a reminder">
              <IconBell />
            </span>
          )}
          {snoozeStore.isReturned(row.id) &&
            (() => {
              const why = snoozeStore.returnedWhy(row.id);
              // One marker with the bell; its text says why it came back (docs/remind-me.md §5).
              // "No reply · sent …" only when the reminder waited on a message the user sent.
              if (why?.reason === "followUp" && !why.regardless && why.sentByMe !== false)
                return (
                  <span className="row-returned row-noreply" data-tip="Your reminder: nobody has replied yet. Opening, archiving or replying clears this.">
                    <IconBell /> {noReplyText(why.sentAt, why.unchecked)}
                  </span>
                );
              return why?.reason === "reply" ? (
                <span className="row-returned row-returned--reply" data-tip="Came back early: someone wrote before your reminder.">
                  <IconBell /> New reply
                </span>
              ) : (
                <span className="row-returned" data-tip="Your reminder for this conversation. Opening, archiving or replying clears this.">
                  <IconBell /> Reminder
                </span>
              );
            })()}
          {pile &&
            (pile.backAt !== null ? (
              <span className="row-returned row-thinklater" data-tip="On your Think later pile and back in the Inbox: its time came or someone replied. T puts it back on the pile.">
                {pile.backReason === "reply" ? "New reply · Think later" : "Back from Think later"}
              </span>
            ) : pile.resurfaceAt !== null ? (
              <span className="row-thinklater" data-tip="Think later: back in the Inbox at this time, or sooner if someone replies">
                Back {shortWhen(pile.resurfaceAt)}
              </span>
            ) : null)}
          {row.server && (
            <span className="row-server" data-tip="Found by the server search; the local index doesn’t have this text yet. It downloads when you open it.">
              On the server
            </span>
          )}
          <time className="row-time" data-tip-slow="" data-tip={formatFull(row.lastMessageAt)}>
            {formatRelative(row.lastMessageAt, now)}
          </time>
          {onAction && (
            <span className="row-actions" onClick={(e) => e.stopPropagation()}>
              <button className="row-act" data-tip="Mark done" data-cmd={keysHere ? "triage.archive" : undefined} aria-label="Mark done" onClick={() => onAction(index, "archive")}>
                <IconCheck size={14} />
              </button>
              <button className="row-act" data-tip={row.starred ? "Unstar" : "Star"} data-cmd={keysHere ? "triage.star" : undefined} aria-label={row.starred ? "Unstar" : "Star"} onClick={() => onAction(index, "star")}>
                <IconStar size={14} filled={row.starred} />
              </button>
              <button className="row-act" data-tip={row.unread ? "Mark read" : "Mark unread"} data-cmd={keysHere ? "triage.unread" : undefined} aria-label={row.unread ? "Mark read" : "Mark unread"} onClick={() => onAction(index, "unread")}>
                <IconEnvelope size={14} />
              </button>
              <button className="row-act" data-tip="Trash" data-cmd={keysHere ? "triage.trash" : undefined} aria-label="Trash" onClick={() => onAction(index, "trash")}>
                <IconTrash size={14} />
              </button>
            </span>
          )}
        </div>
        <div className="row-line2">
          <span className="row-subject">{row.subject || "(no subject)"}</span>
          {aiLine ? (
            <>
              <span className="row-snippet row-snippet--ai" data-tip-slow="" data-tip={`AI summary (written automatically): ${aiLine}${aiAct ? ` · ${ACTION_MARKER[aiAct]}` : ""}`}>
                <span className="row-ai-mark" aria-label="AI summary">✦</span>
                {aiLine}
              </span>
              {/* Its own box after the ellipsised line: the sentence is cut, never the marker. */}
              {aiAct && (
                <span className={`row-ai-act row-ai-act--${aiAct}`} data-action={aiAct}>
                  {ACTION_MARKER[aiAct]}
                </span>
              )}
            </>
          ) : (
            row.snippet && <span className="row-snippet">{row.snippet}</span>
          )}
        </div>
      </div>
    </div>
  );
});
