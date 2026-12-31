import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { runMigrations } from "../../src/db/migrations/runner.js";
import { SqliteActorRepository } from "../../src/db/repositories/sqlite-actor-repository.js";
import { accept, release } from "./offline.js";

const dir = mkdtempSync(join(tmpdir(), "move-"));
function open(home: string) {
  const db = new Database(join(dir, home));
  db.pragma("foreign_keys = ON");
  runMigrations(db);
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
  remote.pointTo({ id: "root", instance: "leader" });
  for (const id of ["portable", "native", "busy"]) {
    local.upsert({
      ...root,
      id,
      parentId: "root",
      charter: "Work",
      handles: [{ id: "root" }],
      modelConfig: [{ provider: "codex", model: "example" }],
      ...(id === "native"
        ? { context: { type: "native" as const }, sessionId: "source-only" }
        : { context: { type: "portable" as const, mode: "tail" as const } }),
    });
    remote.pointTo({ id, instance: "leader" });
  }
  source
    .prepare(
      "INSERT INTO actor_inbox_entries (id,actor_id,source,delivered_at,payload_json) VALUES ('e','busy','test',?, '{}')"
    )
    .run(root.createdAt);
  assert.throws(() => release(source, "busy", "east"), /History/);
  assert.ok(local.get("busy"));
  assert.throws(() => release(source, "native", "east"), /fresh session/);
  assert.equal(local.get("native")?.sessionId, "source-only");
  const native = release(source, "native", "east", true);
  assert.ok(!JSON.stringify(native).includes("source-only"));
  accept(target, "east", native);
  assert.equal(remote.get("native")?.sessionId, undefined);
  const first = release(source, "portable", "east");
  assert.equal(local.get("portable"), undefined);
  assert.equal(remote.get("portable"), undefined);
  source.close();
  source = open("leader");
  assert.throws(() => release(source, "portable", "west"), /Different destination/);
  const retry = release(source, "portable", "east");
  assert.equal(JSON.stringify(retry), JSON.stringify(first));
  assert.throws(() => accept(target, "west", retry), /Wrong handoff/);
  accept(target, "east", retry);
  remote.patch("portable", { title: "After install" });
  target.close();
  target = open("east");
  assert.throws(() => accept(target, "east", retry), /Already installed/);
  const installed = new SqliteActorRepository(target).get("portable");
  assert.equal(installed?.title, "After install");
  assert.equal(installed?.parentId, "root");
  assert.deepEqual(installed?.handles, [{ id: "root" }]);
  assert.deepEqual(installed?.context, { type: "portable", mode: "tail" });
  assert.deepEqual(installed?.modelConfig, first.modelConfig);
  for (const db of [source, target]) {
    assert.deepEqual(db.pragma("foreign_key_check"), []);
    console.log(db.prepare("SELECT id, instance FROM actors ORDER BY id").all());
  }
} finally {
  if (source.open) source.close();
  if (target.open) target.close();
  rmSync(dir, { recursive: true, force: true });
}
