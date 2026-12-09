import { describe, expect, it } from "vitest";
import { GracefulShutdown } from "./graceful-shutdown.js";

describe("GracefulShutdown", () => {
  it("starts not-shutting-down (a fresh process boots clear)", () => {
    expect(new GracefulShutdown().isShuttingDown()).toBe(false);
  });

  it("request() engages the brake and records the reason; idempotent", () => {
    const g = new GracefulShutdown();
    g.request("redeploy");
    expect(g.isShuttingDown()).toBe(true);
    expect(g.reason()).toBe("redeploy");
    g.request("redeploy again");
    expect(g.isShuttingDown()).toBe(true);
  });

  it("cancel() lifts the brake and clears the reason (dry-run hand-back)", () => {
    const g = new GracefulShutdown();
    g.request("dry-run");
    g.cancel();
    expect(g.isShuttingDown()).toBe(false);
    expect(g.reason()).toBe("");
    g.cancel(); // idempotent
    expect(g.isShuttingDown()).toBe(false);
  });

  it("notifies onRequest and onCancel listeners and supports unsubscribe", () => {
    const g = new GracefulShutdown();
    const events: string[] = [];
    const offReq = g.onRequest(() => events.push(`req:${g.isShuttingDown()}`));
    const offCancel = g.onCancel(() => events.push(`cancel:${g.isShuttingDown()}`));

    g.request("maintenance");
    g.cancel();
    offReq();
    offCancel();
    g.request("again");
    g.cancel();

    expect(events).toEqual(["req:true", "cancel:false"]);
  });
});
