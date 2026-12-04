// Settings → Sending: Scheduling (`when.*`, the time parser's defaults) and Reminders
// (`remind.*`, SNZ-5). Read by src/features/snooze/whenSettings.ts and the composer.

import { useEffect, useMemo, useState } from "react";
import { isImeKey } from "../../lib/keys";
import { isWhenOk, parseWhen, systemZone, zoneCity } from "../../lib/when";
import { useSettings } from "./store";
import { Group, Row, SaveNote, Toggle, useSettingWriter } from "./ui";
import type { SettingKey, SettingsValues } from "./schema";
import { whenOptions } from "../snooze/whenSettings";

type ClockKey = "when.morning" | "when.afternoon" | "when.evening" | "when.night" | "when.workStart" | "when.workEnd" | "when.laterLimit" | "when.weekendTime";

function ClockField({ k, label, write }: { k: ClockKey; label: string; write: (k: SettingKey, v: SettingsValues[SettingKey]) => Promise<unknown> }) {
  const { values } = useSettings();
  const [text, setText] = useState(values[k]);
  useEffect(() => setText(values[k]), [values, k]);
  return (
    <input
      className="set-field set-clock"
      aria-label={label}
      value={text}
      inputMode="numeric"
      size={5}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => text !== values[k] && void write(k, text)}
      onKeyDown={(e) => e.key === "Enter" && !isImeKey(e.nativeEvent) && (e.target as HTMLInputElement).blur()}
    />
  );
}

const ZONES = ["", "Asia/Kathmandu", "Asia/Kolkata", "Asia/Singapore", "Asia/Dubai", "Europe/London", "America/New_York", "America/Los_Angeles", "Australia/Sydney", "UTC"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export function SchedulingSettings() {
  const { values } = useSettings();
  const w = useSettingWriter();
  const r = useSettingWriter();
  const write = (k: SettingKey, v: SettingsValues[SettingKey]) => w.write(k as never, v as never);
  const [sample, setSample] = useState("tom morn sg time");
  const preview = useMemo(() => {
    const p = parseWhen(sample, new Date(), whenOptions());
    return isWhenOk(p) ? p.preview : `Can’t read it — ${p.error}`;
  }, [sample, values]); // eslint-disable-line react-hooks/exhaustive-deps
  const home = values["when.homeZone"] ?? systemZone();

  return (
    <>
      <Group title="Scheduling" id="set-when" aside={<SaveNote state={w.state} />}>
        <Row
          title="Try a time"
          help="Snooze (H), Send later (⌘⇧L) and Remind (⌘⇧H) read the same words: tom, td3p, 2d3pmgmt, later, tom 10 EDT, mon morn singapore. A zone sets their clock; the day is the one you name here."
          htmlFor="set-when-try"
        >
          <div className="set-when-try">
            <input id="set-when-try" className="set-field" value={sample} spellCheck={false} onChange={(e) => setSample(e.target.value)} />
            <output className="set-when-out" htmlFor="set-when-try">
              {preview}
            </output>
          </div>
        </Row>
        <Row title="Parts of the day" help="What morn, aft, eve and night mean. “tom”, weekdays and dates default to the morning.">
          <div className="set-clocks">
            <label>Morning <ClockField k="when.morning" label="Morning" write={write} /></label>
            <label>Afternoon <ClockField k="when.afternoon" label="Afternoon" write={write} /></label>
            <label>Evening <ClockField k="when.evening" label="Evening" write={write} /></label>
            <label>Night <ClockField k="when.night" label="Night" write={write} /></label>
          </div>
        </Row>
        <Row title="Working hours" help="An hour typed without am/pm prefers this range: “tom 3” is 15:00, “tom 9” is 09:00, “7” is whichever comes next.">
          <div className="set-clocks">
            <label>From <ClockField k="when.workStart" label="Working hours start" write={write} /></label>
            <label>To <ClockField k="when.workEnd" label="Working hours end" write={write} /></label>
          </div>
        </Row>
        <Row title="“Later”" help={`Now plus ${values["when.laterHours"]} h, rounded up to ${values["when.laterStepMinutes"]} min; the evening when it is sooner (and an hour away); tomorrow morning past ${values["when.laterLimit"]}.`}>
          <div className="set-clocks">
            <label>
              Hours{" "}
              <input className="set-field set-clock" aria-label="Later adds hours" inputMode="numeric" size={2} defaultValue={values["when.laterHours"]} onBlur={(e) => void write("when.laterHours", Number(e.target.value))} />
            </label>
            <label>
              Round to{" "}
              <input className="set-field set-clock" aria-label="Later rounds to minutes" inputMode="numeric" size={2} defaultValue={values["when.laterStepMinutes"]} onBlur={(e) => void write("when.laterStepMinutes", Number(e.target.value))} />
            </label>
            <label>Until <ClockField k="when.laterLimit" label="Later until" write={write} /></label>
          </div>
        </Row>
        <Row title="Dates and weeks" help="Numeric dates are read day first (5/6 = 5 June) unless you choose month first.">
          <div className="set-clocks">
            <label>
              Order{" "}
              <select className="set-field" value={values["when.dateOrder"]} onChange={(e) => void write("when.dateOrder", e.target.value as "dmy" | "mdy")}>
                <option value="dmy">Day first</option>
                <option value="mdy">Month first</option>
              </select>
            </label>
            <label>
              Week starts{" "}
              <select className="set-field" value={values["when.weekStart"]} onChange={(e) => void write("when.weekStart", Number(e.target.value))}>
                {DAYS.map((d, i) => (
                  <option key={d} value={i}>{d}</option>
                ))}
              </select>
            </label>
            <label>
              Weekend{" "}
              <select className="set-field" value={values["when.weekendDay"]} onChange={(e) => void write("when.weekendDay", Number(e.target.value))}>
                {DAYS.map((d, i) => (
                  <option key={d} value={i}>{d}</option>
                ))}
              </select>{" "}
              <ClockField k="when.weekendTime" label="Weekend time" write={write} />
            </label>
          </div>
        </Row>
        <Row title="Your time zone" help={`Days are named here (“tom” is tomorrow in ${zoneCity(home)}). Times are stored as instants: travelling or a zone change moves nothing.`}>
          <select className="set-field" value={values["when.homeZone"] ?? ""} onChange={(e) => void write("when.homeZone", e.target.value || null)}>
            {ZONES.map((z) => (
              <option key={z} value={z}>
                {z ? zoneCity(z) : `The Mac’s zone (${zoneCity(systemZone())})`}
              </option>
            ))}
          </select>
        </Row>
        <Row title="When sends go out" help="Peregrine sends scheduled mail only while it is running and the Mac is awake. Open at login and the menu-bar helper keep that true most of the time; a send the Mac slept through goes when it wakes (or asks first, above). Quitting with a send due in the next day asks once.">
          <span className="set-note">Sends wait while Peregrine is closed.</span>
        </Row>
      </Group>
      <Group title="Reminders" id="set-remind" aside={<SaveNote state={r.state} />}>
        <Row title="New reminders start as" help="⌘⇧H while writing sets a reminder; ⌘⇧H again switches between the two. “If no reply” cancels itself when someone answers (out-of-office replies and bounces don’t count).">
          <div className="set-seg" role="radiogroup" aria-label="Default reminder mode">
            {(["ifNoReply", "regardless"] as const).map((m) => (
              <button key={m} role="radio" aria-checked={values["remind.defaultMode"] === m} className={values["remind.defaultMode"] === m ? "is-on" : undefined} onClick={() => void r.write("remind.defaultMode", m)}>
                {m === "ifNoReply" ? "If no reply" : "Regardless"}
              </button>
            ))}
          </div>
        </Row>
        <Row title="Default reminders" help="Pre-fill a reminder on new messages. It shows in the composer before you send, and ⌘⇧H or × removes it.">
          <div className="set-seg" role="radiogroup" aria-label="Default reminders">
            {(["off", "external"] as const).map((m) => (
              <button key={m} role="radio" aria-checked={values["remind.auto"] === m} className={values["remind.auto"] === m ? "is-on" : undefined} onClick={() => void r.write("remind.auto", m)}>
                {m === "off" ? "No messages" : "Every message to someone outside my domains"}
              </button>
            ))}
          </div>
        </Row>
        <Row title="Wait" help="How long a default reminder waits after the message is sent.">
          <select className="set-field" value={values["remind.autoDays"]} disabled={values["remind.auto"] === "off"} onChange={(e) => void r.write("remind.autoDays", Number(e.target.value))}>
            {[1, 2, 3, 4, 5, 6, 7].map((d) => (
              <option key={d} value={d}>{d === 1 ? "1 day" : `${d} days`}</option>
            ))}
          </select>
        </Row>
        <Row title="Weekdays only" help="A default reminder due on Saturday or Sunday moves to Monday.">
          <Toggle label="Weekdays only" checked={values["remind.weekdaysOnly"]} disabled={values["remind.auto"] === "off"} onChange={(v) => void r.write("remind.weekdaysOnly", v)} />
        </Row>
      </Group>
    </>
  );
}
