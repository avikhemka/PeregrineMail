import { describe, expect, it } from "vitest";
import { featureLabel, requestsLabel, spendWindows, totalTitle, usd } from "./spend";

describe("Settings → AI → Spend", () => {
  it("formats dollars compactly", () => {
    expect(usd(0)).toBe("$0");
    expect(usd(0.004)).toBe("<$0.01");
    expect(usd(0.42)).toBe("$0.42");
    expect(usd(12.3)).toBe("$12.30");
    expect(usd(1204.4)).toBe("$1,204");
    expect(usd(Number.NaN)).toBe("$0");
  });

  it("windows start at local midnight and the 1st of the month", () => {
    const now = new Date(2026, 11, 15, 17, 30);
    const w = spendWindows(now);
    expect(new Date(w.dayStart * 1000)).toEqual(new Date(2026, 11, 15));
    expect(new Date(w.monthStart * 1000)).toEqual(new Date(2026, 11, 1));
  });

  it("labels features and totals", () => {
    expect(featureLabel("auto-summary")).toBe("Automatic summaries");
    expect(featureLabel("ask")).toBe("Ask your inbox");
    expect(featureLabel("new-thing")).toBe("new-thing");
    expect(requestsLabel(1)).toBe("1 request");
    expect(totalTitle({ costUsd: 1, estimatedUsd: 0.5, requests: 3, tokens: 1200, unpriced: 1 })).toBe(
      "3 requests · 1,200 tokens · $0.50 estimated at list price · 1 with no known price",
    );
  });
});
