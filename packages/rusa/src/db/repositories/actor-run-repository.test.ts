import Database from "better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";
import { projectActorRunLaunchConfig } from "../../actor/run-accounting.js";
import type { ProviderConfig } from "../../config/types.js";
import { AntigravityProvider } from "../../providers/antigravity.js";
import { ClaudeProvider } from "../../providers/claude.js";
import { CodexProvider } from "../../providers/codex.js";
import { CopilotProvider } from "../../providers/copilot.js";
import { KimiProvider } from "../../providers/kimi.js";
import type { CodingProvider } from "../../providers/types.js";
import { runMigrations } from "../migrations/runner.js";
import { createActorRunModelConfig } from "./actor-run-model-config.js";
import { ACTOR_RUN_OUTPUT_MAX_CHARS, ActorRunRepository } from "./actor-run-repository.js";

function launch(provider: string, model: string, effort?: string) {
  return createActorRunModelConfig({
    provider,
    model,
    ...(effort === undefined ? {} : { effort }),
  });
}

describe("ActorRunRepository", () => {
  let db: Database.Database;
  let runs: ActorRunRepository;

  beforeEach(() => {
    db = new Database(":memory:");
    runMigrations(db);
    runs = new ActorRunRepository(db);
  });

  const deliver = (id: string, deliveredAt: string, actorId = "actor-a") => {
    db.prepare(
      `INSERT INTO actor_inbox_entries (id, actor_id, source, delivered_at, payload_json)
       VALUES (?, ?, 'mesh:peer', ?, '{"type":"mesh.message"}')`
    ).run(id, actorId, deliveredAt);
  };

  it("owns a run from start through yield and completion", () => {
    const id = runs.start({
      id: "run-1",
      actorId: "actor-a",
      startedAt: "2026-08-30T00:00:01.000Z",
      modelConfig: launch("codex", "gpt-5.5", "high"),
    });
    runs.recordYield(id, "complete", "shipped", "2026-08-30T00:00:02.000Z");
    runs.complete(id, {
      endedAt: "2026-08-30T00:00:03.000Z",
      success: true,
      exitCode: 0,
      output: "final output",
    });

    expect(runs.getById(id)).toMatchObject({
      outcome: "completed",
      success: true,
      output: "final output",
      yieldStatus: "complete",
      yieldNote: "shipped",
      modelConfig: { version: 1, provider: "codex", model: "gpt-5.5", effort: "high" },
    });
  });

  it("records the launch model and effort at start, not completion, so it survives failure", () => {
    const id = runs.start({
      id: "run-failed",
      actorId: "actor-a",
      modelConfig: launch("claude", "claude-opus-5", "max"),
    });
    runs.complete(id, { success: false, exitCode: 1, output: "boom" });

    expect(runs.getById(id)).toMatchObject({
      outcome: "completed",
      success: false,
      modelConfig: { version: 1, provider: "claude", model: "claude-opus-5", effort: "max" },
    });
  });

  it("lists only completed runs with valid durable inbox focus for activity correlation", () => {
    const selected = runs.start({
      id: "selected-run",
      actorId: "actor-a",
      startedAt: "2026-08-30T00:00:01.000Z",
      modelConfig: launch("codex", "gpt-5.5", "high"),
    });
    db.prepare(`UPDATE actor_runs SET focus_entry_ids_json = ? WHERE id = ?`).run(
      JSON.stringify(["entry-1", "entry-2"]),
      selected
    );
    runs.complete(selected, {
      endedAt: "2026-08-30T00:00:03.000Z",
      success: true,
      exitCode: 0,
      output: "done",
    });

    const invalid = runs.start({
      id: "invalid-focus-run",
      actorId: "actor-b",
      startedAt: "2026-08-30T00:00:04.000Z",
      modelConfig: launch("codex", "gpt-5.5"),
    });
    db.prepare(`UPDATE actor_runs SET focus_entry_ids_json = ? WHERE id = ?`).run(
      JSON.stringify({ not: "an array" }),
      invalid
    );
    runs.complete(invalid, {
      endedAt: "2026-08-30T00:00:05.000Z",
      success: true,
      exitCode: 0,
      output: "done",
    });

    expect(runs.listRecentCompletedFocuses(10)).toEqual([
      {
        actorId: "actor-a",
        startedAt: "2026-08-30T00:00:01.000Z",
        endedAt: "2026-08-30T00:00:03.000Z",
        entryIds: ["entry-1", "entry-2"],
        primaryObligationId: null,
      },
    ]);
  });

  it("breaks completed focus ties on the run id, not on insertion order", () => {
    const endedAt = "2026-08-30T00:00:03.000Z";
    for (const id of ["tied-a", "tied-b"]) {
      runs.start({ id, actorId: "actor-a", modelConfig: launch("codex", "gpt-5.5") });
      db.prepare(`UPDATE actor_runs SET focus_entry_ids_json = ? WHERE id = ?`).run(
        JSON.stringify([id]),
        id
      );
      runs.complete(id, { endedAt, success: true, exitCode: 0, output: "done" });
    }

    expect(runs.listRecentCompletedFocuses(10).map((run) => run.entryIds)).toEqual([
      ["tied-b"],
      ["tied-a"],
    ]);
  });

  it("counts only successful focus rows and can exclude the current completed run", () => {
    const completeWithFocus = (id: string, success: boolean) => {
      runs.start({
        id,
        actorId: "actor-a",
        modelConfig: launch("codex", "gpt-5.5"),
      });
      db.prepare(`UPDATE actor_runs SET focus_entry_ids_json = ? WHERE id = ?`).run(
        JSON.stringify(["entry-1"]),
        id
      );
      runs.complete(id, { success, exitCode: success ? 0 : 1, output: id });
    };

    deliver("entry-1", "2026-08-30T00:00:00.000Z");
    completeWithFocus("included-success", true);
    completeWithFocus("failed", false);
    completeWithFocus("excluded-success", true);

    expect(
      runs.completedFocusEntryCounts("actor-a", ["entry-1"], "excluded-success").get("entry-1")
    ).toBe(1);
  });

  describe("completedFocusEntryCounts reads only runs that could have selected the entries (#1364)", () => {
    const completeAt = (id: string, endedAt: string, entryIds: string[], actorId = "actor-a") => {
      runs.start({ id, actorId, startedAt: endedAt, modelConfig: launch("codex", "gpt-5.5") });
      db.prepare(`UPDATE actor_runs SET focus_entry_ids_json = ? WHERE id = ?`).run(
        JSON.stringify(entryIds),
        id
      );
      runs.complete(id, { endedAt, success: true, exitCode: 0, output: "x".repeat(1000) });
    };

    it("never reads a run that ended before the earliest requested entry was delivered", () => {
      // An actor's whole history used to be read on every selection, walking
      // each run's stored output to reach its focus. Poison the old history:
      // a malformed focus makes json_each throw if the read touches it.
      completeAt("old-run", "2026-08-01T00:00:00.000Z", ["old-entry"]);
      db.pragma("ignore_check_constraints = ON");
      db.prepare(`UPDATE actor_runs SET focus_entry_ids_json = '{not json' WHERE id = ?`).run(
        "old-run"
      );
      db.pragma("ignore_check_constraints = OFF");
      deliver("entry-1", "2026-08-30T00:00:00.000Z");
      completeAt("recent-1", "2026-08-30T00:05:00.000Z", ["entry-1"]);
      completeAt("recent-2", "2026-08-30T00:10:00.000Z", ["entry-1", "other"]);

      expect(Object.fromEntries(runs.completedFocusEntryCounts("actor-a", ["entry-1"]))).toEqual({
        "entry-1": 2,
      });
    });

    it("counts the same runs as a whole-history scan, per requested entry", () => {
      deliver("early", "2026-08-30T00:00:00.000Z");
      deliver("late", "2026-08-30T06:00:00.000Z");
      // Within the clock-skew allowance: recorded as ending before `late` was
      // delivered, and still counted.
      completeAt("skewed", "2026-08-30T05:30:00.000Z", ["late"]);
      completeAt("both", "2026-08-30T07:00:00.000Z", ["early", "late", "unrequested"]);
      completeAt("early-only", "2026-08-30T01:00:00.000Z", ["early"]);
      completeAt("other-actor", "2026-08-30T08:00:00.000Z", ["early"], "actor-b");
      runs.start({ id: "failed", actorId: "actor-a", modelConfig: launch("codex", "gpt-5.5") });
      db.prepare(`UPDATE actor_runs SET focus_entry_ids_json = ? WHERE id = ?`).run(
        JSON.stringify(["early"]),
        "failed"
      );
      runs.complete("failed", {
        endedAt: "2026-08-30T09:00:00.000Z",
        success: false,
        exitCode: 1,
        output: "failed",
      });

      expect(
        Object.fromEntries(runs.completedFocusEntryCounts("actor-a", ["early", "late", "missing"]))
      ).toEqual({ early: 2, late: 2 });
      expect(Object.fromEntries(runs.completedFocusEntryCounts("actor-a", ["late"]))).toEqual({
        late: 2,
      });
      expect(
        Object.fromEntries(runs.completedFocusEntryCounts("actor-a", ["early", "late"], "both"))
      ).toEqual({ early: 1, late: 1 });
      expect(runs.completedFocusEntryCounts("actor-a", []).size).toBe(0);
      expect(runs.completedFocusEntryCounts("actor-a", ["missing"]).size).toBe(0);
    });
  });

  it("retains the launch model and effort on an interrupted (abandoned) run", () => {
    const id = runs.start({
      id: "run-interrupted",
      actorId: "actor-a",
      modelConfig: launch("antigravity", "gemini-3-pro", "high"),
    });
    runs.abandon(id, "process killed");

    expect(runs.getById(id)).toMatchObject({
      outcome: "abandoned",
      abandonReason: "process killed",
      modelConfig: { version: 1, provider: "antigravity", model: "gemini-3-pro", effort: "high" },
    });
  });

  it("records a complete model document without effort, distinguishable from historical omission", () => {
    const withoutControl = runs.start({
      id: "run-kimi",
      actorId: "actor-a",
      modelConfig: launch("kimi", "kimi-k3"),
    });
    expect(runs.getById(withoutControl)).toMatchObject({
      modelConfig: { version: 1, provider: "kimi", model: "kimi-k3" },
    });

    // A row that predates this migration has no document at all, while a new
    // Kimi row has a complete document with no optional effort key.
    db.prepare(
      `INSERT INTO actor_runs (id, actor_id, started_at, provider, model)
       VALUES (?, ?, ?, ?, ?)`
    ).run("run-historical", "actor-a", "2026-08-30T00:00:00.000Z", "kimi", "kimi-k3");
    const omitted = "run-historical";
    expect(runs.getById(omitted)).toMatchObject({
      modelConfig: null,
    });
  });

  it("rejects invalid new-run model documents", () => {
    expect(() =>
      runs.start({
        actorId: "actor-a",
        modelConfig: { version: 1, provider: "", model: "kimi-k3" },
      })
    ).toThrow(/provider/i);
    expect(() =>
      runs.start({
        actorId: "actor-a",
        modelConfig: { version: 1, provider: "kimi", model: "kimi-k3", effort: "   " },
      })
    ).toThrow(/effort/i);
    expect(() =>
      runs.start({
        actorId: "actor-a",
        modelConfig: { version: 1, provider: "codex", model: "o3", efort: "high" } as never,
      })
    ).toThrow(/unexpected property/i);
  });

  it("rejects an empty new-run provider or model", () => {
    expect(() =>
      runs.start({
        actorId: "actor-a",
        modelConfig: { version: 1, provider: "", model: "gpt-5.6-sol" },
      })
    ).toThrow(/provider/i);
    expect(() =>
      runs.start({ actorId: "actor-a", modelConfig: { version: 1, provider: "codex", model: "" } })
    ).toThrow(/model/i);
    expect(() =>
      runs.start({
        actorId: "actor-a",
        modelConfig: { version: 1, provider: "codex", model: "   " },
      })
    ).toThrow(/model/i);
  });

  it("rejects an unknown document version and malformed stored documents", () => {
    expect(() =>
      runs.start({
        actorId: "actor-a",
        modelConfig: { version: 2, provider: "codex", model: "gpt-5.6-sol" } as never,
      })
    ).toThrow(/version/i);
    db.prepare(
      `INSERT INTO actor_runs (id, actor_id, started_at, model_config) VALUES (?, ?, ?, ?)`
    ).run("run-invalid", "actor-a", "2026-08-30T00:00:00.000Z", "not-json");
    expect(() => runs.getById("run-invalid")).toThrow(/invalid JSON/i);
  });

  it("keeps the useful tail of oversized output", () => {
    const id = runs.start({
      actorId: "actor-a",
      modelConfig: launch("fake", "test-model"),
    });
    runs.complete(id, {
      success: true,
      exitCode: 0,
      output: `${"x".repeat(ACTOR_RUN_OUTPUT_MAX_CHARS + 50)}TAIL`,
    });
    const output = runs.getById(id)?.output ?? "";
    expect(output).toContain("earlier chars truncated");
    expect(output.endsWith("TAIL")).toBe(true);
  });

  it("abandons prior-process open runs while retaining their yield note", () => {
    const id = runs.start({
      id: "interrupted-run",
      actorId: "actor-a",
      startedAt: "2026-08-30T00:00:01.000Z",
      modelConfig: launch("fake", "test-model"),
    });
    runs.recordYield(id, "blocked", "waiting", "2026-08-30T00:00:02.000Z");

    expect(
      runs.abandonOpen("service restarted before run completion", "2026-08-30T00:00:03.000Z")
    ).toBe(1);
    expect(runs.getById(id)).toMatchObject({
      outcome: "abandoned",
      abandonReason: "service restarted before run completion",
      yieldNote: "waiting",
    });
  });

  describe("provider launch-config matrix", () => {
    const config: ProviderConfig = {};

    // This invokes the projection used by commands/start.ts's onRunStart, so
    // the provider matrix cannot stay green if production launch capture drifts.
    function captureLaunch(provider: CodingProvider, actorId: string, runId: string): void {
      runs.start({
        id: runId,
        actorId,
        modelConfig: projectActorRunLaunchConfig({
          provider: provider.name,
          model: provider.model,
          effort: provider.effort,
        }),
      });
    }

    it("captures a non-empty launch model and native effort for every effort-capable provider", () => {
      const providers: CodingProvider[] = [
        new ClaudeProvider("claude", config, "claude-opus-5", "high"),
        new CodexProvider("codex", config, "gpt-5.6-sol", "medium"),
        new AntigravityProvider("antigravity", config, "gemini-3-pro", undefined, "low"),
      ];

      for (const provider of providers) {
        const runId = `run-${provider.name}`;
        captureLaunch(provider, "actor-a", runId);
        const row = runs.getById(runId);
        expect(row?.provider).toBe(provider.name);
        expect(row?.model).toBeTruthy();
        expect(row?.model).toBe(provider.model);
        expect(row?.modelConfig).toEqual({
          version: 1,
          provider: provider.name,
          model: provider.model,
          effort: provider.effort,
        });
      }
    });

    it("preserves configured provider alias without collapsing to cliCommand or throttle key", () => {
      const aliasProvider = new ClaudeProvider("fast-claude", config, "claude-opus-5", "low");
      const runId = "run-alias";
      captureLaunch(aliasProvider, "actor-a", runId);
      const row = runs.getById(runId);
      expect(row?.provider).toBe("fast-claude");
      expect(row?.modelConfig).toEqual({
        version: 1,
        provider: "fast-claude",
        model: "claude-opus-5",
        effort: "low",
      });
    });

    it("captures a non-empty launch model and an explicit absent effort for providers without effort control", () => {
      const providers: CodingProvider[] = [
        new KimiProvider("kimi", config, "kimi-k3"),
        new CopilotProvider("copilot", config, "gpt-5.6"),
      ];

      for (const provider of providers) {
        const runId = `run-${provider.name}`;
        captureLaunch(provider, "actor-a", runId);
        const row = runs.getById(runId);
        expect(row?.provider).toBe(provider.name);
        expect(row?.model).toBeTruthy();
        expect(row?.model).toBe(provider.model);
        expect(row?.modelConfig).toEqual({
          version: 1,
          provider: provider.name,
          model: provider.model,
        });
      }
    });
  });
});
