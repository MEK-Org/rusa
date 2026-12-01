import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import {
  MESH_CHAT_PAIR_CONVERSATION_QUERY,
  MESH_CHAT_SELF_CONVERSATION_QUERY,
  MeshChatRepository,
} from "./mesh-chat-repository.js";

const MESH_CHAT_SCHEMA = `
      CREATE TABLE mesh_chat (
        id TEXT PRIMARY KEY,
        ts TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        recipient_id TEXT NOT NULL,
        body TEXT NOT NULL,
        session_id TEXT,
        responsive INTEGER,
        responsive_reason TEXT
      )
    `;

/** The pre-#1364 pairwise query, kept verbatim as the behavioral reference. */
function pairReferenceIds(
  db: Database.Database,
  actorId: string,
  peerId: string,
  limit: number
): string[] {
  const rows = db
    .prepare(
      `SELECT id FROM mesh_chat
       WHERE (sender_id = ? OR recipient_id = ?)
         AND ((sender_id = ? AND recipient_id = ?) OR (sender_id = ? AND recipient_id = ?))
       ORDER BY ts DESC, id DESC
       LIMIT ?`
    )
    .all(actorId, actorId, actorId, peerId, peerId, actorId, limit) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

describe("MeshChatRepository.listForActor", () => {
  it("lists only the actor's messages and can narrow them to one peer", () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE mesh_chat (
        id TEXT PRIMARY KEY,
        ts TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        recipient_id TEXT NOT NULL,
        body TEXT NOT NULL,
        session_id TEXT,
        responsive INTEGER,
        responsive_reason TEXT
      )
    `);
    const repo = new MeshChatRepository(db);
    repo.record({
      id: "older",
      ts: "2026-07-26T00:00:00Z",
      senderId: "root",
      recipientId: "worker",
      body: "start",
    });
    repo.record({
      id: "newer",
      ts: "2026-07-26T00:01:00Z",
      senderId: "worker",
      recipientId: "root",
      body: "done",
    });
    repo.record({
      id: "foreign",
      ts: "2026-07-26T00:02:00Z",
      senderId: "other-a",
      recipientId: "other-b",
      body: "private",
    });

    expect(repo.listForActor("worker").map((message) => message.id)).toEqual(["newer", "older"]);
    expect(repo.listForActor("worker", { peerId: "root" }).map((message) => message.id)).toEqual([
      "newer",
      "older",
    ]);
    expect(repo.listForActor("worker", { peerId: "other-a" })).toEqual([]);
  });
});

describe("MeshChatRepository.listChatByActors", () => {
  it("excludes self-directed messages from an actor conversation", () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE mesh_chat (
        id TEXT PRIMARY KEY,
        ts TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        recipient_id TEXT NOT NULL,
        body TEXT NOT NULL,
        session_id TEXT,
        responsive INTEGER,
        responsive_reason TEXT
      )
    `);
    const repo = new MeshChatRepository(db);
    repo.record({ id: "root-to-worker", senderId: "root", recipientId: "worker", body: "go" });
    repo.record({ id: "root-self", senderId: "root", recipientId: "root", body: "wake" });
    repo.record({ id: "worker-self", senderId: "worker", recipientId: "worker", body: "later" });
    repo.record({ id: "worker-to-root", senderId: "worker", recipientId: "root", body: "done" });

    const page = repo.listChatByActors(["root", "worker"], { limit: 10 });

    expect(page.chat.map((message) => message.id)).toEqual(["worker-to-root", "root-to-worker"]);
    expect(page.nextCursor).toBeNull();
  });
});

describe("MeshChatRepository.listForSession", () => {
  it("takes the newest session rows and returns them in chronological order", () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE mesh_chat (
        id TEXT PRIMARY KEY,
        ts TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        recipient_id TEXT NOT NULL,
        body TEXT NOT NULL,
        session_id TEXT,
        responsive INTEGER,
        responsive_reason TEXT
      )
    `);
    const repo = new MeshChatRepository(db);
    repo.record({
      id: "a",
      ts: "2026-01-01T00:00:00Z",
      senderId: "00000000-0000-4000-8000-000000000001",
      recipientId: "one",
      body: "first",
      sessionId: "walkie",
    });
    repo.record({
      id: "other",
      ts: "2026-01-01T00:00:01Z",
      senderId: "00000000-0000-4000-8000-000000000001",
      recipientId: "other",
      body: "other",
      sessionId: "other",
    });
    repo.record({
      id: "b",
      ts: "2026-01-01T00:00:02Z",
      senderId: "one",
      recipientId: "00000000-0000-4000-8000-000000000001",
      body: "second",
      sessionId: "walkie",
    });
    repo.record({
      id: "c",
      ts: "2026-01-01T00:00:03Z",
      senderId: "00000000-0000-4000-8000-000000000001",
      recipientId: "one",
      body: "third",
      sessionId: "walkie",
    });

    expect(repo.listForSession("walkie", { limit: 2 }).map((message) => message.id)).toEqual([
      "b",
      "c",
    ]);
  });
});

describe("MeshChatRepository.record idempotency", () => {
  it("ignores a second record() call with a previously-used id instead of duplicating the row", () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE mesh_chat (
        id TEXT PRIMARY KEY,
        ts TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        recipient_id TEXT NOT NULL,
        body TEXT NOT NULL,
        session_id TEXT,
        responsive INTEGER,
        responsive_reason TEXT
      )
    `);
    const repo = new MeshChatRepository(db);

    const firstId = repo.record({
      id: "delivery-1",
      senderId: "root",
      recipientId: "worker",
      body: "first body wins",
    });
    // A retry after a crash between this write and a later durable step
    // reuses the same stable id — it must not create a second row, and it
    // must still report the original id back to the caller.
    const secondId = repo.record({
      id: "delivery-1",
      senderId: "root",
      recipientId: "worker",
      body: "retry body must be ignored",
    });

    expect(firstId).toBe("delivery-1");
    expect(secondId).toBe("delivery-1");
    expect(repo.listForActor("worker")).toHaveLength(1);
    expect(repo.listForActor("worker")[0]?.body).toBe("first body wins");
  });
});

describe("MeshChatRepository responsiveness", () => {
  it("keeps legacy diagnostics distinct from newly stamped rows", () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE mesh_chat (
        id TEXT PRIMARY KEY,
        ts TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        recipient_id TEXT NOT NULL,
        body TEXT NOT NULL,
        session_id TEXT,
        responsive INTEGER,
        responsive_reason TEXT
      )
    `);
    const repo = new MeshChatRepository(db);
    repo.record({
      id: "legacy",
      ts: "2026-10-17T00:00:00.000Z",
      senderId: "operator",
      recipientId: "worker",
      body: "old",
    });
    repo.record({
      id: "responsive",
      ts: "2026-10-17T00:01:00.000Z",
      senderId: "actor",
      recipientId: "worker",
      body: "new priority",
      responsive: true,
      responsiveReason: "responsive obligation",
    });
    repo.record({
      id: "ordinary",
      ts: "2026-10-17T00:02:00.000Z",
      senderId: "actor",
      recipientId: "worker",
      body: "new normal",
      responsive: false,
    });

    expect(
      repo
        .listForActor("worker")
        .map((message) => [message.id, message.responsive, message.responsiveReason])
    ).toEqual([
      ["ordinary", false, null],
      ["responsive", true, "responsive obligation"],
      ["legacy", null, null],
    ]);
  });
});

describe("MeshChatRepository.listForActor pairwise read (#1364)", () => {
  it("matches the pre-index reference exactly: ties, both directions, self-conversations", () => {
    const db = new Database(":memory:");
    db.exec(MESH_CHAT_SCHEMA);
    const repo = new MeshChatRepository(db);
    const rows: Array<[string, string, string, string]> = [
      // id, ts, sender, recipient
      ["m01", "2026-11-01T00:00:00.000Z", "root", "worker"],
      ["m02", "2026-11-01T00:01:00.000Z", "worker", "root"],
      ["m03", "2026-11-01T00:01:00.000Z", "root", "worker"], // ts tie with m02, id breaks it
      ["m04", "2026-11-01T00:02:00.000Z", "root", "root"], // self, in the root/root conversation
      ["m05", "2026-11-01T00:03:00.000Z", "worker", "worker"], // self, worker/worker only
      ["m06", "2026-11-01T00:04:00.000Z", "other", "root"], // not in the root/worker pair
      ["m07", "2026-11-01T00:04:00.000Z", "root", "worker"], // ts tie with m06
      ["m08", "2026-11-01T00:05:00.000Z", "worker", "root"],
    ];
    for (const [id, ts, sender, recipient] of rows) {
      repo.record({ id, ts, senderId: sender, recipientId: recipient, body: id });
    }

    for (const limit of [1, 3, 10, 50]) {
      for (const [actor, peer] of [
        ["root", "worker"],
        ["worker", "root"],
        ["root", "root"],
        ["worker", "worker"],
        ["root", "other"],
        ["other", "root"],
        ["root", "absent"],
      ] as const) {
        const expected = pairReferenceIds(db, actor, peer, limit);
        const actual = repo.listForActor(actor, { peerId: peer, limit }).map((m) => m.id);
        expect(actual, `${actor}/${peer} limit ${limit}`).toEqual(expected);
      }
    }
    // Spot-check the semantics the tie and self cases exist to pin: m06 is
    // outside the pair, the 00:01 tie breaks by id DESC (m03 before m02).
    expect(repo.listForActor("root", { peerId: "worker", limit: 3 }).map((m) => m.id)).toEqual([
      "m08",
      "m07",
      "m03",
    ]);
    expect(repo.listForActor("root", { peerId: "worker", limit: 10 }).map((m) => m.id)).toEqual([
      "m08",
      "m07",
      "m03",
      "m02",
      "m01",
    ]);
    expect(repo.listForActor("root", { peerId: "root", limit: 10 }).map((m) => m.id)).toEqual([
      "m04",
    ]);
  });

  it("stays equivalent to the reference on randomized tie-heavy fixtures", () => {
    // Deterministic LCG so a failure reproduces.
    let state = 0x1364;
    const rand = (n: number) => {
      state = (state * 1_664_525 + 1_013_904_223) >>> 0;
      return state % n;
    };
    const actors = ["a0", "a1", "a2", "a3", "a4"];
    const pick = () => actors[rand(actors.length)] ?? "a0";
    for (let round = 0; round < 30; round++) {
      const db = new Database(":memory:");
      db.exec(MESH_CHAT_SCHEMA);
      const repo = new MeshChatRepository(db);
      const count = rand(80);
      const tsPool = Array.from(
        { length: 12 },
        (_, k) => `2026-11-${String(k + 1).padStart(2, "0")}T00:00:00.000Z`
      );
      for (let i = 0; i < count; i++) {
        const sender = pick();
        const recipient = pick();
        repo.record({
          id: `m${String(i).padStart(3, "0")}`,
          ts: tsPool[rand(tsPool.length)] ?? "2026-11-01T00:00:00.000Z",
          senderId: sender,
          recipientId: recipient,
          body: `${round}:${i}`,
        });
      }
      for (let k = 0; k < 8; k++) {
        const actor = pick();
        const peer = pick();
        const limit = 1 + rand(50);
        expect(
          repo.listForActor(actor, { peerId: peer, limit }).map((m) => m.id),
          `round ${round} ${actor}/${peer} limit ${limit}`
        ).toEqual(pairReferenceIds(db, actor, peer, limit));
      }
      db.close();
    }
  });

  it("uses the pair index for both UNION ALL branches once it exists", () => {
    const db = new Database(":memory:");
    db.exec(MESH_CHAT_SCHEMA);
    db.exec(
      `CREATE INDEX idx_mesh_chat_sender_recipient_ts_id
         ON mesh_chat(sender_id, recipient_id, ts DESC, id DESC)`
    );
    const plan = (
      db
        .prepare(`EXPLAIN QUERY PLAN ${MESH_CHAT_PAIR_CONVERSATION_QUERY}`)
        .all(1, 2, 10, 2, 1, 10, 10) as Array<{
        detail: string;
      }>
    ).map((row) => row.detail);
    const indexUses = plan.filter((detail) =>
      detail.includes("USING INDEX idx_mesh_chat_sender_recipient_ts_id")
    );
    expect(indexUses).toHaveLength(2);
    expect(plan.join("\n")).not.toContain("SCAN mesh_chat");
    // The self-conversation branch is the single-direction statement.
    const selfPlan = (
      db.prepare(`EXPLAIN QUERY PLAN ${MESH_CHAT_SELF_CONVERSATION_QUERY}`).all(1, 1, 10) as Array<{
        detail: string;
      }>
    ).map((row) => row.detail);
    expect(selfPlan.join("\n")).toContain("USING INDEX idx_mesh_chat_sender_recipient_ts_id");
  });
});
