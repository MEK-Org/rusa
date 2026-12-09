import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterAll, describe, expect, it } from "vitest";
import { meshWriterFor } from "../db/fixtures/obligation-store.js";
import { runMigrations } from "../db/migrations/runner.js";
import { ObligationRepository } from "../db/repositories/obligation-repository.js";
import { SqliteInboxRepository } from "../db/repositories/sqlite-inbox-repository.js";
import { FakeProvider } from "../providers/fake-provider.js";
import type { RunResult } from "../providers/types.js";
import { InMemoryActorRepository } from "../repositories/in-memory-actor-repository.js";
import { Actor } from "./actor.js";
import { ActorMesh, type ActorMeshOptions, type SpawnRequest } from "./actor-mesh.js";
import { InMemoryCapabilityGrantStore } from "./capability-grants.js";
import {
  InMemoryEventSourceOwnerStore,
  InMemoryEventSourceSubscriptionStore,
} from "./event-subscriptions.js";
import { attachInboxHints } from "./inbox-hints.js";

const TEST_USER_ID = "usr_test_operator";
const OTHER_USER_ID = "usr_other_operator";

const defaultTestSecretsDir = mkdtempSync(join(tmpdir(), "rusa-voice-memo-preempt-secrets-"));
writeFileSync(join(defaultTestSecretsDir, "gemini-api-key"), "test-gemini-key");

afterAll(() => {
  rmSync(defaultTestSecretsDir, { recursive: true, force: true });
});

function setup(
  runHandler: (
    opts: { signal?: AbortSignal },
    runIndex: number
  ) => Promise<Partial<RunResult>> = () => Promise.resolve({})
) {
  const db = new Database(":memory:");
  runMigrations(db);
  const inboxStore = new SqliteInboxRepository(db);
  const registry = new InMemoryActorRepository();
  const writer = meshWriterFor(db, new ObligationRepository(db), {
    inbox: inboxStore,
    actors: registry,
  });
  let seq = 0;
  let runCount = 0;

  const provider = new FakeProvider((opts) => {
    const idx = ++runCount;
    return runHandler(opts, idx);
  });

  const mesh = new ActorMesh({
    actors: registry,
    principals: {
      getUser: (id: string) =>
        id === TEST_USER_ID || id === OTHER_USER_ID
          ? {
              id,
              kind: "user" as const,
              email: `${id}@example.test`,
              createdAt: "2026-01-01T00:00:00Z",
            }
          : undefined,
    } as unknown as ActorMeshOptions["principals"],
    rootId: "root",
    capabilityGrants: new InMemoryCapabilityGrantStore(),
    maxConcurrent: 2,
    inboxStore,
    writer,
    eventSourceOwners: new InMemoryEventSourceOwnerStore(),
    eventSourceSubscriptions: new InMemoryEventSourceSubscriptionStore(),
    secretsDir: defaultTestSecretsDir,
    idgen: () => `t${++seq}`,
    recordChat: (chat) => chat.id ?? `msg-${++seq}`,
    createActor: (ctx) =>
      new Actor({
        id: ctx.record.id,
        cwd: `/tmp/${ctx.record.id}`,
        modelConfig: [{ provider: provider.providerName }],
        resolveProvider: () => provider,
        mcpServers: [],
        loadSessionId: () => ctx.getRecord()?.sessionId,
        saveSessionId: (id) => registry.patch(ctx.record.id, { sessionId: id }),
        buildPrompt: () => ({ prompt: "test" }),
        gate: ctx.gate,
        beforeRun: ctx.beforeRun,
        admitRun: ctx.admitRun,
        lifecycle: ctx.lifecycle,
        onQueuedRunCancelled: ctx.onQueuedRunCancelled,
        onRuntimeStateChanged: ctx.onRuntimeStateChanged,
        debounceMs: 0,
      }),
  });

  const rawSpawn = mesh.spawn.bind(mesh);
  const workerId = rawSpawn({
    modelConfig: { provider: "fake", model: "fake-model" },
    charter: "voice worker",
    parentId: null,
  } as SpawnRequest);

  return { mesh, inboxStore, workerId };
}

describe("voice memo preemption answered state (#1400)", () => {
  it("presents memo A as already answered and memo B as open when B preempts after a spoken reply", async () => {
    let run1Started!: () => void;
    const run1Ready = new Promise<void>((r) => {
      run1Started = r;
    });
    let run1Aborted = false;
    let run2SeenInbox: ReturnType<SqliteInboxRepository["list"]> | undefined;
    let run2Done!: () => void;
    const run2Finished = new Promise<void>((r) => {
      run2Done = r;
    });

    let ctx!: ReturnType<typeof setup>;
    ctx = setup(async (opts, runIndex) => {
      if (runIndex === 1) {
        // Run 1 sends an early spoken reply into A's voice session, then stays
        // in flight without calling mark_handled until memo B preempts it.
        ctx.mesh.sendMessage(TEST_USER_ID, "Got it, checking now.", ctx.workerId, "voice-sess-1");
        run1Started();
        await new Promise<void>((resolve) => {
          opts.signal?.addEventListener("abort", () => {
            run1Aborted = true;
            resolve();
          });
        });
        return {};
      }
      run2SeenInbox = ctx.inboxStore.list(ctx.workerId);
      run2Done();
      return {};
    });

    // Memo A delivered
    ctx.mesh.sendMessage(
      ctx.workerId,
      "first voice memo",
      TEST_USER_ID,
      "voice-sess-1",
      undefined,
      {
        voice: true,
      }
    );
    await run1Ready;

    // Memo B preempts run 1 before mark_handled
    ctx.mesh.sendMessage(
      ctx.workerId,
      "second voice memo",
      TEST_USER_ID,
      "voice-sess-1",
      undefined,
      {
        voice: true,
      }
    );
    await run2Finished;

    expect(run1Aborted).toBe(true);
    if (!run2SeenInbox) throw new Error("expected replacement run to inspect inbox");
    const entries = run2SeenInbox.entries;
    expect(entries).toHaveLength(2);

    // Newest first: entries[0] is B, entries[1] is A
    const [memoB, memoA] = entries;
    expect(typeof memoA.payload.answeredAt).toBe("string");
    expect(typeof memoA.payload.answeredMessageId).toBe("string");
    expect(memoB.payload.answeredAt).toBeUndefined();
    expect(memoB.payload.answeredMessageId).toBeUndefined();

    const hinted = attachInboxHints([memoA, memoB]);
    expect(hinted[0].hint).toMatch(/already received a spoken reply/i);
    expect(hinted[0].hint).toMatch(/do not re-answer/i);
    expect(hinted[1].hint).toMatch(/Acknowledge immediately/);
  });

  it("leaves memo A open when preempted before the run has replied", async () => {
    let run1Started!: () => void;
    const run1Ready = new Promise<void>((r) => {
      run1Started = r;
    });
    let run1Aborted = false;
    let run2SeenInbox: ReturnType<SqliteInboxRepository["list"]> | undefined;
    let run2Done!: () => void;
    const run2Finished = new Promise<void>((r) => {
      run2Done = r;
    });

    let ctx!: ReturnType<typeof setup>;
    ctx = setup(async (opts, runIndex) => {
      if (runIndex === 1) {
        run1Started();
        await new Promise<void>((resolve) => {
          opts.signal?.addEventListener("abort", () => {
            run1Aborted = true;
            resolve();
          });
        });
        return {};
      }
      run2SeenInbox = ctx.inboxStore.list(ctx.workerId);
      run2Done();
      return {};
    });

    ctx.mesh.sendMessage(
      ctx.workerId,
      "first voice memo",
      TEST_USER_ID,
      "voice-sess-2",
      undefined,
      {
        voice: true,
      }
    );
    await run1Ready;

    ctx.mesh.sendMessage(
      ctx.workerId,
      "second voice memo",
      TEST_USER_ID,
      "voice-sess-2",
      undefined,
      {
        voice: true,
      }
    );
    await run2Finished;

    expect(run1Aborted).toBe(true);
    if (!run2SeenInbox) throw new Error("expected replacement run to inspect inbox");
    const [memoB, memoA] = run2SeenInbox.entries;
    expect(memoA.payload.answeredAt).toBeUndefined();
    expect(memoB.payload.answeredAt).toBeUndefined();

    const hinted = attachInboxHints([memoA, memoB]);
    expect(hinted[0].hint).toMatch(/Acknowledge immediately/);
    expect(hinted[1].hint).toMatch(/Acknowledge immediately/);
  });

  it("scopes answered state to the matching human and sessionId without overwriting an earlier answer", () => {
    const { mesh, inboxStore, workerId } = setup();

    mesh.sendMessage(workerId, "memo A", TEST_USER_ID, "voice-sess-3", undefined, { voice: true });
    // Reply in a different session or to a different user must not mark A answered.
    mesh.sendMessage(TEST_USER_ID, "wrong session", workerId, "other-sess");
    mesh.sendMessage(TEST_USER_ID, "no session", workerId);
    mesh.sendMessage(OTHER_USER_ID, "wrong user", workerId, "voice-sess-3");

    const beforeReply = inboxStore.list(workerId).entries[0];
    expect(beforeReply.payload.answeredAt).toBeUndefined();

    // First reply in matching session marks A answered.
    mesh.sendMessage(TEST_USER_ID, "first reply", workerId, "voice-sess-3");
    const afterFirst = inboxStore.list(workerId).entries[0];
    expect(typeof afterFirst.payload.answeredAt).toBe("string");
    const firstAnsweredAt = afterFirst.payload.answeredAt;
    const firstAnsweredMsgId = afterFirst.payload.answeredMessageId;

    // Second reply in matching session must not overwrite the original answer metadata.
    mesh.sendMessage(TEST_USER_ID, "second reply", workerId, "voice-sess-3");
    const afterSecond = inboxStore.list(workerId).entries[0];
    expect(afterSecond.payload.answeredAt).toBe(firstAnsweredAt);
    expect(afterSecond.payload.answeredMessageId).toBe(firstAnsweredMsgId);
  });
});
