import Database from "better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";
import type { ActorRecord } from "../../actor/actor-record.js";
import { runMigrations } from "../migrations/runner.js";
import { InstanceActorRepository, remoteActorRef } from "./instance-actor-repository.js";
import { ReferenceCacheRepository } from "./reference-cache-repository.js";
import { SqliteActorRepository } from "./sqlite-actor-repository.js";

const root: ActorRecord = {
  id: "root",
  charter: "Own the mesh",
  parentId: null,
  title: "Root",
  status: "active",
  createdAt: "2026-11-01T00:00:00.000Z",
};
const worker: ActorRecord = {
  id: "worker",
  charter: "Run elsewhere",
  parentId: "root",
  title: "Worker",
  handles: [{ id: "root" }],
  executionConfig: { executionTarget: "follower-a" },
  status: "active",
  createdAt: "2026-11-01T00:01:00.000Z",
};

describe("instance actor pointers (#1020 draft)", () => {
  let db: Database.Database;
  let sqlite: SqliteActorRepository;
  let cache: ReferenceCacheRepository;
  let actors: InstanceActorRepository;
  const row = (id: string) =>
    db
      .prepare(
        "SELECT charter, parent_id, title, execution_config, instance FROM actors WHERE id = ?"
      )
      .get(id);

  beforeEach(() => {
    db = new Database(":memory:");
    runMigrations(db);
    db.pragma("foreign_keys = ON");
    sqlite = new SqliteActorRepository(db);
    cache = new ReferenceCacheRepository(db);
    actors = new InstanceActorRepository(sqlite, cache);
  });

  it("stores a pointer as id and instance only, hidden from full-record reads", () => {
    actors.pointTo({ id: "root", instance: "leader", title: "Root" });
    expect(row("root")).toEqual({
      charter: "",
      parent_id: null,
      title: null,
      execution_config: null,
      instance: "leader",
    });
    expect(sqlite.get("root")).toBeUndefined();
    expect(sqlite.list()).toEqual([]);
    expect(sqlite.parentOf("root")).toBeUndefined();
    expect(actors.pointer("root")).toEqual({ id: "root", instance: "leader" });
    // The title is a display copy in the reference cache, keyed by origin.
    expect(actors.remoteTitle("root")).toBe("Root");
    expect(cache.get(remoteActorRef({ id: "root", instance: "leader" }))).not.toBeNull();
    // Without a handed-over record, a follower does not serve the pointer as an actor.
    expect(actors.get("root")).toBeUndefined();
  });

  it("lets a hosted record link to a pointer and is promoted by the actor's own record", () => {
    actors.pointTo({ id: "root", instance: "leader" });
    actors.upsert({ ...worker, executionConfig: undefined });
    expect(actors.get("worker")).toMatchObject({ parentId: "root", handles: [{ id: "root" }] });
    expect(sqlite.children("root").map((record) => record.id)).toEqual(["worker"]);

    actors.upsert(root);
    expect(actors.pointer("root")).toBeUndefined();
    expect(sqlite.get("root")).toMatchObject({ charter: "Own the mesh", title: "Root" });
  });

  it("refuses to point a hosted actor elsewhere except by handing it over", () => {
    actors.upsert(root);
    expect(() => actors.pointTo({ id: "root", instance: "follower-a" })).toThrow(/hosted here/);
    expect(sqlite.get("root")).toBeDefined();
  });

  it("hands a hosted actor over: pointer row, cached copy, links from others kept", () => {
    actors.upsert(root);
    actors.upsert(worker);
    actors.upsert({ ...root, handles: [{ id: "worker" }] });
    actors.handOver({ id: "worker", instance: "follower-a" });

    expect(row("worker")).toMatchObject({ charter: "", parent_id: null, instance: "follower-a" });
    expect(sqlite.get("worker")).toBeUndefined();
    expect(sqlite.get("root")?.handles).toEqual([{ id: "worker" }]);
    // Leader reads not converted to requests are served from the handed-over copy.
    expect(actors.get("worker")).toMatchObject({ charter: "Run elsewhere", parentId: "root" });
    expect(actors.list().map((record) => record.id)).toEqual(["root", "worker"]);
    expect(actors.children("root").map((record) => record.id)).toEqual(["worker"]);
    expect(actors.parentOf("worker")).toBe("root");
  });

  it("carries a change to a handed-over actor to its host instead of writing a local record", () => {
    actors.upsert(root);
    actors.upsert(worker);
    actors.handOver({ id: "worker", instance: "follower-a" });
    const changes: string[] = [];
    actors.onRemoteChange((record, pointer) => changes.push(`${pointer.instance}:${record.title}`));

    actors.patch("worker", { title: "Renamed" });
    expect(changes).toEqual(["follower-a:Renamed"]);
    expect(actors.get("worker")?.title).toBe("Renamed");
    expect(sqlite.get("worker")).toBeUndefined();

    actors.setModelSelection("worker", { modelConfig: [{ provider: "codex", model: "m" }] });
    expect(changes).toHaveLength(2);
    expect(actors.get("worker")?.modelConfig).toEqual([{ provider: "codex", model: "m" }]);
  });

  it("writes a full record again when a change places the actor back here", () => {
    actors.upsert(root);
    actors.upsert(worker);
    actors.handOver({ id: "worker", instance: "follower-a" });
    const changes: string[] = [];
    actors.onRemoteChange((record) => changes.push(record.id));

    actors.patch("worker", { executionConfig: undefined });
    expect(changes).toEqual([]);
    expect(actors.pointer("worker")).toBeUndefined();
    expect(sqlite.get("worker")).toMatchObject({ parentId: "root", handles: [{ id: "root" }] });
    expect(cache.get(remoteActorRef({ id: "worker", instance: "follower-a" }))).toBeNull();
  });
});
