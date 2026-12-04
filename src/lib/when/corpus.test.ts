// Table-driven test of the full corpus (259 spec rows + 51 from the 0.2.11 review): every row must pass.
import { describe, expect, it } from "vitest";
import { isWhenOk, parseWhen } from "./index";
import { CORPUS } from "./corpus.data";

// The Mac's zone pinned too: a home zone that differs from it adds "… on this Mac" to previews.
const HOME = { homeZone: "Asia/Kathmandu", systemZone: "Asia/Kathmandu" };

describe("spec corpus (home Asia/Kathmandu)", () => {
  it("has 310 rows", () => expect(CORPUS.length).toBe(310));
  it.each(CORPUS.map((r) => [r.n, r.now, r.input, r] as const))("#%i %s %j", (_n, _now, input, row) => {
    let r = row;
    const res = parseWhen(input, new Date(r.nowMs), HOME);
    if (r.error) {
      expect(isWhenOk(res), `expected rejection, got ${isWhenOk(res) ? res.preview : ""}`).toBe(false);
      expect((res as { error: string }).error.length).toBeGreaterThan(0);
      return;
    }
    if (!isWhenOk(res)) throw new Error(`rejected: ${res.error}`);
    // The corpus table prints the year whenever it is not 2026; the preview prints it when it is
    // not the current year, so for the 2027 "now" (N3) the current year is dropped.
    const y = new Date(r.nowMs).getUTCFullYear();
    const fmt = (s: string | null | undefined) => (s ? s.replace(` ${y},`, ",") : s);
    r = { ...r, wall: fmt(r.wall) ?? undefined, home: fmt(r.home) };
    expect(new Date(res.at.getTime()).toISOString()).toBe(new Date(r.atMs!).toISOString());
    expect(res.at.getSeconds()).toBe(0);
    if (r.abbr) {
      expect(res.zone?.abbr).toBe(r.abbr);
      expect(res.zone?.wall).toBe(r.wall);
      expect(res.home).toBe(r.home);
    } else {
      expect(res.zone).toBeUndefined();
      expect(res.home).toBe(r.wall);
    }
    if (/flagged|typed [A-Z]+;|outside 07|month-first|next year|next leap/.test(r.note) || / = (India|US Central|Gulf)/.test(r.note)) {
      expect(res.flags.length, r.note).toBeGreaterThan(0);
    }
  });
});

describe("preview lines (spec B4)", () => {
  const N1 = new Date("2026-12-04T15:30:00+05:45");
  const N2 = new Date("2026-12-05T00:30:00+05:45");
  const p = (s: string, now = N1) => {
    const r = parseWhen(s, now, HOME);
    return isWhenOk(r) ? r.preview : `ERR ${r.error}`;
  };
  it.each([
    ["tom", "Sat 5 Dec, 09:00 · tomorrow"],
    ["tom morn sg time", "Sat 5 Dec, 09:00 SGT · 06:45 your time (Kathmandu)"],
    ["tom eve new york", "Sat 5 Dec, 18:00 EST · Sun 6 Dec, 04:45 your time (Kathmandu)"],
    ["2d3pmgmt", "Sun 6 Dec, 15:00 GMT · 20:45 your time (Kathmandu)"],
    ["later", "Fri 4 Dec, 18:00 · today"],
    ["tom 10 EDT", "Sat 5 Dec, 10:00 EST · 20:45 your time (Kathmandu)"],
    ["tom 10 npt", "Sat 5 Dec, 10:00 NPT · tomorrow"],
    ["next month", "Fri 1 Jan 2027, 09:00 · in 4 weeks"],
  ])("%s -> %s", (s, want) => expect(p(s)).toBe(want));

  it("explains rejections", () => {
    expect(p("td3p")).toBe("ERR 15:00 today has passed");
    expect(p("td 5pm sgt")).toBe("ERR 17:00 SGT today (14:45 here) has passed");
    expect(p("td 3")).toBe("ERR 03:00 and 15:00 today have passed");
    expect(p("fri 24 dec")).toBe("ERR 24 Dec 2026 is a Thursday");
    expect(p("3pm xyz")).toBe("ERR unknown word ‘xyz’");
    expect(p("3pm gmt sgt")).toBe("ERR two zones");
    expect(p("-2h")).toBe("ERR stray ‘-’");
    expect(p("tom @ 9 #1")).toBe("ERR unknown character ‘#’");
    expect(p("later sgt")).toBe("ERR ‘later’ takes no zone");
    expect(p("2h gmt")).toBe("ERR a duration in hours takes no zone");
    expect(p("tom 9 utc+15")).toBe("ERR offset out of range");
    expect(p("10000d")).toBe("ERR more than 5 years ahead");
    expect(p("9999999999h")).toBe("ERR more than 5 years ahead");
    expect(p("tom eve 9am")).toBe("ERR 09:00 is not in the evening");
    expect(p("2d +5:45")).toBe("ERR add a time for UTC+5:45");
    expect(p("td sgt")).toBe("ERR add a time");
    expect(p("sat the 6th")).toBe("ERR 6 Dec 2026 is a Sunday");
  });

  it("flags every guess", () => {
    const f = (s: string, now = N1) => {
      const r = parseWhen(s, now, HOME);
      return isWhenOk(r) ? r.flags.join(" | ") : r.error;
    };
    expect(f("tom 10 EDT")).toContain("typed EDT; New York is on EST that day");
    expect(f("tom 10 ist")).toContain("India");
    expect(f("tom 8 cst")).toContain("US Central");
    expect(f("tom 11 gst")).toContain("Gulf");
    expect(f("td 9")).toContain("outside 07:00–20:00");
    expect(f("12/24")).toContain("month first");
    expect(f("3 dec")).toContain("2027");
    expect(f("next sat")).toContain("first after today");
    expect(f("tom", N2)).toContain("for today, type td");
    const N3 = new Date("2027-03-12T15:30:00+05:45");
    expect(f("sun 2:30am et", N3)).toContain("does not exist");
    expect(f("7 nov 2027 1:30am et")).toContain("happens twice");
    expect(f("15th")).toBe("the 15th = Tue 15 Dec");
    expect(f("29/2")).toBe("next 29 Feb is in 2028");
    expect(f("4 dec 9")).toContain("outside 07:00–20:00");
  });

  it("an empty field is not an error to show", () => {
    expect(isWhenOk(parseWhen("   ", N1, HOME))).toBe(false);
  });
});

describe("home zone follows the option, not the system zone", () => {
  it("the same instant reads as tomorrow 09:00 in each home zone", () => {
    const now = new Date("2026-12-04T10:00:00Z");
    for (const z of ["Asia/Kathmandu", "America/New_York", "Europe/London", "Asia/Singapore"]) {
      const r = parseWhen("tom", now, { homeZone: z });
      expect(isWhenOk(r) && r.home.endsWith("09:00")).toBe(true);
    }
  });
});

describe("never throws, stays fast (review 0.2.11)", () => {
  const N1 = new Date("2026-12-04T15:30:00+05:45");
  it("random input returns a result or { error }", () => {
    const alphabet = "0123456789 :./-+apmhdwmotuesgtcnyzx@#,";
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    for (let n = 0; n < 5000; n++) {
      const len = 1 + Math.floor(rnd() * 30);
      let s = "";
      for (let i = 0; i < len; i++) s += alphabet[Math.floor(rnd() * alphabet.length)];
      const r = parseWhen(s, N1, HOME);
      expect(isWhenOk(r) || typeof (r as { error: string }).error === "string").toBe(true);
    }
    for (const big of ["9".repeat(30) + "h", "9".repeat(30) + "mo", "9".repeat(30) + "d", "1e400h", "9".repeat(78)]) {
      expect(isWhenOk(parseWhen(big, N1, HOME))).toBe(false);
    }
  });
  it("a long unsplittable letter run is refused in well under a frame", () => {
    for (const s of ["am".repeat(39) + "x", "ma".repeat(39) + "k", "9 " + "pm".repeat(38) + "q"]) {
      const t = performance.now();
      expect(isWhenOk(parseWhen(s, N1, HOME))).toBe(false);
      expect(performance.now() - t).toBeLessThan(16);
    }
  });
});

describe("options and other home zones (review 0.2.11)", () => {
  const N1 = new Date("2026-12-04T15:30:00+05:45");
  const flags = (s: string, now: Date, o: object) => {
    const r = parseWhen(s, now, o);
    return isWhenOk(r) ? r.flags.join(" | ") : `ERR ${r.error}`;
  };
  it("a bare hour with no day outside custom working hours is flagged", () => {
    const o = { ...HOME, workStart: "09:00", workEnd: "17:00" };
    expect(flags("6", N1, o)).toContain("18:00 is outside 09:00–17:00");
    expect(flags("8", N1, o)).toContain("20:00 is outside 09:00–17:00");
  });
  it("a home zone other than the Mac's is named in the preview, with the Mac's time", () => {
    const r = parseWhen("tom 9", N1, { homeZone: "America/New_York", systemZone: "Asia/Kathmandu" });
    expect(isWhenOk(r) && r.preview).toBe("Sat 5 Dec, 09:00 EST · tomorrow · 19:45 on this Mac");
    const late = parseWhen("tom 9pm", N1, { homeZone: "America/New_York", systemZone: "Asia/Kathmandu" });
    expect(isWhenOk(late) && late.preview).toBe("Sat 5 Dec, 21:00 EST · tomorrow · Sun 6 Dec, 07:45 on this Mac");
  });
  it("a calendar duration landing in a DST gap or overlap at home is flagged", () => {
    const ny = { homeZone: "America/New_York" };
    expect(flags("1d", new Date("2027-03-13T02:30:00-05:00"), ny)).toContain("does not exist");
    expect(flags("1d", new Date("2027-11-06T01:30:00-04:00"), ny)).toContain("happens twice");
  });
});
