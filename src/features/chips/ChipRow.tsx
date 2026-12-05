// The answer chips row under the summary's "Action for you" (docs/answer-chips.md §3.1, §3.2):
// up to four decisions, `0 Other…`, the highlighted chip's preview line, and the local risk
// line. Every state of §3.2 renders here; the one question and the answer-each sheet take the
// row's place. DOM focus stays on the page (listbox + aria-activedescendant), so J / K, E, R
// and ↵ behave exactly as in any conversation.

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ThreadDetail } from "../../lib/api";
import { displayKeys, keymap } from "../../lib/keys";
import { useAiStatus } from "../ai/store";
import { useMyEmails } from "../../app/data";
import { lateShown } from "../scheduled/lateShown";
import { useChipKeys } from "./chipKeys";
import {
  QUEUE_MS,
  audience,
  chipMarker,
  clearPending,
  composerOpen,
  draftingChip,
  loadLocalChips,
  noteCount,
  patchEntry,
  preparedReady,
  requestChips,
  setHighlight,
  useChipEntry,
  type ChipRowState,
} from "./chipsStore";
import { feedback, pickChip, pickOther } from "./pickChip";
import { ChipQuestion } from "./ChipQuestion";
import { ChipCombine } from "./ChipCombine";
import "./chips.css";

/** "2 min ago", "just now", "3 h ago", "yesterday". */
export function agoText(at: number, now = Date.now() / 1000): string {
  const s = Math.max(0, now - at);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return s < 172800 ? "yesterday" : `${Math.round(s / 86400)} days ago`;
}

const MARKER_TIP: Record<string, string> = { "•": "ready: opens the finished reply", "?": "asks one question first", "→": "hands it to someone", "▸": "answer each request" };

const keyOf = (id: string, d: string) => displayKeys(keymap.keysFor(id)[0] ?? d).join("");

/** `summaryStale`: the summary card above says when it is behind the newest message (its header
 *  offers Update): true whenever a written, non-automatic card is there, not only once it has
 *  seen the new message. The chips can learn of it first (the extras land before the detail
 *  does), so the row only dims its chips and never says it itself, not even for a frame. */
export function ChipRow({ threadId, detail, keysActive, summaryStale = false }: { threadId: string; detail: ThreadDetail; keysActive: boolean; summaryStale?: boolean }) {
  const { entry, state } = useChipEntry(threadId);
  const status = useAiStatus();
  const mine = useMyEmails();
  const set = entry.set;
  const live = detail.messages.filter((m) => !m.draft);
  const nonDraft = live.length;
  const newest = live.reduce<(typeof live)[number] | null>((a, m) => (!a || m.date >= a.date ? m : a), null);
  const newestMine = !!newest && newest.from.some((p) => mine.has(p.email.toLowerCase()));
  const enabled = status?.chips?.enabled === true;

  // A newer message makes the plan stale (the action row's rule: the message count); one from
  // the others also ends "You replied".
  useEffect(() => noteCount(threadId, nonDraft, newestMine), [threadId, nonDraft, newestMine]);
  // Nothing stored: his own past replies when the provider is out of reach (§6.7, local).
  useEffect(() => {
    if (enabled && !set && !entry.loading && (state === "hidden" || state === "error")) loadLocalChips(threadId, nonDraft);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId, enabled, state]);
  // A digit pressed while loading picks that slot when the chips land (within 3 s), unless he
  // has moved on: a composer opened, a modal or the late prompt is up, or he pressed another key.
  const keysOn = useRef(keysActive);
  keysOn.current = keysActive;
  useEffect(() => {
    const p = entry.pending;
    if (!p) return;
    if (Date.now() - p.at > QUEUE_MS || composerOpen() || lateShown.get() || !keysOn.current) return clearPending(threadId);
    // Still on its way: loading, or streaming and that chip not painted yet (ai-speed §2.3).
    if (state === "loading" || (entry.streaming && !set?.chips[p.digit - 1])) {
      const t = setTimeout(() => clearPending(threadId), QUEUE_MS - (Date.now() - p.at) + 5);
      const onKey = (e: KeyboardEvent) => {
        if (!/^[1-4]$/.test(e.key) && !["Shift", "Meta", "Control", "Alt", "CapsLock"].includes(e.key)) clearPending(threadId);
      };
      window.addEventListener("keydown", onKey, true);
      return () => {
        clearTimeout(t);
        window.removeEventListener("keydown", onKey, true);
      };
    }
    clearPending(threadId);
    if ((state === "ready" || state === "lite" || state === "local") && set?.chips[p.digit - 1]) pickChip(set, p.digit - 1);
    return undefined;
  }, [entry.pending, entry.streaming, state, set, threadId]);
  // Leaving the conversation drops a queued digit (it never acts on the next one).
  useEffect(() => () => clearPending(threadId), [threadId]);
  // `shown`: once per chip set and view.
  const shownFor = useRef<string | null>(null);
  useEffect(() => {
    if (!set || !(state === "ready" || state === "lite" || state === "local" || state === "kept")) return;
    if (shownFor.current === set.version) return;
    shownFor.current = set.version;
    feedback(set, { kind: "shown" });
  }, [set, state]);

  // A key acts on the set painted on screen at keydown.
  const [painted, setPainted] = useState({ set, state, highlight: entry.highlight });
  useLayoutEffect(() => setPainted({ set, state, highlight: entry.highlight }), [set, state, entry.highlight]);
  useChipKeys({ threadId, accountId: detail.accountId, state: painted.state, set: painted.set, highlight: painted.highlight, keysActive });

  if (state === "hidden") return null;

  const retry = () => requestChips(threadId, detail.accountId, "manual", enabled);
  const sumKeys = keyOf("ai.summarize", "shift+s");
  const otherKeys = keyOf("chips.other", "0");

  if (state === "question" && set && entry.view.kind === "question") {
    const idx = set.chips.findIndex((c) => c.id === (entry.view as { chipId: string }).chipId);
    if (idx >= 0) return <ChipQuestion set={set} index={idx} view={entry.view} />;
  }
  if (state === "combine" && set && entry.view.kind === "combine") {
    const idx = set.chips.findIndex((c) => c.id === (entry.view as { chipId: string }).chipId);
    if (idx >= 0) return <ChipCombine set={set} index={idx} />;
  }

  const wrap = (st: ChipRowState, body: React.ReactNode) => wrapInert(st, false, body);
  const wrapInert = (st: ChipRowState, inertRow: boolean, body: React.ReactNode) => (
    <div className={`chip-row chip-row--${st}${inertRow ? " chip-row--inert" : ""}`} data-pg-chiprow="" data-pg-chip-state={st} data-pg-chip-streaming={entry.streaming ? "" : undefined}>
      {body}
    </div>
  );

  if (state === "loading") {
    // The preview line's place is kept while loading: the first painted chip brings its line,
    // and nothing below the row moves when it does (ai-speed §2.3).
    return wrap(
      "loading",
      <>
        <div className="chip-line" aria-busy="true">
          <span className="chip-skel" aria-hidden="true" />
          <span className="chip-skel chip-skel--2" aria-hidden="true" />
          <span className="chip-skel chip-skel--3" aria-hidden="true" />
          <span className="chip-muted">Finding answers…</span>
        </div>
        <div className="chip-preview chip-preview--held" aria-hidden="true" />
      </>,
    );
  }
  if (state === "error") {
    return wrap(
      "error",
      <div className="chip-line chip-line--note">
        <span className="chip-muted">
          Couldn’t suggest answers ·{" "}
          <button className="chip-link" onClick={retry} data-tip="Suggest answers again (asks the model)" data-cmd="ai.summarize">
            <kbd>{sumKeys}</kbd> retry
          </button>
        </span>
        {entry.error && entry.error.detail && <span className="chip-muted chip-err-detail">{entry.error.detail}</span>}
        <OtherButton onPick={() => pickOther(set, threadId, detail.accountId)} keys={otherKeys} />
      </div>,
    );
  }
  if (state === "quiet") {
    const q = set?.quiet;
    // He sent the newest message: the core sets `repliedAt` for that case only.
    const replied = entry.replied ?? q?.repliedAt ?? null;
    return wrap(
      "quiet",
      <div className="chip-line chip-line--note">
        {entry.scheduled ? (
          <span className="chip-muted">
            Reply scheduled for {entry.scheduled} · <OtherInline onPick={() => pickOther(set, threadId, detail.accountId)} keys={otherKeys} text="write again" />
          </span>
        ) : replied !== null ? (
          <span className="chip-muted">
            You replied {agoText(replied)} · <OtherInline onPick={() => pickOther(set, threadId, detail.accountId)} keys={otherKeys} text="write again" />
          </span>
        ) : (
          <span className="chip-muted" data-tip={q?.why ?? undefined}>
            No reply needed · <kbd>{keyOf("triage.archive", "e")}</kbd> done · <OtherInline onPick={() => pickOther(set, threadId, detail.accountId)} keys={otherKeys} text="write anyway" />
          </span>
        )}
      </div>,
    );
  }
  if (!set) return null;

  const hi = Math.min(entry.highlight, Math.max(0, set.chips.length - 1));
  const drafting = draftingChip(threadId);
  // Any open composer makes the row inert (a click must not open a question behind it).
  const busy = composerOpen();
  const inert = state === "stale" || state === "drafting" || busy;
  const current = set.chips[hi];
  const aud = current ? audience(current) : null;
  const optId = (i: number) => `chip-${threadId}-${i}`;
  return wrapInert(
    state,
    busy && state !== "drafting",
    <>
      {set.riskNote && (
        <div className="chip-risk" role="note">
          <span className="chip-risk-mark" aria-hidden="true">⚠</span>
          {set.riskNote}
        </div>
      )}
      {set.source === "local" && <div className="chip-local-note">From your replies · offline</div>}
      <div className="chip-line" role="listbox" aria-label="Suggested answers" aria-activedescendant={inert ? undefined : optId(hi)} aria-disabled={inert || undefined}>
        {set.chips.map((c, i) => {
          const m = chipMarker(c, set.source);
          const kept = !!c.draftId;
          const open = drafting === c.id;
          const tip = `${c.label}\n${open ? "Draft open in the composer" : kept ? "Draft kept: opens it again" : m ? MARKER_TIP[m] : "writes the reply"}${c.risk === "high" ? "\nCareful: money or a first contact" : ""}`;
          return (
            <button
              key={c.id}
              id={optId(i)}
              role="option"
              aria-selected={i === hi}
              className={`chip${i === hi && !inert ? " chip--hi" : ""}${open ? " chip--open" : ""}${kept ? " chip--kept" : ""}`}
              data-pg-chip={i + 1}
              data-tip={tip}
              data-cmd={`chips.pick${i + 1}`}
              tabIndex={-1}
              disabled={inert}
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => !inert && setHighlight(threadId, i)}
              onClick={() => !inert && pickChip(set, i)}
            >
              <span className="chip-digit">{i + 1}</span>
              <span className="chip-label">{open ? "Draft open" : kept ? "Draft kept ✓" : c.label}</span>
              {m && !open && !kept && <span className="chip-marker" aria-label={MARKER_TIP[m]}>{m}</span>}
            </button>
          );
        })}
        {state !== "drafting" && <OtherButton onPick={() => pickOther(set, threadId, detail.accountId)} keys={otherKeys} disabled={busy} />}
      </div>
      {state === "stale" ? (
        summaryStale ? null : (
          <div className="chip-preview chip-muted">
            New message since {set.quiet || !set.chips.length ? "this" : "these"} ·{" "}
            <button className="chip-link" onClick={retry} data-tip="Suggest answers for the newest message (asks the model)" data-cmd="ai.summarize">
              <kbd>{sumKeys}</kbd> update
            </button>
          </div>
        )
      ) : current ? (
        <div className="chip-preview" aria-live="polite">
          <span className="chip-gist">{current.gist}</span>
          {aud && <span className={`chip-aud${aud.wide ? " chip-aud--wide" : ""}`}> · {aud.text}</span>}
          {current.why && <span className="chip-why"> · {current.why}</span>}
          {current.prepared && preparedReady(current) && set.source === "full" && !current.needs && <span className="chip-why"> · ready</span>}
        </div>
      ) : null}
    </>,
  );
}

function OtherButton({ onPick, keys, disabled = false }: { onPick: () => void; keys: string; disabled?: boolean }) {
  return (
    <button
      className="chip chip--other"
      data-pg-chip="0"
      data-tip="Write my own reply with AI"
      data-cmd="chips.other"
      tabIndex={-1}
      disabled={disabled}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onPick}
    >
      <span className="chip-digit">{keys}</span>
      <span className="chip-label">Other…</span>
    </button>
  );
}

function OtherInline({ onPick, keys, text }: { onPick: () => void; keys: string; text: string }) {
  return (
    <button className="chip-link" data-tip="Write a reply with AI" data-cmd="chips.other" onMouseDown={(e) => e.preventDefault()} onClick={onPick}>
      <kbd>{keys}</kbd> {text}
    </button>
  );
}

/** Close the question or sheet back to the row (Esc), focus back on the page. */
export function backToRow(threadId: string): void {
  patchEntry(threadId, { view: { kind: "row" } });
  const a = document.activeElement as HTMLElement | null;
  if (a && a !== document.body) a.blur();
}
