// Table-driven test of the full spec corpus (259 rows): every row must pass.
import { describe, expect, it } from "vitest";
import { isWhenOk, parseWhen } from "./index";
import { CORPUS } from "./corpus.data";

const HOME = { homeZone: "Asia/Kathmandu" };

describe("spec corpus (home Asia/Kathmandu)", () => {
  it("has 259 rows", () => expect(CORPUS.length).toBe(259));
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
