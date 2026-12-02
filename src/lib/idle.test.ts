// Shared idle gate: background work waits for quiet input, and re-waits when a key lands
// while it was waiting.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INPUT_QUIET_MS, noteInput, resetInput, whenIdle } from "./idle";

beforeEach(() => {
  resetInput();
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe("whenIdle", () => {
  it("runs soon when no input came", async () => {
    const fn = vi.fn();
    whenIdle(fn);
    await vi.advanceTimersByTimeAsync(1);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("waits until input has been quiet, and keeps waiting while keys come", async () => {
    const fn = vi.fn();
    noteInput();
    whenIdle(fn);
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(INPUT_QUIET_MS - 50);
      noteInput();
    }
    expect(fn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(INPUT_QUIET_MS + 1);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("can be cancelled", async () => {
    const fn = vi.fn();
    noteInput();
    const cancel = whenIdle(fn);
    cancel();
    await vi.runAllTimersAsync();
    expect(fn).not.toHaveBeenCalled();
  });
});
