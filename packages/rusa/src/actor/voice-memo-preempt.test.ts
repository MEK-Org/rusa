import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { meshWriterFor } from "../db/fixtures/obligation-store.js";
import { runMigrations } from "../db/migrations/runner.js";
import { ObligationRepository } from "../db/repositories/obligation-repository.js";
import { SqliteInboxRepository } from "../db/repositories/sqlite-inbox-repository.js";
import { FakeProvider } from "../providers/fake-provider.js";
import type { RunResult } from "../providers/types.js";
import { InMemoryActorRepository } from "../repositories/in-memory-actor-repository.js";
import type { InboxEntry } from "../repositories/inbox-repository.js";
import { Actor } from "./actor.js";
import { ActorMesh, type ActorMeshOptions, type SpawnRequest } from "./actor-mesh.js";
import { attachInboxHints } from "./inbox-hints.js";

const TEST_USER_ID = "usr_test_operator";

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
        id === TEST_USER_ID
          ? {
              id,
              kind: "user" as const,
              email: `${id}@example.test`,
              createdAt: "2026-01-01T00:00:00Z",
            }
          : undefined,
    } as unknown as ActorMeshOptions["principals"],
    rootId: "root",
    maxConcurrent: 2,
    inboxStore,
    writer,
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

interface PreemptionOutcome {
  run1Aborted: boolean;
  memoA: InboxEntry;
  memoB: InboxEntry;
}

/**
 * Drive the #1400 boundary: memo A starts run 1, memo B preempts it before
 * mark_handled, and the replacement run lists the inbox. `run1Behavior`
 * controls when run 1's spoken reply leaves relative to the preemption.
 */
async function runPreemptionScenario(
  sessionId: string,
  run1Behavior: "reply-then-block" | "block-only" | "reply-on-abort"
): Promise<PreemptionOutcome> {
  let run1Started!: () => void;
  const run1Ready = new Promise<void>((r) => {
    run1Started = r;
  });
  let run1Aborted = false;
  let run2SeenInbox: InboxEntry[] | undefined;
  let run2Done!: () => void;
  const run2Finished = new Promise<void>((r) => {
    run2Done = r;
  });

  let ctx!: ReturnType<typeof setup>;
  ctx = setup(async (opts, runIndex) => {
    if (runIndex === 1) {
      if (run1Behavior === "reply-then-block") {
        ctx.mesh.sendMessage(TEST_USER_ID, "Got it, checking now.", ctx.workerId, sessionId);
      }
      run1Started();
      await new Promise<void>((resolve) => {
        opts.signal?.addEventListener("abort", () => {
          run1Aborted = true;
          if (run1Behavior === "reply-on-abort") {
            // Run 1's reply was already in flight when memo B preempted it: it
            // lands after B is durably appended but before run 1 exits.
            ctx.mesh.sendMessage(TEST_USER_ID, "Got it, checking now.", ctx.workerId, sessionId);
          }
          resolve();
        });
      });
      return {};
    }
    run2SeenInbox = ctx.inboxStore.list(ctx.workerId).entries;
    run2Done();
    return {};
  });

  ctx.mesh.sendMessage(ctx.workerId, "first voice memo", TEST_USER_ID, sessionId, undefined, {
    voice: true,
  });
  await run1Ready;

  ctx.mesh.sendMessage(ctx.workerId, "second voice memo", TEST_USER_ID, sessionId, undefined, {
    voice: true,
  });
  await run2Finished;

  if (!run2SeenInbox) throw new Error("expected replacement run to inspect inbox");
  // Newest first: memo B, then memo A.
  const [memoB, memoA] = run2SeenInbox;
  return { run1Aborted, memoA, memoB };
}

describe("voice memo preemption answered state (#1400)", () => {
  it("presents memo A as already answered and memo B as open when B preempts after a reply", async () => {
    const { run1Aborted, memoA, memoB } = await runPreemptionScenario(
      "voice-sess-1",
      "reply-then-block"
    );

    expect(run1Aborted).toBe(true);
    expect(typeof memoA.payload.answeredAt).toBe("string");
    expect(typeof memoA.payload.answeredMessageId).toBe("string");
    expect(memoB.payload.answeredAt).toBeUndefined();
    expect(memoB.payload.answeredMessageId).toBeUndefined();

    const [hintA, hintB] = attachInboxHints([memoA, memoB]).map((entry) => entry.hint);
    expect(hintA).toMatch(/already received a reply/i);
    expect(hintA).toMatch(/chatContext/);
    expect(hintB).toMatch(/Acknowledge immediately/);
  });

  it("leaves memo A open when preempted before the run has replied", async () => {
    const { run1Aborted, memoA, memoB } = await runPreemptionScenario("voice-sess-2", "block-only");

    expect(run1Aborted).toBe(true);
    expect(memoA.payload.answeredAt).toBeUndefined();
    expect(memoB.payload.answeredAt).toBeUndefined();

    for (const entry of attachInboxHints([memoA, memoB])) {
      expect(entry.hint).toMatch(/Acknowledge immediately/);
    }
  });

  it("does not stamp the preempting memo when the preempted run's in-flight reply lands after it arrived", async () => {
    const { run1Aborted, memoA, memoB } = await runPreemptionScenario(
      "voice-sess-3",
      "reply-on-abort"
    );

    expect(run1Aborted).toBe(true);
    expect(typeof memoA.payload.answeredAt).toBe("string");
    // Memo B was appended before the late reply landed, but no run had seen it
    // yet, so it must stay open for the replacement run to answer.
    expect(memoB.payload.answeredAt).toBeUndefined();
    expect(memoB.payload.answeredMessageId).toBeUndefined();

    const [hintA, hintB] = attachInboxHints([memoA, memoB]).map((entry) => entry.hint);
    expect(hintA).toMatch(/already received a reply/i);
    expect(hintB).toMatch(/Acknowledge immediately/);
  });
});
