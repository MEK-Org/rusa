import Database from "better-sqlite3";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Actor } from "../../actor/actor.js";
import { ActorMesh } from "../../actor/actor-mesh.js";
import { FakeProvider } from "../../providers/fake-provider.js";
import { InMemoryActorRepository } from "../../repositories/in-memory-actor-repository.js";
import type { InboxEntry, InboxPayload } from "../../repositories/inbox-repository.js";
import { meshWriterFor } from "../fixtures/obligation-store.js";
import { actorInbox } from "../migrations/0003_actor_inbox.js";
import { actorInboxSeen } from "../migrations/0012_actor_inbox_seen.js";
import { actorInboxHandledNote } from "../migrations/0015_actor_inbox_handled_note.js";
import { runMigrations } from "../migrations/runner.js";
import { Repositories } from "./index.js";
import { ObligationRepository } from "./obligation-repository.js";
import { SqliteInboxRepository } from "./sqlite-inbox-repository.js";

describe("SqliteInboxRepository", () => {
  it("treats an already-persisted deterministic id as an idempotent no-op", () => {
    const first = store.append([
      {
        id: "github-delivery:actor-a",
        actorId: "actor-a",
        source: "github_issue:dummy-org/dummy-repoISSUE_NUM",
        payload: { type: "issue_comment.created", commentId: 1 },
      },
    ]);
    const retry = store.append([
      {
        id: "github-delivery:actor-a",
        actorId: "actor-a",
        source: "github_issue:dummy-org/dummy-repoISSUE_NUM",
        payload: { type: "issue_comment.created", commentId: 1 },
      },
    ]);

    expect(first).toHaveLength(1);
    expect(retry).toEqual([]);
    expect(store.list("actor-a").entries).toHaveLength(1);
  });

  let db: Database.Database;
  let store: SqliteInboxRepository;

  beforeEach(() => {
    db = new Database(":memory:");
    actorInbox.up(db);
    actorInboxSeen.up(db);
    actorInboxHandledNote.up(db);
    store = new SqliteInboxRepository(db, () => new Date("2026-07-13T12:00:00.000Z"));
  });

  it("lists handled activity per durable entry instead of inferring a timestamp batch", () => {
    store.append([
      {
        id: "handled-a",
        actorId: "actor-a",
        source: "mesh:one",
        payload: { type: "mesh.message" },
      },
      {
        id: "handled-b",
        actorId: "actor-a",
        source: "mesh:two",
        payload: { type: "mesh.message" },
      },
    ]);
    const sameMoment = new Date("2026-07-13T12:05:00.000Z");
    store.markHandled("actor-a", ["handled-a", "handled-b"], sameMoment, "done");

    expect(store.listRecentHandledEntries()).toMatchObject([
      { id: "handled-b", source: "mesh:two", handledNote: "done" },
      { id: "handled-a", source: "mesh:one", handledNote: "done" },
    ]);
  });

  it("appends atomically and lists actor-bound entries newest first with opaque pagination", () => {
    store.append([
      {
        id: "a",
        actorId: "actor-a",
        source: "github_issue:dummy-org/dummy-repoISSUE_NUM",
        deliveredAt: new Date("2026-07-13T11:00:00Z"),
        payload: { type: "issue_comment.created", commentId: 1 },
      },
      {
        id: "b",
        actorId: "actor-a",
        source: "github_issue:dummy-org/dummy-repoISSUE_NUM",
        deliveredAt: new Date("2026-07-13T12:00:00Z"),
        payload: { type: "issue_comment.created", commentId: 2 },
      },
      {
        id: "foreign",
        actorId: "actor-b",
        source: "github_pr:dummy-org/dummy-repoISSUE_NUM",
        payload: { type: "pull_request.synchronize" },
      },
    ]);

    const first = store.list("actor-a", { limit: 1 });
    expect(first.entries.map((entry) => entry.id)).toEqual(["b"]);
    expect(first.unhandledCount).toBe(2);
    expect(first.nextCursor).toEqual(expect.any(String));

    const second = store.list("actor-a", { limit: 1, cursor: first.nextCursor ?? undefined });
    expect(second.entries.map((entry) => entry.id)).toEqual(["a"]);
    expect(second.nextCursor).toBeNull();
    expect(store.read("actor-a", "foreign")).toBeNull();
  });

  it("selects the exact queued-card item responsive first, then earliest, without page truncation", () => {
    store.append([
      {
        id: "normal-oldest",
        actorId: "actor-a",
        source: "chat",
        deliveredAt: new Date("2026-07-01T00:00:00Z"),
        payload: { type: "message" },
      },
      ...Array.from({ length: 100 }, (_, index) => ({
        id: `newer-${index}`,
        actorId: "actor-a",
        source: "chat",
        deliveredAt: new Date(`2026-07-02T${String(index % 24).padStart(2, "0")}:00:00Z`),
        payload: { type: "message" },
      })),
      {
        id: "responsive-late",
        actorId: "actor-a",
        source: "chat",
        deliveredAt: new Date("2026-07-03T00:00:00Z"),
        payload: { type: "message", priority: "responsive" },
      },
      {
        id: "responsive-earlier",
        actorId: "actor-a",
        source: "chat",
        deliveredAt: new Date("2026-07-02T00:00:00Z"),
        payload: { type: "message", priority: "responsive" },
      },
    ]);

    expect(store.selectPrioritizedUnhandled("actor-a")?.id).toBe("responsive-earlier");
    store.markHandled("actor-a", ["responsive-earlier"]);
    expect(store.selectPrioritizedUnhandled("actor-a")?.id).toBe("responsive-late");
    store.markHandled("actor-a", ["responsive-late"]);
    expect(store.selectPrioritizedUnhandled("actor-a")?.id).toBe("normal-oldest");
  });

  it("rolls back an append batch when any payload is invalid", () => {
    expect(() =>
      store.append([
        { id: "good", actorId: "a", source: "chat", payload: { type: "message.created" } },
        // Runtime validation protects callers outside TypeScript.
        { id: "bad", actorId: "a", source: "chat", payload: {} as never },
      ])
    ).toThrow(/payload\.type/);
    expect(store.countUnhandled("a")).toBe(0);
  });

  it("accepts only the two delivery roles", () => {
    // This repository is the only validateInboxPayload caller, so a validator
    // that refused a valid role would otherwise surface only in production.
    const role = (id: string, deliveryRole: string) => ({
      id,
      actorId: "a",
      source: "chat",
      payload: { type: "m", deliveryRole } as never,
    });
    expect(store.append([role("o", "owner"), role("s", "subscriber")])).toHaveLength(2);
    expect(() => store.append([role("bad-role", "directed")])).toThrow(/payload\.deliveryRole/);
    expect(store.read("a", "bad-role")).toBeNull();
  });

  it("markHandled is owner-checked, all-or-nothing, and preserves the first timestamp", () => {
    store.append([
      { id: "a1", actorId: "a", source: "chat", payload: { type: "message.created" } },
      { id: "a2", actorId: "a", source: "chat", payload: { type: "message.created" } },
      { id: "b1", actorId: "b", source: "chat", payload: { type: "message.created" } },
    ]);
    expect(() => store.markHandled("a", ["a1", "b1"])).toThrow("inbox entry not found");
    expect(store.countUnhandled("a")).toBe(2);

    const firstAt = new Date("2026-07-13T13:00:00Z");
    expect(store.markHandled("a", ["a1", "a2"], firstAt)).toEqual([
      { id: "a1", handledAt: firstAt, alreadyHandled: false },
      { id: "a2", handledAt: firstAt, alreadyHandled: false },
    ]);
    const repeated = store.markHandled("a", ["a1"], new Date("2026-07-13T14:00:00Z"));
    expect(repeated).toEqual([{ id: "a1", handledAt: firstAt, alreadyHandled: true }]);
  });

  it("persists the optional addressed note with the first handled stamp", () => {
    store.append([
      { id: "note", actorId: "a", source: "chat", payload: { type: "message.created" } },
    ]);
    store.markHandled("a", ["note"], undefined, "  Follow-up sent to the operator.  ");

    expect(store.read("a", "note")?.handledNote).toBe("Follow-up sent to the operator.");
    store.markHandled("a", ["note"], undefined, "A later note must not overwrite it.");
    expect(store.read("a", "note")?.handledNote).toBe("Follow-up sent to the operator.");
  });

  it("atomically marks only unhandled unseen entries and preserves the first seen_at", () => {
    store.append([
      { id: "a1", actorId: "a", source: "chat", payload: { type: "message.created" } },
      { id: "a2", actorId: "a", source: "chat", payload: { type: "message.created" } },
      { id: "b1", actorId: "b", source: "chat", payload: { type: "message.created" } },
    ]);
    store.markHandled("a", ["a2"]);
    expect(store.actorsWithUnseen()).toEqual([
      { actorId: "a", priority: "normal" },
      { actorId: "b", priority: "normal" },
    ]);

    const firstAt = new Date("2026-07-13T13:00:00Z");
    expect(store.markSeen("a", store.unseenEntryIds("a"), firstAt)).toMatchObject([
      { id: "a1", actorId: "a", seenAt: firstAt, handledAt: null },
    ]);
    expect(store.markSeen("a", ["a1"], new Date("2026-07-13T14:00:00Z"))).toEqual([]);
    expect(store.read("a", "a1")?.seenAt).toEqual(firstAt);
    expect(store.read("a", "a2")?.seenAt).toBeNull();
    expect(store.read("b", "b1")?.seenAt).toBeNull();
    expect(store.actorsWithUnseen()).toEqual([{ actorId: "b", priority: "normal" }]);
  });

  it("lists an actor's unseen unhandled ids in delivery order, and stamps only named ones", () => {
    store.append([
      { id: "late", actorId: "a", source: "chat", payload: { type: "message.created" } },
      {
        id: "early",
        actorId: "a",
        source: "chat",
        deliveredAt: new Date("2026-07-13T11:00:00Z"),
        payload: { type: "message.created" },
      },
      { id: "done", actorId: "a", source: "chat", payload: { type: "message.created" } },
      { id: "theirs", actorId: "b", source: "chat", payload: { type: "message.created" } },
    ]);
    store.markHandled("a", ["done"]);
    expect(store.unseenEntryIds("a")).toEqual(["early", "late"]);

    expect(store.markSeen("a", ["late", "done", "theirs"]).map((e) => e.id)).toEqual(["late"]);
    expect(store.unseenEntryIds("a")).toEqual(["early"]);
    expect(store.unseenEntryIds("b")).toEqual(["theirs"]);
    expect(store.markSeen("a", [])).toEqual([]);
    expect(store.unseenEntryIds("a")).toEqual(["early"]);
  });

  it("stamps answered state only on seen, unhandled voice memos from that human and session (#1400)", () => {
    const voice = (id: string, fromId: string, sessionId: string): InboxPayload => ({
      type: "human.voice",
      messageId: `m-${id}`,
      fromId,
      sessionId,
    });
    store.append([
      { id: "memo", actorId: "a", source: "mesh:u1", payload: voice("memo", "u1", "s1") },
      { id: "done", actorId: "a", source: "mesh:u1", payload: voice("done", "u1", "s1") },
      {
        id: "text",
        actorId: "a",
        source: "mesh:u1",
        payload: { type: "mesh.message", fromId: "u1", sessionId: "s1" },
      },
      { id: "session", actorId: "a", source: "mesh:u1", payload: voice("session", "u1", "s2") },
      { id: "human", actorId: "a", source: "mesh:u2", payload: voice("human", "u2", "s1") },
      { id: "theirs", actorId: "b", source: "mesh:u1", payload: voice("theirs", "u1", "s1") },
    ]);
    store.markHandled("a", ["done"]);
    store.markSeen("a", store.unseenEntryIds("a"));
    store.markSeen("b", store.unseenEntryIds("b"));
    // Delivered after the seen mark: no run has been shown it yet.
    store.append([
      { id: "unseen", actorId: "a", source: "mesh:u1", payload: voice("unseen", "u1", "s1") },
    ]);

    const firstAt = new Date("2026-07-13T13:00:00Z");
    expect(store.markVoiceSessionAnswered("a", "u1", "s1", "reply-1", firstAt)).toBe(1);
    expect(store.read("a", "memo")?.payload).toMatchObject({
      type: "human.voice",
      messageId: "m-memo",
      answeredAt: firstAt.toISOString(),
      answeredMessageId: "reply-1",
    });
    for (const id of ["done", "text", "session", "human", "unseen"]) {
      expect(store.read("a", id)?.payload.answeredAt).toBeUndefined();
    }
    expect(store.read("b", "theirs")?.payload.answeredAt).toBeUndefined();

    // A later reply keeps the first answer and stamps the memo once it is seen.
    store.markSeen("a", ["unseen"]);
    const laterAt = new Date("2026-07-13T14:00:00Z");
    expect(store.markVoiceSessionAnswered("a", "u1", "s1", "reply-2", laterAt)).toBe(1);
    expect(store.read("a", "memo")?.payload).toMatchObject({
      answeredAt: firstAt.toISOString(),
      answeredMessageId: "reply-1",
    });
    expect(store.read("a", "unseen")?.payload).toMatchObject({
      answeredAt: laterAt.toISOString(),
      answeredMessageId: "reply-2",
    });
  });

  it("promotes recovery priority when any qualifying entry is responsive", () => {
    store.append([
      { id: "a-normal", actorId: "a", source: "chat", payload: { type: "normal" } },
      {
        id: "a-responsive",
        actorId: "a",
        source: "chat",
        payload: { type: "responsive", priority: "responsive" },
      },
      { id: "b-normal", actorId: "b", source: "chat", payload: { type: "normal" } },
    ]);

    expect(store.actorsWithUnhandled()).toEqual([
      { actorId: "a", priority: "responsive" },
      { actorId: "b", priority: "normal" },
    ]);
    expect(store.actorsWithUnseen()).toEqual([
      { actorId: "a", priority: "responsive" },
      { actorId: "b", priority: "normal" },
    ]);

    store.markHandled("a", ["a-responsive"]);
    expect(store.actorsWithUnhandled()).toContainEqual({ actorId: "a", priority: "normal" });
  });

  describe("onItemsAppended", () => {
    const entry = (id: string, actorId = "actor-a") => ({
      id,
      actorId,
      source: "chat",
      payload: { type: "message.created" },
    });

    it("notifies every subscriber with exactly the committed rows, after commit", () => {
      const seen: Array<{ items: readonly InboxEntry[]; persisted: number }> = [];
      const first = vi.fn((items: readonly InboxEntry[]) => {
        // The listener reads durable state: the rows it was told about are
        // already visible, so an immediate turnaround read cannot miss them.
        seen.push({ items, persisted: store.countUnhandled("actor-a") });
      });
      const second = vi.fn();
      store.onItemsAppended(first);
      store.onItemsAppended(second);

      // The duplicate id is a no-op insert and must not be announced.
      store.append([entry("dup")]);
      first.mockClear();
      second.mockClear();
      seen.length = 0;

      const inserted = store.append([entry("dup"), entry("x"), entry("y")]);

      expect(inserted.map((row) => row.id)).toEqual(["x", "y"]);
      expect(first).toHaveBeenCalledTimes(1);
      expect(second).toHaveBeenCalledTimes(1);
      expect(seen).toEqual([{ items: inserted, persisted: 3 }]);
      expect(second).toHaveBeenCalledWith(inserted);
      expect(store.list("actor-a", { status: "all" }).entries.map((row) => row.id)).toEqual([
        "y",
        "x",
        "dup",
      ]);
    });

    it("emits nothing when the batch is empty or every row was already present", () => {
      const listener = vi.fn();
      store.onItemsAppended(listener);
      store.append([entry("known")]);
      listener.mockClear();

      expect(store.append([])).toEqual([]);
      expect(store.append([entry("known")])).toEqual([]);
      expect(listener).not.toHaveBeenCalled();
    });

    it("deduplicates same-batch IDs so exactly the committed row is returned and emitted", () => {
      const listener = vi.fn();
      store.onItemsAppended(listener);

      const inserted = store.append([
        { id: "batch-dup", actorId: "actor-a", source: "chat", payload: { type: "first" } },
        { id: "batch-dup", actorId: "actor-b", source: "webhook", payload: { type: "second" } },
      ]);

      expect(inserted).toHaveLength(1);
      expect(inserted[0]).toMatchObject({
        id: "batch-dup",
        actorId: "actor-a",
        source: "chat",
        payload: { type: "first" },
      });
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith(inserted);
      expect(store.read("actor-a", "batch-dup")).toMatchObject({
        id: "batch-dup",
        actorId: "actor-a",
        payload: { type: "first" },
      });
      expect(store.read("actor-b", "batch-dup")).toBeNull();
    });

    it("emits nothing when validation rejects the batch before any write", () => {
      const listener = vi.fn();
      store.onItemsAppended(listener);

      expect(() =>
        store.append([entry("good"), { ...entry("bad"), payload: {} as never }])
      ).toThrow(/payload\.type/);
      expect(listener).not.toHaveBeenCalled();
      expect(store.countUnhandled("actor-a")).toBe(0);
    });

    it("emits nothing when the write transaction itself rolls back", () => {
      // A test-only trigger makes the second row fail mid-transaction so the
      // whole batch, including the already-inserted first row, is rolled back.
      db.exec(
        `CREATE TRIGGER reject_poison BEFORE INSERT ON actor_inbox_entries
         WHEN NEW.source = 'poison' BEGIN SELECT RAISE(ABORT, 'poison row'); END`
      );
      const listener = vi.fn();
      store.onItemsAppended(listener);

      expect(() => store.append([entry("good"), { ...entry("bad"), source: "poison" }])).toThrow(
        /poison row/
      );
      expect(listener).not.toHaveBeenCalled();
      expect(store.list("actor-a", { status: "all" }).entries).toEqual([]);
      expect(store.actorsWithUnhandled()).toEqual([]);
    });

    it("refuses to append inside an enclosing transaction rather than defer notice to boot", () => {
      // Nested in an outer transaction the write would be only a savepoint,
      // so the after-commit notification could never be honest, and the only
      // reconciliation of a silently deferred row is the next boot/resume
      // sweep. Fail loudly before any write instead.
      const listener = vi.fn();
      store.onItemsAppended(listener);

      expect(() =>
        db.transaction(() => {
          store.append([entry("nested")]);
        })()
      ).toThrow(/enclosing transaction/);
      expect(listener).not.toHaveBeenCalled();
      expect(store.list("actor-a", { status: "all" }).entries).toEqual([]);
      expect(store.actorsWithUnhandled()).toEqual([]);
      expect(db.inTransaction).toBe(false);
    });

    it.each([
      ["markHandled", () => store.markHandled("actor-a", ["held"])],
      ["replaceEntries", () => store.replaceEntries("actor-a", ["held"], "replaced", [])],
    ])("refuses %s inside an enclosing transaction that is not a write's (#1289)", (_, mark) => {
      // The outer caller would decide the write's fate after its handled
      // notice had already fired.
      store.append([entry("held")]);
      const listener = vi.fn();
      store.onItemsHandled(listener);

      expect(() => db.transaction(mark)()).toThrow(/enclosing transaction/);
      expect(listener).not.toHaveBeenCalled();
      expect(store.read("actor-a", "held")?.handledAt).toBeNull();
      expect(db.inTransaction).toBe(false);
    });

    it("stops notifying an unsubscribed listener while others keep receiving", () => {
      const stays = vi.fn();
      const leaves = vi.fn();
      const unsubscribe = store.onItemsAppended(leaves);
      store.onItemsAppended(stays);

      store.append([entry("one")]);
      unsubscribe();
      unsubscribe();
      store.append([entry("two")]);

      expect(leaves).toHaveBeenCalledTimes(1);
      expect(stays).toHaveBeenCalledTimes(2);
    });

    it("contains a throwing subscriber: the write stands and later subscribers still run", () => {
      const errors: unknown[] = [];
      store.setListenerErrorHandler((error) => errors.push(error));
      const after = vi.fn();
      store.onItemsAppended(() => {
        throw new Error("listener boom");
      });
      store.onItemsAppended(after);

      const inserted = store.append([entry("kept")]);

      expect(inserted.map((row) => row.id)).toEqual(["kept"]);
      expect(after).toHaveBeenCalledWith(inserted);
      expect(errors).toHaveLength(1);
      expect((errors[0] as Error).message).toBe("listener boom");
      expect(store.read("actor-a", "kept")?.handledAt).toBeNull();
      expect(store.actorsWithUnhandled()).toEqual([{ actorId: "actor-a", priority: "normal" }]);
    });

    it("reaches the journal the composition root wires, not only a test hook", () => {
      // Repositories owns the concrete instance and exposes exactly this seam,
      // which runStart points at the application logger; a listener failure is
      // therefore recorded in the running service, not silently dropped.
      const repositories = new Repositories(db);
      const journaled: unknown[] = [];
      repositories.setInboxListenerErrorHandler((error) => journaled.push(error));
      repositories.inbox.onItemsAppended(() => {
        throw new Error("listener boom");
      });

      const inserted = repositories.inbox.append([entry("kept-by-container")]);

      expect(inserted.map((row) => row.id)).toEqual(["kept-by-container"]);
      expect(journaled).toHaveLength(1);
      expect((journaled[0] as Error).message).toBe("listener boom");
    });

    it("contains a throwing error reporter: write stands and later subscribers still run", () => {
      store.setListenerErrorHandler(() => {
        throw new Error("reporter exploded");
      });
      const after = vi.fn();
      store.onItemsAppended(() => {
        throw new Error("listener failed");
      });
      store.onItemsAppended(after);

      let inserted: InboxEntry[] = [];
      expect(() => {
        inserted = store.append([entry("kept-despite-reporter-throw")]);
      }).not.toThrow();

      expect(inserted.map((row) => row.id)).toEqual(["kept-despite-reporter-throw"]);
      expect(after).toHaveBeenCalledWith(inserted);
      expect(store.read("actor-a", "kept-despite-reporter-throw")?.handledAt).toBeNull();
    });

    it("recovers through actorsWithUnhandled() when no notification was delivered", () => {
      // Rows written before any listener existed, or whose callback was
      // dropped, are still found by the durable boot reconciliation query.
      store.append([entry("before-subscribe")]);
      const dropped = vi.fn(() => {
        throw new Error("dropped");
      });
      store.onItemsAppended(dropped);
      store.append([entry("dropped-callback", "actor-b")]);
      expect(dropped).toHaveBeenCalledTimes(1);

      const reopened = new SqliteInboxRepository(db);
      expect(reopened.actorsWithUnhandled()).toEqual([
        { actorId: "actor-a", priority: "normal" },
        { actorId: "actor-b", priority: "normal" },
      ]);
      expect(reopened.list("actor-a").entries.map((row) => row.id)).toEqual(["before-subscribe"]);
      expect(reopened.list("actor-b").entries.map((row) => row.id)).toEqual(["dropped-callback"]);
    });
  });

  describe("onItemsHandled", () => {
    const entry = (id: string, actorId = "actor-a") => ({
      id,
      actorId,
      source: "chat",
      payload: { type: "message.created" },
    });

    it("notifies subscribers with actorId and results when markHandled is called", () => {
      store.append([entry("h-1"), entry("h-2")]);
      const listener = vi.fn();
      store.onItemsHandled(listener);

      const handled = store.markHandled("actor-a", ["h-1"], undefined, "resolved");

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith("actor-a", handled);
      expect(handled).toEqual([{ id: "h-1", handledAt: expect.any(Date), alreadyHandled: false }]);
    });

    it("notifies subscribers when replaceEntries marks entries handled", () => {
      store.append([entry("orig")]);
      const listener = vi.fn();
      store.onItemsHandled(listener);

      const { handled } = store.replaceEntries("actor-a", ["orig"], "delegated", [entry("repl")]);

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith("actor-a", handled);
      expect(handled[0]?.id).toBe("orig");
    });

    it("stops notifying after unsubscribing", () => {
      store.append([entry("unsub-1"), entry("unsub-2")]);
      const listener = vi.fn();
      const unsubscribe = store.onItemsHandled(listener);

      store.markHandled("actor-a", ["unsub-1"]);
      expect(listener).toHaveBeenCalledTimes(1);

      unsubscribe();
      store.markHandled("actor-a", ["unsub-2"]);
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it("isolates throwing listeners and reports through the listener error handler", () => {
      store.append([entry("err-1")]);
      const errors: unknown[] = [];
      const throwing = vi.fn(() => {
        throw new Error("listener boom");
      });
      const surviving = vi.fn();

      store.setListenerErrorHandler((err) => errors.push(err));
      store.onItemsHandled(throwing);
      store.onItemsHandled(surviving);

      const handled = store.markHandled("actor-a", ["err-1"]);
      expect(throwing).toHaveBeenCalledTimes(1);
      expect(surviving).toHaveBeenCalledWith("actor-a", handled);
      expect(errors).toHaveLength(1);
      expect((errors[0] as Error).message).toBe("listener boom");
    });
  });

  it("handled_at changes only through actor mark_handled", async () => {
    vi.useFakeTimers();
    // The mesh marks seen through its writer, which needs the whole schema.
    const db = new Database(":memory:");
    runMigrations(db);
    const store = new SqliteInboxRepository(db, () => new Date("2026-07-13T12:00:00.000Z"));
    store.append([
      { id: "entry", actorId: "actor", source: "chat", payload: { type: "message.created" } },
    ]);

    // Delivery, list, and read are mechanically observed but do not acknowledge.
    store.list("actor");
    store.read("actor", "entry");
    store.countUnhandled("actor");
    store.actorsWithUnhandled();
    store.list("actor", { status: "all" });

    // Exercise run start/end, boot recovery, and retire/retention wiring.
    const registry = new InMemoryActorRepository();
    const mesh = new ActorMesh({
      actors: registry,
      inboxStore: store,
      writer: meshWriterFor(db, new ObligationRepository(db), { inbox: store, actors: registry }),
      createActor: () => {
        throw new Error("not used");
      },
    });
    const actor = new Actor({
      id: "actor",
      cwd: "/tmp/actor-inbox-invariant",
      modelConfig: [{ provider: "fake" }],
      resolveProvider: () => new FakeProvider(),
      mcpServers: [],
      loadSessionId: () => undefined,
      saveSessionId: () => {},
      buildPrompt: () => ({ prompt: "Read inbox" }),
      lifecycle: mesh.lifecycleFor("actor"),
      debounceMs: 1,
    });
    mesh.adopt(
      {
        id: "actor",
        charter: "test invariant",
        parentId: null,
        executionConfig: { unsandboxed: true },
        status: "active",
        createdAt: "2026-07-13T12:00:00Z",
      },
      actor
    );
    mesh.reconcileInbox();
    await vi.advanceTimersByTimeAsync(2);
    mesh.retire("actor");
    expect(
      (
        db.prepare("SELECT handled_at FROM actor_inbox_entries WHERE id = 'entry'").get() as {
          handled_at: string | null;
        }
      ).handled_at
    ).toBeNull();

    store.markHandled("actor", ["entry"]);
    expect(
      (
        db.prepare("SELECT handled_at FROM actor_inbox_entries WHERE id = 'entry'").get() as {
          handled_at: string | null;
        }
      ).handled_at
    ).toBe("2026-07-13T12:00:00.000Z");
    vi.useRealTimers();
  });

  describe("replaceEntries (#748)", () => {
    const entry = (id: string, actorId = "actor-a") => ({
      id,
      actorId,
      source: "chat",
      payload: { type: "message.created" },
    });

    it("atomically marks entries handled with audit note and appends replacements", () => {
      store.append([entry("orig-1"), entry("orig-2")]);
      const appendedListener = vi.fn();
      store.onItemsAppended(appendedListener);

      const result = store.replaceEntries("actor-a", ["orig-1"], "released for re-handling", [
        entry("orig-1-replacement"),
      ]);

      expect(result.handled).toEqual([
        {
          id: "orig-1",
          handledAt: new Date("2026-07-13T12:00:00.000Z"),
          alreadyHandled: false,
        },
      ]);
      expect(result.replacements).toHaveLength(1);
      expect(result.replacements[0].id).toBe("orig-1-replacement");

      // Original is handled with note
      const orig = store.read("actor-a", "orig-1");
      expect(orig?.handledAt).toEqual(new Date("2026-07-13T12:00:00.000Z"));
      expect(orig?.handledNote).toBe("released for re-handling");

      // Untouched entry remains unhandled
      expect(store.read("actor-a", "orig-2")?.handledAt).toBeNull();

      // Replacement is inserted and unhandled
      const repl = store.read("actor-a", "orig-1-replacement");
      expect(repl?.handledAt).toBeNull();
      expect(repl?.seenAt).toBeNull();

      // Advisory notification received the inserted replacement
      expect(appendedListener).toHaveBeenCalledTimes(1);
      expect(appendedListener).toHaveBeenCalledWith(result.replacements);
    });

    it("rolls back the handled mark when a replacement insert conflicts inside the transaction", () => {
      store.append([entry("orig-1"), entry("orig-2")]);
      const appendedListener = vi.fn();
      store.onItemsAppended(appendedListener);

      // Reusing an existing id passes validation, so the UPDATE runs inside the
      // transaction before ON CONFLICT DO NOTHING inserts 0 rows and throws.
      expect(() =>
        store.replaceEntries("actor-a", ["orig-1"], "released for re-handling", [entry("orig-2")])
      ).toThrow("failed to insert all replacement inbox entries");

      const orig = store.read("actor-a", "orig-1");
      expect(orig?.handledAt).toBeNull();
      expect(orig?.handledNote).toBeNull();
      expect(store.read("actor-a", "orig-2")?.handledAt).toBeNull();
      expect(appendedListener).not.toHaveBeenCalled();
    });

    it("rejects an invalid replacement payload before touching the originals", () => {
      store.append([entry("orig-1")]);
      const appendedListener = vi.fn();
      store.onItemsAppended(appendedListener);

      // Payload validation runs before the transaction opens.
      expect(() =>
        store.replaceEntries("actor-a", ["orig-1"], "released for re-handling", [
          {
            actorId: "actor-a",
            source: "chat",
            payload: "invalid-not-an-object" as unknown as InboxPayload,
          },
        ])
      ).toThrow(/inbox payload must be an object/i);

      // The original entry was NOT marked handled — it remains unhandled
      const orig = store.read("actor-a", "orig-1");
      expect(orig?.handledAt).toBeNull();
      expect(orig?.handledNote).toBeNull();

      // No listeners were called
      expect(appendedListener).not.toHaveBeenCalled();
    });

    it("rejects when target entry is not found and rolls back any insertions", () => {
      store.append([entry("orig-1")]);
      const appendedListener = vi.fn();
      store.onItemsAppended(appendedListener);

      expect(() =>
        store.replaceEntries("actor-a", ["non-existent-id"], "released", [entry("repl-1")])
      ).toThrow("inbox entry not found");

      expect(store.read("actor-a", "repl-1")).toBeNull();
      expect(appendedListener).not.toHaveBeenCalled();
    });
  });
});
