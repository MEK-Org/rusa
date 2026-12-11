import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pendingMigrationIds, runMigrations } from "./runner.js";

describe("Database Migration System", () => {
  let testDbDir: string;
  let dbPath: string;

  beforeEach(() => {
    testDbDir = mkdtempSync(join(tmpdir(), "migration-test-"));
    dbPath = join(testDbDir, "mesh.db");
  });

  afterEach(() => {
    rmSync(testDbDir, { recursive: true, force: true });
  });

  it("initializes a fresh database with the squashed initial schema", () => {
    const db = new Database(dbPath);
    runMigrations(db);

    const migrationsTable = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='_migrations'`)
      .get();
    expect(migrationsTable).toBeDefined();

    // The retained mesh-era tables exist; v2 tables do not.
    const names = new Set(
      (
        db
          .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`)
          .all() as Array<{ name: string }>
      ).map((r) => r.name)
    );
    for (const t of [
      "tasks",
      "mesh_events",
      "raw_inputs",
      "understanding_sync_metadata",
      "understanding_sync_ops",
      "actor_inbox_entries",
      "quota_scrapes",
      "model_scrapes",
      "run_token_records",
      "actor_runs",
      "obligations",
      "obligation_prerequisites",
    ]) {
      expect(names.has(t)).toBe(true);
    }
    for (const t of ["conversations", "signals", "invocations", "models", "orchestrator_events"]) {
      expect(names.has(t)).toBe(false);
    }

    const applied = db.prepare("SELECT id FROM _migrations ORDER BY id ASC").all() as Array<{
      id: string;
    }>;
    expect(applied.map((a) => a.id)).toEqual([
      "0001_initial_schema",
      "0002_mesh_events_actor_kind_index",
      "0003_actor_inbox",
      "0004_mesh_events_actor_ts_index",
      "0005_mesh_chat_and_events_split",
      "0006_backfill_mesh_chat_from_legacy_events",
      "0007_cleanup_intermediate_mechanical_chat_rows",
      "0008_run_lifecycle_taxonomy",
      "0009_quota_scrape_history",
      "0010_run_token_records",
      "0012_actor_inbox_seen",
      "0013_remove_primary_exhaustion",
      "0014_cleanup_regressed_mechanical_chat_rows",
      "0015_actor_inbox_handled_note",
      "0016_obligations",
      "0017_obligation_priority",
      "0018_drop_mesh_events_created_at",
      "0019_model_scrapes",
      "0020_obligation_capture_receipts",
      "0022_inferred_parsed_state",
      "0023_drop_mesh_events_peer_id",
      "0024_rename_thread_events",
      "0025_obligation_timestamps",
      "0026_obligation_terminal_note",
      "0027_obligation_title",
      "0028_obligation_artifacts",
      "0029_reference_grammar",
      "0030_actor_runs",
      "0031_inbox_run_focus",
      "0032_actor_runs_focus_fold",
      "0033_reference_cache",
      "0034_actor_runtime_state",
      "0035_recurring_obligations",
      "0036_capability_grants",
      "0037_obligation_dependencies",
      "0038_event_sources",
      "0039_principals",
      "0040_host_jobs",
      "0041_model_classes",
      "0042_actor_run_launch_config",
      "0043_obligation_checkpoint",
      "0044_actor_voice_config",
      "0045_obligation_history",
      "0047_actor_experiments",
      "0048_portable_context_snapshots",
      "0049_obligation_responsive",
      "0050_drop_obligation_ready_heads",
      "0051_event_source_config",
      "0052_obligation_snooze",
      "0053_chat_room_participants",
      "0055_run_prompts",
      "0056_actor_execution_config",
      "0057_availability_holds",
      "0058_user_google_account_id",
      "0059_obligation_completion_matchers",
      "0060_configured_actor_import",
      "0062_portable_brief_revisions",
      "0063_mesh_chat_responsive",
      "0064_metric_samples",
      "0066_recent_activity_history_indexes",
      "0067_push_device_tokens",
      "0068_actor_inbox_delivered_index",
      "0069_mesh_chat_pair_ts_index",
      "0070_capability_grant_delegation",
    ]);

    const tableNames = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
        name: string;
      }>
    ).map((t) => t.name);
    expect(tableNames).not.toContain("obligation_ready_heads");
    expect(tableNames).toContain("chat_room_participants");
    expect(tableNames).toContain("obligation_completion_matchers");
    expect(tableNames).toContain("availability_holds");
    expect(tableNames).toContain("portable_brief_revisions");
    expect(tableNames).toContain("metric_samples");
    expect(tableNames).toContain("push_device_tokens");

    const meshEventsColumns = (
      db.prepare("PRAGMA table_info(mesh_events)").all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(meshEventsColumns).not.toContain("created_at");
    expect(meshEventsColumns).not.toContain("peer_id");

    const modelScrapesColumns = (
      db.prepare("PRAGMA table_info(model_scrapes)").all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(modelScrapesColumns).not.toContain("created_at");
    expect(modelScrapesColumns).toContain("scraped_at");

    const actorColumns = (
      db.prepare("PRAGMA table_info(actors)").all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(actorColumns).toContain("voice_config");

    const renameEpoch = db
      .prepare("SELECT applied_at FROM _migrations WHERE id = '0008_run_lifecycle_taxonomy'")
      .get() as { applied_at: string } | undefined;
    expect(renameEpoch?.applied_at).toMatch(/^\d{4}-\d{2}-\d{2} /);

    db.close();
  });

  it("stamps the initial schema as applied for a database with pre-existing tables", () => {
    const db = new Database(dbPath);

    // A database from before this runner: it already has tables but no _migrations.
    db.exec(`
      CREATE TABLE tasks (id TEXT PRIMARY KEY);
      CREATE TABLE raw_inputs (id TEXT PRIMARY KEY);
      CREATE TABLE mesh_events (id TEXT PRIMARY KEY, actor_id TEXT, kind TEXT, ts TEXT, detail TEXT);
    `);

    runMigrations(db);

    // 0001 is recorded without being re-run (which would have failed on the
    // already-existing tables) — the runner's existing-tables special case.
    const applied = db.prepare("SELECT id FROM _migrations WHERE id = '0001_initial_schema'").get();
    expect(applied).toBeDefined();

    db.close();
  });

  it("is idempotent and does not re-run migrations", () => {
    const db = new Database(dbPath);
    runMigrations(db);

    const countBefore = (
      db.prepare("SELECT COUNT(*) as cnt FROM _migrations").get() as { cnt: number }
    ).cnt;

    runMigrations(db);

    const countAfter = (
      db.prepare("SELECT COUNT(*) as cnt FROM _migrations").get() as { cnt: number }
    ).cnt;
    expect(countAfter).toBe(countBefore);

    db.close();
  });

  it("can rehearse the production runner through a migration", () => {
    const db = new Database(dbPath);

    runMigrations(db, { throughId: "0049_obligation_responsive" });
    expect(
      db.prepare("SELECT id FROM _migrations WHERE id = '0050_drop_obligation_ready_heads'").get()
    ).toBeUndefined();
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'obligation_ready_heads'"
        )
        .get()
    ).toBeDefined();

    runMigrations(db);
    expect(
      db.prepare("SELECT id FROM _migrations WHERE id = '0050_drop_obligation_ready_heads'").get()
    ).toBeDefined();
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'obligation_ready_heads'"
        )
        .get()
    ).toBeUndefined();

    db.close();
  });

  it("pendingMigrationIds reports what runMigrations would apply, without applying it", () => {
    const db = new Database(dbPath);

    const beforeIds = pendingMigrationIds(db);
    expect(beforeIds).toContain("0001_initial_schema");
    expect(beforeIds.length).toBeGreaterThan(30);
    // Reporting must not itself apply anything.
    const migrationsRow = db.prepare("SELECT COUNT(*) as cnt FROM _migrations").get() as {
      cnt: number;
    };
    expect(migrationsRow.cnt).toBe(0);

    runMigrations(db);
    expect(pendingMigrationIds(db)).toEqual([]);

    db.close();
  });
});
