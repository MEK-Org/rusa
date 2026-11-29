import { afterEach, describe, expect, it, vi } from "vitest";
import { SLOW_SYNC_STEP_MS, timeSyncStep } from "./sync-step-timing.js";

/** Make the timed step appear to take `elapsed` ms. */
function stepTakes(elapsed: number): void {
  let calls = 0;
  vi.spyOn(performance, "now").mockImplementation(() => (calls++ === 0 ? 1_000 : 1_000 + elapsed));
}

describe("timeSyncStep (#1364)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("returns the step's value and logs nothing below the threshold", () => {
    stepTakes(SLOW_SYNC_STEP_MS - 1);
    const warn = vi.fn();
    expect(timeSyncStep({ warn }, "focus_entry_counts", { actorId: "a1" }, () => 42)).toBe(42);
    expect(warn).not.toHaveBeenCalled();
  });

  it("names a step that held the loop at or past the threshold", () => {
    stepTakes(13_489);
    const warn = vi.fn();
    timeSyncStep({ warn }, "inbox_select_commit", { actorId: "a1" }, () => "done");
    expect(warn).toHaveBeenCalledExactlyOnceWith("slow_sync_step", {
      step: "inbox_select_commit",
      elapsedMs: 13_489,
      actorId: "a1",
    });
  });

  it("still names a slow step that throws, and rethrows its error", () => {
    stepTakes(SLOW_SYNC_STEP_MS);
    const warn = vi.fn();
    expect(() =>
      timeSyncStep({ warn }, "inbox_focus_resolve", {}, () => {
        throw new Error("busy");
      })
    ).toThrow("busy");
    expect(warn).toHaveBeenCalledExactlyOnceWith("slow_sync_step", {
      step: "inbox_focus_resolve",
      elapsedMs: SLOW_SYNC_STEP_MS,
    });
  });

  it("keeps the measured step and time when the caller's fields name them too", () => {
    stepTakes(SLOW_SYNC_STEP_MS + 5);
    const warn = vi.fn();
    timeSyncStep({ warn }, "inbox_focus_record", { step: "other", elapsedMs: 0 }, () => undefined);
    expect(warn).toHaveBeenCalledExactlyOnceWith("slow_sync_step", {
      step: "inbox_focus_record",
      elapsedMs: SLOW_SYNC_STEP_MS + 5,
    });
  });
});
