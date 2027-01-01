// #1022 experiment. Only for the isolated, stopped databases in check.ts.
// No runtime may open either store during the handoff.
import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { ActorRecord } from "../../src/actor/actor-record.js";
import { InstanceActorRepository } from "../../src/db/repositories/instance-actor-repository.js";
import { DbPortableContextStore } from "../../src/db/repositories/portable-context-repository.js";
import { ReferenceCacheRepository } from "../../src/db/repositories/reference-cache-repository.js";
import { SqliteActorRepository } from "../../src/db/repositories/sqlite-actor-repository.js";

function placement(db: Database.Database, id: string) {
  const row = db.prepare("SELECT generation, ready FROM fixture_placement WHERE id = ?").get(id) as
    | { generation: number; ready: number }
    | undefined;
  if (!row) throw new Error("Unknown placement");
  return row;
}

export function release(
  db: Database.Database,
  target: Database.Database,
  id: string,
  destination: string,
  generation: number,
  freshNative = false
) {
  const local = new SqliteActorRepository(db);
  const actors = new InstanceActorRepository(local, new ReferenceCacheRepository(db));
  return db
    .transaction(() => {
      const pointer = local.pointer(id);
      const current = placement(db, id);
      if (generation !== current.generation + (pointer ? 0 : 1))
        throw new Error("Stale or skipped generation");
      if (pointer && pointer.instance !== destination) throw new Error("Different destination");
      const record = actors.get(id);
      if (!record || !record.parentId || record.status !== "active" || !destination)
        throw new Error("Expected active child");
      if (pointer) {
        if (record.executionConfig?.executionTarget !== destination)
          throw new Error("Missing handoff");
        return { generation, record };
      }
      if (
        record.executionConfig?.executionTarget ||
        record.executionConfig?.unsandboxed ||
        record.modelClass ||
        !record.modelConfig?.length ||
        record.desiredContextConfig ||
        record.desiredModelClass ||
        record.desiredModelConfig
      )
        throw new Error("Expected sandboxed local actor with explicit pool");
      if (new DbPortableContextStore(db).find(id)) throw new Error("Snapshot required");
      if (record.context?.type === "portable") {
        if (record.context.mode !== "tail") throw new Error("Snapshot required");
      } else if (!freshNative) throw new Error("Explicit fresh session required");
      if (
        db
          .prepare(
            "SELECT 1 FROM actor_runs WHERE actor_id = ? UNION ALL SELECT 1 FROM actor_inbox_entries WHERE actor_id = ? LIMIT 1"
          )
          .get(id, id)
      )
        throw new Error("History transfer required");
      const moved: ActorRecord = {
        ...record,
        sessionId: undefined,
        executionConfig: { executionTarget: destination },
      };
      checkPointers(new SqliteActorRepository(target), moved);
      db.prepare(
        "UPDATE fixture_placement SET generation = ?, ready = 0, held = 1 WHERE id = ?"
      ).run(generation, id);
      actors.handOver({ id, instance: destination }, moved);
      return { generation, record: moved };
    })
    .immediate();
}

function checkPointers(actors: SqliteActorRepository, record: ActorRecord) {
  if (actors.pointer(record.id)?.instance !== "leader") throw new Error("Missing source pointer");
  if (!record.parentId) throw new Error("Missing parent");
  for (const id of [record.parentId, ...(record.handles ?? []).map((h) => h.id)]) {
    if (actors.pointer(id)?.instance !== "leader") throw new Error("Missing link");
  }
}

// Only a projection still pointing to the source can be promoted.
// Inside accept this runs under its immediate transaction, after retry handling.
export function install(db: Database.Database, record: ActorRecord) {
  db.transaction(() => {
    const actors = new SqliteActorRepository(db);
    checkPointers(actors, record);
    actors.upsert({ ...record, executionConfig: undefined });
  }).immediate();
}

export function accept(
  db: Database.Database,
  home: string,
  { generation, record }: ReturnType<typeof release>
) {
  if (record.executionConfig?.executionTarget !== home || record.sessionId !== undefined)
    throw new Error("Wrong handoff");
  const actors = new SqliteActorRepository(db);
  const digest = createHash("sha256").update(JSON.stringify(record)).digest("hex");
  return db
    .transaction(() => {
      const receipt = db
        .prepare("SELECT generation, digest FROM fixture_installs WHERE id = ?")
        .get(record.id) as { generation: number; digest: string } | undefined;
      const current = placement(db, record.id);
      if (generation !== current.generation + (receipt ? 0 : 1))
        throw new Error("Stale or skipped generation");
      if (receipt) {
        if (
          receipt.generation !== generation ||
          receipt.digest !== digest ||
          !actors.get(record.id)
        )
          throw new Error("Conflicting install");
        return "acknowledged";
      }
      db.prepare("UPDATE fixture_placement SET generation = ?, ready = 1 WHERE id = ?").run(
        generation,
        record.id
      );
      install(db, record);
      db.prepare("UPDATE fixture_placement SET held = 1 WHERE id = ?").run(record.id);
      db.prepare("INSERT INTO fixture_installs VALUES (?, ?, ?)").run(
        record.id,
        generation,
        digest
      );
      return "installed";
    })
    .immediate();
}

// Offline stand-in for the leader checking a durable destination receipt.
// Both databases are quiescent, so the destination cannot change during the check.
export function confirm(
  source: Database.Database,
  target: Database.Database,
  id: string,
  generation: number
) {
  source
    .transaction(() => {
      if (!new SqliteActorRepository(source).pointer(id) || !placement(target, id).ready)
        throw new Error("Destination not ready");
      const move = release(source, target, id, "east", generation);
      const digest = createHash("sha256").update(JSON.stringify(move.record)).digest("hex");
      if (
        placement(target, id).generation !== generation ||
        !new SqliteActorRepository(target).get(id) ||
        !target
          .prepare("SELECT 1 FROM fixture_installs WHERE id = ? AND generation = ? AND digest = ?")
          .get(id, generation, digest)
      )
        throw new Error("Missing prior install");
      source.prepare("UPDATE fixture_placement SET ready = 1 WHERE id = ?").run(id);
    })
    .immediate();
  // Clear the destination hold only after source confirmation commits.
  // A stop between commits leaves edits held until confirmation is retried.
  target.prepare("UPDATE fixture_placement SET held = 0 WHERE id = ?").run(id);
}

export function eligible(source: Database.Database, id: string, generation: number, home: string) {
  const current = placement(source, id);
  const actors = new SqliteActorRepository(source);
  const owner = actors.pointer(id)?.instance ?? (actors.get(id) ? "leader" : undefined);
  return current.ready === 1 && current.generation === generation && owner === home;
}
