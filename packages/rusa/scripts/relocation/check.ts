import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { runMigrations } from "../../src/db/migrations/runner.js";
import { DbPortableContextStore } from "../../src/db/repositories/portable-context-repository.js";
import { SqliteActorRepository } from "../../src/db/repositories/sqlite-actor-repository.js";
import { accept, confirm, eligible, install, release } from "./offline.js";

const dir = mkdtempSync(join(tmpdir(), "move-"));
function open(home: string) {
  const db = new Database(join(dir, home));
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  db.exec(
    `CREATE TABLE IF NOT EXISTS fixture_placement(
       id TEXT PRIMARY KEY, generation INTEGER NOT NULL, ready INTEGER NOT NULL,
       held INTEGER NOT NULL DEFAULT 0
     );
     CREATE TRIGGER IF NOT EXISTS hold_relocation BEFORE INSERT ON actors
     WHEN NEW.instance IS NULL AND EXISTS (
       SELECT 1 FROM fixture_placement WHERE id = NEW.id AND (held = 1 OR ready = 0)
     )
     BEGIN SELECT RAISE(ABORT, 'Relocation held'); END`
  );
  if (home === "east")
    db.exec(
      "CREATE TABLE IF NOT EXISTS fixture_installs(id TEXT PRIMARY KEY, generation INTEGER NOT NULL, digest TEXT NOT NULL)"
    );
  return db;
}
let source = open("leader");
let target = open("east");
try {
  const local = new SqliteActorRepository(source);
  const remote = new SqliteActorRepository(target);
  const root = {
    id: "root",
    charter: "Lead",
    parentId: null,
    status: "active" as const,
    createdAt: new Date().toISOString(),
  };
  local.upsert(root);

  for (const id of ["portable", "native", "busy", "saved"]) {
    local.upsert({
      ...root,
      id,
      parentId: "root",
      charter: "Work",
      title: "Original",
      handles: [{ id: "root" }],
      modelConfig: [{ provider: "codex", model: "example" }],
      ...(id === "native"
        ? { context: { type: "native" as const }, sessionId: "source-only" }
        : { context: { type: "portable" as const, mode: "tail" as const } }),
    });
    for (const db of [source, target])
      db.prepare("INSERT INTO fixture_placement(id, generation, ready) VALUES (?, ?, ?)").run(
        id,
        id === "portable" || id === "saved" ? 7 : 0,
        db === source ? 1 : 0
      );
    remote.pointTo({ id, instance: "leader" });
  }
  source
    .prepare(
      "INSERT INTO actor_inbox_entries (id,actor_id,source,delivered_at,payload_json) VALUES ('e','busy','test',?, '{}')"
    )
    .run(root.createdAt);
  assert.throws(() => release(source, target, "busy", "east", 1), /History/);
  assert.ok(local.get("busy"));
  assert.throws(() => release(source, target, "native", "east", 1), /fresh session/);
  assert.equal(local.get("native")?.sessionId, "source-only");
  assert.throws(() => release(source, target, "portable", "east", 8), /Missing link/);
  assert.ok(local.get("portable"));
  remote.pointTo({ id: "root", instance: "leader" });
  assert.throws(() => release(source, target, "portable", "east", 7), /generation/);
  const native = release(source, target, "native", "east", 1, true);
  assert.ok(!JSON.stringify(native).includes("source-only"));
  accept(target, "east", native);
  assert.equal(remote.get("native")?.sessionId, undefined);
  assert.throws(() => release(source, target, "portable", "east", 9), /generation/);
  assert.equal(eligible(source, "portable", 7, "leader"), true);
  assert.equal(new DbPortableContextStore(source).find("portable"), undefined);
  const first = release(source, target, "portable", "east", 8);
  assert.equal(local.get("portable"), undefined);
  assert.equal(remote.get("portable"), undefined);
  source.close();
  source = open("leader");
  assert.throws(() => release(source, target, "portable", "west", 8), /Different destination/);
  assert.equal(eligible(source, "portable", 7, "leader"), false);
  assert.equal(eligible(source, "portable", 8, "east"), false);
  assert.throws(() => confirm(source, target, "portable", 8), /not ready/);
  const retry = release(source, target, "portable", "east", 8);
  assert.equal(JSON.stringify(retry), JSON.stringify(first));
  assert.throws(() => accept(target, "west", retry), /Wrong handoff/);
  assert.throws(() => accept(target, "east", { ...retry, generation: 7 }), /generation/);
  target.exec(
    "CREATE TRIGGER fail_receipt BEFORE INSERT ON fixture_installs BEGIN SELECT RAISE(ABORT, 'receipt failed'); END"
  );
  assert.throws(() => accept(target, "east", retry), /receipt failed/);
  assert.equal(remote.get("portable"), undefined);
  assert.throws(
    () => remote.upsert({ ...retry.record, executionConfig: undefined }),
    /Relocation held/
  );
  target.exec("DROP TRIGGER fail_receipt");
  assert.equal(accept(target, "east", retry), "installed");
  assert.throws(() => remote.patch("portable", { title: "Pending" }), /Relocation held/);
  target.close();
  target = open("east");
  source.close();
  source = open("leader");
  assert.equal(eligible(source, "portable", 8, "east"), false);
  const reopened = new SqliteActorRepository(target);
  assert.equal(reopened.get("portable")?.title, "Original");
  // Exercise the full-row write used by ordinary reinstall, without a runtime.
  const stale = { ...retry.record, executionConfig: undefined };
  assert.throws(() => reopened.upsert(stale), /Relocation held/);
  assert.throws(() => new SqliteActorRepository(source).upsert(stale), /Relocation held/);
  target.close();
  target = open("east");
  source.close();
  source = open("leader");
  assert.equal(new SqliteActorRepository(source).pointer("portable")?.instance, "east");
  assert.equal(new SqliteActorRepository(target).get("portable")?.title, "Original");
  assert.equal(accept(target, "east", retry), "acknowledged");
  assert.throws(() => confirm(source, target, "portable", 7), /generation/);
  target.exec("SAVEPOINT missing; DELETE FROM fixture_installs WHERE id = 'portable'");
  assert.throws(() => confirm(source, target, "portable", 8), /Missing prior install/);
  assert.equal(eligible(source, "portable", 8, "east"), false);
  target.exec("ROLLBACK TO missing; RELEASE missing");
  target.exec(
    "CREATE TRIGGER fail_unlock BEFORE UPDATE OF held ON fixture_placement BEGIN SELECT RAISE(ABORT, 'unlock failed'); END"
  );
  assert.throws(() => confirm(source, target, "portable", 8), /unlock failed/);
  assert.equal(eligible(source, "portable", 8, "east"), true);
  assert.throws(() => new SqliteActorRepository(target).upsert(stale), /Relocation held/);
  target.exec("DROP TRIGGER fail_unlock");
  confirm(source, target, "portable", 8);
  source.close();
  source = open("leader");
  assert.equal(eligible(source, "portable", 7, "leader"), false);
  assert.equal(eligible(source, "portable", 8, "leader"), false);
  assert.equal(eligible(source, "portable", 7, "east"), false);
  assert.equal(eligible(source, "portable", 8, "east"), true);
  assert.throws(
    () => accept(target, "east", { ...retry, record: { ...retry.record, title: "collision" } }),
    /Conflicting install/
  );
  assert.throws(() => accept(target, "east", { ...retry, generation: 9 }), /generation/);
  const east = new SqliteActorRepository(target);
  east.patch("portable", { title: "After install" });
  assert.equal(east.get("portable")?.title, "After install");
  target.exec("SAVEPOINT reset_title");
  east.patch("portable", { title: "Original" });
  assert.equal(east.get("portable")?.title, "Original");
  target.exec("ROLLBACK TO reset_title; RELEASE reset_title");
  assert.equal(east.get("portable")?.title, "After install");
  assert.throws(() => install(target, stale), /Missing source pointer/);
  target.close();
  target = open("east");
  assert.equal(new SqliteActorRepository(target).get("portable")?.title, "After install");
  assert.equal(accept(target, "east", retry), "acknowledged");
  console.log(target.prepare("SELECT id, generation FROM fixture_installs ORDER BY id").all());
  const installed = new SqliteActorRepository(target).get("portable");
  assert.equal(installed?.title, "After install");
  assert.equal(installed?.parentId, "root");
  assert.deepEqual(installed?.handles, [{ id: "root" }]);
  assert.deepEqual(installed?.context, { type: "portable", mode: "tail" });
  assert.deepEqual(installed?.modelConfig, first.record.modelConfig);

  assert.throws(() => new SqliteActorRepository(source).upsert(stale), /Relocation held/);
  const control = new SqliteActorRepository(source);
  control.patch("busy", { title: "Unrelated edit" });
  assert.equal(control.get("busy")?.title, "Unrelated edit");

  const store = new DbPortableContextStore(source);
  const snapshot = {
    ...store.load("saved"),
    generation: 3,
    lastFoldedSourceId: "synthetic-id",
    compactor: { provider: "gemini" as const, model: "example" },
    brief: { generation: 2, text: "synthetic", updatedAt: root.createdAt },
  };
  store.save(snapshot);
  for (const mode of ["brief", "tail"] as const) {
    const actors = new SqliteActorRepository(source);
    actors.patch("saved", { context: { type: "portable", mode } });
    const before = actors.get("saved");
    assert.deepEqual(before?.context, { type: "portable", mode });
    assert.throws(() => release(source, target, "saved", "east", 8), /Snapshot required/);
    source.close();
    target.close();
    source = open("leader");
    target = open("east");
    assert.deepEqual(new SqliteActorRepository(source).get("saved"), before);
    assert.deepEqual(new DbPortableContextStore(source).find("saved"), snapshot);
    assert.equal(new SqliteActorRepository(target).pointer("saved")?.instance, "leader");
    assert.equal(new DbPortableContextStore(target).find("saved"), undefined);
    assert.equal(eligible(source, "saved", 7, "leader"), true);
    assert.equal(eligible(source, "saved", 8, "east"), false);
  }
  for (const db of [source, target]) {
    assert.deepEqual(db.pragma("foreign_key_check"), []);
    console.log(db.prepare("SELECT id, instance FROM actors ORDER BY id").all());
  }
} finally {
  if (source.open) source.close();
  if (target.open) target.close();
  rmSync(dir, { recursive: true, force: true });
}
