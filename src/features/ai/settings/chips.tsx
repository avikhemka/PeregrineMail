// Settings › AI › Answer chips (docs/answer-chips.md §3.8, §10, §16.3): the four switches and the
// daily limit, each tip saying what it costs, and, folded, what Peregrine has learned on this Mac:
// the local numbers, the phrases it avoids and the notes it proposes (each removable), Rebuild and
// Forget everything learned. Shown once a key is set and the backend knows answer chips.

import { useEffect, useRef, useState } from "react";
import { api, type AiChipsSettings, type AiReplyMemoryStatus } from "../../../lib/api";
import { registerSettingsGroup } from "../../settings/registry";
import { useSettings } from "../../settings/store";
import { Confirm, Empty, Fold, NumberField, Row, Skeleton, Switch, restoreFocusAt, useSaver, type Saver } from "../../settings/ui";
import { CHIPS_DEFAULTS, chipsInput, memoryStats, memorySummary } from "../../chips/chipsSettings";
import { refreshAiStatus, useAiStatus } from "../store";

const AUTO_TIP = "Prepares replies in the background for mail automatic summaries mark as needing you; ≈1–3¢ each.";
const AUTO_OFF_TIP = "Needs automatic summaries (under Automatic) on first.";
const AUTO_OFF_ERR = "Turn on Automatic › Summaries first.";

registerSettingsGroup({
  id: "ai.chips",
  section: "ai",
  order: 60,
  title: "Answer chips",
  when: (c) => c.ai.configured && !!c.ai.chips,
  fallback: "ai.key",
  rows: [
    { id: "ai.chipsEnabled", label: "Suggest answers with summaries", tip: "One extra request with a few excerpts of your earlier replies; ≈0.5–2¢ each, shown in Usage.", keywords: ["answer chips", "suggested replies", "quick replies", "smart reply"], palette: true },
    { id: "ai.chipsPrepare", label: "Prepare the likely reply", tip: "Writes and checks the likeliest reply at once so it opens instantly; ≈1–3¢ each, shown in Usage.", keywords: ["answer chips", "prefetch", "instant reply"] },
    { id: "ai.chipsAuto", label: "Prepare answers for mail that needs me", tip: AUTO_TIP, keywords: ["answer chips", "automatic", "background"] },
    { id: "ai.chipsAutoPerDay", label: "Background replies a day", tip: "Background preparation stops for the day at this limit; ≈1–3¢ each, shown in Usage.", keywords: ["answer chips", "limit", "cap"], parent: "ai.chipsAuto" },
    { id: "ai.chipsLearn", label: "Learn from my picks and edits", tip: "Kept on this Mac and never sent.", keywords: ["answer chips", "learning", "memory", "privacy"] },
    { id: "ai.chipsLearned", label: "Learned on this Mac", tip: "What answer chips learned from your sent mail, picks and edits, kept on this Mac.", keywords: ["answer chips", "memory", "lessons"], fold: "ai.chipsLearned" },
    { id: "ai.chipsIndexed", label: "Indexed", keywords: ["answer chips", "replies", "contacts"], fold: "ai.chipsLearned", parent: "ai.chipsLearned" },
    { id: "ai.chipsPickRate", label: "Top suggestion picked", keywords: ["answer chips", "accuracy"], fold: "ai.chipsLearned", parent: "ai.chipsLearned" },
    { id: "ai.chipsCost", label: "Cost per sent reply", keywords: ["answer chips", "spend", "money"], fold: "ai.chipsLearned", parent: "ai.chipsLearned" },
    { id: "ai.chipsPrepared", label: "Prepared replies", keywords: ["answer chips", "unused"], fold: "ai.chipsLearned", parent: "ai.chipsLearned" },
    { id: "ai.chipsAvoided", label: "Phrases it avoids", tip: "Phrases you deleted from chip drafts; new drafts leave them out.", keywords: ["answer chips", "lessons", "banned phrases"], fold: "ai.chipsLearned", parent: "ai.chipsLearned" },
    { id: "ai.chipsNotes", label: "Learned from your edits", tip: "Notes from your edits; Add puts one in your writing style.", keywords: ["answer chips", "lessons", "writing style"], fold: "ai.chipsLearned", parent: "ai.chipsLearned" },
    { id: "ai.chipsRebuild", label: "Rebuild", tip: "Indexes your sent mail again, on this Mac.", keywords: ["answer chips", "reindex"], fold: "ai.chipsLearned" },
    { id: "ai.chipsForget", label: "Forget everything learned…", tip: "Clears picks, lessons, priors and calibration; your mail is not touched.", keywords: ["answer chips", "reset", "clear", "delete"], fold: "ai.chipsLearned" },
  ],
  render: () => <Chips />,
});

/** Settings › AI › Answer chips, for tests: the group as rendered. */
export function ChipsRows() {
  return <Chips />;
}

function Chips() {
  const status = useAiStatus();
  const cur: AiChipsSettings = { ...CHIPS_DEFAULTS, ...(status?.chips ?? {}) };
  const autoSummaries = !!useSettings().values["ai.auto.summaries"];
  // undefined: reading; null: the backend could not say.
  const [mem, setMem] = useState<AiReplyMemoryStatus | null | undefined>(undefined);
  const load = () =>
    api.aiReplyMemoryStatus().then(
      (m) => setMem(m),
      () => setMem(null),
    );
  useEffect(() => {
    void load();
  }, [cur.learn]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <>
      <ChipSwitch k="enabled" id="ai.chipsEnabled" label="Suggest answers with summaries" cur={cur} />
      <ChipSwitch k="prepare" id="ai.chipsPrepare" label="Prepare the likely reply" cur={cur} disabled={!cur.enabled} />
      {/* Reachable by ↓/↑ while automatic summaries are off (its tip says why), and can still be
          turned off: turning it on then says what to do first. */}
      <ChipSwitch k="auto" id="ai.chipsAuto" label="Prepare answers for mail that needs me" cur={cur} disabled={!cur.enabled} blocked={autoSummaries ? undefined : AUTO_OFF_ERR} tip={autoSummaries ? AUTO_TIP : AUTO_OFF_TIP} />
      {cur.enabled && cur.auto && autoSummaries && <PerDay value={cur.autoPerDay} />}
      <ChipSwitch k="learn" id="ai.chipsLearn" label="Learn from my picks and edits" cur={cur} />
      <Fold id="ai.chipsLearned" rowId="ai.chipsLearned" label="Learned on this Mac" count={memorySummary(mem ?? null)} changed={false}>
        {() => <Learned mem={mem} reload={load} />}
      </Fold>
    </>
  );
}

const writeChips = (patch: Partial<AiChipsSettings>) =>
  api
    .aiSettingsSet(chipsInput(patch))
    .then(refreshAiStatus)
    .then(() => undefined);

/** `blocked`: turning it on fails with this reason instead of saving (turning it off still saves). */
function ChipSwitch({ k, id, label, cur, disabled, blocked, tip }: { k: "enabled" | "prepare" | "auto" | "learn"; id: string; label: string; cur: AiChipsSettings; disabled?: boolean; blocked?: string; tip?: string }) {
  const saver = useSaver();
  const [pending, setPending] = useState<boolean | null>(null);
  const on = pending ?? cur[k];
  return (
    <Row id={id} state={saver.state} tip={tip}>
      <Switch
        label={label}
        checked={on}
        disabled={disabled}
        onChange={(v) => {
          if (v && blocked) {
            saver.fail(blocked);
            return;
          }
          setPending(v);
          void saver.run(() => writeChips({ [k]: v })).finally(() => setPending(null));
        }}
      />
    </Row>
  );
}

function PerDay({ value }: { value: number }) {
  const saver = useSaver();
  return (
    <Row id="ai.chipsAutoPerDay" nested state={saver.state}>
      <NumberField
        label="Background replies a day"
        value={value}
        min={1}
        max={500}
        onCommit={(n) => {
          if (!Number.isInteger(n) || n < 1 || n > 500) saver.fail("Between 1 and 500.");
          else void saver.run(() => writeChips({ autoPerDay: n }));
        }}
      />
    </Row>
  );
}

/** Focus the row that took `row`'s place once it is gone (the next phrase or note, else Rebuild). */
const keepCursor = (row: Element | null) => {
  const parent = row?.parentElement ?? null;
  const index = parent && row ? [...parent.children].indexOf(row) : -1;
  return () => restoreFocusAt(parent, index);
};

function Learned({ mem, reload }: { mem: AiReplyMemoryStatus | null | undefined; reload: () => Promise<void> }) {
  const rebuild = useSaver();
  const forget = useSaver();
  const [busy, setBusy] = useState<"rebuild" | "forget" | null>(null);
  const [confirm, setConfirm] = useState(false);
  // After Forget the lists above are gone, so the Confirm's own "what took my place" lookup
  // would miss: put the cursor back on Forget's row by hand (before that lookup runs).
  const forgetBtn = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  useEffect(() => {
    if (confirm || !refocus.current) return;
    refocus.current = false;
    forgetBtn.current?.focus({ preventScroll: true });
  });
  if (mem === undefined) return <Skeleton />;
  if (!mem) return <Empty>Couldn’t read what was learned</Empty>;
  // The buttons stay enabled while a call runs (a disabled focused button drops the cursor);
  // a second press is ignored instead.
  const run = (which: "rebuild" | "forget", saver: Saver, fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(which);
    void saver.run(fn).finally(() => {
      if (which === "forget") refocus.current = true;
      setBusy(null);
      // The Confirm stays (busy) until Forget settles, then gives the cursor back to its row.
      setConfirm(false);
      void reload();
    });
  };
  return (
    <>
      {mem.state === "off" && <Empty>Learning is off</Empty>}
      {memoryStats(mem).map((s) => (
        <Row key={s.id} id={s.id} label={s.label} tip={s.tip}>
          <span className="set-amount">{s.value}</span>
        </Row>
      ))}
      {!!mem.avoided.length && <ListHead id="ai.chipsAvoided" />}
      {mem.avoided.map((a) => (
        <Lesson key={a.id} id={`ai.chipsAvoided:${a.id}`} lessonId={a.id} text={`“${a.phrase}”`} reload={reload} remove="Remove" removeTip="Stop avoiding this phrase" />
      ))}
      {!!mem.proposedNotes.length && <ListHead id="ai.chipsNotes" />}
      {mem.proposedNotes.map((n) => (
        <Lesson key={n.id} id={`ai.chipsNotes:${n.id}`} lessonId={n.id} text={n.note} reload={reload} remove="Dismiss" removeTip="Dismiss this note" add />
      ))}
      <Row
        id="ai.chipsRebuild"
        state={rebuild.state}
        label={
          <button type="button" className="set-row-btn" aria-busy={busy === "rebuild"} onClick={() => run("rebuild", rebuild, () => api.aiReplyMemoryRebuild())}>
            {busy === "rebuild" ? "Rebuilding…" : "Rebuild"}
          </button>
        }
      />
      {confirm ? (
        <Confirm
          text="Forget everything answer chips learned? Your mail is not touched."
          action={busy === "forget" ? "Forgetting…" : "Forget"}
          onCancel={() => !busy && setConfirm(false)}
          onConfirm={() => run("forget", forget, () => api.aiReplyMemoryForget())}
        />
      ) : (
        <Row
          id="ai.chipsForget"
          state={forget.state}
          label={
            <button ref={forgetBtn} type="button" className="set-row-btn" onClick={() => !busy && setConfirm(true)}>
              Forget everything learned…
            </button>
          }
        />
      )}
    </>
  );
}

/** One avoided phrase or proposed note: its own ✓ or error, the whole text in the tip, and the
 *  cursor on the next one once it is gone. */
function Lesson({ id, lessonId, text, reload, remove, removeTip, add }: { id: string; lessonId: number; text: string; reload: () => Promise<void>; remove: string; removeTip: string; add?: boolean }) {
  const saver = useSaver();
  const act = (e: React.MouseEvent, state: "removed" | "accepted") => {
    const back = keepCursor((e.currentTarget as HTMLElement).closest(".set-row"));
    void saver.run(() => api.aiReplyLessonSet(lessonId, state).then(reload)).then(back);
  };
  return (
    <Row id={id} nested tip={text} label={text} state={saver.state}>
      <button type="button" className="set-btn set-btn--quiet" data-tip={removeTip} onClick={(e) => act(e, "removed")}>
        {remove}
      </button>
      {add && (
        <button type="button" className="set-btn" data-tip="Add this note to your writing style" onClick={(e) => act(e, "accepted")}>
          Add
        </button>
      )}
    </Row>
  );
}

function ListHead({ id }: { id: "ai.chipsAvoided" | "ai.chipsNotes" }) {
  return <Row id={id} />;
}
