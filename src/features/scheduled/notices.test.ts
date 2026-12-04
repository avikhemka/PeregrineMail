import { describe, expect, it } from "vitest";
import { noticeToast, quitWarningText } from "./notices";

describe("send notices (R6, R7, R10, R13)", () => {
  const base = { outboxId: "o1", accountId: "a", subject: "Budget" };
  it("says what each one means; failures are left to the attention notice", () => {
    expect(noticeToast({ ...base, kind: "waiting-engine" })?.text).toBe("Waiting to send — mail engine is restarting");
    expect(noticeToast({ ...base, kind: "still-sending" })?.text).toBe("Still sending…");
    expect(noticeToast({ ...base, kind: "remind-skipped", at: 1 })?.text).toBe("Reminder not set");
    expect(noticeToast({ ...base, kind: "remind-failed", detail: "x" })).toMatchObject({ text: "Reminder not set", tone: "danger" });
    expect(noticeToast({ ...base, kind: "failed", detail: "550" })).toBeNull();
    expect(noticeToast({ ...base, kind: "stuck-unknown" })).toBeNull();
  });
  it("quit warning", () => {
    expect(quitWarningText(2)).toBe("2 scheduled sends will wait until Peregrine is open again.");
    expect(quitWarningText(1)).toBe("1 scheduled send will wait until Peregrine is open again.");
  });
});
