import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseWhen as parseWhenRaw, isWhenOk, presets as presetsRaw, formatWhen, type PresetId, type PresetOptions, type WhenOk, type WhenOptions } from "./index";

// These cases predate 0.2.11, whose defaults moved (morning 09:00, afternoon 14:00, night 21:00,
// "later" in 15-minute steps up to 22:00). They run against the old day-part settings so they
// keep checking the grammar; the new defaults are covered by corpus.test.ts. `null` stands for
// the new `{ error }`.
const LEGACY: WhenOptions = { morning: "08:00", afternoon: "13:00", night: "20:00", laterStepMinutes: 30, laterLimit: "18:00" };
function parseWhen(input: string, now: Date, opts?: WhenOptions): WhenOk | null {
  const r = parseWhenRaw(input, now, { ...LEGACY, ...opts });
  return isWhenOk(r) ? r : null;
}
const presets = (now: Date, opts?: PresetOptions) => presetsRaw(now, { ...LEGACY, ...opts });

// ---- helpers ---------------------------------------------------------------

const pad = (n: number) => String(n).padStart(2, "0");

/** Local wall-clock "YYYY-MM-DD HH:mm[:ss]" to a Date in the current zone. */
function L(s: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (!m) throw new Error(`bad fixture ${s}`);
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], m[6] ? +m[6] : 0, 0);
}

/** Date to local "YYYY-MM-DD HH:mm". */
function S(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function at(input: string, now: Date, opts?: WhenOptions): string | null {
  const r = parseWhen(input, now, opts);
  return r ? S(r.at) : null;
}

// The app tsconfig has no Node types; reach process.env without importing them.
const env = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env;

function inZone(zone: string) {
  let prev: string | undefined;
  beforeAll(() => {
    prev = env.TZ;
    env.TZ = zone;
    // Fail loudly if this runner does not honour a runtime TZ change.
    // ICU may report a legacy spelling of the same zone.
    const alias: Record<string, string> = { "Asia/Kathmandu": "Asia/Katmandu" };
    expect([zone, alias[zone]]).toContain(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });
  afterAll(() => {
    if (prev === undefined) delete env.TZ;
    else env.TZ = prev;
  });
}

// ---- grammar, run in several zones (dates chosen away from any DST change) --

const ZONES = ["Asia/Kathmandu", "America/New_York", "UTC", "Europe/London", "Australia/Sydney"];

describe.each(ZONES)("grammar in %s", (zone) => {
  inZone(zone);

  // Tuesday 1 Dec 2026, 10:00 local.
  const now = () => L("2026-12-01 10:00");

  const cases: Array<[string, string | null]> = [
    // relative
    ["2h", "2026-12-01 12:00"],
    ["30m", "2026-12-01 10:30"],
    ["3d", "2026-12-04 10:00"],
    ["1w", "2026-12-08 10:00"],
    ["1d", "2026-12-02 10:00"],
    ["48h", "2026-12-03 10:00"],
    ["in 2 hours", "2026-12-01 12:00"],
    ["in 2 hrs", "2026-12-01 12:00"],
    ["2 HOURS", "2026-12-01 12:00"],
    ["1h30m", "2026-12-01 11:30"],
    ["1h 30m", "2026-12-01 11:30"],
    ["1h30", "2026-12-01 11:30"],
    ["1.5h", "2026-12-01 11:30"],
    ["90m", "2026-12-01 11:30"],
    ["90 minutes", "2026-12-01 11:30"],
    ["an hour", "2026-12-01 11:00"],
    ["in an hour", "2026-12-01 11:00"],
    ["a day", "2026-12-02 10:00"],
    ["half an hour", "2026-12-01 10:30"],
    ["half hour", "2026-12-01 10:30"],
    ["1 week 2 days", "2026-12-10 10:00"],
    ["2 weeks from now", "2026-12-15 10:00"],
    ["1mo", "2027-01-01 10:00"],
    ["in 3 months", "2027-03-01 10:00"],
    ["3d 9am", "2026-12-04 09:00"],
    ["in 2 weeks at 8:30", "2026-12-15 08:30"],
    ["2d 5pm", "2026-12-03 17:00"],

    // weekdays (today is Tuesday)
    ["mon", "2026-12-07 08:00"],
    ["monday 9am", "2026-12-07 09:00"],
    ["Monday 9AM", "2026-12-07 09:00"],
    ["mon 9", "2026-12-07 09:00"],
    ["next fri", "2026-12-04 08:00"],
    ["fri", "2026-12-04 08:00"],
    ["this fri", "2026-12-04 08:00"],
    ["fri 5:30pm", "2026-12-04 17:30"],
    ["fri 5", "2026-12-04 17:00"],
    ["wed", "2026-12-02 08:00"],
    ["sun", "2026-12-06 08:00"],
    ["thurs 14:00", "2026-12-03 14:00"],
    ["friday evening", "2026-12-04 18:00"],
    ["mon morning", "2026-12-07 08:00"],
    ["9am mon", "2026-12-07 09:00"],
    ["tue", "2026-12-08 08:00"], // today's 08:00 has passed
    ["tue 5pm", "2026-12-01 17:00"], // today still counts when the time is ahead
    ["tue 9am", "2026-12-08 09:00"],
    ["next tue", "2026-12-08 08:00"], // never today
    ["next tue 5pm", "2026-12-08 17:00"],
    ["this tue 5pm", "2026-12-01 17:00"],
    ["fri next week", "2026-12-11 08:00"],
    ["next week fri 3pm", "2026-12-11 15:00"],
    ["tue next week", "2026-12-08 08:00"],

    // keywords
    ["tomorrow", "2026-12-02 08:00"],
    ["tomorrow 8", "2026-12-02 08:00"],
    ["tomorrow 5", "2026-12-02 17:00"],
    ["tomorrow 12", "2026-12-02 12:00"],
    ["tomorrow 08", "2026-12-02 08:00"],
    ["tomorrow 17", "2026-12-02 17:00"],
    ["tmrw 9:30", "2026-12-02 09:30"],
    ["tmr", "2026-12-02 08:00"],
    ["tomorrow at 8pm", "2026-12-02 20:00"],
    ["tomorrow morning", "2026-12-02 08:00"],
    ["tomorrow afternoon", "2026-12-02 13:00"],
    ["tomorrow evening", "2026-12-02 18:00"],
    ["tomorrow night", "2026-12-02 20:00"],
    ["tomorrow noon", "2026-12-02 12:00"],
    ["9am tomorrow", "2026-12-02 09:00"],
    ["tonight", "2026-12-01 20:00"],
    ["tonite", "2026-12-01 20:00"],
    ["this evening", "2026-12-01 18:00"],
    ["this afternoon", "2026-12-01 13:00"],
    ["this morning", null], // 08:00 has passed
    ["later today", "2026-12-01 13:00"],
    ["later", "2026-12-01 13:00"],
    ["today", "2026-12-01 13:00"],
    ["today 5pm", "2026-12-01 17:00"],
    ["today 9am", null],
    ["evening", "2026-12-01 18:00"],
    ["morning", "2026-12-02 08:00"],
    ["noon", "2026-12-01 12:00"],
    ["midnight", "2026-12-02 00:00"],
    ["weekend", "2026-12-05 09:00"],
    ["this weekend", "2026-12-05 09:00"],
    ["next weekend", "2026-12-12 09:00"],
    ["weekend 10am", "2026-12-05 10:00"],
    ["sat", "2026-12-05 08:00"],
    ["next week", "2026-12-07 08:00"],
    ["next week 2pm", "2026-12-07 14:00"],

    // times alone: next occurrence
    ["9am", "2026-12-02 09:00"],
    ["9 am", "2026-12-02 09:00"],
    ["9a", "2026-12-02 09:00"],
    ["9 p.m.", "2026-12-01 21:00"],
    ["9 PM", "2026-12-01 21:00"],
    ["at 9am", "2026-12-02 09:00"],
    ["@ 9am", "2026-12-02 09:00"],
    ["11am", "2026-12-01 11:00"],
    ["11pm", "2026-12-01 23:00"],
    ["5:30pm", "2026-12-01 17:30"],
    ["17:30", "2026-12-01 17:30"],
    ["9:30", "2026-12-02 09:30"],
    ["5:30", "2026-12-01 17:30"], // bare 5 is PM
    ["9.30am", "2026-12-02 09:30"],
    ["9.30 pm", "2026-12-01 21:30"],
    ["12am", "2026-12-02 00:00"],
    ["12pm", "2026-12-01 12:00"],
    ["10:00", "2026-12-02 10:00"], // equals now, so not in the future
    ["10:01am", "2026-12-01 10:01"],
    ["0:30", "2026-12-02 00:30"],
    ["05:30", "2026-12-02 05:30"], // leading zero means 24-hour
    ["noon tomorrow", "2026-12-02 12:00"],

    // explicit dates
    ["dec 24", "2026-12-24 08:00"],
    ["Dec 24", "2026-12-24 08:00"],
    ["december 24th", "2026-12-24 08:00"],
    ["24 dec", "2026-12-24 08:00"],
    ["24th dec", "2026-12-24 08:00"],
    ["24 dec 3pm", "2026-12-24 15:00"],
    ["dec 24 3pm", "2026-12-24 15:00"],
    ["dec 24 at 3pm", "2026-12-24 15:00"],
    ["dec 24 9", "2026-12-24 09:00"],
    ["3pm dec 24", "2026-12-24 15:00"],
    ["dec 24, 2027", "2027-12-24 08:00"],
    ["24 dec 2027 9am", "2027-12-24 09:00"],
    ["2026-12-24", "2026-12-24 08:00"],
    ["2026-12-24 09:00", "2026-12-24 09:00"],
    ["2026-12-24T09:00", "2026-12-24 09:00"],
    ["2026-12-24 9am", "2026-12-24 09:00"],
    ["2026/12/24", "2026-12-24 08:00"],
    ["12/24", "2026-12-24 08:00"], // 24 cannot be a month, so month first
    ["24/12", "2026-12-24 08:00"],
    ["24/12/2026", "2026-12-24 08:00"],
    ["24/12/26", "2026-12-24 08:00"],
    ["24.12.2026 6pm", "2026-12-24 18:00"],
    ["24-12-2026", "2026-12-24 08:00"],
    ["5/6", "2027-06-05 08:00"], // day first: 5 June, next occurrence
    ["05-06", "2027-06-05 08:00"],
    ["5/6/2027", "2027-06-05 08:00"],
    ["1/2", "2027-02-01 08:00"],
    ["jan 5", "2027-01-05 08:00"],
    ["jan 1 2027", "2027-01-01 08:00"],
    ["dec 31 11pm", "2026-12-31 23:00"],
    ["nov 30", "2027-11-30 08:00"], // already past this year
    ["feb 29", "2028-02-29 08:00"], // next leap year
    ["feb 29 2028", "2028-02-29 08:00"],
    ["thu dec 24", "2026-12-24 08:00"],
    ["thu, dec 24, 8:00 am", "2026-12-24 08:00"],
    ["fri dec 24", null], // 0.2.11: the weekday is checked against the next Dec 24 (a Thursday), not searched for
    ["dec 1 5pm", "2026-12-01 17:00"],
    ["dec 1", null], // today, but 08:00 has passed
    ["dec 1 9am", null],
    ["2030-01-01", "2030-01-01 08:00"],

    // garbage and the past
    ["", null],
    ["   ", null],
    ["asdf", null],
    ["yesterday", null],
    ["2020-01-01", null],
    ["2026-11-30", null],
    ["24 dec 2025", "2026-12-24 20:25"], // 2025 is not a year now (A2.3): 20:25
    ["24 dec 2024", "2026-12-24 20:24"],
    ["0h", null],
    ["0m", null],
    ["0d", null],
    ["99999d", null],
    ["9999999999999999999999d", null],
    ["2035-01-01", null], // beyond maxDays
    ["25:00", null],
    ["13pm", null],
    ["0pm", null],
    ["9:75", null],
    ["9:75am", null],
    ["mon tue", null],
    ["tomorrow today", null],
    ["tomorrow tomorrow", null],
    ["tomorrow 9am 10am", null],
    ["9", "2026-12-02 09:00"], // 0.2.11: a lone bare hour is accepted (09:00 passed today)
    ["5", "2026-12-01 17:00"],
    ["2h 9am", null],
    ["2h tomorrow", null],
    ["1h tomorrow 9am", null],
    ["feb 30", null],
    ["31/4", null],
    ["dec 40", null],
    ["dec", null],
    ["dec 3pm", null],
    ["2026-13-01", null],
    ["2026-12-32", null],
    ["24/12/203", null],
    ["next", null],
    ["this", null],
    ["next 5", null],
    ["in", null],
    ["h", null],
    ["2 3", null],
    ["$5", null],
    ["12:", null],
    ["next evening", null],
    ["this week", null],
    ["tonight tomorrow", null],
    ["later tomorrow", null],
    ["next week next week", null],
    ["later today 5pm", null],
    ["constructor", null],
    ["toString", null],
    ["__proto__", null],
  ];

  it.each(cases)("%j", (input, expected) => {
    expect(at(input, now())).toBe(expected);
  });

  it("fri dec 25 is valid (2026-12-25 is a Friday)", () => {
    expect(at("fri dec 25", now())).toBe("2026-12-25 08:00");
    expect(at("sat dec 25", now())).toBeNull(); // Dec 25 is a Saturday next year
  });

  it("is case and punctuation tolerant", () => {
    expect(at("  TOMORROW,   9AM!  ", now())).toBe("2026-12-02 09:00");
    expect(at("Mon., 9 a.m.", now())).toBe("2026-12-07 09:00");
  });

  it("never throws on odd input", () => {
    for (const bad of ["\u0000", "9am\n10am", "日本語", "a".repeat(500), "1 ".repeat(30), "NaN", "-5h", "+2h", "1e3d"]) {
      expect(() => parseWhen(bad, now())).not.toThrow();
    }
    expect(parseWhen(undefined as unknown as string, now())).toBeNull();
    expect(parseWhen("2h", new Date(NaN))).toBeNull();
  });
});

// ---- numeric date order ------------------------------------------------------

describe("ambiguous numeric dates", () => {
  inZone("Asia/Kathmandu");
  const now = () => L("2026-12-01 10:00");

  it("defaults to day first (owner is in Nepal)", () => {
    expect(at("5/6", now())).toBe("2027-06-05 08:00");
    expect(at("3/4/2027", now())).toBe("2027-04-03 08:00");
  });

  it("honours dateOrder mdy", () => {
    const o: WhenOptions = { dateOrder: "mdy" };
    expect(at("5/6", now(), o)).toBe("2027-05-06 08:00");
    expect(at("3/4/2027", now(), o)).toBe("2027-03-04 08:00");
  });

  it("an impossible reading falls back to the other order under both settings", () => {
    for (const dateOrder of ["dmy", "mdy"] as const) {
      expect(at("12/24", now(), { dateOrder })).toBe("2026-12-24 08:00");
      expect(at("24/12", now(), { dateOrder })).toBe("2026-12-24 08:00");
    }
  });

  it("ISO is year first whatever the setting", () => {
    expect(at("2027-02-03", now(), { dateOrder: "mdy" })).toBe("2027-02-03 08:00");
    expect(at("2027-02-03", now(), { dateOrder: "dmy" })).toBe("2027-02-03 08:00");
  });
});

// ---- labels ----------------------------------------------------------------

describe("labels", () => {
  inZone("Asia/Kathmandu");
  const now = () => L("2026-12-01 10:00"); // Tuesday

  const label = (input: string, opts?: WhenOptions) => parseWhen(input, now(), opts)?.label;

  it("same day, tomorrow, within a week", () => {
    expect(label("2h")).toBe("Today 12:00 PM");
    expect(label("11pm")).toBe("Today 11:00 PM");
    expect(label("tomorrow")).toBe("Tomorrow 8:00 AM");
    expect(label("12am")).toBe("Tomorrow 12:00 AM");
    expect(label("monday 9am")).toBe("Mon 9:00 AM");
    expect(label("next week")).toBe("Mon 8:00 AM");
    expect(label("fri 5:30pm")).toBe("Fri 5:30 PM");
  });

  it("further out adds the date, other years add the year", () => {
    expect(label("fri next week")).toBe("Fri, Dec 11, 8:00 AM");
    expect(label("dec 24")).toBe("Thu, Dec 24, 8:00 AM");
    expect(label("dec 24 2027")).toBe("Dec 24, 2027, 8:00 AM");
    expect(label("jan 5")).toBe("Jan 5, 2027, 8:00 AM");
  });

  it("formatWhen is exported and handles the past", () => {
    expect(formatWhen(L("2026-12-01 09:00"), now())).toBe("Today 9:00 AM");
    expect(formatWhen(L("2026-11-20 09:00"), now())).toBe("Nov 20, 2026, 9:00 AM");
  });

  it("every label parses back to the same instant", () => {
    const inputs = [
      "2h", "30m", "3d", "1w", "tomorrow", "tomorrow 5pm", "mon 9am", "fri next week", "next week", "weekend",
      "dec 24", "dec 24 2027 3pm", "jan 5", "11pm", "12am", "tonight", "later today", "2mo", "noon", "2026-12-24 09:00",
    ];
    for (const input of inputs) {
      const r = parseWhen(input, now());
      expect(r, input).not.toBeNull();
      const back = parseWhen(r!.label, now());
      expect(back?.at.getTime(), `${input} -> ${r!.label}`).toBe(r!.at.getTime());
    }
  });
});

// ---- later today -----------------------------------------------------------

describe("later today", () => {
  inZone("Asia/Kathmandu");
  // 0.2.11 rule, at the new defaults: +3 h rounded up to the quarter; 18:00 when it is sooner
  // and at least 60 min away; raised to the morning; past 22:00 or tomorrow: tomorrow morning.
  const NEW: WhenOptions = { morning: "09:00", laterStepMinutes: 15, laterLimit: "22:00" };
  const lt = (nowStr: string, opts?: WhenOptions) => at("later today", L(nowStr), { ...NEW, ...opts });

  it("adds three hours and rounds up to the next quarter hour", () => {
    expect(lt("2026-12-01 10:00")).toBe("2026-12-01 13:00"); // already on the quarter
    expect(lt("2026-12-01 10:01")).toBe("2026-12-01 13:15");
    expect(lt("2026-12-01 10:10")).toBe("2026-12-01 13:15");
    expect(lt("2026-12-01 10:16")).toBe("2026-12-01 13:30");
    expect(lt("2026-12-01 10:00:30")).toBe("2026-12-01 13:15"); // seconds push it up
  });

  it("18:00 wins when it is sooner and at least an hour away", () => {
    expect(lt("2026-12-01 14:10")).toBe("2026-12-01 17:15");
    expect(lt("2026-12-01 15:30")).toBe("2026-12-01 18:00");
    expect(lt("2026-12-01 16:45")).toBe("2026-12-01 18:00");
    expect(lt("2026-12-01 17:10")).toBe("2026-12-01 20:15"); // 18:00 is 50 min away
  });

  it("exactly 22:00 is still today; after it, tomorrow morning", () => {
    expect(lt("2026-12-01 19:00")).toBe("2026-12-01 22:00");
    expect(lt("2026-12-01 19:10")).toBe("2026-12-02 09:00");
    expect(lt("2026-12-01 23:50")).toBe("2026-12-02 09:00"); // would cross midnight
    expect(lt("2026-12-31 23:50")).toBe("2027-01-01 09:00");
  });

  it("early morning is raised to the morning time", () => {
    expect(lt("2026-12-01 00:10")).toBe("2026-12-01 09:00");
    expect(lt("2026-12-01 06:30")).toBe("2026-12-01 09:30");
  });

  it("is configurable", () => {
    expect(lt("2026-12-01 10:10", { laterHours: 2, laterStepMinutes: 30 })).toBe("2026-12-01 12:30");
    expect(lt("2026-12-01 18:00", { laterLimit: "20:00" })).toBe("2026-12-02 09:00");
    expect(lt("2026-12-01 20:00", { morning: "07:30" })).toBe("2026-12-02 07:30");
    expect(lt("2026-12-01 15:30", { evening: "17:00" })).toBe("2026-12-01 17:00");
  });
});

// ---- options ---------------------------------------------------------------

describe("defaults are configurable", () => {
  inZone("Asia/Kathmandu");
  const now = () => L("2026-12-01 10:00"); // Tuesday

  it("morning and evening", () => {
    expect(at("tomorrow", now(), { morning: "07:30" })).toBe("2026-12-02 07:30");
    expect(at("mon", now(), { morning: "09:00" })).toBe("2026-12-07 09:00");
    expect(at("dec 24", now(), { morning: "06:15" })).toBe("2026-12-24 06:15");
    expect(at("this evening", now(), { evening: "19:30" })).toBe("2026-12-01 19:30");
    expect(at("tonight", now(), { night: "21:00" })).toBe("2026-12-01 21:00");
    expect(at("tomorrow afternoon", now(), { afternoon: "14:30" })).toBe("2026-12-02 14:30");
  });

  it("weekend day and time", () => {
    expect(at("weekend", now(), { weekendDay: 0, weekendTime: "10:30" })).toBe("2026-12-06 10:30");
    expect(at("weekend", now(), { weekendTime: "07:00" })).toBe("2026-12-05 07:00");
  });

  it("week start", () => {
    expect(at("next week", now(), { weekStart: 0 })).toBe("2026-12-06 08:00"); // Sunday
    expect(at("fri next week", now(), { weekStart: 0 })).toBe("2026-12-11 08:00");
    expect(at("mon next week", now(), { weekStart: 0 })).toBe("2026-12-07 08:00");
  });

  it("working hours decide a bare hour (replaces bareHourPmMax)", () => {
    expect(at("fri 7", now())).toBe("2026-12-04 07:00");
    expect(at("fri 7", now(), { workStart: "08:00" })).toBe("2026-12-04 19:00");
    expect(at("fri 5", now(), { workStart: "05:00", workEnd: "16:00" })).toBe("2026-12-04 05:00");
  });

  it("maxDays", () => {
    expect(at("30d", now(), { maxDays: 20 })).toBeNull();
    expect(at("10d", now(), { maxDays: 20 })).toBe("2026-12-11 10:00");
  });

  it("invalid options fall back to the defaults", () => {
    const bad = { morning: "25:99", evening: "soon", weekendDay: 9, weekStart: -1, laterStepMinutes: 0, homeZone: "Mars/Olympus" } as unknown as WhenOptions;
    expect(at("tomorrow", now(), bad)).toBe("2026-12-02 09:00"); // the 0.2.11 default
    expect(at("weekend", now(), bad)).toBe("2026-12-05 09:00");
    expect(at("next week", now(), bad)).toBe("2026-12-07 09:00");
    expect(at("later today", now(), bad)).toBe("2026-12-01 13:00");
  });
});

// ---- rollovers -------------------------------------------------------------

describe("month and year rollover", () => {
  inZone("Asia/Kathmandu");

  it("year end", () => {
    const now = L("2026-12-31 23:00");
    expect(at("2h", now)).toBe("2027-01-01 01:00");
    expect(at("tomorrow", now)).toBe("2027-01-01 08:00");
    expect(at("next week", now)).toBe("2027-01-04 08:00"); // Thursday to Monday
    expect(at("fri", now)).toBe("2027-01-01 08:00");
    expect(at("jan 1", now)).toBe("2027-01-01 08:00");
    expect(at("dec 31", now)).toBeNull(); // today, 08:00 has passed
    expect(at("dec 31 11:30pm", now)).toBe("2026-12-31 23:30");
    expect(at("1mo", now)).toBe("2027-01-31 23:00");
    expect(at("weekend", now)).toBe("2027-01-02 09:00");
    expect(parseWhen("tomorrow", now)?.label).toBe("Tomorrow 8:00 AM");
  });

  it("month end and leap years", () => {
    expect(at("1mo", L("2027-01-31 10:00"))).toBe("2027-02-28 10:00");
    expect(at("1mo", L("2028-01-31 10:00"))).toBe("2028-02-29 10:00");
    expect(at("tomorrow", L("2027-01-31 10:00"))).toBe("2027-02-01 08:00");
    expect(at("tomorrow", L("2028-02-28 10:00"))).toBe("2028-02-29 08:00");
    expect(at("tomorrow", L("2027-02-28 10:00"))).toBe("2027-03-01 08:00");
    expect(at("3d", L("2028-02-27 10:00"))).toBe("2028-03-01 10:00");
    expect(at("tomorrow", L("2026-04-30 10:00"))).toBe("2026-05-01 08:00");
    expect(at("feb 29", L("2028-03-01 10:00"))).toBe("2032-02-29 08:00");
    expect(at("feb 29", L("2028-02-29 07:00"))).toBe("2028-02-29 08:00");
    expect(at("2w", L("2026-12-25 10:00"))).toBe("2027-01-08 10:00");
  });

  it("a date earlier this year rolls to next year", () => {
    expect(at("mar 3", L("2026-12-01 10:00"))).toBe("2027-03-03 08:00");
    expect(at("jan 1", L("2026-01-02 09:00"))).toBe("2027-01-01 08:00");
    expect(at("jan 1", L("2026-01-01 09:00"))).toBeNull(); // today, 08:00 already gone
  });
});

// ---- Asia/Kathmandu: +05:45, no DST ---------------------------------------

describe("Asia/Kathmandu (+05:45, no DST)", () => {
  inZone("Asia/Kathmandu");

  it("zone sanity", () => {
    expect(new Date(2026, 11, 1, 12).getTimezoneOffset()).toBe(-345);
    expect(new Date(2026, 6, 1, 12).getTimezoneOffset()).toBe(-345);
  });

  it("rounds on the local clock, not UTC", () => {
    // 10:10 NPT = 04:25Z. +3h = 13:10 NPT; next half hour is 13:30 NPT = 07:45Z (UTC rounding would give 07:30Z).
    const now = L("2026-12-01 10:10");
    expect(now.toISOString()).toBe("2026-12-01T04:25:00.000Z");
    expect(parseWhen("later today", now)!.at.toISOString()).toBe("2026-12-01T07:45:00.000Z");
    expect(parseWhen("later today", now)!.label).toBe("Today 1:30 PM");
  });

  it("local defaults land at the right UTC instant", () => {
    const now = L("2026-12-01 21:24:37"); // real session time
    expect(parseWhen("tomorrow", now)!.at.toISOString()).toBe("2026-12-02T02:15:00.000Z"); // 08:00 NPT
    expect(parseWhen("fri 9am", now)!.at.toISOString()).toBe("2026-12-04T03:15:00.000Z");
    expect(parseWhen("weekend", now)!.at.toISOString()).toBe("2026-12-05T03:15:00.000Z");
    expect(parseWhen("later today", now)!.label).toBe("Tomorrow 8:00 AM"); // 21:24 + 3h is past the cutoff
  });

  it("minutes and seconds", () => {
    const now = L("2026-12-01 21:24:37");
    const r = parseWhen("2h", now)!;
    expect(S(r.at)).toBe("2026-12-01 23:24");
    expect(r.at.getSeconds()).toBe(0);
    expect(at("21:24", now)).toBe("2026-12-02 21:24"); // 21:24:00 is behind 21:24:37
    expect(at("21:25", now)).toBe("2026-12-01 21:25");
    expect(at("1m", now)).toBe("2026-12-01 21:25");
  });

  it("durations are exact: a day is 24 hours", () => {
    const now = L("2026-03-07 20:00");
    expect(parseWhen("1d", now)!.at.getTime() - now.getTime()).toBe(24 * 3_600_000);
    expect(parseWhen("24h", now)!.at.getTime() - now.getTime()).toBe(24 * 3_600_000);
    expect(parseWhen("1w", now)!.at.getTime() - now.getTime()).toBe(7 * 24 * 3_600_000);
  });

  it("presets", () => {
    const ps = presets(L("2026-12-01 10:10"));
    expect(ps.map((p) => p.at.toISOString())).toEqual([
      "2026-12-01T07:45:00.000Z", // later today 13:30
      "2026-12-01T12:15:00.000Z", // 18:00
      "2026-12-02T02:15:00.000Z", // tomorrow 08:00
      "2026-12-05T03:15:00.000Z", // Sat 09:00
      "2026-12-07T02:15:00.000Z", // Mon 08:00
    ]);
  });
});

// ---- America/New_York: DST -------------------------------------------------

describe("America/New_York DST", () => {
  inZone("America/New_York");

  it("zone sanity", () => {
    expect(new Date(2026, 0, 15, 12).getTimezoneOffset()).toBe(300);
    expect(new Date(2026, 6, 15, 12).getTimezoneOffset()).toBe(240);
  });

  describe("spring forward: Sun 8 Mar 2026, 02:00 EST becomes 03:00 EDT", () => {
    const now = () => L("2026-03-07 20:00"); // Saturday evening, EST

    it("tomorrow morning is 08:00 EDT (12:00Z, not 13:00Z)", () => {
      const r = parseWhen("tomorrow", now())!;
      expect(r.at.toISOString()).toBe("2026-03-08T12:00:00.000Z");
      expect(r.label).toBe("Tomorrow 8:00 AM");
    });

    it("a time inside the skipped hour lands after the gap", () => {
      const r = parseWhen("tomorrow 2:30am", now())!;
      expect(r.at.toISOString()).toBe("2026-03-08T07:30:00.000Z"); // 03:30 EDT
      expect(r.label).toBe("Tomorrow 3:30 AM");
    });

    it("1d keeps the wall clock; 24h is elapsed time", () => {
      const day = parseWhen("1d", now())!;
      expect(S(day.at)).toBe("2026-03-08 20:00");
      expect(day.at.getTime() - now().getTime()).toBe(23 * 3_600_000);
      const hours = parseWhen("24h", now())!;
      expect(S(hours.at)).toBe("2026-03-08 21:00");
      expect(hours.at.getTime() - now().getTime()).toBe(24 * 3_600_000);
    });

    it("2h across the gap is two elapsed hours", () => {
      const early = L("2026-03-08 01:30");
      expect(early.toISOString()).toBe("2026-03-08T06:30:00.000Z");
      const r = parseWhen("2h", early)!;
      expect(r.at.toISOString()).toBe("2026-03-08T08:30:00.000Z");
      expect(S(r.at)).toBe("2026-03-08 04:30");
      expect(r.label).toBe("Today 4:30 AM");
    });

    it("later today across the gap", () => {
      const early = L("2026-03-08 00:30"); // 05:30Z
      const r = parseWhen("later today", early)!;
      // 0.2.11: +3h elapsed is 04:30 EDT, before the morning, so it is raised to 08:00 EDT.
      expect(r.at.toISOString()).toBe("2026-03-08T12:00:00.000Z");
      expect(S(r.at)).toBe("2026-03-08 08:00");
    });

    it("weekdays and next week from before the change", () => {
      const thu = L("2026-03-05 10:00");
      expect(parseWhen("next week", thu)!.at.toISOString()).toBe("2026-03-09T12:00:00.000Z"); // Mon 08:00 EDT
      const fri = L("2026-03-06 10:00");
      expect(parseWhen("mon 9am", fri)!.at.toISOString()).toBe("2026-03-09T13:00:00.000Z");
      expect(parseWhen("sun 9am", fri)!.at.toISOString()).toBe("2026-03-08T13:00:00.000Z");
      expect(parseWhen("3d", L("2026-03-06 20:00"))!.at.toISOString()).toBe("2026-03-10T00:00:00.000Z"); // Mon 20:00 EDT
    });

    it("presets around the change", () => {
      const ps = presets(now());
      expect(ps.map((p) => p.id)).toEqual(["tomorrow", "weekend", "next-week"]);
      expect(ps[0].at.toISOString()).toBe("2026-03-08T12:00:00.000Z");
      expect(ps[1].at.toISOString()).toBe("2026-03-14T13:00:00.000Z"); // next Sat 09:00 EDT (today's is past)
      expect(ps[2].at.toISOString()).toBe("2026-03-09T12:00:00.000Z");
    });
  });

  describe("fall back: Sun 1 Nov 2026, 02:00 EDT becomes 01:00 EST", () => {
    const now = () => L("2026-10-31 22:00"); // Saturday evening, EDT

    it("tomorrow morning is 08:00 EST (13:00Z)", () => {
      const r = parseWhen("tomorrow", now())!;
      expect(r.at.toISOString()).toBe("2026-11-01T13:00:00.000Z");
      expect(r.label).toBe("Tomorrow 8:00 AM");
    });

    it("a repeated hour resolves to a single future instant", () => {
      const r = parseWhen("tomorrow 1:30am", now())!;
      expect(r.at.getTime()).toBeGreaterThan(now().getTime());
      expect(r.at.toISOString()).toBe("2026-11-01T05:30:00.000Z"); // the first 01:30 (EDT)
      expect(r.label).toBe("Tomorrow 1:30 AM");
    });

    it("1d is 25 hours; 24h is 24", () => {
      const day = parseWhen("1d", now())!;
      expect(S(day.at)).toBe("2026-11-01 22:00");
      expect(day.at.getTime() - now().getTime()).toBe(25 * 3_600_000);
      expect(parseWhen("24h", now())!.at.getTime() - now().getTime()).toBe(24 * 3_600_000);
    });

    it("later today and times alone across the change", () => {
      const early = L("2026-11-01 00:30"); // 04:30Z, EDT
      const lt = parseWhen("later today", early)!;
      // 0.2.11: +3h is 02:30 EST, raised to the morning (08:00 EST).
      expect(lt.at.toISOString()).toBe("2026-11-01T13:00:00.000Z");
      expect(S(lt.at)).toBe("2026-11-01 08:00");
      expect(parseWhen("9am", early)!.at.toISOString()).toBe("2026-11-01T14:00:00.000Z");
    });

    it("next week and weekend from before the change", () => {
      const fri = L("2026-10-30 10:00");
      expect(parseWhen("next week", fri)!.at.toISOString()).toBe("2026-11-02T13:00:00.000Z");
      expect(parseWhen("weekend", fri)!.at.toISOString()).toBe("2026-10-31T13:00:00.000Z"); // Sat 09:00 EDT
      expect(parseWhen("next weekend", fri)!.at.toISOString()).toBe("2026-11-07T14:00:00.000Z"); // Sat 09:00 EST
    });
  });

  it("every preset and common input is a future instant at every half hour across both changes", () => {
    const inputs = ["2h", "1d", "24h", "tomorrow", "tomorrow 2:30am", "later today", "next week", "weekend", "mon 9am", "9am", "2:30am", "1:30am", "tonight", "this evening", "1w"];
    for (const [from, to] of [["2026-03-07 00:00", "2026-03-09 12:00"], ["2026-10-31 00:00", "2026-11-02 12:00"]]) {
      for (let t = L(from).getTime(); t <= L(to).getTime(); t += 30 * 60_000) {
        const now = new Date(t);
        for (const input of inputs) {
          const r = parseWhen(input, now);
          if (r) {
            expect(r.at.getTime(), `${input} @ ${now.toISOString()}`).toBeGreaterThan(t);
            expect(r.at.getSeconds()).toBe(0);
          }
        }
        for (const p of presets(now)) expect(p.at.getTime(), `${p.id} @ ${now.toISOString()}`).toBeGreaterThan(t);
      }
    }
  }, 30_000);
});

// ---- presets ---------------------------------------------------------------

describe("presets", () => {
  inZone("Asia/Kathmandu");

  const summary = (nowStr: string, opts?: Parameters<typeof presets>[1]) =>
    presets(L(nowStr), opts).map((p) => `${p.id} ${S(p.at)} ${p.label}`);

  it("Tuesday mid-morning: every preset", () => {
    expect(summary("2026-12-01 10:00")).toEqual([
      "later-today 2026-12-01 13:00 Today 1:00 PM",
      "this-evening 2026-12-01 18:00 Today 6:00 PM",
      "tomorrow 2026-12-02 08:00 Tomorrow 8:00 AM",
      "weekend 2026-12-05 09:00 Sat 9:00 AM",
      "next-week 2026-12-07 08:00 Mon 8:00 AM",
    ]);
  });

  it("carries a row title for the picker", () => {
    expect(presets(L("2026-12-01 10:00")).map((p) => p.name)).toEqual([
      "Later today",
      "This evening",
      "Tomorrow",
      "This weekend",
      "Next week",
    ]);
  });

  it("mid-afternoon: later today is this evening (18:00 is sooner), so this evening is not repeated", () => {
    expect(presets(L("2026-12-01 15:10")).map((p) => p.id)).toEqual(["later-today", "tomorrow", "weekend", "next-week"]);
  });

  it("evening: no later today, no this evening", () => {
    expect(presets(L("2026-12-01 19:00")).map((p) => p.id)).toEqual(["tomorrow", "weekend", "next-week"]);
  });

  it("later today and this evening on the same instant are not repeated", () => {
    // 14:31 + 3h rounds to 18:00, which is also "this evening".
    expect(presets(L("2026-12-01 14:31")).map((p) => p.id)).toEqual(["later-today", "tomorrow", "weekend", "next-week"]);
  });

  it("weekend: today before 09:00 on the weekend day, otherwise the next one", () => {
    expect(summary("2026-12-05 08:00")).toContain("weekend 2026-12-05 09:00 Today 9:00 AM");
    expect(summary("2026-12-05 10:00")).toContain("weekend 2026-12-12 09:00 Sat, Dec 12, 9:00 AM");
    expect(summary("2026-12-06 10:00")).toContain("weekend 2026-12-12 09:00 Sat 9:00 AM");
  });

  it("next week is dropped when it is the same instant as tomorrow (Sunday)", () => {
    const ids = presets(L("2026-12-06 10:00")).map((p) => p.id);
    expect(ids).toContain("tomorrow");
    expect(ids).not.toContain("next-week");
    expect(summary("2026-12-07 10:00")).toContain("next-week 2026-12-14 08:00 Mon, Dec 14, 8:00 AM");
  });

  it("year rollover", () => {
    expect(summary("2026-12-31 10:00")).toEqual([
      "later-today 2026-12-31 13:00 Today 1:00 PM",
      "this-evening 2026-12-31 18:00 Today 6:00 PM",
      "tomorrow 2027-01-01 08:00 Tomorrow 8:00 AM",
      "weekend 2027-01-02 09:00 Sat 9:00 AM",
      "next-week 2027-01-04 08:00 Mon 8:00 AM",
    ]);
  });

  it("honours options", () => {
    const o = { morning: "07:00", evening: "19:00", weekendDay: 0, weekendTime: "10:00", weekStart: 0 };
    expect(summary("2026-12-01 10:00", o)).toEqual([
      "later-today 2026-12-01 13:00 Today 1:00 PM",
      "this-evening 2026-12-01 19:00 Today 7:00 PM",
      "tomorrow 2026-12-02 07:00 Tomorrow 7:00 AM",
      "weekend 2026-12-06 10:00 Sun 10:00 AM",
      "next-week 2026-12-06 07:00 Sun 7:00 AM",
    ]);
  });

  it("include selects and orders", () => {
    const ids: PresetId[] = ["next-week", "tomorrow"];
    expect(presets(L("2026-12-01 10:00"), { include: ids }).map((p) => p.id)).toEqual(["next-week", "tomorrow"]);
    expect(presets(L("2026-12-01 10:00"), { include: ["bogus" as PresetId, "tomorrow"] }).map((p) => p.id)).toEqual(["tomorrow"]);
  });

  it("returns nothing for an invalid now", () => {
    expect(presets(new Date(NaN))).toEqual([]);
  });

  it("every preset, every hour for two weeks: strictly future, unique, sane, and its label parses back", () => {
    const start = L("2026-12-01 00:00").getTime();
    for (let h = 0; h < 24 * 14; h++) {
      const now = new Date(start + h * 3_600_000 + 7 * 60_000 + 13_000);
      const ps = presets(now);
      expect(ps.length).toBeGreaterThanOrEqual(2); // tomorrow and weekend always survive
      const seen = new Set<number>();
      for (const p of ps) {
        expect(p.at.getTime(), `${p.id} @ ${now.toISOString()}`).toBeGreaterThan(now.getTime());
        expect(seen.has(p.at.getTime())).toBe(false);
        seen.add(p.at.getTime());
        expect(p.at.getSeconds()).toBe(0);
        const back = parseWhen(p.label, now);
        expect(back?.at.getTime(), `${p.label} @ ${now.toISOString()}`).toBe(p.at.getTime());
      }
    }
  });
});

describe("all presets exist at the default clock for each weekday", () => {
  inZone("America/New_York");
  it("covers Monday to Sunday at 09:00", () => {
    for (let day = 7; day <= 13; day++) {
      const ids = presets(L(`2026-12-${pad(day)} 09:00`)).map((p) => p.id);
      expect(ids).toContain("later-today");
      expect(ids).toContain("this-evening");
      expect(ids).toContain("tomorrow");
      expect(ids).toContain("weekend");
    }
  });
});

// The owner's typed times in the When picker (digits type into the field; see WhenPicker.tsx).
describe("typed times from the picker field", () => {
  const now = L("2026-12-03 10:00"); // Thursday
  it.each([
    ["2w", "2026-12-17 10:00"],
    ["2 weeks", "2026-12-17 10:00"],
    ["2W", "2026-12-17 10:00"],
    ["3d", "2026-12-06 10:00"],
    ["tomorrow 9am", "2026-12-04 09:00"],
    ["next fri", "2026-12-04 08:00"], // "next <day>" is the first one after today (grammar above)
    ["in 2 hours", "2026-12-03 12:00"],
  ])("%s", (input, want) => {
    expect(at(input, now)).toBe(want);
  });
  it("a bare digit is the next time in working hours (0.2.11)", () => {
    expect(at("1", now)).toBe("2026-12-03 13:00");
    expect(at("3", now)).toBe("2026-12-03 15:00");
    expect(at("9", now)).toBe("2026-12-04 09:00");
    expect(at("25", now)).toBeNull();
  });
});
