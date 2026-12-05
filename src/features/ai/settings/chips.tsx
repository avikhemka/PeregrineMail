// Settings › AI › Answer chips (docs/answer-chips.md §3.8, §10, §16.3): the four switches and the
// daily limit, each tip saying what it costs, and, folded, what Peregrine has learned on this Mac:
// the local numbers, the phrases it avoids and the notes it proposes (each removable), Rebuild and
// Forget everything learned. Shown once a key is set and the backend knows answer chips.

import { useEffect, useState } from "react";
import { api, type AiChipsSettings, type AiReplyMemoryStatus } from "../../../lib/api";
import { registerSettingsGroup } from "../../settings/registry";
import { useSettings } from "../../settings/store";
import { Confirm, Empty, Fold, NumberField, Row, Skeleton, Switch, useSaver } from "../../settings/ui";
import { CHIPS_DEFAULTS, chipsInput, memoryStats, memorySummary } from "../../chips/chipsSettings";
import { refreshAiStatus, useAiStatus } from "../store";

const AUTO_TIP = "Prepares replies in the background for mail automatic summaries mark as needing you; ≈1–3¢ each.";
const AUTO_OFF_TIP = "Needs automatic summaries (under Automatic) on first.";

registerSettingsGroup({
  id: "ai.chips",
  section: "ai",
  order: 60,
  title: "Answer chips",
  when: (c) => c.ai.configured && !!c.ai.chips,
  fallback: "ai.key",
  rows: [
    { id: "ai.chipsEnabled", label: "Suggest answers with summaries", tip: "One extra request with a few excerpts of your earlier replies; ≈0.5–2¢ each, shown in Spend.", keywords: ["answer chips", "suggested replies", "quick replies", "smart reply"], palette: true },
    { id: "ai.chipsPrepare", label: "Prepare the likely reply", tip: "Writes and checks the likeliest reply at once so it opens instantly; ≈1–3¢ each, shown in Spend.", keywords: ["answer chips", "prefetch", "instant reply"] },
    { id: "ai.chipsAuto", label: "Prepare answers for mail that needs me", tip: AUTO_TIP, keywords: ["answer chips", "automatic", "background"] },
    { id: "ai.chipsAutoPerDay", label: "At most a day", tip: "Background preparation stops for the day at this limit; ≈1–3¢ each, shown in Spend.", keywords: ["answer chips", "limit", "cap"], parent: "ai.chipsAuto" },
    { id: "ai.chipsLearn", label: "Learn from my picks and edits", tip: "Kept on this Mac and never sent.", keywords: ["answer chips", "learning", "memory", "privacy"] },
    { id: "ai.chipsLearned", label: "Learned on this Mac", tip: "What answer chips learned from your sent mail, picks and edits, kept on this Mac.", keywords: ["answer chips", "memory", "lessons"], fold: "ai.chipsLearned" },
    { id: "ai.chipsIndexed", label: "Indexed", keywords: ["answer chips", "replies", "contacts"], fold: "ai.chipsLearned" },
    { id: "ai.chipsPickRate", label: "Top suggestion picked", keywords: ["answer chips", "accuracy"], fold: "ai.chipsLearned" },
    { id: "ai.chipsCost", label: "Cost per sent reply", keywords: ["answer chips", "spend", "money"], fold: "ai.chipsLearned" },
    { id: "ai.chipsPrepared", label: "Prepared replies", keywords: ["answer chips", "unused"], fold: "ai.chipsLearned" },
    { id: "ai.chipsAvoided", label: "Phrases it avoids", tip: "Phrases you deleted from chip drafts; new drafts leave them out.", keywords: ["answer chips", "lessons", "banned phrases"], fold: "ai.chipsLearned" },
    { id: "ai.chipsNotes", label: "Learned from your edits", tip: "Notes from your edits; Add puts one in your writing style.", keywords: ["answer chips", "lessons", "writing style"], fold: "ai.chipsLearned" },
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
      <ChipSwitch k="auto" id="ai.chipsAuto" label="Prepare answers for mail that needs me" cur={cur} disabled={!cur.enabled || !autoSummaries} tip={autoSummaries ? AUTO_TIP : AUTO_OFF_TIP} />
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

function ChipSwitch({ k, id, label, cur, disabled, tip }: { k: "enabled" | "prepare" | "auto" | "learn"; id: string; label: string; cur: AiChipsSettings; disabled?: boolean; tip?: string }) {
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
        label="Prepared in the background, at most per day"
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

function Learned({ mem, reload }: { mem: AiReplyMemoryStatus | null | undefined; reload: () => Promise<void> }) {
  const saver = useSaver();
  const [busy, setBusy] = useState<"rebuild" | "forget" | null>(null);
  const [confirm, setConfirm] = useState(false);
  if (mem === undefined) return <Skeleton />;
  if (!mem) return <Empty>Couldn’t read what was learned</Empty>;
  const lesson = (id: number, state: "removed" | "accepted") => void saver.run(() => api.aiReplyLessonSet(id, state).then(reload));
  const run = (which: "rebuild" | "forget", fn: () => Promise<void>) => {
    setBusy(which);
    void saver.run(fn).finally(() => {
      setBusy(null);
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
        <Row key={a.id} id={`ai.chipsAvoided:${a.id}`} nested tip={null} label={`“${a.phrase}”`}>
          <button type="button" className="set-btn set-btn--quiet" data-tip="Stop avoiding this phrase" onClick={() => lesson(a.id, "removed")}>
            Remove
          </button>
        </Row>
      ))}
      {!!mem.proposedNotes.length && <ListHead id="ai.chipsNotes" />}
      {mem.proposedNotes.map((n) => (
        <Row key={n.id} id={`ai.chipsNotes:${n.id}`} nested tip={null} label={n.note}>
          <button type="button" className="set-btn set-btn--quiet" data-tip="Dismiss this note" onClick={() => lesson(n.id, "removed")}>
            Dismiss
          </button>
          <button type="button" className="set-btn" data-tip="Add this note to your writing style" onClick={() => lesson(n.id, "accepted")}>
            Add
          </button>
        </Row>
      ))}
      <Row
        id="ai.chipsRebuild"
        state={saver.state}
        label={
          <button type="button" className="set-row-btn" disabled={busy !== null} onClick={() => run("rebuild", () => api.aiReplyMemoryRebuild())}>
            {busy === "rebuild" ? "Rebuilding…" : "Rebuild"}
          </button>
        }
      />
      {confirm ? (
        <Confirm
          text="Forget everything answer chips learned? Your mail is not touched."
          action="Forget"
          busy={busy !== null}
          onCancel={() => setConfirm(false)}
          onConfirm={() => {
            setConfirm(false);
            run("forget", () => api.aiReplyMemoryForget());
          }}
        />
      ) : (
        <Row
          id="ai.chipsForget"
          label={
            <button type="button" className="set-row-btn" disabled={busy !== null} onClick={() => setConfirm(true)}>
              Forget everything learned…
            </button>
          }
        />
      )}
    </>
  );
}

function ListHead({ id }: { id: "ai.chipsAvoided" | "ai.chipsNotes" }) {
  return <Row id={id} />;
}
