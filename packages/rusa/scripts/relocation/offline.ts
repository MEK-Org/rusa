// #1022 experiment. Only for the isolated, stopped databases in check.ts.
// No runtime may open either store during the handoff.
import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { ActorRecord } from "../../src/actor/actor-record.js";
import { InstanceActorRepository } from "../../src/db/repositories/instance-actor-repository.js";
import { ReferenceCacheRepository } from "../../src/db/repositories/reference-cache-repository.js";
import { SqliteActorRepository } from "../../src/db/repositories/sqlite-actor-repository.js";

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
      // Only the initial placement (generation zero) exists in this fixture.
      if (generation !== 1) throw new Error("Stale or skipped generation");
      const pointer = local.pointer(id);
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

export function accept(
  db: Database.Database,
  home: string,
  { generation, record }: ReturnType<typeof release>
) {
  if (generation !== 1) throw new Error("Stale or skipped generation");
  if (record.executionConfig?.executionTarget !== home || record.sessionId !== undefined)
    throw new Error("Wrong handoff");
  const actors = new SqliteActorRepository(db);
  const digest = createHash("sha256").update(JSON.stringify(record)).digest("hex");
  return db
    .transaction(() => {
      const receipt = db
        .prepare("SELECT generation, digest FROM fixture_installs WHERE id = ?")
        .get(record.id) as { generation: number; digest: string } | undefined;
      if (receipt) {
        if (
          receipt.generation !== generation ||
          receipt.digest !== digest ||
          !actors.get(record.id)
        )
          throw new Error("Conflicting install");
        return "acknowledged";
      }
      checkPointers(actors, record);
      actors.upsert({ ...record, executionConfig: undefined });
      db.prepare("INSERT INTO fixture_installs VALUES (?, ?, ?)").run(
        record.id,
        generation,
        digest
      );
      return "installed";
    })
    .immediate();
}
