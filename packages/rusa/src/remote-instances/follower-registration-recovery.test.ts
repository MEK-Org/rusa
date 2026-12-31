import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { type ActorFactoryContext, ActorMesh } from "../actor/actor-mesh.js";
import type { ActorRecord } from "../actor/actor-record.js";
import { InMemoryCapabilityGrantStore } from "../actor/capability-grants.js";
import {
  InMemoryEventSourceOwnerStore,
  InMemoryEventSourceSubscriptionStore,
} from "../actor/event-subscriptions.js";
import { ExternalRootDriver } from "../actor/external-root-driver.js";
import { meshWriterFor } from "../db/fixtures/obligation-store.js";
import { runMigrations } from "../db/migrations/runner.js";
import { ObligationRepository } from "../db/repositories/obligation-repository.js";
import { PrincipalRepository } from "../db/repositories/principal-repository.js";
import { SqliteInboxRepository } from "../db/repositories/sqlite-inbox-repository.js";
import type { Logger } from "../observability/logger.js";
import { InMemoryActorRepository } from "../repositories/in-memory-actor-repository.js";
import { ActorHandle } from "./actor-handle.js";
import {
  type FollowerActorCommand,
  type FollowerCommand,
  type FollowerEvent,
  FollowerHub,
} from "./follower-hub.js";
import { FollowerInstance } from "./follower-instance.js";
import { registerFollowerRegistrationRecovery } from "./follower-registration-recovery.js";
import { readRunMaterial, runMaterialListener } from "./leader-run-material.js";
import {
  INSTANCE_PROTOCOL_VERSION,
  type ProviderFactory,
  WORKSPACE_SWEEP_CAPABILITY,
} from "./protocol.js";
import { RemoteInstance } from "./remote-instance.js";
import { FollowerRunMaterial, RUN_MATERIAL_ROOT, RunMaterialStore } from "./run-material.js";

const homes: string[] = [];
const hubs: FollowerHub[] = [];
const followers: FollowerInstance[] = [];
const inboxDatabases: Array<{ close: () => void }> = [];
const cleanups: Array<() => void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const follower of followers.splice(0)) follower.close();
  await Promise.all(hubs.splice(0).map((hub) => hub.close()));
  for (const inboxDatabase of inboxDatabases.splice(0)) inboxDatabase.close();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function testLogger(records: Array<{ event: string; fields?: Record<string, unknown> }>): Logger {
  let logger!: Logger;
  const write = (event: string, fields?: Record<string, unknown>) =>
    records.push({ event, fields });
  logger = { debug: write, info: write, warn: write, error: write, child: () => logger };
  return logger;
}

async function eventually(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for relaunch recovery");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("follower registration recovery", () => {
  it("recovers one gap wake through replacement registration without a second dispatch (#891)", async () => {
    const home = mkdtempSync(join(tmpdir(), "rusa-follower-relaunch-"));
    homes.push(home);
    const token = randomBytes(32).toString("hex");
    const records: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    const log = testLogger(records);
    const hub = new FollowerHub(token, { logger: log });
    hubs.push(hub);
    const origin = await hub.listen("127.0.0.1", 0);
    const post = (path: string, body: object) =>
      fetch(`${origin}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const register = async (generation: string) => {
      const response = await post("/register", {
        id: "relaunch-follower",
        platform: process.platform,
        pid: process.pid,
        generation,
        protocolVersion: INSTANCE_PROTOCOL_VERSION,
      });
      expect(response.status).toBe(200);
      return {
        id: "relaunch-follower",
        ...((await response.json()) as { session: string }),
      };
    };

    const actors = new InMemoryActorRepository();
    const inboxDb = new Database(":memory:");
    runMigrations(inboxDb);
    inboxDatabases.push(inboxDb);
    const inboxStore = new SqliteInboxRepository(inboxDb);
    const writer = meshWriterFor(inboxDb, new ObligationRepository(inboxDb), {
      inbox: inboxStore,
      actors,
    });
    const principals = new PrincipalRepository(inboxDb);
    principals.createUser({ email: "operator@example.test", createdAt: "t" });
    const lifecycle: Array<{ type: "start" | "end"; runId: string; terminal?: unknown }> = [];
    const provider: ProviderFactory = (_bridge, _options, selected) => ({
      name: "relaunch-fixture",
      providerName: "relaunch-fixture",
      model: selected?.model,
      async run() {
        return { success: true, output: "recovered", exitCode: 0 };
      },
    });
    const mesh = new ActorMesh({
      actors,
      principals,
      rootId: "root",
      inboxStore,
      writer,
      eventSourceOwners: new InMemoryEventSourceOwnerStore(),
      eventSourceSubscriptions: new InMemoryEventSourceSubscriptionStore(),
      capabilityGrants: new InMemoryCapabilityGrantStore(),
      recordChat: () => "message",
      createActor: (context) => {
        const target = context.record.executionConfig?.executionTarget;
        if (!target) throw new Error("relaunch fixture worker lacks a follower target");
        context.lifecycle.add({
          onStart: (event) => {
            lifecycle.push({ type: "start", runId: event.runId });
          },
          onEnd: (event) => {
            lifecycle.push({ type: "end", runId: event.runId, terminal: event.terminal });
          },
        });
        return new ActorHandle({
          host: hub.createHost(target, context.record.id),
          context,
          bootstrap: {
            id: context.record.id,
            cwd: home,
            modelConfig: context.record.modelConfig,
            providerOptions: { delayMs: 0 },
          },
          snapshot: () => ({ record: context.record, prompt: "relaunch recovery fixture" }),
          saveSession: () => {},
          onFailure: () => {},
          logger: log,
        });
      },
    });
    const root = {
      id: "root",
      parentId: null,
      charter: "root",
      executionConfig: { unsandboxed: true },
      status: "active" as const,
      createdAt: new Date().toISOString(),
    };
    actors.upsert(root);
    mesh.adopt(root, new ExternalRootDriver("root"));
    const worker = {
      id: "relaunch-worker",
      parentId: "root",
      charter: "recover durable gap work",
      executionConfig: { executionTarget: "relaunch-follower" },
      modelConfig: [{ provider: "relaunch-fixture", model: "test" }],
      status: "active" as const,
      createdAt: new Date().toISOString(),
    };
    actors.upsert(worker);
    const unregisterRecovery = registerFollowerRegistrationRecovery({ actors, hub, log, mesh });
    cleanups.push(unregisterRecovery);

    const aEvents: FollowerEvent[] = [];
    const followerA = new FollowerInstance(
      join(home, "follower-a"),
      false,
      (event) => aEvents.push(event),
      provider
    );
    followers.push(followerA);
    const a = await register("generation-a");
    const aPoll = await post("/poll", a);
    expect(aPoll.status).toBe(200);
    for (const command of (await aPoll.json()) as Array<{ actorId: string; message: never }>) {
      followerA.dispatch(command);
    }
    await eventually(() => aEvents.length > 0);
    const aEventsResponse = await post("/events", {
      ...a,
      batchId: randomUUID(),
      events: aEvents.splice(0),
    });
    expect(aEventsResponse.status).toBe(200);
    expect(followerA.actorIds).toEqual([worker.id]);

    const unregistered = await post("/unregister", a);
    expect(unregistered.status).toBe(200);
    const [gapWake] = inboxStore.append([
      {
        actorId: worker.id,
        source: "test:gap-wake",
        payload: { type: "test.work", priority: "responsive" },
      },
    ]);
    if (!gapWake) throw new Error("expected the durable gap wake to be inserted");
    expect(await mesh.dispatch(worker.id)).toBe(true);
    await eventually(() => records.some((record) => record.event === "remote_wake_dropped"));
    expect(lifecycle).toEqual([]);
    // The dropped gap wake remains unseen until B registers; its later seen
    // state and terminal result are the listener-driven recovery evidence.
    expect(inboxStore.read(worker.id, gapWake.id)).toMatchObject({
      id: gapWake.id,
      seenAt: null,
      handledAt: null,
    });

    const bEvents: FollowerEvent[] = [];
    const followerB = new FollowerInstance(
      join(home, "follower-b"),
      false,
      (event) => bEvents.push(event),
      provider
    );
    followers.push(followerB);
    expect(followerB.actorIds).toEqual([]);
    const b = await register("generation-b");

    for (
      let turn = 0;
      turn < 30 && lifecycle.filter((event) => event.type === "end").length === 0;
      turn++
    ) {
      if (bEvents.length) {
        const response = await post("/events", {
          ...b,
          batchId: randomUUID(),
          events: bEvents.splice(0),
        });
        expect(response.status).toBe(200);
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 100);
      try {
        const response = await fetch(`${origin}/poll`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify(b),
          signal: controller.signal,
        });
        if (response.ok) {
          for (const command of (await response.json()) as Array<{
            actorId: string;
            message: never;
          }>) {
            followerB.dispatch(command);
          }
        }
      } catch (error) {
        if (!(error instanceof Error && error.name === "AbortError")) throw error;
      } finally {
        clearTimeout(timer);
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    expect(followerB.actorIds).toEqual([worker.id]);
    const starts = lifecycle.filter((event) => event.type === "start");
    const ends = lifecycle.filter((event) => event.type === "end");
    expect(starts).toHaveLength(1);
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({
      runId: starts[0]?.runId,
      terminal: {
        kind: "result",
        result: { success: true, output: "recovered", exitCode: 0 },
      },
    });
    expect(inboxStore.read(worker.id, gapWake.id)).toMatchObject({
      id: gapWake.id,
      seenAt: expect.any(Date),
      handledAt: null,
    });
  }, 10_000);

  it("recovers a gap wake after a replacement hub re-adopts a retained running actor (#963)", async () => {
    const home = mkdtempSync(join(tmpdir(), "rusa-retained-follower-restart-"));
    homes.push(home);
    const token = randomBytes(32).toString("hex");
    const records: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    const log = testLogger(records);
    const actors = new InMemoryActorRepository();
    const inboxDb = new Database(":memory:");
    runMigrations(inboxDb);
    inboxDatabases.push(inboxDb);
    const inboxStore = new SqliteInboxRepository(inboxDb);
    const writer = meshWriterFor(inboxDb, new ObligationRepository(inboxDb), {
      inbox: inboxStore,
      actors,
    });
    const principals = new PrincipalRepository(inboxDb);
    principals.createUser({ email: "operator@example.test", createdAt: "t" });

    let providerRuns = 0;
    let firstRunReleased = false;
    let releaseFirstRun: (() => void) | undefined;
    const provider: ProviderFactory = (_bridge, _options, selected) => ({
      name: "retained-runtime-fixture",
      providerName: "retained-runtime-fixture",
      model: selected?.model,
      async run() {
        providerRuns++;
        if (providerRuns === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstRun = () => {
              firstRunReleased = true;
              resolve();
            };
          });
          return { success: true, output: "old-leader-run", exitCode: 0 };
        }
        return { success: true, output: "recovered", exitCode: 0 };
      },
    });

    const root = {
      id: "root",
      parentId: null,
      charter: "root",
      executionConfig: { unsandboxed: true },
      status: "active" as const,
      createdAt: new Date().toISOString(),
    };
    const worker = {
      id: "retained-worker",
      parentId: "root",
      charter: "recover after leader replacement",
      executionConfig: { executionTarget: "retained-follower" },
      modelConfig: [{ provider: "retained-runtime-fixture", model: "test" }],
      status: "active" as const,
      createdAt: new Date().toISOString(),
    };
    actors.upsert(root);
    actors.upsert(worker);

    type Lifecycle = Array<{
      type: "start" | "end";
      runId: string;
      material?: { version: 1; host: string };
      terminal?: unknown;
    }>;
    // Each leader opens the material store under its home, as start does, so
    // the replacement leader reads what the first one left there (#1418).
    const leaderMaterialRoot = join(home, "leader", RUN_MATERIAL_ROOT);
    const createMesh = (hub: FollowerHub, lifecycle: Lifecycle) => {
      const leaderMaterial = new RunMaterialStore(leaderMaterialRoot);
      const mesh = new ActorMesh({
        actors,
        principals,
        rootId: root.id,
        inboxStore,
        writer,
        eventSourceOwners: new InMemoryEventSourceOwnerStore(),
        eventSourceSubscriptions: new InMemoryEventSourceSubscriptionStore(),
        capabilityGrants: new InMemoryCapabilityGrantStore(),
        recordChat: () => "message",
        createActor: (context) => {
          const target = context.record.executionConfig?.executionTarget;
          if (!target) throw new Error("retained-runtime fixture worker lacks a follower target");
          context.lifecycle.add(
            runMaterialListener(context.record.id, leaderMaterial, () => {}, log)
          );
          context.lifecycle.add({
            onStart: (event) => {
              lifecycle.push({ type: "start", runId: event.runId, material: event.material });
            },
            onEnd: (event) => {
              lifecycle.push({ type: "end", runId: event.runId, terminal: event.terminal });
            },
          });
          return new ActorHandle({
            host: hub.createHost(target, context.record.id),
            context,
            bootstrap: {
              id: context.record.id,
              cwd: home,
              modelConfig: context.record.modelConfig,
              providerOptions: { delayMs: 0 },
              // Production's remote adapter marks a sessionless bootstrap as
              // reconnectable; an empty follower still constructs its actor.
              reconnect: true,
            },
            snapshot: () => ({ record: context.record, prompt: "retained runtime fixture" }),
            saveSession: () => {},
            onFailure: () => {},
            logger: log,
          });
        },
      });
      mesh.adopt(root, new ExternalRootDriver(root.id));
      cleanups.push(registerFollowerRegistrationRecovery({ actors, hub, log, mesh }));
      return mesh;
    };

    let hub = new FollowerHub(token, { logger: log });
    hubs.push(hub);
    let origin = await hub.listen("127.0.0.1", 0);
    const firstLifecycle: Lifecycle = [];
    const firstMesh = createMesh(hub, firstLifecycle);
    const events: FollowerEvent[] = [];
    const followerHome = join(home, "follower");
    const followerMaterial = new FollowerRunMaterial(followerHome);
    const follower = new FollowerInstance(
      followerHome,
      false,
      (event) => events.push(event),
      provider,
      { material: followerMaterial.options }
    );
    followers.push(follower);

    const post = (address: string, path: string, body: object) =>
      fetch(`${address}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const register = async (address: string) => {
      const body = {
        id: "retained-follower",
        platform: process.platform,
        pid: process.pid,
        generation: "retained-generation",
        protocolVersion: INSTANCE_PROTOCOL_VERSION,
        boundedExecution: followerMaterial.offer,
      };
      const response = await post(address, "/register", body);
      expect(response.status).toBe(200);
      const reply = (await response.json()) as { session: string; boundedExecution?: unknown };
      expect(followerMaterial.accept(reply.boundedExecution)).toBe(true);
      return { id: "retained-follower", session: reply.session };
    };
    const pump = async (
      address: string,
      registration: { id: string; session: string },
      done: () => boolean,
      onDispatch?: (command: FollowerActorCommand) => void,
      onEvents?: (batch: FollowerEvent[]) => void
    ) => {
      for (let turn = 0; turn < 80 && !done(); turn++) {
        if (events.length) {
          const batch = events.splice(0);
          const response = await post(address, "/events", {
            ...registration,
            batchId: randomUUID(),
            events: batch,
          });
          expect(response.status).toBe(200);
          onEvents?.(batch);
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 100);
        try {
          const response = await fetch(`${address}/poll`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify(registration),
            signal: controller.signal,
          });
          if (response.ok) {
            for (const command of (await response.json()) as FollowerActorCommand[]) {
              follower.dispatch(command);
              onDispatch?.(command);
            }
          }
        } catch (error) {
          if (!(error instanceof Error && error.name === "AbortError")) throw error;
        } finally {
          clearTimeout(timer);
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      if (!done()) throw new Error("timed out pumping retained follower recovery");
    };

    const firstRegistration = await register(origin);
    await pump(origin, firstRegistration, () => follower.actorIds.includes(worker.id));
    const [firstWake] = inboxStore.append([
      {
        actorId: worker.id,
        source: "test:first-run",
        payload: { type: "test.work", priority: "responsive" },
      },
    ]);
    if (!firstWake) throw new Error("expected initial durable work");
    expect(await firstMesh.dispatch(worker.id)).toBe(true);
    await pump(origin, firstRegistration, () =>
      firstLifecycle.some((event) => event.type === "start")
    );
    await eventually(() => releaseFirstRun !== undefined);
    expect(providerRuns).toBe(1);
    expect(inboxStore.read(worker.id, firstWake.id)).toMatchObject({
      id: firstWake.id,
      seenAt: expect.any(Date),
      handledAt: null,
    });

    await hub.close();
    const [gapWake] = inboxStore.append([
      {
        actorId: worker.id,
        source: "test:leader-restart-gap-wake",
        payload: { type: "test.work", priority: "responsive" },
      },
    ]);
    if (!gapWake) throw new Error("expected restart-gap durable work");
    expect(await firstMesh.dispatch(worker.id)).toBe(true);
    await eventually(() =>
      records.some(
        (record) =>
          record.event === "remote_wake_dropped" &&
          record.fields?.actorId === worker.id &&
          record.fields?.priority === "responsive"
      )
    );
    expect(inboxStore.read(worker.id, gapWake.id)).toMatchObject({
      id: gapWake.id,
      seenAt: null,
      handledAt: null,
    });

    hub = new FollowerHub(token, { logger: log });
    hubs.push(hub);
    origin = await hub.listen("127.0.0.1", 0);
    const secondLifecycle: Lifecycle = [];
    createMesh(hub, secondLifecycle);
    const replacementRecords = records.length;

    const secondRegistration = await register(origin);
    let bReadyAcknowledged = false;
    let bRunningAcknowledged = false;
    let recoveryPreemptDelivered = false;
    let recoveryWakeDelivered = false;
    await pump(
      origin,
      secondRegistration,
      () => bReadyAcknowledged && bRunningAcknowledged && recoveryWakeDelivered,
      (command) => {
        if (
          command.actorId === worker.id &&
          command.message.type === "init" &&
          command.message.bootstrap.reconnect
        ) {
          expect(firstRunReleased).toBe(false);
        }
        if (command.actorId === worker.id && command.message.type === "preempt") {
          expect(bRunningAcknowledged).toBe(true);
          recoveryPreemptDelivered = true;
        }
        if (command.actorId === worker.id && command.message.type === "wake") {
          expect(firstRunReleased).toBe(false);
          expect(bReadyAcknowledged).toBe(true);
          // A wake that overtook the preempt would have its dirty bit cancelled.
          expect(recoveryPreemptDelivered).toBe(true);
          recoveryWakeDelivered = true;
        }
      },
      (batch) => {
        expect(firstRunReleased).toBe(false);
        for (const event of batch) {
          if (event.actorId !== worker.id) continue;
          if (event.message.type === "ready") bReadyAcknowledged = true;
          if (event.message.type === "state" && event.message.state === "running") {
            bRunningAcknowledged = true;
          }
        }
      }
    );
    expect(firstRunReleased).toBe(false);
    expect(bReadyAcknowledged).toBe(true);
    expect(bRunningAcknowledged).toBe(true);
    expect(recoveryWakeDelivered).toBe(true);
    // B never observed the retained run, so it decides the responsive gap row
    // against the follower's report rather than the idle it was built with.
    expect(records.slice(replacementRecords)).toContainEqual({
      event: "remote_preempt_requested",
      fields: expect.objectContaining({ actorId: worker.id, phase: "running" }),
    });
    expect(recoveryPreemptDelivered).toBe(true);
    expect(follower.actorIds).toEqual([worker.id]);
    expect(providerRuns).toBe(1);
    if (!releaseFirstRun) throw new Error("expected the original provider run to remain blocked");
    releaseFirstRun();
    const forwardedEvents: FollowerEvent[] = [];
    await pump(
      origin,
      secondRegistration,
      () => secondLifecycle.filter((event) => event.type === "end").length === 1,
      undefined,
      (batch) => forwardedEvents.push(...batch)
    );

    const starts = secondLifecycle.filter((event) => event.type === "start");
    const ends = secondLifecycle.filter((event) => event.type === "end");
    expect(firstLifecycle.filter((event) => event.type === "start")).toHaveLength(1);
    // This records the present leader-loss behavior, not a #963 result contract:
    // A has already closed when the displaced provider run finally reports.
    expect(firstLifecycle.filter((event) => event.type === "end")).toEqual([
      expect.objectContaining({
        // The disconnect is still booked as this failed result; only its
        // synthesized mark says its output is the leader's own diagnostic (#1418).
        terminal: {
          kind: "result",
          result: { success: false, output: "Remote actor exited (-1)", exitCode: -1 },
          synthesized: true,
        },
      }),
    ]);
    expect(forwardedEvents).toContainEqual(
      expect.objectContaining({
        actorId: worker.id,
        message: expect.objectContaining({
          type: "request",
          request: {
            op: "complete",
            result: expect.objectContaining({
              success: false,
              interrupted: true,
              interruptSource: "responsive-notification",
            }),
          },
        }),
      })
    );
    expect(starts).toHaveLength(1);
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({
      runId: starts[0]?.runId,
      terminal: { kind: "result", result: { success: true, output: "recovered", exitCode: 0 } },
    });
    expect(follower.actorIds).toEqual([worker.id]);
    expect(providerRuns).toBe(2);
    expect(inboxStore.read(worker.id, gapWake.id)).toMatchObject({
      id: gapWake.id,
      seenAt: expect.any(Date),
      handledAt: null,
    });

    // The displaced run's output is the host's, not A's disconnect diagnostic
    // (#1418). Both stores are reopened, and the read goes under the original
    // actor, run and host binding.
    const [displaced] = firstLifecycle.filter((event) => event.type === "start");
    if (!displaced?.material) throw new Error("expected the displaced run to be bound");
    expect(displaced.material).toEqual({ version: 1, host: "retained-follower" });
    const hostStore = new RunMaterialStore(join(followerHome, RUN_MATERIAL_ROOT));
    // Pinned to the fixture: the displaced provider run's own output plus the
    // follower's interruption marker, so a host holding anything else fails.
    const displacedOutput = "old-leader-run\n[Task interrupted by responsive-notification]";
    const original = hostStore.read(worker.id, displaced.runId, "output");
    if (original.status !== "ok") throw new Error(`expected host output, got ${original.status}`);
    expect(original.content.toString("utf8")).toBe(displacedOutput);
    expect(original.bytes).toBe(60);
    expect(original.sha256).toBe(createHash("sha256").update(displacedOutput).digest("hex"));
    const hostCalls: string[] = [];
    const read = await readRunMaterial(
      {
        binding: (actorId, runId) =>
          actorId === worker.id && runId === displaced.runId ? displaced.material : undefined,
        local: new RunMaterialStore(leaderMaterialRoot),
        remote: async (host, actorId, request) => {
          hostCalls.push(host);
          return hostStore.read(actorId, request.runId, request.kind, request.attempt);
        },
      },
      worker.id,
      displaced.runId,
      "output"
    );
    expect(read).toEqual({
      status: 200,
      body: {
        output: displacedOutput,
        bytes: 60,
        sha256: original.sha256,
        source: "host",
      },
    });
    expect(hostCalls).toEqual(["retained-follower"]);
  }, 15_000);

  it("releases a held recovery wake and preempt when the follower never reports state (#963)", async () => {
    const records: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    const remote = new RemoteInstance("silent-follower", process.platform, process.pid);
    const actorId = "silent-worker";
    const handle = new ActorHandle({
      host: remote.createHost(actorId),
      bootstrap: { id: actorId, cwd: "/tmp/silent-worker", reconnect: true },
      context: { onRuntimeStateChanged: () => {} } as unknown as ActorFactoryContext,
      snapshot: () => ({ record: { id: actorId } as ActorRecord, prompt: "silent follower" }),
      saveSession: () => {},
      onFailure: () => {},
      logger: testLogger(records),
      stateStaleTimeoutMs: 50,
    });
    cleanups.push(() => {
      handle.close();
      remote.close();
    });
    const sent = () =>
      remote.commands.flatMap((command) => ("message" in command ? [command.message.type] : []));

    // The follower adopts its retained runtime but never sends the state report.
    remote.receive({ actorId, message: { type: "ready", pid: process.pid } });
    await expect(handle.ready).resolves.toBe(process.pid);
    expect(handle.preemptForResponsive()).toEqual({ preempted: false });
    handle.requestRun({ priority: "responsive" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sent()).toEqual(["init"]);
    expect(records.map((record) => record.event)).toContain("remote_preempt_deferred");

    // The existing stale-state deadline lets the follower's Actor decide.
    await eventually(() => sent().includes("wake"));
    expect(sent()).toEqual(["init", "preempt", "wake"]);
    expect(records.map((record) => record.event)).toEqual(
      expect.arrayContaining(["remote_state_stale_timeout", "remote_preempt_requested"])
    );
    expect(records.map((record) => record.event)).not.toContain("remote_wake_dropped");
  });

  it("sweeps retired follower workspaces on registration while keeping unknown, reserved, and active dirs (#1338)", async () => {
    const home = mkdtempSync(join(tmpdir(), "rusa-follower-sweep-register-"));
    const scratchDir = mkdtempSync(join(tmpdir(), "rusa-follower-sweep-scratch-"));
    homes.push(home, scratchDir);
    const token = randomBytes(32).toString("hex");
    const records: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    const log = testLogger(records);
    const hub = new FollowerHub(token, { logger: log });
    hubs.push(hub);
    const origin = await hub.listen("127.0.0.1", 0);

    const actors = new InMemoryActorRepository();
    const retiredId = "9f8e7d6c-1111-4222-8333-555566667777";
    const activeId = "a1b2c3d4-1111-4222-8333-555566667777";
    const unknownId = "deadbeef-1111-4222-8333-555566667777";
    actors.upsert({
      id: "root",
      parentId: null,
      charter: "root",
      executionConfig: { unsandboxed: true },
      status: "active",
      createdAt: new Date().toISOString(),
    });
    actors.upsert({
      id: retiredId,
      parentId: "root",
      charter: "retired worker",
      executionConfig: { executionTarget: "sweep-follower" },
      status: "retired",
      createdAt: new Date().toISOString(),
    });
    actors.upsert({
      id: activeId,
      parentId: "root",
      charter: "active worker",
      executionConfig: { executionTarget: "sweep-follower" },
      status: "active",
      createdAt: new Date().toISOString(),
    });

    const mesh = {
      dispatch: async () => false,
      get: () => undefined,
      rehydrate: () => {},
    } as unknown as Parameters<typeof registerFollowerRegistrationRecovery>[0]["mesh"];
    cleanups.push(registerFollowerRegistrationRecovery({ actors, hub, log, mesh }));

    const follower = new FollowerInstance(home, false, () => {}, undefined, { scratchDir });
    followers.push(follower);
    // Retired actor workspace + scratch (should be swept).
    mkdirSync(join(home, "workers", retiredId), { recursive: true });
    mkdirSync(join(scratchDir, `worker-${retiredId.slice(0, 8)}`), { recursive: true });
    // Active actor workspace + scratch (must stay).
    mkdirSync(join(home, "workers", activeId), { recursive: true });
    mkdirSync(join(scratchDir, `worker-${activeId.slice(0, 8)}`), { recursive: true });
    // Unknown & reserved dirs (must stay).
    mkdirSync(join(home, "workers", unknownId), { recursive: true });
    mkdirSync(join(home, "workers", "root"), { recursive: true });
    mkdirSync(join(home, "workers", "quota-probe-codex"), { recursive: true });
    mkdirSync(join(home, "workers", "model-probe-claude"), { recursive: true });
    mkdirSync(join(scratchDir, `worker-${unknownId.slice(0, 8)}`), { recursive: true });
    mkdirSync(join(scratchDir, "hand-named-clone"), { recursive: true });

    const regRes = await fetch(`${origin}/register`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        id: "sweep-follower",
        platform: process.platform,
        pid: process.pid,
        generation: "gen-1",
        protocolVersion: INSTANCE_PROTOCOL_VERSION,
        workspaceSweep: WORKSPACE_SWEEP_CAPABILITY,
      }),
    });
    expect(regRes.status).toBe(200);
    const reg = (await regRes.json()) as { session: string; workspaceSweep?: unknown };
    expect(reg.workspaceSweep).toEqual(WORKSPACE_SWEEP_CAPABILITY);

    const pollRes = await fetch(`${origin}/poll`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ id: "sweep-follower", session: reg.session }),
    });
    expect(pollRes.status).toBe(200);
    const commands = (await pollRes.json()) as FollowerCommand[];
    const sweepCommands = commands.filter(
      (cmd) => !("actorId" in cmd) && cmd.type === "workspaceSweep"
    );
    expect(sweepCommands).toHaveLength(1);
    for (const cmd of commands) {
      if (!("actorId" in cmd) && cmd.type === "workspaceSweep") {
        follower.sweepWorkspaces(cmd.actors);
      }
    }

    expect(existsSync(join(home, "workers", retiredId))).toBe(false);
    expect(existsSync(join(scratchDir, `worker-${retiredId.slice(0, 8)}`))).toBe(false);
    expect(existsSync(join(home, "workers", activeId))).toBe(true);
    expect(existsSync(join(scratchDir, `worker-${activeId.slice(0, 8)}`))).toBe(true);
    expect(existsSync(join(home, "workers", unknownId))).toBe(true);
    expect(existsSync(join(home, "workers", "root"))).toBe(true);
    expect(existsSync(join(home, "workers", "quota-probe-codex"))).toBe(true);
    expect(existsSync(join(home, "workers", "model-probe-claude"))).toBe(true);
    expect(existsSync(join(scratchDir, `worker-${unknownId.slice(0, 8)}`))).toBe(true);
    expect(existsSync(join(scratchDir, "hand-named-clone"))).toBe(true);

    // Same-generation reconnect also receives workspaceSweep, and a capability
    // newly offered on reconnect is recorded before onRegister runs.
    const lateRetiredId = "b2c3d4e5-1111-4222-8333-555566667777";
    actors.upsert({
      id: lateRetiredId,
      parentId: "root",
      charter: "retired between reconnects",
      executionConfig: { executionTarget: "sweep-follower" },
      status: "retired",
      createdAt: new Date().toISOString(),
    });
    mkdirSync(join(home, "workers", lateRetiredId), { recursive: true });

    const reconnectRes = await fetch(`${origin}/register`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        id: "sweep-follower",
        platform: process.platform,
        pid: process.pid,
        generation: "gen-1",
        protocolVersion: INSTANCE_PROTOCOL_VERSION,
        workspaceSweep: WORKSPACE_SWEEP_CAPABILITY,
      }),
    });
    expect(reconnectRes.status).toBe(200);
    const reconnectReg = (await reconnectRes.json()) as {
      session: string;
      workspaceSweep?: unknown;
    };
    expect(reconnectReg.workspaceSweep).toEqual(WORKSPACE_SWEEP_CAPABILITY);

    const reconnectPoll = await fetch(`${origin}/poll`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ id: "sweep-follower", session: reconnectReg.session }),
    });
    expect(reconnectPoll.status).toBe(200);
    const reconnectCommands = (await reconnectPoll.json()) as FollowerCommand[];
    const reconnectSweep = reconnectCommands.find(
      (cmd) => !("actorId" in cmd) && cmd.type === "workspaceSweep"
    );
    expect(reconnectSweep).toBeDefined();
    if (
      reconnectSweep &&
      !("actorId" in reconnectSweep) &&
      reconnectSweep.type === "workspaceSweep"
    ) {
      follower.sweepWorkspaces(reconnectSweep.actors);
    }
    expect(existsSync(join(home, "workers", lateRetiredId))).toBe(false);
  });

  it("sends no workspaceSweep on registration when the registry is empty or unreadable, or when un-negotiated", async () => {
    const token = randomBytes(32).toString("hex");
    const records: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    const log = testLogger(records);
    const hub = new FollowerHub(token, { logger: log });
    hubs.push(hub);
    const origin = await hub.listen("127.0.0.1", 0);

    let mode: "empty" | "throw" | "populated" = "empty";
    const actors = {
      get: () => undefined,
      list: () => {
        if (mode === "throw") throw new Error("registry unreadable");
        if (mode === "empty") return [];
        return [
          {
            id: "9f8e7d6c-1111-4222-8333-555566667777",
            parentId: "root",
            charter: "retired",
            status: "retired" as const,
            createdAt: "2026-01-01T00:00:00Z",
          },
        ];
      },
    };
    const mesh = {
      dispatch: async () => false,
      get: () => undefined,
      rehydrate: () => {},
    } as unknown as Parameters<typeof registerFollowerRegistrationRecovery>[0]["mesh"];
    cleanups.push(registerFollowerRegistrationRecovery({ actors, hub, log, mesh }));

    const registerAndCheckNoSweep = async (id: string, offerSweep: boolean): Promise<void> => {
      const regRes = await fetch(`${origin}/register`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          id,
          platform: process.platform,
          pid: process.pid,
          generation: `${id}-gen-1`,
          protocolVersion: INSTANCE_PROTOCOL_VERSION,
          ...(offerSweep ? { workspaceSweep: WORKSPACE_SWEEP_CAPABILITY } : {}),
        }),
      });
      expect(regRes.status).toBe(200);
      const reg = (await regRes.json()) as { session: string };
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 50);
      const pollRes = await fetch(`${origin}/poll`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ id, session: reg.session }),
        signal: controller.signal,
      }).catch(() => undefined);
      clearTimeout(timer);
      if (pollRes) {
        const commands = (await pollRes.json()) as FollowerCommand[];
        expect(commands.some((cmd) => !("actorId" in cmd) && cmd.type === "workspaceSweep")).toBe(
          false
        );
      }
    };

    mode = "empty";
    await registerAndCheckNoSweep("f-empty", true);

    mode = "throw";
    await registerAndCheckNoSweep("f-unreadable", true);
    expect(records.some((r) => r.event === "follower_register_registry_read_failed")).toBe(true);

    mode = "populated";
    await registerAndCheckNoSweep("f-legacy", false);
  });

  it("wires hub onActorExit through registration recovery to send workspaceSweep on /events exit (#1338)", async () => {
    const home = mkdtempSync(join(tmpdir(), "rusa-follower-exit-e2e-"));
    const scratchDir = mkdtempSync(join(tmpdir(), "rusa-follower-exit-scratch-"));
    homes.push(home, scratchDir);
    const token = randomBytes(32).toString("hex");
    const records: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    const log = testLogger(records);
    const hub = new FollowerHub(token, { logger: log });
    hubs.push(hub);
    const origin = await hub.listen("127.0.0.1", 0);

    const actors = new InMemoryActorRepository();
    const actorId = "c3d4e5f6-1111-4222-8333-555566667777";
    actors.upsert({
      id: actorId,
      parentId: "root",
      charter: "retired follower worker",
      executionConfig: { executionTarget: "exit-follower" },
      status: "retired",
      createdAt: new Date().toISOString(),
    });
    const mesh = {
      dispatch: async () => false,
      get: () => undefined,
      rehydrate: () => {},
    } as unknown as Parameters<typeof registerFollowerRegistrationRecovery>[0]["mesh"];
    cleanups.push(registerFollowerRegistrationRecovery({ actors, hub, log, mesh }));

    const regRes = await fetch(`${origin}/register`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        id: "exit-follower",
        platform: process.platform,
        pid: process.pid,
        generation: "gen-exit",
        protocolVersion: INSTANCE_PROTOCOL_VERSION,
        workspaceSweep: WORKSPACE_SWEEP_CAPABILITY,
      }),
    });
    expect(regRes.status).toBe(200);
    const reg = (await regRes.json()) as { session: string };

    // Drain registration sweep first.
    const initialPoll = (await (
      await fetch(`${origin}/poll`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ id: "exit-follower", session: reg.session }),
      })
    ).json()) as FollowerCommand[];
    expect(initialPoll.some((cmd) => !("actorId" in cmd) && cmd.type === "workspaceSweep")).toBe(
      true
    );

    const follower = new FollowerInstance(home, false, () => {}, undefined, { scratchDir });
    followers.push(follower);
    mkdirSync(join(home, "workers", actorId), { recursive: true });
    mkdirSync(join(scratchDir, `worker-${actorId.slice(0, 8)}`), { recursive: true });

    hub.createHost("exit-follower", actorId);
    expect(hub.hasActorHost("exit-follower", actorId)).toBe(true);

    const eventsRes = await fetch(`${origin}/events`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        id: "exit-follower",
        session: reg.session,
        batchId: randomUUID(),
        events: [
          {
            eventId: randomUUID(),
            actorId,
            message: { type: "exit", code: 0, signal: null },
          },
        ],
      }),
    });
    expect(eventsRes.status).toBe(200);
    expect(hub.hasActorHost("exit-follower", actorId)).toBe(false);

    const pollAfterExit = (await (
      await fetch(`${origin}/poll`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ id: "exit-follower", session: reg.session }),
      })
    ).json()) as FollowerCommand[];
    const exitSweeps = pollAfterExit.filter(
      (cmd): cmd is Extract<FollowerCommand, { type: "workspaceSweep" }> =>
        !("actorId" in cmd) && cmd.type === "workspaceSweep"
    );
    expect(exitSweeps).toHaveLength(1);
    follower.sweepWorkspaces(exitSweeps[0]?.actors ?? []);
    expect(existsSync(join(home, "workers", actorId))).toBe(false);
    expect(existsSync(join(scratchDir, `worker-${actorId.slice(0, 8)}`))).toBe(false);
  });
});
