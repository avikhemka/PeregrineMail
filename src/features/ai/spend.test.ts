import { describe, expect, it, vi } from "vitest";
import { CONFIRM_MS, amountLabel, confirmGuard, featureLabel, requestsLabel, spendNote, spendWindows, subLabel, totalTitle, usd } from "./spend";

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
    expect(featureLabel("style")).toBe("Writing style");
    // Every kind the backend logs (spend.rs KIND_*) has a label; Translate (⇧T) is "Translation".
    expect(featureLabel("translate")).toBe("Translation");
    for (const k of ["draft", "edit", "summarize", "ask", "style", "translate", "auto-summary", "auto-category"]) expect(featureLabel(k)).not.toBe(k);
    expect(requestsLabel(1)).toBe("1 request");
    expect(totalTitle({ costUsd: 1, estimatedUsd: 0.5, requests: 3, tokens: 1200, unpriced: 1 })).toBe(
      "3 requests · 1,200 tokens · $0.50 estimated at list price · 1 with no known price",
    );
  });

  it("never shows unpriced spend as $0", () => {
    expect(amountLabel({ costUsd: 0, requests: 50, unpriced: 50 })).toBe("—");
    expect(amountLabel({ costUsd: 0, requests: 0, unpriced: 0 })).toBe("$0");
    expect(amountLabel({ costUsd: 1.2, requests: 5, unpriced: 2 })).toBe("$1.20");
    expect(amountLabel({ costUsd: 1.2, requests: 5 })).toBe("$1.20");
    expect(subLabel({ requests: 50, unpriced: 50 })).toBe("50 requests · 50 unpriced");
    expect(subLabel({ requests: 3, unpriced: 0 })).toBe("3 requests");
  });

  it("words the note by what is in the log, not by provider", () => {
    const t = { costUsd: 1, estimatedUsd: 0, requests: 3, tokens: 10, unpriced: 0 };
    expect(spendNote(t)).toBe("");
    expect(spendNote({ ...t, estimatedUsd: 0.2 })).toBe("≈ amounts are estimated from token usage at list price; the rest is what the provider reported.");
    expect(spendNote({ ...t, unpriced: 2 })).toBe("2 requests used a model with no known price: counted, but not in the dollar amounts.");
    expect(spendNote({ ...t, estimatedUsd: 0.2, unpriced: 1 })).toMatch(/^≈ .* 1 request used a model/);
  });

  it("Clear history disarms on its own, so a later single click never deletes", () => {
    vi.useFakeTimers();
    try {
      const states: boolean[] = [];
      const g = confirmGuard((a) => states.push(a));
      expect(g.press()).toBe(false); // arm
      vi.advanceTimersByTime(CONFIRM_MS + 1);
      expect(g.armed).toBe(false);
      expect(g.press()).toBe(false); // a click much later only arms again
      expect(g.press()).toBe(true); // the second click in time confirms
      expect(g.armed).toBe(false);
      g.press();
      g.disarm(); // Escape or a click elsewhere
      expect(g.press()).toBe(false);
      expect(states).toEqual([true, false, true, false, true, false, true]);
    } finally {
      vi.useRealTimers();
    }
  });
});
