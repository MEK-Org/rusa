import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import Database from "better-sqlite3";
import { afterAll, describe, expect, it, vi } from "vitest";
import { Actor } from "../actor/actor.js";
import {
  ActorMesh,
  type ActorMeshOptions,
  type MeshObligationPort,
  type SpawnRequest,
} from "../actor/actor-mesh.js";
import type { ActorRecord } from "../actor/actor-record.js";
import {
  ACTOR_ADMIN_CAPABILITY,
  ADMINISTRATIVE_CAPABILITIES,
  CAPABILITY_ADMIN_CAPABILITY,
  EXPERIMENT_ADMIN_CAPABILITY,
  MODEL_ADMIN_CAPABILITY,
  ROOM_ADMIN_CAPABILITY,
  seedConfiguredActorGrants,
} from "../actor/administrative-capabilities.js";
import { AvailabilityHolds } from "../actor/availability-holds.js";
import {
  InMemoryCapabilityGrantStore,
  PARENT_GRANTABLE_CAPABILITIES,
} from "../actor/capability-grants.js";
import {
  type EventSourceOwnerStore,
  InMemoryEventSourceOwnerStore,
  InMemoryEventSourceSubscriptionStore,
  parentOf,
  reconcileEventSources,
} from "../actor/event-subscriptions.js";
import {
  type ExperimentEnrollmentStore,
  InMemoryExperimentEnrollmentStore,
} from "../actor/experiments.js";
import { stampActor } from "../actor/message-stamp.js";
import type { ScheduledMessage, ScheduledMessageScheduler } from "../actor/os-scheduler.js";
import { RootControlService } from "../actor/root-control.js";
import { type ActiveRunContext, bindRunContext } from "../actor/run-context.js";
import { buildWorkerPrompt } from "../actor/worker-prompt.js";
import type { RusaConfig } from "../config/types.js";
import { createInProcessMeshWriter } from "../db/mesh-write-operations.js";
import { runMigrations } from "../db/migrations/runner.js";
import { AvailabilityHoldRepository } from "../db/repositories/availability-hold-repository.js";
import type { ChatRoomMember } from "../db/repositories/chat-room-repository.js";
import { MeshChatRepository } from "../db/repositories/mesh-chat-repository.js";
import { ModelClassRepository } from "../db/repositories/model-class-repository.js";
import { ObligationRepository } from "../db/repositories/obligation-repository.js";
import { PrincipalRepository } from "../db/repositories/principal-repository.js";
import { SqliteInboxRepository } from "../db/repositories/sqlite-inbox-repository.js";
import { resolveMeshGitIdentity } from "../gitops/mesh-git-identity.js";
import { FakeProvider } from "../providers/fake-provider.js";
import {
  fillModelConfigFromCurrent,
  type ModelConfigInput,
  resolveModelClasses,
  validateModelConfigPool,
  validateModelConfigPoolWithWarnings,
} from "../providers/model-config.js";
import type { RunResult } from "../providers/types.js";
import { InMemoryActorRepository } from "../repositories/in-memory-actor-repository.js";
import { EventManager, HierarchicalEventSourceResolver } from "../runtime/event-manager.js";
import { ChatRoomService } from "../voice/chat-room.js";
import { buildSupportedVoiceCatalog, parseVoiceDefinitions } from "../voice/voice-catalog.js";
import { googleVoiceConfig, type VoiceConfigDocument } from "../voice/voice-config.js";
import { createAgentExecMcpServer } from "./agent-exec-mcp.js";

async function connect(server: McpServer): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientTransport);
  return client;
}

/** A fixture rollout: the production experiment registry is empty between rollouts. */
const FIXTURE_EXPERIMENT = "fixture_rollout";

function dataOf(result: CallToolResult): unknown {
  const first = result.content[0];
  const text = first && first.type === "text" ? first.text : "";
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** The owner half of `list_subscriptions`, which reports owners and subscribers separately. */
function ownersOf(result: CallToolResult): unknown {
  return (dataOf(result) as { owners?: unknown }).owners;
}

/** A child-provider run that blocks until released — for in-flight-run assertions. */
function heldRun(): { responder: () => Promise<Partial<RunResult>>; release: () => void } {
  const gates: Array<() => void> = [];
  return {
    responder: () => new Promise<Partial<RunResult>>((resolve) => gates.push(() => resolve({}))),
    release: () => {
      for (const g of gates.splice(0)) g();
    },
  };
}

/** Let the actor's 1ms debounce fire and its run reach the provider. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

/** An in-memory stand-in for the `at`-backed scheduler the host supplies. */
class FakeScheduledMessages implements ScheduledMessageScheduler {
  readonly messages = new Map<string, ScheduledMessage>();
  scheduleMessageDelivery(message: ScheduledMessage): void {
    this.messages.set(message.id, message);
  }
  cancelMessageDelivery(id: string): void {
    this.messages.delete(id);
  }
  listMessageDeliveries(): ScheduledMessage[] {
    return [...this.messages.values()];
  }
  listKnownMessageDeliveries(): ScheduledMessage[] {
    return this.listMessageDeliveries();
  }
  readMessageDelivery(id: string): ScheduledMessage | null {
    return this.messages.get(id) ?? null;
  }
}

const defaultTestSecretsDir = mkdtempSync(join(tmpdir(), "rusa-mcp-test-secrets-"));
writeFileSync(join(defaultTestSecretsDir, "gemini-api-key"), "test-gemini-key");
writeFileSync(join(defaultTestSecretsDir, "mistral-api-key"), "test-mistral-key");

afterAll(() => {
  rmSync(defaultTestSecretsDir, { recursive: true, force: true });
});

function setup(
  opts: {
    childResponder?: () => Promise<Partial<RunResult>>;
    maxConcurrent?: number;
    scheduledMessages?: ScheduledMessageScheduler;
    obligations?: MeshObligationPort;
    validateSpawn?: ActorMeshOptions["validateSpawn"];
    validateModel?: ActorMeshOptions["validateModel"];
    validateContext?: ActorMeshOptions["validateContext"];
    configuredEventSources?: readonly string[];
    /** Defaults to an empty in-memory store; pass the boot union to test it. */
    eventSourceOwners?: EventSourceOwnerStore;
    handleForId?: (id: string) => string;
    isVoiceSessionActive?: ActorMeshOptions["isVoiceSessionActive"];
    voiceSessionTransfer?: ActorMeshOptions["voiceSessionTransfer"];
    listVoiceSessionChat?: ActorMeshOptions["listVoiceSessionChat"];
    rootId?: string;
    experimentEnrollments?: ExperimentEnrollmentStore;
    secretsDir?: string;
    /**
     * Seed the configured actor with the bootstrap administrative grants, as
     * `start.ts` does at boot (#549). Defaults on so the existing suites keep
     * exercising the configured actor's access; pass false to model a
     * parentless actor that holds no grants.
     */
    seedRootGrants?: boolean;
    /**
     * Deterministic spawn ids. Real ids are random UUIDs, so a test that needs
     * id order to differ from spawn order has to name the ids itself.
     */
    idgen?: () => string;
    completedFocusEntryCounts?: ActorMeshOptions["completedFocusEntryCounts"];
  } = {}
) {
  const registry = new InMemoryActorRepository();
  const capabilityGrants = new InMemoryCapabilityGrantStore();
  const experimentEnrollments =
    opts.experimentEnrollments ?? new InMemoryExperimentEnrollmentStore();
  const events: {
    kind: string;
    actorId?: string;
    detail?: string;
    body?: string;
    payload?: string;
  }[] = [];
  let seq = 0;
  const eventSourceOwners = opts.eventSourceOwners ?? new InMemoryEventSourceOwnerStore();
  const eventSourceSubscriptions = new InMemoryEventSourceSubscriptionStore();
  let mesh!: ActorMesh;
  const eventSourceResolver = new HierarchicalEventSourceResolver({
    ports: {
      parentOf,
      isLive: (actorId) => mesh.isLiveActor(actorId),
      activeDelegationsFor: (resource) => eventSourceOwners.activeForResource(resource),
      directSubscribersFor: (resource) => eventSourceSubscriptions.subscribersOf(resource),
      eventSourceConfigFor: (resource) => eventSourceOwners.getConfig(resource),
      findLiveObligationByExternalRef: (ref) => opts.obligations?.findLiveByExternalRef(ref),
      resolveActor: (handleOrId) => mesh.resolveLiveActorId(handleOrId),
    },
  });
  // The delegation tools read the ownership ladder, and a mesh reaches that
  // ladder only through its one event seam. A real InboxRepository backs the
  // manager so this harness cannot drift from production append semantics.
  const eventDb = new Database(":memory:");
  runMigrations(eventDb);
  const inboxStore = new SqliteInboxRepository(eventDb);
  const chatStore = new MeshChatRepository(eventDb);
  const principals = new PrincipalRepository(eventDb);
  const eventManager = new EventManager({
    inboxStore,
    resolver: eventSourceResolver,
  });
  mesh = new ActorMesh({
    recordChat: (entry) => chatStore.record(entry),
    actors: registry,
    principals,
    rootId: opts.rootId,
    validateSpawn: opts.validateSpawn,
    validateModel: opts.validateModel,
    validateContext: opts.validateContext,
    maxConcurrent: opts.maxConcurrent,
    scheduledMessages: opts.scheduledMessages,
    obligations: opts.obligations,
    eventSourceOwners,
    eventSourceSubscriptions,
    eventManager,
    inboxStore,
    // Parent clearance goes through the writer, over the same inbox (#1289).
    writer: createInProcessMeshWriter(eventDb, {
      obligations: new ObligationRepository(eventDb),
      inbox: inboxStore,
      actors: registry,
      actorRuns: {
        completedFocusEntryCounts: (actorId, entryIds) =>
          opts.completedFocusEntryCounts?.(actorId, entryIds) ?? new Map<string, number>(),
      },
      grants: capabilityGrants,
      experiments: experimentEnrollments,
    }),
    completedFocusEntryCounts: opts.completedFocusEntryCounts,
    experimentEnrollments,
    // The production registry is empty between rollouts; the tools are
    // exercised against a fixture rollout instead.
    experimentRegistry: { [FIXTURE_EXPERIMENT]: { intent: "Exercise the rollout seam." } },
    isVoiceSessionActive: opts.isVoiceSessionActive,
    voiceSessionTransfer: opts.voiceSessionTransfer,
    listVoiceSessionChat: opts.listVoiceSessionChat,
    events: (e) => events.push(e),
    capabilityGrants,
    grantableCapabilities: new Set([
      "understanding-write",
      "secret",
      ...ADMINISTRATIVE_CAPABILITIES,
    ]),
    secretsDir: opts.secretsDir ?? defaultTestSecretsDir,
    idgen: opts.idgen ?? (() => `t${++seq}`),
    now: () => "2026-01-01T00:00:00Z",
    configuredEventSources: opts.configuredEventSources,
    handleForId: opts.handleForId,
    createActor: (ctx) =>
      new Actor({
        id: ctx.record.id,
        cwd: `/tmp/${ctx.record.id}`,
        modelConfig: ctx.record.modelConfig ?? [{ provider: "claude" }],
        resolveProvider: () => new FakeProvider(opts.childResponder),
        mcpServers: [],
        loadSessionId: () => ctx.getRecord()?.sessionId,
        saveSessionId: (sid) => registry.patch(ctx.record.id, { sessionId: sid }),
        buildPrompt: () => ({ prompt: "Read inbox" }),
        gate: ctx.gate,
        beforeRun: ctx.beforeRun,
        lifecycle: ctx.lifecycle,
        debounceMs: 1,
      }),
  });
  const rootId = opts.rootId ?? "root";
  const root = new Actor({
    id: rootId,
    cwd: `/tmp/${rootId}`,
    modelConfig: [{ provider: "claude" }],
    resolveProvider: () => new FakeProvider(),
    mcpServers: [],
    loadSessionId: () => undefined,
    saveSessionId: () => {},
    buildPrompt: () => ({ prompt: "Read inbox" }),
    debounceMs: 1,
  });
  mesh.adopt(
    {
      id: rootId,
      charter: "root",
      parentId: null,
      executionConfig: { unsandboxed: true },
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    },
    root
  );
  if (opts.seedRootGrants !== false) {
    seedConfiguredActorGrants(capabilityGrants, rootId, () => "2026-01-01T00:00:00Z");
  }
  return {
    registry,
    mesh,
    events,
    inboxStore,
    rootId,
    capabilityGrants,
    root,
    chatStore,
    principals,
  };
}

/** Tools that exist only for a holder of an administrative capability. */
const MANAGEMENT_TOOLS: Record<string, readonly string[]> = {
  [CAPABILITY_ADMIN_CAPABILITY]: ["list_grants"],
  [EXPERIMENT_ADMIN_CAPABILITY]: [
    "enroll_actor_experiment",
    "unenroll_actor_experiment",
    "list_actor_experiments",
  ],
  [MODEL_ADMIN_CAPABILITY]: ["list_model_classes", "set_model_class", "delete_model_class"],
  // set_thread_charter and reparent_thread are ancestry-authorized on every
  // endpoint (#1284); only detaching to top level still needs actor-admin.
  [ACTOR_ADMIN_CAPABILITY]: ["revive_thread", "set_thread_title", "list_subscriptions"],
  [ROOM_ADMIN_CAPABILITY]: [
    "list_room_participants",
    "add_room_participant",
    "remove_room_participant",
  ],
};
/** Root-only: no grant, `model-admin` included, unlocks these for another actor (#539). */
const ROOT_HOLD_TOOLS = [
  "list_availability_holds",
  "set_availability_hold",
  "clear_availability_hold",
] as const;
const ALL_MANAGEMENT_TOOLS = [...Object.values(MANAGEMENT_TOOLS).flat(), ...ROOT_HOLD_TOOLS];

describe("administrative capability gating of management tools (#549)", () => {
  const config = {
    providers: { claude: { cliCommand: "claude" } },
  } as unknown as RusaConfig;

  function modelClassDeps() {
    const db = new Database(":memory:");
    runMigrations(db);
    const modelClasses = new ModelClassRepository(db);
    return {
      modelClasses,
      validateModelClass: (input: ModelConfigInput) =>
        validateModelConfigPool(config, input, { portable: true }),
      availabilityHolds: new AvailabilityHolds({ repo: new AvailabilityHoldRepository(db) }),
      chatRoom: {
        participants: () => [],
        add: () => {
          throw new Error("unused");
        },
        remove: () => false,
      },
    };
  }

  async function toolNames(client: Client): Promise<string[]> {
    const { tools } = await client.listTools();
    return tools.map((t) => t.name);
  }

  it("shows no management tool on an ungranted parentless endpoint", async () => {
    const { mesh } = setup({ seedRootGrants: false });
    const client = await connect(
      createAgentExecMcpServer(mesh, "root", "root", undefined, modelClassDeps())
    );
    const names = await toolNames(client);
    for (const tool of ALL_MANAGEMENT_TOOLS) expect(names).not.toContain(tool);
    // The per-actor primitives (mesh-enforced) remain.
    expect(names).toEqual(expect.arrayContaining(["grant_capability", "spawn_actor"]));
  });

  it("shows exactly the tools each administrative capability unlocks on a capable opaque-id worker", async () => {
    const { mesh, registry, capabilityGrants } = setup({ seedRootGrants: false });
    registry.upsert({
      id: "0b2c3d4e-steward",
      charter: "steward",
      parentId: "root",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });
    for (const [capability, tools] of Object.entries(MANAGEMENT_TOOLS)) {
      capabilityGrants.grant({
        actorId: "0b2c3d4e-steward",
        capability,
        grantedBy: "test",
        grantedAt: "2026-01-01T00:00:00Z",
      });
      const client = await connect(
        createAgentExecMcpServer(mesh, "0b2c3d4e-steward", "root", undefined, modelClassDeps())
      );
      const names = await toolNames(client);
      for (const tool of ALL_MANAGEMENT_TOOLS) {
        expect(names.includes(tool), `${tool} after granting ${capability}`).toBe(
          tools.includes(tool)
        );
      }
      capabilityGrants.revoke("0b2c3d4e-steward", capability, "2026-01-01T00:00:01Z");
    }
  });

  it("a capable opaque-id actor administers its own subtree and is refused outside it", async () => {
    const { mesh, registry, capabilityGrants } = setup({ seedRootGrants: false });
    for (const [id, parentId] of [
      ["0b2c3d4e-steward", "root"],
      ["steward-child", "0b2c3d4e-steward"],
      ["sibling", "root"],
    ] as const) {
      registry.upsert({
        id,
        charter: id,
        parentId,
        ...(parentId === null ? { executionConfig: { unsandboxed: true } } : {}),
        status: "active",
        createdAt: "2026-01-01T00:00:00Z",
      });
    }
    capabilityGrants.grant({
      actorId: "0b2c3d4e-steward",
      capability: ACTOR_ADMIN_CAPABILITY,
      grantedBy: "test",
      grantedAt: "2026-01-01T00:00:00Z",
    });
    const client = await connect(createAgentExecMcpServer(mesh, "0b2c3d4e-steward", "root"));

    const ok = (await client.callTool({
      name: "set_thread_title",
      arguments: { thread_id: "steward-child", title: "Child" },
    })) as CallToolResult;
    expect(ok.isError).toBeFalsy();
    expect(registry.get("steward-child")?.title).toBe("Child");

    const refused = (await client.callTool({
      name: "set_thread_title",
      arguments: { thread_id: "sibling", title: "Nope" },
    })) as CallToolResult;
    expect(refused.isError).toBe(true);
    expect(dataOf(refused)).toMatch(/subtree/);
    expect(registry.get("sibling")?.title).toBeUndefined();

    const charterRefused = (await client.callTool({
      name: "set_thread_charter",
      arguments: { thread_id: "root", charter: "hijack" },
    })) as CallToolResult;
    expect(charterRefused.isError).toBe(true);
    expect(registry.get("root")?.charter).toBe("root");
  });

  it("revoking the capability denies an already-open session's handler immediately", async () => {
    const { mesh, registry, capabilityGrants } = setup({ seedRootGrants: false });
    registry.upsert({
      id: "0b2c3d4e-steward",
      charter: "steward",
      parentId: "root",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });
    capabilityGrants.grant({
      actorId: "0b2c3d4e-steward",
      capability: EXPERIMENT_ADMIN_CAPABILITY,
      grantedBy: "test",
      grantedAt: "2026-01-01T00:00:00Z",
    });
    const client = await connect(createAgentExecMcpServer(mesh, "0b2c3d4e-steward", "root"));
    const before = (await client.callTool({
      name: "list_actor_experiments",
      arguments: {},
    })) as CallToolResult;
    expect(before.isError).toBeFalsy();

    capabilityGrants.revoke(
      "0b2c3d4e-steward",
      EXPERIMENT_ADMIN_CAPABILITY,
      "2026-01-01T00:00:01Z"
    );

    const after = (await client.callTool({
      name: "list_actor_experiments",
      arguments: {},
    })) as CallToolResult;
    expect(after.isError).toBe(true);
    expect(dataOf(after)).toMatch(/experiment-admin/);
  });

  it("lets an explicitly granted actor manage explicit Chat Room bindings and hides it from a child (#663)", async () => {
    const { mesh, registry } = setup();
    registry.upsert({
      id: "worker-a",
      charter: "worker",
      parentId: "root",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });
    const members: ChatRoomMember[] = [];
    const chatRoom = new ChatRoomService({
      store: {
        list: () => [...members],
        has: (id) => members.some((m) => m.actorId === id),
        add: (member) => members.push(member) > 0,
        remove: (id) => {
          const index = members.findIndex((m) => m.actorId === id);
          if (index < 0) return false;
          members.splice(index, 1);
          return true;
        },
        transaction: (fn) => fn(),
      },
      actors: registry,
      voices: () => buildSupportedVoiceCatalog(),
      defaultVoice: googleVoiceConfig("Laomedeia"),
      isHumanPrincipal: () => false,
    });

    const child = await connect(
      createAgentExecMcpServer(mesh, "worker-a", "root", undefined, { chatRoom })
    );
    const childTools = (await child.listTools()).tools.map((t) => t.name);
    expect(childTools).not.toContain("add_room_participant");

    const root = await connect(
      createAgentExecMcpServer(mesh, "root", "root", undefined, { chatRoom })
    );
    const boundRoot = (await root.callTool({
      name: "add_room_participant",
      arguments: { actor_id: "root" },
    })) as CallToolResult;
    expect(boundRoot.isError).toBeFalsy();
    const added = (await root.callTool({
      name: "add_room_participant",
      arguments: { actor_id: "worker-a" },
    })) as CallToolResult;
    expect(added.isError).toBeFalsy();
    // Root and worker-a both follow the default voice, so worker-a is reassigned.
    expect(dataOf(added)).toEqual({
      actor_id: "worker-a",
      added: true,
      voice: "Achernar",
      replaced_voice: "Laomedeia",
    });
    expect(registry.get("worker-a")?.voiceConfig).toEqual(googleVoiceConfig("Achernar"));

    const listed = (await root.callTool({
      name: "list_room_participants",
      arguments: {},
    })) as CallToolResult;
    expect((dataOf(listed) as { actor_id: string }[]).map((p) => p.actor_id)).toEqual([
      "root",
      "worker-a",
    ]);

    const parent = (await root.callTool({
      name: "add_room_participant",
      arguments: { actor_id: "parent" },
    })) as CallToolResult;
    expect(parent.isError).toBe(true);

    const removed = (await root.callTool({
      name: "remove_room_participant",
      arguments: { actor_id: "worker-a" },
    })) as CallToolResult;
    expect(dataOf(removed)).toEqual({ actor_id: "worker-a", removed: true });
  });

  /** A steward under root with one child, and a sibling outside the steward's subtree. */
  function subtreeFixture(capabilities: readonly string[]) {
    const fixture = setup({ seedRootGrants: false });
    for (const [id, parentId] of [
      ["0b2c3d4e-steward", "root"],
      ["steward-child", "0b2c3d4e-steward"],
      ["sibling", "root"],
    ] as const) {
      fixture.registry.upsert({
        id,
        charter: id,
        parentId,
        ...(parentId === null ? { executionConfig: { unsandboxed: true } } : {}),
        status: "active",
        createdAt: "2026-01-01T00:00:00Z",
      });
    }
    for (const capability of capabilities) {
      fixture.capabilityGrants.grant({
        actorId: "0b2c3d4e-steward",
        capability,
        grantedBy: "test",
        grantedAt: "2026-01-01T00:00:00Z",
      });
    }
    return fixture;
  }

  it("reparent_thread detaches a strict descendant and refuses moves outside the subtree (#1003)", async () => {
    const fixture = subtreeFixture([ACTOR_ADMIN_CAPABILITY]);
    const { mesh, registry } = fixture;
    for (const [id, parentId] of [
      ["grandchild", "steward-child"],
      ["other-forest", null],
      ["other-child", "other-forest"],
    ] as const) {
      registry.upsert({
        id,
        charter: id,
        parentId,
        ...(parentId === null ? { executionConfig: { unsandboxed: true } } : {}),
        status: "active",
        createdAt: "2026-01-01T00:00:00Z",
      });
    }
    const client = await connect(createAgentExecMcpServer(mesh, "0b2c3d4e-steward", "root"));
    const reparent = async (thread_id: string, new_parent_id: string | null) =>
      (await client.callTool({
        name: "reparent_thread",
        arguments: { thread_id, new_parent_id },
      })) as CallToolResult;

    for (const [thread_id, new_parent_id, reason] of [
      // Cross-forest destination and an actor outside the caller's subtree.
      ["steward-child", "other-forest", /subtree/],
      ["other-child", null, /subtree/],
      ["sibling", null, /subtree/],
      // Moving yourself is refused whether attaching or detaching.
      ["0b2c3d4e-steward", null, /itself/],
      ["0b2c3d4e-steward", "steward-child", /itself/],
    ] as const) {
      const refused = await reparent(thread_id, new_parent_id);
      expect(refused.isError, `${thread_id} -> ${new_parent_id}`).toBe(true);
      expect(dataOf(refused)).toMatch(reason);
    }
    expect(registry.get("steward-child")?.parentId).toBe("0b2c3d4e-steward");
    expect(registry.get("other-child")?.parentId).toBe("other-forest");

    // Within the subtree a move still works, and null detaches a descendant.
    expect((await reparent("grandchild", "0b2c3d4e-steward")).isError).toBeFalsy();
    expect(registry.get("grandchild")?.parentId).toBe("0b2c3d4e-steward");
    const detached = await reparent("steward-child", null);
    expect(detached.isError).toBeFalsy();
    expect(registry.get("steward-child")?.parentId).toBeNull();

    // The former parent loses administrative reach immediately.
    const reattach = await reparent("steward-child", "0b2c3d4e-steward");
    expect(reattach.isError).toBe(true);
    expect(dataOf(reattach)).toMatch(/subtree/);
    expect(registry.get("steward-child")?.parentId).toBeNull();
  });

  it("confines wake schedules to the holder's subtree, slot suffixes included", async () => {
    const { mesh } = subtreeFixture([ACTOR_ADMIN_CAPABILITY]);
    const sched = new FakeWakeScheduler();
    sched.entries.push(
      { actorId: "sibling", cronExpr: "0 1 * * *", reason: "outside" },
      { actorId: "root:daily-bless-cut", cronExpr: "0 2 * * *", reason: "outside slot" }
    );
    const client = await connect(createAgentExecMcpServer(mesh, "0b2c3d4e-steward", "root", sched));

    for (const actor_id of ["steward-child:nightly", "0b2c3d4e-steward"]) {
      const ok = (await client.callTool({
        name: "schedule_wake",
        arguments: { actor_id, cron_expr: "0 3 * * *", reason: "inside" },
      })) as CallToolResult;
      expect(ok.isError, actor_id).toBeFalsy();
    }
    for (const actor_id of ["sibling", "root:daily-bless-cut", "sibling:nightly", "unknown-id"]) {
      const refused = (await client.callTool({
        name: "schedule_wake",
        arguments: { actor_id, cron_expr: "0 3 * * *", reason: "hijack" },
      })) as CallToolResult;
      expect(refused.isError, actor_id).toBe(true);
      expect(dataOf(refused)).toMatch(/subtree/);
      const cancelRefused = (await client.callTool({
        name: "cancel_wake",
        arguments: { actor_id },
      })) as CallToolResult;
      expect(cancelRefused.isError, actor_id).toBe(true);
      expect(dataOf(cancelRefused)).toMatch(/subtree/);
    }
    // Nothing outside the subtree was touched, and the listing is confined too.
    expect(sched.entries.map((e) => e.actorId).sort()).toEqual(
      ["0b2c3d4e-steward", "root:daily-bless-cut", "sibling", "steward-child:nightly"].sort()
    );
    const listed = dataOf(
      (await client.callTool({ name: "list_wakes", arguments: {} })) as CallToolResult
    ) as { actorId: string }[];
    expect(listed.map((e) => e.actorId).sort()).toEqual(
      ["0b2c3d4e-steward", "steward-child:nightly"].sort()
    );
  });

  it("confines the inspection reads to the holder's subtree", async () => {
    const experiments = new InMemoryExperimentEnrollmentStore();
    const fixture = setup({ seedRootGrants: false, experimentEnrollments: experiments });
    const { mesh, registry, capabilityGrants } = fixture;
    for (const [id, parentId] of [
      ["0b2c3d4e-steward", "root"],
      ["steward-child", "0b2c3d4e-steward"],
      ["sibling", "root"],
    ] as const) {
      registry.upsert({
        id,
        charter: id,
        parentId,
        ...(parentId === null ? { executionConfig: { unsandboxed: true } } : {}),
        status: "active",
        createdAt: "2026-01-01T00:00:00Z",
      });
    }
    for (const capability of [
      CAPABILITY_ADMIN_CAPABILITY,
      EXPERIMENT_ADMIN_CAPABILITY,
      ACTOR_ADMIN_CAPABILITY,
    ]) {
      capabilityGrants.grant({
        actorId: "0b2c3d4e-steward",
        capability,
        grantedBy: "test",
        grantedAt: "2026-01-01T00:00:00Z",
      });
    }
    // Rows inside and outside the steward's subtree, for every inspected ledger.
    for (const actorId of ["steward-child", "sibling", "root"]) {
      capabilityGrants.grant({
        actorId,
        capability: "understanding-write",
        grantedBy: "test",
        grantedAt: "2026-01-01T00:00:00Z",
      });
      experiments.enroll({
        actorId,
        experiment: FIXTURE_EXPERIMENT,
        enrolledBy: "test",
        enrolledAt: "2026-01-01T00:00:00Z",
      });
    }
    mesh.subscribeEventSource("github:inside-org", "steward-child", "0b2c3d4e-steward");
    mesh.subscribeEventSource("github:outside-org", "sibling", "root");
    // Live subscribers, so the resource-specific route below resolves to a
    // governing principal (a dead subscription yields to uncovered).
    const modelConfig = { provider: "claude", model: "claude-sonnet-5" };
    const liveInside = mesh.spawn({
      charter: "live inside",
      parentId: "0b2c3d4e-steward",
      modelConfig,
    });
    const liveOutside = mesh.spawn({ charter: "live outside", parentId: "sibling", modelConfig });
    mesh.subscribeEventSource("github:inside-org/live", liveInside, "0b2c3d4e-steward");
    mesh.subscribeEventSource("github:outside-org/live", liveOutside, "root");
    const client = await connect(createAgentExecMcpServer(mesh, "0b2c3d4e-steward", "root"));

    const grants = dataOf(
      (await client.callTool({ name: "list_grants", arguments: {} })) as CallToolResult
    ) as { actorId: string }[];
    expect(new Set(grants.map((g) => g.actorId))).toEqual(
      new Set(["0b2c3d4e-steward", "steward-child"])
    );

    const enrollments = (
      dataOf(
        (await client.callTool({ name: "list_actor_experiments", arguments: {} })) as CallToolResult
      ) as { enrollments: { actor_id: string }[] }
    ).enrollments;
    expect(enrollments.map((e) => e.actor_id)).toEqual(["steward-child"]);
    const outside = (await client.callTool({
      name: "list_actor_experiments",
      arguments: { actor_id: "sibling" },
    })) as CallToolResult;
    expect(outside.isError).toBe(true);
    expect(dataOf(outside)).toMatch(/subtree/);

    const subscriptions = dataOf(
      (await client.callTool({ name: "list_subscriptions", arguments: {} })) as CallToolResult
    ) as { owners: { actorId: string }[]; subscribers: { actorId: string }[] };
    expect(subscriptions.owners.map((o) => o.actorId)).toEqual(["steward-child", liveInside]);
    expect(subscriptions.subscribers.every((s) => s.actorId !== "sibling")).toBe(true);

    // The resource-specific route is the same lens: a source whose governing
    // principal lies inside the subtree is projected; one governed outside it
    // is refused rather than naming the outside principal.
    const insideRoute = dataOf(
      (await client.callTool({
        name: "list_subscriptions",
        arguments: { source: "github:inside-org/live" },
      })) as CallToolResult
    ) as { effectiveRoute: { principal: string | null } };
    expect(insideRoute.effectiveRoute.principal).toBe(liveInside);
    const outsideRoute = (await client.callTool({
      name: "list_subscriptions",
      arguments: { source: "github:outside-org/live" },
    })) as CallToolResult;
    expect(outsideRoute.isError).toBe(true);
    expect(dataOf(outsideRoute)).toMatch(/subtree/);
    expect(dataOf(outsideRoute)).not.toMatch(liveOutside);
    // An uncovered source has no principal to protect and is still answerable.
    const uncovered = dataOf(
      (await client.callTool({
        name: "list_subscriptions",
        arguments: { source: "github:nobody-org" },
      })) as CallToolResult
    ) as { effectiveRoute: { principal: string | null } };
    expect(uncovered.effectiveRoute.principal).toBeNull();
  });

  it("a second boot leaves a revoked seed revoked and mounts none of its tools", async () => {
    const { mesh, capabilityGrants } = setup();
    capabilityGrants.revoke("root", ACTOR_ADMIN_CAPABILITY, "2026-01-02T00:00:00Z");
    // The wiring re-runs the seed on every boot; it must not restore the pair.
    expect(
      seedConfiguredActorGrants(capabilityGrants, "root", () => "2026-01-03T00:00:00Z")
    ).toEqual([]);
    const client = await connect(
      createAgentExecMcpServer(mesh, "root", "root", new FakeWakeScheduler(), modelClassDeps())
    );
    const names = await toolNames(client);
    const actorAdminTools = MANAGEMENT_TOOLS[ACTOR_ADMIN_CAPABILITY] ?? [];
    for (const tool of [...actorAdminTools, "schedule_wake", "list_wakes"]) {
      expect(names, tool).not.toContain(tool);
    }
    // The other seeded capabilities are untouched by the revocation.
    expect(names).toEqual(
      expect.arrayContaining([...(MANAGEMENT_TOOLS[CAPABILITY_ADMIN_CAPABILITY] ?? [])])
    );
  });

  it("the seeded configured actor keeps every management tool (preserved access)", async () => {
    const { mesh } = setup();
    const client = await connect(
      createAgentExecMcpServer(mesh, "root", "root", undefined, modelClassDeps())
    );
    const names = await toolNames(client);
    expect(names).toEqual(expect.arrayContaining(ALL_MANAGEMENT_TOOLS));
  });

  it("model-admin attributes model class events to the acting endpoint, not a fixed root", async () => {
    const { mesh, registry, capabilityGrants, events } = setup({ seedRootGrants: false });
    registry.upsert({
      id: "0b2c3d4e-steward",
      charter: "steward",
      parentId: "root",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });
    capabilityGrants.grant({
      actorId: "0b2c3d4e-steward",
      capability: MODEL_ADMIN_CAPABILITY,
      grantedBy: "test",
      grantedAt: "2026-01-01T00:00:00Z",
    });
    const client = await connect(
      createAgentExecMcpServer(mesh, "0b2c3d4e-steward", "root", undefined, modelClassDeps())
    );
    const result = (await client.callTool({
      name: "set_model_class",
      arguments: {
        name: "review",
        model_config: { provider: "claude", model: "claude-opus-4-8" },
      },
    })) as CallToolResult;
    expect(result.isError).toBeFalsy();
    const event = events.find((e) => e.detail?.includes("set_model_class"));
    expect(event?.actorId).toBe("0b2c3d4e-steward");
  });
});

describe("agent-execution MCP server", () => {
  it("exposes the mesh primitives as tools (root also gets the grant tools)", async () => {
    const { mesh } = setup();
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        "cancel_scheduled_message",
        "delegate_event_source",
        "enroll_actor_experiment",
        "list_event_sources",
        "grant_capability",
        "introduce",
        "list_actor_experiments",
        "list_actors",
        "list_followers",
        "list_grants",
        "list_pending_messages",
        "list_subscriptions",
        "list_threads",
        "mark_exhausted_inbox_handled",
        "reclaim_event_source",
        "release_selection_lock",
        "reparent_thread",
        "retire_thread",
        "revive_thread",
        "revoke_capability",
        "send_message",
        "set_thread_charter",
        "set_actor_context",
        "set_actor_model",
        "set_event_source_config",
        "set_thread_title",
        "spawn_actor",
        "subscribe_event_source",
        "transfer_voice_session",
        "unenroll_actor_experiment",
        "unsubscribe_event_source",
        "view_actor",
      ].sort()
    );
  });

  it.each([
    "worker",
    "root",
  ])("%s addresses interleaved humans with the same send_message tool", async (role) => {
    const { mesh, rootId, principals, chatStore, inboxStore, events } = setup();
    const selfId =
      role === "root"
        ? rootId
        : mesh.spawn({
            charter: "worker",
            parentId: rootId,
            modelConfig: { provider: "claude", model: "claude-sonnet-4-6" },
          });
    const alice = principals.createUser({ email: "alice@example.test", createdAt: "t" });
    const bob = principals.createUser({ email: "bob@example.test", createdAt: "t" });
    const rootControl = new RootControlService({ mesh, rootId, providers: ["claude"] });
    const client = await connect(
      createAgentExecMcpServer(mesh, selfId, rootId, undefined, { rootControl })
    );
    try {
      expect((await client.listTools()).tools.map((tool) => tool.name)).not.toContain("reply");
      mesh.sendMessage(selfId, "alice asks first", alice.id, "alice-session");
      mesh.sendMessage(selfId, "bob asks later", bob.id, "bob-session");
      expect(inboxStore.list(selfId).entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            payload: expect.objectContaining({
              type: "mesh.message",
              fromId: alice.id,
              sessionId: "alice-session",
              priority: "responsive",
            }),
          }),
          expect.objectContaining({
            payload: expect.objectContaining({
              type: "mesh.message",
              fromId: bob.id,
              sessionId: "bob-session",
              priority: "responsive",
            }),
          }),
        ])
      );
      for (const [recipient, session, body] of [
        [alice.id, "alice-session", "answer alice"],
        [bob.id, "bob-session", "answer bob"],
      ]) {
        const result = await client.callTool({
          name: "send_message",
          arguments: { thread_id: recipient, body, session_id: session },
        });
        expect(result.isError).not.toBe(true);
        expect(
          chatStore.listForActor(recipient).find((message) => message.body === body)
        ).toMatchObject({ senderId: selfId, recipientId: recipient, sessionId: session });
        expect(events).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ kind: "message_sent", actorId: selfId, detail: session }),
            expect.objectContaining({
              kind: "message_received",
              actorId: recipient,
              detail: session,
            }),
          ])
        );
      }
      principals.setDisabled(bob.id, "2026-10-01T00:00:00Z");
      expect(
        (
          await client.callTool({
            name: "send_message",
            arguments: { thread_id: bob.id, body: "disabled" },
          })
        ).isError
      ).toBe(true);
      expect(chatStore.listForActor(bob.id).some((message) => message.body === "disabled")).toBe(
        false
      );
      expect(
        (
          await client.callTool({
            name: "send_message",
            arguments: { thread_id: "unknown", body: "unknown" },
          })
        ).isError
      ).toBe(true);
    } finally {
      await client.close();
      mesh.shutdownAll();
    }
  });

  it("cannot report successful human delivery without a durable chat write", async () => {
    const { mesh, principals } = setup();
    const user = principals.createUser({ email: "user@example.test", createdAt: "t" });
    const record = vi.spyOn(mesh, "recordMessageEmitted").mockReturnValue(undefined);
    expect(() => mesh.sendMessage(user.id, "reply", "root")).toThrow("durable chat storage");
    record.mockRestore();
    mesh.shutdownAll();
  });

  it("transfers only the caller's active voice session through a held target", async () => {
    let holder = "";
    let principalId = "";
    const controls: Array<[string, string]> = [];
    const { inboxStore, mesh, principals, chatStore } = setup({
      isVoiceSessionActive: (actorId) => actorId === holder,
      voiceSessionTransfer: {
        activeSessionFor: (actorId) => {
          if (actorId !== holder) throw new Error("caller does not hold an active voice session");
          return { sessionId: "session-a", principalId };
        },
        transferActiveSession: (fromActorId, targetActorId) => {
          if (fromActorId !== holder)
            throw new Error("caller does not hold an active voice session");
          holder = targetActorId;
          return "session-a";
        },
        revertActiveSessionTransfer: (sessionId, fromActorId, targetActorId) => {
          expect(sessionId).toBe("session-a");
          expect(holder).toBe(targetActorId);
          holder = fromActorId;
        },
        notifySessionTransferred: (sessionId, targetActorId) =>
          controls.push([sessionId, targetActorId]),
      },
      listVoiceSessionChat: () => [],
    });
    principalId = principals.createUser({ email: "caller@example.test", createdAt: "t" }).id;
    const source = mesh.spawn({
      charter: "source",
      parentId: "root",
      modelConfig: { provider: "claude", model: "claude-sonnet-4-6" },
    });
    const target = mesh.spawn({
      charter: "target",
      parentId: source,
      modelConfig: { provider: "claude", model: "claude-sonnet-4-6" },
    });
    holder = source;
    const client = await connect(createAgentExecMcpServer(mesh, source, "root"));

    const result = (await client.callTool({
      name: "transfer_voice_session",
      arguments: { target, handoff_note: "continue the incident response" },
    })) as CallToolResult;

    expect(result.isError).not.toBe(true);
    expect(dataOf(result)).toEqual({ target_thread_id: target });
    expect(holder).toBe(target);
    expect(controls).toEqual([["session-a", target]]);
    expect(inboxStore.list(target).entries[0]?.payload).toMatchObject({
      type: "voice.transfer",
      priority: "responsive",
      sessionId: "session-a",
      principalId,
    });
    const recipient = await connect(createAgentExecMcpServer(mesh, target, "root"));
    try {
      // No prior human chat or inferred reply recipient is needed after handoff.
      expect((await recipient.listTools()).tools.map((tool) => tool.name)).not.toContain("reply");
      const answer = await recipient.callTool({
        name: "send_message",
        arguments: { thread_id: principalId, body: "I have the call.", session_id: "session-a" },
      });
      expect(answer.isError).not.toBe(true);
      expect(chatStore.listForActor(principalId)).toEqual([
        expect.objectContaining({
          senderId: target,
          recipientId: principalId,
          sessionId: "session-a",
          body: "I have the call.",
        }),
      ]);
    } finally {
      await recipient.close();
      await client.close();
      mesh.shutdownAll();
    }
  });

  it("describes live capability grants as effective on the next run", async () => {
    const { mesh } = setup();
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const { tools } = await client.listTools();
    const grantTool = tools.find((tool) => tool.name === "grant_capability");
    expect(grantTool?.description).toContain("live grantee's next run");
    expect(grantTool?.description).toContain("retired grantee is next revived");
  });

  it("exposes grant/revoke (mesh-enforced) but NOT the root management tools on a non-root endpoint", async () => {
    const { mesh } = setup();
    // grant_capability/revoke_capability are registered on every endpoint since
    // ISSUE_NUM (a parent may grant allow-listed secrets to its direct children —
    // authorization is enforced in the mesh, keyed on this endpoint's identity).
    // The root management tools (list_grants, revive, …) stay
    // root-endpoint-only; re-charter and reparent are ancestry-authorized on
    // every endpoint (#1284).
    const client = await connect(createAgentExecMcpServer(mesh, "worker-1", "root"));
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).not.toContain("list_grants");
    expect(names).not.toContain("revive_thread");
    expect(names).not.toContain("set_thread_title");
    // Experiment enrollment is root-only and ungrantable: a worker endpoint
    // never carries the administrative tools at all.
    expect(names).not.toContain("enroll_actor_experiment");
    expect(names).not.toContain("unenroll_actor_experiment");
    expect(names).not.toContain("list_actor_experiments");
    expect(names.sort()).toEqual(
      [
        "cancel_scheduled_message",
        "delegate_event_source",
        "list_event_sources",
        "grant_capability",
        "introduce",
        "list_actors",
        "list_followers",
        "list_pending_messages",
        "list_threads",
        "mark_exhausted_inbox_handled",
        "reclaim_event_source",
        "release_selection_lock",
        "reparent_thread",
        "retire_thread",
        "revoke_capability",
        "send_message",
        "set_thread_charter",
        "set_actor_context",
        "set_actor_model",
        "set_event_source_config",
        "spawn_actor",
        "subscribe_event_source",
        "transfer_voice_session",
        "unsubscribe_event_source",
        "view_actor",
      ].sort()
    );
  });

  it("spawn_actor creates a child parented to the caller and returns its id", async () => {
    const { mesh, registry } = setup();
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const res = (await client.callTool({
      name: "spawn_actor",
      arguments: {
        charter: "implement X",
        model_config: { provider: "claude", model: "claude-sonnet-4-6", effort: "high" },
      },
    })) as CallToolResult;
    const { thread_id } = dataOf(res) as { thread_id: string };
    expect(thread_id).toBe("t1");
    const rec = registry.get("t1");
    expect(rec?.parentId).toBe("root");
    expect(rec?.charter).toBe("implement X");
    expect(rec?.modelConfig?.[0]?.provider).toBe("claude");
    expect(rec?.modelConfig?.[0]?.model).toBe("claude-sonnet-4-6");
    expect(rec?.modelConfig?.[0]?.effort).toBe("high");
    // The caller got a handle to its new child.
    expect(registry.get("root")?.handles).toEqual([{ id: "t1" }]);
  });

  it("routes root spawn_actor through the shared root control service", async () => {
    const { mesh } = setup();
    const spawnChild = vi.fn(() => "delegated-child");
    const rootControl = { spawnChild } as unknown as RootControlService;
    const client = await connect(
      createAgentExecMcpServer(mesh, "root", "root", undefined, { rootControl })
    );
    const result = (await client.callTool({
      name: "spawn_actor",
      arguments: {
        charter: "review the patch",
        model_config: { provider: "agy", model: "gemini-3.5-flash-medium" },
      },
    })) as CallToolResult;

    expect(dataOf(result)).toEqual({ thread_id: "delegated-child" });
    expect(spawnChild).toHaveBeenCalledWith(
      expect.objectContaining({
        charter: "review the patch",
        modelConfig: { provider: "agy", model: "gemini-3.5-flash-medium" },
      }),
      "root-llm"
    );
  });

  it("spawn_actor records the requested harness and model", async () => {
    const { mesh, registry } = setup();
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const { thread_id } = dataOf(
      (await client.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "review",
          model_config: { provider: "claude", model: "claude-opus-4-8" },
        },
      })) as CallToolResult
    ) as { thread_id: string };
    const rec = registry.get(thread_id);
    expect(rec?.modelConfig?.[0]?.provider).toBe("claude");
    expect(rec?.modelConfig?.[0]?.model).toBe("claude-opus-4-8");
  });

  it("spawn_actor passes the optional title to the record", async () => {
    const { mesh, registry } = setup();
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const { thread_id } = dataOf(
      (await client.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "do tasks",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
          title: "My custom actor title",
        },
      })) as CallToolResult
    ) as { thread_id: string };
    const rec = registry.get(thread_id);
    expect(rec?.title).toBe("My custom actor title");
  });

  it("spawn_actor writes the portable context selection onto the record", async () => {
    // The wiring cell, not a resolver cell: before this, every prod spawn path
    // dropped `context` on the floor, so a portable actor could not be created in
    // the live mesh at all . Asserting on the RECORD is what proves the
    // field survives the tool boundary.
    const { mesh, registry } = setup();
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const { thread_id } = dataOf(
      (await client.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "own a small issue",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
          context_mode: "tail",
        },
      })) as CallToolResult
    ) as { thread_id: string };
    expect(registry.get(thread_id)?.context).toMatchObject({ type: "portable", mode: "tail" });

    // Ledger mode is rejected at spawn_actor
    const ledgerSpawn = (await client.callTool({
      name: "spawn_actor",
      arguments: {
        charter: "reject ledger",
        model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        context_mode: "ledger",
      },
    })) as CallToolResult;
    expect(ledgerSpawn.isError).toBe(true);
    expect((ledgerSpawn.content[0] as { text: string }).text).toMatch(
      /portable ledger mode has been retired; use 'brief' or 'tail' mode instead/
    );
  });

  it("spawn_actor lets an ordinary authorized spawner select brief", async () => {
    // Brief is a supported selection like ledger and tail: any actor that may
    // spawn can choose it for its own child, with no root-only door.
    const { mesh, registry } = setup();
    registry.upsert({
      id: "worker-1",
      charter: "worker-1",
      parentId: "root",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });
    const client = await connect(createAgentExecMcpServer(mesh, "worker-1", "root"));
    const { thread_id } = dataOf(
      (await client.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "own a brief-mode trial",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
          context_mode: "brief",
        },
      })) as CallToolResult
    ) as { thread_id: string };
    const child = registry.get(thread_id);
    expect(child?.parentId).toBe("worker-1");
    expect(child?.context).toMatchObject({ type: "portable", mode: "brief" });
  });

  it("spawn_actor leaves the record's context unset when no mode is asked for", async () => {
    // Counter-assertion to the cell above: the default must still be native, or
    // the cell above would pass for the wrong reason (everything portable).
    const { mesh, registry } = setup();
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const { thread_id } = dataOf(
      (await client.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "ordinary work",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      })) as CallToolResult
    ) as { thread_id: string };
    expect(registry.get(thread_id)?.context).toBeUndefined();
  });

  it("spawn_actor forwards the context selection through root control too", async () => {
    const { mesh } = setup();
    const spawnChild = vi.fn(() => "delegated-child");
    const rootControl = { spawnChild } as unknown as RootControlService;
    const client = await connect(
      createAgentExecMcpServer(mesh, "root", "root", undefined, { rootControl })
    );
    await client.callTool({
      name: "spawn_actor",
      arguments: {
        charter: "own a small issue",
        model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        context_mode: "tail",
      },
    });
    expect(spawnChild).toHaveBeenCalledWith(
      expect.objectContaining({ context: { type: "portable", mode: "tail" } }),
      "root-llm"
    );
  });

  it("spawn_actor rejects calls with a missing provider", async () => {
    const { mesh } = setup();
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const missingProvider = (await client.callTool({
      name: "spawn_actor",
      arguments: { charter: "work", model_config: { model: "claude-sonnet-4-6" } },
    })) as CallToolResult;
    expect(missingProvider.isError).toBe(true);
  });

  it("spawn_actor rejects an empty modelConfig pool", async () => {
    const { mesh } = setup();
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const result = (await client.callTool({
      name: "spawn_actor",
      arguments: { charter: "work", model_config: [] },
    })) as CallToolResult;
    expect(result.isError).toBe(true);
  });

  it("spawn_actor rejects an omitted model_config before any actor is created", async () => {
    const { mesh, registry } = setup();
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const result = (await client.callTool({
      name: "spawn_actor",
      arguments: { charter: "work", context_mode: "tail" },
    })) as CallToolResult;
    expect(result.isError).toBe(true);
    // No standing default stands in for the caller's choice: the spawn is
    // refused at the tool boundary, so root still has no children. #270
    expect(registry.children("root")).toEqual([]);
    expect(registry.list().map((r) => r.id)).toEqual(["root"]);
  });

  it("introduce grants the holder a plain handle and takes no pairwise role (#814)", async () => {
    const { mesh, registry } = setup();
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const a = dataOf(
      (await client.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "coder",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      })) as CallToolResult
    ) as { thread_id: string };
    const b = dataOf(
      (await client.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "reviewer",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      })) as CallToolResult
    ) as { thread_id: string };
    // A reply-only handle minted by message delivery (#796) ...
    mesh.sendMessage(a.thread_id, "hello", b.thread_id);
    expect(registry.get(a.thread_id)?.handles).toEqual([{ id: b.thread_id, origin: "message" }]);

    // ... is untouched by an introduction that tries to label the target ...
    const labelled = (await client.callTool({
      name: "introduce",
      arguments: { holder_thread_id: a.thread_id, target_thread_id: b.thread_id, role: "reviewer" },
    })) as CallToolResult;
    expect(labelled.isError).toBe(true);
    expect(registry.get(a.thread_id)?.handles).toEqual([{ id: b.thread_id, origin: "message" }]);

    // ... and becomes an explicit grant on a plain introduction.
    await client.callTool({
      name: "introduce",
      arguments: { holder_thread_id: a.thread_id, target_thread_id: b.thread_id },
    });
    expect(registry.get(a.thread_id)?.handles).toEqual([{ id: b.thread_id }]);
  });

  describe("introduce requires the caller to hold both handles (#814)", () => {
    const modelConfig = { provider: "claude", model: "claude-sonnet-4-6" };

    function peers() {
      const env = setup();
      const spawn = (charter: string) => env.mesh.spawn({ charter, parentId: "root", modelConfig });
      return { ...env, caller: spawn("caller"), b: spawn("holder"), c: spawn("target") };
    }

    it("lets a caller holding both handles introduce them, whatever each handle's origin", async () => {
      const { mesh, registry, caller, b, c } = peers();
      mesh.grantHandle(caller, { id: b });
      // A reply address minted by message delivery (#796) counts as held.
      mesh.sendMessage(caller, "hello", c);
      expect(registry.get(caller)?.handles).toEqual([{ id: b }, { id: c, origin: "message" }]);

      const client = await connect(createAgentExecMcpServer(mesh, caller, "root"));
      const introduce = async (holder: string, target: string) =>
        (await client.callTool({
          name: "introduce",
          arguments: { holder_thread_id: holder, target_thread_id: target },
        })) as CallToolResult;
      expect((await introduce(b, c)).isError).toBeFalsy();
      // The minted handle keeps the caller's message origin, so it cannot
      // carry voice transfer.
      expect(registry.get(b)?.handles).toEqual([{ id: c, origin: "message" }]);
      expect(() => mesh.transferVoiceSession(b, c)).toThrow("not a handle held");

      // Nor does it downgrade a handle the holder already has.
      const d = mesh.spawn({ charter: "prior holder", parentId: "root", modelConfig });
      mesh.grantHandle(d, { id: c });
      mesh.grantHandle(caller, { id: d });
      expect((await introduce(d, c)).isError).toBeFalsy();
      expect(registry.get(d)?.handles).toEqual([{ id: c }]);
    });

    it("does not count the caller's parent alias as a held handle", async () => {
      const { mesh, registry, caller, b } = peers();
      mesh.grantHandle(caller, { id: b });
      const before = registry.list().map((r) => ({ id: r.id, handles: r.handles }));
      const client = await connect(createAgentExecMcpServer(mesh, caller, "root"));
      const res = (await client.callTool({
        name: "introduce",
        arguments: { holder_thread_id: b, target_thread_id: "root" },
      })) as CallToolResult;
      expect(dataOf(res)).toBe("you do not hold a handle to root");
      expect(registry.list().map((r) => ({ id: r.id, handles: r.handles }))).toEqual(before);
    });

    it.each([
      ["holder", "c", "b"],
      ["target", "b", "c"],
    ] as const)("refuses a caller missing the %s handle and changes nothing", async (_, held, missing) => {
      const env = peers();
      const { mesh, registry, events, caller, b, c } = env;
      mesh.grantHandle(caller, { id: env[held] });
      const before = registry.list().map((r) => ({ id: r.id, handles: r.handles }));
      const grantsBefore = events.filter((e) => e.kind === "handle_granted").length;

      const client = await connect(createAgentExecMcpServer(mesh, caller, "root"));
      const res = (await client.callTool({
        name: "introduce",
        arguments: { holder_thread_id: b, target_thread_id: c },
      })) as CallToolResult;
      expect(res.isError).toBe(true);
      expect(dataOf(res)).toBe(`you do not hold a handle to ${env[missing]}`);
      expect(registry.list().map((r) => ({ id: r.id, handles: r.handles }))).toEqual(before);
      expect(events.filter((e) => e.kind === "handle_granted")).toHaveLength(grantsBefore);
    });
  });

  it("list_threads returns the caller's direct reports", async () => {
    const { mesh } = setup();
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    await client.callTool({
      name: "spawn_actor",
      arguments: {
        charter: "first task\nmore",
        model_config: { provider: "claude", model: "claude-sonnet-4-6" },
      },
    });
    await client.callTool({
      name: "spawn_actor",
      arguments: {
        charter: "second task",
        model_config: { provider: "claude", model: "claude-sonnet-4-6" },
      },
    });
    const list = dataOf(
      (await client.callTool({ name: "list_threads", arguments: {} })) as CallToolResult
    ) as Array<{ thread_id: string; charter: string; status: string }>;
    expect(list).toHaveLength(2);
    expect(list[0]?.charter).toBe("first task"); // summarized to first line
    expect(list.every((t) => t.status === "active")).toBe(true);
  });

  it("retire_thread retires a descendant", async () => {
    const { mesh, registry } = setup();
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const { thread_id } = dataOf(
      (await client.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "x",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      })) as CallToolResult
    ) as { thread_id: string };
    await client.callTool({ name: "retire_thread", arguments: { thread_id } });
    expect(registry.get(thread_id)?.status).toBe("retired");
  });

  it("retire_thread refuses a report with a run in flight, naming it ", async () => {
    const held = heldRun();
    const { mesh, registry } = setup({ childResponder: held.responder });
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const { thread_id } = dataOf(
      (await client.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "build the arm",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      })) as CallToolResult
    ) as { thread_id: string };
    mesh.sendMessage(thread_id, "go", "root");
    await settle();
    expect(mesh.activeRunState(thread_id)).toEqual({ actorId: thread_id, phase: "running" });

    const res = (await client.callTool({
      name: "retire_thread",
      arguments: { thread_id },
    })) as CallToolResult;

    expect(res.isError).toBe(true);
    expect(String(dataOf(res))).toContain(`${thread_id} (running)`);
    expect(registry.get(thread_id)?.status).toBe("active");

    // Force does NOT allow terminating a running run from an actor
    const forceRes = (await client.callTool({
      name: "retire_thread",
      arguments: { thread_id, force: true },
    })) as CallToolResult;
    expect(forceRes.isError).toBe(true);
    expect(String(dataOf(forceRes))).toContain(`${thread_id} (running)`);
    expect(registry.get(thread_id)?.status).toBe("active");

    held.release();
    await settle();
  });

  describe("retirement blockers are cleared through the message tools (#191)", () => {
    const DELIVER_AT = "2026-01-02T00:00:00Z";

    /** Root, a child to retire, and a peer outside the retiring subtree. */
    async function scenario() {
      const scheduledMessages = new FakeScheduledMessages();
      const { mesh, registry } = setup({ scheduledMessages });
      const rootClient = await connect(createAgentExecMcpServer(mesh, "root", "root"));
      const worker = mesh.spawn({
        charter: "worker",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-4-6" },
      });
      const peer = mesh.spawn({
        charter: "peer",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-4-6" },
      });
      scheduledMessages.scheduleMessageDelivery({
        id: "msg-in",
        toId: worker,
        fromId: peer,
        body: "still coming",
        deliverAt: DELIVER_AT,
      });
      scheduledMessages.scheduleMessageDelivery({
        id: "msg-out",
        toId: peer,
        fromId: worker,
        body: "recheck the deploy",
        deliverAt: DELIVER_AT,
      });
      return { mesh, registry, scheduledMessages, rootClient, worker, peer };
    }

    it("list_pending_messages names the stable id the cancel tool takes", async () => {
      const { mesh, worker } = await scenario();
      const workerClient = await connect(createAgentExecMcpServer(mesh, worker, "root"));

      const pending = dataOf(
        (await workerClient.callTool({
          name: "list_pending_messages",
          arguments: {},
        })) as CallToolResult
      ) as Array<{ message_id: string; sender: string; recipient: string }>;

      expect(pending.map((m) => m.message_id).sort()).toEqual(["msg-in", "msg-out"]);
    });

    it("retire_thread refuses with both directions named, then succeeds once they are cancelled", async () => {
      const { registry, scheduledMessages, rootClient, worker, peer } = await scenario();

      const refused = (await rootClient.callTool({
        name: "retire_thread",
        arguments: { thread_id: worker },
      })) as CallToolResult;

      expect(refused.isError).toBe(true);
      const message = String(dataOf(refused));
      expect(message).toContain(`msg-in [incoming] ${peer} -> ${worker}`);
      expect(message).toContain(`msg-out [outgoing] ${worker} -> ${peer}`);
      expect(registry.get(worker)?.status).toBe("active");
      expect(scheduledMessages.listMessageDeliveries()).toHaveLength(2);

      for (const id of ["msg-in", "msg-out"]) {
        const cancelled = (await rootClient.callTool({
          name: "cancel_scheduled_message",
          arguments: { message_id: id, reason: "worker is done" },
        })) as CallToolResult;
        expect(cancelled.isError).toBeFalsy();
      }
      expect(scheduledMessages.listMessageDeliveries()).toEqual([]);

      const retired = (await rootClient.callTool({
        name: "retire_thread",
        arguments: { thread_id: worker },
      })) as CallToolResult;
      expect(retired.isError).toBeFalsy();
      expect(registry.get(worker)?.status).toBe("retired");
    });

    it("cancel_scheduled_message refuses a caller with no claim on the message", async () => {
      const { mesh, scheduledMessages } = await scenario();
      const stranger = mesh.spawn({
        charter: "stranger",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-4-6" },
      });
      const strangerClient = await connect(createAgentExecMcpServer(mesh, stranger, "root"));

      const refused = (await strangerClient.callTool({
        name: "cancel_scheduled_message",
        arguments: { message_id: "msg-in" },
      })) as CallToolResult;

      expect(refused.isError).toBe(true);
      expect(String(dataOf(refused))).toContain("may only cancel scheduled messages");
      expect(scheduledMessages.listMessageDeliveries()).toHaveLength(2);
    });

    it("retire_thread refuses while the subtree owns a live obligation", async () => {
      const scheduledMessages = new FakeScheduledMessages();
      const owned = new Map<string, Array<{ id: string; status: string; title: string | null }>>();
      const { mesh, registry } = setup({
        scheduledMessages,
        obligations: {
          findLiveByExternalRef: () => null,
          listLiveOwnedBy: (ownerId) => owned.get(ownerId) ?? [],
        },
      });
      const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
      const worker = mesh.spawn({
        charter: "worker",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-4-6" },
      });
      owned.set(worker, [{ id: "ob-7", status: "ready", title: "hand back the review" }]);

      const refused = (await client.callTool({
        name: "retire_thread",
        arguments: { thread_id: worker },
      })) as CallToolResult;

      expect(refused.isError).toBe(true);
      expect(String(dataOf(refused))).toContain("ob-7 [ready]");
      expect(registry.get(worker)?.status).toBe("active");

      owned.set(worker, []);
      const retired = (await client.callTool({
        name: "retire_thread",
        arguments: { thread_id: worker },
      })) as CallToolResult;
      expect(retired.isError).toBeFalsy();
      expect(registry.get(worker)?.status).toBe("retired");
    });

    it("retire_thread refuses while the subtree holds live event subscriptions, and succeeds after disposition (#540)", async () => {
      const scheduledMessages = new FakeScheduledMessages();
      const { mesh, registry } = setup({
        scheduledMessages,
        configuredEventSources: ["github:test-org/test-repo"],
      });
      const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
      const worker = mesh.spawn({
        charter: "worker",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-4-6" },
      });
      const workerClient = await connect(createAgentExecMcpServer(mesh, worker, "root"));

      mesh.subscribeEventSource("github:test-org/test-repo", "root", "root");
      mesh.delegateEventSource("github:test-org/test-repo/issues/10", worker, "root");
      const subRes = (await workerClient.callTool({
        name: "subscribe_event_source",
        arguments: { source: "github:test-org/test-repo" },
      })) as CallToolResult;
      expect(subRes.isError).toBeFalsy();

      const refused = (await client.callTool({
        name: "retire_thread",
        arguments: { thread_id: worker },
      })) as CallToolResult;

      expect(refused.isError).toBe(true);
      const message = String(dataOf(refused));
      expect(message).toContain("2 live event subscription(s) owned in its subtree");
      expect(message).toContain("github:test-org/test-repo/issues/10 [ownership]");
      expect(message).toContain("github:test-org/test-repo [subscription]");
      expect(message).toContain(
        "[ownership]: the holder delegates it onward (delegate_event_source, its parent included) " +
          "or the owner above it reclaims it (reclaim_event_source)"
      );
      expect(message).toContain(
        "[subscription]: the holder unsubscribes (unsubscribe_event_source), or an ancestor " +
          "unsubscribes it for them (unsubscribe_event_source with thread_id set to the holder)"
      );
      expect(registry.get(worker)?.status).toBe("active");

      const reclaimed = (await client.callTool({
        name: "reclaim_event_source",
        arguments: { source: "github:test-org/test-repo/issues/10" },
      })) as CallToolResult;
      expect(reclaimed.isError).toBeFalsy();

      const stillBlocked = (await client.callTool({
        name: "retire_thread",
        arguments: { thread_id: worker },
      })) as CallToolResult;
      expect(stillBlocked.isError).toBe(true);
      expect(String(dataOf(stillBlocked))).toContain("1 live event subscription(s)");
      expect(String(dataOf(stillBlocked))).toContain("github:test-org/test-repo [subscription]");

      const unsubscribed = (await workerClient.callTool({
        name: "unsubscribe_event_source",
        arguments: { source: "github:test-org/test-repo" },
      })) as CallToolResult;
      expect(unsubscribed.isError).toBeFalsy();

      const retired = (await client.callTool({
        name: "retire_thread",
        arguments: { thread_id: worker },
      })) as CallToolResult;
      expect(retired.isError).toBeFalsy();
      expect(registry.get(worker)?.status).toBe("retired");
    });

    // The holder-side disposition the refusal names: an [ownership] blocker
    // clears when the holder delegates it back to its parent through the same
    // tool that handed it down. No new tool and no ownership release without a
    // receiver — the source is owned by someone live at every step.
    it("retire_thread succeeds after the holder delegates its ownership back to its parent (#540)", async () => {
      const { mesh, registry } = setup({ configuredEventSources: ["github:test-org/test-repo"] });
      const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
      const worker = mesh.spawn({
        charter: "worker",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-4-6" },
      });
      const workerClient = await connect(createAgentExecMcpServer(mesh, worker, "root"));

      mesh.subscribeEventSource("github:test-org/test-repo", "root", "root");
      mesh.delegateEventSource("github:test-org/test-repo/pulls/11", worker, "root");

      const refused = (await client.callTool({
        name: "retire_thread",
        arguments: { thread_id: worker },
      })) as CallToolResult;
      expect(refused.isError).toBe(true);
      expect(String(dataOf(refused))).toContain(
        `github:test-org/test-repo/pulls/11 [ownership] held by ${worker}`
      );

      // `unsubscribe_event_source` is direct-subscription only: it does not
      // touch ownership, so the blocker stands.
      const unsubscribed = (await workerClient.callTool({
        name: "unsubscribe_event_source",
        arguments: { source: "github:test-org/test-repo/pulls/11" },
      })) as CallToolResult;
      expect(unsubscribed.isError).toBeFalsy();
      const stillBlocked = (await client.callTool({
        name: "retire_thread",
        arguments: { thread_id: worker },
      })) as CallToolResult;
      expect(stillBlocked.isError).toBe(true);
      expect(String(dataOf(stillBlocked))).toContain("1 live event subscription(s)");

      const handedBack = (await workerClient.callTool({
        name: "delegate_event_source",
        arguments: { child_thread_id: "root", source: "github:test-org/test-repo/pulls/11" },
      })) as CallToolResult;
      expect(handedBack.isError).toBeFalsy();
      expect(
        mesh
          .listSubscriptions()
          .filter((s) => s.resource === "github:test-org/test-repo/pulls/11" && !s.unsubscribedAt)
          .map((s) => s.actorId)
      ).toEqual(["root"]);

      const retired = (await client.callTool({
        name: "retire_thread",
        arguments: { thread_id: worker },
      })) as CallToolResult;
      expect(retired.isError).toBeFalsy();
      expect(registry.get(worker)?.status).toBe("retired");
    });

    // The parent-side disposition for a [subscription] blocker: a child that
    // opened a PR holds a mechanical direct subscription to it, and if the
    // child has wedged nobody else could clear it. Its ancestor names the
    // holder in `thread_id`; a non-ancestor is refused; nothing is retired
    // until the disposition has happened.
    it("retire_thread succeeds after the parent unsubscribes a wedged child's direct subscription by thread_id (#540)", async () => {
      const { mesh, registry } = setup({ configuredEventSources: ["github:test-org/test-repo"] });
      const rootClient = await connect(createAgentExecMcpServer(mesh, "root", "root"));
      const parent = mesh.spawn({
        charter: "parent",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-4-6" },
      });
      const child = mesh.spawn({
        charter: "child",
        parentId: parent,
        modelConfig: { provider: "claude", model: "claude-sonnet-4-6" },
      });
      const peer = mesh.spawn({
        charter: "peer",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-4-6" },
      });
      const parentClient = await connect(createAgentExecMcpServer(mesh, parent, "root"));
      const peerClient = await connect(createAgentExecMcpServer(mesh, peer, "root"));

      mesh.subscribeEventSource("github:test-org/test-repo", "root", "root");
      // What mechanicallySubscribeCreatedResource leaves behind when the child opens a PR.
      mesh.addEventSourceSubscriber("github:test-org/test-repo/pulls/12", child, child);

      const refused = (await parentClient.callTool({
        name: "retire_thread",
        arguments: { thread_id: child, force: true },
      })) as CallToolResult;
      expect(refused.isError).toBe(true);
      expect(String(dataOf(refused))).toContain(
        `github:test-org/test-repo/pulls/12 [subscription] held by ${child}`
      );
      expect(String(dataOf(refused))).toContain(
        "unsubscribe_event_source with thread_id set to the holder"
      );

      // A non-ancestor cannot dispose of it.
      const peerRefused = (await peerClient.callTool({
        name: "unsubscribe_event_source",
        arguments: { source: "github:test-org/test-repo/pulls/12", thread_id: child },
      })) as CallToolResult;
      expect(peerRefused.isError).toBe(true);
      expect(String(dataOf(peerRefused))).toContain(
        "you can only unsubscribe yourself or your own descendant threads"
      );
      expect(mesh.listEventSourceSubscriptions().map((s) => s.actorId)).toEqual([child]);

      // Nor can anyone name a thread that does not exist.
      const unknown = (await parentClient.callTool({
        name: "unsubscribe_event_source",
        arguments: { source: "github:test-org/test-repo/pulls/12", thread_id: "ghost" },
      })) as CallToolResult;
      expect(unknown.isError).toBe(true);
      expect(String(dataOf(unknown))).toContain("unknown thread id: ghost");

      const disposed = (await parentClient.callTool({
        name: "unsubscribe_event_source",
        arguments: { source: "github:test-org/test-repo/pulls/12", thread_id: child },
      })) as CallToolResult;
      expect(disposed.isError).toBeFalsy();
      expect(String(dataOf(disposed))).toBe(
        `unsubscribed ${child} from github:test-org/test-repo/pulls/12`
      );
      expect(mesh.listEventSourceSubscriptions()).toEqual([]);

      const retired = (await parentClient.callTool({
        name: "retire_thread",
        arguments: { thread_id: child },
      })) as CallToolResult;
      expect(retired.isError).toBeFalsy();
      expect(registry.get(child)?.status).toBe("retired");

      // The grandparent's authority reaches the same subtree; the root's own
      // subscriptions are untouched by any of this.
      expect(registry.get(parent)?.status).toBe("active");
      const rootRetired = (await rootClient.callTool({
        name: "retire_thread",
        arguments: { thread_id: parent },
      })) as CallToolResult;
      expect(rootRetired.isError).toBeFalsy();
    });
  });

  it("retire_thread refuses a queued report without force, but retires with force: true ", async () => {
    const held = heldRun();
    const { mesh, registry } = setup({ maxConcurrent: 1, childResponder: held.responder });
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const w1 = dataOf(
      (await client.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "worker 1",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      })) as CallToolResult
    ) as { thread_id: string };
    const w2 = dataOf(
      (await client.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "worker 2",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      })) as CallToolResult
    ) as { thread_id: string };

    mesh.sendMessage(w1.thread_id, "go", "root");
    mesh.sendMessage(w2.thread_id, "go", "root");
    await settle();

    expect(mesh.activeRunState(w1.thread_id)).toEqual({ actorId: w1.thread_id, phase: "running" });
    expect(mesh.activeRunState(w2.thread_id)).toEqual({ actorId: w2.thread_id, phase: "queued" });

    // Without force, retiring a queued thread is refused
    const unforcedRes = (await client.callTool({
      name: "retire_thread",
      arguments: { thread_id: w2.thread_id },
    })) as CallToolResult;
    expect(unforcedRes.isError).toBe(true);
    expect(String(dataOf(unforcedRes))).toContain(`${w2.thread_id} (queued)`);
    expect(registry.get(w2.thread_id)?.status).toBe("active");

    // With force: true, the queued run is cancelled and the thread is retired
    const forcedRes = (await client.callTool({
      name: "retire_thread",
      arguments: { thread_id: w2.thread_id, force: true },
    })) as CallToolResult;
    expect(forcedRes.isError).toBeFalsy();
    expect(dataOf(forcedRes)).toBe("retired");
    expect(registry.get(w2.thread_id)?.status).toBe("retired");

    held.release();
    await settle();
  });

  it("list_threads reports each report's in-flight run state", async () => {
    const held = heldRun();
    const { mesh } = setup({ childResponder: held.responder });
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const busy = dataOf(
      (await client.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "busy",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      })) as CallToolResult
    ) as { thread_id: string };
    const idle = dataOf(
      (await client.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "idle",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      })) as CallToolResult
    ) as { thread_id: string };
    mesh.sendMessage(busy.thread_id, "go", "root");
    await settle();

    const list = dataOf(
      (await client.callTool({ name: "list_threads", arguments: {} })) as CallToolResult
    ) as Array<{ thread_id: string; run_state: string }>;

    expect(list.find((t) => t.thread_id === busy.thread_id)?.run_state).toBe("running");
    expect(list.find((t) => t.thread_id === idle.thread_id)?.run_state).toBe("idle");

    held.release();
    await settle();
  });

  it("refuses to retire a non-descendant", async () => {
    const { mesh, registry } = setup();
    registry.upsert({
      id: "stranger",
      charter: "not mine",
      parentId: "someone-else",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const res = (await client.callTool({
      name: "retire_thread",
      arguments: { thread_id: "stranger" },
    })) as CallToolResult;
    expect(res.isError).toBe(true);
    expect(dataOf(res)).toBe("you can only retire your own descendant threads");
    expect(registry.get("stranger")?.status).toBe("active");
  });

  it("retire_thread reports unknown thread id for a nonexistent thread id ", async () => {
    const { mesh } = setup();
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const res = (await client.callTool({
      name: "retire_thread",
      arguments: { thread_id: "00000000-0000-4000-8000-000000000000" },
    })) as CallToolResult;
    expect(res.isError).toBe(true);
    expect(dataOf(res)).toBe("unknown thread id: 00000000-0000-4000-8000-000000000000");
  });

  it("introduce reports unknown thread id for nonexistent holder or target ", async () => {
    const { mesh } = setup();
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const { thread_id } = dataOf(
      (await client.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "worker",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      })) as CallToolResult
    ) as { thread_id: string };

    const res1 = (await client.callTool({
      name: "introduce",
      arguments: { holder_thread_id: "ghost-holder", target_thread_id: thread_id },
    })) as CallToolResult;
    expect(res1.isError).toBe(true);
    expect(dataOf(res1)).toBe("unknown thread id: ghost-holder");

    const res2 = (await client.callTool({
      name: "introduce",
      arguments: { holder_thread_id: thread_id, target_thread_id: "ghost-target" },
    })) as CallToolResult;
    expect(res2.isError).toBe(true);
    expect(dataOf(res2)).toBe("unknown thread id: ghost-target");
  });

  it("send_message delivers to a thread and is attributed to the caller", async () => {
    const { mesh } = setup();
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const { thread_id } = dataOf(
      (await client.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "x",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      })) as CallToolResult
    ) as { thread_id: string };
    const res = (await client.callTool({
      name: "send_message",
      arguments: { thread_id, body: "status?" },
    })) as CallToolResult;
    expect(res.isError).toBeFalsy();
    expect(dataOf(res)).toBe("sent");
  });

  it("stamps from the bound run at send time and rejects its ended context", async () => {
    const { inboxStore, mesh } = setup();
    let active = true;
    let responsive = false;
    const lease = bindRunContext("root", "run-a", (): ActiveRunContext | undefined =>
      active
        ? {
            actorId: "root",
            runId: "run-a",
            startedAt: "2026-01-01T00:00:00Z",
            selectedInboxEntryIds: [],
            primaryObligationId: null,
            effectiveResponsive: responsive,
          }
        : undefined
    );
    const client = await connect(
      createAgentExecMcpServer(mesh, "root", "root", undefined, {
        messageStamp: () => stampActor(lease.reader),
      })
    );
    const recipient = mesh.spawn({
      charter: "recipient",
      parentId: "root",
      modelConfig: { provider: "claude", model: "claude-sonnet-4-6" },
    });

    const existingEntries = new Set(inboxStore.list(recipient).entries.map((entry) => entry.id));
    expect(
      (
        await client.callTool({
          name: "send_message",
          arguments: { thread_id: recipient, body: "ordinary" },
        })
      ).isError
    ).toBeFalsy();
    const ordinaryEntries = inboxStore
      .list(recipient)
      .entries.filter((entry) => !existingEntries.has(entry.id));
    expect(ordinaryEntries).toHaveLength(1);
    expect(ordinaryEntries[0]?.payload.priority).toBeUndefined();

    responsive = true;
    const entriesBeforeResponsive = new Set(
      inboxStore.list(recipient).entries.map((entry) => entry.id)
    );
    expect(
      (
        await client.callTool({
          name: "send_message",
          arguments: { thread_id: recipient, body: "responsive" },
        })
      ).isError
    ).toBeFalsy();
    const responsiveEntries = inboxStore
      .list(recipient)
      .entries.filter((entry) => !entriesBeforeResponsive.has(entry.id));
    expect(responsiveEntries).toHaveLength(1);
    expect(responsiveEntries[0]?.payload.priority).toBe("responsive");

    active = false;
    const ended = await client.callTool({
      name: "send_message",
      arguments: { thread_id: recipient, body: "must not deliver" },
    });
    expect(ended.isError).toBe(true);
    expect(dataOf(ended as CallToolResult)).toContain("has ended");
    expect(inboxStore.list(recipient).entries).toHaveLength(2);
  });

  it("send_message reports a retired recipient instead of claiming delivery", async () => {
    const { mesh, registry } = setup();
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const { thread_id } = dataOf(
      (await client.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "x",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      })) as CallToolResult
    ) as { thread_id: string };
    mesh.retire(thread_id);

    const res = (await client.callTool({
      name: "send_message",
      arguments: { thread_id, body: "status?" },
    })) as CallToolResult;

    expect(registry.get(thread_id)?.status).toBe("retired");
    expect(res.isError).toBe(true);
    expect(dataOf(res)).toBe(`dropped — recipient ${thread_id} is not live (status: retired)`);
  });

  it("send_message reports unknown thread id for a recipient missing from the registry ", async () => {
    const { mesh } = setup();
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));

    const res = (await client.callTool({
      name: "send_message",
      arguments: { thread_id: "ghost", body: "status?" },
    })) as CallToolResult;

    expect(res.isError).toBe(true);
    expect(dataOf(res)).toBe("unknown thread id: ghost");
  });

  // ── Capability grants (ISSUE_NUM, phase 1a) ── granted to an actor by its thread id.

  it("grant_capability (root) grants an allow-listed capability to an actor and audits it", async () => {
    const { mesh, events, registry } = setup();
    registry.upsert({
      id: "iu-thread",
      charter: "iu steward",
      parentId: "root",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const res = (await client.callTool({
      name: "grant_capability",
      arguments: { actor_id: "iu-thread", capability: "understanding-write" },
    })) as CallToolResult;
    expect(res.isError).toBeFalsy();
    expect(mesh.activeCapabilitiesFor("iu-thread")).toEqual(["understanding-write"]);
    const audit = events.find((e) => e.kind === "capability_granted");
    expect(audit).toMatchObject({
      actorId: "iu-thread",
      detail: "understanding-write",
      payload: JSON.stringify({ grantedBy: "root" }),
    });
  });

  it("grant_capability rejects a capability outside the allow-list", async () => {
    const { mesh, registry } = setup();
    registry.upsert({
      id: "iu-thread",
      charter: "iu steward",
      parentId: "root",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const res = (await client.callTool({
      name: "grant_capability",
      arguments: { actor_id: "iu-thread", capability: "self-update" },
    })) as CallToolResult;
    expect(res.isError).toBe(true);
    expect(mesh.activeCapabilitiesFor("iu-thread")).toEqual([]);
  });

  it("revoke_capability (root) revokes an active grant and audits it", async () => {
    const { mesh, events, registry } = setup();
    registry.upsert({
      id: "iu-thread",
      charter: "iu steward",
      parentId: "root",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    await client.callTool({
      name: "grant_capability",
      arguments: { actor_id: "iu-thread", capability: "understanding-write" },
    });
    const res = (await client.callTool({
      name: "revoke_capability",
      arguments: { actor_id: "iu-thread", capability: "understanding-write" },
    })) as CallToolResult;
    expect(res.isError).toBeFalsy();
    expect(mesh.activeCapabilitiesFor("iu-thread")).toEqual([]);
    expect(events.some((e) => e.kind === "capability_revoked")).toBe(true);
  });

  it("list_grants (root) reports active and revoked grants", async () => {
    const { mesh, registry } = setup();
    registry.upsert({
      id: "iu-thread",
      charter: "iu steward",
      parentId: "root",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    await client.callTool({
      name: "grant_capability",
      arguments: { actor_id: "iu-thread", capability: "understanding-write" },
    });
    const grants = (
      dataOf(
        (await client.callTool({ name: "list_grants", arguments: {} })) as CallToolResult
      ) as Array<{ actorId: string; capability: string; grantedBy: string }>
    ).filter((grant) => grant.grantedBy !== "system:bootstrap");
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({
      actorId: "iu-thread",
      capability: "understanding-write",
      grantedBy: "root",
    });
  });

  it("grant_capability and revoke_capability (root) report unknown thread id for a nonexistent grantee ", async () => {
    const { mesh } = setup();
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));

    const grantRes = (await client.callTool({
      name: "grant_capability",
      arguments: { actor_id: "ghost", capability: "understanding-write" },
    })) as CallToolResult;
    expect(grantRes.isError).toBe(true);
    expect(dataOf(grantRes)).toBe("unknown thread id: ghost");

    const revokeRes = (await client.callTool({
      name: "revoke_capability",
      arguments: { actor_id: "ghost", capability: "understanding-write" },
    })) as CallToolResult;
    expect(revokeRes.isError).toBe(true);
    expect(dataOf(revokeRes)).toBe("unknown thread id: ghost");
  });

  // ── Parent-grantable secrets  ── the grantor is the endpoint identity,
  // threaded through to the mesh, which enforces root/parent authority.

  it("grant/revoke_capability on a non-root endpoint support both parent-grantable secrets", async () => {
    const { mesh, events } = setup();
    const rootSrv = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const { thread_id: parentId } = dataOf(
      (await rootSrv.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "parent",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      })) as CallToolResult
    ) as { thread_id: string };
    const parentSrv = await connect(createAgentExecMcpServer(mesh, parentId, "root"));
    const { thread_id: childId } = dataOf(
      (await parentSrv.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "child",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      })) as CallToolResult
    ) as { thread_id: string };

    for (const capability of ["secret:gemini-api-key", "secret:mistral-api-key"]) {
      const granted = (await parentSrv.callTool({
        name: "grant_capability",
        arguments: { actor_id: childId, capability },
      })) as CallToolResult;
      expect(granted.isError).toBeFalsy();
      expect(mesh.activeCapabilitiesFor(childId)).toEqual([capability]);
      // Audit event payload.grantedBy = the grantor (the parent endpoint's identity).
      const audit = events.find((e) => e.kind === "capability_granted" && e.detail === capability);
      expect(audit).toMatchObject({
        actorId: childId,
        detail: capability,
        payload: JSON.stringify({ grantedBy: parentId }),
      });

      const revoked = (await parentSrv.callTool({
        name: "revoke_capability",
        arguments: { actor_id: childId, capability },
      })) as CallToolResult;
      expect(revoked.isError).toBeFalsy();
      expect(mesh.activeCapabilitiesFor(childId)).toEqual([]);
    }
  });

  it("grant_capability on a non-root endpoint is rejected for a non-child grantee and for non-secret capabilities", async () => {
    const { mesh } = setup();
    const rootSrv = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const { thread_id: parentId } = dataOf(
      (await rootSrv.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "parent",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      })) as CallToolResult
    ) as { thread_id: string };
    const { thread_id: siblingId } = dataOf(
      (await rootSrv.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "sibling (root's child, not parent's)",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      })) as CallToolResult
    ) as { thread_id: string };
    const parentSrv = await connect(createAgentExecMcpServer(mesh, parentId, "root"));
    const { thread_id: childId } = dataOf(
      (await parentSrv.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "child",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      })) as CallToolResult
    ) as { thread_id: string };

    // Non-child grantee → rejected (the grant lands nowhere).
    const nonChild = (await parentSrv.callTool({
      name: "grant_capability",
      arguments: { actor_id: siblingId, capability: "secret:gemini-api-key" },
    })) as CallToolResult;
    expect(nonChild.isError).toBe(true);
    expect(mesh.activeCapabilitiesFor(siblingId)).toEqual([]);

    // Non-parent-grantable capability → rejected even for a direct child.
    const nonSecret = (await parentSrv.callTool({
      name: "grant_capability",
      arguments: { actor_id: childId, capability: "understanding-write" },
    })) as CallToolResult;
    expect(nonSecret.isError).toBe(true);
    expect(mesh.activeCapabilitiesFor(childId)).toEqual([]);

    // A generic secret OUTSIDE the parent-grantable allow-list → rejected for a
    // direct child too, whether or not the guessed file exists (#542 security
    // review): the authority check runs before containment, so the error is the
    // same either way and a non-root parent gets no existence oracle.
    writeFileSync(join(defaultTestSecretsDir, "webhook-secret"), "synthetic-webhook-value");
    for (const guessed of ["secret:webhook-secret", "secret:no-such-file"]) {
      const res = (await parentSrv.callTool({
        name: "grant_capability",
        arguments: { actor_id: childId, capability: guessed },
      })) as CallToolResult;
      expect(res.isError).toBe(true);
      expect(dataOf(res)).toBe(
        `only a capability-admin holder may grant ${guessed}; a parent without it may only grant: secret:gemini-api-key, secret:mistral-api-key`
      );
    }
    expect(mesh.activeCapabilitiesFor(childId)).toEqual([]);
    // Root may grant it; the parent may not then revoke it.
    const rootGrant = (await rootSrv.callTool({
      name: "grant_capability",
      arguments: { actor_id: childId, capability: "secret:webhook-secret" },
    })) as CallToolResult;
    expect(rootGrant.isError).toBeFalsy();
    const parentRevoke = (await parentSrv.callTool({
      name: "revoke_capability",
      arguments: { actor_id: childId, capability: "secret:webhook-secret" },
    })) as CallToolResult;
    expect(parentRevoke.isError).toBe(true);
    expect(mesh.activeCapabilitiesFor(childId)).toEqual(["secret:webhook-secret"]);
    rmSync(join(defaultTestSecretsDir, "webhook-secret"), { force: true });

    // Unknown grantee → returns unknown thread id error .
    const unknownGrantee = (await parentSrv.callTool({
      name: "grant_capability",
      arguments: { actor_id: "ghost", capability: "secret:gemini-api-key" },
    })) as CallToolResult;
    expect(unknownGrantee.isError).toBe(true);
    expect(dataOf(unknownGrantee)).toBe("unknown thread id: ghost");

    const unknownRevoke = (await parentSrv.callTool({
      name: "revoke_capability",
      arguments: { actor_id: "ghost", capability: "secret:gemini-api-key" },
    })) as CallToolResult;
    expect(unknownRevoke.isError).toBe(true);
    expect(dataOf(unknownRevoke)).toBe("unknown thread id: ghost");
  });

  it("grant_capability rejects secret traversal, missing file, and bare secret", async () => {
    const { mesh } = setup();
    const rootSrv = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const { thread_id: childId } = dataOf(
      (await rootSrv.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "child",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      })) as CallToolResult
    ) as { thread_id: string };

    for (const badCap of [
      "secret",
      "secret:",
      "secret:../outside",
      "secret:/etc/passwd",
      "secret:nonexistent-file",
    ]) {
      const res = (await rootSrv.callTool({
        name: "grant_capability",
        arguments: { actor_id: childId, capability: badCap },
      })) as CallToolResult;
      expect(res.isError).toBe(true);
    }
  });

  it("revive_thread (root) revives a retired thread and audits it", async () => {
    const { mesh, registry, events } = setup();
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const { thread_id } = dataOf(
      (await client.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "x",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      })) as CallToolResult
    ) as { thread_id: string };

    await client.callTool({ name: "retire_thread", arguments: { thread_id } });
    expect(registry.get(thread_id)?.status).toBe("retired");

    const res = (await client.callTool({
      name: "revive_thread",
      arguments: { thread_id },
    })) as CallToolResult;
    expect(res.isError).toBeFalsy();
    expect(registry.get(thread_id)?.status).toBe("active");

    const audit = events.find((e) => e.kind === "actor_revived");
    expect(audit).toMatchObject({
      actorId: thread_id,
      payload: JSON.stringify({ parentId: "root" }),
    });
  });

  it("does NOT expose the revive_thread tool on a non-root endpoint", async () => {
    const { mesh } = setup();
    const client = await connect(createAgentExecMcpServer(mesh, "worker-1", "root"));
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).not.toContain("revive_thread");
  });

  // The subscribe/unsubscribe tools are exposed on every endpoint, but they only
  // ever act on the caller and never take ownership — the invariant this test
  // protects is that a non-root actor still cannot inspect the whole mesh's
  // routing, nor claim a source that config does not cover (asserted below).
  it("exposes self-only subscribe/unsubscribe but not the root inspection tool on a non-root endpoint", async () => {
    const { mesh } = setup();
    const client = await connect(createAgentExecMcpServer(mesh, "worker-1", "root"));
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain("subscribe_event_source");
    expect(names).toContain("unsubscribe_event_source");
    expect(names).not.toContain("list_subscriptions");
    expect(names).toContain("delegate_event_source");
    expect(names).toContain("reclaim_event_source");
  });

  describe("Event source delegation tools (non-root, ISSUE_NUM §2)", () => {
    it("omits and refuses config on a config-implied root source over the boot union (#695)", async () => {
      const persistent = new InMemoryEventSourceOwnerStore();
      const boot = reconcileEventSources(
        persistent,
        ["gchat:spaces"],
        "root",
        () => "2026-01-01T00:00:00Z"
      );
      const { mesh } = setup({
        eventSourceOwners: boot.store,
        configuredEventSources: ["gchat:spaces"],
      });
      const rootClient = await connect(createAgentExecMcpServer(mesh, "root", "root"));
      const call = async (name: string, args: Record<string, unknown>) =>
        (await rootClient.callTool({ name, arguments: args })) as CallToolResult;

      // The root owns the configured source, but only through the boot-derived
      // row: it is not listed as configurable and a write says why.
      expect(dataOf(await call("list_event_sources", {}))).toEqual([]);
      const res = await call("set_event_source_config", {
        source: "gchat:spaces",
        config: { version: 1, chatWakeMode: "all" },
      });
      expect(res.isError).toBe(true);
      expect(dataOf(res)).toMatch(/implied by configured event sources.*self-delegate/i);
      expect(persistent.list()).toEqual([]);
      expect(boot.store.activeForResource("gchat:spaces")).toEqual([
        expect.objectContaining({ actorId: "root" }),
      ]);

      // Self-delegating an exact space creates the durable, configurable row.
      await call("delegate_event_source", { child_thread_id: "root", source: "gchat:spaces/team" });
      const set = await call("set_event_source_config", {
        source: "gchat:spaces/team",
        config: { version: 1, chatWakeMode: "all" },
      });
      expect(set.isError).toBeFalsy();
      expect(dataOf(await call("list_event_sources", {}))).toEqual([
        { resource: "gchat:spaces/team", config: { version: 1, chatWakeMode: "all" } },
      ]);
      expect(mesh.chatWakeModeFor("gchat:spaces/team")).toBe("all");
    });

    it("lists and configures only the caller's owned event sources (#692)", async () => {
      const { mesh, events } = setup();
      const rootClient = await connect(createAgentExecMcpServer(mesh, "root", "root"));
      await rootClient.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "space owner",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      });
      const ownerClient = await connect(createAgentExecMcpServer(mesh, "t1", "root"));
      mesh.subscribeEventSource("gchat:spaces", "root", "root");
      const call = async (client: typeof rootClient, name: string, args: Record<string, unknown>) =>
        (await client.callTool({ name, arguments: args })) as CallToolResult;

      // The config is a generic object attached to the exact source. Chat wake
      // mode is its first consumer, and the list is the owner's read surface.
      let res = await call(rootClient, "list_event_sources", {});
      expect(dataOf(res)).toEqual([{ resource: "gchat:spaces", config: null }]);
      res = await call(rootClient, "set_event_source_config", {
        source: "gchat:spaces",
        config: { routing: { priority: "normal" } },
      });
      expect(dataOf(res)).toEqual({
        resource: "gchat:spaces",
        config: { routing: { priority: "normal" } },
      });
      expect(dataOf(await call(rootClient, "list_event_sources", {}))).toEqual([
        { resource: "gchat:spaces", config: { routing: { priority: "normal" } } },
      ]);
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: "event_source_config_set",
          actorId: "root",
          detail: "gchat:spaces",
          payload: JSON.stringify({ configured: true }),
        })
      );
      res = await call(rootClient, "set_event_source_config", {
        source: "gchat:spaces/team",
        config: { version: 1, chatWakeMode: "all" },
      });
      // An inherited parent source is not materialized by a config write: that
      // would silently alter routing and retirement blockers. The owner must
      // first make its exact source explicit through the ordinary tool.
      expect(res.isError).toBe(true);
      expect(dataOf(res)).toMatch(
        /active exact source.*self-delegate.*receive an exact delegation/i
      );
      expect(events).not.toContainEqual(
        expect.objectContaining({
          kind: "event_source_subscribed",
          actorId: "root",
          detail: "gchat:spaces/team",
        })
      );
      await rootClient.callTool({
        name: "delegate_event_source",
        arguments: { child_thread_id: "root", source: "gchat:spaces/team" },
      });
      res = await call(rootClient, "set_event_source_config", {
        source: "gchat:spaces/team",
        config: { version: 1, chatWakeMode: "all" },
      });
      expect(res.isError).toBeFalsy();
      expect(dataOf(res)).toEqual({
        resource: "gchat:spaces/team",
        config: { version: 1, chatWakeMode: "all" },
      });
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: "event_source_subscribed",
          actorId: "root",
          detail: "gchat:spaces/team",
        })
      );

      await rootClient.callTool({
        name: "delegate_event_source",
        arguments: { child_thread_id: "t1", source: "gchat:spaces/team" },
      });

      res = await call(ownerClient, "list_event_sources", {});
      expect(dataOf(res)).toEqual([
        { resource: "gchat:spaces/team", config: { version: 1, chatWakeMode: "all" } },
      ]);
      res = await call(ownerClient, "set_event_source_config", {
        source: "gchat:spaces/team",
        config: { version: 1, chatWakeMode: "mentions" },
      });
      expect(res.isError).toBeFalsy();
      expect(mesh.chatWakeModeFor("gchat:spaces/team")).toBe("mentions");
      // Another of root's spaces is untouched, and the owner has no say over it.
      expect(mesh.chatWakeModeFor("gchat:spaces/other")).toBeUndefined();
      res = await call(ownerClient, "set_event_source_config", {
        source: "gchat:spaces/other",
        config: { version: 1, chatWakeMode: "all" },
      });
      expect(res.isError).toBe(true);
      expect(dataOf(res)).toMatch(/needs an active exact source/);

      // Having delegated the space away, root is no longer its owner either.
      res = await call(rootClient, "set_event_source_config", {
        source: "gchat:spaces/team",
        config: { version: 1, chatWakeMode: "mentions" },
      });
      expect(res.isError).toBe(true);
      expect(mesh.chatWakeModeFor("gchat:spaces/team")).toBe("mentions");

      res = await call(ownerClient, "set_event_source_config", {
        source: "gchat:spaces/team",
        config: null,
      });
      expect(dataOf(res)).toEqual({ resource: "gchat:spaces/team", config: null });
      expect(mesh.chatWakeModeFor("gchat:spaces/team")).toBeUndefined();
      // An unparseable or non-space resource returns undefined without throwing (#695).
      expect(mesh.chatWakeModeFor("malformed space name")).toBeUndefined();
      expect(mesh.chatWakeModeFor("gchat:spaces")).toBeUndefined();

      // A configured space is deliberately an exact ownership boundary. Moving
      // the broad Chat source does not silently move this source's config.
      await rootClient.callTool({
        name: "reclaim_event_source",
        arguments: { source: "gchat:spaces/team" },
      });
      await call(rootClient, "set_event_source_config", {
        source: "gchat:spaces/team",
        config: { version: 1, chatWakeMode: "all" },
      });
      await rootClient.callTool({
        name: "delegate_event_source",
        arguments: { child_thread_id: "t1", source: "gchat:spaces" },
      });
      expect(dataOf(await call(rootClient, "list_event_sources", {}))).toEqual(
        expect.arrayContaining([
          { resource: "gchat:spaces/team", config: { version: 1, chatWakeMode: "all" } },
        ])
      );
      expect(dataOf(await call(ownerClient, "list_event_sources", {}))).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ resource: "gchat:spaces/team" })])
      );
    });

    it("configures one Slack conversation's wake mode through its exact owner only (#1037)", async () => {
      const { mesh } = setup();
      const rootClient = await connect(createAgentExecMcpServer(mesh, "root", "root"));
      await rootClient.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "conversation owner",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      });
      const ownerClient = await connect(createAgentExecMcpServer(mesh, "t1", "root"));
      mesh.subscribeEventSource("slack:channels", "root", "root");
      const call = async (client: typeof rootClient, name: string, args: Record<string, unknown>) =>
        (await client.callTool({ name, arguments: args })) as CallToolResult;

      // Identical provider-local ids still name different conversations.
      mesh.subscribeEventSource("gchat:spaces/C1", "root", "root");
      await call(rootClient, "set_event_source_config", {
        source: "gchat:spaces/C1",
        config: { version: 1, chatWakeMode: "all" },
      });
      expect(mesh.chatWakeModeFor("gchat:spaces/C1")).toBe("all");

      // A broad Slack policy is not inherited by any one conversation.
      const broad = await call(rootClient, "set_event_source_config", {
        source: "slack:channels",
        config: { version: 1, chatWakeMode: "all" },
      });
      expect(broad.isError).toBeFalsy();
      expect(mesh.chatWakeModeFor("slack:channels/C1")).toBeUndefined();

      await call(rootClient, "delegate_event_source", {
        child_thread_id: "t1",
        source: "slack:channels/C1",
      });
      // Only the exact owner may write it; root delegated it away.
      let res = await call(rootClient, "set_event_source_config", {
        source: "slack:channels/C1",
        config: { version: 1, chatWakeMode: "all" },
      });
      expect(res.isError).toBe(true);
      expect(mesh.chatWakeModeFor("slack:channels/C1")).toBeUndefined();

      // all -> mentions -> unset, each read back from the exact row, keeping
      // unrelated keys the owner wrote alongside it.
      for (const mode of ["all", "mentions"] as const) {
        const config = { version: 1, chatWakeMode: mode, note: "kept" };
        res = await call(ownerClient, "set_event_source_config", {
          source: "slack:channels/C1",
          config,
        });
        expect(res.isError).toBeFalsy();
        expect(dataOf(await call(ownerClient, "list_event_sources", {}))).toEqual([
          { resource: "slack:channels/C1", config },
        ]);
        expect(mesh.chatWakeModeFor("slack:channels/C1")).toBe(mode);
        expect(mesh.chatWakeModeFor("gchat:spaces/C1")).toBe("all");
      }
      // Another conversation, and a thread or message below this one, borrow nothing.
      expect(mesh.chatWakeModeFor("slack:channels/C2")).toBeUndefined();
      expect(mesh.chatWakeModeFor("slack:channels/C1/messages/1.0")).toBeUndefined();
      expect(mesh.chatWakeModeFor("slack:channels")).toBeUndefined();
      expect(mesh.chatWakeModeFor("slack:channels/malformed channel")).toBeUndefined();
      expect(mesh.chatWakeModeFor("")).toBeUndefined();

      res = await call(ownerClient, "set_event_source_config", {
        source: "slack:channels/C1",
        config: { version: 1, chatWakeMode: "loud" },
      });
      expect(res.isError).toBeFalsy();
      expect(mesh.chatWakeModeFor("slack:channels/C1")).toBeUndefined();
      res = await call(ownerClient, "set_event_source_config", {
        source: "slack:channels/C1",
        config: null,
      });
      expect(dataOf(res)).toEqual({ resource: "slack:channels/C1", config: null });
      expect(mesh.chatWakeModeFor("slack:channels/C1")).toBeUndefined();
    });

    it("keeps opaque source configuration with its exact row during a live obligation claim (#692)", async () => {
      const issue = "github:MEK-Org/rusa/issues/692";
      const liveObligations: Record<string, string | null> = {};
      const { mesh } = setup({
        obligations: {
          findLiveByExternalRef: (ref) => {
            const ownerId = liveObligations[ref];
            return ownerId ? { ownerId } : null;
          },
        },
      });
      const rootClient = await connect(createAgentExecMcpServer(mesh, "root", "root"));
      await rootClient.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "live obligation owner",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      });
      const claimClient = await connect(createAgentExecMcpServer(mesh, "t1", "root"));
      const call = async (client: typeof rootClient, name: string, args: Record<string, unknown>) =>
        (await client.callTool({ name, arguments: args })) as CallToolResult;

      mesh.subscribeEventSource(issue, "root", "root");
      expect(
        dataOf(
          await call(rootClient, "set_event_source_config", {
            source: issue,
            config: { version: 1, label: "durable-row" },
          })
        )
      ).toEqual({ resource: issue, config: { version: 1, label: "durable-row" } });

      // The live obligation controls delivery, not the stored subscription row
      // or its opaque configuration.
      liveObligations[issue] = "t1";
      expect(dataOf(await call(claimClient, "list_event_sources", {}))).toEqual([]);
      const deniedClear = await call(claimClient, "set_event_source_config", {
        source: issue,
        config: null,
      });
      expect(deniedClear.isError).toBe(true);
      expect(dataOf(deniedClear)).toMatch(/needs an active exact source/);
      expect(dataOf(await call(rootClient, "list_event_sources", {}))).toEqual([
        { resource: issue, config: { version: 1, label: "durable-row" } },
      ]);

      // The exact owner may update its durable config without disturbing the
      // live claim that is currently routing delivery.
      expect(
        dataOf(
          await call(rootClient, "set_event_source_config", {
            source: issue,
            config: { version: 1, label: "retained-row" },
          })
        )
      ).toEqual({ resource: issue, config: { version: 1, label: "retained-row" } });
      expect(mesh.resolveEffectiveRoute(issue)).toMatchObject({
        governingSource: "obligation",
        principal: "t1",
      });
    });

    it("requires exact reclaim for a child-created chat wake boundary (#692)", async () => {
      const { mesh } = setup();
      const rootClient = await connect(createAgentExecMcpServer(mesh, "root", "root"));
      await rootClient.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "space owner",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      });
      const ownerClient = await connect(createAgentExecMcpServer(mesh, "t1", "root"));
      const call = async (client: typeof rootClient, name: string, args: Record<string, unknown>) =>
        (await client.callTool({ name, arguments: args })) as CallToolResult;

      mesh.subscribeEventSource("gchat:spaces", "root", "root");
      await rootClient.callTool({
        name: "delegate_event_source",
        arguments: { child_thread_id: "t1", source: "gchat:spaces" },
      });
      await ownerClient.callTool({
        name: "delegate_event_source",
        arguments: { child_thread_id: "t1", source: "gchat:spaces/team" },
      });
      expect(
        dataOf(
          await call(ownerClient, "set_event_source_config", {
            source: "gchat:spaces/team",
            config: { version: 1, chatWakeMode: "all" },
          })
        )
      ).toEqual({
        resource: "gchat:spaces/team",
        config: { version: 1, chatWakeMode: "all" },
      });

      // Reclaiming the broad source leaves the child's newly materialized exact
      // boundary in place. The parent must reclaim that exact source before the
      // child can be retired or the parent can change its mode.
      const broadReclaim = (await rootClient.callTool({
        name: "reclaim_event_source",
        arguments: { source: "gchat:spaces" },
      })) as CallToolResult;
      expect(broadReclaim.isError).toBeFalsy();
      expect(dataOf(await call(rootClient, "list_event_sources", {}))).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ resource: "gchat:spaces/team" })])
      );
      expect(dataOf(await call(ownerClient, "list_event_sources", {}))).toEqual(
        expect.arrayContaining([
          { resource: "gchat:spaces/team", config: { version: 1, chatWakeMode: "all" } },
        ])
      );

      const exactReclaim = (await rootClient.callTool({
        name: "reclaim_event_source",
        arguments: { source: "gchat:spaces/team" },
      })) as CallToolResult;
      expect(exactReclaim.isError).toBeFalsy();
      expect(dataOf(await call(rootClient, "list_event_sources", {}))).toEqual(
        expect.arrayContaining([
          { resource: "gchat:spaces/team", config: { version: 1, chatWakeMode: "all" } },
        ])
      );
    });

    it("lets a subscribed parent delegate to a child and reclaim the topic", async () => {
      const { mesh } = setup();
      const rootClient = await connect(createAgentExecMcpServer(mesh, "root", "root"));

      await rootClient.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "parent",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      });
      const parentClient = await connect(createAgentExecMcpServer(mesh, "t1", "root"));
      await parentClient.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "child",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      });
      mesh.subscribeEventSource("github:dummy-org", "root", "root");
      await rootClient.callTool({
        name: "delegate_event_source",
        arguments: {
          child_thread_id: "t1",
          kind: "github_repo",
          repo: "dummy-org/dummy-repo",
        },
      });

      const delegateRes = (await parentClient.callTool({
        name: "delegate_event_source",
        arguments: {
          child_thread_id: "t2",
          kind: "github_pr",
          repo: "dummy-org/dummy-repo",
          number: 616,
        },
      })) as CallToolResult;
      expect(delegateRes.isError).toBeFalsy();
      expect(dataOf(delegateRes)).toContain(
        "delegated github:dummy-org/dummy-repo/pulls/616 to t2"
      );

      let listRes = (await rootClient.callTool({
        name: "list_subscriptions",
        arguments: {},
      })) as CallToolResult;
      expect(ownersOf(listRes)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            actorId: "t2",
            resource: "github:dummy-org/dummy-repo/pulls/616",
            subscribedBy: "t1",
          }),
        ])
      );

      const reclaimRes = (await parentClient.callTool({
        name: "reclaim_event_source",
        arguments: { kind: "github_pr", repo: "dummy-org/dummy-repo", number: 616 },
      })) as CallToolResult;
      expect(reclaimRes.isError).toBeFalsy();
      expect(dataOf(reclaimRes)).toContain("reclaimed github:dummy-org/dummy-repo/pulls/616");

      listRes = (await rootClient.callTool({
        name: "list_subscriptions",
        arguments: {},
      })) as CallToolResult;
      expect(ownersOf(listRes)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            actorId: "t1",
            resource: "github:dummy-org/dummy-repo/pulls/616",
            subscribedBy: "t1",
          }),
        ])
      );
    });

    it("accepts a direct URL-style reference source string through the tool schema", async () => {
      const { mesh } = setup();
      const rootClient = await connect(createAgentExecMcpServer(mesh, "root", "root"));

      await rootClient.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "parent",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      });
      const parentClient = await connect(createAgentExecMcpServer(mesh, "t1", "root"));
      await parentClient.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "child",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      });
      const invalidRes = (await parentClient.callTool({
        name: "delegate_event_source",
        arguments: { child_thread_id: "t2", source: "not-a-reference" },
      })) as CallToolResult;
      expect(invalidRes.isError).toBe(true);
      expect(dataOf(invalidRes)).toContain("reference must be <scheme>:<path>");

      mesh.subscribeEventSource("github:dummy-org", "root", "root");
      await rootClient.callTool({
        name: "delegate_event_source",
        arguments: {
          child_thread_id: "t1",
          source: "github:dummy-org/dummy-repo",
        },
      });

      const delegateRes = (await parentClient.callTool({
        name: "delegate_event_source",
        arguments: {
          child_thread_id: "t2",
          source: "github:dummy-org/dummy-repo/issues/42",
        },
      })) as CallToolResult;
      expect(delegateRes.isError).toBeFalsy();
      expect(dataOf(delegateRes)).toContain(
        "delegated github:dummy-org/dummy-repo/issues/42 to t2"
      );

      const listRes = (await rootClient.callTool({
        name: "list_subscriptions",
        arguments: {},
      })) as CallToolResult;
      expect(ownersOf(listRes)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            actorId: "t2",
            resource: "github:dummy-org/dummy-repo/issues/42",
            subscribedBy: "t1",
          }),
        ])
      );
    });

    it("accepts a github_branch resource through the tool schema and round-trips it", async () => {
      const { mesh } = setup();
      const rootClient = await connect(createAgentExecMcpServer(mesh, "root", "root"));

      await rootClient.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "parent",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      });
      const parentClient = await connect(createAgentExecMcpServer(mesh, "t1", "root"));
      await parentClient.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "child",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      });
      mesh.subscribeEventSource("github:dummy-org", "root", "root");
      await rootClient.callTool({
        name: "delegate_event_source",
        arguments: {
          child_thread_id: "t1",
          kind: "github_repo",
          repo: "dummy-org/dummy-repo",
        },
      });

      // Regression for ISSUE_NUM: the tool-schema `kind` enum must accept "github_branch",
      // otherwise the Zod boundary rejects branch resources before parseEventResource runs.
      const delegateRes = (await parentClient.callTool({
        name: "delegate_event_source",
        arguments: {
          child_thread_id: "t2",
          kind: "github_branch",
          repo: "dummy-org/dummy-repo",
          ref: "refs/heads/staging",
        },
      })) as CallToolResult;
      expect(delegateRes.isError).toBeFalsy();
      expect(dataOf(delegateRes)).toContain(
        "delegated github:dummy-org/dummy-repo/branches/staging to t2"
      );

      let listRes = (await rootClient.callTool({
        name: "list_subscriptions",
        arguments: {},
      })) as CallToolResult;
      expect(ownersOf(listRes)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            actorId: "t2",
            resource: "github:dummy-org/dummy-repo/branches/staging",
            subscribedBy: "t1",
          }),
        ])
      );

      const reclaimRes = (await parentClient.callTool({
        name: "reclaim_event_source",
        arguments: {
          kind: "github_branch",
          repo: "dummy-org/dummy-repo",
          ref: "refs/heads/staging",
        },
      })) as CallToolResult;
      expect(reclaimRes.isError).toBeFalsy();
      expect(dataOf(reclaimRes)).toContain(
        "reclaimed github:dummy-org/dummy-repo/branches/staging"
      );

      listRes = (await rootClient.callTool({
        name: "list_subscriptions",
        arguments: {},
      })) as CallToolResult;
      expect(ownersOf(listRes)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            actorId: "t1",
            resource: "github:dummy-org/dummy-repo/branches/staging",
            subscribedBy: "t1",
          }),
        ])
      );
    });

    it("accepts the subscribable system family through the tool schema", async () => {
      const { mesh } = setup();
      const rootClient = await connect(createAgentExecMcpServer(mesh, "root", "root"));
      await rootClient.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "system owner",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      });
      mesh.subscribeEventSource("system:events", "root", "root");

      const result = (await rootClient.callTool({
        name: "delegate_event_source",
        arguments: { child_thread_id: "t1", kind: "system" },
      })) as CallToolResult;

      expect(result.isError).toBeFalsy();
      expect(dataOf(result)).toContain("delegated system:events to t1");
      expect(mesh.listSubscriptions()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ actorId: "t1", resource: "system:events" }),
        ])
      );
    });

    it("rejects a non-held topic", async () => {
      const { mesh } = setup();
      const rootClient = await connect(createAgentExecMcpServer(mesh, "root", "root"));
      await rootClient.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "parent",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      });
      const parentClient = await connect(createAgentExecMcpServer(mesh, "t1", "root"));
      await parentClient.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "child",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      });

      const res = (await parentClient.callTool({
        name: "delegate_event_source",
        arguments: {
          child_thread_id: "t2",
          kind: "github_pr",
          repo: "dummy-org/dummy-repo",
          number: 616,
        },
      })) as CallToolResult;
      expect(res.isError).toBe(true);
      expect((res.content[0] as { text: string }).text).toContain("current effective owner");
    });

    it("lets root delegate from its org root source and list the assignment", async () => {
      const { mesh } = setup();
      const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
      mesh.subscribeEventSource("github:dummy-org", "root", "root");

      await client.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "repo worker",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      });

      const delegateRes = (await client.callTool({
        name: "delegate_event_source",
        arguments: {
          child_thread_id: "t1",
          kind: "github_repo",
          repo: "dummy-org/dummy-repo",
        },
      })) as CallToolResult;
      expect(delegateRes.isError).toBeFalsy();

      const listRes = (await client.callTool({
        name: "list_subscriptions",
        arguments: {},
      })) as CallToolResult;
      expect(ownersOf(listRes)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            actorId: "root",
            resource: "github:dummy-org",
            subscribedBy: "root",
          }),
          expect.objectContaining({
            actorId: "t1",
            resource: "github:dummy-org/dummy-repo",
            subscribedBy: "root",
          }),
        ])
      );
    });
  });

  describe("Direct subscription tools", () => {
    const REPO = "github:dummy-org/dummy-repo";
    const ISSUE = "github:dummy-org/dummy-repo/issues/9";

    it("subscribes and unsubscribes the caller, and only the caller", async () => {
      const { mesh } = setup();
      const rootClient = await connect(createAgentExecMcpServer(mesh, "root", "root"));
      await rootClient.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "watcher",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      });
      const watcherClient = await connect(createAgentExecMcpServer(mesh, "t1", "root"));

      const subscribed = (await watcherClient.callTool({
        name: "subscribe_event_source",
        arguments: { source: ISSUE },
      })) as CallToolResult;
      expect(subscribed.isError).toBeFalsy();
      expect(dataOf(subscribed)).toContain(`subscribed to ${ISSUE}`);

      // The tool takes no actor argument at all: a subscription is a claim on
      // your own attention, so there is no shape of call that puts another
      // actor on a source's delivery list.
      expect(mesh.listEventSourceSubscriptions()).toEqual([
        expect.objectContaining({ resource: ISSUE, actorId: "t1", subscribedBy: "t1" }),
      ]);
      const schema = (await watcherClient.listTools()).tools.find(
        (tool) => tool.name === "subscribe_event_source"
      )?.inputSchema;
      expect(Object.keys(schema?.properties ?? {})).not.toContain("child_thread_id");

      const unsubscribed = (await watcherClient.callTool({
        name: "unsubscribe_event_source",
        arguments: { source: ISSUE },
      })) as CallToolResult;
      expect(unsubscribed.isError).toBeFalsy();
      expect(mesh.listEventSourceSubscriptions()).toEqual([]);
    });

    it("takes no ownership, so the owner keeps the source", async () => {
      const { mesh } = setup();
      const rootClient = await connect(createAgentExecMcpServer(mesh, "root", "root"));
      await rootClient.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "watcher",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      });
      mesh.subscribeEventSource(ISSUE, "root", "root");

      const watcherClient = await connect(createAgentExecMcpServer(mesh, "t1", "root"));
      const res = (await watcherClient.callTool({
        name: "subscribe_event_source",
        arguments: { source: ISSUE },
      })) as CallToolResult;

      // Contrast with delegate_event_source, which would have to displace root.
      expect(res.isError).toBeFalsy();
      expect(
        mesh.listSubscriptions().filter((s) => s.resource === ISSUE && !s.unsubscribedAt)
      ).toEqual([expect.objectContaining({ actorId: "root" })]);
    });

    it("accepts the legacy kind/repo/number schema as delegation does", async () => {
      const { mesh } = setup();
      const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
      const res = (await client.callTool({
        name: "subscribe_event_source",
        arguments: { kind: "github_issue", repo: "dummy-org/dummy-repo", number: 9 },
      })) as CallToolResult;
      expect(res.isError).toBeFalsy();
      expect(mesh.listEventSourceSubscriptions().map((s) => s.resource)).toEqual([ISSUE]);
    });

    it("refuses a source outside this instance's configured scope", async () => {
      const { mesh } = setup({ configuredEventSources: [REPO] });
      const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));

      const refused = (await client.callTool({
        name: "subscribe_event_source",
        arguments: { source: "github:other-org/elsewhere" },
      })) as CallToolResult;
      expect(refused.isError).toBeTruthy();
      expect(String(dataOf(refused))).toContain("not anchored in a configured event source");
      expect(mesh.listEventSourceSubscriptions()).toEqual([]);

      const allowed = (await client.callTool({
        name: "subscribe_event_source",
        arguments: { source: ISSUE },
      })) as CallToolResult;
      expect(allowed.isError).toBeFalsy();
    });

    it("list_subscriptions reports owners and subscribers separately", async () => {
      const { mesh } = setup();
      const rootClient = await connect(createAgentExecMcpServer(mesh, "root", "root"));
      await rootClient.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "watcher",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      });
      mesh.subscribeEventSource(ISSUE, "root", "root");
      await (await connect(createAgentExecMcpServer(mesh, "t1", "root"))).callTool({
        name: "subscribe_event_source",
        arguments: { source: ISSUE },
      });

      const listed = dataOf(
        (await rootClient.callTool({
          name: "list_subscriptions",
          arguments: {},
        })) as CallToolResult
      ) as { owners: { actorId: string }[]; subscribers: { actorId: string }[] };

      // One source, two different relationships to it — reporting only the
      // owner half under this name would read as the whole answer.
      expect(listed.owners).toEqual([
        expect.objectContaining({ resource: ISSUE, actorId: "root" }),
      ]);
      expect(listed.subscribers).toEqual([
        expect.objectContaining({ resource: ISSUE, actorId: "t1" }),
      ]);
    });

    it("exposes obligation-governed effective ownership ahead of stored subscriptions and reconciles delegation failure (#369)", async () => {
      const liveObligations: Record<string, string | null> = {};
      const { mesh } = setup({
        obligations: {
          findLiveByExternalRef: (ref) => {
            const ownerId = liveObligations[ref];
            return ownerId ? { ownerId } : null;
          },
        },
      });
      const rootClient = await connect(createAgentExecMcpServer(mesh, "root", "root"));

      // Spawn investigator/worker actor
      await rootClient.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "investigator",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      });
      // Root holds exact stored subscription
      mesh.subscribeEventSource(ISSUE, "root", "root");

      // Live obligation claims the exact issue and is owned by investigator (t1)
      liveObligations[ISSUE] = "t1";

      // Attempting to delegate fails because caller is not effective owner
      const failedDelegation = (await rootClient.callTool({
        name: "delegate_event_source",
        arguments: {
          child_thread_id: "t1",
          source: ISSUE,
        },
      })) as CallToolResult;
      expect(failedDelegation.isError).toBe(true);
      expect(String(dataOf(failedDelegation))).toContain(
        "caller is not the current effective owner"
      );

      // Root routing audit reconciles effective ownership for the canonical source
      const audited = dataOf(
        (await rootClient.callTool({
          name: "list_subscriptions",
          arguments: { source: ISSUE },
        })) as CallToolResult
      ) as {
        owners: unknown[];
        subscribers: unknown[];
        effectiveRoute: {
          resource: string;
          governingSource: string;
          principal: string;
          resourceLevel: string;
          isLive: boolean;
        };
      };

      expect(audited.effectiveRoute).toMatchObject({
        resource: ISSUE,
        governingSource: "obligation",
        principal: "t1",
        resourceLevel: ISSUE,
        isLive: true,
      });

      // Audit without arguments returns raw stored owners and subscribers without targeted effectiveRoute
      const baseAudit = dataOf(
        (await rootClient.callTool({
          name: "list_subscriptions",
          arguments: {},
        })) as CallToolResult
      ) as Record<string, unknown>;
      expect(baseAudit.owners).toBeDefined();
      expect(baseAudit.subscribers).toBeDefined();
      expect(baseAudit.effectiveRoute).toBeUndefined();

      // When the obligation becomes terminal, diagnostic falls back to stored subscription
      liveObligations[ISSUE] = null;

      const fallbackAudit = dataOf(
        (await rootClient.callTool({
          name: "list_subscriptions",
          arguments: { source: ISSUE },
        })) as CallToolResult
      ) as {
        effectiveRoute: {
          resource: string;
          governingSource: string;
          principal: string;
          resourceLevel: string;
          isLive: boolean;
        };
      };

      expect(fallbackAudit.effectiveRoute).toMatchObject({
        resource: ISSUE,
        governingSource: "subscription",
        principal: "root",
        resourceLevel: ISSUE,
        isLive: true,
      });

      // Root delegation now succeeds
      const succeedDelegation = (await rootClient.callTool({
        name: "delegate_event_source",
        arguments: {
          child_thread_id: "t1",
          source: ISSUE,
        },
      })) as CallToolResult;
      expect(succeedDelegation.isError).toBeFalsy();
    });

    it("rejects partially specified resource arguments instead of silent fallback (#369)", async () => {
      const { mesh } = setup();
      const rootClient = await connect(createAgentExecMcpServer(mesh, "root", "root"));
      const result = (await rootClient.callTool({
        name: "list_subscriptions",
        arguments: { kind: "github_issue", repo: "synthetic-org/synthetic-repo" },
      })) as CallToolResult;
      expect(result.isError).toBe(true);
      expect(String(dataOf(result))).toContain("number is required for github_issue inspection");
    });

    it("preserves direct subscriptions as delivery-only in diagnostic output (#369)", async () => {
      const { mesh } = setup();
      const rootClient = await connect(createAgentExecMcpServer(mesh, "root", "root"));
      await rootClient.callTool({
        name: "spawn_actor",
        arguments: {
          charter: "watcher",
          model_config: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      });
      mesh.subscribeEventSource(ISSUE, "root", "root");

      const watcherClient = await connect(createAgentExecMcpServer(mesh, "t1", "root"));
      await watcherClient.callTool({
        name: "subscribe_event_source",
        arguments: { source: ISSUE },
      });

      const audit = dataOf(
        (await rootClient.callTool({
          name: "list_subscriptions",
          arguments: { source: ISSUE },
        })) as CallToolResult
      ) as {
        owners: unknown[];
        subscribers: Array<{ resource: string; actorId: string }>;
        effectiveRoute: {
          governingSource: string;
          principal: string;
        };
      };

      // Watcher is present in direct subscribers, but effectiveRoute principal remains root
      expect(audit.subscribers).toEqual([
        expect.objectContaining({ resource: ISSUE, actorId: "t1" }),
      ]);
      expect(audit.effectiveRoute.governingSource).toBe("subscription");
      expect(audit.effectiveRoute.principal).toBe("root");

      // Watcher cannot delegate
      const watcherDelegate = (await watcherClient.callTool({
        name: "delegate_event_source",
        arguments: {
          child_thread_id: "root",
          source: ISSUE,
        },
      })) as CallToolResult;
      expect(watcherDelegate.isError).toBe(true);
      expect(String(dataOf(watcherDelegate))).toContain(
        "caller is not the current effective owner"
      );
    });
  });
});

describe("availability hold tools (#539)", () => {
  const NOW = Date.parse("2026-10-05T12:00:00.000Z");

  function holdDeps() {
    const db = new Database(":memory:");
    runMigrations(db);
    const repo = new AvailabilityHoldRepository(db);
    const availabilityHolds = new AvailabilityHolds({ repo, now: () => NOW });
    // Production normalizes before checking the configured providers.
    const validateHoldScope = (provider: string, models: readonly string[]) => {
      if (!["kimi", "codex"].includes(provider.toLowerCase())) {
        throw new Error(`provider ${provider} is not configured; no hold was placed`);
      }
      if (models.includes("typo")) throw new Error("catalog does not list typo");
    };
    return { repo, availabilityHolds, options: { availabilityHolds, validateHoldScope } };
  }

  const call = async (client: Client, name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })) as CallToolResult;

  it("sets, lists and clears provider-wide and model-scoped holds for the configured actor", async () => {
    const { mesh, events } = setup();
    const { repo, availabilityHolds, options } = holdDeps();
    const root = await connect(createAgentExecMcpServer(mesh, "root", "root", undefined, options));

    const wide = await call(root, "set_availability_hold", {
      provider: "Kimi",
      expiry: "2026-10-05T18:52:00Z",
      reason: "capacity",
    });
    expect(wide.isError).toBeFalsy();
    expect(dataOf(wide)).toEqual([
      {
        provider: "kimi",
        model: null,
        origin: "mesh",
        expiry: "2026-10-05T18:52:00.000Z",
        reason: "capacity",
        created_by: "root",
        created_at: new Date(NOW).toISOString(),
      },
    ]);
    const scoped = await call(root, "set_availability_hold", {
      provider: "codex",
      models: ["gpt-5.5", "gpt-5.5-mini"],
    });
    expect(scoped.isError).toBeFalsy();
    expect(availabilityHolds.isHeld("codex", "gpt-5.5")).toBe(true);
    expect(availabilityHolds.isHeld("codex", "gpt-5.6")).toBe(false);

    const listed = await call(root, "list_availability_holds", {});
    expect(
      (dataOf(listed) as Array<{ provider: string; model: string | null }>).map(
        ({ provider, model }) => `${provider}/${model ?? "*"}`
      )
    ).toEqual(["codex/gpt-5.5", "codex/gpt-5.5-mini", "kimi/*"]);

    const cleared = await call(root, "clear_availability_hold", {
      provider: "codex",
      models: ["gpt-5.5"],
    });
    expect(dataOf(cleared)).toEqual({
      released: [expect.objectContaining({ provider: "codex", model: "gpt-5.5" })],
      expired_removed: 0,
    });
    expect(availabilityHolds.isHeld("codex", "gpt-5.5")).toBe(false);
    expect(availabilityHolds.isHeld("codex", "gpt-5.5-mini")).toBe(true);
    expect(repo.list()).toHaveLength(2);

    // A record that already expired is counted apart, never reported as released.
    repo.set({
      provider: "kimi",
      origin: "mesh",
      models: ["kimi-k2"],
      expiry: "2026-10-05T11:00:00Z",
      createdBy: "root",
      createdAt: "2026-10-05T10:00:00Z",
    });
    const kimi = await call(root, "clear_availability_hold", { provider: "kimi" });
    expect(dataOf(kimi)).toEqual({
      released: [expect.objectContaining({ provider: "kimi", model: null })],
      expired_removed: 1,
    });

    const details = events
      .filter((event) => event.kind === "root_control_action")
      .map((event) => event.detail);
    expect(details).toEqual([
      "model-admin set_availability_hold",
      "model-admin set_availability_hold",
      "model-admin clear_availability_hold",
      "model-admin clear_availability_hold",
    ]);
  });

  it("refuses an unmeetable or empty scope or a past expiry and stores nothing", async () => {
    const { mesh } = setup();
    const { repo, options } = holdDeps();
    const root = await connect(createAgentExecMcpServer(mesh, "root", "root", undefined, options));

    const unknown = await call(root, "set_availability_hold", { provider: "mystery" });
    expect(unknown.isError).toBe(true);
    expect(dataOf(unknown)).toMatch(/not configured/);
    const typo = await call(root, "set_availability_hold", { provider: "kimi", models: ["typo"] });
    expect(typo.isError).toBe(true);
    // An empty list is not the omitted list: it must not widen to the provider.
    const empty = await call(root, "set_availability_hold", { provider: "kimi", models: [] });
    expect(empty.isError).toBe(true);
    const past = await call(root, "set_availability_hold", {
      provider: "kimi",
      expiry: "2026-10-05T11:59:59Z",
    });
    expect(past.isError).toBe(true);
    expect(dataOf(past)).toMatch(/must be in the future/);
    expect(repo.list()).toEqual([]);
  });

  it("refuses a non-root actor even when it holds model-admin", async () => {
    const { mesh, registry, capabilityGrants } = setup();
    registry.upsert({
      id: "0b2c3d4e-steward",
      charter: "steward",
      parentId: "root",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });
    capabilityGrants.grant({
      actorId: "0b2c3d4e-steward",
      capability: MODEL_ADMIN_CAPABILITY,
      grantedBy: "test",
      grantedAt: "2026-01-01T00:00:00Z",
    });
    const { repo, options } = holdDeps();
    const steward = await connect(
      createAgentExecMcpServer(mesh, "0b2c3d4e-steward", "root", undefined, options)
    );
    const names = (await steward.listTools()).tools.map((tool) => tool.name);
    expect(mesh.hasActiveCapability("0b2c3d4e-steward", MODEL_ADMIN_CAPABILITY)).toBe(true);
    for (const tool of ROOT_HOLD_TOOLS) expect(names).not.toContain(tool);
    const refused = await call(steward, "set_availability_hold", { provider: "kimi" });
    expect(refused.isError).toBe(true);
    expect(repo.list()).toEqual([]);
  });

  it("denies root's open session once model-admin is revoked", async () => {
    const { mesh, capabilityGrants } = setup();
    const { repo, options } = holdDeps();
    const root = await connect(createAgentExecMcpServer(mesh, "root", "root", undefined, options));
    capabilityGrants.revoke("root", MODEL_ADMIN_CAPABILITY, "2026-01-01T00:00:01Z");
    const denied = await call(root, "set_availability_hold", { provider: "kimi" });
    expect(denied.isError).toBe(true);
    expect(dataOf(denied)).toMatch(/model-admin/);
    expect(repo.list()).toEqual([]);
  });
});

describe("runtime model-class management", () => {
  const config = {
    providers: {
      claude: { cliCommand: "claude" },
      codex: { cliCommand: "codex" },
    },
  } as unknown as RusaConfig;

  function hooks(store: ModelClassRepository) {
    return {
      validateSpawn: (req: SpawnRequest) => ({
        modelConfig: validateModelConfigPool(config, resolveModelClasses(store, req.modelConfig), {
          portable: req.context?.type === "portable",
        }),
        warnings: [],
      }),
      validateModel: (record: ActorRecord, modelConfig: ModelConfigInput) =>
        validateModelConfigPool(
          config,
          fillModelConfigFromCurrent(resolveModelClasses(store, modelConfig), record.modelConfig),
          { portable: record.context?.type === "portable" }
        ),
    };
  }

  function managementOptions(store: ModelClassRepository) {
    return {
      modelClasses: store,
      validateModelClass: (input: ModelConfigInput) =>
        validateModelConfigPool(config, input, { portable: true }),
    };
  }

  it("updates a class then resolves its new committed definition without a restart", async () => {
    const db = new Database(":memory:");
    runMigrations(db);
    const store = new ModelClassRepository(db);
    const { mesh, registry } = setup(hooks(store));
    const root = await connect(
      createAgentExecMcpServer(mesh, "root", "root", undefined, managementOptions(store))
    );
    const rootTools = (await root.listTools()).tools.map((tool) => tool.name);
    expect(rootTools).toContain("list_model_classes");
    expect(rootTools).toContain("set_model_class");
    expect(rootTools).toContain("delete_model_class");

    const firstSet = (await root.callTool({
      name: "set_model_class",
      arguments: {
        name: "review",
        model_config: { provider: "claude", model: "claude-opus-4-8" },
      },
    })) as CallToolResult;
    expect(firstSet.isError).toBeFalsy();
    const firstSpawn = (await root.callTool({
      name: "spawn_actor",
      arguments: {
        charter: "first",
        model_config: { class: "review" },
        context_mode: "tail",
      },
    })) as CallToolResult;
    const firstId = (dataOf(firstSpawn) as { thread_id: string }).thread_id;
    expect(registry.get(firstId)?.modelConfig).toEqual([
      { provider: "claude", model: "claude-opus-4-8", effort: undefined },
    ]);

    const update = (await root.callTool({
      name: "set_model_class",
      arguments: {
        name: "review",
        model_config: { provider: "codex", model: "gpt-5.6-sol" },
      },
    })) as CallToolResult;
    expect(update.isError).toBeFalsy();
    // The class edit is deliberately not late-bound into existing records.
    expect(registry.get(firstId)?.modelConfig).toEqual([
      { provider: "claude", model: "claude-opus-4-8", effort: undefined },
    ]);
    const setExisting = (await root.callTool({
      name: "set_actor_model",
      arguments: { actor_id: firstId, model_config: { class: "review" } },
    })) as CallToolResult;
    expect(setExisting.isError).toBeFalsy();
    expect(registry.get(firstId)?.modelConfig).toEqual([
      { provider: "codex", model: "gpt-5.6-sol", effort: undefined },
    ]);
    const secondSpawn = (await root.callTool({
      name: "spawn_actor",
      arguments: { charter: "second", model_config: { class: "review" } },
    })) as CallToolResult;
    const secondId = (dataOf(secondSpawn) as { thread_id: string }).thread_id;
    expect(registry.get(secondId)?.modelConfig).toEqual([
      { provider: "codex", model: "gpt-5.6-sol", effort: undefined },
    ]);
    db.close();
  });

  it("rejects invalid definitions and unknown classes, and never exposes management to workers", async () => {
    const db = new Database(":memory:");
    runMigrations(db);
    const store = new ModelClassRepository(db);
    const { mesh } = setup(hooks(store));
    const root = await connect(
      createAgentExecMcpServer(mesh, "root", "root", undefined, managementOptions(store))
    );
    const invalid = (await root.callTool({
      name: "set_model_class",
      arguments: { name: "bad", model_config: { provider: "claude" } },
    })) as CallToolResult;
    expect(invalid.isError).toBe(true);
    const unknown = (await root.callTool({
      name: "spawn_actor",
      arguments: { charter: "work", model_config: { class: "missing" } },
    })) as CallToolResult;
    expect(unknown.isError).toBe(true);
    const worker = await connect(
      createAgentExecMcpServer(mesh, "worker-1", "root", undefined, managementOptions(store))
    );
    const names = (await worker.listTools()).tools.map((tool) => tool.name);
    expect(names).not.toContain("set_model_class");
    expect(names).not.toContain("delete_model_class");
    expect(names).not.toContain("list_model_classes");
    db.close();
  });

  it("refuses to delete a class when a live worker is bound to it by reference", async () => {
    const db = new Database(":memory:");
    runMigrations(db);
    const store = new ModelClassRepository(db);
    const { mesh } = setup(hooks(store));
    const root = await connect(
      createAgentExecMcpServer(mesh, "root", "root", undefined, managementOptions(store))
    );

    const setRes = (await root.callTool({
      name: "set_model_class",
      arguments: {
        name: "review",
        model_config: { provider: "claude", model: "claude-opus-4-8" },
      },
    })) as CallToolResult;
    expect(setRes.isError).toBeFalsy();

    const spawnRes = (await root.callTool({
      name: "spawn_actor",
      arguments: {
        charter: "worker",
        model_config: { class: "review" },
        context_mode: "tail",
      },
    })) as CallToolResult;
    expect(spawnRes.isError).toBeFalsy();
    const workerId = (dataOf(spawnRes) as { thread_id: string }).thread_id;

    const deleteRes = (await root.callTool({
      name: "delete_model_class",
      arguments: { name: "review" },
    })) as CallToolResult;

    expect(deleteRes.isError).toBe(true);
    expect(String(dataOf(deleteRes))).toContain(
      `Cannot delete model class 'review': referenced by live actor(s): ${workerId}. Rebind these actors first.`
    );
    expect(store.get("review")).toBeDefined();
    db.close();
  });

  it("refuses to delete a class when root is bound to it by reference", async () => {
    const db = new Database(":memory:");
    runMigrations(db);
    const store = new ModelClassRepository(db);
    const { mesh } = setup(hooks(store));
    const root = await connect(
      createAgentExecMcpServer(mesh, "root", "root", undefined, managementOptions(store))
    );

    await root.callTool({
      name: "set_model_class",
      arguments: {
        name: "leader",
        model_config: { provider: "claude", model: "claude-opus-4-8" },
      },
    });

    const setModelRes = (await root.callTool({
      name: "set_actor_model",
      arguments: {
        actor_id: "root",
        model_config: { class: "leader" },
      },
    })) as CallToolResult;
    expect(setModelRes.isError).toBeFalsy();

    // Staged desiredModelClass check
    const deleteStagedRes = (await root.callTool({
      name: "delete_model_class",
      arguments: { name: "leader" },
    })) as CallToolResult;
    expect(deleteStagedRes.isError).toBe(true);
    expect(String(dataOf(deleteStagedRes))).toContain(
      "Cannot delete model class 'leader': referenced by live actor(s): root. Rebind these actors first."
    );

    // Apply pending model so modelClass is committed
    mesh.applyPendingModel("root");

    const deleteCommittedRes = (await root.callTool({
      name: "delete_model_class",
      arguments: { name: "leader" },
    })) as CallToolResult;
    expect(deleteCommittedRes.isError).toBe(true);
    expect(String(dataOf(deleteCommittedRes))).toContain(
      "Cannot delete model class 'leader': referenced by live actor(s): root. Rebind these actors first."
    );
    expect(store.get("leader")).toBeDefined();
    db.close();
  });

  it("names all referencing live actors sorted by ID when multiple exist", async () => {
    const db = new Database(":memory:");
    runMigrations(db);
    const store = new ModelClassRepository(db);
    // Spawn order and id order disagree, so the assertion below fails if the
    // `.sort()` in `delete_model_class` is dropped: without it the message
    // would carry `InMemoryActorRepository`'s Map insertion order (spawn order).
    // The harness's default `t1`, `t2` ids sort into spawn order, so naming
    // actors `worker-z` then `worker-a` specifically forces spawn order and
    // lexicographical ID order to disagree.
    const ids = ["worker-z", "worker-a"];
    let next = 0;
    const { mesh } = setup({ ...hooks(store), idgen: () => ids[next++] });
    const root = await connect(
      createAgentExecMcpServer(mesh, "root", "root", undefined, managementOptions(store))
    );

    await root.callTool({
      name: "set_model_class",
      arguments: {
        name: "pool-class",
        model_config: { provider: "claude", model: "claude-opus-4-8" },
      },
    });

    for (const charter of ["w1", "w2"]) {
      const spawned = (await root.callTool({
        name: "spawn_actor",
        arguments: { charter, model_config: { class: "pool-class" }, context_mode: "tail" },
      })) as CallToolResult;
      expect(spawned.isError).toBeFalsy();
    }

    const deleteRes = (await root.callTool({
      name: "delete_model_class",
      arguments: { name: "pool-class" },
    })) as CallToolResult;
    expect(deleteRes.isError).toBe(true);
    expect(String(dataOf(deleteRes))).toContain(
      "Cannot delete model class 'pool-class': referenced by live actor(s): worker-a, worker-z. Rebind these actors first."
    );
    expect(store.get("pool-class")).toBeDefined();
    db.close();
  });

  it("succeeds after referencing actors are rebound to another class or explicit pool", async () => {
    const db = new Database(":memory:");
    runMigrations(db);
    const store = new ModelClassRepository(db);
    const { mesh } = setup(hooks(store));
    const root = await connect(
      createAgentExecMcpServer(mesh, "root", "root", undefined, managementOptions(store))
    );

    await root.callTool({
      name: "set_model_class",
      arguments: {
        name: "class-a",
        model_config: { provider: "claude", model: "claude-opus-4-8" },
      },
    });
    await root.callTool({
      name: "set_model_class",
      arguments: {
        name: "class-b",
        model_config: { provider: "codex", model: "gpt-5.6-sol" },
      },
    });

    const spawn = (await root.callTool({
      name: "spawn_actor",
      arguments: { charter: "w", model_config: { class: "class-a" }, context_mode: "tail" },
    })) as CallToolResult;
    const workerId = (dataOf(spawn) as { thread_id: string }).thread_id;

    // Initially refused
    const firstAttempt = (await root.callTool({
      name: "delete_model_class",
      arguments: { name: "class-a" },
    })) as CallToolResult;
    expect(firstAttempt.isError).toBe(true);

    // Rebind worker to class-b
    await root.callTool({
      name: "set_actor_model",
      arguments: {
        actor_id: workerId,
        model_config: { class: "class-b" },
      },
    });
    mesh.applyPendingModel(workerId);

    // Now deletion of class-a succeeds
    const secondAttempt = (await root.callTool({
      name: "delete_model_class",
      arguments: { name: "class-a" },
    })) as CallToolResult;
    expect(secondAttempt.isError).toBeFalsy();
    expect(dataOf(secondAttempt)).toEqual({ name: "class-a", deleted: true });
    expect(store.get("class-a")).toBeUndefined();

    // Rebind worker to explicit concrete pool
    await root.callTool({
      name: "set_actor_model",
      arguments: {
        actor_id: workerId,
        model_config: { provider: "claude", model: "claude-opus-4-8" },
      },
    });
    mesh.applyPendingModel(workerId);

    // Now deletion of class-b succeeds
    const deleteClassB = (await root.callTool({
      name: "delete_model_class",
      arguments: { name: "class-b" },
    })) as CallToolResult;
    expect(deleteClassB.isError).toBeFalsy();
    expect(dataOf(deleteClassB)).toEqual({ name: "class-b", deleted: true });
    expect(store.get("class-b")).toBeUndefined();

    db.close();
  });

  it("succeeds when referencing actor is retired, and subsequent revival allows rebind", async () => {
    const db = new Database(":memory:");
    runMigrations(db);
    const store = new ModelClassRepository(db);
    const { mesh, registry } = setup(hooks(store));
    const root = await connect(
      createAgentExecMcpServer(mesh, "root", "root", undefined, managementOptions(store))
    );

    await root.callTool({
      name: "set_model_class",
      arguments: {
        name: "temp-class",
        model_config: { provider: "claude", model: "claude-opus-4-8" },
      },
    });

    const spawn = (await root.callTool({
      name: "spawn_actor",
      arguments: {
        charter: "temp worker",
        model_config: { class: "temp-class" },
        context_mode: "tail",
      },
    })) as CallToolResult;
    const workerId = (dataOf(spawn) as { thread_id: string }).thread_id;

    // Retire the worker
    const retireRes = (await root.callTool({
      name: "retire_thread",
      arguments: { thread_id: workerId },
    })) as CallToolResult;
    expect(retireRes.isError).toBeFalsy();

    // While retired, setting model is refused
    const retiredSetRes = (await root.callTool({
      name: "set_actor_model",
      arguments: {
        actor_id: workerId,
        model_config: { provider: "claude", model: "claude-opus-4-8" },
      },
    })) as CallToolResult;
    expect(retiredSetRes.isError).toBe(true);

    // Deletion succeeds now that actor is retired
    const deleteRes = (await root.callTool({
      name: "delete_model_class",
      arguments: { name: "temp-class" },
    })) as CallToolResult;
    expect(deleteRes.isError).toBeFalsy();
    expect(dataOf(deleteRes)).toEqual({ name: "temp-class", deleted: true });
    expect(store.get("temp-class")).toBeUndefined();

    // Reviving the retired actor succeeds: it is born idle and marked active
    const reviveRes = (await root.callTool({
      name: "revive_thread",
      arguments: { thread_id: workerId },
    })) as CallToolResult;
    expect(reviveRes.isError).toBeFalsy();
    expect(registry.get(workerId)?.status).toBe("active");

    // Because the actor is now active, root can rebind it to an explicit pool
    const rebindRes = (await root.callTool({
      name: "set_actor_model",
      arguments: {
        actor_id: workerId,
        model_config: { provider: "claude", model: "claude-opus-4-8" },
      },
    })) as CallToolResult;
    expect(rebindRes.isError).toBeFalsy();
    mesh.applyPendingModel(workerId);
    expect(registry.get(workerId)?.modelClass).toBeUndefined();

    db.close();
  });

  it("returns deleted: false for a nonexistent class", async () => {
    const db = new Database(":memory:");
    runMigrations(db);
    const store = new ModelClassRepository(db);
    const { mesh } = setup(hooks(store));
    const root = await connect(
      createAgentExecMcpServer(mesh, "root", "root", undefined, managementOptions(store))
    );

    const res = (await root.callTool({
      name: "delete_model_class",
      arguments: { name: "nonexistent" },
    })) as CallToolResult;
    expect(res.isError).toBeFalsy();
    expect(dataOf(res)).toEqual({ name: "nonexistent", deleted: false });

    db.close();
  });
});

class FakeWakeScheduler {
  entries: {
    actorId: string;
    cronExpr: string;
    reason: string;
    priority?: "normal" | "responsive";
  }[] = [];
  failNext = false;
  async schedule(
    actorId: string,
    cronExpr: string,
    reason: string,
    priority?: "normal" | "responsive"
  ): Promise<void> {
    if (this.failNext) throw new Error(`invalid cron expression: ${cronExpr}`);
    this.entries = this.entries.filter((e) => e.actorId !== actorId);
    this.entries.push({
      actorId,
      cronExpr,
      reason,
      ...(priority ? { priority } : {}),
    });
  }
  async cancel(actorId: string): Promise<void> {
    this.entries = this.entries.filter((e) => e.actorId !== actorId);
  }
  async list(): Promise<
    {
      actorId: string;
      cronExpr: string;
      reason: string;
      priority?: "normal" | "responsive";
    }[]
  > {
    return this.entries;
  }
}

describe("agent-execution MCP server — wake schedule (root-only, ISSUE_NUM 1c)", () => {
  it("exposes the wake tools on root ONLY when a scheduler is wired", async () => {
    const { mesh } = setup();
    const withScheduler = await connect(
      createAgentExecMcpServer(mesh, "root", "root", new FakeWakeScheduler())
    );
    const names = (await withScheduler.listTools()).tools.map((t) => t.name);
    expect(names).toContain("schedule_wake");
    expect(names).toContain("cancel_wake");
    expect(names).toContain("list_wakes");

    // No scheduler → the wake tools are absent even on root.
    const noScheduler = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    expect((await noScheduler.listTools()).tools.map((t) => t.name)).not.toContain("schedule_wake");
  });

  it("never exposes the wake tools on a non-root endpoint", async () => {
    const { mesh } = setup();
    const client = await connect(
      createAgentExecMcpServer(mesh, "worker-1", "root", new FakeWakeScheduler())
    );
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain("schedule_wake");
    expect(names).not.toContain("cancel_wake");
    expect(names).not.toContain("list_wakes");
  });

  it("schedule_wake / list_wakes / cancel_wake drive the scheduler", async () => {
    const { mesh, registry } = setup();
    // A wake targets a known actor in the caller's subtree (#549).
    registry.upsert({
      id: "73e0b00f",
      charter: "nightly",
      parentId: "root",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });
    const sched = new FakeWakeScheduler();
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root", sched));

    const ok = (await client.callTool({
      name: "schedule_wake",
      arguments: {
        actor_id: "73e0b00f",
        cron_expr: "0 3 * * *",
        reason: "standing op",
        priority: "responsive",
      },
    })) as CallToolResult;
    expect(ok.isError).toBeFalsy();
    expect(sched.entries).toEqual([
      {
        actorId: "73e0b00f",
        cronExpr: "0 3 * * *",
        reason: "standing op",
        priority: "responsive",
      },
    ]);

    const listed = dataOf(
      (await client.callTool({ name: "list_wakes", arguments: {} })) as CallToolResult
    ) as { actorId: string; priority?: string }[];
    expect(listed).toEqual([
      {
        actorId: "73e0b00f",
        cronExpr: "0 3 * * *",
        reason: "standing op",
        priority: "responsive",
      },
    ]);

    await client.callTool({ name: "cancel_wake", arguments: { actor_id: "73e0b00f" } });
    expect(sched.entries).toEqual([]);

    // Suffixed wake slot (e.g. root:daily-bless-cut)
    const okSlot = (await client.callTool({
      name: "schedule_wake",
      arguments: {
        actor_id: "root:daily-bless-cut",
        cron_expr: "45 8 * * *",
        reason: "morning bless cut",
        priority: "responsive",
      },
    })) as CallToolResult;
    expect(okSlot.isError).toBeFalsy();
    expect(sched.entries).toEqual([
      {
        actorId: "root:daily-bless-cut",
        cronExpr: "45 8 * * *",
        reason: "morning bless cut",
        priority: "responsive",
      },
    ]);

    await client.callTool({ name: "cancel_wake", arguments: { actor_id: "root:daily-bless-cut" } });
    expect(sched.entries).toEqual([]);
  });

  it("schedule_wake surfaces a validation error as an error result", async () => {
    const { mesh } = setup();
    const sched = new FakeWakeScheduler();
    sched.failNext = true;
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root", sched));
    const res = (await client.callTool({
      name: "schedule_wake",
      arguments: { actor_id: "root", cron_expr: "bad", reason: "y" },
    })) as CallToolResult;
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toMatch(/invalid cron/);
  });

  // The production wiring (commands/start.ts): named classes resolve from the
  // boundary, and set_actor_model fills an omitted model from the actor's
  // current pool before validating. Both MCP model-class tests below run
  // against this, so a class reference that leaks through the schema is
  // exercised on the same path an operator would hit.
  const CONFIG = {
    providers: {
      claude: { cliCommand: "claude" },
      codex: { cliCommand: "codex" },
      kimi: { cliCommand: "kimi" },
    },
  } as unknown as RusaConfig;

  const CLASS_STORE = {
    get: (name: string) =>
      name === "review"
        ? { modelConfig: [{ provider: "claude", model: "claude-opus-4-8", effort: "max" }] }
        : undefined,
    names: () => ["review"],
    list: () => [{ name: "review" }],
  };

  const productionHooks = () => ({
    validateSpawn: (req: SpawnRequest) => ({
      modelConfig: validateModelConfigPool(
        CONFIG,
        resolveModelClasses(CLASS_STORE, req.modelConfig),
        {
          portable: req.context?.type === "portable",
        }
      ),
      warnings: [],
    }),
    validateModel: (record: ActorRecord, modelConfig: ModelConfigInput) =>
      validateModelConfigPool(
        CONFIG,
        fillModelConfigFromCurrent(
          resolveModelClasses(CLASS_STORE, modelConfig),
          record.modelConfig
        ),
        { portable: record.context?.type === "portable" }
      ),
  });

  it("spawn_actor expands a model class reference into its configured pool", async () => {
    const { mesh, registry } = setup(productionHooks());
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));

    const res = (await client.callTool({
      name: "spawn_actor",
      arguments: { charter: "review the PR", model_config: { class: "review" } },
    })) as CallToolResult;

    expect(res.isError).toBeFalsy();
    const id = (dataOf(res) as { thread_id: string }).thread_id;
    expect(registry.get(id)?.modelConfig).toEqual([
      { provider: "claude", model: "claude-opus-4-8", effort: "max" },
    ]);
  });

  it("spawn_actor refuses a class reference carrying a sibling tuple field", async () => {
    const { mesh, registry } = setup(productionHooks());
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));

    // Both shapes must fail at the schema: `class` may not be silently dropped
    // so the request degrades into a concrete tuple on the named provider.
    for (const model_config of [
      { class: "review", provider: "codex" },
      { class: "review", provider: "codex", model: "gpt-5.6-sol" },
    ]) {
      const res = (await client.callTool({
        name: "spawn_actor",
        arguments: { charter: "review the PR", model_config },
      })) as CallToolResult;
      expect(res.isError).toBe(true);
    }
    expect(registry.list().filter((r) => r.id !== "root")).toEqual([]);
  });

  it("spawn_actor refuses a class reference nested inside a pool", async () => {
    const { mesh, registry } = setup(productionHooks());
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));

    const res = (await client.callTool({
      name: "spawn_actor",
      arguments: {
        charter: "review the PR",
        model_config: [{ provider: "codex", model: "gpt-5.6-sol" }, { class: "review" }],
        context_mode: "tail",
      },
    })) as CallToolResult;

    expect(res.isError).toBe(true);
    expect(registry.list().filter((r) => r.id !== "root")).toEqual([]);
  });

  it("set_actor_model refuses a class reference carrying a sibling provider, rather than filling it from the current pool", async () => {
    const { mesh, registry } = setup(productionHooks());
    const childId = mesh.spawn({
      charter: "worker",
      parentId: "root",
      modelConfig: { provider: "codex", model: "gpt-5.6-sol" },
    });
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));

    // The dangerous case: with `class` stripped, `{provider: "codex"}` would be
    // completed from the actor's current codex entry and quietly succeed as a
    // partial concrete update instead of resolving the named class.
    const res = (await client.callTool({
      name: "set_actor_model",
      arguments: { actor_id: childId, model_config: { class: "review", provider: "codex" } },
    })) as CallToolResult;

    expect(res.isError).toBe(true);
    expect(registry.get(childId)?.desiredModelConfig).toBeUndefined();
    expect(registry.get(childId)?.modelConfig).toEqual([
      { provider: "codex", model: "gpt-5.6-sol" },
    ]);
  });

  it("set_actor_model still fills an omitted model from the current pool for a concrete partial update", async () => {
    const { mesh, registry } = setup(productionHooks());
    const root = registry.get("root");
    if (!root) throw new Error("root record missing");
    registry.upsert({
      ...root,
      modelConfig: [{ provider: "codex", model: "gpt-5.6-sol" }],
      context: { type: "portable", mode: "tail" },
    });
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));

    const res = (await client.callTool({
      name: "set_actor_model",
      arguments: { actor_id: "root", model_config: { provider: "codex", effort: "xhigh" } },
    })) as CallToolResult;

    expect(res.isError).toBeFalsy();
    expect(registry.get("root")?.modelConfig).toEqual([
      { provider: "codex", model: "gpt-5.6-sol", effort: "xhigh" },
    ]);
  });

  it("set_actor_model applies a full modelConfig replacement to an idle actor via MCP tool", async () => {
    const { mesh, registry } = setup();
    const childId = mesh.spawn({
      charter: "worker",
      parentId: "root",
      modelConfig: { provider: "claude", model: "claude-sonnet-5" },
    });

    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const res = (await client.callTool({
      name: "set_actor_model",
      arguments: {
        actor_id: childId,
        model_config: { provider: "claude", model: "claude-opus-4-8" },
      },
    })) as CallToolResult;

    expect(res.isError).toBeFalsy();
    expect((res.content[0] as { text: string }).text).toBe(
      `applied modelConfig update for ${childId}`
    );
    expect(registry.get(childId)?.modelConfig).toEqual([
      { provider: "claude", model: "claude-opus-4-8" },
    ]);
    expect(registry.get(childId)?.desiredModelConfig).toBeUndefined();
  });

  it("set_actor_model lets the root stage its own portable provider and model", async () => {
    const { mesh, registry, root: rootActor } = setup();
    const root = registry.get("root");
    if (!root) throw new Error("root record missing");
    registry.upsert({
      ...root,
      modelConfig: [{ provider: "claude", model: "claude-opus-4-8" }],
      context: { type: "portable", mode: "tail" },
    });

    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    // The root calls this from inside its own run, so the change waits for
    // that run to end.
    vi.spyOn(rootActor, "isRunning", "get").mockReturnValue(true);
    const res = (await client.callTool({
      name: "set_actor_model",
      arguments: { actor_id: "root", model_config: { provider: "codex", model: "gpt-5.6-sol" } },
    })) as CallToolResult;

    expect(res.isError).toBeFalsy();
    expect((res.content[0] as { text: string }).text).toBe(
      "staged modelConfig update for root; applies when its current run ends"
    );
    expect(registry.get("root")).toMatchObject({
      modelConfig: [{ provider: "claude", model: "claude-opus-4-8" }],
      desiredModelConfig: [{ provider: "codex", model: "gpt-5.6-sol" }],
    });
  });

  it("set_actor_model replaces the whole pool in one call, including effort", async () => {
    const { mesh, registry } = setup();
    const childId = mesh.spawn({
      charter: "worker",
      parentId: "root",
      modelConfig: { provider: "codex", model: "gpt-5.6-sol", effort: "medium" },
    });
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));

    const res = (await client.callTool({
      name: "set_actor_model",
      arguments: {
        actor_id: childId,
        model_config: { provider: "codex", model: "gpt-5.6-sol", effort: "xhigh" },
      },
    })) as CallToolResult;
    expect(res.isError).toBeFalsy();
    expect(registry.get(childId)?.modelConfig).toEqual([
      { provider: "codex", model: "gpt-5.6-sol", effort: "xhigh" },
    ]);
  });

  it("set_actor_model rejects an empty modelConfig pool", async () => {
    const { mesh } = setup();
    const childId = mesh.spawn({
      charter: "worker",
      parentId: "root",
      modelConfig: { provider: "codex", model: "gpt-5.6-sol" },
    });
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));

    const res = (await client.callTool({
      name: "set_actor_model",
      arguments: { actor_id: childId, model_config: [] },
    })) as CallToolResult;

    expect(res.isError).toBe(true);
  });

  it("set_actor_model fails when an actor tries to set its own model", async () => {
    const { mesh } = setup();
    const childId = mesh.spawn({
      charter: "worker",
      parentId: "root",
      modelConfig: { provider: "claude", model: "claude-sonnet-5" },
    });

    const client = await connect(createAgentExecMcpServer(mesh, childId, "root"));
    const res = (await client.callTool({
      name: "set_actor_model",
      arguments: {
        actor_id: childId,
        model_config: { provider: "claude", model: "claude-opus-4-8" },
      },
    })) as CallToolResult;

    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toMatch(/cannot set its own model/);
  });

  it("set_actor_model moves a portable actor across providers and refuses native actors", async () => {
    const { mesh, registry } = setup();
    const portableChild = mesh.spawn({
      charter: "portable worker",
      parentId: "root",
      modelConfig: { provider: "claude", model: "claude-opus-4-8" },
      context: { type: "portable", mode: "tail" },
    });
    const nativeChild = mesh.spawn({
      charter: "native worker",
      parentId: "root",
      modelConfig: { provider: "claude", model: "claude-sonnet-5" },
    });

    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));

    // 1. Move portable actor to antigravity
    const res1 = (await client.callTool({
      name: "set_actor_model",
      arguments: {
        actor_id: portableChild,
        model_config: { provider: "antigravity", model: "gemini-3.7-flash", effort: "high" },
      },
    })) as CallToolResult;
    expect(res1.isError).toBeFalsy();
    expect(registry.get(portableChild)?.modelConfig).toEqual([
      { provider: "antigravity", model: "gemini-3.7-flash", effort: "high" },
    ]);

    // 2. Refuse move on native actor
    const res2 = (await client.callTool({
      name: "set_actor_model",
      arguments: {
        actor_id: nativeChild,
        model_config: { provider: "antigravity", model: "gemini-3.7-flash", effort: "high" },
      },
    })) as CallToolResult;
    expect(res2.isError).toBe(true);
    expect((res2.content[0] as { text: string }).text).toMatch(
      /Cannot change provider on non-portable actor/
    );
    expect(registry.get(nativeChild)?.modelConfig).toEqual([
      { provider: "claude", model: "claude-sonnet-5" },
    ]);
  });

  describe("child handle discovery and model inspection (#323)", () => {
    it("lookup → read → update preserving pool choices and optional effort", async () => {
      const { mesh, registry } = setup();
      const parentId = mesh.spawn({
        charter: "parent worker",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });
      const childId = mesh.spawn({
        charter: "portable child worker",
        parentId: parentId,
        modelConfig: [{ provider: "claude", model: "claude-sonnet-4-6", effort: "high" }],
        context: { type: "portable", mode: "tail" },
      });

      const childHandle = mesh.getActorHandle(childId);
      const client = await connect(createAgentExecMcpServer(mesh, parentId, "root"));

      // 1. Handle lookup
      const lookupRes = (await client.callTool({
        name: "list_threads",
        arguments: { handle: childHandle },
      })) as CallToolResult;
      expect(lookupRes.isError).toBeFalsy();
      const reports = dataOf(lookupRes) as Array<{
        thread_id: string;
        handle: string;
        model_config: Array<{ provider: string; model: string; effort?: string }>;
        context: { type: string; mode?: string };
      }>;
      expect(reports).toHaveLength(1);
      const child = reports[0];
      expect(child.thread_id).toBe(childId);
      expect(child.handle).toBe(childHandle);

      // 2. Configuration read
      expect(child.model_config).toEqual([
        { provider: "claude", model: "claude-sonnet-4-6", effort: "high" },
      ]);
      expect(child.context).toMatchObject({ type: "portable", mode: "tail" });

      // 3. Authorized update preserving existing choices and optional effort (by handle)
      const updatedPool = [
        ...child.model_config,
        { provider: "antigravity", model: "gemini-3.8-flash" },
      ];
      const updateRes = (await client.callTool({
        name: "set_actor_model",
        arguments: {
          actor_id: child.handle,
          model_config: updatedPool,
        },
      })) as CallToolResult;
      expect(updateRes.isError).toBeFalsy();

      // Verify the applied replacement preserves the first entry's effort and appends the second
      expect(registry.get(childId)?.modelConfig).toEqual([
        { provider: "claude", model: "claude-sonnet-4-6", effort: "high" },
        { provider: "antigravity", model: "gemini-3.8-flash" },
      ]);
    });

    it("distinguishes declared choices from queued selected run model", async () => {
      const { mesh } = setup();
      const childId = mesh.spawn({
        charter: "multi-model worker",
        parentId: "root",
        modelConfig: [
          { provider: "claude", model: "claude-opus-4-8", effort: "high" },
          { provider: "antigravity", model: "gemini-3.8-flash" },
        ],
        context: { type: "portable", mode: "tail" },
      });
      const childHandle = mesh.getActorHandle(childId);

      // Simulate a queued run selection
      vi.spyOn(mesh, "listChildRunStates").mockReturnValue(new Map([[childId, "queued"]]));
      vi.spyOn(mesh, "getSelection").mockReturnValue({
        provider: "antigravity",
        lane: "antigravity:gemini-3.8-flash",
        model: "gemini-3.8-flash",
        effort: undefined,
        declaredIndex: 1,
        eligibleAt: 12345,
        responsive: false,
      });

      const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
      const res = (await client.callTool({
        name: "list_threads",
        arguments: { handle: childHandle },
      })) as CallToolResult;
      expect(res.isError).toBeFalsy();
      const [report] = dataOf(res) as Array<Record<string, unknown>>;

      // Declared pool is intact with all choices and effort
      expect(report.model_config).toEqual([
        { provider: "claude", model: "claude-opus-4-8", effort: "high" },
        { provider: "antigravity", model: "gemini-3.8-flash" },
      ]);
      // Run state and selection show currently-selected run lane
      expect(report.run_state).toBe("queued");
      expect(report.selected_provider).toBe("antigravity");
      expect(report.selected_lane).toBe("antigravity:gemini-3.8-flash");
      expect(report.selected_model).toBe("gemini-3.8-flash");
      expect(report.eligible_at).toBe(12345);
    });

    it("enforces native-session portability refusal with actionable message", async () => {
      const { mesh } = setup();
      const parentId = mesh.spawn({
        charter: "parent",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });
      const nativeChildId = mesh.spawn({
        charter: "native child worker",
        parentId: parentId,
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });
      const nativeChildHandle = mesh.getActorHandle(nativeChildId);
      const client = await connect(createAgentExecMcpServer(mesh, parentId, "root"));

      // Lookup and read confirm native context
      const lookupRes = (await client.callTool({
        name: "list_threads",
        arguments: { handle: nativeChildHandle },
      })) as CallToolResult;
      const [report] = dataOf(lookupRes) as Array<{
        thread_id: string;
        context: { type: string };
      }>;
      expect(report.context).toEqual({ type: "native" });

      // Refusal 1: Multi-candidate pool on native actor
      const poolRefusal = (await client.callTool({
        name: "set_actor_model",
        arguments: {
          actor_id: report.thread_id,
          model_config: [
            { provider: "claude", model: "claude-sonnet-5" },
            { provider: "antigravity", model: "gemini-3.8-flash" },
          ],
        },
      })) as CallToolResult;
      expect(poolRefusal.isError).toBe(true);
      expect((poolRefusal.content[0] as { text: string }).text).toMatch(
        /Cannot set a modelConfig pool of more than one entry on non-portable actor/
      );
      expect((poolRefusal.content[0] as { text: string }).text).toMatch(
        /Only portable \(tail\/brief\) actors can use a multi-candidate pool/
      );

      // Refusal 2: Cross-provider move on native actor
      const providerRefusal = (await client.callTool({
        name: "set_actor_model",
        arguments: {
          actor_id: report.thread_id,
          model_config: { provider: "antigravity", model: "gemini-3.8-flash" },
        },
      })) as CallToolResult;
      expect(providerRefusal.isError).toBe(true);
      expect((providerRefusal.content[0] as { text: string }).text).toMatch(
        /Cannot change provider on non-portable actor/
      );
      expect((providerRefusal.content[0] as { text: string }).text).toMatch(
        /Only portable \(tail\/brief\) actors can be moved across providers/
      );
    });

    it("denies access to unrelated actors (by thread id and handle)", async () => {
      const { mesh } = setup({
        handleForId: (id) => `handle-${id}`,
      });
      const parentA = mesh.spawn({
        charter: "parent A",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });
      const childA = mesh.spawn({
        charter: "child A",
        parentId: parentA,
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });
      const childAHandle = mesh.getActorHandle(childA);

      const unrelatedParentB = mesh.spawn({
        charter: "unrelated parent B",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });

      const clientB = await connect(createAgentExecMcpServer(mesh, unrelatedParentB, "root"));

      // 1. Lookup of unrelated child by handle is refused / unknown to caller B
      const lookupRes = (await clientB.callTool({
        name: "list_threads",
        arguments: { handle: childAHandle },
      })) as CallToolResult;
      expect(lookupRes.isError).toBe(true);
      expect((lookupRes.content[0] as { text: string }).text).toMatch(
        new RegExp(`unknown child handle: "${childAHandle}"`)
      );

      // 2. Model update on unrelated child by thread id is denied
      const updateByIdRes = (await clientB.callTool({
        name: "set_actor_model",
        arguments: {
          actor_id: childA,
          model_config: { provider: "claude", model: "claude-opus-4-8" },
        },
      })) as CallToolResult;
      expect(updateByIdRes.isError).toBe(true);
      expect((updateByIdRes.content[0] as { text: string }).text).toMatch(/is not an ancestor/);

      // 3. Model update on unrelated child by handle is denied
      const updateByHandleRes = (await clientB.callTool({
        name: "set_actor_model",
        arguments: {
          actor_id: childAHandle,
          model_config: { provider: "claude", model: "claude-opus-4-8" },
        },
      })) as CallToolResult;
      expect(updateByHandleRes.isError).toBe(true);
      expect((updateByHandleRes.content[0] as { text: string }).text).toMatch(
        new RegExp(`unknown child handle: "${childAHandle}"`)
      );
    });

    it("fails clearly on unknown, blank, or ambiguous handles", async () => {
      const { mesh } = setup({
        handleForId: (id) => {
          if (id === "t2" || id === "t3") return "twin-badger";
          return id;
        },
      });
      const parentId = mesh.spawn({
        charter: "parent",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });
      const client = await connect(createAgentExecMcpServer(mesh, parentId, "root"));

      // Unknown handle
      const unknownRes = (await client.callTool({
        name: "list_threads",
        arguments: { handle: "non-existent-handle" },
      })) as CallToolResult;
      expect(unknownRes.isError).toBe(true);
      expect((unknownRes.content[0] as { text: string }).text).toMatch(
        /unknown child handle: "non-existent-handle"/
      );

      // Blank handle
      const blankRes = (await client.callTool({
        name: "list_threads",
        arguments: { handle: "   " },
      })) as CallToolResult;
      expect(blankRes.isError).toBe(true);
      expect((blankRes.content[0] as { text: string }).text).toMatch(
        /child handle must not be blank/
      );

      // Ambiguous handle: two children with identical handle
      const child1 = mesh.spawn({
        charter: "child 1",
        parentId,
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });
      const child2 = mesh.spawn({
        charter: "child 2",
        parentId,
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });
      expect(mesh.getActorHandle(child1)).toBe("twin-badger");
      expect(mesh.getActorHandle(child2)).toBe("twin-badger");

      const ambigListRes = (await client.callTool({
        name: "list_threads",
        arguments: { handle: "twin-badger" },
      })) as CallToolResult;
      expect(ambigListRes.isError).toBe(true);
      expect((ambigListRes.content[0] as { text: string }).text).toMatch(
        /ambiguous child handle "twin-badger": matches multiple child threads/
      );

      const ambigUpdateRes = (await client.callTool({
        name: "set_actor_model",
        arguments: {
          actor_id: "twin-badger",
          model_config: { provider: "claude", model: "claude-opus-4-8" },
        },
      })) as CallToolResult;
      expect(ambigUpdateRes.isError).toBe(true);
      expect((ambigUpdateRes.content[0] as { text: string }).text).toMatch(
        /ambiguous child handle "twin-badger": matches multiple child threads/
      );
    });

    it("allows set_actor_model by direct child handle", async () => {
      const { mesh, registry } = setup();
      const parentId = mesh.spawn({
        charter: "parent",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });
      const childId = mesh.spawn({
        charter: "portable child",
        parentId,
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
        context: { type: "portable", mode: "tail" },
      });
      const childHandle = mesh.getActorHandle(childId);
      const client = await connect(createAgentExecMcpServer(mesh, parentId, "root"));

      const updateRes = (await client.callTool({
        name: "set_actor_model",
        arguments: {
          actor_id: childHandle,
          model_config: { provider: "antigravity", model: "gemini-3.7-flash", effort: "high" },
        },
      })) as CallToolResult;
      expect(updateRes.isError).toBeFalsy();
      expect(registry.get(childId)?.modelConfig).toEqual([
        { provider: "antigravity", model: "gemini-3.7-flash", effort: "high" },
      ]);
    });

    it("differentiates unknown thread IDs from unknown child handles", async () => {
      const { mesh } = setup();
      const parentId = mesh.spawn({
        charter: "parent",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });
      const client = await connect(createAgentExecMcpServer(mesh, parentId, "root"));

      // Passing a non-existent UUID gives an unknown thread error
      const unknownUuid = "11111111-2222-3333-4444-555555555555";
      const idRes = (await client.callTool({
        name: "set_actor_model",
        arguments: {
          actor_id: unknownUuid,
          model_config: { provider: "claude", model: "claude-opus-4-8" },
        },
      })) as CallToolResult;
      expect(idRes.isError).toBe(true);
      expect((idRes.content[0] as { text: string }).text).toMatch(
        new RegExp(`Cannot set model on unknown thread: ${unknownUuid}`)
      );

      // Passing a non-UUID non-existent handle gives an unknown child handle error
      const handleRes = (await client.callTool({
        name: "set_actor_model",
        arguments: {
          actor_id: "non-existent-handle",
          model_config: { provider: "claude", model: "claude-opus-4-8" },
        },
      })) as CallToolResult;
      expect(handleRes.isError).toBe(true);
      expect((handleRes.content[0] as { text: string }).text).toMatch(
        /unknown child handle: "non-existent-handle"/
      );
    });

    it("refuses set_actor_model on retired child thread", async () => {
      const { mesh } = setup();
      const parentId = mesh.spawn({
        charter: "parent",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });
      const childId = mesh.spawn({
        charter: "child",
        parentId,
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });
      const client = await connect(createAgentExecMcpServer(mesh, parentId, "root"));

      mesh.retire(childId);

      const updateRes = (await client.callTool({
        name: "set_actor_model",
        arguments: {
          actor_id: childId,
          model_config: { provider: "claude", model: "claude-opus-4-8" },
        },
      })) as CallToolResult;
      expect(updateRes.isError).toBe(true);
      expect((updateRes.content[0] as { text: string }).text).toMatch(
        new RegExp(`Cannot set model on retired thread: ${childId}`)
      );
    });

    it("set_actor_context updates context mode via MCP tool", async () => {
      const { mesh, registry } = setup();
      const childId = mesh.spawn({
        charter: "worker",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });

      const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
      const res = (await client.callTool({
        name: "set_actor_context",
        arguments: {
          actor_id: childId,
          context_mode: "brief",
        },
      })) as CallToolResult;

      expect(res.isError).toBeFalsy();
      expect((res.content[0] as { text: string }).text).toMatch(
        new RegExp(
          `applied context mode update for ${childId} \\(native -> brief\\); resumes retained brief when present, starts empty only when no portable state exists, and never imports provider-session content`
        )
      );
      expect(registry.get(childId)?.context).toEqual({ type: "portable", mode: "brief" });
    });

    it("allows set_actor_context by direct child handle", async () => {
      const { mesh, registry } = setup();
      const parentId = mesh.spawn({
        charter: "parent",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });
      const childId = mesh.spawn({
        charter: "child",
        parentId,
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });
      const childHandle = mesh.getActorHandle(childId);
      const client = await connect(createAgentExecMcpServer(mesh, parentId, "root"));

      const res = (await client.callTool({
        name: "set_actor_context",
        arguments: {
          actor_id: childHandle,
          context_mode: "tail",
        },
      })) as CallToolResult;

      expect(res.isError).toBeFalsy();
      expect((res.content[0] as { text: string }).text).toMatch(
        /applied context mode update for .* \(native -> tail\); resumes retained brief when present/
      );
      expect(registry.get(childId)?.context).toEqual({ type: "portable", mode: "tail" });
    });

    it.each([
      "root",
      "a1111111-1111-4111-8111-111111111111",
    ])("set_actor_context lets configured root %s switch itself by id or alias", async (configuredId) => {
      const { mesh, registry } = setup({ rootId: configuredId });
      const client = await connect(createAgentExecMcpServer(mesh, configuredId, configuredId));

      for (const [actor_id, oldMode, context_mode] of [
        [configuredId, "native", "tail"],
        ["root", "tail", "brief"],
      ]) {
        const res = (await client.callTool({
          name: "set_actor_context",
          arguments: { actor_id, context_mode },
        })) as CallToolResult;

        expect(res.isError).toBeFalsy();
        expect(res.content[0]).toMatchObject({
          text: expect.stringContaining(
            `applied context mode update for ${configuredId} (${oldMode} -> ${context_mode})`
          ),
        });
        expect(registry.get(configuredId)?.context).toEqual({
          type: "portable",
          mode: context_mode,
        });
      }
    });

    it("set_actor_context refuses other actors targeting the configured root", async () => {
      const { mesh, registry, capabilityGrants } = setup();
      const child = mesh.spawn({
        charter: "admin child",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });
      capabilityGrants.grant({
        actorId: child,
        capability: ACTOR_ADMIN_CAPABILITY,
        grantedBy: "root",
        grantedAt: "2026-01-01T00:00:00Z",
      });
      const client = await connect(createAgentExecMcpServer(mesh, child, "root"));

      const res = (await client.callTool({
        name: "set_actor_context",
        arguments: {
          actor_id: "root",
          context_mode: "brief",
        },
      })) as CallToolResult;

      expect(res.isError).toBe(true);
      expect((res.content[0] as { text: string }).text).toMatch(
        /only the configured root can change its own context mode/
      );
      expect(registry.get("root")?.context).toBeUndefined();
    });

    it("set_actor_context differentiates unknown thread IDs from unknown child handles", async () => {
      const { mesh } = setup();
      const parentId = mesh.spawn({
        charter: "parent",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });
      const client = await connect(createAgentExecMcpServer(mesh, parentId, "root"));

      const unknownUuid = "11111111-2222-3333-4444-555555555555";
      const idRes = (await client.callTool({
        name: "set_actor_context",
        arguments: {
          actor_id: unknownUuid,
          context_mode: "brief",
        },
      })) as CallToolResult;
      expect(idRes.isError).toBe(true);
      expect((idRes.content[0] as { text: string }).text).toMatch(
        new RegExp(`Cannot set context mode on unknown thread: ${unknownUuid}`)
      );

      const handleRes = (await client.callTool({
        name: "set_actor_context",
        arguments: {
          actor_id: "non-existent-handle",
          context_mode: "brief",
        },
      })) as CallToolResult;
      expect(handleRes.isError).toBe(true);
      expect((handleRes.content[0] as { text: string }).text).toMatch(
        /unknown child handle: "non-existent-handle"/
      );
    });

    it("set_actor_context returns toolError on authority or validation failures", async () => {
      const { mesh } = setup();
      const childId = mesh.spawn({
        charter: "child",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });

      // Self modification refused
      const childClient = await connect(createAgentExecMcpServer(mesh, childId, "root"));
      const selfRes = (await childClient.callTool({
        name: "set_actor_context",
        arguments: {
          actor_id: childId,
          context_mode: "brief",
        },
      })) as CallToolResult;
      expect(selfRes.isError).toBe(true);
      expect((selfRes.content[0] as { text: string }).text).toMatch(
        /cannot change its own context mode/
      );

      const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
      const invalidRes = (await client.callTool({
        name: "set_actor_context",
        arguments: {
          actor_id: childId,
          context_mode: "bogus",
        },
      })) as CallToolResult;
      expect(invalidRes.isError).toBe(true);
      expect((invalidRes.content[0] as { text: string }).text).toMatch(/unknown context selection/);

      // Compaction model refused (ledger mode retired)
      const invalidCompaction = (await client.callTool({
        name: "set_actor_context",
        arguments: {
          actor_id: childId,
          context_mode: "tail",
          compaction_model: "gemini-flash",
        },
      })) as CallToolResult;
      expect(invalidCompaction.isError).toBe(true);
      expect((invalidCompaction.content[0] as { text: string }).text).toMatch(
        /compactionModel is not supported; portable ledger mode has been retired/
      );

      // Ledger mode refused
      const invalidLedger = (await client.callTool({
        name: "set_actor_context",
        arguments: {
          actor_id: childId,
          context_mode: "ledger",
        },
      })) as CallToolResult;
      expect(invalidLedger.isError).toBe(true);
      expect((invalidLedger.content[0] as { text: string }).text).toMatch(
        /portable ledger mode has been retired; use 'brief' or 'tail' mode instead/
      );
    });

    it("resolves active child by handle when retired sibling collides on handle", async () => {
      const { mesh } = setup({
        handleForId: (id) => {
          if (id === "t2" || id === "t3") return "twin-badger";
          return id;
        },
      });
      const parentId = mesh.spawn({
        charter: "parent",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });
      const child1 = mesh.spawn({
        charter: "child 1",
        parentId,
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });
      const child2 = mesh.spawn({
        charter: "child 2",
        parentId,
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });
      mesh.retire(child1);

      const client = await connect(createAgentExecMcpServer(mesh, parentId, "root"));
      const listRes = (await client.callTool({
        name: "list_threads",
        arguments: { handle: "twin-badger" },
      })) as CallToolResult;
      expect(listRes.isError).toBeFalsy();
      const reports = dataOf(listRes) as Array<{ thread_id: string; handle: string }>;
      expect(reports).toHaveLength(1);
      expect(reports[0].thread_id).toBe(child2);
    });
  });
});

describe("actor experiment enrollment (root-only, ungrantable)", () => {
  /** The tools answer with `{ enrolled }`/`{ unenrolled }` plus the changed bit. */
  function changeOf(result: CallToolResult): unknown {
    return dataOf(result);
  }

  it("enrolls an actor after spawn, reads it back, evaluates it, and unenrolls it", async () => {
    const { mesh } = setup();
    const root = await connect(createAgentExecMcpServer(mesh, "root", "root"));

    const spawned = (await root.callTool({
      name: "spawn_actor",
      arguments: {
        charter: "rollout subject",
        model_config: { provider: "claude", model: "claude-sonnet-5" },
      },
    })) as CallToolResult;
    const threadId = (dataOf(spawned) as { thread_id: string }).thread_id;
    // Enrollment is strictly post-spawn: the actor exists first, unenrolled.
    expect(mesh.isEnrolledInExperiment(threadId, FIXTURE_EXPERIMENT)).toBe(false);

    const enrolled = (await root.callTool({
      name: "enroll_actor_experiment",
      arguments: { actor_id: threadId, experiment: FIXTURE_EXPERIMENT },
    })) as CallToolResult;
    expect(enrolled.isError).toBeFalsy();
    expect(changeOf(enrolled)).toMatchObject({
      actor_id: threadId,
      experiment: FIXTURE_EXPERIMENT,
      enrolled: true,
      changed: true,
    });
    expect(mesh.isEnrolledInExperiment(threadId, FIXTURE_EXPERIMENT)).toBe(true);

    const listed = (await root.callTool({
      name: "list_actor_experiments",
      arguments: { actor_id: threadId },
    })) as CallToolResult;
    expect(dataOf(listed)).toMatchObject({
      experiments: [{ name: FIXTURE_EXPERIMENT }],
      enrollments: [
        {
          actor_id: threadId,
          experiment: FIXTURE_EXPERIMENT,
          enrolled_by: "root",
        },
      ],
    });

    const unenrolled = (await root.callTool({
      name: "unenroll_actor_experiment",
      arguments: { actor_id: threadId, experiment: FIXTURE_EXPERIMENT },
    })) as CallToolResult;
    expect(unenrolled.isError).toBeFalsy();
    expect(changeOf(unenrolled)).toMatchObject({ enrolled: false, changed: true });
    expect(mesh.isEnrolledInExperiment(threadId, FIXTURE_EXPERIMENT)).toBe(false);
    const afterList = (await root.callTool({
      name: "list_actor_experiments",
      arguments: {},
    })) as CallToolResult;
    expect(dataOf(afterList)).toMatchObject({ enrollments: [] });
  });

  it("is idempotent at the tool boundary in both directions", async () => {
    const { mesh } = setup();
    const root = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const threadId = mesh.spawn({
      charter: "subject",
      parentId: "root",
      modelConfig: { provider: "claude", model: "claude-sonnet-5" },
    });

    const first = (await root.callTool({
      name: "enroll_actor_experiment",
      arguments: { actor_id: threadId, experiment: FIXTURE_EXPERIMENT },
    })) as CallToolResult;
    const second = (await root.callTool({
      name: "enroll_actor_experiment",
      arguments: { actor_id: threadId, experiment: FIXTURE_EXPERIMENT },
    })) as CallToolResult;
    expect(second.isError).toBeFalsy();
    expect(changeOf(first)).toMatchObject({ enrolled: true, changed: true });
    expect(changeOf(second)).toMatchObject({ enrolled: true, changed: false });

    await root.callTool({
      name: "unenroll_actor_experiment",
      arguments: { actor_id: threadId, experiment: FIXTURE_EXPERIMENT },
    });
    const repeatOff = (await root.callTool({
      name: "unenroll_actor_experiment",
      arguments: { actor_id: threadId, experiment: FIXTURE_EXPERIMENT },
    })) as CallToolResult;
    expect(repeatOff.isError).toBeFalsy();
    expect(changeOf(repeatOff)).toMatchObject({ enrolled: false, changed: false });
  });

  it("refuses an unknown experiment name and an unknown actor", async () => {
    const { mesh } = setup();
    const root = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const threadId = mesh.spawn({
      charter: "subject",
      parentId: "root",
      modelConfig: { provider: "claude", model: "claude-sonnet-5" },
    });

    const unknownExperiment = (await root.callTool({
      name: "enroll_actor_experiment",
      arguments: { actor_id: threadId, experiment: "not_an_experiment" },
    })) as CallToolResult;
    expect(unknownExperiment.isError).toBe(true);
    expect(String(dataOf(unknownExperiment))).toContain("unknown experiment: not_an_experiment");

    const unknownActor = (await root.callTool({
      name: "enroll_actor_experiment",
      arguments: { actor_id: "no-such-thread", experiment: FIXTURE_EXPERIMENT },
    })) as CallToolResult;
    expect(unknownActor.isError).toBe(true);
    expect(mesh.listExperimentEnrollments()).toEqual([]);
  });

  it("keeps a retired actor's enrollment readable, refuses re-enrollment, and allows withdrawal", async () => {
    const { mesh } = setup();
    const root = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const threadId = mesh.spawn({
      charter: "subject",
      parentId: "root",
      modelConfig: { provider: "claude", model: "claude-sonnet-5" },
    });
    await root.callTool({
      name: "enroll_actor_experiment",
      arguments: { actor_id: threadId, experiment: FIXTURE_EXPERIMENT },
    });
    mesh.retire(threadId);

    expect(mesh.isEnrolledInExperiment(threadId, FIXTURE_EXPERIMENT)).toBe(true);
    const reEnroll = (await root.callTool({
      name: "enroll_actor_experiment",
      arguments: { actor_id: threadId, experiment: FIXTURE_EXPERIMENT },
    })) as CallToolResult;
    expect(reEnroll.isError).toBe(true);
    expect(String(dataOf(reEnroll))).toContain("retired");

    const withdraw = (await root.callTool({
      name: "unenroll_actor_experiment",
      arguments: { actor_id: threadId, experiment: FIXTURE_EXPERIMENT },
    })) as CallToolResult;
    expect(withdraw.isError).toBeFalsy();
    expect(mesh.isEnrolledInExperiment(threadId, FIXTURE_EXPERIMENT)).toBe(false);
  });

  it("is not a grantable capability, so no grant can hand it to a worker", async () => {
    expect(PARENT_GRANTABLE_CAPABILITIES.has("enroll_actor_experiment")).toBe(false);
    expect(PARENT_GRANTABLE_CAPABILITIES.has("unenroll_actor_experiment")).toBe(false);
    expect(PARENT_GRANTABLE_CAPABILITIES.has("list_actor_experiments")).toBe(false);

    const { mesh } = setup();
    const worker = mesh.spawn({
      charter: "worker",
      parentId: "root",
      modelConfig: { provider: "claude", model: "claude-sonnet-5" },
    });
    await expect(mesh.grantCapability(worker, "enroll_actor_experiment", "root")).rejects.toThrow(
      /not a grantable capability/
    );
    const workerClient = await connect(createAgentExecMcpServer(mesh, worker, "root"));
    const names = (await workerClient.listTools()).tools.map((tool) => tool.name);
    expect(names).not.toContain("enroll_actor_experiment");
    expect(names).not.toContain("unenroll_actor_experiment");
    expect(names).not.toContain("list_actor_experiments");
  });

  it("resolves configured non-literal root id in list_actor_experiments and mutations", async () => {
    const configuredRootId = "root-thread-configured";
    const { mesh } = setup({ rootId: configuredRootId });
    const root = await connect(createAgentExecMcpServer(mesh, configuredRootId, configuredRootId));

    const enrolled = (await root.callTool({
      name: "enroll_actor_experiment",
      arguments: { actor_id: "root", experiment: FIXTURE_EXPERIMENT },
    })) as CallToolResult;
    expect(enrolled.isError).toBeFalsy();
    // The response names the thread the row was written under, not the
    // legacy address the caller typed, so it correlates with the readback.
    expect(changeOf(enrolled)).toMatchObject({ actor_id: configuredRootId, changed: true });
    expect(mesh.isEnrolledInExperiment(configuredRootId, FIXTURE_EXPERIMENT)).toBe(true);

    const listed = (await root.callTool({
      name: "list_actor_experiments",
      arguments: { actor_id: "root" },
    })) as CallToolResult;
    expect(dataOf(listed)).toMatchObject({
      enrollments: [
        {
          actor_id: configuredRootId,
          experiment: FIXTURE_EXPERIMENT,
        },
      ],
    });

    const unenrolled = (await root.callTool({
      name: "unenroll_actor_experiment",
      arguments: { actor_id: "root", experiment: FIXTURE_EXPERIMENT },
    })) as CallToolResult;
    expect(unenrolled.isError).toBeFalsy();
    expect(changeOf(unenrolled)).toMatchObject({ actor_id: configuredRootId, changed: true });
    expect(mesh.isEnrolledInExperiment(configuredRootId, FIXTURE_EXPERIMENT)).toBe(false);
  });

  it("deletes a stale row for an experiment no longer in the registry via the tool", async () => {
    const experimentEnrollments = new InMemoryExperimentEnrollmentStore();
    const { mesh } = setup({ experimentEnrollments });
    const root = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const threadId = mesh.spawn({
      charter: "subject",
      parentId: "root",
      modelConfig: { provider: "claude", model: "claude-sonnet-5" },
    });
    // A row left behind by an experiment since deleted from `EXPERIMENTS` —
    // strict obligation handling, now every actor's behavior (#917): nothing at
    // the mesh or tool layer can write this name any more.
    experimentEnrollments.enroll({
      actorId: threadId,
      experiment: "strict_obligation_handling",
      enrolledBy: "root",
      enrolledAt: "2026-01-01T00:00:00Z",
    });

    const unenrollStale = (await root.callTool({
      name: "unenroll_actor_experiment",
      arguments: { actor_id: threadId, experiment: "strict_obligation_handling" },
    })) as CallToolResult;
    expect(unenrollStale.isError).toBeFalsy();
    expect(changeOf(unenrollStale)).toMatchObject({ enrolled: false, changed: true });
    expect(experimentEnrollments.list()).toEqual([]);

    // Enrolling under that name is still refused — cleanup is one-way.
    const reEnroll = (await root.callTool({
      name: "enroll_actor_experiment",
      arguments: { actor_id: threadId, experiment: "strict_obligation_handling" },
    })) as CallToolResult;
    expect(reEnroll.isError).toBe(true);
  });

  it("describes the unregistered stale-row cleanup path in unenroll_actor_experiment tool schema", async () => {
    const { mesh } = setup();
    const root = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const { tools } = await root.listTools();
    const tool = tools.find((t) => t.name === "unenroll_actor_experiment");
    expect(tool?.description).toMatch(/unregistered/i);
    expect(tool?.description).toMatch(/clean\s*up/i);
    const experimentProp = (
      tool?.inputSchema as { properties?: Record<string, { description?: string }> }
    )?.properties?.experiment;
    expect(experimentProp?.description).toMatch(/unregistered/i);
  });

  describe("exhausted inbox escalation tools (#748)", () => {
    it("releases selection lock via release_selection_lock tool", async () => {
      const countsMap = new Map([["item-1", 2]]);

      const { mesh, inboxStore } = setup({
        completedFocusEntryCounts: () => countsMap,
      });

      const parent = mesh.spawn({
        charter: "parent",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });
      const child = mesh.spawn({
        charter: "child",
        parentId: parent,
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });
      inboxStore.append([
        {
          id: "item-1",
          actorId: child,
          source: "mesh:parent",
          payload: { type: "mesh.message", messageId: "m1", fromId: parent },
        },
      ]);

      const parentClient = await connect(createAgentExecMcpServer(mesh, parent, parent));
      const res = (await parentClient.callTool({
        name: "release_selection_lock",
        arguments: {
          thread_id: child,
          entry_ids: ["item-1"],
          note: "releasing for retry",
        },
      })) as CallToolResult;

      expect(res.isError).toBeFalsy();
      const data = dataOf(res) as { released: string[]; replacements: string[] };
      expect(data.released).toEqual(["item-1"]);
      expect(data.replacements).toHaveLength(1);

      const entry1 = inboxStore.read(child, "item-1");
      expect(entry1?.handledAt).not.toBeNull();
      expect(entry1?.handledNote).toBe(
        `Released by parent (${parent}) for re-handling: releasing for retry`
      );

      const replacement = inboxStore.read(child, data.replacements[0]);
      expect(replacement?.handledAt).toBeNull();
      expect(replacement?.source).toBe("mesh:parent");
      expect(replacement?.payload).toEqual({
        type: "mesh.message",
        messageId: "m1",
        fromId: parent,
      });
    });

    it("marks exhausted child entries handled with note via mark_exhausted_inbox_handled", async () => {
      const countsMap = new Map([["item-1", 2]]);

      const { mesh, inboxStore } = setup({
        completedFocusEntryCounts: () => countsMap,
      });

      const parent = mesh.spawn({
        charter: "parent",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });
      const child = mesh.spawn({
        charter: "child",
        parentId: parent,
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });
      inboxStore.append([
        {
          id: "item-1",
          actorId: child,
          source: "mesh:parent",
          payload: { type: "mesh.message", messageId: "m1", fromId: parent },
        },
        {
          id: "item-2",
          actorId: child,
          source: "mesh:parent",
          payload: { type: "mesh.message", messageId: "m2", fromId: parent },
        },
      ]);

      const parentClient = await connect(createAgentExecMcpServer(mesh, parent, parent));

      const res1 = (await parentClient.callTool({
        name: "mark_exhausted_inbox_handled",
        arguments: {
          thread_id: child,
          entry_ids: ["item-1"],
          note: "cleared after review",
        },
      })) as CallToolResult;

      expect(res1.isError).toBeFalsy();
      const data1 = dataOf(res1) as { handled: Array<{ id: string; handledAt: string }> };
      expect(data1.handled).toHaveLength(1);
      expect(data1.handled[0].id).toBe("item-1");

      const entry1 = inboxStore.read(child, "item-1");
      expect(entry1?.handledAt).not.toBeNull();
      expect(entry1?.handledNote).toBe(
        `Marked handled by parent (${parent}): cleared after review`
      );
      expect(inboxStore.read(child, "item-2")?.handledAt).toBeNull();
    });

    it("translates mesh authority errors to tool errors at MCP boundary", async () => {
      const countsMap = new Map([["exhausted-1", 2]]);

      const { mesh, inboxStore } = setup({
        completedFocusEntryCounts: () => countsMap,
      });

      const parent = mesh.spawn({
        charter: "parent",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });
      const child = mesh.spawn({
        charter: "child",
        parentId: parent,
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });
      const stranger = mesh.spawn({
        charter: "stranger",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });

      inboxStore.append([
        {
          id: "exhausted-1",
          actorId: child,
          source: "mesh:parent",
          payload: { type: "mesh.message", messageId: "m1", fromId: parent },
        },
      ]);

      const strangerClient = await connect(createAgentExecMcpServer(mesh, stranger, stranger));

      const strangerClear = (await strangerClient.callTool({
        name: "release_selection_lock",
        arguments: {
          thread_id: child,
          entry_ids: ["exhausted-1"],
          note: "unauthorized release",
        },
      })) as CallToolResult;
      expect(strangerClear.isError).toBe(true);
      expect(JSON.stringify(strangerClear.content)).toMatch(/Only the parent thread/i);
    });
  });
});

describe("own voice tools (#817)", () => {
  const christopher: VoiceConfigDocument = {
    schemaVersion: 1,
    provider: "elevenlabs",
    config: { voiceId: "Puck" },
  };
  const configured = parseVoiceDefinitions([
    { label: "Custom Puck", voiceConfig: googleVoiceConfig("puck") },
    { label: "Christopher", voiceConfig: christopher },
  ]);
  const catalog = buildSupportedVoiceCatalog(configured, {
    availableProviders: ["google", "elevenlabs"],
  });

  /** Two ungranted sibling workers, each with its own bound endpoint. */
  async function twoWorkers() {
    const fixture = setup({ seedRootGrants: false });
    for (const id of ["worker-a", "worker-b"]) {
      fixture.registry.upsert({
        id,
        charter: id,
        parentId: "root",
        status: "active",
        createdAt: "2026-01-01T00:00:00Z",
      });
    }
    const endpoint = (id: string) =>
      connect(
        createAgentExecMcpServer(fixture.mesh, id, "root", undefined, { voices: () => catalog })
      );
    return { ...fixture, a: await endpoint("worker-a"), b: await endpoint("worker-b") };
  }
  const setVoice = (client: Client, voice: string | null, extra: Record<string, unknown> = {}) =>
    client.callTool({
      name: "set_voice",
      arguments: { voice, ...extra },
    }) as Promise<CallToolResult>;
  const getVoice = (client: Client) =>
    client.callTool({ name: "get_voice", arguments: {} }) as Promise<CallToolResult>;

  it("offers the tools to an ungranted actor with no target-actor argument", async () => {
    const { a } = await twoWorkers();
    const { tools } = await a.listTools();
    const setTool = tools.find((t) => t.name === "set_voice");
    expect(tools.map((t) => t.name)).toContain("get_voice");
    expect(Object.keys(setTool?.inputSchema.properties ?? {})).toEqual(["voice"]);
  });

  it("isolates two bound endpoints: each sets and clears only its own voice", async () => {
    const { a, b, registry } = await twoWorkers();

    const setA = await setVoice(a, "Christopher");
    expect(setA.isError).toBeFalsy();
    expect(dataOf(setA)).toEqual({
      voice: { choice: "Christopher (ElevenLabs)", provider: "elevenlabs", voice: "Puck" },
    });
    expect((await setVoice(b, "kore")).isError).toBeFalsy();
    expect(registry.get("worker-a")?.voiceConfig).toEqual(christopher);
    expect(registry.get("worker-b")?.voiceConfig).toEqual(googleVoiceConfig("Kore"));

    // The bound identity is the only target; a smuggled one is refused outright.
    const smuggled = await setVoice(a, "Zephyr", { actor_id: "worker-b" });
    expect(smuggled.isError).toBe(true);
    expect(registry.get("worker-a")?.voiceConfig).toEqual(christopher);
    expect(registry.get("worker-b")?.voiceConfig).toEqual(googleVoiceConfig("Kore"));

    const readA = dataOf(await getVoice(a)) as { voice: unknown; choices: unknown[] };
    expect(readA.voice).toEqual({
      choice: "Christopher (ElevenLabs)",
      provider: "elevenlabs",
      voice: "Puck",
    });
    expect(readA.choices).toHaveLength(catalog.length);
    expect(readA.choices).toContainEqual({
      choice: "Custom Puck (Gemini)",
      provider: "google",
      voice: "Puck",
    });

    const cleared = await setVoice(a, null);
    expect(cleared.isError).toBeFalsy();
    expect(dataOf(cleared)).toEqual({ voice: null });
    expect(registry.get("worker-a")?.voiceConfig).toBeUndefined();
    expect(registry.get("worker-b")?.voiceConfig).toEqual(googleVoiceConfig("Kore"));
    expect((dataOf(await getVoice(a)) as { voice: unknown }).voice).toBeNull();
    expect((dataOf(await getVoice(b)) as { voice: unknown }).voice).toEqual({
      choice: "Kore (Gemini)",
      provider: "google",
      voice: "Kore",
    });
  });

  it("rejects a choice as a tool error without writing", async () => {
    const { a, registry } = await twoWorkers();
    await setVoice(a, "custom puck");
    expect(registry.get("worker-a")?.voiceConfig).toEqual(googleVoiceConfig("Puck"));

    // Resolution itself is covered in voice-catalog.test.ts; here, the boundary.
    const ambiguous = await setVoice(a, "Puck");
    expect(ambiguous.isError).toBe(true);
    expect(dataOf(ambiguous)).toMatch(
      /ambiguous.*Custom Puck \(Gemini\).*Christopher \(ElevenLabs\)/
    );
    expect(registry.get("worker-a")?.voiceConfig).toEqual(googleVoiceConfig("Puck"));
  });

  it("sets the voice named by each offered choice, including a shared label", async () => {
    const { registry, mesh } = await twoWorkers();
    const twins = buildSupportedVoiceCatalog(
      parseVoiceDefinitions([
        { label: "Alex", voiceConfig: { ...christopher } },
        { label: "Alex", voiceConfig: { ...christopher, config: { voiceId: "alex-2" } } },
      ]),
      { availableProviders: ["google", "elevenlabs"] }
    );
    const client = await connect(
      createAgentExecMcpServer(mesh, "worker-a", "root", undefined, { voices: () => twins })
    );
    const { choices } = dataOf(await getVoice(client)) as { choices: { choice: string }[] };
    expect(choices.map((c) => c.choice)).toContain("Alex (ElevenLabs, alex-2)");
    for (const [i, { choice }] of choices.entries()) {
      expect((await setVoice(client, choice)).isError).toBeFalsy();
      expect(registry.get("worker-a")?.voiceConfig).toEqual(twins[i].voiceConfig);
    }
  });

  it("does not mount the tools when no catalog is wired", async () => {
    const { mesh } = setup();
    const client = await connect(createAgentExecMcpServer(mesh, "root", "root"));
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain("set_voice");
    expect(names).not.toContain("get_voice");
  });
});

describe("actor directory (#1231)", () => {
  const CLAUDE = { provider: "claude", model: "claude-sonnet-4-6" };
  // A handle sharing no text with the id, so a refusal echoing it can't look like a leak.
  const handleOf = (id: string) => `handle-${id.slice(1)}`;

  function directory(options: Parameters<typeof createAgentExecMcpServer>[4] = {}) {
    const fixture = setup({ handleForId: handleOf });
    const { mesh } = fixture;
    const parent = mesh.spawn({
      charter: "parent charter",
      parentId: "root",
      title: "Parent",
      modelConfig: CLAUDE,
    });
    const viewer = mesh.spawn({ charter: "viewer charter", parentId: parent, modelConfig: CLAUDE });
    const peer = mesh.spawn({
      charter: "\n  peer first line\nsecond line",
      parentId: "root",
      modelConfig: CLAUDE,
    });
    const archived = mesh.spawn({
      charter: "archived charter",
      parentId: "root",
      title: "Old",
      modelConfig: CLAUDE,
    });
    const stranger = mesh.spawn({
      charter: "stranger charter",
      parentId: "root",
      title: "Stranger",
      modelConfig: CLAUDE,
    });
    mesh.grantHandle(viewer, { id: peer });
    mesh.grantHandle(viewer, { id: archived });
    mesh.retire(archived);
    const connectViewer = () =>
      connect(createAgentExecMcpServer(mesh, viewer, "root", undefined, options));
    return {
      ...fixture,
      parent,
      viewer,
      peer,
      archived,
      stranger,
      connectViewer,
    };
  }

  const call = async (client: Client, name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as CallToolResult;

  it("lists introduced actors with their own descriptions and hides archived ones by default", async () => {
    const { parent, peer, archived, stranger, connectViewer } = directory();
    const client = await connectViewer();

    const listed = dataOf(await call(client, "list_actors")) as Array<{
      actor_id: string;
      handle: string;
      description: string;
      status: string;
    }>;
    expect(listed).toEqual([
      { actor_id: parent, handle: handleOf(parent), description: "Parent", status: "active" },
      {
        actor_id: peer,
        handle: handleOf(peer),
        description: "peer first line",
        status: "active",
      },
    ]);
    expect(listed.map((actor) => actor.actor_id)).not.toContain(archived);
    expect(listed.map((actor) => actor.actor_id)).not.toContain(stranger);

    const withArchived = dataOf(
      await call(client, "list_actors", { include_archived: true })
    ) as Array<{ actor_id: string; description: string; status: string }>;
    expect(withArchived.find((actor) => actor.actor_id === archived)).toMatchObject({
      description: "Old",
      status: "retired",
    });
    expect(withArchived.map((actor) => actor.actor_id)).not.toContain(stranger);
  });

  it("lists a child through the handle spawning grants, and a delivered sender", async () => {
    const { mesh, viewer, parent, stranger } = directory();
    const parentClient = await connect(createAgentExecMcpServer(mesh, parent, "root"));
    const children = dataOf(await call(parentClient, "list_actors")) as Array<{
      actor_id: string;
    }>;
    expect(children.map((actor) => actor.actor_id)).toContain(viewer);

    mesh.grantHandle(viewer, { id: stranger, origin: "message" });
    const client = await connect(createAgentExecMcpServer(mesh, viewer, "root"));
    const listed = dataOf(await call(client, "list_actors")) as Array<{ actor_id: string }>;
    expect(listed.map((actor) => actor.actor_id)).toContain(stranger);
  });

  it("shows an actor its own effective model and its in-flight launch without an argument", async () => {
    const { viewer, connectViewer } = directory({
      currentRun: () => ({ provider: "claude", model: "launched-model", effort: "high" }),
      readBrief: (actorId) =>
        actorId === viewer
          ? { text: "## WHAT\n", generation: 3, updatedAt: "2026-01-02T00:00:00Z" }
          : null,
    });
    const client = await connectViewer();

    const view = dataOf(await call(client, "view_actor")) as Record<string, unknown>;
    expect(view).toEqual({
      actor_id: viewer,
      handle: handleOf(viewer),
      status: "active",
      model_config: [CLAUDE],
      current_run: { provider: "claude", model: "launched-model", effort: "high" },
      context: { type: "native" },
      charter: "viewer charter",
      brief: { text: "## WHAT\n", generation: 3, updated_at: "2026-01-02T00:00:00Z" },
    });
  });

  it("separates pending configuration from what is currently effective", async () => {
    const { registry, viewer, connectViewer } = directory();
    registry.patch(viewer, {
      desiredModelConfig: [{ provider: "codex", model: "gpt-5.6-sol" }],
      desiredModelClass: "fast",
      desiredContextConfig: { type: "portable", mode: "brief" },
    });
    const client = await connectViewer();

    const view = dataOf(await call(client, "view_actor", { actor_id: viewer })) as Record<
      string,
      unknown
    >;
    expect(view.model_config).toEqual([CLAUDE]);
    expect(view.context).toEqual({ type: "native" });
    expect(view.pending).toEqual({
      model_config: [{ provider: "codex", model: "gpt-5.6-sol" }],
      model_class: "fast",
      context: { type: "portable", mode: "brief" },
    });
  });

  it("reports a broken class binding instead of a stale pool", async () => {
    const { registry, stranger, connectViewer } = directory();
    const record = registry.get(stranger);
    if (!record) throw new Error("expected stranger");
    registry.upsert({
      ...record,
      modelConfig: undefined,
      modelClass: "gone",
      modelClassError: "model class 'gone' is missing",
    });
    const client = await connectViewer();

    expect(dataOf(await call(client, "view_actor", { actor_id: stranger }))).toMatchObject({
      model_config: [],
      model_class: "gone",
      model_class_error: "model class 'gone' is missing",
    });
  });

  it("reads any actor's metadata by id, retired ones included, without its relationships", async () => {
    const { stranger, archived, connectViewer } = directory({
      currentRun: () => ({ provider: "claude", model: "the-caller-not-the-target" }),
      readBrief: (actorId) =>
        actorId === stranger
          ? { text: "stranger brief", generation: 1, updatedAt: "2026-01-02T00:00:00Z" }
          : null,
    });
    const client = await connectViewer();

    expect(dataOf(await call(client, "view_actor", { actor_id: stranger }))).toEqual({
      actor_id: stranger,
      handle: handleOf(stranger),
      title: "Stranger",
      status: "active",
      model_config: [CLAUDE],
      context: { type: "native" },
      charter: "stranger charter",
      brief: { text: "stranger brief", generation: 1, updated_at: "2026-01-02T00:00:00Z" },
    });
    expect(dataOf(await call(client, "view_actor", { actor_id: archived }))).toMatchObject({
      status: "retired",
      charter: "archived charter",
      brief: null,
    });
  });

  it("addresses an actor by exact id, so a display handle or the legacy root address mints none", async () => {
    const { peer, stranger, connectViewer } = directory();
    const client = await connectViewer();

    for (const reference of [handleOf(peer), handleOf(stranger), "   ", "no-such-actor"]) {
      const refused = await call(client, "view_actor", { actor_id: reference });
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused.content)).toContain("unknown actor id");
      expect(JSON.stringify(refused.content)).not.toContain(peer);
      expect(JSON.stringify(refused.content)).not.toContain(stranger);
    }

    const rootId = "opaque-root-id";
    const opaque = setup({ rootId });
    const middle = opaque.mesh.spawn({ charter: "m", parentId: rootId, modelConfig: CLAUDE });
    const leaf = opaque.mesh.spawn({ charter: "l", parentId: middle, modelConfig: CLAUDE });
    const leafClient = await connect(createAgentExecMcpServer(opaque.mesh, leaf, rootId));
    const alias = await call(leafClient, "view_actor", { actor_id: "root" });
    expect(alias.isError).toBe(true);
    expect(JSON.stringify(alias.content)).not.toContain(rootId);
    expect(dataOf(await call(leafClient, "view_actor", { actor_id: rootId }))).toMatchObject({
      actor_id: rootId,
    });
  });

  it("leaves write authority and durable state unchanged after every read", async () => {
    const onWrite = vi.fn();
    const { registry, viewer, peer, stranger, connectViewer } = directory({ onWrite });
    const client = await connectViewer();
    const handlesBefore = registry.get(viewer)?.handles;
    const strangerBefore = registry.get(stranger);

    await call(client, "list_actors", { include_archived: true });
    await call(client, "view_actor", { actor_id: stranger });

    expect(onWrite).not.toHaveBeenCalled();
    expect(registry.get(viewer)?.handles).toEqual(handlesBefore);
    expect(registry.get(stranger)).toEqual(strangerBefore);

    // Having read a stranger neither makes it introducible nor retirable.
    const introduce = await call(client, "introduce", {
      holder_thread_id: peer,
      target_thread_id: stranger,
    });
    expect(JSON.stringify(introduce.content)).toContain(`you do not hold a handle to ${stranger}`);
    const retire = await call(client, "retire_thread", { thread_id: stranger });
    expect(JSON.stringify(retire.content)).toContain("only retire your own descendant");
    expect(registry.get(stranger)).toEqual(strangerBefore);
  });

  it("registers the renamed spawn tool with no old-name alias", async () => {
    const { connectViewer } = directory();
    const names = (await (await connectViewer()).listTools()).tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(["spawn_actor", "list_actors", "view_actor"]));
    expect(names).not.toContain("spawn_thread");
  });
});

describe("ancestry-authorized charter and reparent (#1284)", () => {
  /**
   * root → steward (no grants) → child-a → grandchild, steward → child-b;
   * sibling under root; and an unrelated top-level forest.
   */
  function ancestryFixture(
    opts: { stewardCapabilities?: readonly string[]; rootId?: string } = {}
  ) {
    const fixture = setup({ seedRootGrants: false, rootId: opts.rootId });
    const rootId = fixture.rootId;
    for (const [id, parentId] of [
      ["0b2c3d4e-steward", rootId],
      ["child-a", "0b2c3d4e-steward"],
      ["child-b", "0b2c3d4e-steward"],
      ["grandchild", "child-a"],
      ["sibling", rootId],
      ["other-forest", null],
    ] as const) {
      fixture.registry.upsert({
        id,
        charter: `${id} charter`,
        parentId,
        ...(parentId === null ? { executionConfig: { unsandboxed: true } } : {}),
        status: "active",
        createdAt: "2026-01-01T00:00:00Z",
      });
    }
    for (const capability of opts.stewardCapabilities ?? []) {
      fixture.capabilityGrants.grant({
        actorId: "0b2c3d4e-steward",
        capability,
        grantedBy: "test",
        grantedAt: "2026-01-01T00:00:00Z",
      });
    }
    return fixture;
  }

  const call = async (client: Client, name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })) as CallToolResult;

  it("offers charter and reparent to an ungranted actor while title stays behind actor-admin", async () => {
    const { mesh } = ancestryFixture();
    const client = await connect(createAgentExecMcpServer(mesh, "0b2c3d4e-steward", "root"));
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["set_thread_charter", "reparent_thread"]));
    expect(names).not.toContain("set_thread_title");
    expect(names).not.toContain("revive_thread");
  });

  it("an ungranted actor replaces a strict descendant's charter, and the next prompt build reads it", async () => {
    const { mesh, registry } = ancestryFixture();
    const client = await connect(createAgentExecMcpServer(mesh, "0b2c3d4e-steward", "root"));

    for (const id of ["child-a", "grandchild"]) {
      const ok = await call(client, "set_thread_charter", {
        thread_id: id,
        charter: `rescoped ${id}`,
      });
      expect(ok.isError, id).toBeFalsy();
      const record = registry.get(id);
      expect(record?.charter).toBe(`rescoped ${id}`);
      // The production prompt composition reads the durable record each run.
      const prompt = buildWorkerPrompt(record?.charter ?? "", {
        threadId: id,
        parentId: record?.parentId ?? null,
        gitIdentity: resolveMeshGitIdentity(undefined),
      });
      expect(prompt).toContain(`rescoped ${id}`);
      expect(prompt).not.toContain(`${id} charter`);
    }
  });

  it("refuses a charter write on self, an ancestor, a sibling or an unrelated actor", async () => {
    const { mesh, registry } = ancestryFixture();
    const client = await connect(createAgentExecMcpServer(mesh, "0b2c3d4e-steward", "root"));

    for (const id of ["0b2c3d4e-steward", "root", "sibling", "other-forest"]) {
      const refused = await call(client, "set_thread_charter", {
        thread_id: id,
        charter: "hijack",
      });
      expect(refused.isError, id).toBe(true);
      expect(dataOf(refused), id).toMatch(/descendant/);
    }
    expect(registry.get("0b2c3d4e-steward")?.charter).toBe("0b2c3d4e-steward charter");
    expect(registry.get("root")?.charter).toBe("root");
    expect(registry.get("sibling")?.charter).toBe("sibling charter");
    expect(registry.get("other-forest")?.charter).toBe("other-forest charter");
  });

  it("a parented actor never writes its own charter, even holding actor-admin", async () => {
    const { mesh, registry } = ancestryFixture({ stewardCapabilities: [ACTOR_ADMIN_CAPABILITY] });
    const steward = await connect(createAgentExecMcpServer(mesh, "0b2c3d4e-steward", "root"));
    const self = await call(steward, "set_thread_charter", {
      thread_id: "0b2c3d4e-steward",
      charter: "self-grant",
    });
    expect(self.isError).toBe(true);
    expect(dataOf(self)).toMatch(/has a parent/);
    expect(registry.get("0b2c3d4e-steward")?.charter).toBe("0b2c3d4e-steward charter");

    // A grandchild is refused its own charter too, under its own id.
    const grandchild = await connect(createAgentExecMcpServer(mesh, "grandchild", "root"));
    const refused = await call(grandchild, "set_thread_charter", {
      thread_id: "grandchild",
      charter: "self-grant",
    });
    expect(refused.isError).toBe(true);
    expect(registry.get("grandchild")?.charter).toBe("grandchild charter");
  });

  it("a parentless actor writes its own charter under its id or the resolved root alias", async () => {
    // The configured actor with an opaque id and seeded grants.
    const opaque = ancestryFixture({ rootId: "9a8b7c6d-root" });
    seedConfiguredActorGrants(
      opaque.capabilityGrants,
      "9a8b7c6d-root",
      () => "2026-01-01T00:00:00Z"
    );
    const root = await connect(
      createAgentExecMcpServer(opaque.mesh, "9a8b7c6d-root", "9a8b7c6d-root")
    );
    for (const id of ["9a8b7c6d-root", "root"]) {
      const ok = await call(root, "set_thread_charter", {
        thread_id: id,
        charter: `self via ${id}`,
      });
      expect(ok.isError, id).toBeFalsy();
      expect(opaque.registry.get("9a8b7c6d-root")?.charter).toBe(`self via ${id}`);
    }
    // Its descendants remain re-chartable.
    const ok = await call(root, "set_thread_charter", { thread_id: "grandchild", charter: "next" });
    expect(ok.isError).toBeFalsy();
    expect(opaque.registry.get("grandchild")?.charter).toBe("next");

    // An ungranted top-level actor in another forest: the exception rests on
    // having no parent, not on any grant.
    const { mesh, registry } = ancestryFixture();
    const other = await connect(createAgentExecMcpServer(mesh, "other-forest", "root"));
    const self = await call(other, "set_thread_charter", {
      thread_id: "other-forest",
      charter: "rescoped other forest",
    });
    expect(self.isError).toBeFalsy();
    expect(registry.get("other-forest")?.charter).toBe("rescoped other forest");
  });

  it("an actor detached to top level gains its own charter, and loses it again when reattached", async () => {
    const { mesh, registry } = ancestryFixture();
    mesh.reparentThread("child-b", null);
    const detached = await connect(createAgentExecMcpServer(mesh, "child-b", "root"));
    const ok = await call(detached, "set_thread_charter", {
      thread_id: "child-b",
      charter: "on my own",
    });
    expect(ok.isError).toBeFalsy();
    expect(registry.get("child-b")?.charter).toBe("on my own");

    mesh.reparentThread("child-b", "0b2c3d4e-steward");
    const refused = await call(detached, "set_thread_charter", {
      thread_id: "child-b",
      charter: "again",
    });
    expect(refused.isError).toBe(true);
    expect(registry.get("child-b")?.charter).toBe("on my own");
  });

  it("a parentless actor is still refused charters outside its own subtree", async () => {
    const { mesh, registry } = ancestryFixture();
    const other = await connect(createAgentExecMcpServer(mesh, "other-forest", "root"));
    for (const id of ["root", "0b2c3d4e-steward", "sibling", "grandchild"]) {
      const refused = await call(other, "set_thread_charter", { thread_id: id, charter: "hijack" });
      expect(refused.isError, id).toBe(true);
      expect(dataOf(refused), id).toMatch(/descendant/);
    }
    expect(registry.get("root")?.charter).toBe("root");
    expect(registry.get("0b2c3d4e-steward")?.charter).toBe("0b2c3d4e-steward charter");
    expect(registry.get("sibling")?.charter).toBe("sibling charter");
    expect(registry.get("grandchild")?.charter).toBe("grandchild charter");
    // Nor may it reparent itself: the exception covers its charter only.
    const move = await call(other, "reparent_thread", {
      thread_id: "other-forest",
      new_parent_id: "other-forest",
    });
    expect(move.isError).toBe(true);
  });

  it("an ungranted actor moves a strict descendant within its subtree", async () => {
    const { mesh, registry } = ancestryFixture();
    const client = await connect(createAgentExecMcpServer(mesh, "0b2c3d4e-steward", "root"));

    const across = await call(client, "reparent_thread", {
      thread_id: "grandchild",
      new_parent_id: "child-b",
    });
    expect(across.isError).toBeFalsy();
    expect(registry.get("grandchild")?.parentId).toBe("child-b");

    const underSelf = await call(client, "reparent_thread", {
      thread_id: "grandchild",
      new_parent_id: "0b2c3d4e-steward",
    });
    expect(underSelf.isError).toBeFalsy();
    expect(registry.get("grandchild")?.parentId).toBe("0b2c3d4e-steward");
  });

  it("refuses an ungranted reparent of self, of a non-descendant, outside the subtree, or to top level", async () => {
    const { mesh, registry } = ancestryFixture();
    const client = await connect(createAgentExecMcpServer(mesh, "0b2c3d4e-steward", "root"));

    for (const [thread_id, new_parent_id, reason] of [
      ["grandchild", "sibling", /subtree/],
      ["grandchild", "other-forest", /subtree/],
      ["0b2c3d4e-steward", "child-a", /descendant/],
      ["root", "child-a", /descendant/],
      ["sibling", "child-a", /descendant/],
      ["grandchild", null, /actor-admin/],
    ] as const) {
      const refused = await call(client, "reparent_thread", { thread_id, new_parent_id });
      expect(refused.isError, `${thread_id} -> ${new_parent_id}`).toBe(true);
      expect(dataOf(refused), `${thread_id} -> ${new_parent_id}`).toMatch(reason);
    }
    expect(registry.get("grandchild")?.parentId).toBe("child-a");
    expect(registry.get("0b2c3d4e-steward")?.parentId).toBe("root");
    expect(registry.get("sibling")?.parentId).toBe("root");
  });
});

describe("spawn_actor partial-pool warnings (#1394)", () => {
  const config = {
    providers: {
      claude: { cliCommand: "claude" },
    },
  } as unknown as RusaConfig;

  it("includes model_config_warnings on partial-bad spawn, omits on clean spawn, and returns toolError on all-bad spawn", async () => {
    const { mesh, registry } = setup({
      validateSpawn: (req) =>
        validateModelConfigPoolWithWarnings(config, req.modelConfig, {
          portable: req.context?.type === "portable",
          allowPartial: true,
        }),
    });
    const root = await connect(createAgentExecMcpServer(mesh, "root", "root"));

    const allBad = (await root.callTool({
      name: "spawn_actor",
      arguments: {
        charter: "all-bad worker",
        model_config: [{ provider: "missing-provider", model: "gpt-6.1-terra" }],
        context_mode: "brief",
      },
    })) as CallToolResult;
    expect(allBad.isError).toBe(true);
    expect(dataOf(allBad)).toMatch(/missing-provider/);
    expect(registry.list().filter((r) => r.charter === "all-bad worker")).toHaveLength(0);

    const partial = (await root.callTool({
      name: "spawn_actor",
      arguments: {
        charter: "partial-bad worker",
        model_config: [
          { provider: "missing-provider", model: "gpt-6.1-terra" },
          { provider: "claude", model: "claude-opus-5-5" },
        ],
        context_mode: "brief",
      },
    })) as CallToolResult;
    expect(partial.isError).toBeFalsy();
    const partialData = dataOf(partial) as {
      thread_id: string;
      model_config_warnings?: string[];
    };
    expect(partialData.thread_id).toBeTruthy();
    expect(partialData.model_config_warnings).toHaveLength(1);
    expect(partialData.model_config_warnings?.[0]).toMatch(/missing-provider/);

    const clean = (await root.callTool({
      name: "spawn_actor",
      arguments: {
        charter: "clean worker",
        model_config: [{ provider: "claude", model: "claude-opus-5-5" }],
        context_mode: "brief",
      },
    })) as CallToolResult;
    expect(clean.isError).toBeFalsy();
    const cleanData = dataOf(clean) as {
      thread_id: string;
      model_config_warnings?: string[];
    };
    expect(cleanData.thread_id).toBeTruthy();
    expect(cleanData.model_config_warnings).toBeUndefined();
  });

  it("surfaces model_config_warnings and rejects all-bad through RootControlService.spawnChild", async () => {
    const { mesh, registry } = setup({
      validateSpawn: (req) =>
        validateModelConfigPoolWithWarnings(config, req.modelConfig, {
          portable: req.context?.type === "portable",
          allowPartial: true,
        }),
    });
    const rootControl = new RootControlService({ mesh, rootId: "root", providers: ["claude"] });
    const root = await connect(
      createAgentExecMcpServer(mesh, "root", "root", undefined, { rootControl })
    );

    const allBad = (await root.callTool({
      name: "spawn_actor",
      arguments: {
        charter: "root all-bad worker",
        model_config: [{ provider: "missing-provider", model: "gpt-6.1-terra" }],
        context_mode: "brief",
      },
    })) as CallToolResult;
    expect(allBad.isError).toBe(true);
    expect(dataOf(allBad)).toMatch(/missing-provider/);
    expect(registry.list().filter((r) => r.charter === "root all-bad worker")).toHaveLength(0);

    const partial = (await root.callTool({
      name: "spawn_actor",
      arguments: {
        charter: "root partial-bad worker",
        model_config: [
          { provider: "missing-provider", model: "gpt-6.1-terra" },
          { provider: "claude", model: "claude-opus-5-5" },
        ],
        context_mode: "brief",
      },
    })) as CallToolResult;
    expect(partial.isError).toBeFalsy();
    const partialData = dataOf(partial) as {
      thread_id: string;
      model_config_warnings?: string[];
    };
    expect(partialData.thread_id).toBeTruthy();
    expect(partialData.model_config_warnings).toHaveLength(1);
    expect(partialData.model_config_warnings?.[0]).toMatch(/missing-provider/);
  });
});
