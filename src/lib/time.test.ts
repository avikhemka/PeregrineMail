import { describe, expect, it } from "vitest";
import { formatBytes, formatRelative, msUntilMidnight } from "./time";

const sec = (d: Date) => Math.floor(d.getTime() / 1000);
// Local-time constructors keep these tests timezone-independent.
const now = new Date(2026, 10, 18, 15, 30, 0); // Wed 18 Nov 2026, 15:30

describe("formatRelative", () => {
  it("says now for the last minute (and small clock skew)", () => {
    expect(formatRelative(sec(now) - 20, now, "en-US")).toBe("now");
    expect(formatRelative(sec(now) + 20, now, "en-US")).toBe("now");
  });

  it("shows clock time for today", () => {
    expect(formatRelative(sec(new Date(2026, 10, 18, 9, 41)), now, "en-US")).toBe("9:41 AM");
    expect(formatRelative(sec(new Date(2026, 10, 18, 0, 0, 5)), now, "en-US")).toBe("12:00 AM");
  });

  it("says Yesterday for the previous calendar day", () => {
    expect(formatRelative(sec(new Date(2026, 10, 17, 23, 59)), now, "en-US")).toBe("Yesterday");
    expect(formatRelative(sec(new Date(2026, 10, 17, 0, 1)), now, "en-US")).toBe("Yesterday");
  });

  it("uses the weekday within the last week", () => {
    expect(formatRelative(sec(new Date(2026, 10, 16, 12)), now, "en-US")).toBe("Mon");
    expect(formatRelative(sec(new Date(2026, 10, 12, 8)), now, "en-US")).toBe("Thu");
  });

  it("uses month and day earlier this year", () => {
    expect(formatRelative(sec(new Date(2026, 10, 11, 8)), now, "en-US")).toBe("Nov 11");
    expect(formatRelative(sec(new Date(2026, 0, 2, 8)), now, "en-US")).toBe("Jan 2");
  });

  it("adds the year for older mail", () => {
    expect(formatRelative(sec(new Date(2025, 11, 31, 8)), now, "en-US")).toBe("Dec 31, 2025");
  });

  it("shows a date for future timestamps beyond skew", () => {
    expect(formatRelative(sec(new Date(2026, 10, 20, 8)), now, "en-US")).toBe("Nov 20");
  });

  it("computes time to midnight", () => {
    expect(msUntilMidnight(now)).toBe(8.5 * 3600 * 1000);
  });
});

describe("formatBytes", () => {
  it("scales units", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(20_480)).toBe("20 KB");
    expect(formatBytes(1_572_864)).toBe("1.5 MB");
    expect(formatBytes(52_428_800)).toBe("50 MB");
  });
});
