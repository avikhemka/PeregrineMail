// Settings › Time: the time zone, week and working hours, reminders (SNZ-5), and (folded) the words
// the time parser reads ("tom morn", "later"). Read by src/features/snooze/whenSettings.ts.

import { useMemo, useState } from "react";
import { isWhenOk, parseWhen, systemZone, zoneCity } from "../../../lib/when";
import { whenOptions } from "../../snooze/whenSettings";
import { registerSettingsGroup } from "../registry";
import type { RemindMode } from "../schema";
import { useSettings } from "../store";
import { Fold, NumberField, Row, Segmented, Select, Switch, TimeField, useSetting, useSettingWriter } from "../ui";

registerSettingsGroup({
  id: "time.main",
  section: "time",
  order: 10,
  rows: [
    { id: "time.zone", label: "Time zone", tip: "The zone typed times are read in.", keywords: ["timezone", "home zone", "travel"], keys: ["when.homeZone"], palette: true },
    { id: "time.weekStart", label: "Week starts on", keywords: ["monday", "sunday", "calendar"], keys: ["when.weekStart"] },
    { id: "time.workHours", label: "Working hours", tip: "“Later” and reminders land inside these hours.", keywords: ["office hours", "work day"], keys: ["when.workStart", "when.workEnd"] },
    { id: "time.try", label: "Try a time", tip: "Type a phrase to see how it is read.", keywords: ["parse", "snooze", "remind", "send later", "phrase"], fold: "time.words" },
    { id: "time.parts", label: "Parts of the day", tip: "What “tomorrow morning” and similar mean.", keywords: ["morning", "afternoon", "evening", "night"], fold: "time.words", keys: ["when.morning", "when.afternoon", "when.evening", "when.night"] },
    { id: "time.later", label: "Later", tip: "“Later” adds this many hours, rounded, and never past the limit.", keywords: ["later", "round"], fold: "time.words", keys: ["when.laterHours", "when.laterStepMinutes", "when.laterLimit"] },
    { id: "time.dateOrder", label: "Dates read as", tip: "How 3/4 is read.", keywords: ["date format", "day month"], fold: "time.words", keys: ["when.dateOrder"] },
    { id: "time.weekend", label: "Weekend", tip: "When “this weekend” lands.", keywords: ["saturday", "sunday"], fold: "time.words", keys: ["when.weekendDay", "when.weekendTime"] },
  ],
  render: () => <TimeMain />,
});

registerSettingsGroup({
  id: "time.remind",
  section: "time",
  order: 20,
  title: "Reminders",
  rows: [
    { id: "time.remindMode", label: "New reminders", tip: "Whether a reminder ends when someone writes first; Tab in the picker switches it.", keywords: ["reminder", "follow up", "if no reply", "snooze"], keys: ["remind.defaultMode"], palette: true },
    { id: "time.remindAuto", label: "Remind automatically", tip: "Adds a reminder to every message you send outside your domains.", keywords: ["default reminder", "follow up"], keys: ["remind.auto"] },
    { id: "time.remindDays", label: "Wait", tip: "How long an automatic reminder waits after the send.", keywords: ["days", "reminder"], keys: ["remind.autoDays"], parent: "time.remindAuto" },
    { id: "time.remindWeekdays", label: "Weekdays only", tip: "Reminders skip weekends.", keywords: ["weekend", "reminder"], keys: ["remind.weekdaysOnly"], parent: "time.remindAuto" },
  ],
  render: () => <Reminders />,
});

const PARTS = [
  ["when.morning", "Morning"],
  ["when.afternoon", "Afternoon"],
  ["when.evening", "Evening"],
  ["when.night", "Night"],
] as const;

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** Every IANA zone this engine knows, "Automatic" (null, the Mac's zone) first. */
export function zoneOptions(current: string | null, sys = systemZone()): { value: string | null; label: string }[] {
  let zones: string[] = [];
  try {
    zones = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone") ?? [];
  } catch {
    zones = [];
  }
  if (current && !zones.includes(current)) zones = [current, ...zones];
  return [{ value: null, label: `Automatic (${zoneCity(sys)})` }, ...zones.map((z) => ({ value: z, label: z.replace(/_/g, " ") }))];
}

function TimeMain() {
  const zone = useSetting("when.homeZone");
  const week = useSetting("when.weekStart");
  const hours = useSettingWriter();
  const { values } = useSettings();
  const zones = useMemo(() => zoneOptions(zone.value), [zone.value]);
  const weekOpts = [1, 0, 6].includes(week.value) ? [1, 0, 6] : [1, 0, 6, week.value];
  return (
    <>
      <Row id="time.zone" state={zone.state}>
        <Select<string | null> label="Time zone" value={zone.value} options={zones} onChange={(v) => void zone.set(v)} />
      </Row>
      <Row id="time.weekStart" state={week.state}>
        <Segmented<number> label="Week starts on" value={week.value} options={weekOpts.map((d) => ({ value: d, label: DAYS[d] }))} onChange={(v) => void week.set(v)} />
      </Row>
      <Row id="time.workHours" state={hours.state}>
        <span className="set-inline">
          <TimeField label="Working hours start" value={values["when.workStart"]} onCommit={(v) => void hours.write("when.workStart", v)} />
          –
          <TimeField label="Working hours end" value={values["when.workEnd"]} onCommit={(v) => void hours.write("when.workEnd", v)} />
        </span>
      </Row>
      <Fold id="time.words" label="Time words">
        {() => <TimeWords />}
      </Fold>
    </>
  );
}

function TimeWords() {
  const { values } = useSettings();
  const parts = useSettingWriter();
  const later = useSettingWriter();
  const order = useSetting("when.dateOrder");
  const weekend = useSettingWriter();
  const [sample, setSample] = useState("");
  const preview = useMemo(() => {
    if (!sample.trim()) return "";
    const p = parseWhen(sample, new Date(), whenOptions());
    return isWhenOk(p) ? p.preview : `Can’t read it: ${p.error}`;
  }, [sample, values]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <>
      <Row id="time.try" value={preview ? <output className="set-when-out">{preview}</output> : undefined}>
        <input className="set-field set-field--text" placeholder="tomorrow 9am" aria-label="Try a time" spellCheck={false} value={sample} onChange={(e) => setSample(e.target.value)} />
      </Row>
      <div className="set-row set-row--cols" aria-hidden="true">
        <div className="set-row-line">
          <span />
          <span className="set-row-ctl">
            {PARTS.map(([k, l]) => (
              <span key={k} className="set-col-h is-time">
                {l}
              </span>
            ))}
          </span>
        </div>
      </div>
      <Row id="time.parts" state={parts.state}>
        <span className="set-inline">
          {PARTS.map(([k, l]) => (
            <TimeField key={k} label={l} tip={l} value={values[k]} onCommit={(v) => void parts.write(k, v)} />
          ))}
        </span>
      </Row>
      <Row id="time.later" state={later.state}>
        <span className="set-inline">
          <NumberField label="Later adds hours" tip="Hours added" value={values["when.laterHours"]} unit="h" onCommit={(n) => void later.write("when.laterHours", n)} />
          <span className="set-words">round to</span>
          <NumberField label="Later rounds to minutes" tip="Round to the nearest" value={values["when.laterStepMinutes"]} unit="min" onCommit={(n) => void later.write("when.laterStepMinutes", n)} />
          <span className="set-words">until</span>
          <TimeField label="Later until" tip="Never later than" value={values["when.laterLimit"]} onCommit={(v) => void later.write("when.laterLimit", v)} />
        </span>
      </Row>
      <Row id="time.dateOrder" state={order.state}>
        <Segmented<"dmy" | "mdy">
          label="Dates read as"
          value={order.value}
          options={[
            { value: "dmy", label: "Day/Month" },
            { value: "mdy", label: "Month/Day" },
          ]}
          onChange={(v) => void order.set(v)}
        />
      </Row>
      <Row id="time.weekend" state={weekend.state}>
        <span className="set-inline">
          <Select<number> size="sm" label="Weekend day" value={values["when.weekendDay"]} options={DAYS.map((d, i) => ({ value: i, label: d }))} onChange={(v) => void weekend.write("when.weekendDay", v)} />
          <TimeField label="Weekend time" value={values["when.weekendTime"]} onCommit={(v) => void weekend.write("when.weekendTime", v)} />
        </span>
      </Row>
    </>
  );
}

function Reminders() {
  const mode = useSetting("remind.defaultMode");
  const auto = useSetting("remind.auto");
  const days = useSetting("remind.autoDays");
  const weekdays = useSetting("remind.weekdaysOnly");
  const off = auto.value === "off";
  return (
    <>
      <Row id="time.remindMode" state={mode.state}>
        <Segmented<RemindMode>
          label="New reminders"
          value={mode.value}
          options={[
            { value: "ifNoReply", label: "If no reply" },
            { value: "regardless", label: "Regardless" },
          ]}
          onChange={(v) => void mode.set(v)}
        />
      </Row>
      <Row id="time.remindAuto" state={auto.state}>
        <Segmented<"off" | "external">
          label="Remind automatically"
          value={auto.value}
          options={[
            { value: "off", label: "Off" },
            { value: "external", label: "Outside my domains" },
          ]}
          onChange={(v) => void auto.set(v)}
        />
      </Row>
      {!off && (
        <>
          <Row id="time.remindDays" nested state={days.state}>
            <Select<number> size="sm" label="Wait" value={days.value} options={[1, 2, 3, 4, 5, 6, 7].map((d) => ({ value: d, label: d === 1 ? "1 day" : `${d} days` }))} onChange={(v) => void days.set(v)} />
          </Row>
          <Row id="time.remindWeekdays" nested state={weekdays.state}>
            <Switch label="Weekdays only" checked={weekdays.value} onChange={(v) => void weekdays.set(v)} />
          </Row>
        </>
      )}
    </>
  );
}
