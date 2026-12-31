// #1022 experiment. Only for the isolated, stopped databases in check.ts.
// No runtime may open either store during the handoff.
import type Database from "better-sqlite3";
import type { ActorRecord } from "../../src/actor/actor-record.js";
import { InstanceActorRepository } from "../../src/db/repositories/instance-actor-repository.js";
import { ReferenceCacheRepository } from "../../src/db/repositories/reference-cache-repository.js";
import { SqliteActorRepository } from "../../src/db/repositories/sqlite-actor-repository.js";

export function release(
  db: Database.Database,
  id: string,
  destination: string,
  freshNative = false
) {
  const local = new SqliteActorRepository(db);
  const actors = new InstanceActorRepository(local, new ReferenceCacheRepository(db));
  return db
    .transaction(() => {
      const pointer = local.pointer(id);
      if (pointer && pointer.instance !== destination) throw new Error("Different destination");
      const record = actors.get(id);
      if (!record || !record.parentId || record.status !== "active" || !destination)
        throw new Error("Expected active child");
      if (pointer) {
        if (record.executionConfig?.executionTarget !== destination)
          throw new Error("Missing handoff");
        return record;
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
      actors.handOver({ id, instance: destination }, moved);
      return moved;
    })
    .immediate();
}

// Only a first move from the leader. All linked actors still live there.
export function accept(db: Database.Database, home: string, record: ActorRecord) {
  if (
    record.executionConfig?.executionTarget !== home ||
    record.sessionId !== undefined ||
    !record.parentId
  )
    throw new Error("Wrong handoff");
  const actors = new SqliteActorRepository(db);
  const parent = record.parentId;
  db.transaction(() => {
    // Never overwrite a newer local session or an unrelated actor on retry.
    if (actors.get(record.id)) throw new Error("Already installed or occupied");
    if (actors.pointer(record.id)?.instance !== "leader") throw new Error("Missing source pointer");
    for (const id of [parent, ...(record.handles ?? []).map((h) => h.id)]) {
      if (actors.pointer(id)?.instance !== "leader") throw new Error("Missing link");
    }
    actors.upsert({ ...record, executionConfig: undefined });
  }).immediate();
}
