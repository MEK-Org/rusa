import Database from "better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "../db/migrations/runner.js";
import {
  type ActorRunModelConfig,
  createActorRunModelConfig,
} from "../db/repositories/actor-run-model-config.js";
import { ActorRunRepository } from "../db/repositories/actor-run-repository.js";
import type { RunResult } from "../providers/types.js";
import {
  createRunAccounting,
  type RunAccounting,
  runAccountingListener,
} from "./run-accounting.js";

const RESULT: RunResult = { success: true, output: "done", exitCode: 0 };
const CODEX_LAUNCH: ActorRunModelConfig = createActorRunModelConfig({
  provider: "codex",
  model: "gpt-5.6-sol",
  effort: "high",
});
const CLAUDE_LAUNCH: ActorRunModelConfig = createActorRunModelConfig({
  provider: "claude",
  model: "claude-sonnet-5",
  effort: "medium",
});

describe("createRunAccounting", () => {
  let db: Database.Database;
  let runs: ActorRunRepository;
  let accounting: RunAccounting;

  beforeEach(() => {
    db = new Database(":memory:");
    runMigrations(db);
    runs = new ActorRunRepository(db);
    accounting = createRunAccounting(() => runs);
  });

  it("opens and closes one run per actor", () => {
    const runId = "run-a";
    accounting.begin("actor-a", runId, CODEX_LAUNCH);
    expect(accounting.activeRunId("actor-a")).toBe(runId);

    accounting.complete("actor-a", runId, RESULT);
    expect(accounting.activeRunId("actor-a")).toBeUndefined();
    expect(runs.getById(runId)).toMatchObject({
      outcome: "completed",
      success: true,
      modelConfig: CODEX_LAUNCH,
    });
  });

  it("refuses to open a second run for an actor that already has one", () => {
    accounting.begin("actor-a", "run-a", CODEX_LAUNCH);
    expect(() => accounting.begin("actor-a", "run-b", CODEX_LAUNCH)).toThrow(
      /already has an active durable run/
    );
  });

  it("refuses to close a run that was never opened", () => {
    expect(() => accounting.complete("actor-a", "run-a", RESULT)).toThrow(/no active durable run/);
  });

  it("closes a run once — a second completion finds nothing to close", () => {
    accounting.begin("actor-a", "run-a", CODEX_LAUNCH);
    accounting.complete("actor-a", "run-a", RESULT);
    expect(() => accounting.complete("actor-a", "run-a", RESULT)).toThrow(/no active durable run/);
  });

  it("keeps the claim when the durable write fails, so the close can be retried", () => {
    let failWrite = false;
    const guard = () => {
      if (failWrite) throw new Error("database is locked");
    };
    // Only the three methods the ledger actually calls; everything else is
    // read straight off the real repository the assertions below inspect.
    const flakyRuns = {
      start: (opts: Parameters<ActorRunRepository["start"]>[0]) => runs.start(opts),
      complete: (...args: Parameters<ActorRunRepository["complete"]>) => {
        guard();
        runs.complete(...args);
      },
      abandon: (...args: Parameters<ActorRunRepository["abandon"]>) => {
        guard();
        runs.abandon(...args);
      },
    } as unknown as ActorRunRepository;
    const flaky = createRunAccounting(() => flakyRuns);

    const runId = "run-a";
    flaky.begin("actor-a", runId, CODEX_LAUNCH);
    failWrite = true;
    expect(() => flaky.complete("actor-a", runId, RESULT)).toThrow(/database is locked/);

    // The row is still open, so the claim has to still name it: dropping the
    // claim first would strand an open run with nothing left in memory able to
    // close it, and would let a second run start over the top of it.
    expect(runs.getById(runId)).toMatchObject({ outcome: null });
    expect(flaky.activeRunId("actor-a")).toBe(runId);
    expect(() => flaky.begin("actor-a", "run-b", CODEX_LAUNCH)).toThrow(
      /already has an active durable run/
    );

    failWrite = false;
    flaky.complete("actor-a", runId, RESULT);
    expect(runs.getById(runId)).toMatchObject({ outcome: "completed", success: true });
  });

  it("keeps the claim when an abandon write fails", () => {
    let failWrite = false;
    const flakyRuns = {
      start: (opts: Parameters<ActorRunRepository["start"]>[0]) => runs.start(opts),
      abandon: (...args: Parameters<ActorRunRepository["abandon"]>) => {
        if (failWrite) throw new Error("database is locked");
        runs.abandon(...args);
      },
    } as unknown as ActorRunRepository;
    const flaky = createRunAccounting(() => flakyRuns);

    const runId = "run-a";
    flaky.begin("actor-a", runId, CODEX_LAUNCH);
    failWrite = true;
    expect(() => flaky.abandon("actor-a", runId, "coalesced")).toThrow(/database is locked/);
    expect(flaky.activeRunId("actor-a")).toBe(runId);

    failWrite = false;
    flaky.abandon("actor-a", runId, "coalesced");
    expect(runs.getById(runId)).toMatchObject({ outcome: "abandoned" });
  });

  it("abandons an open run and reports none when there is nothing open", () => {
    const runId = "run-a";
    accounting.begin("actor-a", runId, CODEX_LAUNCH);
    expect(accounting.abandon("actor-a", runId, "coalesced")).toBe(runId);
    expect(runs.getById(runId)).toMatchObject({ outcome: "abandoned", abandonReason: "coalesced" });
    expect(accounting.abandon("actor-a", runId, "coalesced")).toBeNull();
  });

  it("keeps each actor's run separate", () => {
    const a = "run-a";
    const b = "run-b";
    accounting.begin("actor-a", a, CODEX_LAUNCH);
    accounting.begin("actor-b", b, CLAUDE_LAUNCH);
    expect(a).not.toBe(b);

    accounting.complete("actor-a", a, RESULT);
    expect(accounting.activeRunId("actor-b")).toBe(b);
  });
});

describe("runAccountingListener", () => {
  let db: Database.Database;
  let runs: ActorRunRepository;
  let accounting: RunAccounting;
  const FAILED: RunResult = { success: false, output: "model pool exhausted", exitCode: 1 };
  const start = (runId: string) => ({
    actorId: "actor-a",
    runId,
    responsive: true,
    mode: "ordinary" as const,
    selected: { provider: "codex", model: "gpt-5.6-sol", effort: "high" as const },
  });
  const ended = (runId: string, result: RunResult) => ({
    actorId: "actor-a",
    runId,
    terminal: { kind: "result" as const, result },
  });

  beforeEach(() => {
    db = new Database(":memory:");
    runMigrations(db);
    runs = new ActorRunRepository(db);
    accounting = createRunAccounting(() => runs);
  });

  it("opens nothing and closes nothing for a result whose run never started (#1382)", async () => {
    const listener = runAccountingListener(accounting, "actor-a");
    // Admission refused the start: the run ends with a failed result and no onStart.
    await listener.onEnd?.(ended("refused", FAILED));
    expect(runs.getById("refused")).toBeNull();
    expect(accounting.activeRunId("actor-a")).toBeUndefined();

    // The next run that does start is accounted normally.
    await listener.onStart?.(start("run-b"));
    await listener.onEnd?.(ended("run-b", RESULT));
    expect(runs.getById("run-b")).toMatchObject({ outcome: "completed", success: true });
  });

  it("still surfaces a mismatch while a started run is open", async () => {
    const listener = runAccountingListener(accounting, "actor-a");
    await listener.onStart?.(start("run-a"));
    expect(() => listener.onEnd?.(ended("run-b", FAILED))).toThrow(
      /has active durable run run-a, not run-b/
    );
    await listener.onEnd?.(ended("run-a", RESULT));
    expect(runs.getById("run-a")).toMatchObject({ outcome: "completed" });
  });

  it("still surfaces the result of a started run whose opening write failed", async () => {
    const listener = runAccountingListener(accounting, "actor-a");
    const start_ = runs.start.bind(runs);
    runs.start = () => {
      throw new Error("disk full");
    };
    expect(() => listener.onStart?.(start("run-a"))).toThrow(/disk full/);
    runs.start = start_;
    // No claim is open, but the run did start, so its result is not skipped.
    expect(() => listener.onEnd?.(ended("run-a", RESULT))).toThrow(
      /actor has no active durable run: actor-a/
    );
  });

  it("still throws on a duplicate onEnd for a started run or an unstarted success result", async () => {
    const listener = runAccountingListener(accounting, "actor-a");
    expect(() => listener.onEnd?.(ended("ghost", RESULT))).toThrow(
      /actor has no active durable run: actor-a/
    );

    await listener.onStart?.(start("run-a"));
    await listener.onEnd?.(ended("run-a", RESULT));
    expect(() => listener.onEnd?.(ended("run-a", FAILED))).toThrow(
      /actor has no active durable run: actor-a/
    );
  });
});
