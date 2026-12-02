import { describe, expect, it } from "vitest";
import { headerStatus, offlineStatus, percent } from "./syncStatus";

const TEXT = { syncing: "Syncing", idle: "Up to date", offline: "Offline" };
const bodies = (have: number, want: number) => ({ have, want, fraction: Math.floor((have / want) * 100) / 100 });

describe("sync status: header sync apart from the offline body download", () => {
  it("reads Up to date once headers are current, whatever the body backlog", () => {
    // The owner's report: headers 100% for hours while All Mail bodies downloaded.
    expect(headerStatus("idle", null, TEXT)).toBe("Up to date");
    expect(offlineStatus("idle", bodies(16_954, 30_824))).toBe("Downloading for offline · 55%");
  });

  it("shows header progress only while syncing and below 100%", () => {
    expect(headerStatus("syncing", { fraction: 0.426 }, TEXT)).toBe("Syncing · 42%");
    expect(headerStatus("syncing", { fraction: 1 }, TEXT)).toBe("Syncing");
    expect(headerStatus("syncing", null, TEXT)).toBe("Syncing");
    expect(headerStatus("idle", { fraction: 0.5 }, TEXT)).toBe("Up to date");
    expect(headerStatus("needs-auth", null, TEXT)).toBe("needs-auth");
  });

  it("hides the download line when done, absent, or the account is not syncing", () => {
    expect(offlineStatus("idle", null)).toBeNull();
    expect(offlineStatus("idle", undefined)).toBeNull();
    expect(offlineStatus("idle", bodies(10, 10))).toBeNull();
    expect(offlineStatus("idle", { have: 0, want: 0, fraction: 1 })).toBeNull();
    expect(offlineStatus("offline", bodies(1, 10))).toBeNull();
    expect(offlineStatus("error", bodies(1, 10))).toBeNull();
    expect(offlineStatus("stopped", bodies(1, 10))).toBeNull();
    expect(offlineStatus("syncing", bodies(1, 10))).toBe("Downloading for offline · 10%");
  });

  it("floors percentages (99.6% is not 100%)", () => {
    expect(percent(0.996)).toBe(99);
    expect(percent(0.57)).toBe(57);
    expect(percent(Math.fround(0.57))).toBe(57); // f32 from the core
    expect(percent(Math.fround(0.29))).toBe(29);
    expect(percent(1)).toBe(100);
    expect(percent(-1)).toBe(0);
  });
});
