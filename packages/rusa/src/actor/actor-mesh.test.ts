import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import Database from "better-sqlite3";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { assembleConfiguredPortableInjection } from "../commands/start.js";
import {
  type GrantWriteRepos,
  isGrantWrite,
  memoryGrantWriter,
  runGrantWrite,
} from "../db/fixtures/memory-grant-writer.js";
import { obligationStore } from "../db/fixtures/obligation-store.js";
import { closeDb, getDb, initDb } from "../db/index.js";
import {
  createInProcessMeshWriter,
  inboxClosureShortfalls,
  type MeshObligationWriter,
} from "../db/mesh-write-operations.js";
import { MeshWriteCommittedError } from "../db/mesh-writer.js";
import { runMigrations } from "../db/migrations/runner.js";
import { ActorRunRepository } from "../db/repositories/actor-run-repository.js";
import { InboxFocusRepository } from "../db/repositories/inbox-focus-repository.js";
import type { Repositories } from "../db/repositories/index.js";
import { ModelClassRepository } from "../db/repositories/model-class-repository.js";
import { ObligationRepository } from "../db/repositories/obligation-repository.js";
import { DbPortableContextStore } from "../db/repositories/portable-context-repository.js";
import type { PrincipalRepository } from "../db/repositories/principal-repository.js";
import { SqliteActorRepository } from "../db/repositories/sqlite-actor-repository.js";
import { SqliteInboxRepository } from "../db/repositories/sqlite-inbox-repository.js";
import type { IssueClient } from "../gitops/issue-client.js";
import { resolveMeshGitIdentity } from "../gitops/mesh-git-identity.js";
import { createObligationsMcpServer } from "../mcp/obligations-mcp.js";
import { type PnpmHardlinksToolDeps, runForceRelinkWorkers } from "../mcp/pnpm-hardlinks-mcp.js";
import { MESH_SYSTEM, resolveStampedAuthor } from "../mcp/stamp.js";
import { createTrackerMcpServer } from "../mcp/tracker-mcp.js";
import {
  runCancelShutdownTool,
  runShutdownTool,
  UPDATE_MCP_NAME,
  type UpdateToolDeps,
} from "../mcp/update-mcp.js";
import type { Obligation } from "../obligations/obligation.js";
import { canManageObligation, resolveObligationOwner } from "../obligations/owner.js";
import type { Logger } from "../observability/logger.js";
import { pnpmStoreFileForContent } from "../pnpm/hardlinks.js";
import { FakeProvider } from "../providers/fake-provider.js";
import {
  assertConcreteModelConfig,
  isModelClassReference,
  type ProviderModelConfig,
  type RawProviderModelConfig,
} from "../providers/model-config.js";
import { normalizeModelEffortSelection } from "../providers/reasoning-effort.js";
import type { CodingProvider, RunResult } from "../providers/types.js";
import { InMemoryActorRepository } from "../repositories/in-memory-actor-repository.js";
import type {
  InboxActorWork,
  InboxAppendInput,
  InboxEntry,
  InboxItemsAppendedListener,
  InboxItemsHandledListener,
  InboxListOptions,
  InboxPage,
  InboxPayload,
  InboxRepository,
} from "../repositories/inbox-repository.js";
import { validateInboxPayload } from "../repositories/inbox-repository.js";
import {
  type DurableEventDelivery,
  EventManager,
  HierarchicalEventSourceResolver,
} from "../runtime/event-manager.js";
import { MeshDrainer } from "../update/drain.js";
import { MaintenanceShutdownCoordinator } from "../update/maintenance-shutdown.js";
import { isSupportedVoiceName } from "../voice/tts-voices.js";
import type { VoiceDefinition } from "../voice/voice-catalog.js";
import { Actor } from "./actor.js";
import type {
  ActorFactoryContext,
  ActorMeshOptions,
  LiveObligationSummary,
  MeshActor,
  MeshObligationPort,
  RetireCleanup,
  SpawnRequest,
} from "./actor-mesh.js";
import { ActorMesh, RetirementBlockedError } from "./actor-mesh.js";
import type { ActorRecord } from "./actor-record.js";
import {
  ACTOR_ADMIN_CAPABILITY,
  ADMINISTRATIVE_CAPABILITIES,
  CAPABILITY_ADMIN_CAPABILITY,
  OBLIGATIONS_ADMIN_CAPABILITY,
  seedConfiguredActorGrants,
} from "./administrative-capabilities.js";
import type { AtIo } from "./at-queue.js";
import { InMemoryCapabilityGrantStore } from "./capability-grants.js";
import { RunStartCancelledError, type RunStartHandle } from "./concurrency-limiter.js";
import { type CrontabIo, CrontabMutator } from "./crontab.js";
import {
  type EventResource,
  InMemoryEventSourceOwnerStore,
  InMemoryEventSourceSubscriptionStore,
  parentOf,
} from "./event-subscriptions.js";
import { InMemoryExperimentEnrollmentStore } from "./experiments.js";
import { ExternalRootDriver } from "./external-root-driver.js";
import { routeRunFailure } from "./failure-sink.js";
import { GracefulShutdown } from "./graceful-shutdown.js";
import type { HeadClosureQuery } from "./head-closure.js";
import type { MeshEventInput, MeshEventSink } from "./mesh-events.js";
import {
  AtEnqueueUnconfirmedError,
  DefaultOsScheduler,
  type ScheduledMessage,
  type ScheduledMessageScheduler,
} from "./os-scheduler.js";
import {
  type PoolLaneCandidate,
  ProviderPacer,
  submitPoolGate,
  UnifiedAdmissionQueue,
} from "./provider-pacer.js";
import {
  type JevDecisionClient,
  SHADOW_INTERRUPT_EMOJI,
  SHADOW_QUEUE_EMOJI,
  ShadowResponsiveInterruptionClassifier,
} from "./responsive-interruption.js";
import { buildWorkerPrompt, describeActor } from "./worker-prompt.js";

// A pass-through `rename`, so the #1379 relink-hold test can act while the
// rename onto one specific file is in flight. With no hook set it is the real
// call; the hook keys on the destination path, so other renames cannot shift it.
const renameHook = vi.hoisted(() => ({
  current: null as null | ((to: string) => Promise<void>),
}));
vi.mock("node:fs/promises", async () => {
  // `importOriginal` yields an empty namespace for this builtin here; the same
  // functions are reachable as `node:fs`'s `promises`.
  const actual = (await vi.importActual<typeof import("node:fs")>("node:fs")).promises;
  const rename = async (...args: Parameters<typeof actual.rename>) => {
    const pending = actual.rename(...args);
    // The caller's await stays pending until the hook settles too.
    await Promise.all([pending, renameHook.current?.(String(args[1]))]);
  };
  return { ...actual, default: { ...actual, rename }, rename };
});

const DEBOUNCE = 10;

/**
 * Test-only raw-row replacement. `patch` deliberately cannot alter model
 * selection; these cases model what a repository read can surface after a
 * class row changes or becomes invalid.
 */
function replaceRecord(
  registry: InMemoryActorRepository,
  id: string,
  changes: Partial<ActorRecord>
): void {
  const record = registry.get(id);
  if (!record) throw new Error(`actor record ${id} missing`);
  registry.upsert({ ...record, ...changes });
}

function captureLogger(records: Array<Record<string, unknown>>): Logger {
  const write = (level: string, event: string, fields: Record<string, unknown> = {}) => {
    records.push({ level, event, ...fields });
  };
  const logger: Logger = {
    debug: (event, fields) => write("debug", event, fields),
    info: (event, fields) => write("info", event, fields),
    warn: (event, fields) => write("warn", event, fields),
    error: (event, fields) => write("error", event, fields),
    child: () => logger,
  };
  return logger;
}

function createMemoryInboxStore(): InboxRepository & { entries: InboxEntry[] } {
  const entries: InboxEntry[] = [];
  const listeners = new Set<InboxItemsAppendedListener>();
  const handledListeners = new Set<InboxItemsHandledListener>();
  const pendingActors = (predicate: (entry: InboxEntry) => boolean): InboxActorWork[] => {
    const priorities = new Map<string, InboxActorWork["priority"]>();
    for (const entry of entries.filter(predicate)) {
      const priority = entry.payload.priority === "responsive" ? "responsive" : "normal";
      if (priority === "responsive" || !priorities.has(entry.actorId)) {
        priorities.set(entry.actorId, priority);
      }
    }
    return [...priorities].map(([actorId, priority]) => ({ actorId, priority }));
  };
  return {
    entries,
    append: (inputs) => {
      // Mirrors SqliteInboxRepository: the insert is `ON CONFLICT(id) DO NOTHING` and
      // the return is filtered to rows actually inserted, so a caller-supplied
      // duplicate id is suppressed and reported as "nothing new". Without this
      // the fake silently grants at-least-once where the real store gives
      // exactly-once, and dedupe-dependent behaviour cannot be tested here.
      const inserted: InboxEntry[] = [];
      for (const input of inputs) {
        const id = input.id ?? `entry-${entries.length + 1}`;
        if (entries.some((existing) => existing.id === id)) continue;
        const entry: InboxEntry = {
          id,
          actorId: input.actorId,
          source: input.source,
          deliveredAt: input.deliveredAt ?? new Date("2026-01-01T00:00:00Z"),
          seenAt: null,
          handledAt: null,
          handledNote: null,
          payload: input.payload,
        };
        entries.push(entry);
        inserted.push(entry);
      }
      // Mirror SqliteInboxRepository: snapshot so an unsubscribe from inside a
      // callback cannot skip a sibling, and contain a throwing listener.
      if (inserted.length > 0) {
        for (const listener of [...listeners]) {
          try {
            listener(inserted);
          } catch {
            // advisory: the fake, like production, never fails the append
          }
        }
      }
      return inserted;
    },
    onItemsAppended: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onItemsHandled: (listener) => {
      handledListeners.add(listener);
      return () => {
        handledListeners.delete(listener);
      };
    },
    list: (actorId: string, options: InboxListOptions = {}): InboxPage => {
      const status = options.status ?? "unhandled";
      let matched = entries.filter((entry) => entry.actorId === actorId);
      if (status === "unhandled") matched = matched.filter((entry) => entry.handledAt === null);
      else if (status === "handled") matched = matched.filter((entry) => entry.handledAt !== null);
      if (options.source !== undefined) {
        matched = matched.filter((entry) => entry.source === options.source);
      }
      if (options.responsiveOnly) {
        matched = matched.filter((entry) => entry.payload.priority === "responsive");
      }
      // Newest first, as SqliteInboxRepository's `delivered_at DESC` ordering is.
      matched = [...matched].reverse();
      if (options.limit !== undefined) matched = matched.slice(0, options.limit);
      return {
        entries: matched,
        unhandledCount: entries.filter(
          (entry) => entry.actorId === actorId && entry.handledAt === null
        ).length,
        nextCursor: null,
      };
    },
    read: (actorId: string, entryId: string) =>
      entries.find((entry) => entry.actorId === actorId && entry.id === entryId) ?? null,
    countUnhandled: (actorId: string, options = {}) =>
      entries.filter(
        (entry) =>
          entry.actorId === actorId &&
          entry.handledAt === null &&
          (!options.responsiveOnly || entry.payload.priority === "responsive")
      ).length,
    actorsWithUnhandled: () => pendingActors((entry) => entry.handledAt === null),
    actorsWithUnseen: () =>
      pendingActors((entry) => entry.handledAt === null && entry.seenAt === null),
    markVoiceSessionAnswered: (actorId, humanId, sessionId, answeredMessageId, at = new Date()) => {
      let stamped = 0;
      for (const entry of entries) {
        const { payload } = entry;
        if (
          entry.actorId !== actorId ||
          entry.handledAt !== null ||
          entry.seenAt === null ||
          payload.type !== "human.voice" ||
          payload.fromId !== humanId ||
          payload.sessionId !== sessionId ||
          payload.answeredAt !== undefined
        ) {
          continue;
        }
        entry.payload = { ...payload, answeredAt: at.toISOString(), answeredMessageId };
        stamped++;
      }
      return stamped;
    },
    listRecentHandledEntries: (limit = 50) =>
      entries
        .filter((entry) => entry.handledAt !== null)
        .sort(
          (left, right) =>
            (right.handledAt?.getTime() ?? 0) - (left.handledAt?.getTime() ?? 0) ||
            right.id.localeCompare(left.id)
        )
        .slice(0, limit),
    unseenEntryIds: (actorId) =>
      entries
        .filter(
          (entry) => entry.actorId === actorId && entry.seenAt === null && entry.handledAt === null
        )
        .map((entry) => entry.id),
    markSeen: (actorId, entryIds, seenAt = new Date("2026-01-01T00:00:00Z")) => {
      const unseen = entries.filter(
        (entry) =>
          entry.actorId === actorId &&
          entry.seenAt === null &&
          entry.handledAt === null &&
          entryIds.includes(entry.id)
      );
      for (const entry of unseen) entry.seenAt = seenAt;
      return unseen;
    },
    markHandled: (
      actorId,
      entryIds,
      handledAt = new Date("2026-01-01T00:00:00Z"),
      handledNote?: string
    ) => {
      const results = entryIds.map((id) => {
        const entry = entries.find(
          (candidate) => candidate.actorId === actorId && candidate.id === id
        );
        if (!entry) throw new Error("inbox entry not found");
        const alreadyHandled = entry.handledAt !== null;
        if (!entry.handledAt) {
          entry.handledAt = handledAt;
          entry.handledNote = handledNote?.trim() || null;
        }
        return { id, handledAt: entry.handledAt, alreadyHandled };
      });
      if (results.length > 0) {
        for (const listener of [...handledListeners]) {
          try {
            listener(actorId, results);
          } catch {
            // advisory
          }
        }
      }
      return results;
    },
    replaceEntries: (
      actorId,
      entryIds,
      handledNote,
      replacements,
      at = new Date("2026-01-01T00:00:00Z")
    ) => {
      const targetEntries: InboxEntry[] = [];
      for (const id of entryIds) {
        const entry = entries.find((e) => e.actorId === actorId && e.id === id);
        if (!entry) throw new Error("inbox entry not found");
        targetEntries.push(entry);
      }
      const inserted: InboxEntry[] = [];
      for (const input of replacements) {
        validateInboxPayload(input.payload);
        const id = input.id ?? `entry-${entries.length + inserted.length + 1}`;
        if (entries.some((existing) => existing.id === id)) continue;
        inserted.push({
          id,
          actorId: input.actorId,
          source: input.source,
          deliveredAt: input.deliveredAt ?? new Date("2026-01-01T00:00:00Z"),
          seenAt: null,
          handledAt: null,
          handledNote: null,
          payload: input.payload,
        });
      }
      const handled = targetEntries.map((entry) => {
        const alreadyHandled = entry.handledAt !== null;
        if (!entry.handledAt) {
          entry.handledAt = at;
          entry.handledNote = handledNote.trim() || null;
        }
        return { id: entry.id, handledAt: entry.handledAt, alreadyHandled };
      });
      entries.push(...inserted);
      if (handled.length > 0) {
        for (const listener of [...handledListeners]) {
          try {
            listener(actorId, handled);
          } catch {
            // advisory
          }
        }
      }
      if (inserted.length > 0) {
        for (const listener of [...listeners]) {
          try {
            listener(inserted);
          } catch {
            // advisory
          }
        }
      }
      return { handled, replacements: inserted };
    },
  };
}

/** A provider whose runs block until released — for concurrency assertions. */
function deferredProvider() {
  const gates: Array<(r: RunResult) => void> = [];
  const provider: CodingProvider = {
    name: "deferred",
    providerName: "deferred",
    run: () =>
      new Promise<RunResult>((resolve) => {
        gates.push(resolve);
      }),
  };
  return {
    provider,
    pending: () => gates.length,
    releaseAll: () => {
      for (const g of gates.splice(0)) g({ success: true, output: "", exitCode: 0 });
    },
  };
}

const defaultTestSecretsDir = mkdtempSync(join(tmpdir(), "rusa-actor-mesh-test-secrets-"));
writeFileSync(join(defaultTestSecretsDir, "gemini-api-key"), "test-gemini-key");
writeFileSync(join(defaultTestSecretsDir, "mistral-api-key"), "test-mistral-key");

afterAll(() => {
  rmSync(defaultTestSecretsDir, { recursive: true, force: true });
});

type TestActors = InMemoryActorRepository | SqliteActorRepository;

/** Each test mesh's actor registry, for helpers handed only the mesh. */
const meshRegistries = new WeakMap<ActorMesh, TestActors>();

/**
 * The writes a mesh makes itself (#1289), applied to the stores a test over
 * the in-memory inbox reads. Head closure is decided over `closure`, the way
 * the production writer decides it. Tests of the write path itself use the
 * production writer over a durable inbox.
 */
function memoryMeshWriter(
  inbox: InboxRepository,
  actors: TestActors,
  closure: ObligationRepository | undefined,
  stores: Omit<GrantWriteRepos, "actors"> = {
    grants: new InMemoryCapabilityGrantStore(),
    experiments: new InMemoryExperimentEnrollmentStore(),
  }
): Pick<MeshObligationWriter, "write"> {
  const write = async (op: string, input: unknown): Promise<unknown> => {
    if (isGrantWrite(op)) return runGrantWrite({ actors, ...stores }, op, input);
    switch (op) {
      case "inbox.markSeen": {
        const mark = input as { actorId: string; entryIds: readonly string[] };
        return inbox.markSeen(mark.actorId, mark.entryIds);
      }
      case "inbox.append":
        return inbox.append([...(input as { entries: readonly InboxAppendInput[] }).entries]);
      case "obligations.closureShortfalls":
        if (!closure) throw new Error("this test mesh has no obligations to decide closure on");
        return inboxClosureShortfalls(
          { obligations: closure, actors },
          (input as { closure: HeadClosureQuery }).closure
        );
      default:
        throw new Error(`this test mesh's writer does not make ${op}`);
    }
  };
  return { write } as Pick<MeshObligationWriter, "write">;
}

function setup(
  opts: {
    supportedVoices?: VoiceDefinition[];
    maxConcurrent?: number;
    sharedProvider?: CodingProvider;
    onRetire?: (record: { id: string }) => void;
    onSpawn?: (record: { id: string }) => void;
    onRevive?: (record: { id: string }) => void;
    retireCleanups?: RetireCleanup[];
    isHalted?: ActorMeshOptions["isHalted"];
    isShuttingDown?: () => boolean;
    events?: MeshEventSink;
    recordChat?: (opts: {
      id?: string;
      senderId: string;
      recipientId: string;
      body: string;
      sessionId?: string;
      responsive?: boolean;
      responsiveReason?: string;
    }) => string;
    idgen?: () => string;
    onRunReturned?: ActorMeshOptions["onRunReturned"];
    completedFocusEntryCounts?: ActorMeshOptions["completedFocusEntryCounts"];
    /** Defaults to {@link memoryMeshWriter}. */
    writer?: ActorMeshOptions["writer"];
    /** The obligations the default writer decides head closure over. */
    closure?: ObligationRepository;
    /** Shared with a test's own `writer`, which must make grants over the same store. */
    capabilityGrants?: InMemoryCapabilityGrantStore;
    experimentEnrollments?: InMemoryExperimentEnrollmentStore;
    inboxStore?: InboxRepository;
    isVoiceSessionActive?: ActorMeshOptions["isVoiceSessionActive"];
    voiceSessionTransfer?: ActorMeshOptions["voiceSessionTransfer"];
    listVoiceSessionChat?: ActorMeshOptions["listVoiceSessionChat"];
    onInboxEntriesSeen?: ActorMeshOptions["onInboxEntriesSeen"];
    grantableCapabilities?: ReadonlySet<string>;
    /**
     * Seed the configured actor with the bootstrap administrative grants the
     * way `start.ts` does at boot (#549). Defaults on so these suites keep
     * exercising the configured actor's preserved access; false models a
     * parentless actor that holds no grants.
     */
    seedRootGrants?: boolean;
    validateSpawn?: ActorMeshOptions["validateSpawn"];
    validateModel?: ActorMeshOptions["validateModel"];
    validateContext?: ActorMeshOptions["validateContext"];
    onModelSet?: ActorMeshOptions["onModelSet"];
    onQueued?: ActorMeshOptions["onQueued"];
    createActor?: ActorMeshOptions["createActor"];
    rootId?: string;
    obligations?: ActorMeshOptions["obligations"];
    configuredEventSources?: ActorMeshOptions["configuredEventSources"];
    providerGate?: ActorMeshOptions["providerGate"];
    /** Any scheduler; a test passing a real one must not use the fake-only helpers. */
    scheduledMessages?: ScheduledMessageScheduler;
    actors?: InMemoryActorRepository | SqliteActorRepository;
    withTransaction?: ActorMeshOptions["withTransaction"];
    handleForId?: (id: string) => string;
    voiceTransferLogger?: ActorMeshOptions["voiceTransferLogger"];
    now?: () => string;
    responsiveInterruption?: ShadowResponsiveInterruptionClassifier;
    reactToChatMessage?: ActorMeshOptions["reactToChatMessage"];
    secretsDir?: string;
  } = {}
) {
  const registry = opts.actors ?? new InMemoryActorRepository();
  const providers = new Map<string, CodingProvider>();
  const logs: string[] = [];
  let seq = 0;
  let chatSeq = 0;
  const scheduledMessages = (opts.scheduledMessages ??
    new FakeScheduledMessageScheduler()) as FakeScheduledMessageScheduler;
  const inboxStore = opts.inboxStore ?? createMemoryInboxStore();
  const eventSourceOwners = new InMemoryEventSourceOwnerStore();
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
    log: (m) => logs.push(m),
  });
  const eventManager = new EventManager({
    inboxStore,
    resolver: eventSourceResolver,
    log: (m) => logs.push(m),
  });
  const capabilityGrants = opts.capabilityGrants ?? new InMemoryCapabilityGrantStore();
  const experimentEnrollments =
    opts.experimentEnrollments ?? new InMemoryExperimentEnrollmentStore();
  mesh = new ActorMesh({
    supportedVoices: opts.supportedVoices,
    actors: registry,
    principals: {
      getUser: (id: string) =>
        id === TEST_USER_ID
          ? {
              id,
              kind: "user",
              email: "local@example.test",
              createdAt: "2026-01-01T00:00:00Z",
            }
          : undefined,
    } as PrincipalRepository,
    rootId: opts.rootId ?? "root",
    capabilityGrants,
    experimentEnrollments,
    handleForId: opts.handleForId,
    validateSpawn: opts.validateSpawn,
    validateModel: opts.validateModel,
    validateContext: opts.validateContext,
    onModelSet: opts.onModelSet,
    onQueued: opts.onQueued,
    maxConcurrent: opts.maxConcurrent ?? 4,
    isHalted: opts.isHalted,
    isShuttingDown: opts.isShuttingDown,
    events: opts.events,
    recordChat: opts.recordChat ?? (() => `message-${++chatSeq}`),
    inboxStore,
    completedFocusEntryCounts: opts.completedFocusEntryCounts,
    writer:
      opts.writer ??
      memoryMeshWriter(inboxStore, registry, opts.closure, {
        grants: capabilityGrants,
        experiments: experimentEnrollments,
      }),
    eventSourceOwners,
    eventSourceSubscriptions,
    eventManager,
    isVoiceSessionActive: opts.isVoiceSessionActive,
    voiceSessionTransfer: opts.voiceSessionTransfer,
    listVoiceSessionChat: opts.listVoiceSessionChat,
    obligations: opts.obligations,
    configuredEventSources: opts.configuredEventSources,
    scheduledMessages,
    withTransaction: opts.withTransaction,
    onInboxEntriesSeen: opts.onInboxEntriesSeen,
    grantableCapabilities: new Set([
      ...(opts.grantableCapabilities ?? []),
      ...ADMINISTRATIVE_CAPABILITIES,
    ]),
    secretsDir: opts.secretsDir ?? defaultTestSecretsDir,
    idgen: opts.idgen ?? (() => `t${++seq}`),
    onRunReturned: opts.onRunReturned,
    now: opts.now ?? (() => "2026-01-01T00:00:00Z"),
    onRetire: opts.onRetire,
    onSpawn: opts.onSpawn,
    onRevive: opts.onRevive,
    retireCleanups: opts.retireCleanups,
    providerGate: opts.providerGate,
    voiceTransferLogger: opts.voiceTransferLogger,
    responsiveInterruption: opts.responsiveInterruption,
    reactToChatMessage: opts.reactToChatMessage,
    log: (m) => logs.push(m),
    createActor: (ctx) => {
      if (opts.createActor) return opts.createActor(ctx);
      const sharedProvider = opts.sharedProvider;
      const provider: CodingProvider =
        sharedProvider !== undefined
          ? {
              ...sharedProvider,
              run: async (runOpts) => {
                const ids =
                  opts.inboxStore?.list(ctx.record.id).entries.map((entry) => entry.id) ?? [];
                if (ids.length > 0) mesh.selectInboxEntries(ctx.record.id, ids);
                return sharedProvider.run(runOpts);
              },
            }
          : new FakeProvider(() => {
              const ids =
                opts.inboxStore?.list(ctx.record.id).entries.map((entry) => entry.id) ?? [];
              if (ids.length > 0) mesh.selectInboxEntries(ctx.record.id, ids);
              return {};
            });
      providers.set(ctx.record.id, provider);
      const actor = new Actor({
        id: ctx.record.id,
        cwd: `/tmp/${ctx.record.id}`,
        modelConfig: [{ provider: provider.providerName }],
        resolveProvider: () => provider,
        mcpServers: [],
        loadSessionId: () => ctx.getRecord()?.sessionId,
        saveSessionId: (id) => registry.patch(ctx.record.id, { sessionId: id }),
        buildPrompt: () => {
          const r = ctx.getRecord();
          if (!r) return { prompt: "No active thread record." };
          return {
            prompt: buildWorkerPrompt(r.charter, {
              threadId: r.id,
              parentId: r.parentId ?? "human",
              gitIdentity: resolveMeshGitIdentity(undefined),
            }),
          };
        },
        gate: ctx.gate,
        beforeRun: ctx.beforeRun,
        admitRun: ctx.admitRun,
        lifecycle: ctx.lifecycle,
        onQueuedRunCancelled: ctx.onQueuedRunCancelled,
        onRuntimeStateChanged: ctx.onRuntimeStateChanged,
        debounceMs: DEBOUNCE,
      });
      ctx.lifecycle.add({
        onStart: () => mesh.applyPendingModel(ctx.record.id),
      });
      return actor;
    },
  });

  // Adopt a root so workers can message it.
  const rootProvider = new FakeProvider(() => ({}));
  const rootId = opts.rootId ?? "root";
  const rootLifecycle = mesh.lifecycleFor(rootId);
  rootLifecycle.add({
    onStart: () => mesh.applyPendingModel(rootId),
  });
  providers.set(rootId, rootProvider);
  const root = new Actor({
    id: rootId,
    cwd: `/tmp/${rootId}`,
    modelConfig: [{ provider: rootProvider.providerName }],
    resolveProvider: () => rootProvider,
    mcpServers: [],
    loadSessionId: () => registry.get(rootId)?.sessionId,
    saveSessionId: (id) => registry.patch(rootId, { sessionId: id }),
    buildPrompt: () => ({ prompt: "Work from your inbox." }),
    admitRun: ({ responsive, mode }) =>
      responsive || mode !== "ordinary" || !(opts.isVoiceSessionActive?.(rootId) ?? false),
    lifecycle: rootLifecycle,
    onRuntimeStateChanged: (state) => mesh.actorRuntimeStateChanged(rootId, state),
    debounceMs: DEBOUNCE,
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

  meshRegistries.set(mesh, registry);
  const rawSpawn = mesh.spawn.bind(mesh);
  const testMesh = mesh as unknown as ActorMesh & {
    spawn: (req: Partial<SpawnRequest> & { charter: string; parentId: string | null }) => string;
  };
  testMesh.spawn = (req: Partial<SpawnRequest> & { charter: string; parentId: string | null }) =>
    rawSpawn({
      modelConfig: { provider: "claude", model: "claude-sonnet-4-6" },
      ...req,
    } as SpawnRequest);

  const tick = () => vi.advanceTimersByTimeAsync(DEBOUNCE + 1);
  const fake = (id: string) => providers.get(id) as FakeProvider;
  return {
    registry: registry as InMemoryActorRepository,
    mesh: testMesh,
    rawSpawn,
    providers,
    root,
    logs,
    tick,
    fake,
    scheduledMessages,
    capabilityGrants,
  };
}

/** A grant store in which only `actorId` holds `capability-admin` (#549). */
function capabilityAdminFor(actorId: string): InMemoryCapabilityGrantStore {
  const store = new InMemoryCapabilityGrantStore();
  store.grant({
    actorId,
    capability: CAPABILITY_ADMIN_CAPABILITY,
    grantedBy: "test",
    grantedAt: "2026-01-01T00:00:00Z",
  });
  return store;
}

class FakeScheduledMessageScheduler implements ScheduledMessageScheduler {
  messageDeliveries = new Map<string, ScheduledMessage>();
  scheduleMessageDeliveryImpl?: (message: ScheduledMessage) => void;

  scheduleMessageDelivery(message: ScheduledMessage): void {
    this.scheduleMessageDeliveryImpl?.(message);
    this.messageDeliveries.set(message.id, structuredClone(message));
  }
  cancelMessageDelivery(id: string): void {
    this.messageDeliveries.delete(id);
  }
  listMessageDeliveries(): ScheduledMessage[] {
    return [...this.messageDeliveries.values()].map((message) => structuredClone(message));
  }
  listKnownMessageDeliveries(): ScheduledMessage[] {
    return this.listMessageDeliveries();
  }
  readMessageDelivery(id: string): ScheduledMessage | null {
    const message = this.messageDeliveries.get(id);
    return message ? structuredClone(message) : null;
  }
  listForRecipient(actorId: string): ScheduledMessage[] {
    return this.listMessageDeliveries().filter((message) => message.toId === actorId);
  }
  fire(id: string): ScheduledMessage {
    const message = this.messageDeliveries.get(id);
    if (!message) throw new Error(`scheduled message not found: ${id}`);
    this.messageDeliveries.delete(id);
    return structuredClone(message);
  }
}

const payload = (type: string, merged?: boolean): InboxPayload =>
  ({ type, ...(merged !== undefined ? { merged } : {}) }) as unknown as InboxPayload;

/** What a characterization varies about one canonical-payload delivery. */
interface CanonicalEventOptions {
  payload: InboxPayload;
  priority?: "responsive" | "normal";
  dedupeKey?: string;
  deliveredAt?: Date;
  directedTarget?: string | null;
  stampedAuthor?: { actorId: string; instanceId: string } | null;
  instanceId?: string;
}

/**
 * The production ingress, in the shape these characterizations need (#393).
 *
 * `deliverExternalEvent` is the entry every host caller takes, and its timer
 * arm is the already-canonical-payload ingress — so a test that prepares its
 * own {@link InboxPayload} reaches routing, source canonicalization, author
 * suppression, durable append and recipient ordering exactly as production
 * reaches them, without re-deriving GitHub wire shapes here.
 *
 * `priority` passes through as given. An unstated raw priority is ordinary
 * work on both sides of the ingress — the persisted row and the wake read the
 * same explicit `"responsive"` and nothing else (#477) — so a characterization
 * that wants responsive scheduling says so, and every other one leaves the
 * field out exactly as a production caller would.
 */
const deliverCanonicalEvent = (
  mesh: ActorMesh,
  resource: EventResource | string,
  eventSummary: string,
  opts: CanonicalEventOptions
): Promise<DurableEventDelivery> =>
  mesh.deliverExternalEvent({
    sourceType: "timer",
    rawResource: resource,
    rawPayload: opts.payload,
    priority: opts.priority,
    idempotencyKey: opts.dedupeKey,
    receivedAt: opts.deliveredAt,
    directedTarget: opts.directedTarget,
    stampedAuthor: opts.stampedAuthor,
    instanceId: opts.instanceId,
    eventSummary,
  });

describe("ActorMesh", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("applies checkpoint authority to the real owner/ancestor topology", () => {
    const { mesh } = setup();
    const owner = mesh.spawn({ charter: "owner", parentId: "root" });
    const descendant = mesh.spawn({ charter: "descendant", parentId: owner });
    const sibling = mesh.spawn({ charter: "sibling", parentId: "root" });
    const canWrite = (actorId: string) =>
      canManageObligation(actorId, { ownerId: owner }, mesh.isAncestorOf.bind(mesh));

    expect(canWrite(owner)).toBe(true);
    expect(canWrite("root")).toBe(true);
    expect(canWrite(sibling)).toBe(false);
    expect(canWrite(descendant)).toBe(false);
  });

  it.each([
    "google",
    "elevenlabs",
  ] as const)("assigns a configured %s voice through the shared pool", (provider) => {
    const voiceConfig: VoiceDefinition["voiceConfig"] =
      provider === "google"
        ? { schemaVersion: 1, provider, config: { voiceName: "Puck" } }
        : { schemaVersion: 1, provider, config: { voiceId: "synthetic-voice-id-1" } };
    const { mesh, registry } = setup({ supportedVoices: [{ label: "Voice", voiceConfig }] });
    const id = mesh.spawn({ charter: "Speak", parentId: "root" });
    expect(registry.get(id)?.voiceConfig).toEqual(voiceConfig);
  });

  it("randomizes a supported voice for every newly spawned actor", () => {
    const { mesh, registry } = setup();
    const voices = new Set<string>();
    for (let i = 0; i < 25; i++) {
      const id = mesh.spawn({ charter: `worker ${i}`, parentId: "root" });
      const voiceConfig = registry.get(id)?.voiceConfig;
      expect(voiceConfig?.schemaVersion).toBe(1);
      expect(voiceConfig?.provider).toBe("google");
      if (voiceConfig?.provider !== "google") throw new Error("expected Google spawn voice");
      expect(voiceConfig?.config.voiceName).toBeDefined();
      expect(isSupportedVoiceName(voiceConfig?.config.voiceName ?? "")).toBe(true);
      voices.add(voiceConfig?.config.voiceName ?? "");
    }
    // 25 spawns over a 30-voice catalog must not collapse to one voice; the
    // probability of a false failure is astronomically small.
    expect(voices.size).toBeGreaterThan(1);
  });

  it("sequences real actor and external-root transitions on one contiguous revision", async () => {
    const { mesh, root, tick } = setup();
    const externalId = "external";
    const external = new ExternalRootDriver(
      externalId,
      () => "2026-01-01T00:00:00Z",
      (state) => mesh.actorRuntimeStateChanged(externalId, state)
    );
    mesh.adopt(
      {
        id: externalId,
        charter: "external root",
        parentId: "root",
        status: "active",
        createdAt: "2026-01-01T00:00:00Z",
      },
      external
    );
    const before = mesh.runtimeStateSnapshot();
    const deltas: Array<{ actorId: string; revision: number; runState: string }> = [];
    mesh.onRuntimeStateDelta((delta) => deltas.push(delta));

    external.requestRun();
    external.requestRun({ priority: "responsive" });
    root.requestRun();
    await tick();
    const [wake] = external.listWakes();
    if (!wake) throw new Error("external wake not queued");
    external.acknowledge([wake.id]);

    expect(deltas.map(({ revision }) => revision)).toEqual(
      deltas.map((_, index) => before.revision + index + 1)
    );
    expect(
      deltas.filter(({ actorId, runState }) => actorId === externalId && runState === "queued")
    ).toHaveLength(1);
    expect(deltas).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ actorId: "root", runState: "queued" }),
        expect.objectContaining({ actorId: "root", runState: "running" }),
        expect.objectContaining({ actorId: externalId, runState: "idle" }),
      ])
    );
    const after = mesh.runtimeStateSnapshot();
    expect(after.states.get("root")).toBe("idle");
    expect(after.states.get(externalId)).toBe("idle");
  });

  it("passes the provider through the shared rate gate", async () => {
    const registry = new InMemoryActorRepository();
    const selected: string[] = [];
    let gate!: ActorFactoryContext["gate"];
    const mesh = new ActorMesh({
      actors: registry,
      idgen: () => "worker",
      rateLimit: async (fn, provider) => {
        selected.push(provider);
        return fn();
      },
      createActor: (ctx) => {
        gate = ctx.gate;
        return {
          id: ctx.record.id,
          requestRun: () => {},
          markUnkillable: () => {},
          close: () => {},
          preemptForResponsive: () => ({ preempted: false }),
          isRunning: false,
        };
      },
    });

    mesh.spawn({
      charter: "worker",
      parentId: "root",
      modelConfig: { provider: "codex", model: "gpt-5.6-sol" },
    });
    await expect(gate(async () => 42, [{ provider: "codex" }], false).result).resolves.toBe(42);

    expect(selected).toEqual(["codex"]);
  });

  it("skips worker runs while the mesh is halted, and runs once resumed", async () => {
    let halted = true;
    const { mesh, fake, tick } = setup({ isHalted: () => halted });
    const id = mesh.spawn({ charter: "do work", parentId: "root" });
    mesh.sendMessage(id, "begin", "root");
    await tick();
    expect(fake(id).calls).toHaveLength(0); // halted → beforeRun gates the run off

    halted = false;
    mesh.sendMessage(id, "begin again", "root");
    await tick();
    expect(fake(id).calls).toHaveLength(1); // resumed → runs normally
  });

  it("skips worker runs while gracefully shutting down, and replays gated work once cancelled (#1225)", async () => {
    let shuttingDown = true;
    let halted = false;
    const { mesh, fake, tick } = setup({
      isShuttingDown: () => shuttingDown,
      isHalted: () => halted,
    });
    const id = mesh.spawn({ charter: "do work", parentId: "root" });
    mesh.sendMessage(id, "begin", "root");
    await tick();
    expect(fake(id).calls).toHaveLength(0); // draining → beforeRun gates the run off

    // Lifting drain brake while HALT is active starts nothing
    halted = true;
    shuttingDown = false;
    mesh.resumeCancelledRuns();
    mesh.reconcileUnseenInbox();
    await tick();
    expect(fake(id).calls).toHaveLength(0); // halted → still gated off

    // Once HALT also clears, resuming replays the gated work without a new message
    halted = false;
    mesh.resumeCancelledRuns();
    mesh.reconcileUnseenInbox();
    await tick();
    expect(fake(id).calls).toHaveLength(1); // drain cancelled & unhalted → replayed cleanly
  });

  it("halt and graceful-shutdown gate independently (either one alone skips)", async () => {
    let halted = false;
    let shuttingDown = true;
    const { mesh, fake, tick } = setup({
      isHalted: () => halted,
      isShuttingDown: () => shuttingDown,
    });
    const id = mesh.spawn({ charter: "do work", parentId: "root" });
    mesh.sendMessage(id, "begin", "root");
    await tick();
    expect(fake(id).calls).toHaveLength(0); // shuttingDown alone gates it off

    shuttingDown = false;
    halted = true;
    mesh.sendMessage(id, "begin", "root");
    await tick();
    expect(fake(id).calls).toHaveLength(0); // halt alone still gates it off

    halted = false;
    mesh.sendMessage(id, "begin", "root");
    await tick();
    expect(fake(id).calls).toHaveLength(1); // both clear → runs
  });

  it("holdRuns keeps an actor from starting runs until the last release, then dispatches waiting work (#1379)", async () => {
    const { mesh, fake, tick } = setup();
    const id = mesh.spawn({ charter: "do work", parentId: "root" });
    const releaseOuter = mesh.holdRuns(id);
    const releaseInner = mesh.holdRuns(id);
    mesh.sendMessage(id, "begin", "root");
    await tick();
    expect(fake(id).calls).toHaveLength(0); // held → the pre-run gate refuses

    releaseInner();
    releaseInner(); // a second release of the same hold is a no-op
    await tick();
    expect(fake(id).calls).toHaveLength(0); // the outer hold still stands

    releaseOuter();
    await tick();
    expect(fake(id).calls).toHaveLength(1); // the work that waited runs without a new message
  });

  it("holdRuns drops a run that was already queued when the hold began at its launch admission (#1379)", async () => {
    const d = deferredProvider();
    const { mesh, tick } = setup({ maxConcurrent: 1, sharedProvider: d.provider });
    const blocker = mesh.spawn({ charter: "blocker", parentId: "root" });
    const worker = mesh.spawn({ charter: "worker", parentId: "root" });
    mesh.sendMessage(blocker, "hold the slot", "root");
    mesh.sendMessage(worker, "work", "root");
    await tick();
    expect(mesh.queuedThreadIds()).toEqual(new Set([worker]));

    const release = mesh.holdRuns(worker);
    d.releaseAll(); // the slot frees; the queued worker reaches final admission
    await tick();
    expect(mesh.runningThreadIds().has(worker)).toBe(false);
    expect(mesh.queuedThreadIds().has(worker)).toBe(false);
    expect(d.pending()).toBe(0);

    release();
    await tick();
    expect(mesh.runningThreadIds()).toEqual(new Set([worker]));
    d.releaseAll();
    await tick();
  });

  it("hasRunUnderway counts a run whose final admission passed just before a hold (#1379)", async () => {
    let ctx!: ActorFactoryContext;
    let running = false;
    const mesh = new ActorMesh({
      actors: new InMemoryActorRepository(),
      idgen: () => "worker",
      createActor: (factoryContext) => {
        ctx = factoryContext;
        return {
          id: factoryContext.record.id,
          requestRun: () => {},
          markUnkillable: () => {},
          close: () => {},
          preemptForResponsive: () => ({ preempted: false }),
          get isRunning() {
            return running;
          },
        };
      },
    });
    const id = mesh.spawn({
      charter: "worker",
      parentId: "root",
      modelConfig: { provider: "codex", model: "gpt-5.6-sol" },
    });
    expect(mesh.hasRunUnderway(id)).toBe(false);

    // Final admission passes; the actor has not yet flipped to running. That is
    // the window a maintenance hold taken now must still see.
    expect(await ctx.admitRun?.({ responsive: false, mode: "ordinary" })).toBe(true);
    const release = mesh.holdRuns(id);
    expect(mesh.hasRunUnderway(id)).toBe(true);
    // Every admission after the hold is refused.
    expect(await ctx.admitRun?.({ responsive: true, mode: "ordinary" })).toBe(false);

    // The admitted run starts and publishes; it stays underway while running.
    running = true;
    ctx.onRuntimeStateChanged("running");
    expect(mesh.hasRunUnderway(id)).toBe(true);
    running = false;
    ctx.onRuntimeStateChanged("idle");
    expect(mesh.hasRunUnderway(id)).toBe(false);
    release();
  });

  it("holdRuns release wakes nothing when the hold refused no admission (#1379)", async () => {
    let halted = true;
    const { mesh, fake, tick } = setup({ isHalted: () => halted });
    const id = mesh.spawn({ charter: "do work", parentId: "root" });
    // Work left unhandled by another gate (here a halt), on an idle actor.
    mesh.sendMessage(id, "begin", "root");
    await tick();
    halted = false;
    expect(fake(id).calls).toHaveLength(0);

    // A hold that nothing tried to cross releases without dispatching that work.
    mesh.holdRuns(id)();
    await tick();
    expect(fake(id).calls).toHaveLength(0);

    // A hold that refused an admission does dispatch on release.
    const release = mesh.holdRuns(id);
    mesh.sendMessage(id, "more", "root");
    await tick();
    expect(fake(id).calls).toHaveLength(0);
    release();
    await tick();
    expect(fake(id).calls).toHaveLength(1);
  });

  describe("maintenance shutdown composed through the tool entrypoint (#1225)", () => {
    /**
     * The real mesh, brake, drainer and coordinator behind `runShutdownTool`, wired
     * as `start.ts` wires them. Only the provider, process exit and error-chat sink
     * are doubles. `onResumeWork` mirrors `resumeAfterHalt` apart from its
     * `admissionQueue.refresh()`, because this mesh has no admission queue.
     */
    function composedShutdown(opts?: { maxConcurrent?: number }) {
      const graceful = new GracefulShutdown();
      let releaseFirstRun!: () => void;
      const firstRunHeld = new Promise<void>((resolve) => {
        releaseFirstRun = resolve;
      });
      const provider: FakeProvider = new FakeProvider(async () => {
        if (provider.calls.length === 1) await firstRunHeld;
        return {};
      });
      const { mesh, capabilityGrants, tick } = setup({
        ...(opts?.maxConcurrent !== undefined ? { maxConcurrent: opts.maxConcurrent } : {}),
        isShuttingDown: () => graceful.isShuttingDown(),
        sharedProvider: provider,
        inboxStore: createMemoryInboxStore(),
      });
      const active = mesh.spawn({ charter: "already running", parentId: "root" });
      const idle = mesh.spawn({ charter: "has pending work", parentId: "root" });
      capabilityGrants.grant({
        actorId: active,
        capability: UPDATE_MCP_NAME,
        grantedBy: "test",
        grantedAt: "2026-01-01T00:00:00Z",
      });

      const notices: string[] = [];
      const exits: Array<{ code: number; activeRuns: string[] }> = [];
      const maintenanceShutdown = new MaintenanceShutdownCoordinator({
        drain: new MeshDrainer(
          graceful,
          () => mesh.runningThreadIds(),
          "",
          500,
          () => {
            mesh.cancelQueuedRuns();
          }
        ),
        notify: {
          notify: async (text) => {
            notices.push(text);
          },
        },
        exit: (code) => {
          exits.push({ code, activeRuns: [...mesh.runningThreadIds()] });
        },
        onResumeWork: () => {
          mesh.resumeCancelledRuns();
          mesh.reconcileUnseenInbox();
        },
      });
      const toolDeps: UpdateToolDeps = {
        plan: { branch: "master", drainTimeoutMs: 1000 },
        deps: {} as UpdateToolDeps["deps"],
        hasCapability: (actorId, capability) => mesh.hasActiveCapability(actorId, capability),
        maintenanceShutdown,
      };
      const runsOf = (id: string) =>
        provider.calls.filter((call) => call.cwd === `/tmp/${id}`).length;

      return {
        mesh,
        tick,
        graceful,
        active,
        idle,
        notices,
        exits,
        toolDeps,
        maintenanceShutdown,
        releaseFirstRun,
        runsOf,
      };
    }

    /** Longer than the drainer's poll interval, shorter than the requested timeout. */
    const pastDrainPoll = () => vi.advanceTimersByTimeAsync(2_000);
    const TIMEOUT_SECONDS = 60;

    it("finishes the active run with pending work gated, then exits", async () => {
      const h = composedShutdown();
      h.mesh.sendMessage(h.active, "begin", "root");
      await h.tick();
      expect(h.runsOf(h.active)).toBe(1);

      // The caller is the actor whose run is in flight, as it is for a real tool call.
      const outcome = await runShutdownTool(h.toolDeps, h.active, {
        reason: "config restart",
        timeoutSeconds: TIMEOUT_SECONDS,
      });
      expect(outcome.ok).toBe(true);
      expect(h.graceful.isShuttingDown()).toBe(true);
      expect(h.notices).toHaveLength(1);
      expect(h.notices[0]).toContain("Graceful shutdown requested: config restart");

      h.mesh.sendMessage(h.idle, "pending work", "root");
      h.mesh.sendMessage(h.active, "follow-up", "root");
      await h.tick();
      await pastDrainPoll();
      expect(h.runsOf(h.idle)).toBe(0);
      expect(h.runsOf(h.active)).toBe(1);
      expect(h.mesh.runningThreadIds().has(h.active)).toBe(true);
      expect(h.exits).toEqual([]);

      h.releaseFirstRun();
      await pastDrainPoll();
      expect(h.exits).toEqual([{ code: 0, activeRuns: [] }]);
      expect(h.runsOf(h.idle)).toBe(0);
      expect(h.runsOf(h.active)).toBe(1);
      expect(h.maintenanceShutdown.isPending()).toBe(false);
    });

    it("replays gated work on cancel without a new message, and never exits", async () => {
      const h = composedShutdown();
      h.mesh.sendMessage(h.active, "begin", "root");
      await h.tick();

      const outcome = await runShutdownTool(h.toolDeps, h.active, {
        reason: "config restart",
        timeoutSeconds: TIMEOUT_SECONDS,
      });
      expect(outcome.ok).toBe(true);
      h.mesh.sendMessage(h.idle, "pending work", "root");
      await h.tick();
      await pastDrainPoll();
      expect(h.runsOf(h.idle)).toBe(0);

      const cancelled = runCancelShutdownTool(h.toolDeps, h.active, "changed my mind");
      expect(cancelled.ok).toBe(true);
      expect(h.graceful.isShuttingDown()).toBe(false);
      expect(h.notices.at(-1)).toContain("cancelled by operator: changed my mind");

      await h.tick();
      expect(h.runsOf(h.idle)).toBe(1);
      expect(h.mesh.runningThreadIds().has(h.active)).toBe(true);

      // The abandoned watcher must not commit once the mesh quiesces or the timeout passes.
      h.releaseFirstRun();
      await vi.advanceTimersByTimeAsync(TIMEOUT_SECONDS * 1000 + 1_000);
      expect(h.exits).toEqual([]);
      expect(h.maintenanceShutdown.isPending()).toBe(false);
    });

    it("cancels queued runs at once on shutdown request, blocks resume while shutting down, and waits only on executing runs (#1396)", async () => {
      const h = composedShutdown({ maxConcurrent: 1 });
      h.mesh.sendMessage(h.active, "start first", "root");
      await h.tick();
      expect(h.mesh.runningThreadIds()).toEqual(new Set([h.active]));

      h.mesh.sendMessage(h.idle, "wait in queue", "root");
      await h.tick();
      expect(h.mesh.queuedThreadIds()).toEqual(new Set([h.idle]));
      expect(h.runsOf(h.idle)).toBe(0);

      const outcome = await runShutdownTool(h.toolDeps, h.active, {
        reason: "test shutdown",
        timeoutSeconds: TIMEOUT_SECONDS,
      });
      expect(outcome.ok).toBe(true);
      await h.tick();
      expect(h.mesh.queuedThreadIds().size).toBe(0);
      expect(h.mesh.runningThreadIds()).toEqual(new Set([h.active]));
      expect(h.mesh.resumeCancelledRuns()).toEqual([]);

      await pastDrainPoll();
      expect(h.runsOf(h.idle)).toBe(0);
      expect(h.exits).toEqual([]);

      h.releaseFirstRun();
      await pastDrainPoll();
      expect(h.exits).toEqual([{ code: 0, activeRuns: [] }]);
      expect(h.runsOf(h.active)).toBe(1);
      expect(h.runsOf(h.idle)).toBe(0);
    });

    it("replays cancelled queued starts when maintenance shutdown is cancelled (#1396)", async () => {
      const h = composedShutdown({ maxConcurrent: 1 });
      h.mesh.sendMessage(h.active, "start first", "root");
      await h.tick();
      h.mesh.sendMessage(h.idle, "wait in queue", "root");
      await h.tick();
      expect(h.mesh.queuedThreadIds()).toEqual(new Set([h.idle]));

      const outcome = await runShutdownTool(h.toolDeps, h.active, {
        reason: "dry-run shutdown",
        timeoutSeconds: TIMEOUT_SECONDS,
      });
      expect(outcome.ok).toBe(true);
      await h.tick();
      expect(h.mesh.queuedThreadIds().size).toBe(0);
      expect(h.mesh.resumeCancelledRuns()).toEqual([]);

      h.releaseFirstRun();
      await h.tick();
      expect(h.runsOf(h.idle)).toBe(0);

      const cancelled = runCancelShutdownTool(h.toolDeps, h.active, "abort dry run");
      expect(cancelled.ok).toBe(true);
      await h.tick();
      expect(h.runsOf(h.idle)).toBe(1);
      expect(h.exits).toEqual([]);
    });

    it("preflight admitRun does not count a queued remote actor as running, while final admitRun does (#1396)", () => {
      let capturedCtx: ActorFactoryContext | undefined;
      const mesh = new ActorMesh({
        actors: new InMemoryActorRepository(),
        idgen: () => "remote-worker",
        createActor: (ctx) => {
          capturedCtx = ctx;
          return {
            id: ctx.record.id,
            isRunning: false,
            isQueued: true,
            requestRun: () => {},
            markUnkillable: () => {},
            close: () => {},
            preemptForResponsive: () => ({ preempted: false }),
          };
        },
      });
      const id = mesh.spawn({
        charter: "remote worker",
        parentId: "root",
        modelConfig: { provider: "codex", model: "gpt-5.6-sol" },
      });
      mesh.sendMessage(id, "queued work", "root");
      expect(capturedCtx).toBeDefined();

      // Pre-queue host-authority preflight (ActorHandle before ctx.gate) must not mark as running.
      expect(
        capturedCtx?.admitRun?.({ responsive: false, mode: "ordinary", preflight: true })
      ).toBe(true);
      expect(mesh.runningThreadIds().has(id)).toBe(false);

      // Final post-gate admission marks the actor as crossing into execution until state publishes.
      expect(capturedCtx?.admitRun?.({ responsive: false, mode: "ordinary" })).toBe(true);
      expect(mesh.runningThreadIds().has(id)).toBe(true);

      capturedCtx?.onRuntimeStateChanged?.("idle");
      expect(mesh.runningThreadIds().has(id)).toBe(false);
    });

    it("replays a run refused by admitRun during shutdown when shutdown is cancelled (#1396)", () => {
      let capturedCtx: ActorFactoryContext | undefined;
      let requestRunCalls = 0;
      const shutdown = new GracefulShutdown();
      const mesh = new ActorMesh({
        actors: new InMemoryActorRepository(),
        idgen: () => "late-worker",
        isShuttingDown: () => shutdown.isShuttingDown(),
        createActor: (ctx) => {
          capturedCtx = ctx;
          return {
            id: ctx.record.id,
            isRunning: false,
            isQueued: false,
            requestRun: () => {
              requestRunCalls += 1;
            },
            markUnkillable: () => {},
            close: () => {},
            preemptForResponsive: () => ({ preempted: false }),
          };
        },
      });
      const id = mesh.spawn({
        charter: "gate-to-queue worker",
        parentId: "root",
        modelConfig: { provider: "codex", model: "gpt-5.6-sol" },
      });
      mesh.sendMessage(id, "arrived before engage", "root");
      const callsBeforeShutdown = requestRunCalls;

      shutdown.request("maintenance");
      expect(capturedCtx?.admitRun?.({ responsive: false, mode: "ordinary" })).toBe(false);
      expect(mesh.resumeCancelledRuns()).toEqual([]);

      shutdown.cancel();
      expect(mesh.resumeCancelledRuns()).toEqual([id]);
      expect(requestRunCalls).toBe(callsBeforeShutdown + 1);
    });
  });

  it("spawns a worker and records it, but does NOT wake it (spawn ≠ message)", async () => {
    const { mesh, registry, fake, tick } = setup();
    const id = mesh.spawn({
      charter: "implement X",
      parentId: "root",
      context: { type: "portable", mode: "tail" },
    });
    expect(id).toBe("t1");
    const rec = registry.get("t1");
    expect(rec?.status).toBe("active");
    expect(rec?.charter).toBe("implement X");
    expect(rec?.parentId).toBe("root");
    expect(rec?.context).toEqual({
      type: "portable",
      mode: "tail",
    });

    expect(() =>
      mesh.spawn({
        charter: "implement X",
        parentId: "root",
        context: { type: "portable", mode: "ledger" },
      })
    ).toThrow(/portable ledger mode has been retired; use 'brief' or 'tail' mode instead/);

    // Spawning is not an implicit message: the child is born idle with an empty
    // inbox and does not run until something messages it.
    await tick();
    expect(fake("t1").calls).toHaveLength(0); // no phantom wake on spawn

    // A message is what puts it to work.
    mesh.sendMessage("t1", "begin", "root");
    await tick();
    expect(fake("t1").calls).toHaveLength(1);

    // Spawning granted the parent a (role-less) handle to the child; the child's
    // own charter is the label.
    expect(registry.get("root")?.handles).toEqual([{ id: "t1" }]);
  });

  it("resumes an existing conversation when spawned with conversationId", async () => {
    const { mesh, registry, fake, tick } = setup();
    const id = mesh.spawn({
      charter: "continue prior work",
      parentId: "root",
      conversationId: "agy-conv-123",
    });
    // The seed lands on the record, so loadSessionId returns it.
    expect(registry.get(id)?.sessionId).toBe("agy-conv-123");
    mesh.sendMessage(id, "carry on", "root");
    await tick();
    // The first run resumes that conversation rather than creating a fresh one.
    expect(fake(id).calls[0]?.session?.id).toBe("agy-conv-123");
  });

  it("starts a fresh session when spawned without conversationId", async () => {
    const { mesh, registry, fake, tick } = setup();
    const id = mesh.spawn({ charter: "fresh work", parentId: "root" });
    expect(registry.get(id)?.sessionId).toBeUndefined();
    mesh.sendMessage(id, "begin", "root");
    await tick();
    expect(fake(id).calls[0]?.session?.id).toBeUndefined(); // created, not resumed
  });

  it("rehydrates an active record into a live, reachable actor without waking it", async () => {
    const { mesh, registry, fake, tick } = setup();
    // A worker the registry persisted across a 'restart' — record present, not live.
    registry.upsert({
      id: "t1",
      charter: "resumed work",
      parentId: "root",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });
    expect(mesh.get("t1")).toBeUndefined();

    mesh.rehydrateAll();
    expect(mesh.get("t1")).toBeDefined(); // now live

    // Rehydration alone does not run it — its inbox is empty (no phantom wake).
    await tick();
    expect(fake("t1").calls).toHaveLength(0);

    // But it is reachable: a message wakes it and it resumes normally.
    mesh.sendMessage("t1", "carry on", "root");
    await tick();
    expect(fake("t1").calls).toHaveLength(1);
  });

  it("isolates rehydration failures so one throwing thread does not block other threads", () => {
    const registry = new InMemoryActorRepository();
    registry.upsert({
      id: "t1",
      charter: "bad worker",
      parentId: "root",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });
    registry.upsert({
      id: "t2",
      charter: "good worker",
      parentId: "root",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });

    const logs: string[] = [];
    const mesh = new ActorMesh({
      actors: registry,
      idgen: () => "t3",
      now: () => "2026-01-01T00:00:00Z",
      log: (m) => logs.push(m),
      createActor: (ctx) => {
        if (ctx.record.id === "t1") {
          throw new Error("unresolvable provider mock error");
        }
        const provider = new FakeProvider();
        return new Actor({
          id: ctx.record.id,
          cwd: `/tmp/${ctx.record.id}`,
          modelConfig: [{ provider: provider.providerName }],
          resolveProvider: () => provider,
          mcpServers: [],
          loadSessionId: () => undefined,
          saveSessionId: () => {},
          buildPrompt: () => ({ prompt: "Read inbox" }),
          lifecycle: ctx.lifecycle,
        });
      },
    });

    mesh.rehydrateAll();

    expect(mesh.get("t1")).toBeUndefined(); // failed to rehydrate
    expect(mesh.get("t2")).toBeDefined(); // successfully rehydrated

    // Verify it logged the failure
    expect(
      logs.some((l) =>
        l.includes("rehydrate(t1) failed, skipping: unresolvable provider mock error")
      )
    ).toBe(true);
  });

  it("rehydration skips retired records and the already-live root", () => {
    const { mesh, registry } = setup();
    registry.upsert({
      id: "dead",
      charter: "done",
      parentId: "root",
      status: "retired",
      createdAt: "2026-01-01T00:00:00Z",
    });

    mesh.rehydrateAll();
    expect(mesh.get("dead")).toBeUndefined(); // retired stays dead
    expect(mesh.get("root")).toBeDefined(); // root untouched (was already live)
  });

  it("reads, boots past and revives a stored retired ledger row without refusing it (#1266)", () => {
    const db = new Database(":memory:");
    runMigrations(db);
    db.pragma("foreign_keys = ON");
    const actorRepo = new SqliteActorRepository(db);
    actorRepo.upsert({
      id: "root",
      charter: "Root",
      parentId: null,
      modelConfig: [{ provider: "claude", model: "claude-sonnet-5" }],
      context: { type: "native" },
      status: "active",
      createdAt: "2026-09-03T13:00:00.000Z",
    });
    // Written as raw SQL: the row predates the retirement, so no supported
    // write path can produce it any more.
    db.prepare(`
      INSERT INTO actors (id, charter, parent_id, retired_at, execution_config, context_config, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      "retired-ledger-worker",
      "archived worker from ledger era",
      "root",
      "2026-01-02T00:00:00.000Z",
      JSON.stringify({ schemaVersion: 1, unsandboxed: false }),
      JSON.stringify({
        schemaVersion: 1,
        type: "portable",
        mode: "ledger",
        compactionModel: "claude-test-model",
      }),
      "2026-01-01T00:00:00.000Z"
    );
    const storedContext = {
      type: "portable",
      mode: "ledger",
      compactionModel: "claude-test-model",
    };

    const { mesh } = setup({ actors: actorRepo });
    // Boot: rehydrateAll skips the retired row instead of refusing it.
    expect(() => mesh.rehydrateAll()).not.toThrow();
    expect(mesh.get("retired-ledger-worker")).toBeUndefined();
    expect(mesh.get("root")).toBeDefined();

    // List and view reads keep the stored shape.
    const listed = mesh.actors.list().find((r) => r.id === "retired-ledger-worker");
    expect(listed?.status).toBe("retired");
    expect(listed?.context).toEqual(storedContext);
    expect(mesh.actors.get("retired-ledger-worker")?.context).toEqual(storedContext);

    // Revive does not check context: the actor comes back live, unchanged, and
    // is refused at its first prompt build (covered in start.test.ts).
    mesh.reviveThread("retired-ledger-worker");
    expect(mesh.get("retired-ledger-worker")).toBeDefined();
    expect(actorRepo.get("retired-ledger-worker")?.status).toBe("active");
    expect(actorRepo.get("retired-ledger-worker")?.context).toEqual(storedContext);

    db.close();
  });

  it("rehydrate is idempotent — a second call doesn't replace a live actor", () => {
    const { mesh, registry } = setup();
    registry.upsert({
      id: "t1",
      charter: "work",
      parentId: "root",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });
    mesh.rehydrateAll();
    const first = mesh.get("t1");
    mesh.rehydrateAll();
    expect(mesh.get("t1")).toBe(first); // same instance, not rebuilt
  });

  it("rehydrates a seeded session so the first run resumes that conversation", async () => {
    const { mesh, registry, fake, tick } = setup();
    registry.upsert({
      id: "t1",
      charter: "the elder",
      parentId: "root",
      sessionId: "agy-conv-xyz",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });
    mesh.rehydrateAll();
    mesh.sendMessage("t1", "what did we decide?", "root");
    await tick();
    expect(fake("t1").calls[0]?.session?.id).toBe("agy-conv-xyz"); // resumed, not fresh
  });

  it("boot reconciliation nudges each live actor with unhandled inbox entries once", async () => {
    const inboxStore = {
      actorsWithUnhandled: () => [
        { actorId: "t1", priority: "responsive" as const },
        { actorId: "not-live", priority: "normal" as const },
      ],
      actorsWithUnseen: () => [
        { actorId: "t1", priority: "responsive" as const },
        { actorId: "not-live", priority: "normal" as const },
      ],
      countUnhandled: (actorId: string) => (actorId === "t1" ? 1 : 0),
      list: () => ({ entries: [], unhandledCount: 0, nextCursor: null }),
      unseenEntryIds: () => [],
      markSeen: () => [],
      // Partial fake: it never notifies, so the only wake here is whatever the
      // mesh path under test sends itself.
      onItemsAppended: () => () => {},
      onItemsHandled: () => () => {},
    } as unknown as InboxRepository;
    const { mesh, registry, fake, logs } = setup({ inboxStore });
    registry.upsert({
      id: "t1",
      charter: "resumed work",
      parentId: "root",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });
    mesh.rehydrateAll();
    mesh.reconcileInbox();
    await vi.advanceTimersByTimeAsync(0);

    expect(fake("t1").calls).toHaveLength(1);
    expect(fake("t1").calls[0]?.prompt).toContain("Work from your inbox");
    expect(logs).toContain("dispatch(not-live) refused — no live actor");
  });

  it("rebuilds the unified admission list from unhandled inbox work after a leader restart (#672)", async () => {
    const inboxStore = createMemoryInboxStore();
    inboxStore.append([
      { actorId: "t1", source: "mesh:root", payload: payload("mesh.message") },
      { actorId: "t2", source: "mesh:root", payload: payload("mesh.message") },
    ]);
    const actors = new InMemoryActorRepository();
    for (const id of ["t1", "t2"]) {
      actors.upsert({
        id,
        charter: "resumed work",
        parentId: "root",
        status: "active",
        createdAt: "2026-01-01T00:00:00Z",
      });
    }
    const leader = (lane: ProviderPacer) => {
      const queue = new UnifiedAdmissionQueue<RawProviderModelConfig>();
      const harness = setup({
        inboxStore,
        actors,
        providerGate: (fn, candidates, request) =>
          queue.enqueue(
            fn,
            candidates.map((config) => ({ config, lane: config.provider, pacer: lane })),
            {
              responsive: request.responsive,
              threadId: request.threadId,
              enqueueNormal: request.enqueueNormal,
            }
          ),
      });
      harness.mesh.rehydrateAll();
      harness.mesh.reconcileInbox();
      return { ...harness, queue };
    };

    // The first leader accepts both actors into its list, then dies before
    // its lane opens: the list, and nothing else, is lost.
    const closed = new ProviderPacer(0);
    closed.deferUntil(Date.now() + 24 * 60 * 60_000);
    const first = leader(closed);
    await vi.advanceTimersByTimeAsync(DEBOUNCE);
    expect(first.queue.snapshot().map((entry) => entry.threadId)).toEqual(["t1", "t2"]);
    first.mesh.shutdownAll();

    // A replacement leader has only the durable inbox to go on.
    const second = leader(new ProviderPacer(0));
    await vi.advanceTimersByTimeAsync(DEBOUNCE);
    expect(second.fake("t1").calls).toHaveLength(1);
    expect(second.fake("t2").calls).toHaveLength(1);
    expect(first.fake("t1").calls).toHaveLength(0);
    expect(first.fake("t2").calls).toHaveLength(0);
    expect(second.queue.snapshot()).toEqual([]);
  });

  it("wakes a recipient from the durable append alone, with no nudge from the appender", async () => {
    const inboxStore = createMemoryInboxStore();
    const { mesh, fake, tick } = setup({ inboxStore });
    const id = mesh.spawn({ charter: "durable work", parentId: "root" });
    await tick();
    expect(fake(id).calls).toHaveLength(0); // spawn is not a message

    // The row is committed straight to the store with no mesh call after it,
    // which is what an appending path that forgot to nudge looks like from
    // here. Scheduling has to follow from the commit, not from the caller
    // remembering (#388).
    inboxStore.append([{ actorId: id, source: "mesh:root", payload: payload("mesh.message") }]);
    await tick();

    expect(fake(id).calls).toHaveLength(1);
    expect(fake(id).calls[0]?.prompt).toContain("Work from your inbox");
  });

  it("pokes a recipient once per append, and not at all for rows it did not insert", async () => {
    const inboxStore = createMemoryInboxStore();
    const { logs, tick } = setup({ inboxStore });
    // A recipient with no live actor makes every poke individually visible in
    // the journal, which is what counting them one per actor per batch needs.
    const pokes = (): number =>
      logs.filter((line) => line === "dispatch(absent) refused — no live actor").length;

    inboxStore.append([
      { id: "e1", actorId: "absent", source: "mesh:a", payload: payload("mesh.message") },
      { id: "e2", actorId: "absent", source: "mesh:b", payload: payload("mesh.message") },
      { id: "e3", actorId: "absent", source: "mesh:c", payload: payload("mesh.message") },
    ]);
    await tick();
    expect(pokes()).toBe(1);

    // Redelivering known ids inserts nothing, so it is not work arriving and
    // must wake nobody — the store reports only rows it actually committed.
    inboxStore.append([
      { id: "e1", actorId: "absent", source: "mesh:a", payload: payload("mesh.message") },
    ]);
    await tick();
    expect(pokes()).toBe(1);
  });

  it("leaves a wake the appending path already sent alone, rather than sending a second", async () => {
    const inboxStore = createMemoryInboxStore();
    const { mesh, fake, logs, tick } = setup({ inboxStore });
    const pokes = (): number =>
      logs.filter((line) => line === "dispatch(absent) refused — no live actor").length;

    // The shape every appending path in the mesh has: commit, then wake the
    // recipient itself. The debt the commit created is settled by that wake,
    // so the seam has nothing left to pay.
    inboxStore.append([{ actorId: "absent", source: "mesh:a", payload: payload("mesh.message") }]);
    mesh.dispatch("absent");
    await tick();
    expect(pokes()).toBe(1);

    // The same rule seen from a live actor: one delivery is one run, not the
    // run the caller admitted plus a second the seam cancels it for.
    const worker = mesh.spawn({ charter: "worker", parentId: "root" });
    mesh.sendMessage(worker, "one message", "root");
    await tick();
    expect(fake(worker).calls).toHaveLength(1);
  });

  it("settles a root-alias append debt when the appender wakes the concrete root", async () => {
    const inboxStore = createMemoryInboxStore();
    const rootId = "root-3f1a";
    const { mesh, logs, tick } = setup({ inboxStore, rootId });
    const pokes = (): number =>
      logs.filter((line) => line === `dispatch(${rootId}) is a no-op — no durable work`).length;

    // The legacy alias and concrete id share one debt even though the current
    // production writers normalize before appending. This only characterizes
    // the seam's suppression key; the inbox's durable lookup remains concrete.
    inboxStore.append([{ actorId: "root", source: "mesh:a", payload: payload("mesh.message") }]);
    mesh.dispatch(rootId);
    await tick();

    expect(pokes()).toBe(1);
  });

  it("unsubscribes durable-append scheduling when a mesh is shut down", async () => {
    const inboxStore = createMemoryInboxStore();
    const first = setup({ inboxStore });
    first.mesh.shutdownAll();
    const second = setup({ inboxStore });
    const worker = second.mesh.spawn({ charter: "replacement worker", parentId: "root" });

    inboxStore.append([{ actorId: worker, source: "mesh:root", payload: payload("mesh.message") }]);
    await second.tick();

    expect(second.fake(worker).calls).toHaveLength(1);
    expect(first.logs).not.toContain(`dispatch(${worker}) refused — no live actor`);
  });

  it("re-derives a remote reattach dispatch from the durable inbox (#568)", async () => {
    const inboxStore = createMemoryInboxStore();
    const { mesh, logs } = setup({ inboxStore });
    const id = mesh.spawn({ charter: "remote", parentId: "root" });

    // Nothing unhandled: the reattach dispatch is advisory and finds no work,
    // so an idle follower is not woken at all.
    expect(await mesh.dispatch(id)).toBe(false);
    expect(logs).toContain(`dispatch(${id}) is a no-op — no durable work`);

    inboxStore.append([{ actorId: id, source: "mesh:root", payload: payload("mesh.message") }]);
    expect(await mesh.dispatch(id)).toBe(true);

    // A responsive item the follower never observed (delivered during a
    // transport gap) is what makes the reattach dispatch responsive. The caller
    // still says nothing about priority; the durable entry does.
    const [urgent] = inboxStore.append([
      {
        actorId: id,
        source: "mesh:root",
        payload: { ...payload("mesh.message"), priority: "responsive" },
      },
    ]);
    expect(await mesh.dispatch(id)).toBe(true);

    inboxStore.markHandled(id, [urgent.id]);
    inboxStore.markHandled(
      id,
      inboxStore.entries.filter((e) => e.actorId === id && e.handledAt === null).map((e) => e.id)
    );
    expect(await mesh.dispatch(id)).toBe(false);
  });

  it("warns when constructed without durable inbox storage", () => {
    const logs: string[] = [];
    new ActorMesh({
      actors: new InMemoryActorRepository(),
      log: (message) => logs.push(message),
      createActor: () => ({}) as unknown as Actor,
    });

    expect(logs).toContain(
      "ActorMesh constructed without an inboxStore; dispatch is disabled until durable inbox storage is wired"
    );
  });

  it("coalesces inbox changes during a run into one dirty follow-up", async () => {
    const d = deferredProvider();
    const { mesh, tick } = setup({ sharedProvider: d.provider });
    const id = mesh.spawn({ charter: "do work", parentId: "root" });

    mesh.sendMessage(id, "first", "root");
    await tick();
    expect(d.pending()).toBe(1);

    mesh.sendMessage(id, "second", "root");

    d.releaseAll();
    await tick();

    expect(d.pending()).toBe(1);

    d.releaseAll();
    await tick();
  });

  it("runs spawn validation before allocating an id or durable record", () => {
    let idAllocations = 0;
    const { mesh, registry } = setup({
      idgen: () => {
        idAllocations += 1;
        return "should-not-exist";
      },
      validateSpawn: () => {
        throw new Error("locally rejected model pin");
      },
    });

    expect(() =>
      mesh.spawn({
        charter: "must not spawn",
        parentId: "root",
        modelConfig: { provider: "codex", model: "bad" },
      })
    ).toThrow("locally rejected model pin");
    expect(idAllocations).toBe(0);
    expect(registry.list().map((record) => record.id)).toEqual(["root"]);
  });

  // NOTE(MEK-Org/rusa#169): "refuses spawn when provider/model is missing or
  // whitespace" used to live here, back when ActorMesh.spawn itself parsed
  // scalar provider/model fields. That validation now lives in
  // validateModelConfigPool ("rejects an entry missing a provider", in
  // src/providers/model-config.test.ts) — ActorMesh no longer inspects
  // modelConfig entries unless a validateSpawn hook is wired in, so there is
  // nothing left here for those two tests to exercise. Removed rather than
  // rewritten.

  it("records modelConfig pool on thread record and event", () => {
    const events: MeshEventInput[] = [];
    const { rawSpawn, registry } = setup({
      events: (e) => events.push(e),
    });
    const id = rawSpawn({
      charter: "custom worker",
      parentId: "root",
      modelConfig: { provider: "antigravity", model: "Gemini 3.7 Flash", effort: "high" },
    });
    const record = registry.get(id);
    expect(record?.modelConfig).toEqual([
      { provider: "antigravity", model: "Gemini 3.7 Flash", effort: "high" },
    ]);
    const spawnEvent = events.find((e) => e.kind === "actor_spawned" && e.actorId === id);
    expect(spawnEvent).toBeDefined();
    expect(spawnEvent?.body).toBe("modelConfig=antigravity:Gemini 3.7 Flash @ high");
  });

  it("refuses an unresolved model class reference when no validateSpawn hook is wired in", () => {
    // Without config there is nothing to resolve a class name against, so the
    // config-free fallback must reject the reference rather than treat it as a
    // tuple with a missing provider.
    const { rawSpawn } = setup();
    expect(() =>
      rawSpawn({
        charter: "custom worker",
        parentId: "root",
        modelConfig: { class: "fast" },
      })
    ).toThrow(/model class reference/);
  });

  it("refuses an unresolved model class reference on setActorModel without a validateModel hook", () => {
    const { mesh, rawSpawn } = setup();
    const parent = rawSpawn({
      charter: "parent",
      parentId: "root",
      modelConfig: { provider: "claude", model: "claude-sonnet-5" },
    });
    const child = rawSpawn({
      charter: "child",
      parentId: parent,
      modelConfig: { provider: "claude", model: "claude-sonnet-5" },
    });
    expect(() => mesh.setActorModel(child, { class: "fast" }, parent)).toThrow(
      /model class reference/
    );
  });

  it("derives named-class provenance from the declaration across equal-pool transitions", async () => {
    const resolve = (input: SpawnRequest["modelConfig"]): ProviderModelConfig[] => {
      if (isModelClassReference(input)) {
        return [{ provider: "claude", model: "shared-model" }];
      }
      const concrete = assertConcreteModelConfig(input);
      const entries = Array.isArray(concrete) ? concrete : [concrete];
      return entries.map((entry) => {
        if (!entry.model) throw new Error("test model is required");
        return { provider: entry.provider, model: entry.model, effort: entry.effort };
      });
    };
    const { mesh, registry, tick } = setup({
      validateSpawn: (request) => ({ modelConfig: resolve(request.modelConfig), warnings: [] }),
      validateModel: (_record, input) => resolve(input),
    });

    const classConfigured = mesh.spawn({
      charter: "class-configured worker",
      parentId: "root",
      modelConfig: { class: "fast" },
    });
    const explicit = mesh.spawn({
      charter: "explicit worker",
      parentId: "root",
      modelConfig: { provider: "claude", model: "fast-model" },
    });

    expect(registry.get(classConfigured)).toMatchObject({
      modelConfig: [{ provider: "claude", model: "shared-model" }],
      modelClass: "fast",
    });
    expect(registry.get(explicit)?.modelClass).toBeUndefined();

    // Equal pools do not make equivalent provenance: switching named classes
    // must rebind even though their current snapshots match. The actor is
    // idle, so the rebind applies immediately (#652).
    mesh.setActorModel(classConfigured, { class: "careful" }, "root");
    expect(registry.get(classConfigured)).toMatchObject({
      modelConfig: [{ provider: "claude", model: "shared-model" }],
      modelClass: "careful",
    });
    expect(registry.get(classConfigured)?.desiredModelClass).toBeUndefined();

    // An identical explicit pin clears class provenance; pool equality is not
    // used as evidence that the class declaration still applies.
    mesh.setActorModel(classConfigured, { provider: "claude", model: "shared-model" }, "root");
    expect(registry.get(classConfigured)?.desiredModelClass).toBeUndefined();
    expect(registry.get(classConfigured)?.modelClass).toBeUndefined();
    mesh.sendMessage(classConfigured, "run on the explicit pin", "root");
    await tick();
    expect(registry.get(classConfigured)?.modelClass).toBeUndefined();
  });

  it("refuses to dispatch a class-bound actor whose class no longer resolves, reporting it once", async () => {
    const events: MeshEventInput[] = [];
    const { mesh, registry, fake, tick } = setup({ events: (event) => events.push(event) });
    const id = mesh.spawn({ charter: "do work", parentId: "root" });
    // The shape the repository reads back once the class row is gone: the
    // binding survives, the pool does not.
    replaceRecord(registry, id, {
      modelClass: "fast",
      modelConfig: undefined,
      modelClassError: 'unknown model class "fast" — no runtime model classes are defined',
    });

    mesh.sendMessage(id, "begin", "root");
    await tick();
    expect(fake(id).calls).toHaveLength(0);

    // A second wake reports the same reason again but does not re-journal it.
    mesh.sendMessage(id, "begin again", "root");
    await tick();
    expect(fake(id).calls).toHaveLength(0);
    expect(events.filter((e) => e.kind === "actor_model_class_unresolved")).toEqual([
      {
        kind: "actor_model_class_unresolved",
        actorId: id,
        detail: 'unknown model class "fast" — no runtime model classes are defined',
      },
    ]);

    // Redefining the class heals the binding without touching the actor row.
    replaceRecord(registry, id, {
      modelConfig: [{ provider: "codex", model: "gpt-5.6-sol" }],
      modelClassError: undefined,
    });
    mesh.sendMessage(id, "now run", "root");
    await tick();
    expect(fake(id).calls).toHaveLength(1);
  });

  it("applies a staged repair before refusing an unresolved class binding", async () => {
    const resolve = (input: SpawnRequest["modelConfig"]): ProviderModelConfig[] => {
      if (isModelClassReference(input)) {
        if (input.class === "healthy") return [{ provider: "codex", model: "gpt-healthy" }];
        throw new Error(`unknown class ${input.class}`);
      }
      const concrete = assertConcreteModelConfig(input);
      return (Array.isArray(concrete) ? concrete : [concrete]).map((entry) => ({
        provider: entry.provider,
        model: entry.model ?? "missing-model",
        effort: entry.effort,
      }));
    };
    const { mesh, registry, fake, tick } = setup({
      validateModel: (_record, input) => resolve(input),
    });
    const classRepair = mesh.spawn({ charter: "class repair", parentId: "root" });
    const explicitRepair = mesh.spawn({ charter: "explicit repair", parentId: "root" });
    for (const id of [classRepair, explicitRepair]) {
      replaceRecord(registry, id, {
        modelClass: "deleted",
        modelConfig: undefined,
        modelClassError: 'unknown model class "deleted" — no runtime model classes are defined',
      });
    }

    mesh.setActorModel(classRepair, { class: "healthy" }, "root");
    mesh.setActorModel(explicitRepair, { provider: "codex", model: "gpt-pinned" }, "root");
    mesh.sendMessage(classRepair, "repair class", "root");
    mesh.sendMessage(explicitRepair, "repair pin", "root");
    await tick();

    expect(fake(classRepair).calls).toHaveLength(1);
    expect(fake(explicitRepair).calls).toHaveLength(1);
    expect(registry.get(classRepair)).toMatchObject({
      modelClass: "healthy",
      modelConfig: [{ provider: "codex", model: "gpt-healthy" }],
    });
    expect(registry.get(explicitRepair)).toMatchObject({
      modelClass: undefined,
      modelConfig: [{ provider: "codex", model: "gpt-pinned" }],
    });
  });

  it("hands a class-bound actor its class's current definition at the dispatch boundary", async () => {
    const applied: Array<{ id: string; pool: ProviderModelConfig[] }> = [];
    const { mesh, registry, tick } = setup({
      onModelSet: (id, pool) => applied.push({ id, pool: [...pool] }),
    });
    const classConfigured = mesh.spawn({ charter: "class-bound", parentId: "root" });
    const explicit = mesh.spawn({ charter: "explicit", parentId: "root" });
    replaceRecord(registry, classConfigured, {
      modelClass: "fast",
      modelConfig: [{ provider: "codex", model: "gpt-5.6-sol" }],
    });
    replaceRecord(registry, explicit, {
      modelConfig: [{ provider: "codex", model: "gpt-5.6-sol" }],
    });
    applied.length = 0;

    // A class edit reaches the record by read-through; the live actor still
    // holds the pool it was constructed with until its next dispatch (#626).
    replaceRecord(registry, classConfigured, {
      modelConfig: [{ provider: "claude", model: "edited" }],
    });
    replaceRecord(registry, explicit, { modelConfig: [{ provider: "claude", model: "edited" }] });
    mesh.sendMessage(classConfigured, "run", "root");
    mesh.sendMessage(explicit, "run", "root");
    await tick();

    // Every publication is for the class-bound actor and carries the class's
    // current definition; the explicit-pool actor is never published to. The
    // count is deliberately not pinned: the refresh runs at each dispatch
    // boundary and the assignment it makes is idempotent.
    expect(applied.length).toBeGreaterThan(0);
    expect(applied).toEqual(
      applied.map(() => ({
        id: classConfigured,
        pool: [{ provider: "claude", model: "edited" }],
      }))
    );
    // Nothing was staged, so no model-set event was journalled for the refresh.
    expect(registry.get(classConfigured)?.desiredModelConfig).toBeUndefined();
  });

  it("launches the edited class tuple only on the run after an already-launched tuple", async () => {
    const attempts: RawProviderModelConfig[] = [];
    const completions: Array<() => void> = [];
    let liveMesh!: ActorMesh;
    const { mesh, registry, tick } = setup({
      onModelSet: (id, pool) => liveMesh.get(id)?.setModelConfig?.(pool),
      createActor: (ctx) => {
        const actor = new Actor({
          id: ctx.record.id,
          cwd: `/tmp/${ctx.record.id}`,
          modelConfig: ctx.record.modelConfig ?? [{ provider: "codex", model: "initial" }],
          resolveProvider: (selected) =>
            new FakeProvider(
              () => {
                return new Promise((resolve) =>
                  completions.push(() => resolve({ success: true, output: "", exitCode: 0 }))
                );
              },
              selected.provider,
              selected.model,
              selected.effort
            ),
          onProviderAttempt: (provider) => {
            attempts.push({
              provider: provider.providerName,
              model: provider.model,
              effort: provider.effort,
            });
          },
          mcpServers: [],
          loadSessionId: () => ctx.getRecord()?.sessionId,
          saveSessionId: (sessionId) => ctx.mesh.actors.patch(ctx.record.id, { sessionId }),
          buildPrompt: () => ({ prompt: "Work from your inbox." }),
          gate: ctx.gate,
          beforeRun: ctx.beforeRun,
          admitRun: ctx.admitRun,
          lifecycle: ctx.lifecycle,
          onQueuedRunCancelled: ctx.onQueuedRunCancelled,
          onRuntimeStateChanged: ctx.onRuntimeStateChanged,
          debounceMs: DEBOUNCE,
        });
        return actor;
      },
    });
    liveMesh = mesh;
    const id = mesh.spawn({ charter: "class-bound", parentId: "root" });
    const oldTuple = { provider: "codex", model: "gpt-old", effort: "low" };
    const editedTuple = { provider: "claude", model: "claude-edited", effort: "high" };
    const initialRecord = registry.get(id);
    if (!initialRecord) throw new Error("spawned actor record missing");
    registry.upsert({ ...initialRecord, modelClass: "fast", modelConfig: [oldTuple] });
    mesh.applyPendingModel(id);

    mesh.sendMessage(id, "launch old class", "root");
    await tick();
    expect(attempts).toEqual([oldTuple]);

    // The class edit appears on a fresh record read while the old provider
    // attempt remains live. It must not rewrite that launched attempt.
    const classBoundRecord = registry.get(id);
    if (!classBoundRecord) throw new Error("class-bound actor record missing");
    registry.upsert({ ...classBoundRecord, modelConfig: [editedTuple] });
    expect(attempts).toEqual([oldTuple]);
    completions.shift()?.();
    await tick();

    mesh.sendMessage(id, "launch edited class", "root");
    await tick();
    expect(attempts).toEqual([oldTuple, editedTuple]);
    completions.shift()?.();
    await tick();
  });

  it("keeps inspection of a class error separate from the refusal event", () => {
    const events: MeshEventInput[] = [];
    const { mesh, registry } = setup({ events: (event) => events.push(event) });
    const id = mesh.spawn({ charter: "inspect broken class", parentId: "root" });
    const record = registry.get(id);
    if (!record) throw new Error("spawned actor record missing");
    registry.upsert({
      ...record,
      modelClass: "missing",
      modelConfig: undefined,
      modelClassError: 'unknown model class "missing" — no runtime model classes are defined',
    });

    expect(mesh.modelClassError(id)).toMatch(/unknown model class/);
    expect(events.filter((event) => event.kind === "actor_model_class_unresolved")).toEqual([]);
    mesh.reportModelClassFailure(id);
    expect(events).toContainEqual(
      expect.objectContaining({ kind: "actor_model_class_unresolved", actorId: id })
    );
  });

  it("all-bad rehydration stays active, preserves scheduled messages, fails via standard run error, and recovers in-process (#1394)", async () => {
    const registry = new InMemoryActorRepository();
    const rootRecord: ActorRecord = {
      id: "root",
      parentId: null,
      charter: "root",
      handles: [{ id: "worker-1" }],
      status: "active",
      createdAt: "2026-12-09T00:00:00.000Z",
    };
    const workerRecord: ActorRecord = {
      id: "worker-1",
      parentId: "root",
      charter: "standing coder",
      handles: [],
      modelConfig: [{ provider: "codex", model: "gpt-6.1-terra", effort: "xhigh" }],
      status: "active",
      createdAt: "2026-12-09T00:00:00.000Z",
    };
    registry.upsert(rootRecord);
    registry.upsert(workerRecord);

    const cancelled: string[] = [];
    const scheduledMessages = {
      scheduleMessageDelivery: vi.fn(),
      cancelMessageDelivery: (id: string) => {
        cancelled.push(id);
      },
      listMessageDeliveries: () => [
        {
          id: "sched-1",
          fromId: "root",
          toId: "worker-1",
          body: "check PR",
          deliverAt: "2026-12-09T14:00:00.000Z",
        },
      ],
      listKnownMessageDeliveries: () => [],
      readMessageDelivery: () => null,
    };

    let catalogRejectsTerra = true;
    const providerRuns: string[] = [];
    const runEnds: Array<{ actorId: string; success: boolean; error?: string }> = [];
    const fakeProvider = {
      name: "codex",
      providerName: "codex",
      run: async () => {
        providerRuns.push("ran");
        return {
          output: "ok",
          success: true,
          exitCode: 0,
        };
      },
    };

    const mesh = new ActorMesh({
      actors: registry,
      rootId: "root",
      scheduledMessages,
      createActor: (ctx) =>
        new Actor({
          id: ctx.record.id,
          cwd: `/tmp/${ctx.record.id}`,
          modelConfig: [
            ...(ctx.record.modelConfig ?? [{ provider: "claude", model: "claude-opus-5-5" }]),
          ],
          resolveProvider: (entry) => {
            if (catalogRejectsTerra && entry.model === "gpt-6.1-terra") {
              throw new Error('rejected "gpt-6.1-terra"');
            }
            return fakeProvider;
          },
          mcpServers: [],
          loadSessionId: () => undefined,
          saveSessionId: () => {},
          buildPrompt: () => ({ prompt: "go" }),
          debounceMs: 0,
          lifecycle: ctx.lifecycle,
        }),
    });

    mesh.lifecycleFor("worker-1").add({
      onEnd: (event) => {
        if (event.terminal.kind === "result") {
          runEnds.push({
            actorId: event.actorId,
            success: event.terminal.result.success,
            error: event.terminal.result.output,
          });
        }
      },
    });

    mesh.rehydrateAll();
    mesh.reconcilePendingDeliveries();

    // Case 3: Existing actor with all-bad pool stays active; scheduled messages survive.
    expect(registry.get("worker-1")?.status).toBe("active");
    expect(cancelled).toEqual([]);

    // Next run fails through standard failed-run path (reported via onRunEnd / parent).
    mesh.sendMessage("worker-1", "wake", "root");
    await vi.advanceTimersByTimeAsync(10);
    expect(providerRuns).toHaveLength(0);
    expect(runEnds).toHaveLength(1);
    expect(runEnds[0]).toMatchObject({ actorId: "worker-1", success: false });
    expect(runEnds[0]?.error).toMatch(/gpt-6\.1-terra/);
    expect(registry.get("worker-1")?.status).toBe("active");

    // Same-process catalog recovery: worker-1 runs normally without a restart.
    catalogRejectsTerra = false;
    mesh.sendMessage("worker-1", "retry", "root");
    await vi.advanceTimersByTimeAsync(10);
    expect(providerRuns).toHaveLength(1);
    expect(runEnds[1]).toMatchObject({ actorId: "worker-1", success: true });
  });

  it("one bad pin among good ones runs on a good entry and recovers in-process when the catalog refreshes (#1394)", async () => {
    let catalogRejectsTerra = true;
    const ranModels: string[] = [];
    const pool = [
      { provider: "codex", model: "gpt-6.1-terra", effort: "xhigh" },
      { provider: "claude", model: "claude-opus-5-5", effort: "high" },
    ];
    const resolvePoolEntry = (entry: { provider: string; model?: string }) => {
      if (catalogRejectsTerra && entry.model === "gpt-6.1-terra") {
        throw new Error('rejected "gpt-6.1-terra"');
      }
      return {
        name: entry.provider,
        providerName: entry.provider,
        run: async () => {
          ranModels.push(entry.model ?? entry.provider);
          return { success: true, output: "ok", exitCode: 0 };
        },
      };
    };

    const { mesh, registry, tick } = setup({
      createActor: (ctx) =>
        new Actor({
          id: ctx.record.id,
          cwd: `/tmp/${ctx.record.id}`,
          modelConfig: [...(ctx.record.modelConfig ?? pool)],
          resolveProvider: resolvePoolEntry,
          // Validation-only probe driving the pre-gate resolvability filter,
          // wired the way start.ts wires validateProviderSelection.
          validatePoolEntry: (entry) => {
            if (catalogRejectsTerra && entry.model === "gpt-6.1-terra") {
              throw new Error('rejected "gpt-6.1-terra"');
            }
          },
          mcpServers: [],
          loadSessionId: () => undefined,
          saveSessionId: () => {},
          buildPrompt: () => ({ prompt: "work" }),
          beforeRun: ctx.beforeRun,
          admitRun: ctx.admitRun,
          lifecycle: ctx.lifecycle,
          debounceMs: DEBOUNCE,
        }),
    });

    // Fresh spawn with one bad pin among good ones succeeds without rewriting the stored pool.
    const workerId = mesh.spawn({
      charter: "partial-bad worker",
      parentId: "root",
      modelConfig: pool,
    });
    expect(registry.get(workerId)?.status).toBe("active");
    expect(registry.get(workerId)?.modelConfig).toEqual(pool);

    // While gpt-6.1-terra is rejected, the actor runs on claude-opus-5-5.
    mesh.sendMessage(workerId, "first run", "root");
    await tick();
    expect(ranModels).toEqual(["claude-opus-5-5"]);

    // Once the catalog recovers in the same process, gpt-6.1-terra is eligible again.
    catalogRejectsTerra = false;
    mesh.sendMessage(workerId, "second run", "root");
    await tick();
    expect(ranModels).toEqual(["claude-opus-5-5", "gpt-6.1-terra"]);
  });

  it("ignores an untyped modelClass sidecar on an explicit spawn request", () => {
    const { mesh, registry } = setup({
      validateSpawn: (request) => {
        const concrete = assertConcreteModelConfig(request.modelConfig);
        const entries = Array.isArray(concrete) ? concrete : [concrete];
        return {
          modelConfig: entries.map((entry) => ({
            provider: entry.provider,
            model: entry.model ?? "required-model",
            effort: entry.effort,
          })),
          warnings: [],
        };
      },
    });
    const id = mesh.spawn({
      charter: "explicit worker",
      parentId: "root",
      modelConfig: { provider: "claude", model: "shared-model" },
      // JavaScript callers can still append unknown properties. ActorMesh must
      // ignore this one instead of persisting false class provenance.
      modelClass: "invented",
    } as SpawnRequest & { modelClass: string });

    expect(registry.get(id)?.modelClass).toBeUndefined();
  });

  it("revokes parent handle and marks record retired when createActor throws on spawn", () => {
    const { mesh, registry } = setup({
      createActor: ({ record }) => {
        if (record.charter === "failing child") {
          throw new Error("factory failed");
        }
        return {} as unknown as Actor;
      },
    });

    expect(() => mesh.spawn({ charter: "failing child", parentId: "root" })).toThrow(
      "factory failed"
    );

    // Root should not retain a handle to the failed child
    const rootRecord = registry.get("root");
    expect(rootRecord?.handles ?? []).toEqual([]);

    // Failed child record must be transitioned to retired and absent from live mesh
    const childRecords = registry.list().filter((r) => r.charter === "failing child");
    expect(childRecords).toHaveLength(1);
    const failedChild = childRecords[0];
    expect(failedChild?.status).toBe("retired");
    expect(mesh.get(failedChild?.id ?? "")).toBeUndefined();
  });

  it("revokeHandle removes handle from actor address book idempotently", () => {
    const { mesh, registry } = setup();
    const coder = mesh.spawn({ charter: "coder", parentId: "root" });
    const reviewer = mesh.spawn({ charter: "reviewer", parentId: "root" });
    mesh.grantHandle(coder, { id: reviewer });
    expect(registry.get(coder)?.handles).toEqual([{ id: reviewer }]);

    mesh.revokeHandle(coder, reviewer);
    expect(registry.get(coder)?.handles).toEqual([]);

    // Idempotent: revoking again is a no-op
    mesh.revokeHandle(coder, reviewer);
    expect(registry.get(coder)?.handles).toEqual([]);

    // Unknown holder is a no-op
    mesh.revokeHandle("unknown-id", reviewer);
  });

  it("does not add delivery claims for cron wakes or GitHub events", async () => {
    const { mesh, registry, tick } = setup();
    const cronActor = mesh.spawn({ charter: "nightly", parentId: "root" });
    const eventActor = mesh.spawn({ charter: "repo steward", parentId: "root" });
    const resource = "github:dummy-org/dummy-repo";
    mesh.subscribeEventSource(resource, eventActor, "root");

    expect(mesh.deliverWake(cronActor, "nightly distill run")).toBe(true);
    deliverCanonicalEvent(mesh, resource, "GitHub push on dummy-org/dummy-repo", {
      payload: payload("push"),
    });
    await tick();

    expect(registry.get(cronActor)).not.toHaveProperty("messageClaims");
    expect(registry.get(eventActor)).not.toHaveProperty("messageClaims");
  });

  it("routes a message to a thread's inbox (async, not a return value)", async () => {
    const { mesh, fake, tick } = setup();
    mesh.spawn({ charter: "do work", parentId: "root" });
    await tick(); // spawn alone does not run it
    mesh.sendMessage("t1", "please rebase", "root");
    await tick();
    const calls = fake("t1").calls;
    expect(calls).toHaveLength(1);
    expect(calls[0]?.prompt).toContain("Work from your inbox");
  });

  it("delivers ready-head attention exactly once per transition, across repeats and restarts", async () => {
    const inboxStore = createMemoryInboxStore();
    const { mesh, tick } = setup({ inboxStore });
    const rootEntries = () => inboxStore.entries.filter((entry) => entry.actorId === "root");

    expect(
      await mesh.deliverReadyHeadAttention("root", { id: "ob-1", intent: "ship it" }, null)
    ).toBe(true);
    await tick();

    const first = rootEntries();
    expect(first).toHaveLength(1);
    expect(first[0].source).toBe("obligation:ob-1");
    expect(first[0].payload).toMatchObject({ type: "obligation.ready_head", obligationId: "ob-1" });

    // Replay of the same transition — and, since the id is derived from the
    // transition rather than a run, this is also what a restart looks like.
    expect(
      await mesh.deliverReadyHeadAttention("root", { id: "ob-1", intent: "ship it" }, null)
    ).toBe(false);
    expect(rootEntries()).toHaveLength(1);

    // A genuinely different head is genuinely new attention.
    expect(
      await mesh.deliverReadyHeadAttention("root", { id: "ob-2", intent: "next" }, "ob-1")
    ).toBe(true);
    expect(rootEntries()).toHaveLength(2);

    // ob-1 becoming the head again after ob-2 displaced it is a NEW transition,
    // not a repeat of the first one. Keying on the head alone made this silent,
    // which left an actor that had already handled the ob-1 entry sitting on
    // live work with nothing to wake it.
    expect(
      await mesh.deliverReadyHeadAttention("root", { id: "ob-1", intent: "ship it" }, "ob-2")
    ).toBe(true);
    expect(rootEntries()).toHaveLength(3);
  });

  it("carries the head's latest reassignment message on ready-head attention (#947)", async () => {
    const inboxStore = createMemoryInboxStore();
    const reassignment = {
      previousOwnerId: "human:operator",
      newOwnerId: "root",
      message: "Please answer the seat 2 thread.",
      actingPrincipal: "human:operator",
      timestamp: "2026-10-10T12:00:00.000Z",
    };
    const { mesh, tick } = setup({
      inboxStore,
      obligations: {
        findLiveByExternalRef: () => null,
        latestReassignment: (id) => {
          if (id === "broken") throw new Error("unreadable history row");
          return id === "reassigned" ? reassignment : null;
        },
      },
    });
    const payloadFor = (id: string) =>
      inboxStore.entries.find((entry) => entry.source === `obligation:${id}`)?.payload;

    await mesh.deliverReadyHeadAttention("root", { id: "reassigned", intent: "review" }, null);
    await mesh.deliverReadyHeadAttention("root", { id: "plain", intent: "next" }, "reassigned");
    // A history row that cannot be read costs the message, not the attention.
    await mesh.deliverReadyHeadAttention("root", { id: "broken", intent: "last" }, "plain");
    await tick();

    expect(payloadFor("reassigned")).toEqual({
      type: "obligation.ready_head",
      obligationId: "reassigned",
      intent: "review",
      latestReassignment: reassignment,
    });
    expect(payloadFor("plain")).toEqual({
      type: "obligation.ready_head",
      obligationId: "plain",
      intent: "next",
    });
    expect(payloadFor("broken")).toEqual({
      type: "obligation.ready_head",
      obligationId: "broken",
      intent: "last",
    });
  });

  it("does not re-wake actor when an already delivered transition sequence is repeated after being handled", async () => {
    const inboxStore = createMemoryInboxStore();
    const { mesh, fake, tick } = setup({ inboxStore });
    const rootEntries = () => inboxStore.entries.filter((entry) => entry.actorId === "root");

    expect(
      await mesh.deliverReadyHeadAttention("root", { id: "ob-1", intent: "ship it" }, null, 1)
    ).toBe(true);
    await tick();
    expect(rootEntries()).toHaveLength(1);

    // Still unhandled: the wake is outstanding, so a repeat is pure noise.
    const beforeUnhandledRepeat = fake("root").calls.length;
    expect(
      await mesh.deliverReadyHeadAttention("root", { id: "ob-1", intent: "ship it" }, null, 1)
    ).toBe(false);
    await tick();
    expect(fake("root").calls.length).toBe(beforeUnhandledRepeat);

    // Once handled, repeating the exact same transition sequence does NOT re-wake the actor.
    inboxStore.markHandled("root", [rootEntries()[0].id]);
    expect(
      await mesh.deliverReadyHeadAttention("root", { id: "ob-1", intent: "ship it" }, null, 1)
    ).toBe(false);
    await tick();
    expect(rootEntries()).toHaveLength(1);
    expect(fake("root").calls.length).toBe(beforeUnhandledRepeat);
  });

  it("collapses a run's ready-head churn into the one net transition", async () => {
    const inboxStore = createMemoryInboxStore();
    const { mesh, tick } = setup({ inboxStore });
    const headEntries = () =>
      inboxStore.entries.filter(
        (entry) =>
          entry.actorId === "root" &&
          (entry.payload as { type?: string }).type === "obligation.ready_head"
      );

    await mesh.actorQueued("root", { responsive: true, mode: "ordinary" });
    mesh.actorStarted("root");

    // The shape a real root produced on 2026-08-30: create the parent, then
    // nest a child under it. Both move root's head, and the first head is
    // waiting again by the time the run ends.
    expect(
      await mesh.deliverReadyHeadAttention("root", { id: "parent", intent: "root goal" }, null)
    ).toBe(false);
    expect(
      await mesh.deliverReadyHeadAttention("root", { id: "child", intent: "first pass" }, "parent")
    ).toBe(false);
    expect(headEntries()).toHaveLength(0);

    await mesh.finishInboxRun("root");
    await tick();

    const delivered = headEntries();
    expect(delivered).toHaveLength(1);
    expect(delivered[0].source).toBe("obligation:child");
  });

  it("says nothing when a run leaves its head where it found it", async () => {
    const inboxStore = createMemoryInboxStore();
    const { mesh, tick, logs } = setup({ inboxStore });
    const headEntries = () =>
      inboxStore.entries.filter(
        (entry) =>
          entry.actorId === "root" &&
          (entry.payload as { type?: string }).type === "obligation.ready_head"
      );

    await mesh.actorQueued("root", { responsive: true, mode: "ordinary" });
    mesh.actorStarted("root");
    await mesh.deliverReadyHeadAttention("root", { id: "b", intent: null }, "a");
    await mesh.deliverReadyHeadAttention("root", { id: "a", intent: null }, "b");
    await mesh.finishInboxRun("root");
    await tick();

    // Churned and settled back: waking an actor about the head it already had
    // is the noise this collapse exists to remove.
    expect(headEntries()).toHaveLength(0);
    expect(logs).toContain("ready-head attention for root suppressed at run end: net a -> a");
  });

  it("says nothing when a run ends with no ready head at all", async () => {
    const inboxStore = createMemoryInboxStore();
    const { mesh, tick, logs } = setup({ inboxStore });
    const headEntries = () =>
      inboxStore.entries.filter(
        (entry) =>
          entry.actorId === "root" &&
          (entry.payload as { type?: string }).type === "obligation.ready_head"
      );

    await mesh.actorQueued("root", { responsive: true, mode: "ordinary" });
    mesh.actorStarted("root");
    await mesh.deliverReadyHeadAttention("root", { id: "parent", intent: null }, null);
    // Filing a question owned by the operator under it leaves root waiting with
    // nothing ready — there is no obligation to point it at.
    await mesh.deliverReadyHeadAttention("root", null, "parent");
    await mesh.finishInboxRun("root");
    await tick();

    expect(headEntries()).toHaveLength(0);
    expect(logs).toContain("ready-head attention for root suppressed at run end: net none -> none");
  });

  it("delivers immediately when no run is open", async () => {
    const inboxStore = createMemoryInboxStore();
    const { mesh } = setup({ inboxStore });

    // Every non-run producer — a peer's mutation, the dashboard, a cron — must
    // still wake the actor at once.
    expect(await mesh.deliverReadyHeadAttention("root", { id: "ob-1", intent: null }, null)).toBe(
      true
    );
    expect(await mesh.deliverReadyHeadAttention("root", null, "ob-1")).toBe(false);
  });

  it("does not deliver ready-head attention to a retired actor", async () => {
    const inboxStore = createMemoryInboxStore();
    const { mesh, registry } = setup({ inboxStore });
    const id = mesh.spawn({ charter: "worker", parentId: "root" });
    registry.patch(id, { status: "retired" });

    expect(await mesh.deliverReadyHeadAttention(id, { id: "ob-1", intent: null })).toBe(false);
    expect(inboxStore.entries.filter((entry) => entry.actorId === id)).toHaveLength(0);
  });

  it("reconciles missing ready-head attention on boot and repair", async () => {
    const inboxStore = createMemoryInboxStore();
    const { mesh, fake, tick } = setup({ inboxStore });
    const rootEntries = () => inboxStore.entries.filter((entry) => entry.actorId === "root");

    const obligations = {
      readyHeadEpoch: "test-repository-epoch",
      readyHeadRecords: () => [{ ownerId: "root", headId: "ob-1", responsive: true }],
      get: (id: string) => (id === "ob-1" ? { id: "ob-1", intent: "repair me" } : null),
    };

    // Before reconciliation: inbox has 0 entries for root.
    expect(rootEntries()).toHaveLength(0);

    // Run boot reconciliation for ready heads
    await mesh.reconcileReadyHeads(obligations);
    await tick();

    // Missed attention was delivered and actor nudged
    expect(rootEntries()).toHaveLength(1);
    expect(rootEntries()[0].source).toBe("obligation:ob-1");
    expect(rootEntries()[0].payload).toMatchObject({
      type: "obligation.ready_head",
      obligationId: "ob-1",
      intent: "repair me",
      priority: "responsive",
    });
    expect(fake("root").calls.length).toBeGreaterThan(0);

    // Second boot reconciliation pass (restart idempotence test):
    // Attention for ob-1 is already in inbox, so no new entry or duplicate wake occurs.
    const callCountBefore = fake("root").calls.length;
    await mesh.reconcileReadyHeads(obligations);
    await tick();

    expect(rootEntries()).toHaveLength(1);
    expect(fake("root").calls.length).toBe(callCountBefore);
  });

  it("delivers responsive ready-head attention as a responsive entry (#531)", async () => {
    const inboxStore = createMemoryInboxStore();
    const { mesh, tick } = setup({ inboxStore });
    const rootEntries = () => inboxStore.entries.filter((entry) => entry.actorId === "root");

    expect(
      await mesh.deliverReadyHeadAttention(
        "root",
        { id: "ob-1", intent: "ship it", responsive: true },
        null
      )
    ).toBe(true);
    await tick();

    expect(rootEntries()).toHaveLength(1);
    expect(rootEntries()[0].payload).toMatchObject({
      type: "obligation.ready_head",
      obligationId: "ob-1",
      priority: "responsive",
    });

    // A non-responsive head keeps ordinary payload and nudge (regression).
    expect(
      await mesh.deliverReadyHeadAttention("root", { id: "ob-2", intent: "later" }, "ob-1")
    ).toBe(true);
    await tick();
    const second = rootEntries().find((entry) => entry.source === "obligation:ob-2");
    expect(second?.payload).toMatchObject({ type: "obligation.ready_head", obligationId: "ob-2" });
    expect(second?.payload.priority).toBeUndefined();
  });

  it("delivers responsive-ready attention behind the head exactly once, and reconciles idempotently", async () => {
    const inboxStore = createMemoryInboxStore();
    const { mesh, fake, tick } = setup({ inboxStore });
    const rootEntries = () => inboxStore.entries.filter((entry) => entry.actorId === "root");

    expect(
      await mesh.deliverResponsiveReadyAttention("root", {
        id: "ob-9",
        intent: "hotfix behind the head",
      })
    ).toBe(true);
    await tick();

    const entries = rootEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0].source).toBe("obligation:ob-9");
    expect(entries[0].payload).toMatchObject({
      type: "obligation.ready_responsive",
      obligationId: "ob-9",
      intent: "hotfix behind the head",
      priority: "responsive",
    });
    expect(fake("root").calls.length).toBeGreaterThan(0);

    // Same transition again — and this is also what a restart replay looks like.
    expect(
      await mesh.deliverResponsiveReadyAttention("root", {
        id: "ob-9",
        intent: "hotfix behind the head",
      })
    ).toBe(false);
    expect(rootEntries()).toHaveLength(1);

    // Boot reconciliation derives the same fact set and replays through the
    // same idempotent path: already delivered, so no duplicate, no extra wake.
    const callsBefore = fake("root").calls.length;
    await mesh.reconcileResponsiveReadyAttention({
      listResponsiveReadyAttention: () => [
        { id: "ob-9", ownerId: "root", intent: "hotfix behind the head" },
      ],
    });
    await tick();
    expect(rootEntries()).toHaveLength(1);
    expect(fake("root").calls.length).toBe(callsBefore);

    // A fact the live path missed (e.g. lost across a crash) is repaired.
    await mesh.reconcileResponsiveReadyAttention({
      listResponsiveReadyAttention: () => [
        { id: "ob-9", ownerId: "root", intent: "hotfix behind the head" },
        { id: "ob-10", ownerId: "root", intent: "missed hotfix" },
      ],
    });
    await tick();
    expect(rootEntries()).toHaveLength(2);
    expect(rootEntries().some((entry) => entry.source === "obligation:ob-10")).toBe(true);
  });

  it("announces an unmerged matcher close once per installation, and reconciles idempotently", async () => {
    const inboxStore = createMemoryInboxStore();
    const { mesh, fake, tick } = setup({ inboxStore });
    const rootEntries = () => inboxStore.entries.filter((entry) => entry.actorId === "root");
    const firstSet = "2026-10-01T00:00:00.000Z";

    expect(
      await mesh.deliverCompletionMatcherClosedUnmergedAttention("root", "ob-7", firstSet)
    ).toBe(true);
    await tick();
    expect(rootEntries()).toHaveLength(1);
    expect(rootEntries()[0].source).toBe("obligation:ob-7");
    expect(rootEntries()[0].payload).toMatchObject({
      type: "obligation.completion_matcher_closed_unmerged",
      obligationId: "ob-7",
    });
    expect(fake("root").calls.length).toBeGreaterThan(0);

    // Every later observation of the same installation retries the notice;
    // the installation key makes those, and boot reconciliation, silent.
    expect(
      await mesh.deliverCompletionMatcherClosedUnmergedAttention("root", "ob-7", firstSet)
    ).toBe(false);
    const callsBefore = fake("root").calls.length;
    await mesh.reconcileCompletionMatcherClosedUnmergedAttention({
      listCompletionMatcherClosedUnmergedAttention: () => [
        { obligationId: "ob-7", ownerId: "root", matcherSetAt: firstSet },
      ],
    });
    await tick();
    expect(rootEntries()).toHaveLength(1);
    expect(fake("root").calls.length).toBe(callsBefore);

    // A notice the live path lost is repaired at boot, and a replaced matcher
    // that closes unmerged again is a new installation with its own notice.
    await mesh.reconcileCompletionMatcherClosedUnmergedAttention({
      listCompletionMatcherClosedUnmergedAttention: () => [
        { obligationId: "ob-7", ownerId: "root", matcherSetAt: "2026-10-02T00:00:00.000Z" },
        { obligationId: "ob-8", ownerId: "root", matcherSetAt: firstSet },
      ],
    });
    await tick();
    expect(rootEntries()).toHaveLength(3);

    // Human owners read the recorded state on the dashboard instead.
    expect(
      await mesh.deliverCompletionMatcherClosedUnmergedAttention(
        "00000000-0000-4000-8000-000000000001",
        "ob-9",
        firstSet
      )
    ).toBe(false);
  });

  it("announces each ready episode separately behind a persistent head (#531)", async () => {
    const inboxStore = createMemoryInboxStore();
    const { mesh, tick } = setup({ inboxStore });
    const rootEntries = () => inboxStore.entries.filter((entry) => entry.actorId === "root");

    // Episode 1 delivers once.
    expect(
      await mesh.deliverResponsiveReadyAttention("root", {
        id: "ob-9",
        intent: "hotfix behind the head",
        readyCount: 1,
      })
    ).toBe(true);
    await tick();
    expect(rootEntries()).toHaveLength(1);

    // A replay of the same committed episode — what a restart reconcile sees —
    // is silent.
    await mesh.reconcileResponsiveReadyAttention({
      listResponsiveReadyAttention: () => [
        { id: "ob-9", ownerId: "root", intent: "hotfix behind the head", readyCount: 1 },
      ],
    });
    await tick();
    expect(rootEntries()).toHaveLength(1);

    // Episode 2 — the obligation re-armed ready behind the same persistent
    // head — is a distinct entry, not swallowed by episode 1's handled key.
    expect(
      await mesh.deliverResponsiveReadyAttention("root", {
        id: "ob-9",
        intent: "hotfix behind the head",
        readyCount: 2,
      })
    ).toBe(true);
    await tick();
    expect(rootEntries()).toHaveLength(2);
    expect(rootEntries()[1].payload).toMatchObject({
      type: "obligation.ready_responsive",
      obligationId: "ob-9",
      priority: "responsive",
    });
  });

  it("defers self-caused responsive ready attention to the run end (#632)", async () => {
    const inboxStore = createMemoryInboxStore();
    const events: MeshEventInput[] = [];
    let worker = "";
    let resolveFirst!: (result: Partial<RunResult>) => void;
    let firstSignal: AbortSignal | undefined;
    let runIndex = 0;
    const provider = new FakeProvider((opts) => {
      if (runIndex++ === 0) {
        firstSignal = opts.signal;
        return new Promise<Partial<RunResult>>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return { success: true, exitCode: 0, output: "follow-up" };
    });
    class ClassBackedObligations implements MeshObligationPort {
      findLiveByExternalRef() {
        return null;
      }

      get(id: string) {
        return {
          id,
          ownerId: this.ownerId(),
          status: "ready",
          snoozedUntil: null,
          effectiveResponsive: true,
        } as unknown as Obligation;
      }

      constructor(private readonly ownerId: () => string) {}
    }
    const obligations = new ClassBackedObligations(() => worker);
    const { mesh, fake, tick } = setup({
      inboxStore,
      events: (event) => events.push(event),
      sharedProvider: provider,
      obligations,
    });
    worker = mesh.spawn({ charter: "worker", parentId: "root" });

    inboxStore.append([{ actorId: worker, source: "mesh:root", payload: payload("mesh.message") }]);
    mesh.dispatch(worker);
    await tick();
    expect(fake(worker).calls).toHaveLength(1);
    const appendSpy = vi.spyOn(inboxStore, "append");

    // The running actor closed a prerequisite and made its own obligation
    // ready. The delivery is deferred until run completion so it does not
    // self-interrupt mid-run (#632).
    expect(
      await mesh.deliverResponsiveReadyAttention(
        worker,
        { id: "ob-self", intent: "self-caused" },
        true
      )
    ).toBe(true);
    expect(
      await mesh.deliverResponsiveReadyAttention(
        worker,
        { id: "ob-self-2", intent: "also self-caused" },
        true
      )
    ).toBe(true);
    await Promise.resolve(); // flush the durable-append drain after the current run
    expect(firstSignal?.aborted).toBe(false);
    expect(events.some((event) => event.kind === "run_preempted")).toBe(false);
    expect(fake(worker).calls).toHaveLength(1);
    expect(
      inboxStore.entries.some(
        (entry) => entry.actorId === worker && entry.source === "obligation:ob-self"
      )
    ).toBe(false);

    resolveFirst({ success: true, exitCode: 0, output: "first" });
    await vi.advanceTimersByTimeAsync(0);
    await tick();
    expect(appendSpy).toHaveBeenCalledTimes(1);
    expect(appendSpy.mock.calls[0]?.[0]).toHaveLength(2);
    expect(fake(worker).calls).toHaveLength(2);
    expect(
      inboxStore.entries.some(
        (entry) => entry.actorId === worker && entry.source === "obligation:ob-self"
      )
    ).toBe(true);
    expect(
      inboxStore.entries.some(
        (entry) => entry.actorId === worker && entry.source === "obligation:ob-self-2"
      )
    ).toBe(true);
  });

  it.each([
    { reason: "no longer ready", status: "done", snoozedUntil: null },
    { reason: "snoozed (#722)", status: "ready", snoozedUntil: "2026-01-02T00:00:00.000Z" },
  ])("discards deferred responsive ready attention if the obligation is $reason when the run completes (#632)", async (outcome) => {
    const inboxStore = createMemoryInboxStore();
    let worker = "";
    let resolveFirst!: (result: Partial<RunResult>) => void;
    let runIndex = 0;
    const provider = new FakeProvider(() => {
      if (runIndex++ === 0) {
        return new Promise<Partial<RunResult>>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return { success: true, exitCode: 0, output: "follow-up" };
    });
    let obligationStatus = "ready";
    let snoozedUntil: string | null = null;
    const obligations: MeshObligationPort = {
      findLiveByExternalRef: () => null,
      get: (id: string) =>
        ({
          id,
          ownerId: worker,
          status: obligationStatus,
          snoozedUntil,
          effectiveResponsive: true,
        }) as unknown as Obligation,
    };
    const { mesh, fake, tick } = setup({
      inboxStore,
      sharedProvider: provider,
      obligations,
    });
    worker = mesh.spawn({ charter: "worker", parentId: "root" });

    inboxStore.append([{ actorId: worker, source: "mesh:root", payload: payload("mesh.message") }]);
    mesh.dispatch(worker);
    await tick();
    expect(fake(worker).calls).toHaveLength(1);

    // Actor makes an obligation ready mid-run:
    expect(
      await mesh.deliverResponsiveReadyAttention(
        worker,
        { id: "ob-closed", intent: "temp ready" },
        true
      )
    ).toBe(true);

    // But before the run completes, the obligation is marked done or snoozed:
    obligationStatus = outcome.status;
    snoozedUntil = outcome.snoozedUntil;

    resolveFirst({ success: true, exitCode: 0, output: "first" });
    await vi.advanceTimersByTimeAsync(0);
    await tick();

    // Since the obligation was not actionable when the run flushed, no inbox entry was delivered and no follow-up was scheduled:
    expect(fake(worker).calls).toHaveLength(1);
    expect(
      inboxStore.entries.some(
        (entry) => entry.actorId === worker && entry.source === "obligation:ob-closed"
      )
    ).toBe(false);
  });

  it("reconciles self-caused responsive attention deferred by a process loss (#632)", async () => {
    const inboxStore = createMemoryInboxStore();
    const actors = new InMemoryActorRepository();
    let worker = "";
    let runIndex = 0;
    const provider = new FakeProvider(() => {
      if (runIndex++ === 0) return new Promise<Partial<RunResult>>(() => {});
      return { success: true, exitCode: 0, output: "restarted" };
    });
    const obligations: MeshObligationPort = {
      findLiveByExternalRef: () => null,
      get: (id: string) =>
        ({
          id,
          ownerId: worker,
          status: "ready",
          snoozedUntil: null,
          effectiveResponsive: true,
        }) as unknown as Obligation,
    };
    const first = setup({ actors, inboxStore, sharedProvider: provider, obligations });
    worker = first.mesh.spawn({ charter: "worker", parentId: "root" });

    inboxStore.append([{ actorId: worker, source: "mesh:root", payload: payload("mesh.message") }]);
    first.mesh.dispatch(worker);
    await first.tick();
    expect(
      await first.mesh.deliverResponsiveReadyAttention(
        worker,
        { id: "ob-recovered", intent: "survives restart" },
        true
      )
    ).toBe(true);
    expect(inboxStore.entries.some((entry) => entry.source === "obligation:ob-recovered")).toBe(
      false
    );

    // A restart loses the transient buffer, then rehydrates actors and derives
    // the still-ready responsive fact from durable obligation state.
    const restarted = setup({ actors, inboxStore });
    restarted.mesh.rehydrateAll();
    await restarted.mesh.reconcileResponsiveReadyAttention({
      listResponsiveReadyAttention: () => [
        { id: "ob-recovered", ownerId: worker, intent: "survives restart" },
      ],
    });
    await restarted.tick();

    expect(
      inboxStore.entries.filter(
        (entry) => entry.actorId === worker && entry.source === "obligation:ob-recovered"
      )
    ).toHaveLength(1);
  });

  it("preempts active run when responsive ready attention is external (#632)", async () => {
    const inboxStore = createMemoryInboxStore();
    const events: MeshEventInput[] = [];
    let firstSignal: AbortSignal | undefined;
    let runIndex = 0;
    const provider = new FakeProvider((opts) => {
      if (runIndex++ === 0) {
        firstSignal = opts.signal;
        return new Promise<Partial<RunResult>>(() => {});
      }
      return { success: true, exitCode: 0, output: "interrupted-follow-up" };
    });
    const { mesh, fake, tick } = setup({
      inboxStore,
      events: (event) => events.push(event),
      sharedProvider: provider,
    });
    const worker = mesh.spawn({ charter: "worker", parentId: "root" });

    inboxStore.append([{ actorId: worker, source: "mesh:root", payload: payload("mesh.message") }]);
    mesh.dispatch(worker);
    await tick();
    expect(fake(worker).calls).toHaveLength(1);

    // External caller (selfCausedMidRun = false) delivers responsive ready attention:
    expect(
      await mesh.deliverResponsiveReadyAttention(
        worker,
        { id: "ob-ext", intent: "external responsive" },
        false
      )
    ).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    await tick();

    // External responsive work immediately preempts the active run:
    expect(firstSignal?.aborted).toBe(true);
    expect(events.some((event) => event.kind === "run_preempted")).toBe(true);
    expect(
      inboxStore.entries.some(
        (entry) => entry.actorId === worker && entry.source === "obligation:ob-ext"
      )
    ).toBe(true);
  });

  it("never lets inbox dedupe suppress a genuine repeated transition delivered by a restarted mesh (#513)", async () => {
    const inboxStore = createMemoryInboxStore();
    const actors = new InMemoryActorRepository();
    const first = setup({ inboxStore, actors });
    const rootEntries = () => inboxStore.entries.filter((entry) => entry.actorId === "root");

    // Restart-generation 1 observes B -> A at sequence 1 and the actor handles it.
    expect(
      await first.mesh.deliverReadyHeadAttention(
        "root",
        { id: "ob-a", intent: "work A" },
        "ob-b",
        1
      )
    ).toBe(true);
    await first.tick();
    expect(rootEntries()).toHaveLength(1);
    inboxStore.markHandled("root", [rootEntries()[0].id]);

    // Restart-generation 2: a brand-new process (fresh epoch) commits the SAME
    // real transition B -> A, again at sequence 1 — the repository's in-memory
    // sequence restarted, so the triple collides with the handled entry.
    const restarted = setup({ inboxStore, actors });

    // Pre-fix this append hit ON CONFLICT DO NOTHING and the actor lost the
    // wake; the epoch in the dedupe key makes the recurrence a distinct entry.
    expect(
      await restarted.mesh.deliverReadyHeadAttention(
        "root",
        { id: "ob-a", intent: "work A" },
        "ob-b",
        1
      )
    ).toBe(true);
    await restarted.tick();
    expect(rootEntries()).toHaveLength(2);

    // Replays within the restarted process are still suppressed exactly once.
    expect(
      await restarted.mesh.deliverReadyHeadAttention(
        "root",
        { id: "ob-a", intent: "work A" },
        "ob-b",
        1
      )
    ).toBe(false);
    expect(rootEntries()).toHaveLength(2);
  });

  it("delivers a real B -> A recurrence when a repository is replaced under a live mesh (#513)", async () => {
    const db = new Database(":memory:");
    runMigrations(db);
    const inboxStore = createMemoryInboxStore();
    const actors = new InMemoryActorRepository();
    const headEntries = () =>
      inboxStore.entries.filter(
        (entry) =>
          entry.actorId === "root" &&
          (entry.payload as { type?: string }).type === "obligation.ready_head"
      );
    const wire = (mesh: ActorMesh, repo: ObligationRepository) =>
      repo.setReadyHeadListener(async ({ ownerId, epoch, head, previousHeadId, sequence }) => {
        await mesh.deliverReadyHeadAttention(
          ownerId,
          head === null
            ? null
            : { id: head.id, intent: head.intent, responsive: head.effectiveResponsive },
          previousHeadId,
          sequence,
          epoch
        );
      });
    // Each repository's writes go through a production in-process writer over
    // it, so each mutation answers only after its head attention is appended
    // (#1289 C2), and the counts below are read after delivery.
    const writerFor = (repo: ObligationRepository) => {
      const writer = createInProcessMeshWriter(db, {
        obligations: repo,
        inbox: new SqliteInboxRepository(db),
        actors,
        actorRuns: { completedFocusEntryCounts: () => new Map<string, number>() },
        grants: new InMemoryCapabilityGrantStore(),
        experiments: new InMemoryExperimentEnrollmentStore(),
      });
      return {
        create: (obligation: { id: string; title: string; ownerId: string; priority: number }) =>
          writer.write("obligations.create", { obligation }),
        reassign: (id: string, ownerId: string) =>
          writer.write("obligations.reassign", { id, ownerId, principal: "system:mesh" }),
      };
    };

    // Process 1: A arrives, B displaces it, then B leaves and returns, leaving
    // B as the head. Transition #3 is B -> A at sequence 3; the actor handles
    // every entry including that one.
    const repo1 = new ObligationRepository(db);
    repo1.setPrincipalKind((id) =>
      ["root", "actor-someone-else", "actor-b"].includes(id) ? "actor" : undefined
    );
    const mesh1 = setup({ inboxStore, actors });
    wire(mesh1.mesh, repo1);
    const writes1 = writerFor(repo1);
    await writes1.create({ id: "ob-a", title: "Task A", ownerId: "root", priority: 1 });
    await writes1.create({ id: "ob-b", title: "Task B", ownerId: "root", priority: 0 });
    await writes1.reassign("ob-b", "actor-someone-else");
    await writes1.reassign("ob-b", "root");
    expect(headEntries()).toHaveLength(4);
    expect(headEntries()[2].payload).toMatchObject({ obligationId: "ob-a" });
    for (const entry of headEntries()) inboxStore.markHandled("root", [entry.id]);

    // A replacement repository starts its sequence memory again while the mesh
    // survives. The same three-step churn produces B -> A at sequence 3 again — the exact
    // (previousHeadId, headId, sequence) triple process 1 already delivered and
    // had handled.
    const repo2 = new ObligationRepository(db);
    repo2.setPrincipalKind((id) =>
      ["root", "actor-someone-else", "actor-b"].includes(id) ? "actor" : undefined
    );
    wire(mesh1.mesh, repo2);
    const writes2 = writerFor(repo2);
    await writes2.reassign("ob-b", "actor-someone-else");
    expect(headEntries()).toHaveLength(5);
    inboxStore.markHandled("root", [headEntries()[4].id]);
    await writes2.reassign("ob-b", "root");
    expect(headEntries()).toHaveLength(6);
    inboxStore.markHandled("root", [headEntries()[5].id]);

    // The recurring B -> A must reach the inbox. Pre-fix its id was identical
    // to process 1's handled entry, so ON CONFLICT DO NOTHING swallowed it and
    // the actor was never woken about live work; the epoch in the dedupe key
    // keeps the recurrence a distinct entry. Replays within this process are
    // still suppressed.
    await writes2.reassign("ob-b", "actor-someone-else");
    expect(headEntries()).toHaveLength(7);
    expect(headEntries()[6].payload).toMatchObject({ obligationId: "ob-a" });

    db.close();
  });

  it("leaves a ready-head attention SQLite refused to the boot sweep, with the parent committed and later writes unaffected (#1306)", async () => {
    const db = new Database(":memory:");
    runMigrations(db);
    const inboxStore = new SqliteInboxRepository(db);
    const actors = new InMemoryActorRepository();
    const repo = new ObligationRepository(db);
    repo.setPrincipalKind((id) => (["root", "actor-b"].includes(id) ? "actor" : undefined));
    const capabilityGrants = new InMemoryCapabilityGrantStore();
    const experimentEnrollments = new InMemoryExperimentEnrollmentStore();
    const writer = createInProcessMeshWriter(db, {
      obligations: repo,
      inbox: inboxStore,
      actors,
      actorRuns: { completedFocusEntryCounts: () => new Map<string, number>() },
      grants: capabilityGrants,
      experiments: experimentEnrollments,
    });
    const { mesh } = setup({ inboxStore, actors, writer, capabilityGrants, experimentEnrollments });
    repo.setReadyHeadListener(async ({ ownerId, epoch, head, previousHeadId, sequence }) => {
      await mesh.deliverReadyHeadAttention(
        ownerId,
        head === null
          ? null
          : { id: head.id, intent: head.intent, responsive: head.effectiveResponsive },
        previousHeadId,
        sequence,
        epoch
      );
    });
    const headRows = () =>
      (
        db
          .prepare("SELECT payload_json FROM actor_inbox_entries WHERE actor_id = 'root'")
          .all() as { payload_json: string }[]
      )
        .map((row) => JSON.parse(row.payload_json) as { type?: string; obligationId?: string })
        .filter((payload) => payload.type === "obligation.ready_head")
        .map((payload) => payload.obligationId);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // SQLite refuses the valid attention row the production sink appends.
      db.exec(`CREATE TEMP TRIGGER refuse_ready_head BEFORE INSERT ON actor_inbox_entries
        WHEN json_extract(NEW.payload_json, '$.type') = 'obligation.ready_head'
        BEGIN SELECT RAISE(ABORT, 'refused ready-head row'); END`);
      const err = await writer
        .write("obligations.create", {
          obligation: { id: "ob-1", title: "Head", ownerId: "root", priority: 1 },
        })
        .then(
          () => null,
          (e: unknown) => e
        );
      expect(err).toBeInstanceOf(MeshWriteCommittedError);
      const committed = err as MeshWriteCommittedError;
      expect((committed.result as { id: string }).id).toBe("ob-1");
      expect(committed.failures.map((f) => (f as Error).message)).toEqual([
        "the owner's ready-head attention was not delivered",
      ]);
      expect(repo.get("ob-1")).not.toBeNull();
      expect(headRows()).toEqual([]);
      db.exec("DROP TRIGGER refuse_ready_head");

      // A later unrelated write resolves; nothing re-announces the lost head.
      await expect(
        writer.write("obligations.create", {
          obligation: { id: "ob-2", title: "Other", ownerId: "actor-b", priority: 1 },
        })
      ).resolves.toMatchObject({ id: "ob-2" });
      expect(headRows()).toEqual([]);

      // The boot sweep repairs it.
      await mesh.reconcileReadyHeads(repo);
      expect(headRows()).toEqual(["ob-1"]);
    } finally {
      warn.mockRestore();
      db.close();
    }
  });

  it("recovers a missed H->X->H recurrence after a handled boot repair, through production readyHeadRecords() reconciliation (#513)", async () => {
    const db = new Database(":memory:");
    runMigrations(db);
    const inboxStore = createMemoryInboxStore();
    const actors = new InMemoryActorRepository();
    const headEntries = () =>
      inboxStore.entries.filter(
        (entry) =>
          entry.actorId === "root" &&
          (entry.payload as { type?: string }).type === "obligation.ready_head"
      );

    // Process 1, boot: H is the derived head. Boot reconciliation over the
    // production readyHeadRecords() path appends the repair entry for this process;
    // the actor handles it, and a second reconcile pass over the unchanged head
    // within the same process stays silent.
    const repo1 = new ObligationRepository(db);
    repo1.setPrincipalKind((id) =>
      ["root", "actor-someone-else", "actor-b"].includes(id) ? "actor" : undefined
    );
    const mesh1 = setup({ inboxStore, actors });
    repo1.create({ id: "ob-h", title: "Head task", ownerId: "root", priority: 1 });
    await mesh1.mesh.reconcileReadyHeads(repo1);
    expect(headEntries()).toHaveLength(1);
    expect(headEntries()[0].payload).toMatchObject({ obligationId: "ob-h" });
    inboxStore.markHandled("root", [headEntries()[0].id]);
    await mesh1.mesh.reconcileReadyHeads(repo1);
    expect(headEntries()).toHaveLength(1);

    // Same generation, live path: X displaces H and the epoch-scoped live
    // entry delivers; the actor handles it too.
    repo1.setReadyHeadListener(async ({ ownerId, epoch, head, previousHeadId, sequence }) => {
      await mesh1.mesh.deliverReadyHeadAttention(
        ownerId,
        head === null ? null : { id: head.id, intent: head.intent },
        previousHeadId,
        sequence,
        epoch
      );
    });
    repo1.create({ id: "ob-x", title: "Displacer", ownerId: "root", priority: 0 });
    expect(headEntries()).toHaveLength(2);
    expect(headEntries()[1].payload).toMatchObject({ obligationId: "ob-x" });
    inboxStore.markHandled("root", [headEntries()[1].id]);

    // X completes, returning H to root, but its live attention append is lost
    // (e.g. listener unwired, or process crashes between commit and append).
    repo1.setReadyHeadListener(undefined);
    repo1.setTerminalStatus("ob-x", "done", null, null, "root");

    // Process 2 (restart): fresh repository and mesh over the same database
    // and inbox. Boot reconciliation reads readyHeadRecords() and scopes the repair
    // entry to the new process epoch. The repair id is distinct from Process 1's
    // handled repair id, so the recovery wake lands.
    const repo2 = new ObligationRepository(db);
    repo2.setPrincipalKind((id) =>
      ["root", "actor-someone-else", "actor-b"].includes(id) ? "actor" : undefined
    );
    const mesh2 = setup({ inboxStore, actors });
    await mesh2.mesh.reconcileReadyHeads(repo2);
    expect(headEntries()).toHaveLength(3);
    expect(headEntries()[2].id).not.toBe(headEntries()[0].id);
    expect(headEntries()[2].payload).toMatchObject({ obligationId: "ob-h" });

    // Repeated boots within Process 2 over the now-unchanged head stay silent.
    await mesh2.mesh.reconcileReadyHeads(repo2);
    expect(headEntries()).toHaveLength(3);

    db.close();
  });

  it("recovers a lost reassignment that returns H after a handled boot repair, through production readyHeadRecords() reconciliation (#513)", async () => {
    const db = new Database(":memory:");
    runMigrations(db);
    const inboxStore = createMemoryInboxStore();
    const actors = new InMemoryActorRepository();
    const headEntries = () =>
      inboxStore.entries.filter(
        (entry) =>
          entry.actorId === "root" &&
          (entry.payload as { type?: string }).type === "obligation.ready_head"
      );

    // Process 1, boot: H is the derived head. Boot reconciliation over the
    // production readyHeadRecords() path appends the repair entry for this process;
    // the actor handles it, and a second reconcile pass over the unchanged head
    // stays silent.
    const repo1 = new ObligationRepository(db);
    repo1.setPrincipalKind((id) =>
      ["root", "actor-someone-else", "actor-b"].includes(id) ? "actor" : undefined
    );
    const mesh1 = setup({ inboxStore, actors });
    repo1.create({ id: "ob-h", title: "Head task", ownerId: "root", priority: 1 });
    await mesh1.mesh.reconcileReadyHeads(repo1);
    expect(headEntries()).toHaveLength(1);
    expect(headEntries()[0].payload).toMatchObject({ obligationId: "ob-h" });
    inboxStore.markHandled("root", [headEntries()[0].id]);
    await mesh1.mesh.reconcileReadyHeads(repo1);
    expect(headEntries()).toHaveLength(1);

    // Same generation, live path: X displaces H and the epoch-scoped live
    // entry delivers; the actor handles it too.
    repo1.setReadyHeadListener(async ({ ownerId, epoch, head, previousHeadId, sequence }) => {
      await mesh1.mesh.deliverReadyHeadAttention(
        ownerId,
        head === null ? null : { id: head.id, intent: head.intent },
        previousHeadId,
        sequence,
        epoch
      );
    });
    repo1.create({ id: "ob-x", title: "Displacer", ownerId: "root", priority: 0 });
    expect(headEntries()).toHaveLength(2);
    expect(headEntries()[1].payload).toMatchObject({ obligationId: "ob-x" });
    inboxStore.markHandled("root", [headEntries()[1].id]);

    // Reassigning X from root to actor-b returns H to root, but its attention
    // append is lost — a listener failure, or the process dies between commit
    // and append.
    repo1.setReadyHeadListener(undefined);
    repo1.reassign("ob-x", "actor-b", "root");

    // Process 2 (restart): fresh repository and mesh over the same database
    // and inbox. Boot reconciliation reads readyHeadRecords() and scopes the repair
    // entry to the new process epoch, ensuring the repair id differs from the
    // pre-restart handled entry and the recovery wake lands.
    const repo2 = new ObligationRepository(db);
    repo2.setPrincipalKind((id) =>
      ["root", "actor-someone-else", "actor-b"].includes(id) ? "actor" : undefined
    );
    const mesh2 = setup({ inboxStore, actors });
    await mesh2.mesh.reconcileReadyHeads(repo2);
    expect(headEntries()).toHaveLength(3);
    expect(headEntries()[2].id).not.toBe(headEntries()[0].id);
    expect(headEntries()[2].payload).toMatchObject({ obligationId: "ob-h" });

    // Repeated boots over the now-unchanged head stay silent again.
    await mesh2.mesh.reconcileReadyHeads(repo2);
    expect(headEntries()).toHaveLength(3);

    db.close();
  });

  it("delivers at most one duplicate ready-head attention entry per restart when heads are unchanged, through production readyHeadRecords() reconciliation (#513)", async () => {
    const db = new Database(":memory:");
    runMigrations(db);
    const inboxStore = createMemoryInboxStore();
    const actors = new InMemoryActorRepository();
    const headEntries = () =>
      inboxStore.entries.filter(
        (entry) =>
          entry.actorId === "root" &&
          (entry.payload as { type?: string }).type === "obligation.ready_head"
      );

    // Process 1, boot: H is the derived head. Boot reconciliation appends
    // the initial repair entry; the actor handles it.
    const repo1 = new ObligationRepository(db);
    repo1.setPrincipalKind((id) =>
      ["root", "actor-someone-else", "actor-b"].includes(id) ? "actor" : undefined
    );
    const mesh1 = setup({ inboxStore, actors });
    repo1.create({
      id: "ob-h",
      title: "Responsive head task",
      ownerId: "root",
      priority: 1,
      responsive: true,
    });
    await mesh1.mesh.reconcileReadyHeads(repo1);
    expect(headEntries()).toHaveLength(1);
    expect(headEntries()[0].payload).toMatchObject({ priority: "responsive" });
    inboxStore.markHandled("root", [headEntries()[0].id]);

    // Repeated reconcile in Process 1 is silent.
    await mesh1.mesh.reconcileReadyHeads(repo1);
    expect(headEntries()).toHaveLength(1);

    // Process 2 (restart): H is unchanged across restart. In-memory state is
    // empty, so the owner receives at most one duplicate entry per the #513
    // operator ruling.
    const repo2 = new ObligationRepository(db);
    repo2.setPrincipalKind((id) =>
      ["root", "actor-someone-else", "actor-b"].includes(id) ? "actor" : undefined
    );
    const mesh2 = setup({ inboxStore, actors });
    await mesh2.mesh.reconcileReadyHeads(repo2);
    expect(headEntries()).toHaveLength(2);
    expect(headEntries()[1].payload).toMatchObject({
      obligationId: "ob-h",
      priority: "responsive",
    });

    // Subsequent reconcile passes in Process 2 remain silent (deduplicated
    // within the process).
    await mesh2.mesh.reconcileReadyHeads(repo2);
    expect(headEntries()).toHaveLength(2);

    db.close();
  });

  it("skips non-actor owners and retired actors during ready-head reconciliation", async () => {
    const inboxStore = createMemoryInboxStore();
    const { mesh, registry } = setup({ inboxStore });
    const retiredId = mesh.spawn({ charter: "worker", parentId: "root" });
    registry.patch(retiredId, { status: "retired" });

    const obligations = {
      readyHeadEpoch: "test-repository-epoch",
      readyHeadRecords: () => [
        { ownerId: "human:matt", headId: "ob-human", responsive: false },
        { ownerId: "system:cron", headId: "ob-sys", responsive: false },
        { ownerId: retiredId, headId: "ob-retired", responsive: false },
      ],
      get: (id: string) => ({ id, intent: null }),
    };

    await mesh.reconcileReadyHeads(obligations);
    expect(inboxStore.entries).toHaveLength(0);
  });

  it("delivers prerequisite-cancellation attention exactly once per (dependent, prerequisite) pair (#212)", async () => {
    const inboxStore = createMemoryInboxStore();
    const { mesh, tick } = setup({ inboxStore });
    const rootEntries = () => inboxStore.entries.filter((entry) => entry.actorId === "root");

    expect(await mesh.deliverPrerequisiteCancelledAttention("root", "dep-1", "gate-1")).toBe(true);
    await tick();

    const first = rootEntries();
    expect(first).toHaveLength(1);
    expect(first[0].source).toBe("obligation:dep-1");
    expect(first[0].payload).toMatchObject({
      type: "obligation.prerequisite_cancelled",
      obligationId: "dep-1",
      prerequisiteId: "gate-1",
    });

    // Replay of the exact same fact is a no-op.
    expect(await mesh.deliverPrerequisiteCancelledAttention("root", "dep-1", "gate-1")).toBe(false);
    expect(rootEntries()).toHaveLength(1);

    // A different prerequisite on the same dependent is genuinely new attention.
    expect(await mesh.deliverPrerequisiteCancelledAttention("root", "dep-1", "gate-2")).toBe(true);
    expect(rootEntries()).toHaveLength(2);
  });

  it("keeps prerequisite-cancellation attention distinct for id pairs that collide under a delimiter join (#212)", async () => {
    const inboxStore = createMemoryInboxStore();
    const { mesh, tick } = setup({ inboxStore });
    const rootEntries = () => inboxStore.entries.filter((entry) => entry.actorId === "root");

    // An obligation id is only required to be non-empty, so `:` is legal
    // inside one. Joining the pair on a fixed separator collapses
    // `("a:b", "c")` and `("a", "b:c")` onto one dedupe key, which for a
    // one-shot notice means one dependent's repair prompt silently
    // suppressing the other's.
    expect(await mesh.deliverPrerequisiteCancelledAttention("root", "a:b", "c")).toBe(true);
    expect(await mesh.deliverPrerequisiteCancelledAttention("root", "a", "b:c")).toBe(true);
    await tick();

    expect(rootEntries()).toHaveLength(2);
    expect(rootEntries().map((entry) => entry.payload)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ obligationId: "a:b", prerequisiteId: "c" }),
        expect.objectContaining({ obligationId: "a", prerequisiteId: "b:c" }),
      ])
    );
  });

  it("does not deliver prerequisite-cancellation attention to a retired actor", async () => {
    const inboxStore = createMemoryInboxStore();
    const { mesh, registry } = setup({ inboxStore });
    const id = mesh.spawn({ charter: "worker", parentId: "root" });
    registry.patch(id, { status: "retired" });

    expect(await mesh.deliverPrerequisiteCancelledAttention(id, "dep-1", "gate-1")).toBe(false);
    expect(inboxStore.entries.filter((entry) => entry.actorId === id)).toHaveLength(0);
  });

  it("reconciles missing prerequisite-cancellation attention on boot and is idempotent on repeat (#212)", async () => {
    const inboxStore = createMemoryInboxStore();
    const { mesh, fake, tick } = setup({ inboxStore });
    const rootEntries = () => inboxStore.entries.filter((entry) => entry.actorId === "root");

    const obligations = {
      listPrerequisiteCancellationAttention: () => [
        { dependentId: "dep-1", dependentOwnerId: "root", prerequisiteId: "gate-1" },
      ],
    };

    expect(rootEntries()).toHaveLength(0);

    await mesh.reconcileCancelledPrerequisiteAttention(obligations);
    await tick();

    expect(rootEntries()).toHaveLength(1);
    expect(rootEntries()[0].source).toBe("obligation:dep-1");
    expect(rootEntries()[0].payload).toMatchObject({
      type: "obligation.prerequisite_cancelled",
      obligationId: "dep-1",
      prerequisiteId: "gate-1",
    });
    expect(fake("root").calls.length).toBeGreaterThan(0);

    const callCountBefore = fake("root").calls.length;
    await mesh.reconcileCancelledPrerequisiteAttention(obligations);
    await tick();

    expect(rootEntries()).toHaveLength(1);
    expect(fake("root").calls.length).toBe(callCountBefore);
  });

  it("skips non-actor owners and retired actors during prerequisite-cancellation reconciliation", async () => {
    const inboxStore = createMemoryInboxStore();
    const { mesh, registry } = setup({ inboxStore });
    const retiredId = mesh.spawn({ charter: "worker", parentId: "root" });
    registry.patch(retiredId, { status: "retired" });

    const obligations = {
      listPrerequisiteCancellationAttention: () => [
        { dependentId: "dep-human", dependentOwnerId: "human:matt", prerequisiteId: "gate" },
        { dependentId: "dep-sys", dependentOwnerId: "system:cron", prerequisiteId: "gate" },
        { dependentId: "dep-retired", dependentOwnerId: retiredId, prerequisiteId: "gate" },
      ],
    };

    await mesh.reconcileCancelledPrerequisiteAttention(obligations);
    expect(inboxStore.entries).toHaveLength(0);
  });

  it("re-queues an actor that leaves inbox work unhandled, and stops once the inbox drains", async () => {
    const inboxStore = createMemoryInboxStore();
    // Handle exactly one entry per run so the actor deliberately under-drains,
    // which is the deferral pattern the inbox contract is meant to support.
    const { mesh, fake, tick } = setup({
      inboxStore,
      createActor: undefined,
    });
    inboxStore.append([
      { actorId: "root", source: "mesh:a", payload: payload("mesh.message") },
      { actorId: "root", source: "mesh:b", payload: payload("mesh.message") },
      { actorId: "root", source: "mesh:c", payload: payload("mesh.message") },
    ]);

    const handleOne = () => {
      const next = inboxStore.list("root").entries[0];
      if (!next) return 0;
      mesh.selectInboxEntries("root", [next.id]);
      inboxStore.markHandled("root", [next.id]);
      mesh.inboxHandled("root");
      return inboxStore.countUnhandled("root");
    };

    expect(handleOne()).toBe(2);
    await tick();
    expect(fake("root").calls.length).toBeGreaterThan(0);

    const afterFirst = fake("root").calls.length;
    expect(handleOne()).toBe(1);
    await tick();
    expect(fake("root").calls.length).toBeGreaterThan(afterFirst);

    // Draining the last entry must NOT schedule another run: an empty inbox is
    // the termination condition, otherwise the actor spins forever.
    const afterSecond = fake("root").calls.length;
    expect(handleOne()).toBe(0);
    await tick();
    expect(fake("root").calls).toHaveLength(afterSecond);
  });

  it("delivers a system.disk event to the system subscriber as responsive inbox work", async () => {
    const inboxStore = createMemoryInboxStore();
    const { mesh, fake, tick } = setup({ inboxStore });
    mesh.subscribeEventSource("system:events", "root", "root");

    await deliverCanonicalEvent(mesh, "system:events", "disk low", {
      payload: {
        type: "system.disk",
        priority: "responsive",
        volume: "/",
        freeBytes: 1024,
      },
      priority: "responsive",
    });
    await tick();

    expect(inboxStore.entries).toEqual([
      expect.objectContaining({
        actorId: "root",
        source: "system:events",
        payload: expect.objectContaining({
          type: "system.disk",
          priority: "responsive",
          volume: "/",
        }),
      }),
    ]);
    expect(fake("root").calls).toHaveLength(1);
  });

  it("durably holds normal GitHub and cron work for a voice session, then releases it once", async () => {
    const inboxStore = createMemoryInboxStore();
    let voiceActive = true;
    const { mesh, fake, tick } = setup({
      inboxStore,
      isVoiceSessionActive: () => voiceActive,
    });
    const worker = mesh.spawn({ charter: "worker", parentId: "root" });

    const [github] = inboxStore.append([
      {
        actorId: worker,
        source: "github:example/repo",
        payload: { type: "github.issue" },
      },
    ]);
    expect(await mesh.dispatch(worker)).toBe(false);
    mesh.deliverWake(worker, "cron maintenance");
    await tick();

    expect(github?.handledAt).toBeNull();
    expect(
      inboxStore.entries.filter((entry) => entry.actorId === worker && !entry.handledAt)
    ).toHaveLength(2);
    expect(fake(worker).calls).toHaveLength(0);
    expect(() => mesh.selectInboxEntries(worker, [github?.id ?? "missing"])).toThrow(
      "ordinary inbox work is held"
    );

    // A voice memo remains responsive even though normal work is held.
    expect(
      mesh.sendMessage(
        worker,
        "🎙️ [voice memo — reply for the ear]: status?",
        TEST_USER_ID,
        "voice-a",
        undefined,
        { voice: true }
      )
    ).toEqual({
      delivered: true,
    });
    await tick();
    expect(fake(worker).calls).toHaveLength(1);

    voiceActive = false;
    expect(mesh.notifyVoiceSessionEnded(worker)).toBe(true);
    await tick();
    const callsAfterRelease = fake(worker).calls.length;
    expect(callsAfterRelease).toBeGreaterThan(1);

    // The registry calls this method once per ended session; a new session end
    // is not inferred from the remaining durable work.
    expect(
      inboxStore.entries.filter((entry) => entry.actorId === worker && !entry.handledAt)
    ).toHaveLength(3);
  });

  it("transfers the same voice session to a held active actor with bounded context", async () => {
    const inboxStore = createMemoryInboxStore();
    let holder = "";
    const controls: Array<[string, string]> = [];
    const context = [
      {
        id: "one",
        ts: "2026-01-01T00:00:01.000Z",
        senderId: "00000000-0000-4000-8000-000000000001",
        recipientId: "source",
        body: "first durable memo",
        sessionId: "walkie-session",
        responsive: null,
      },
      {
        id: "two",
        ts: "2026-01-01T00:00:02.000Z",
        senderId: "source",
        recipientId: "00000000-0000-4000-8000-000000000001",
        body: "second durable reply",
        sessionId: "walkie-session",
        responsive: null,
      },
    ];
    const transferLogs: Array<Record<string, unknown>> = [];
    const { mesh, fake, tick } = setup({
      inboxStore,
      isVoiceSessionActive: (actorId) => actorId === holder,
      voiceTransferLogger: captureLogger(transferLogs),
      voiceSessionTransfer: {
        activeSessionFor: (actorId) => {
          if (actorId !== holder) throw new Error("caller does not hold an active voice session");
          return { sessionId: "walkie-session", principalId: TEST_USER_ID };
        },
        transferActiveSession: (fromActorId, targetActorId) => {
          if (fromActorId !== holder)
            throw new Error("caller does not hold an active voice session");
          holder = targetActorId;
          return "walkie-session";
        },
        revertActiveSessionTransfer: (sessionId, fromActorId, targetActorId) => {
          expect(sessionId).toBe("walkie-session");
          expect(holder).toBe(targetActorId);
          holder = fromActorId;
        },
        notifySessionTransferred: (sessionId, targetActorId) =>
          controls.push([sessionId, targetActorId]),
      },
      listVoiceSessionChat: (sessionId) => (sessionId === "walkie-session" ? context : []),
    });
    const source = mesh.spawn({ charter: "source", parentId: "root" });
    const target = mesh.spawn({ charter: "target", parentId: source });
    holder = source;

    const [sourceNormal] = inboxStore.append([
      { actorId: source, source: "github:MEK-Org/rusa", payload: { type: "github.issue" } },
    ]);
    expect(await mesh.dispatch(source)).toBe(false);

    const result = mesh.transferVoiceSession(source, target, "take over the review");
    expect(result).toEqual({ sessionId: "walkie-session", targetActorId: target });
    expect(controls).toEqual([["walkie-session", target]]);
    const transferLog = transferLogs.find((entry) => entry.event === "voice_session_transfer");
    expect(transferLog).toMatchObject({
      event: "voice_session_transfer",
      outcome: "control_scheduled",
      sessionId: "walkie-session",
      sourceActorId: source,
      targetActorId: target,
    });
    expect(JSON.stringify(transferLog)).not.toContain("take over the review");

    const handoff = inboxStore.entries.find(
      (entry) => entry.actorId === target && entry.payload.type === "voice.transfer"
    );
    expect(handoff?.payload.priority).toBe("responsive");
    expect(String(handoff?.payload.context)).toContain("first durable memo");
    expect(String(handoff?.payload.context).indexOf("first durable memo")).toBeLessThan(
      String(handoff?.payload.context).indexOf("second durable reply")
    );
    expect(String(handoff?.payload.context)).toContain("take over the review");
    expect(sourceNormal?.handledAt).toBeNull();

    // Rebinding releases the source's held ordinary work exactly through the
    // existing session-end path, while the recipient's normal work stays held.
    await tick();
    expect(fake(source).calls.length).toBeGreaterThan(0);
    const targetCallsBeforeRelease = fake(target).calls.length;
    inboxStore.append([
      { actorId: target, source: "github:MEK-Org/rusa", payload: { type: "github.issue" } },
    ]);
    expect(await mesh.dispatch(target)).toBe(false);
    holder = "";
    expect(mesh.notifyVoiceSessionEnded(target)).toBe(true);
    await tick();
    expect(fake(target).calls.length).toBeGreaterThan(targetCallsBeforeRelease);
  });

  it("refuses voice transfer to self, a retired target, or an unheld actor", () => {
    let holder = "";
    const { mesh } = setup({
      isVoiceSessionActive: (actorId) => actorId === holder,
      voiceSessionTransfer: {
        activeSessionFor: () => ({ sessionId: "walkie-session", principalId: TEST_USER_ID }),
        transferActiveSession: (_fromActorId, targetActorId) => {
          holder = targetActorId;
          return "walkie-session";
        },
        revertActiveSessionTransfer: () => {},
        notifySessionTransferred: () => {},
      },
    });
    const source = mesh.spawn({ charter: "source", parentId: "root" });
    const heldTarget = mesh.spawn({ charter: "target", parentId: source });
    const unheld = mesh.spawn({ charter: "unheld", parentId: "root" });
    holder = source;

    expect(() => mesh.transferVoiceSession(source, source)).toThrow("itself");
    expect(() => mesh.transferVoiceSession(source, unheld)).toThrow("not a handle held");
    mesh.retire(heldTarget);
    expect(() => mesh.transferVoiceSession(source, heldTarget)).toThrow("retired");
  });

  it("rolls a transferred lease back when the durable handoff write fails", () => {
    let holder = "";
    const backingStore = createMemoryInboxStore();
    const failingInbox: InboxRepository = {
      ...backingStore,
      append: () => {
        throw new Error("disk full");
      },
    };
    const { mesh } = setup({
      inboxStore: failingInbox,
      isVoiceSessionActive: (actorId) => actorId === holder,
      voiceSessionTransfer: {
        activeSessionFor: (actorId) => {
          if (actorId !== holder) throw new Error("caller does not hold an active voice session");
          return { sessionId: "walkie-session", principalId: TEST_USER_ID };
        },
        transferActiveSession: (fromActorId, targetActorId) => {
          if (fromActorId !== holder)
            throw new Error("caller does not hold an active voice session");
          holder = targetActorId;
          return "walkie-session";
        },
        revertActiveSessionTransfer: (sessionId, fromActorId, targetActorId) => {
          expect(sessionId).toBe("walkie-session");
          expect(holder).toBe(targetActorId);
          holder = fromActorId;
        },
        notifySessionTransferred: () => {
          throw new Error("must not notify after a failed durable handoff");
        },
      },
    });
    const source = mesh.spawn({ charter: "source", parentId: "root" });
    const target = mesh.spawn({ charter: "target", parentId: source });
    holder = source;

    expect(() => mesh.transferVoiceSession(source, target)).toThrow("disk full");
    expect(holder).toBe(source);
    expect(backingStore.entries).toEqual([]);
  });

  it("defers a normal run queued before voice authority opens at final admission", async () => {
    const inboxStore = createMemoryInboxStore();
    let voiceActive = false;
    let launch!: () => void;
    const { mesh, fake, tick } = setup({
      inboxStore,
      isVoiceSessionActive: () => voiceActive,
      providerGate: (fn, candidates) => {
        let started = false;
        let resolve!: (value: unknown) => void;
        let reject!: (reason?: unknown) => void;
        const result = new Promise<unknown>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        launch = () => {
          started = true;
          void fn(candidates[0] ?? { provider: "fake" }).then(resolve, reject);
        };
        return {
          result: result as Promise<never>,
          get started() {
            return started;
          },
          promote: launch,
          cancel: () => false,
        };
      },
    });
    const worker = mesh.spawn({ charter: "worker", parentId: "root" });

    mesh.sendMessage(worker, "ordinary work", "root");
    await tick();
    expect(mesh.activeRunState(worker)?.phase).toBe("queued");

    // The ordinary opportunity passed its earlier preflight but has not yet
    // started. Opening walkie authority here must block its provider launch.
    voiceActive = true;
    launch();
    await tick();

    expect(fake(worker).calls).toHaveLength(0);
    expect(inboxStore.entries.find((entry) => entry.actorId === worker)?.handledAt).toBeNull();
    expect(mesh.activeRunState(worker)).toBeNull();
  });

  it("preempts an active run for durable responsive inbox work and runs the replacement", async () => {
    const inboxStore = createMemoryInboxStore();
    const events: MeshEventInput[] = [];
    let resolveFirst!: (result: Partial<RunResult>) => void;
    let firstSignal: AbortSignal | undefined;
    let runIndex = 0;
    const provider = new FakeProvider((opts) => {
      if (runIndex++ === 0) {
        firstSignal = opts.signal;
        return new Promise<Partial<RunResult>>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return { success: true, exitCode: 0, output: "responsive work handled" };
    });
    const { mesh, fake, tick } = setup({
      inboxStore,
      events: (event) => events.push(event),
      sharedProvider: provider,
    });
    const worker = mesh.spawn({ charter: "worker", parentId: "root" });

    inboxStore.append([{ actorId: worker, source: "mesh:root", payload: payload("mesh.message") }]);
    mesh.dispatch(worker);
    await tick();
    expect(fake(worker).calls).toHaveLength(1);
    expect(firstSignal?.aborted).toBe(false);

    const [responsive] = inboxStore.append([
      {
        actorId: worker,
        source: "system:events",
        payload: { type: "system.disk", priority: "responsive" },
      },
    ]);
    mesh.dispatch(worker);

    expect(firstSignal?.aborted).toBe(true);
    expect(firstSignal?.reason).toBe("interrupt:responsive-notification");
    expect(responsive?.handledAt).toBeNull();
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "run_preempted",
        actorId: worker,
        detail: "running",
        payload: JSON.stringify({ reason: "responsive_notification" }),
      })
    );

    resolveFirst({
      success: false,
      exitCode: 143,
      cancelled: true,
      interrupted: true,
      output: "[Task interrupted by responsive-notification]",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(fake(worker).calls).toHaveLength(2);

    // Assert the inbox seam preserves both the old unhandled and new responsive entries
    const unhandled = inboxStore.entries.filter((e) => e.actorId === worker && !e.handledAt);
    expect(unhandled).toHaveLength(2);
    expect(unhandled.map((e) => e.payload.type)).toEqual(["mesh.message", "system.disk"]);
  });

  it("keeps the normal responsive preemption while shadowing a redacted Choice decision", async () => {
    const inboxStore = createMemoryInboxStore();
    const events: MeshEventInput[] = [];
    let firstSignal: AbortSignal | undefined;
    const provider = new FakeProvider((opts) => {
      firstSignal = opts.signal;
      return new Promise<Partial<RunResult>>(() => {});
    });
    const classifier = new ShadowResponsiveInterruptionClassifier({
      threshold: 0.8,
      client: {
        decide: async (request) => ({
          interruptProbability: 0.95,
          rationale: "the arriving message reverses the selected work",
          matchedCandidateIds: request.input.candidateEntryIds.slice(0, 1),
        }),
      },
    });
    const { mesh, tick } = setup({
      inboxStore,
      events: (event) => events.push(event),
      sharedProvider: provider,
      responsiveInterruption: classifier,
    });
    const worker = mesh.spawn({ charter: "worker", parentId: "root" });

    inboxStore.append([{ actorId: worker, source: "mesh:root", payload: payload("mesh.message") }]);
    mesh.dispatch(worker);
    await tick();
    expect(firstSignal?.aborted).toBe(false);

    mesh.sendMessage(worker, "private operator body", TEST_USER_ID, "session-1");
    expect(firstSignal?.reason).toBe("interrupt:responsive-notification");
    await vi.advanceTimersByTimeAsync(0);

    const shadow = events.find((event) => event.kind === "responsive_interruption_shadow");
    expect(shadow).toEqual(
      expect.objectContaining({
        actorId: worker,
        detail: "shadow",
      })
    );
    expect(shadow?.payload).toContain('"outcome":"interrupt"');
    expect(shadow?.payload).not.toContain("private operator body");
  });

  it("shadows each row of a mixed batch at its own stored baseline (#829)", async () => {
    const inboxStore = createMemoryInboxStore();
    const events: MeshEventInput[] = [];
    let firstSignal: AbortSignal | undefined;
    const provider = new FakeProvider((opts) => {
      firstSignal = opts.signal;
      return new Promise<Partial<RunResult>>(() => {});
    });
    const classifier = new ShadowResponsiveInterruptionClassifier({
      threshold: 0.8,
      client: {
        decide: async () => ({ interruptProbability: 0.1, rationale: "", matchedCandidateIds: [] }),
      },
    });
    const { mesh, tick } = setup({
      inboxStore,
      events: (event) => events.push(event),
      sharedProvider: provider,
      responsiveInterruption: classifier,
    });
    const worker = mesh.spawn({ charter: "worker", parentId: "root" });
    inboxStore.append([{ actorId: worker, source: "mesh:root", payload: payload("mesh.message") }]);
    mesh.dispatch(worker);
    await tick();

    // One append, one dispatch: a joining Room notice beside a legacy responsive row.
    inboxStore.append([
      {
        actorId: worker,
        source: "room:entry",
        payload: {
          type: "room.human_entry",
          version: 1,
          priority: "responsive",
          interruption: "join",
          episodeId: "episode-1",
          principalId: "principal-1",
        },
      },
      {
        actorId: worker,
        source: "mesh:root",
        payload: { type: "mesh.message", priority: "responsive" },
      },
    ]);
    await vi.advanceTimersByTimeAsync(0);

    expect(firstSignal?.reason).toBe("interrupt:responsive-notification");
    const baselines = events
      .filter((event) => event.kind === "responsive_interruption_shadow")
      .map((event) => JSON.parse(event.payload ?? "{}").baseline)
      .sort();
    expect(baselines).toEqual(["interrupt", "queue"]);
  });

  it("leaves the dispatch path untouched when no classifier is configured", async () => {
    // The seam is described as inert without a classifier, so the thing to pin
    // is the wiring rather than the absence of events: a mesh that wires the
    // hook unconditionally makes `RunManager` collect rows and strands the
    // default path's early exit in every deployment, none of which has one.
    const base = createMemoryInboxStore();
    let responsiveLists = 0;
    const inboxStore: typeof base = {
      ...base,
      list: (actorId, options = {}) => {
        if (options.responsiveOnly) responsiveLists++;
        // Page the responsive scan one row at a time, as the real repository
        // does past its limit, so a caller that cannot exit early pays for it.
        const page = base.list(actorId, { ...options, limit: undefined });
        if (!options.responsiveOnly) return page;
        const start = options.cursor ? Number(options.cursor) : 0;
        const entries = page.entries.slice(start, start + 1);
        return {
          ...page,
          entries,
          nextCursor: start + 1 < page.entries.length ? String(start + 1) : null,
        };
      },
    };

    const events: MeshEventInput[] = [];
    const provider = new FakeProvider(() => new Promise<Partial<RunResult>>(() => {}));
    const { mesh, tick } = setup({
      inboxStore,
      events: (event) => events.push(event),
      sharedProvider: provider,
    });
    const worker = mesh.spawn({ charter: "worker", parentId: "root" });

    // Newest first, so the voice memo is the first row the scan reads and a
    // deployment with no observer has both its answers after one page.
    mesh.sendMessage(worker, "older operator body", TEST_USER_ID, "session-1");
    await tick();

    // Measure the voice memo's own dispatch: it is the newest row, so the scan
    // has both its answers after one page and stops. A collecting deployment
    // has to read the older row too, and pays a page for it.
    responsiveLists = 0;
    mesh.sendMessage(worker, "voice body", TEST_USER_ID, "session-1", undefined, { voice: true });
    await tick();
    await vi.advanceTimersByTimeAsync(0);

    expect(events.some((event) => event.kind === "responsive_interruption_shadow")).toBe(false);
    expect(responsiveLists).toBe(1);
  });

  it("surfaces the shadow verdict as a reaction on the chat message that arrived", async () => {
    // Shadow mode changes no scheduling, so the reaction is the only place an
    // operator sees a prediction in time to say it is wrong. It has to land on
    // the arriving message itself, carrying the verdict's own emoji.
    const inboxStore = createMemoryInboxStore();
    const reactions: Array<{ messageName: string; emoji: string }> = [];
    const provider = new FakeProvider(() => new Promise<Partial<RunResult>>(() => {}));
    const classifier = new ShadowResponsiveInterruptionClassifier({
      threshold: 0.8,
      client: {
        decide: async () => ({ interruptProbability: 0.95 }),
      },
    });
    const { mesh, tick } = setup({
      inboxStore,
      sharedProvider: provider,
      responsiveInterruption: classifier,
      reactToChatMessage: async (messageName, emoji) => {
        reactions.push({ messageName, emoji });
      },
    });
    const worker = mesh.spawn({ charter: "worker", parentId: "root" });

    inboxStore.append([{ actorId: worker, source: "mesh:root", payload: payload("mesh.message") }]);
    mesh.dispatch(worker);
    await tick();

    inboxStore.append([
      {
        actorId: worker,
        source: "chat_space:spaces/S",
        payload: {
          type: "gchat.message",
          messageName: "spaces/S/messages/M",
          priority: "responsive",
        },
      },
    ]);
    mesh.dispatch(worker);
    await tick();
    await vi.advanceTimersByTimeAsync(0);

    expect(reactions).toEqual([
      { messageName: "spaces/S/messages/M", emoji: SHADOW_INTERRUPT_EMOJI },
    ]);
  });

  it("reacts with queue below the threshold and audits the original probability", async () => {
    // The reaction and audit outcome agree; the probability remains available.
    const inboxStore = createMemoryInboxStore();
    const events: MeshEventInput[] = [];
    const reactions: Array<{ messageName: string; emoji: string }> = [];
    const provider = new FakeProvider(() => new Promise<Partial<RunResult>>(() => {}));
    const classifier = new ShadowResponsiveInterruptionClassifier({
      threshold: 0.5,
      client: {
        decide: async () => ({ interruptProbability: 0.2 }),
      },
    });
    const { mesh, tick } = setup({
      inboxStore,
      events: (event) => events.push(event),
      sharedProvider: provider,
      responsiveInterruption: classifier,
      reactToChatMessage: async (messageName, emoji) => {
        reactions.push({ messageName, emoji });
      },
    });
    const worker = mesh.spawn({ charter: "worker", parentId: "root" });

    inboxStore.append([{ actorId: worker, source: "mesh:root", payload: payload("mesh.message") }]);
    mesh.dispatch(worker);
    await tick();
    inboxStore.append([
      {
        actorId: worker,
        source: "chat_space:spaces/S",
        payload: {
          type: "gchat.message",
          messageName: "spaces/S/messages/M",
          priority: "responsive",
        },
      },
    ]);
    mesh.dispatch(worker);
    await tick();
    await vi.advanceTimersByTimeAsync(0);

    expect(reactions).toEqual([{ messageName: "spaces/S/messages/M", emoji: SHADOW_QUEUE_EMOJI }]);
    const shadow = events.filter((event) => event.kind === "responsive_interruption_shadow");
    expect(shadow).toHaveLength(1);
    expect(JSON.parse(shadow[0]?.payload ?? "{}").decision).toMatchObject({
      outcome: "queue",
      reason: "below_threshold",
      interruptProbability: 0.2,
      threshold: 0.5,
    });
  });

  it("posts no reaction when no classifier is configured", async () => {
    // The gate is the classifier itself: a default install has none, so it
    // must not touch the operator's chat space at all.
    const inboxStore = createMemoryInboxStore();
    const reactions: string[] = [];
    const provider = new FakeProvider(() => new Promise<Partial<RunResult>>(() => {}));
    const { mesh, tick } = setup({
      inboxStore,
      sharedProvider: provider,
      reactToChatMessage: async (messageName) => {
        reactions.push(messageName);
      },
    });
    const worker = mesh.spawn({ charter: "worker", parentId: "root" });

    inboxStore.append([{ actorId: worker, source: "mesh:root", payload: payload("mesh.message") }]);
    mesh.dispatch(worker);
    await tick();
    inboxStore.append([
      {
        actorId: worker,
        source: "chat_space:spaces/S",
        payload: {
          type: "gchat.message",
          messageName: "spaces/S/messages/M",
          priority: "responsive",
        },
      },
    ]);
    mesh.dispatch(worker);
    await tick();
    await vi.advanceTimersByTimeAsync(0);

    expect(reactions).toEqual([]);
  });

  it("posts no reaction when the classifier failed to reach a verdict", async () => {
    // A client error is not a prediction of queue. Showing it as ❌ would put
    // a judgement nobody made in front of the operator; the audit row alone
    // records the failure.
    const inboxStore = createMemoryInboxStore();
    const events: MeshEventInput[] = [];
    const reactions: string[] = [];
    const provider = new FakeProvider(() => new Promise<Partial<RunResult>>(() => {}));
    const classifier = new ShadowResponsiveInterruptionClassifier({
      threshold: 0.8,
      client: {
        decide: async () => {
          throw new Error("decision service unavailable");
        },
      },
    });
    const { mesh, tick } = setup({
      inboxStore,
      events: (event) => events.push(event),
      sharedProvider: provider,
      responsiveInterruption: classifier,
      reactToChatMessage: async (messageName) => {
        reactions.push(messageName);
      },
    });
    const worker = mesh.spawn({ charter: "worker", parentId: "root" });

    inboxStore.append([{ actorId: worker, source: "mesh:root", payload: payload("mesh.message") }]);
    mesh.dispatch(worker);
    await tick();
    inboxStore.append([
      {
        actorId: worker,
        source: "chat_space:spaces/S",
        payload: {
          type: "gchat.message",
          messageName: "spaces/S/messages/M",
          priority: "responsive",
        },
      },
    ]);
    mesh.dispatch(worker);
    await tick();
    await vi.advanceTimersByTimeAsync(0);

    expect(reactions).toEqual([]);
    const shadow = events.filter((event) => event.kind === "responsive_interruption_shadow");
    expect(shadow).toHaveLength(1);
    expect(shadow[0]?.payload).toContain('"reason":"client_error"');
  });

  it("still records the shadow observation when the reaction cannot be posted", async () => {
    // A chat space the bot cannot react in must not cost the measurement the
    // feature exists to collect; the audit row is the durable record.
    const inboxStore = createMemoryInboxStore();
    const events: MeshEventInput[] = [];
    const provider = new FakeProvider(() => new Promise<Partial<RunResult>>(() => {}));
    const classifier = new ShadowResponsiveInterruptionClassifier({
      threshold: 0.8,
      client: { decide: async () => ({ interruptProbability: 0.05 }) },
    });
    const { mesh, tick } = setup({
      inboxStore,
      events: (event) => events.push(event),
      sharedProvider: provider,
      responsiveInterruption: classifier,
      reactToChatMessage: async () => {
        throw new Error("bot is not a member of this space");
      },
    });
    const worker = mesh.spawn({ charter: "worker", parentId: "root" });

    inboxStore.append([{ actorId: worker, source: "mesh:root", payload: payload("mesh.message") }]);
    mesh.dispatch(worker);
    await tick();
    inboxStore.append([
      {
        actorId: worker,
        source: "chat_space:spaces/S",
        payload: {
          type: "gchat.message",
          messageName: "spaces/S/messages/M",
          priority: "responsive",
        },
      },
    ]);
    mesh.dispatch(worker);
    await tick();
    await vi.advanceTimersByTimeAsync(0);

    const shadow = events.filter((event) => event.kind === "responsive_interruption_shadow");
    expect(shadow).toHaveLength(1);
    expect(shadow[0]?.payload).toContain('"outcome":"queue"');
  });

  it("observes each arriving responsive row once across repeated delivery pokes", async () => {
    const inboxStore = createMemoryInboxStore();
    const events: MeshEventInput[] = [];
    const provider = new FakeProvider(() => new Promise<Partial<RunResult>>(() => {}));
    const classifier = new ShadowResponsiveInterruptionClassifier({
      threshold: 0.8,
      client: {
        decide: async (request) => ({
          interruptProbability: 0.95,
          rationale: "the arriving message reverses the selected work",
          matchedCandidateIds: request.input.candidateEntryIds.slice(0, 1),
        }),
      },
    });
    const { mesh, tick } = setup({
      inboxStore,
      events: (event) => events.push(event),
      sharedProvider: provider,
      responsiveInterruption: classifier,
    });
    const worker = mesh.spawn({ charter: "worker", parentId: "root" });

    // Start a background run on worker so it is actively running
    inboxStore.append([{ actorId: worker, source: "mesh:root", payload: payload("mesh.message") }]);
    mesh.dispatch(worker);
    await tick();

    // Repeated delivery pokes arrive while worker is running
    mesh.sendMessage(worker, "first operator body", TEST_USER_ID, "session-1");
    await tick();
    mesh.sendMessage(worker, "second operator body", TEST_USER_ID, "session-1");
    await tick();
    await vi.advanceTimersByTimeAsync(0);

    const observed = events
      .filter((event) => event.kind === "responsive_interruption_shadow")
      .map((event) => JSON.parse(event.payload ?? "{}").decision.incomingEntryId as string);
    expect(observed).toHaveLength(new Set(observed).size);
    expect(observed).toHaveLength(2);
  });

  it("evaluates JEV only when responsive item arrives while target actor is actively running vs idle vs queued (local actor)", async () => {
    const inboxStore = createMemoryInboxStore();
    const events: MeshEventInput[] = [];
    let resolveWorker1!: (result: Partial<RunResult>) => void;
    let resolveWorker2!: (result: Partial<RunResult>) => void;
    let jevEvaluations = 0;
    const classifier = new ShadowResponsiveInterruptionClassifier({
      threshold: 0.5,
      client: {
        decide: async (request) => {
          jevEvaluations++;
          return {
            interruptProbability: 0.9,
            matchedCandidateIds: request.input.candidateEntryIds.slice(0, 1),
          };
        },
      },
    });

    let runCount = 0;
    const provider = new FakeProvider(() => {
      runCount++;
      if (runCount === 1) {
        return new Promise<Partial<RunResult>>((resolve) => {
          resolveWorker1 = resolve;
        });
      }
      return new Promise<Partial<RunResult>>((resolve) => {
        resolveWorker2 = resolve;
      });
    });

    const { mesh, tick } = setup({
      inboxStore,
      events: (event) => events.push(event),
      sharedProvider: provider,
      responsiveInterruption: classifier,
      maxConcurrent: 1,
    });

    const w1 = mesh.spawn({ charter: "worker 1", parentId: "root" });
    const w2 = mesh.spawn({ charter: "worker 2", parentId: "root" });
    const w3 = mesh.spawn({ charter: "worker 3", parentId: "root" });

    // 1. Idle state: w3 is idle when responsive message arrives
    mesh.sendMessage(w3, "hello idle w3", TEST_USER_ID, "session-3");
    await tick();
    await vi.advanceTimersByTimeAsync(0);

    // JEV should NOT evaluate for idle actor
    expect(jevEvaluations).toBe(0);
    expect(events.filter((e) => e.kind === "responsive_interruption_shadow")).toHaveLength(0);

    // 2. Queued state: w1 runs an ORDINARY run, filling the maxConcurrent: 1 slot
    inboxStore.append([{ actorId: w1, source: "mesh:root", payload: payload("mesh.message") }]);
    mesh.dispatch(w1);
    await tick();

    // Now w2 starts an ordinary run; because maxConcurrent is 1 and w1 holds it, w2 is queued
    inboxStore.append([{ actorId: w2, source: "mesh:root", payload: payload("mesh.message") }]);
    mesh.dispatch(w2);
    await tick();

    // Send responsive message to w2 while w2 is queued behind w1
    mesh.sendMessage(w2, "hello queued w2", TEST_USER_ID, "session-2");
    await tick();
    await vi.advanceTimersByTimeAsync(0);

    // JEV should NOT evaluate for queued actor
    expect(jevEvaluations).toBe(0);
    expect(events.filter((e) => e.kind === "responsive_interruption_shadow")).toHaveLength(0);

    // 3. Running state: send responsive message to w1 while w1 is actively running
    mesh.sendMessage(w1, "hello running w1", TEST_USER_ID, "session-1");
    await tick();
    await vi.advanceTimersByTimeAsync(0);

    // JEV SHOULD evaluate for running actor
    expect(jevEvaluations).toBe(1);
    const shadowEvents = events.filter((e) => e.kind === "responsive_interruption_shadow");
    expect(shadowEvents).toHaveLength(1);
    expect(JSON.parse(shadowEvents[0].payload ?? "{}").decision.outcome).toBe("interrupt");

    // Clean up held runs
    resolveWorker1({ success: true, exitCode: 0, output: "done" });
    await tick();
    resolveWorker2({ success: true, exitCode: 0, output: "done" });
    await tick();
  });

  it("pins arrival-time race semantics: arrival while running vs run ends before arrival", async () => {
    const inboxStore = createMemoryInboxStore();
    const events: MeshEventInput[] = [];
    let resolveRun: (result: Partial<RunResult>) => void = () => {};
    let jevEvaluations = 0;
    const classifier = new ShadowResponsiveInterruptionClassifier({
      threshold: 0.5,
      client: {
        decide: async () => {
          jevEvaluations++;
          return { interruptProbability: 0.75 };
        },
      },
    });

    let holdRun = true;
    const provider = new FakeProvider(() => {
      if (!holdRun) {
        return { success: true, exitCode: 0, output: "done" };
      }
      return new Promise<Partial<RunResult>>((resolve) => {
        resolveRun = resolve;
      });
    });

    const { mesh, tick } = setup({
      inboxStore,
      events: (event) => events.push(event),
      sharedProvider: provider,
      responsiveInterruption: classifier,
    });

    const worker = mesh.spawn({ charter: "worker", parentId: "root" });

    // Start a run
    inboxStore.append([{ actorId: worker, source: "mesh:root", payload: payload("mesh.message") }]);
    mesh.dispatch(worker);
    await tick();

    // Race 1: Responsive message arrives while worker is running.
    // Even if the run finishes shortly afterward, the arrival happened while running.
    mesh.sendMessage(worker, "arrival during run", TEST_USER_ID, "session-1");
    // Release the run and allow any follow-up to finish immediately so worker becomes idle
    holdRun = false;
    resolveRun({ success: true, exitCode: 0, output: "done" });
    await tick();
    await vi.advanceTimersByTimeAsync(0);

    // JEV was evaluated because at arrival time it was running
    expect(jevEvaluations).toBe(1);
    expect(events.filter((e) => e.kind === "responsive_interruption_shadow")).toHaveLength(1);

    // Race 2: Run has completely ended; actor is now idle.
    // Subsequent responsive arrival must NOT trigger JEV.
    mesh.sendMessage(worker, "arrival after run ended", TEST_USER_ID, "session-1");
    await tick();
    await vi.advanceTimersByTimeAsync(0);

    // JEV evaluation count must remain 1
    expect(jevEvaluations).toBe(1);
  });

  it("links evaluationId across shadow event payload and classifier decision", async () => {
    const inboxStore = createMemoryInboxStore();
    const events: MeshEventInput[] = [];
    let capturedEvaluationId: string | undefined;

    const client: JevDecisionClient = {
      decide: async (request) => {
        capturedEvaluationId = request.evaluationId;
        return { interruptProbability: 0.88 };
      },
    };

    const classifier = new ShadowResponsiveInterruptionClassifier({
      threshold: 0.5,
      client,
    });

    const provider = new FakeProvider(() => new Promise<Partial<RunResult>>(() => {}));
    const { mesh, tick } = setup({
      inboxStore,
      events: (event) => events.push(event),
      sharedProvider: provider,
      responsiveInterruption: classifier,
    });

    const worker = mesh.spawn({ charter: "worker", parentId: "root" });

    // Start background run
    inboxStore.append([{ actorId: worker, source: "mesh:root", payload: payload("mesh.message") }]);
    mesh.dispatch(worker);
    await tick();

    // Deliver responsive message while running
    mesh.sendMessage(worker, "operator request", TEST_USER_ID, "session-1");
    await tick();
    await vi.advanceTimersByTimeAsync(0);

    const shadowEvents = events.filter((e) => e.kind === "responsive_interruption_shadow");
    expect(shadowEvents).toHaveLength(1);

    const parsedEvent = JSON.parse(shadowEvents[0].payload ?? "{}");
    const evaluationId = parsedEvent.evaluationId;
    expect(evaluationId).toBeDefined();
    expect(capturedEvaluationId).toBe(evaluationId);
    expect(parsedEvent.decision.evaluationId).toBe(evaluationId);
    expect(parsedEvent.decision.outcome).toBe("interrupt");
    expect(parsedEvent.decision.interruptProbability).toBe(0.88);
  });

  it("does not let ordinary traffic abort the run already working the operator's message", async () => {
    const inboxStore = createMemoryInboxStore();
    const events: MeshEventInput[] = [];
    let resolveFirst!: (result: Partial<RunResult>) => void;
    let firstSignal: AbortSignal | undefined;
    let runIndex = 0;
    const provider = new FakeProvider((opts) => {
      if (runIndex++ === 0) {
        firstSignal = opts.signal;
        return new Promise<Partial<RunResult>>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return { success: true, exitCode: 0, output: "done" };
    });
    const { mesh, fake, tick } = setup({
      inboxStore,
      events: (event) => events.push(event),
      sharedProvider: provider,
    });
    const worker = mesh.spawn({ charter: "worker", parentId: "root" });

    // The operator's message starts a responsive run. It stays unhandled for
    // the whole run: an actor marks its work handled at the end.
    inboxStore.append([
      {
        actorId: worker,
        source: "mesh:00000000-0000-4000-8000-000000000001",
        payload: { type: "mesh.message", priority: "responsive" },
      },
    ]);
    mesh.dispatch(worker);
    await tick();
    expect(fake(worker).calls).toHaveLength(1);
    expect(firstSignal?.aborted).toBe(false);

    // Three children report in while that run is still going. Each delivery is
    // ordinary work arriving behind responsive work the run already holds, so
    // none of them is a reason to throw the run away and start over.
    for (const child of ["c1", "c2", "c3"]) {
      inboxStore.append([
        { actorId: worker, source: `mesh:${child}`, payload: payload("mesh.message") },
      ]);
      mesh.dispatch(worker);
    }

    expect(firstSignal?.aborted).toBe(false);
    expect(events.some((event) => event.kind === "run_preempted")).toBe(false);
    expect(fake(worker).calls).toHaveLength(1);

    // The ordinary work is not lost: it is durable, and the run in flight ends
    // with exactly one coalesced follow-up.
    resolveFirst({ success: true, exitCode: 0, output: "operator answered" });
    await vi.advanceTimersByTimeAsync(0);
    await tick();
    expect(fake(worker).calls).toHaveLength(2);
  });

  it("delivers responsive inbox work to an idle actor without a preemption event", async () => {
    const inboxStore = createMemoryInboxStore();
    const events: MeshEventInput[] = [];
    const { mesh, fake, tick } = setup({ inboxStore, events: (event) => events.push(event) });
    const worker = mesh.spawn({ charter: "worker", parentId: "root" });

    inboxStore.append([
      {
        actorId: worker,
        source: "system:events",
        payload: { type: "system.disk", priority: "responsive" },
      },
    ]);
    mesh.dispatch(worker);
    await tick();

    expect(fake(worker).calls).toHaveLength(1);
    expect(events.some((event) => event.kind === "run_preempted")).toBe(false);
  });

  it("sends the parent nothing when a parent-triggered run returns with no result to hand over", async () => {
    const chat: { senderId: string; recipientId: string; body: string; sessionId?: string }[] = [];
    const inboxStore = createMemoryInboxStore();
    const returned: Array<{ actorId: string; notifyingParent: boolean }> = [];
    const env = setup({
      recordChat: (opts) => {
        chat.push(opts);
        return "msg";
      },
      inboxStore,
      onRunReturned: (actorId, { notifyingParent }) => {
        returned.push({ actorId, notifyingParent });
        return undefined;
      },
    });
    const id = env.mesh.spawn({ charter: "do work", parentId: "root" });

    env.mesh.sendMessage(id, "please do it", "root");
    await env.tick();
    await env.tick();

    // #828: provider return settles the run; no ceremonial status notice follows.
    expect(returned).toEqual([{ actorId: id, notifyingParent: true }]);
    expect(chat.find((c) => c.senderId === id && c.recipientId === "root")).toBeUndefined();
    expect(inboxStore.entries.filter((entry) => entry.actorId === "root")).toEqual([]);
    expect(env.fake("root").calls).toHaveLength(0);
  });

  it("failed run notices wake the parent through the mechanical inbox", async () => {
    const inboxStore = createMemoryInboxStore();
    const events: MeshEventInput[] = [];
    const { mesh, registry, fake, tick, logs } = setup({
      inboxStore,
      events: (event) => events.push(event),
    });
    const id = mesh.spawn({ charter: "do work", parentId: "root" });

    await routeRunFailure(
      {
        actors: registry,
        sendToParent: (toId, body, fromId, forensics) =>
          mesh.deliverMechanicalInboxNotice(toId, body, fromId, forensics),
        postToErrorChat: null,
        rootId: "root",
        log: (message) => logs.push(message),
      },
      id,
      {
        success: false,
        output: "boom",
        exitCode: 1,
      }
    );
    await tick();

    expect(inboxStore.entries).toEqual([
      expect.objectContaining({
        actorId: "root",
        source: `mesh:mechanical:${id}`,
        payload: expect.objectContaining({
          type: "mesh.mechanical_note",
          note: expect.stringContaining("[run failed]"),
          runId: id,
          actorId: id,
          exitCode: 1,
          fromId: id,
        }),
      }),
    ]);
    expect(fake("root").calls.at(-1)?.prompt).toContain("Work from your inbox");
    expect(events.some((e) => e.kind === "message_sent" && e.body?.includes("[run failed]"))).toBe(
      false
    );
  });

  describe("responsive failure notices (#189)", () => {
    it("wakes an idle parent on the responsive lane", async () => {
      const inboxStore = createMemoryInboxStore();
      const admissions: Array<[string, boolean]> = [];
      const { mesh, tick } = setup({
        inboxStore,
        onQueued: (actorId, ctx) => admissions.push([actorId, ctx.responsive]),
      });
      const child = mesh.spawn({ charter: "do work", parentId: "root" });

      mesh.deliverMechanicalInboxNotice(
        "root",
        "[run failed] (exit 1)",
        child,
        { actorId: child, exitCode: 1 },
        undefined,
        { responsive: true }
      );
      await tick();

      expect(inboxStore.entries.find((entry) => entry.actorId === "root")?.payload).toMatchObject({
        type: "mesh.mechanical_note",
        priority: "responsive",
      });
      expect(admissions).toEqual([["root", true]]);
    });

    it("keeps ordinary mechanical notices at normal priority", async () => {
      const inboxStore = createMemoryInboxStore();
      const admissions: Array<[string, boolean]> = [];
      const { mesh, tick } = setup({
        inboxStore,
        onQueued: (actorId, ctx) => admissions.push([actorId, ctx.responsive]),
      });
      const child = mesh.spawn({ charter: "do work", parentId: "root" });

      mesh.deliverMechanicalInboxNotice("root", "[yield/complete] done", child, { actorId: child });
      await tick();

      const notice = inboxStore.entries.find((entry) => entry.actorId === "root");
      expect(notice?.payload.priority).toBeUndefined();
      expect(admissions).toEqual([["root", false]]);
    });

    it("does not abort the parent's run in flight; the notice earns a responsive follow-up", async () => {
      const inboxStore = createMemoryInboxStore();
      const events: MeshEventInput[] = [];
      const admissions: boolean[] = [];
      let parent = "";
      let firstSignal: AbortSignal | undefined;
      let resolveFirst!: (result: Partial<RunResult>) => void;
      let parentRuns = 0;
      const provider = new FakeProvider((opts) => {
        if (opts.cwd !== `/tmp/${parent}`) return { success: true, exitCode: 0, output: "ok" };
        parentRuns++;
        if (parentRuns > 1) return { success: true, exitCode: 0, output: "handled failure" };
        firstSignal = opts.signal;
        return new Promise<Partial<RunResult>>((resolve) => {
          resolveFirst = resolve;
        });
      });
      const { mesh, tick } = setup({
        inboxStore,
        sharedProvider: provider,
        events: (event) => events.push(event),
        onQueued: (actorId, ctx) => {
          if (actorId === parent) admissions.push(ctx.responsive);
        },
      });
      parent = mesh.spawn({ charter: "supervise", parentId: "root" });
      const child = mesh.spawn({ charter: "do work", parentId: parent });
      mesh.sendMessage(parent, "start", "root");
      await tick();
      expect(parentRuns).toBe(1);

      mesh.deliverMechanicalInboxNotice(
        parent,
        "[run failed] (exit 1)",
        child,
        { actorId: child, exitCode: 1 },
        undefined,
        { responsive: true }
      );
      await tick();

      expect(firstSignal?.aborted).toBe(false);
      expect(events.some((event) => event.kind === "run_preempted")).toBe(false);

      resolveFirst({ success: true, exitCode: 0, output: "finished normally" });
      await tick();
      expect(parentRuns).toBe(2);
      expect(admissions).toEqual([false, true]);
    });
  });

  it("hands a git-bridge deliverable to the parent when a parent-triggered run returns", async () => {
    const chat: { senderId: string; recipientId: string; body: string; sessionId?: string }[] = [];
    const inboxStore = createMemoryInboxStore();
    const consumed: string[] = [];
    let id!: string;
    const env = setup({
      recordChat: (opts) => {
        chat.push(opts);
        return "msg";
      },
      inboxStore,
      onRunReturned: (actorId, { notifyingParent }) => {
        if (actorId !== id || !notifyingParent) return undefined;
        consumed.push(actorId);
        return "git fetch dummy-repo\ngit diff main...dummy-repo/mc/test";
      },
    });
    id = env.mesh.spawn({ charter: "do work", parentId: "root" });

    env.mesh.sendMessage(id, "please do it", "root");
    await env.tick();
    await env.tick();

    expect(consumed).toEqual([id]);
    // ISSUE_NUM: the deliverable rides the inbox note, not a mesh_chat row.
    expect(chat.find((c) => c.senderId === id && c.recipientId === "root")).toBeUndefined();
    expect(inboxStore.entries.find((entry) => entry.actorId === "root")?.payload).toMatchObject({
      type: "mesh.mechanical_note",
      note: `[run result] ${id}\n\ngit fetch dummy-repo\ngit diff main...dummy-repo/mc/test`,
      actorId: id,
      status: "returned",
      fromId: id,
    });
    expect(env.fake("root").calls.at(-1)?.prompt).toContain("Work from your inbox");
  });

  it("flushes but does not hand over a deliverable when the parent-triggered run fails", async () => {
    const inboxStore = createMemoryInboxStore();
    const returned: Array<{ actorId: string; notifyingParent: boolean }> = [];
    const provider = new FakeProvider(() => ({ success: false, exitCode: 1, output: "boom" }));
    const env = setup({
      sharedProvider: provider,
      inboxStore,
      onRunReturned: (actorId, { notifyingParent }) => {
        returned.push({ actorId, notifyingParent });
        return "stale deliverable instructions";
      },
    });
    const id = env.mesh.spawn({ charter: "finish task", parentId: "root" });

    env.mesh.sendMessage(id, "start working", "root");
    await env.tick();
    await env.tick();

    expect(returned).toEqual([{ actorId: id, notifyingParent: false }]);
    expect(
      inboxStore.entries.some(
        (entry) =>
          entry.actorId === "root" &&
          typeof entry.payload.note === "string" &&
          entry.payload.note.startsWith("[run result]")
      )
    ).toBe(false);
  });

  it("does not notify the parent when an external GitHub event run returns", async () => {
    const events: MeshEventInput[] = [];
    const returned: Array<{ actorId: string; notifyingParent: boolean }> = [];
    const inboxStore = createMemoryInboxStore();
    const env = setup({
      events: (e) => events.push(e),
      inboxStore,
      onRunReturned: (actorId, { notifyingParent }) => {
        returned.push({ actorId, notifyingParent });
        return "deliverable instructions";
      },
    });
    const id = env.mesh.spawn({ charter: "repo steward", parentId: "root" });
    const resource = "github:dummy-org/dummy-repo";
    env.mesh.subscribeEventSource(resource, id, "root");

    deliverCanonicalEvent(env.mesh, resource, "GitHub issues/opened on dummy-org/dummy-repo", {
      payload: payload("issues.opened"),
    });
    await env.tick();

    expect(returned).toEqual([{ actorId: id, notifyingParent: false }]);
    expect(events.some((e) => e.kind === "message_sent" && e.actorId === id)).toBe(false);
    expect(inboxStore.entries.filter((entry) => entry.actorId === "root")).toEqual([]);
  });

  it("does not carry a stale git-bridge deliverable from an external run into a later parent-triggered return", async () => {
    const inboxStore = createMemoryInboxStore();
    const consumed: string[] = [];
    const env = setup({
      inboxStore,
      onRunReturned: (actorId, { notifyingParent }) => {
        if (notifyingParent) return null; // no new deliverable produced on the parent run
        consumed.push(actorId); // but the external run produced one, which this clears
        return "stale deliverable instructions";
      },
    });
    const id = env.mesh.spawn({ charter: "repo steward", parentId: "root" });
    const resource = "github:dummy-org/dummy-repo";
    env.mesh.subscribeEventSource(resource, id, "root");

    deliverCanonicalEvent(env.mesh, resource, "GitHub issues/opened on dummy-org/dummy-repo", {
      payload: { type: "issue.opened", issueNumber: 1 },
    });
    await env.tick();

    env.mesh.sendMessage(id, "please do unrelated work", "root");
    await env.tick();
    await env.tick();

    expect(consumed).toEqual([id]);
    expect(inboxStore.entries.filter((entry) => entry.actorId === "root")).toEqual([]);
  });

  it("does not notify the parent when a scheduled wake run returns", async () => {
    const events: MeshEventInput[] = [];
    const returned: Array<{ actorId: string; notifyingParent: boolean }> = [];
    const env = setup({
      events: (e) => events.push(e),
      onRunReturned: (actorId, { notifyingParent }) => {
        returned.push({ actorId, notifyingParent });
        return "deliverable instructions";
      },
    });
    const id = env.mesh.spawn({ charter: "nightly distill", parentId: "root" });

    expect(env.mesh.deliverWake(id, "nightly distill run")).toBe(true);
    await env.tick();

    expect(returned).toEqual([{ actorId: id, notifyingParent: false }]);
    expect(events.some((e) => e.kind === "message_sent" && e.actorId === id)).toBe(false);
  });

  it("isolates throwing onRunReturned hook so mandatory cleanup and recovery still complete (#828)", async () => {
    const inboxStore = createMemoryInboxStore();
    const env = setup({
      inboxStore,
      onRunReturned: () => {
        throw new Error("hook exploded");
      },
    });
    const id = env.mesh.spawn({ charter: "child worker", parentId: "root" });
    env.mesh.sendMessage(id, "work to do", "root");
    await env.tick();
    const entries = inboxStore.list(id).entries;
    expect(entries).toHaveLength(1);
    env.mesh.selectInboxEntries(id, [entries[0].id]);
    expect(env.mesh.selectedInboxEntries(id)).toEqual([entries[0].id]);

    await expect(
      env.mesh.finishInboxRun(id, { successful: true, runId: "test-run" })
    ).resolves.toBeUndefined();

    expect(env.mesh.selectedInboxEntries(id)).toEqual([]);
    expect(env.logs.some((l) => l.includes("hook exploded"))).toBe(true);
  });

  it("drops a message to a non-live thread without throwing", async () => {
    const { mesh, logs } = setup();
    expect(mesh.sendMessage("ghost", "hi", "root")).toEqual({ delivered: false });
    expect(logs.some((l) => l.includes("dropped"))).toBe(true);
  });

  it("persists a host-created current-run responsiveness stamp", () => {
    const chat: Array<{ body: string; responsive?: boolean; responsiveReason?: string }> = [];
    let selectedResponsive = false;
    let sender = "";
    const inboxStore = createMemoryInboxStore();
    const { mesh } = setup({
      inboxStore,
      recordChat: (message) => {
        chat.push({
          body: message.body,
          responsive: message.responsive,
          responsiveReason: message.responsiveReason,
        });
        return `message-${chat.length}`;
      },
    });
    const recipient = mesh.spawn({ charter: "recipient", parentId: "root" });
    sender = mesh.spawn({ charter: "sender", parentId: "root" });

    // No selected obligation and an ordinary selected obligation both stay normal.
    const stamp = () =>
      selectedResponsive
        ? { responsive: true as const, responsiveReason: "responsive obligation" as const }
        : { responsive: false as const };
    mesh.sendMessage(recipient, "no selection", sender, undefined, undefined, {
      messageStamp: stamp(),
    });
    selectedResponsive = false;
    mesh.sendMessage(recipient, "ordinary selection", sender, undefined, undefined, {
      messageStamp: stamp(),
    });

    // A subsequent send observes the current selection, not the sender identity
    // or an earlier message's priority.
    selectedResponsive = true;
    mesh.sendMessage(recipient, "responsive selection", sender, undefined, undefined, {
      messageStamp: stamp(),
    });
    selectedResponsive = false;
    mesh.sendMessage(recipient, "selection changed", sender, undefined, undefined, {
      messageStamp: stamp(),
    });

    // A human ingress remains responsive through the same stamped delivery path.
    mesh.sendMessage(recipient, "human ingress", TEST_USER_ID, "human-session");

    expect(chat).toEqual([
      { body: "no selection", responsive: false, responsiveReason: undefined },
      { body: "ordinary selection", responsive: false, responsiveReason: undefined },
      {
        body: "responsive selection",
        responsive: true,
        responsiveReason: "responsive obligation",
      },
      { body: "selection changed", responsive: false, responsiveReason: undefined },
      { body: "human ingress", responsive: true, responsiveReason: "human message" },
    ]);
    expect(inboxStore.entries.map((entry) => entry.payload.priority ?? "normal")).toEqual([
      "normal",
      "normal",
      "responsive",
      "normal",
      "responsive",
    ]);
    expect(inboxStore.entries.map((entry) => entry.payload.responsiveReason)).toEqual([
      undefined,
      undefined,
      "responsive obligation",
      undefined,
      "human message",
    ]);
  });

  it("keeps an immediate stamped message responsive without inbox storage", async () => {
    const queued: Array<{ actorId: string; responsive: boolean }> = [];
    let sender = "";
    const { mesh, tick } = setup({
      onQueued: (actorId, context) => queued.push({ actorId, responsive: context.responsive }),
    });
    const recipient = mesh.spawn({ charter: "recipient", parentId: "root" });
    sender = mesh.spawn({ charter: "sender", parentId: "root" });
    (mesh as unknown as { inboxStore?: InboxRepository }).inboxStore = undefined;

    mesh.sendMessage(recipient, "responsive selection", sender, undefined, undefined, {
      messageStamp: { responsive: true, responsiveReason: "responsive obligation" },
    });
    await tick();

    expect(queued).toContainEqual({ actorId: recipient, responsive: true });
  });

  it("deliverWake wakes a live actor (true) with the reason as its prompt", async () => {
    const { mesh, fake, tick } = setup();
    const id = mesh.spawn({ charter: "nightly distill", parentId: "root" });
    await tick();
    expect(fake(id).calls).toHaveLength(0); // idle until woken

    expect(mesh.deliverWake(id, "nightly distill run")).toBe(true);
    await tick();
    const calls = fake(id).calls;
    expect(calls).toHaveLength(1);
    expect(calls[0]?.prompt).toContain("Work from your inbox");
  });

  it("deliverWake on a non-live thread returns false and drops without throwing", async () => {
    const { mesh, logs } = setup();
    expect(mesh.deliverWake("ghost", "wake")).toBe(false);
    expect(logs.some((l) => l.includes("scheduled wake for ghost dropped"))).toBe(true);
  });

  it("deliverWake with responsive priority delivers responsive inbox work and scheduled_wake event", async () => {
    const events: MeshEventInput[] = [];
    const inboxStore = createMemoryInboxStore();
    const { mesh, tick } = setup({
      inboxStore,
      events: (e) => events.push(e),
    });
    const id = mesh.spawn({ charter: "standing op", parentId: "root" });
    await tick();

    expect(mesh.deliverWake(id, "bless cut", "responsive")).toBe(true);
    await tick();

    const inboxEntry = inboxStore.entries.find((e) => e.actorId === id);
    expect(inboxEntry).toBeDefined();
    expect(inboxEntry?.payload).toMatchObject({
      type: "scheduled.wake",
      priority: "responsive",
    });

    const wakeEvent = events.find((e) => e.kind === "scheduled_wake" && e.actorId === id);
    expect(wakeEvent).toBeDefined();
    expect(JSON.parse(wakeEvent?.payload ?? "{}")).toMatchObject({
      priority: "responsive",
    });
  });

  it("deliverWake with suffixed wake slot delivers to the base actor with slot metadata", async () => {
    const events: MeshEventInput[] = [];
    const inboxStore = createMemoryInboxStore();
    const { mesh, tick } = setup({
      inboxStore,
      events: (e) => events.push(e),
    });
    const rootId = mesh.actors.get("root")?.id ?? "root";
    expect(mesh.deliverWake("root:daily-bless-cut", "cut morning bless", "responsive")).toBe(true);
    await tick();

    const inboxEntry = inboxStore.entries.find((e) => e.actorId === rootId);
    expect(inboxEntry).toBeDefined();
    expect(inboxEntry?.payload).toMatchObject({
      type: "scheduled.wake",
      slot: "root:daily-bless-cut",
      priority: "responsive",
    });

    const wakeEvent = events.find((e) => e.kind === "scheduled_wake" && e.actorId === rootId);
    expect(wakeEvent).toBeDefined();
    expect(wakeEvent?.detail).toBeUndefined();
    expect(JSON.parse(wakeEvent?.payload ?? "{}")).toMatchObject({
      slot: "root:daily-bless-cut",
      priority: "responsive",
    });

    // Dropped suffixed wake
    expect(mesh.deliverWake("unknown-actor:nightly", "nightly run")).toBe(false);
    const droppedEvent = events.find(
      (e) => e.kind === "scheduled_wake" && e.actorId === "unknown-actor"
    );
    expect(droppedEvent).toBeDefined();
    expect(droppedEvent?.detail).toBe("dropped — no live actor");
    expect(JSON.parse(droppedEvent?.payload ?? "{}")).toMatchObject({
      slot: "unknown-actor:nightly",
    });
  });

  it("lets a parent introduce peers — coder ↔ reviewer message directly", async () => {
    const { mesh, registry, fake, tick } = setup();
    // Root spawns a coder and a high-tier reviewer, owns both.
    const coder = mesh.spawn({ charter: "implement in repo X", parentId: "root" });
    const reviewer = mesh.spawn({
      charter: "review code",
      parentId: "root",
      title: "code reviewer (high-tier)",
    });
    // Root introduces the reviewer to the coder.
    mesh.grantHandle(coder, { id: reviewer });
    await tick();

    expect(registry.get(coder)?.handles).toEqual([{ id: reviewer }]);

    // Coder asks the reviewer for a review (a direct peer message, not via root).
    mesh.sendMessage(reviewer, "review PR #5 please", coder);
    await tick();
    const reviewerCalls = fake(reviewer).calls;
    expect(reviewerCalls.at(-1)?.prompt).toContain("Work from your inbox");

    // Reviewer replies straight back to the coder.
    mesh.sendMessage(coder, "LGTM with nits", reviewer);
    await tick();
    const coderCalls = fake(coder).calls;
    const last = coderCalls.at(-1)?.prompt ?? "";
    expect(last).toContain("Work from your inbox");
    // The coder's directory shows the reviewer handle it was granted.
    expect(mesh.listDirectory(coder).map((actor) => actor.id)).toContain(reviewer);
  });

  it("introduces a delivered peer sender with its handle and title", async () => {
    const { mesh, registry, fake, tick } = setup();
    const sender = mesh.spawn({
      charter: "review this patch",
      parentId: "root",
      title: "Release reviewer",
    });
    const recipient = mesh.spawn({ charter: "implement the patch", parentId: "root" });

    expect(registry.get(recipient)?.handles ?? []).toEqual([]);
    expect(mesh.sendMessage(recipient, "Could you check this?", sender)).toEqual({
      delivered: true,
    });
    expect(registry.get(recipient)?.handles).toEqual([{ id: sender, origin: "message" }]);

    await tick();
    const introduced = mesh.listDirectory(recipient).find((actor) => actor.id === sender);
    expect(introduced && describeActor(introduced)).toBe("Release reviewer");
    const prompt = fake(recipient).calls.at(-1)?.prompt ?? "";
    expect(prompt).toContain("Not for me — I think this was intended for");
  });

  it("keeps the parent alias separate and never grants a human sender handle", () => {
    const { mesh, registry } = setup();
    const child = mesh.spawn({ charter: "child", parentId: "root" });

    expect(mesh.sendMessage(child, "from your parent", "root")).toEqual({ delivered: true });
    expect(registry.get(child)?.handles ?? []).toEqual([]);

    expect(mesh.sendMessage(child, "from the operator", TEST_USER_ID, "session-1")).toEqual({
      delivered: true,
    });
    expect(registry.get(child)?.handles ?? []).toEqual([]);
  });

  it("introduces a scheduled sender only when delivery occurs and only once", () => {
    const events: MeshEventInput[] = [];
    const { mesh, registry, scheduledMessages } = setup({ events: (event) => events.push(event) });
    const sender = mesh.spawn({ charter: "sender", parentId: "root" });
    const recipient = mesh.spawn({ charter: "recipient", parentId: "root" });

    expect(
      mesh.sendMessage(
        recipient,
        "arrive later",
        sender,
        undefined,
        new Date(Date.now() + 100_000).toISOString()
      )
    ).toEqual({ delivered: true });
    expect(registry.get(recipient)?.handles ?? []).toEqual([]);

    const scheduled = scheduledMessages.listForRecipient(recipient)[0];
    expect(scheduled).toBeDefined();
    mesh.deliverScheduledMessage(scheduled);
    mesh.deliverScheduledMessage(scheduled);

    expect(registry.get(recipient)?.handles).toEqual([{ id: sender, origin: "message" }]);
    expect(
      events.filter(
        (event) =>
          event.kind === "handle_granted" &&
          event.actorId === recipient &&
          JSON.parse(event.payload ?? "{}").handleId === sender &&
          JSON.parse(event.payload ?? "{}").origin === "message"
      )
    ).toHaveLength(1);
  });

  it("allows replying to a delivery-introduced sender but refuses voice transfer unless separately authorized", () => {
    let holder = "";
    const { mesh, registry } = setup({
      isVoiceSessionActive: (actorId) => actorId === holder,
      voiceSessionTransfer: {
        activeSessionFor: () => ({ sessionId: "walkie-session", principalId: TEST_USER_ID }),
        transferActiveSession: (_fromActorId, targetActorId) => {
          holder = targetActorId;
          return "walkie-session";
        },
        revertActiveSessionTransfer: () => {},
        notifySessionTransferred: () => {},
      },
    });
    const sender = mesh.spawn({ charter: "sender", parentId: "root" });
    const recipient = mesh.spawn({ charter: "recipient", parentId: "root" });
    holder = recipient;

    expect(registry.get(recipient)?.handles ?? []).toEqual([]);

    expect(mesh.sendMessage(recipient, "hello", sender)).toEqual({ delivered: true });
    expect(mesh.sendMessage(sender, "replying to sender", recipient)).toEqual({ delivered: true });

    expect(() => mesh.transferVoiceSession(recipient, sender)).toThrow("not a handle held");

    mesh.grantHandle(recipient, { id: sender });
    expect(mesh.transferVoiceSession(recipient, sender)).toEqual({
      sessionId: "walkie-session",
      targetActorId: sender,
    });
    expect(holder).toBe(sender);

    // An actor with a previously authorized handle does not get downgraded by message delivery.
    const authorizedRecipient = mesh.spawn({ charter: "recipient 2", parentId: "root" });
    mesh.grantHandle(authorizedRecipient, { id: sender });
    holder = authorizedRecipient;
    expect(mesh.sendMessage(authorizedRecipient, "hello authorized", sender)).toEqual({
      delivered: true,
    });
    expect(mesh.transferVoiceSession(authorizedRecipient, sender)).toEqual({
      sessionId: "walkie-session",
      targetActorId: sender,
    });

    // An explicit grant whose role text resembles the storage sentinel retains voice transfer authority
    const explicitRoleRecipient = mesh.spawn({ charter: "recipient 3", parentId: "root" });
    mesh.grantHandle(explicitRoleRecipient, { id: sender, role: "__origin:message" });
    holder = explicitRoleRecipient;
    expect(mesh.transferVoiceSession(explicitRoleRecipient, sender)).toEqual({
      sessionId: "walkie-session",
      targetActorId: sender,
    });
  });

  describe("directory descriptions come from the target actor (#814)", () => {
    const describedDirectory = (mesh: ActorMesh, holder: string) =>
      mesh
        .listDirectory(holder)
        .filter((record) => record.id !== "root")
        .map((record) => ({ id: record.id, description: describeActor(record) }));

    it("describes a titled target by its own title", () => {
      const { mesh } = setup();
      const coder = mesh.spawn({ charter: "implement the patch", parentId: "root" });
      const reviewer = mesh.spawn({
        charter: "review code\nwith care",
        parentId: "root",
        title: "Release reviewer",
      });
      mesh.grantHandle(coder, { id: reviewer });

      expect(describedDirectory(mesh, coder)).toEqual([
        { id: reviewer, description: "Release reviewer" },
      ]);
    });

    it("falls back to the first charter line for an untitled target", () => {
      const { mesh } = setup();
      const coder = mesh.spawn({ charter: "implement the patch", parentId: "root" });
      const reviewer = mesh.spawn({ charter: "\n  review code  \nwith care", parentId: "root" });
      mesh.grantHandle(coder, { id: reviewer });

      expect(describedDirectory(mesh, coder)).toEqual([
        { id: reviewer, description: "review code" },
      ]);
    });

    it("never lets a pairwise role label override the target's description", () => {
      const { mesh, registry } = setup();
      const titled = mesh.spawn({ charter: "review code", parentId: "root", title: "Reviewer" });
      const untitled = mesh.spawn({ charter: "triage issues", parentId: "root" });
      const roleOf = (id: string) => (id === titled ? "root's supervisor" : "trusted operator");

      // A grant carrying a role stores none.
      const coder = mesh.spawn({ charter: "implement the patch", parentId: "root" });
      mesh.grantHandle(coder, { id: titled, role: roleOf(titled) });
      expect(registry.get(coder)?.handles).toEqual([{ id: titled }]);

      // A role already persisted on an older row is not rendered.
      registry.patch(coder, {
        handles: [
          { id: titled, role: roleOf(titled) },
          { id: untitled, role: roleOf(untitled) },
        ],
      });
      expect(describedDirectory(mesh, coder)).toEqual([
        { id: titled, description: "Reviewer" },
        { id: untitled, description: "triage issues" },
      ]);
    });
  });

  it("calls onRetire for every node in a retired subtree", async () => {
    const retired: string[] = [];
    const { mesh, tick } = setup({ onRetire: (r) => retired.push(r.id) });
    const parent = mesh.spawn({ charter: "parent", parentId: "root" });
    await tick();
    const child = mesh.spawn({ charter: "child", parentId: parent });
    await tick();

    mesh.retire(parent);
    expect(retired.sort()).toEqual([child, parent].sort());
  });

  it("runs registered retire cleanups for every retired actor", () => {
    const cleaned: string[] = [];
    const { mesh } = setup({
      retireCleanups: [
        {
          name: "external durable registration",
          run: (r) => {
            cleaned.push(r.id);
          },
        },
      ],
    });
    const parent = mesh.spawn({ charter: "parent", parentId: "root" });
    const child = mesh.spawn({ charter: "child", parentId: parent });

    mesh.retire(parent);

    expect(cleaned.sort()).toEqual([child, parent].sort());
  });

  it("defers destructive retire cleanups for an active run until run_end", () => {
    const destructiveCleaned: string[] = [];
    const immediateCleaned: string[] = [];
    const { mesh, registry, logs } = setup({
      retireCleanups: [
        {
          name: "worker workdir",
          deferUntilRunEnd: true,
          run: (r) => {
            destructiveCleaned.push(r.id);
          },
        },
        {
          name: "cron wake",
          run: (r) => {
            immediateCleaned.push(r.id);
          },
        },
      ],
    });
    const id = mesh.spawn({ charter: "active worker", parentId: "root" });
    mesh.recordEvent({ kind: "run_queued", actorId: id });

    mesh.retire(id);

    expect(registry.get(id)?.status).toBe("retired");
    expect(immediateCleaned).toEqual([id]);
    expect(destructiveCleaned).toEqual([]);
    expect(logs).toContain(`deferred 1 retire cleanup(s) for ${id} until active run_end`);

    mesh.recordEvent({ kind: "run_end", actorId: id, success: true });

    expect(destructiveCleaned).toEqual([id]);
  });

  it("releases a deferred retire cleanup when the run ends without a result ", () => {
    // The run that was in flight at retire time terminates via a path that emits
    // no run_end — a cancelled queued start or a coalesce-abort. Before the
    // terminal-kind fix nothing ever released this cleanup: the workdir was
    // never reclaimed, and the only trace was the reassuring "deferred" log.
    const destructiveCleaned: string[] = [];
    const { mesh } = setup({
      retireCleanups: [
        {
          name: "worker workdir",
          deferUntilRunEnd: true,
          run: (r) => {
            destructiveCleaned.push(r.id);
          },
        },
      ],
    });
    const id = mesh.spawn({ charter: "active worker", parentId: "root" });
    mesh.recordEvent({ kind: "run_queued", actorId: id });

    mesh.retire(id);
    expect(destructiveCleaned).toEqual([]);

    mesh.recordEvent({ kind: "run_abandoned", actorId: id, detail: "coalesced" });

    expect(destructiveCleaned).toEqual([id]);
  });

  it("does not read an abandoned run as still in flight at retire time ", () => {
    // The other half, and the one that made the leak permanent: an actor that
    // abandoned a run BEFORE being retired must not still look busy, or every
    // later deferred cleanup is queued behind a run that already ended.
    const destructiveCleaned: string[] = [];
    const { mesh, logs } = setup({
      retireCleanups: [
        {
          name: "worker workdir",
          deferUntilRunEnd: true,
          run: (r) => {
            destructiveCleaned.push(r.id);
          },
        },
      ],
    });
    const id = mesh.spawn({ charter: "worker", parentId: "root" });
    mesh.recordEvent({ kind: "run_queued", actorId: id });
    mesh.recordEvent({ kind: "run_abandoned", actorId: id, detail: "start-cancelled" });

    mesh.retire(id);

    expect(destructiveCleaned).toEqual([id]);
    expect(logs.some((m) => m.includes("deferred 1 retire cleanup(s)"))).toBe(false);
  });

  it("isolates retire cleanup failures and keeps running later cleanups", () => {
    const cleaned: string[] = [];
    const { mesh, logs } = setup({
      retireCleanups: [
        {
          name: "throwing cleanup",
          run: () => {
            throw new Error("cleanup boom");
          },
        },
        {
          name: "later cleanup",
          run: (r) => {
            cleaned.push(r.id);
          },
        },
      ],
    });
    const id = mesh.spawn({ charter: "worker", parentId: "root" });

    expect(() => mesh.retire(id)).not.toThrow();

    expect(cleaned).toEqual([id]);
    expect(
      logs.some(
        (m) =>
          m.includes(`retire cleanup throwing cleanup(${id}) failed`) && m.includes("cleanup boom")
      )
    ).toBe(true);
  });

  it("retiring an actor with no external cleanup registrations is a clean no-op", () => {
    const { mesh, registry, logs } = setup();
    const id = mesh.spawn({ charter: "plain worker", parentId: "root" });

    expect(() => mesh.retire(id)).not.toThrow();

    expect(registry.get(id)?.status).toBe("retired");
    expect(logs.some((m) => m.includes("retire cleanup") && m.includes("failed"))).toBe(false);
  });

  it("refuses retirement while active event subscriptions remain, and succeeds after explicit unsubscription (#540)", () => {
    const { mesh } = setup();
    const actorId = mesh.spawn({ charter: "repo worker", parentId: "root" });
    const active = "github:dummy-org/dummy-repo";
    const alreadyInactive = "github:dummy-org/old";

    mesh.subscribeEventSource(active, actorId, "root");
    mesh.subscribeEventSource(alreadyInactive, actorId, "root");
    mesh.unsubscribeEventSource(alreadyInactive, actorId, "2025-12-31T00:00:00Z");

    expect(() => mesh.retire(actorId)).toThrow(RetirementBlockedError);

    mesh.unsubscribeEventSource(active, actorId, "2026-01-01T00:00:00Z");
    expect(() => mesh.retire(actorId)).not.toThrow();

    expect(
      mesh
        .listSubscriptions()
        .find((s) => s.actorId === actorId && s.resource === "github:dummy-org/dummy-repo")
        ?.unsubscribedAt
    ).toBe("2026-01-01T00:00:00Z");
    expect(
      mesh
        .listSubscriptions()
        .find((s) => s.actorId === actorId && s.resource === "github:dummy-org/old")?.unsubscribedAt
    ).toBe("2025-12-31T00:00:00Z");
  });

  it("calls onSpawn once per genuine spawn, with the new record", async () => {
    const spawned: string[] = [];
    const { mesh } = setup({ onSpawn: (r) => spawned.push(r.id) });
    const a = mesh.spawn({ charter: "a", parentId: "root" });
    const b = mesh.spawn({ charter: "b", parentId: a });
    // Fires synchronously inside spawn(), once each, and NOT for the adopted root.
    expect(spawned).toEqual([a, b]);
  });

  it("a throwing onSpawn never breaks spawn (logged, id still returned)", async () => {
    const { mesh, registry, logs } = setup({
      onSpawn: () => {
        throw new Error("boom");
      },
    });
    const id = mesh.spawn({ charter: "resilient", parentId: "root" });
    // Spawn still succeeded: record exists and the id came back.
    expect(registry.get(id)?.status).toBe("active");
    expect(logs.some((m) => m.includes("onSpawn") && m.includes("boom"))).toBe(true);
  });

  it("does NOT call onSpawn on rehydrate (boot restore is not a birth)", async () => {
    const spawned: string[] = [];
    const { mesh, registry } = setup({ onSpawn: (r) => spawned.push(r.id) });
    const id = mesh.spawn({ charter: "worker", parentId: "root" });
    expect(spawned).toEqual([id]);
    // Simulate a restart: drop the live actor, then rehydrate from the registry.
    mesh.shutdownAll();
    spawned.length = 0;
    for (const r of registry.list()) mesh.rehydrate(r);
    expect(spawned).toEqual([]); // rehydrate must not re-fire onSpawn
  });

  it("retires a whole subtree when a parent is retired", async () => {
    const { mesh, registry, tick } = setup();
    const parent = mesh.spawn({ charter: "parent", parentId: "root" });
    await tick();
    const child = mesh.spawn({ charter: "child", parentId: parent });
    const grandchild = mesh.spawn({ charter: "grandchild", parentId: child });
    await tick();

    mesh.retire(parent);
    for (const id of [parent, child, grandchild]) {
      expect(registry.get(id)?.status).toBe("retired");
      expect(mesh.get(id)).toBeUndefined();
    }
    // The root (not in the subtree) is untouched.
    expect(registry.get("root")?.status).toBe("active");
  });

  it("refuses to retire a thread with its own run in flight, naming the run ", async () => {
    const d = deferredProvider();
    const { mesh, registry, tick } = setup({ sharedProvider: d.provider });
    const id = mesh.spawn({ charter: "arm", parentId: "root" });
    mesh.sendMessage(id, "build", "root");
    await tick();

    expect(() => mesh.retire(id)).toThrow(
      new RegExp(`cannot retire ${id}: it has a run in flight — ${id} \\(running\\)`)
    );
    expect(registry.get(id)?.status).toBe("active");
    expect(mesh.get(id)).toBeDefined();

    // Once the run drains, the same call succeeds.
    d.releaseAll();
    await tick();
    expect(() => mesh.retire(id)).not.toThrow();
    expect(registry.get(id)?.status).toBe("retired");
  });

  it("refuses to retire an ancestor of a busy descendant, and force overrides", async () => {
    const d = deferredProvider();
    const { mesh, registry, tick } = setup({ sharedProvider: d.provider });
    const parent = mesh.spawn({ charter: "parent", parentId: "root" });
    await tick();
    const child = mesh.spawn({ charter: "child", parentId: parent });
    mesh.sendMessage(child, "build", parent);
    await tick();

    expect(() => mesh.retire(parent)).toThrow(
      new RegExp(`a thread in its subtree has a run in flight — ${child} \\(running\\)`)
    );
    expect(registry.get(parent)?.status).toBe("active");
    expect(registry.get(child)?.status).toBe("active");

    // The operator's override tears the whole subtree down anyway — the cascade
    // must not re-check the subtree the entry call already cleared.
    mesh.retire(parent, { force: true });
    expect(registry.get(parent)?.status).toBe("retired");
    expect(registry.get(child)?.status).toBe("retired");

    d.releaseAll();
    await tick();
  });

  it("names the queued phase for a run waiting behind concurrency", async () => {
    const d = deferredProvider();
    const { mesh, tick } = setup({ maxConcurrent: 1, sharedProvider: d.provider });
    const w1 = mesh.spawn({ charter: "w1", parentId: "root" });
    const w2 = mesh.spawn({ charter: "w2", parentId: "root" });
    mesh.sendMessage(w1, "go", "root");
    mesh.sendMessage(w2, "go", "root");
    await tick();

    expect(mesh.activeRunState(w2)).toEqual({ actorId: w2, phase: "queued" });
    expect(() => mesh.retire(w2)).toThrow(`${w2} (queued)`);

    d.releaseAll();
    await tick();
    d.releaseAll();
    await tick();
  });

  describe("a join waits for its seen mark (#1289 C1b)", () => {
    /**
     * The test mesh's writer with its seen marks held on demand: while held, a
     * mark neither commits nor settles until released, as a queued write.
     */
    function heldSeenWriter(inboxStore: InboxRepository, actors: InMemoryActorRepository) {
      const base = memoryMeshWriter(inboxStore, actors, undefined);
      let gate: Promise<void> | null = null;
      let open = () => {};
      let held = 0;
      const made: string[][] = [];
      return {
        writer: {
          write: async (op: string, input: unknown) => {
            if (op === "inbox.markSeen") {
              made.push([...(input as { entryIds: readonly string[] }).entryIds]);
              if (gate) {
                held += 1;
                await gate;
              }
            }
            return base.write(op as never, input as never);
          },
        } as Pick<MeshObligationWriter, "write">,
        hold: () => {
          gate = new Promise<void>((resolve) => {
            open = resolve;
          });
        },
        release: () => {
          gate = null;
          open();
        },
        held: () => held,
        /** Every seen mark requested, as the entry ids it names. */
        made: () => made,
      };
    }

    async function queuedBehindConcurrency() {
      const d = deferredProvider();
      const inboxStore = createMemoryInboxStore();
      const actors = new InMemoryActorRepository();
      const marks = heldSeenWriter(inboxStore, actors);
      const events: MeshEventInput[] = [];
      const harness = setup({
        maxConcurrent: 1,
        sharedProvider: d.provider,
        inboxStore,
        actors,
        writer: marks.writer,
        events: (event) => events.push(event),
      });
      const { mesh, tick } = harness;
      const w1 = mesh.spawn({ charter: "w1", parentId: "root" });
      const w2 = mesh.spawn({ charter: "w2", parentId: "root" });
      mesh.sendMessage(w1, "go", "root");
      mesh.sendMessage(w2, "go", "root");
      await tick();
      expect(mesh.activeRunState(w1)).toEqual({ actorId: w1, phase: "running" });
      expect(mesh.activeRunState(w2)).toEqual({ actorId: w2, phase: "queued" });
      expect(d.pending()).toBe(1);
      const unhandled = (actorId: string) =>
        inboxStore.list(actorId, { status: "unhandled" }).entries;
      /** The id of an actor's nth inbox entry, in delivery order. */
      const nthId = (actorId: string, n: number) =>
        inboxStore.entries.filter((entry) => entry.actorId === actorId)[n]?.id;
      return { ...harness, d, inboxStore, marks, events, w1, w2, unhandled, nthId };
    }

    it("keeps an interrupt made during the mark, and recovers the seen work on the next delivery", async () => {
      const { mesh, tick, d, marks, w2, unhandled, inboxStore } = await queuedBehindConcurrency();

      marks.hold();
      mesh.sendMessage(w2, "more", "root");
      await tick();
      // The join is suspended on its own mark: nothing committed or requested.
      expect(marks.held()).toBe(1);
      expect(unhandled(w2).map((entry) => entry.seenAt === null)).toEqual([true, false]);

      // The operator interrupts the queued run while the mark is outstanding.
      expect(mesh.interrupt(w2, "root")).toMatchObject({ interrupted: true });
      expect(mesh.activeRunState(w2)).toBeNull();

      marks.release();
      await tick();
      // The mark committed, and the interrupt still holds both entries back.
      expect(unhandled(w2).map((entry) => entry.seenAt === null)).toEqual([false, false]);
      d.releaseAll();
      await tick();
      expect(d.pending()).toBe(0);
      expect(mesh.activeRunState(w2)).toBeNull();

      // A delivery after the interrupt starts the run, and the seen work is
      // still unhandled for it to list.
      inboxStore.append([
        {
          actorId: w2,
          source: "mesh:root",
          deliveredAt: new Date(Date.now() + 1000),
          payload: payload("mesh.message"),
        },
      ]);
      await tick();
      expect(mesh.activeRunState(w2)).toEqual({ actorId: w2, phase: "running" });
      expect(d.pending()).toBe(1);
      expect(unhandled(w2)).toHaveLength(3);
      d.releaseAll();
      await tick();
    });

    it("joins the still-queued run once the delayed mark commits, with one run for all the work", async () => {
      // run-manager.test.ts pins the per-actor order with a stand-in actor.
      // This pins what only the real path shows: through the mesh's append
      // notifications and the actor's concurrency gate, the notifications
      // make one provider run, admitted after every entry is seen.
      const { mesh, tick, d, marks, w2, unhandled, nthId } = await queuedBehindConcurrency();

      const before = marks.made().length;
      marks.hold();
      mesh.sendMessage(w2, "more", "root");
      mesh.sendMessage(w2, "and more", "root");
      await tick();
      // The second notification is ordered behind the first, so only one mark
      // is outstanding.
      expect(marks.held()).toBe(1);
      expect(mesh.activeRunState(w2)).toEqual({ actorId: w2, phase: "queued" });

      marks.release();
      await tick();
      expect(unhandled(w2).every((entry) => entry.seenAt !== null)).toBe(true);
      // Each notification's mark names only the entry unseen when it was
      // requested: two marks in all, and none that had nothing to stamp
      // (r4547468372).
      expect(marks.made().slice(before)).toEqual([[nthId(w2, 1)], [nthId(w2, 2)]]);
      // A dispatch finding nothing unseen has no mark to make.
      await mesh.dispatch(w2);
      expect(marks.made().slice(before)).toHaveLength(2);
      d.releaseAll();
      await tick();
      // w2's one queued run is admitted with every entry already seen.
      expect(mesh.activeRunState(w2)).toEqual({ actorId: w2, phase: "running" });
      expect(d.pending()).toBe(1);
      d.releaseAll();
      await tick();
      expect(d.pending()).toBe(0);
    });

    it("never stamps work delivered after its mark was requested, so a later interrupting arrival still preempts (r4547468362)", async () => {
      const { mesh, tick, d, marks, events, w2, unhandled, inboxStore, nthId } =
        await queuedBehindConcurrency();

      marks.hold();
      mesh.sendMessage(w2, "more", "root");
      await tick();
      expect(marks.held()).toBe(1);

      // While that mark is outstanding, w1 finishes and w2's queued run is
      // admitted: it lists its inbox now, before the next arrival.
      d.releaseAll();
      await tick();
      expect(mesh.activeRunState(w2)).toEqual({ actorId: w2, phase: "running" });
      expect(events.some((event) => event.kind === "run_preempted")).toBe(false);

      // Responsive work whose policy interrupts arrives behind the held mark.
      const [late] = inboxStore.append([
        {
          actorId: w2,
          source: "mesh:root",
          payload: { type: "mesh.message", priority: "responsive" } as InboxPayload,
        },
      ]);
      await tick();

      marks.release();
      await tick();
      // The held mark stamped only what it named; the late entry kept its
      // arrival, so its own dispatch replaced the run that never listed it.
      expect(marks.made()).toContainEqual([nthId(w2, 1)]);
      expect(marks.made().some((ids) => ids.includes(late?.id ?? "") && ids.length > 1)).toBe(
        false
      );
      expect(events).toContainEqual(
        expect.objectContaining({ kind: "run_preempted", actorId: w2 })
      );
      expect(unhandled(w2).find((entry) => entry.id === late?.id)?.seenAt).toBeNull();
      // The replacement's own queue gate takes it in.
      d.releaseAll();
      await tick();
      expect(unhandled(w2).find((entry) => entry.id === late?.id)?.seenAt).not.toBeNull();
      d.releaseAll();
      await tick();
    });

    it("rejects a join whose mark fails, and the next delivery joins normally", async () => {
      const d = deferredProvider();
      const inboxStore = createMemoryInboxStore();
      const actors = new InMemoryActorRepository();
      const base = memoryMeshWriter(inboxStore, actors, undefined);
      let failNext = false;
      let marksMade = 0;
      const { mesh, tick, logs } = setup({
        maxConcurrent: 1,
        sharedProvider: d.provider,
        inboxStore,
        actors,
        writer: {
          write: async (op: string, input: unknown) => {
            if (op === "inbox.markSeen") {
              marksMade += 1;
              if (failNext) {
                failNext = false;
                throw new Error("seen mark refused");
              }
            }
            return base.write(op as never, input as never);
          },
        } as Pick<MeshObligationWriter, "write">,
      });
      const w1 = mesh.spawn({ charter: "w1", parentId: "root" });
      const w2 = mesh.spawn({ charter: "w2", parentId: "root" });
      mesh.sendMessage(w1, "go", "root");
      mesh.sendMessage(w2, "go", "root");
      await tick();
      expect(mesh.activeRunState(w2)).toEqual({ actorId: w2, phase: "queued" });
      const before = marksMade;

      failNext = true;
      mesh.sendMessage(w2, "more", "root");
      await tick();
      // Refused once, not replayed, reported by the notification's owner.
      expect(marksMade).toBe(before + 1);
      expect(logs).toEqual(
        expect.arrayContaining([
          expect.stringMatching(
            new RegExp(`message delivery dispatch for ${w2} failed: seen mark refused`)
          ),
        ])
      );
      expect(mesh.activeRunState(w2)).toEqual({ actorId: w2, phase: "queued" });

      mesh.sendMessage(w2, "again", "root");
      await tick();
      expect(marksMade).toBe(before + 2);
      expect(
        inboxStore.list(w2, { status: "unhandled" }).entries.every((entry) => entry.seenAt !== null)
      ).toBe(true);
      d.releaseAll();
      await tick();
      expect(mesh.activeRunState(w2)).toEqual({ actorId: w2, phase: "running" });
      d.releaseAll();
      await tick();
    });

    it("reports a queue-gate mark that fails and still runs the queued work once", async () => {
      const d = deferredProvider();
      const inboxStore = createMemoryInboxStore();
      const actors = new InMemoryActorRepository();
      const base = memoryMeshWriter(inboxStore, actors, undefined);
      let refuse = false;
      const { mesh, tick, logs } = setup({
        sharedProvider: d.provider,
        inboxStore,
        actors,
        writer: {
          write: async (op: string, input: unknown) => {
            if (op === "inbox.markSeen" && refuse) throw new Error("seen mark refused");
            return base.write(op as never, input as never);
          },
        } as Pick<MeshObligationWriter, "write">,
      });
      const worker = mesh.spawn({ charter: "worker", parentId: "root" });

      refuse = true;
      mesh.sendMessage(worker, "go", "root");
      await tick();
      // The lifecycle reports the listener failure, as it did for a sync
      // throw before the writer; the run is not lost and starts once, with
      // its entry unseen but unhandled in its worklist.
      expect(logs).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/lifecycle onQueued listener failed: .*seen mark refused/),
        ])
      );
      expect(mesh.activeRunState(worker)).toEqual({ actorId: worker, phase: "running" });
      expect(d.pending()).toBe(1);
      expect(inboxStore.list(worker, { status: "unhandled" }).entries.map((e) => e.seenAt)).toEqual(
        [null]
      );
      refuse = false;
      d.releaseAll();
      await tick();
    });

    it("applies the staged pool and flushes run-end work before the follow-up's held mark, and the work arriving meanwhile joins that one follow-up", async () => {
      const deferred = deferredProvider();
      const inboxStore = createMemoryInboxStore();
      const actors = new InMemoryActorRepository();
      const marks = heldSeenWriter(inboxStore, actors);
      const modelAtMark: string[] = [];
      const runStarts: Array<{ model: string; unseen: number }> = [];
      let worker = "";
      const modelOf = () => actors.get(worker)?.modelConfig?.[0]?.model ?? "";
      const { mesh, tick } = setup({
        inboxStore,
        actors,
        writer: {
          write: async (op: string, input: unknown) => {
            if (op === "inbox.markSeen") modelAtMark.push(modelOf());
            return marks.writer.write(op as never, input as never);
          },
        } as Pick<MeshObligationWriter, "write">,
        sharedProvider: {
          name: "deferred",
          providerName: "deferred",
          run: async (opts) => {
            runStarts.push({
              model: modelOf(),
              unseen: inboxStore
                .list(worker, { status: "unhandled" })
                .entries.filter((entry) => entry.seenAt === null).length,
            });
            return deferred.provider.run(opts);
          },
        },
      });
      worker = mesh.spawn({
        charter: "worker",
        parentId: "root",
        modelConfig: { provider: "deferred", model: "model-a" },
        context: { type: "portable", mode: "tail" },
      });

      mesh.sendMessage(worker, "run 1", "root");
      await tick();
      expect(runStarts).toEqual([{ model: "model-a", unseen: 0 }]);
      mesh.setActorModel(worker, { provider: "deferred", model: "model-b" }, "root");
      // Work for the run after this one, and its marks held from here on.
      marks.hold();
      mesh.sendMessage(worker, "run 2", "root");
      await tick();
      const marksBeforeEnd = marks.held();

      deferred.releaseAll();
      await tick();
      // Run 1 ended: its pending target is applied, and only then does the
      // follow-up queue and make its (held) mark. It has not started.
      expect(marks.held()).toBeGreaterThan(marksBeforeEnd);
      expect(modelAtMark.at(-1)).toBe("model-b");
      expect(runStarts).toHaveLength(1);

      // More work while that mark is outstanding: ordered behind it.
      mesh.sendMessage(worker, "run 3", "root");
      await tick();
      expect(runStarts).toHaveLength(1);

      marks.release();
      await tick();
      // One follow-up, on the applied pool, with all its work seen at start.
      expect(runStarts).toEqual([
        { model: "model-a", unseen: 0 },
        { model: "model-b", unseen: 0 },
      ]);
      deferred.releaseAll();
      await tick();
      expect(runStarts).toHaveLength(2);
      expect(mesh.activeRunState(worker)).toBeNull();
    });
  });

  it("retires a queued thread with forceQueued, cancelling the start before provider runs ", async () => {
    const d = deferredProvider();
    const { mesh, registry, tick } = setup({ maxConcurrent: 1, sharedProvider: d.provider });
    const w1 = mesh.spawn({ charter: "w1", parentId: "root" });
    const w2 = mesh.spawn({ charter: "w2", parentId: "root" });
    mesh.sendMessage(w1, "go", "root");
    mesh.sendMessage(w2, "go", "root");
    await tick();

    expect(mesh.activeRunState(w1)).toEqual({ actorId: w1, phase: "running" });
    expect(mesh.activeRunState(w2)).toEqual({ actorId: w2, phase: "queued" });

    // Unforced retire fails because it's queued
    expect(() => mesh.retire(w2)).toThrow(`${w2} (queued)`);

    // With forceQueued: true, retiring the queued worker succeeds
    mesh.retire(w2, { forceQueued: true });
    expect(registry.get(w2)?.status).toBe("retired");
    expect(mesh.get(w2)).toBeUndefined();

    // Releasing w1 allows w1 to finish; w2 was cancelled and never runs
    d.releaseAll();
    await tick();
    expect(mesh.activeRunState(w1)).toBeNull();
    expect(mesh.activeRunState(w2)).toBeNull();
  });

  it("refuses to retire a subtree with forceQueued if any descendant is running ", async () => {
    const d = deferredProvider();
    const { mesh, registry, tick } = setup({ maxConcurrent: 1, sharedProvider: d.provider });
    const parent = mesh.spawn({ charter: "parent", parentId: "root" });
    const c1 = mesh.spawn({ charter: "c1", parentId: parent });
    const c2 = mesh.spawn({ charter: "c2", parentId: parent });
    mesh.sendMessage(c1, "go", parent);
    mesh.sendMessage(c2, "go", parent);
    await tick();

    expect(mesh.activeRunState(c1)).toEqual({ actorId: c1, phase: "running" });
    expect(mesh.activeRunState(c2)).toEqual({ actorId: c2, phase: "queued" });

    // forceQueued on the parent should refuse because c1 is running (not queued)
    expect(() => mesh.retire(parent, { forceQueued: true })).toThrow(
      new RegExp(
        `cannot retire ${parent}: a thread in its subtree has a run in flight — ${c1} \\(running\\)`
      )
    );
    expect(registry.get(parent)?.status).toBe("active");
    expect(registry.get(c1)?.status).toBe("active");
    expect(registry.get(c2)?.status).toBe("active");

    d.releaseAll();
    await tick();
    d.releaseAll();
    await tick();
  });

  it("reports every busy thread when a whole subtree is mid-run", async () => {
    const d = deferredProvider();
    const { mesh, tick } = setup({ sharedProvider: d.provider });
    const parent = mesh.spawn({ charter: "parent", parentId: "root" });
    await tick();
    const child = mesh.spawn({ charter: "child", parentId: parent });
    await tick();
    mesh.sendMessage(parent, "go", "root");
    mesh.sendMessage(child, "go", parent);
    await tick();

    expect(
      mesh
        .activeRunsInSubtree(parent)
        .map((r) => r.actorId)
        .sort()
    ).toEqual([child, parent].sort());
    expect(() => mesh.retire(parent)).toThrow(/2 threads in its subtree have runs in flight/);

    d.releaseAll();
    await tick();
  });

  it("retires an idle thread whose stale run_queued event never got a run_end", async () => {
    // The activeRunCounts counter leaks on cancelled/coalesced starts, so a guard
    // built on it would make this thread permanently un-retirable. The live actor's
    // flags clear in a finally, so the guard reads idle here and the retire lands.
    const { mesh, registry } = setup();
    const id = mesh.spawn({ charter: "worker", parentId: "root" });
    mesh.recordEvent({ kind: "run_queued", actorId: id });

    expect(mesh.activeRunState(id)).toBeNull();
    expect(() => mesh.retire(id)).not.toThrow();
    expect(registry.get(id)?.status).toBe("retired");
  });

  it("listChildRunStates labels each direct child running, queued, or idle", async () => {
    const d = deferredProvider();
    const { mesh, tick } = setup({ maxConcurrent: 1, sharedProvider: d.provider });
    const w1 = mesh.spawn({ charter: "w1", parentId: "root" });
    const w2 = mesh.spawn({ charter: "w2", parentId: "root" });
    const w3 = mesh.spawn({ charter: "w3", parentId: "root" });
    mesh.sendMessage(w1, "go", "root");
    mesh.sendMessage(w2, "go", "root");
    await tick();

    const states = mesh.listChildRunStates("root");
    expect(states.get(w1)).toBe("running");
    expect(states.get(w2)).toBe("queued");
    expect(states.get(w3)).toBe("idle");

    d.releaseAll();
    await tick();
    d.releaseAll();
    await tick();
  });

  it("listChildRunStates and activeRunState report running until the provider returns", async () => {
    const d = deferredProvider();
    const { mesh, tick } = setup({ maxConcurrent: 2, sharedProvider: d.provider });
    const w1 = mesh.spawn({ charter: "w1", parentId: "root" });
    mesh.sendMessage(w1, "go", "root");
    await tick();

    expect(mesh.activeRunState(w1)?.phase).toBe("running");
    expect(mesh.listChildRunStates("root").get(w1)).toBe("running");

    // Process finishes
    d.releaseAll();
    await tick();

    expect(mesh.activeRunState(w1)).toBeNull();
    expect(mesh.listChildRunStates("root").get(w1)).toBe("idle");
  });

  it("bounds concurrency across actors at maxConcurrent", async () => {
    const d = deferredProvider();
    const { mesh, tick } = setup({ maxConcurrent: 2, sharedProvider: d.provider });
    const w1 = mesh.spawn({ charter: "w1", parentId: "root" });
    const w2 = mesh.spawn({ charter: "w2", parentId: "root" });
    const w3 = mesh.spawn({ charter: "w3", parentId: "root" });
    // Spawn doesn't run them; message each to put it to work.
    mesh.sendMessage(w1, "go", "root");
    mesh.sendMessage(w2, "go", "root");
    mesh.sendMessage(w3, "go", "root");
    await tick(); // all three debounces fire; gate admits only 2

    expect(mesh.inFlight).toBe(2);
    expect(d.pending()).toBe(2);

    d.releaseAll(); // first two finish → third starts
    await tick();
    expect(d.pending()).toBe(1);
    expect(mesh.inFlight).toBe(1);
    d.releaseAll();
    await tick();
  });

  it("promotes an actor already waiting for normal concurrency on a human wake", async () => {
    const d = deferredProvider();
    const { mesh, tick } = setup({ maxConcurrent: 1, sharedProvider: d.provider });
    const w1 = mesh.spawn({ charter: "w1", parentId: "root" });
    const w2 = mesh.spawn({ charter: "w2", parentId: "root" });
    mesh.sendMessage(w1, "background one", "root");
    mesh.sendMessage(w2, "background two", "root");
    await tick();

    expect(mesh.inFlight).toBe(1);
    expect(d.pending()).toBe(1);

    mesh.sendMessage(w2, "urgent", TEST_USER_ID, "human-session");
    await vi.advanceTimersByTimeAsync(0);

    // w2 jumps out of the normal queue. Only w1 counts against maxConcurrent;
    // the responsive provider run is live alongside it.
    expect(mesh.inFlight).toBe(1);
    expect(d.pending()).toBe(2);

    d.releaseAll();
    await tick();
    d.releaseAll();
    await tick();
  });

  it("runningThreadIds reports only actors with a run in flight", async () => {
    const d = deferredProvider();
    const { mesh, tick } = setup({ sharedProvider: d.provider });
    const w1 = mesh.spawn({ charter: "w1", parentId: "root" });
    const w2 = mesh.spawn({ charter: "w2", parentId: "root" });

    // Nothing is running before any wake.
    expect(mesh.runningThreadIds()).toEqual(new Set());

    // Wake only w1; its run blocks in the deferred provider, so w1 is running
    // while w2 (never messaged) and the idle root are not.
    mesh.sendMessage(w1, "go", "root");
    await tick();
    const running = mesh.runningThreadIds();
    expect(running).toEqual(new Set([w1]));
    expect(running.has(w2)).toBe(false);
    expect(running.has("root")).toBe(false);

    // Releasing the run drains it back to idle.
    d.releaseAll();
    await tick();
    expect(mesh.runningThreadIds()).toEqual(new Set());
  });

  it("distinguishes actors queued behind concurrency from running actors", async () => {
    const d = deferredProvider();
    const { mesh, tick } = setup({ maxConcurrent: 1, sharedProvider: d.provider });
    const w1 = mesh.spawn({ charter: "w1", parentId: "root" });
    const w2 = mesh.spawn({ charter: "w2", parentId: "root" });

    mesh.sendMessage(w1, "go", "root");
    mesh.sendMessage(w2, "go", "root");
    await tick();

    expect(mesh.runningThreadIds()).toEqual(new Set([w1]));
    expect(mesh.queuedThreadIds()).toEqual(new Set([w2]));

    d.releaseAll();
    await tick();
    expect(mesh.runningThreadIds()).toEqual(new Set([w2]));
    expect(mesh.queuedThreadIds()).toEqual(new Set());

    d.releaseAll();
    await tick();
  });

  it("cancels and replays only queued runs covered by a provider-scoped halt", async () => {
    const d = deferredProvider();
    const halted = new Set<string>();
    const { mesh, tick } = setup({
      maxConcurrent: 1,
      sharedProvider: d.provider,
      isHalted: (provider) => (provider ? halted.has(provider) : halted.size > 0),
    });
    const running = mesh.spawn({
      charter: "running",
      parentId: "root",
      modelConfig: { provider: "claude", model: "claude-sonnet-5" },
    });
    const blocked = mesh.spawn({
      charter: "blocked",
      parentId: "root",
      modelConfig: { provider: "codex", model: "gpt-5.6-sol" },
    });
    const unaffected = mesh.spawn({
      charter: "unaffected",
      parentId: "root",
      modelConfig: { provider: "claude", model: "claude-sonnet-5" },
    });
    mesh.sendMessage(running, "go", "root");
    mesh.sendMessage(blocked, "go", "root");
    mesh.sendMessage(unaffected, "go", "root");
    await tick();

    halted.add("codex");
    expect(mesh.cancelHaltedQueuedRuns()).toEqual([blocked]);
    await tick();
    expect(mesh.queuedThreadIds()).toEqual(new Set([unaffected]));

    halted.clear();
    expect(mesh.resumeCancelledRuns()).toEqual([blocked]);
    await tick();
    expect(mesh.queuedThreadIds()).toEqual(new Set([unaffected, blocked]));

    d.releaseAll();
    await tick();
    d.releaseAll();
    await tick();
    d.releaseAll();
    await tick();
  });

  it("a staged move to an already-halted provider never invokes it, and dispatches once the halt lifts (idle actor)", async () => {
    const d = deferredProvider();
    const halted = new Set<string>();
    const { mesh, registry, tick } = setup({
      sharedProvider: d.provider,
      isHalted: (provider) => (provider ? halted.has(provider) : halted.size > 0),
    });
    const worker = mesh.spawn({
      charter: "worker",
      parentId: "root",
      modelConfig: { provider: "provider-a", model: "model-a" },
      context: { type: "portable", mode: "tail" },
    });

    // Move an idle worker to provider-b, then halt provider-b. The move applies
    // immediately (#652), so beforeRun's halt gate sees the provider this run
    // would actually dispatch to.
    mesh.setActorModel(worker, { provider: "provider-b", model: "model-b" }, "root");
    expect(registry.get(worker)?.modelConfig?.[0]?.provider).toBe("provider-b");
    halted.add("provider-b");

    mesh.sendMessage(worker, "go", "root");
    await tick();

    // Gated off before the provider ever launched.
    expect(d.pending()).toBe(0);
    expect(mesh.runningThreadIds()).toEqual(new Set());
    expect(mesh.queuedThreadIds()).toEqual(new Set());

    // Lifting the halt and reconciling unseen inbox work (the production
    // halt-expiry/`/resume` path) replays the gated-off wake without a fresh
    // external trigger.
    halted.delete("provider-b");
    mesh.resumeCancelledRuns();
    mesh.reconcileUnseenInbox();
    await tick();

    expect(d.pending()).toBe(1);
    expect(registry.get(worker)?.modelConfig?.[0]?.provider).toBe("provider-b");

    d.releaseAll();
    await tick();
  });

  it("a provider swap staged while genuinely queued is cancelled by a halt on the new provider, not the old one, and replays on resume", async () => {
    const d = deferredProvider();
    const halted = new Set<string>();
    const { mesh, registry, tick } = setup({
      maxConcurrent: 1,
      sharedProvider: d.provider,
      isHalted: (provider) => (provider ? halted.has(provider) : halted.size > 0),
    });
    const running = mesh.spawn({
      charter: "running",
      parentId: "root",
      modelConfig: { provider: "provider-a", model: "model-a" },
    });
    const worker = mesh.spawn({
      charter: "worker",
      parentId: "root",
      modelConfig: { provider: "provider-a", model: "model-a" },
      context: { type: "portable", mode: "tail" },
    });
    mesh.sendMessage(running, "go", "root");
    mesh.sendMessage(worker, "go", "root");
    await tick();
    expect(mesh.queuedThreadIds()).toEqual(new Set([worker]));

    // Stage the cross-provider swap while worker already sits queued behind
    // mesh capacity, then halt the new provider — not the old one it's
    // registered under.
    mesh.setActorModel(worker, { provider: "provider-b", model: "model-b" }, "root");
    expect(registry.get(worker)?.modelConfig?.[0]?.provider).toBe("provider-b");
    halted.add("provider-b");

    expect(mesh.cancelHaltedQueuedRuns()).toEqual([worker]);
    await tick();
    expect(mesh.queuedThreadIds()).toEqual(new Set());

    halted.delete("provider-b");
    expect(mesh.resumeCancelledRuns()).toEqual([worker]);
    await tick();
    expect(mesh.queuedThreadIds()).toEqual(new Set([worker]));

    // Free the concurrency slot: worker is admitted here, after the swap.
    d.releaseAll();
    await tick();

    expect(registry.get(worker)?.modelConfig?.[0]?.provider).toBe("provider-b");
    expect(d.pending()).toBe(1);

    d.releaseAll();
    await tick();
  });

  it("parks a queued model update during shutdown and replays it once draining lifts", async () => {
    const d = deferredProvider();
    let shuttingDown = false;
    const { mesh, registry, tick } = setup({
      maxConcurrent: 1,
      sharedProvider: d.provider,
      isShuttingDown: () => shuttingDown,
    });
    const blocker = mesh.spawn({ charter: "blocker", parentId: "root" });
    const worker = mesh.spawn({
      charter: "worker",
      parentId: "root",
      modelConfig: { provider: "provider-a", model: "model-a" },
      context: { type: "portable", mode: "tail" },
    });

    mesh.sendMessage(blocker, "hold the slot", "root");
    mesh.sendMessage(worker, "work", "root");
    await tick();
    expect(mesh.queuedThreadIds()).toEqual(new Set([worker]));

    // The setter itself must park an existing reservation while the mesh is
    // draining; a preflight skip would otherwise consume it without a resume
    // record.
    shuttingDown = true;
    mesh.setActorModel(worker, { provider: "provider-b", model: "model-b" }, "root");
    await tick();
    expect(mesh.queuedThreadIds()).toEqual(new Set());
    expect(mesh.getSelection(worker)).toBeUndefined();
    // Parked, but the update itself is applied and persisted (#652).
    expect(registry.get(worker)?.modelConfig?.[0]?.provider).toBe("provider-b");
    expect(registry.get(worker)?.desiredModelConfig).toBeUndefined();

    shuttingDown = false;
    expect(mesh.resumeCancelledRuns()).toEqual([worker]);
    await tick();
    expect(mesh.queuedThreadIds()).toEqual(new Set([worker]));

    d.releaseAll();
    await tick();
    expect(registry.get(worker)?.modelConfig?.[0]?.provider).toBe("provider-b");
    expect(d.pending()).toBe(1);

    d.releaseAll();
    await tick();
  });

  it("runningThreadIds excludes a halt-gated wake (nothing actually executes)", async () => {
    const d = deferredProvider();
    // Halted: every wake is gated off in beforeRun before the run body, so the
    // actor must never be reported as running even though it was poked.
    const { mesh, tick } = setup({ sharedProvider: d.provider, isHalted: () => true });
    const w1 = mesh.spawn({ charter: "w1", parentId: "root" });

    mesh.sendMessage(w1, "go", "root");
    await tick();
    expect(mesh.runningThreadIds()).toEqual(new Set());
    expect(d.pending()).toBe(0); // the gate stopped it before the provider ran
  });

  it("does not block the spawner — spawn and message both return synchronously", async () => {
    const d = deferredProvider();
    const { mesh } = setup({ sharedProvider: d.provider });
    const id = mesh.spawn({ charter: "slow", parentId: "root" });
    // Returned synchronously with an id; spawn alone starts no run.
    expect(id).toBe("t1");
    expect(mesh.get(id)).toBeDefined();
    // Messaging kicks off a run that blocks, but the call itself returns at once.
    expect(() => mesh.sendMessage(id, "go", "root")).not.toThrow();
    d.releaseAll();
  });

  it("a revoke triggers the unmount hook for the endpoint, idempotently", async () => {
    const revoked: Array<[string, string]> = [];
    const registry = new InMemoryActorRepository();
    registry.upsert({
      id: "root",
      charter: "root",
      parentId: null,
      executionConfig: { unsandboxed: true },
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });
    registry.upsert({
      id: "iu-thread",
      charter: "iu steward",
      parentId: "root",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });
    const grants = capabilityAdminFor("root");
    const mesh = new ActorMesh({
      actors: registry,
      capabilityGrants: grants,
      writer: memoryGrantWriter({
        actors: registry,
        grants,
        experiments: new InMemoryExperimentEnrollmentStore(),
      }),
      createActor: () => ({}) as unknown as Actor,
      onCapabilityRevoked: (actorId, capability) => {
        revoked.push([actorId, capability]);
      },
    });
    // The hook fires even if the store had no active grant, so a stale mounted
    // endpoint is always torn down (idempotent teardown).
    await mesh.revokeCapability("iu-thread", "understanding-write", "root");
    expect(revoked).toEqual([["iu-thread", "understanding-write"]]);
  });

  it("a grant triggers the live-mount hook after the grant is active", async () => {
    const mounted: Array<[string, string, string[]]> = [];
    const registry = new InMemoryActorRepository();
    registry.upsert({
      id: "root",
      charter: "root",
      parentId: null,
      executionConfig: { unsandboxed: true },
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });
    registry.upsert({
      id: "iu-thread",
      charter: "iu steward",
      parentId: "root",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });
    const grants = capabilityAdminFor("root");
    const mesh = new ActorMesh({
      actors: registry,
      capabilityGrants: grants,
      writer: memoryGrantWriter({
        actors: registry,
        grants,
        experiments: new InMemoryExperimentEnrollmentStore(),
      }),
      createActor: () => ({}) as unknown as Actor,
      grantableCapabilities: new Set(["understanding-write"]),
      onCapabilityGranted: (actorId, capability) => {
        mounted.push([actorId, capability, mesh.activeCapabilitiesFor(actorId)]);
      },
    });

    await mesh.grantCapability("iu-thread", "understanding-write", "root");
    expect(mounted).toEqual([["iu-thread", "understanding-write", ["understanding-write"]]]);
  });

  // ── Grantor authorization (#1346): capability-admin grants/revokes within its
  // subtree; non-admin delegation follows the grant row's `delegable` flag.

  it("root grants any grantable capability to any actor (unchanged), audited with peerId = grantor", async () => {
    const events: MeshEventInput[] = [];
    const { mesh, registry } = setup({
      events: (e) => events.push(e),
      grantableCapabilities: new Set(["understanding-write", "secret"]),
    });
    registry.upsert({
      id: "iu-thread",
      charter: "iu steward",
      parentId: "root",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });
    await mesh.grantCapability("iu-thread", "understanding-write", "root");
    expect(mesh.activeCapabilitiesFor("iu-thread")).toEqual(["understanding-write"]);
    expect(events.find((e) => e.kind === "capability_granted")).toMatchObject({
      actorId: "iu-thread",
      detail: "understanding-write",
      payload: JSON.stringify({ grantedBy: "root" }),
    });
  });

  it("requires calendar-read grants to name an explicit calendar ID", async () => {
    const { mesh, registry } = setup({
      grantableCapabilities: new Set(["calendar-read"]),
    });
    registry.upsert({
      id: "iu-thread",
      charter: "iu steward",
      parentId: "root",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });

    await expect(mesh.grantCapability("iu-thread", "calendar-read", "root")).rejects.toThrow(
      "bare calendar-read grant is not allowed"
    );
    await expect(mesh.grantCapability("iu-thread", "calendar-read:", "root")).rejects.toThrow(
      "bare calendar-read grant is not allowed"
    );
    await expect(
      mesh.grantCapability("iu-thread", "calendar-read:account:", "root")
    ).rejects.toThrow("calendar-read grant must specify");
    await mesh.grantCapability("iu-thread", "calendar-read:person@example.com", "root");
    await mesh.grantCapability("iu-thread", "calendar-read:account:a@example.com", "root");
    expect(mesh.activeCapabilitiesFor("iu-thread")).toEqual([
      "calendar-read:person@example.com",
      "calendar-read:account:a@example.com",
    ]);
  });

  it("requires calendar-write grants to name an explicit calendar ID", async () => {
    const { mesh, registry } = setup({
      grantableCapabilities: new Set(["calendar-write"]),
    });
    registry.upsert({
      id: "iu-thread",
      charter: "iu steward",
      parentId: "root",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });

    await expect(mesh.grantCapability("iu-thread", "calendar-write", "root")).rejects.toThrow(
      "bare calendar-write grant is not allowed"
    );
    await expect(mesh.grantCapability("iu-thread", "calendar-write:", "root")).rejects.toThrow(
      "bare calendar-write grant is not allowed"
    );
    await mesh.grantCapability("iu-thread", "calendar-write:person@example.com", "root");
    expect(mesh.activeCapabilitiesFor("iu-thread")).toEqual(["calendar-write:person@example.com"]);
  });

  it("requires email-send grants to name an explicit recipient", async () => {
    const { mesh, registry } = setup({
      grantableCapabilities: new Set(["email-send"]),
    });
    registry.upsert({
      id: "iu-thread",
      charter: "iu steward",
      parentId: "root",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });

    await expect(mesh.grantCapability("iu-thread", "email-send", "root")).rejects.toThrow(
      "bare email-send grant is not allowed"
    );
    await expect(mesh.grantCapability("iu-thread", "email-send:", "root")).rejects.toThrow(
      "bare email-send grant is not allowed"
    );
    await mesh.grantCapability("iu-thread", "email-send:person@example.com", "root");
    expect(mesh.activeCapabilitiesFor("iu-thread")).toEqual(["email-send:person@example.com"]);
  });

  it("allows bare drive-read grants as well as scoped folder grants", async () => {
    const { mesh, registry } = setup({
      grantableCapabilities: new Set(["drive-read"]),
    });
    registry.upsert({
      id: "iu-thread",
      charter: "iu steward",
      parentId: "root",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });

    await mesh.grantCapability("iu-thread", "drive-read", "root");
    await mesh.grantCapability("iu-thread", "drive-read:some-folder", "root");
    expect(mesh.activeCapabilitiesFor("iu-thread")).toEqual([
      "drive-read",
      "drive-read:some-folder",
    ]);
  });

  it("requires a space name for chat-write grants", async () => {
    const { mesh, registry } = setup({
      grantableCapabilities: new Set(["chat-write"]),
    });
    registry.upsert({
      id: "worker-thread",
      charter: "doc-toolkit steward",
      parentId: "root",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });

    await expect(mesh.grantCapability("worker-thread", "chat-write", "root")).rejects.toThrow(
      "bare chat-write grant is not allowed"
    );
    await expect(mesh.grantCapability("worker-thread", "chat-write:", "root")).rejects.toThrow(
      "bare chat-write grant is not allowed"
    );

    await mesh.grantCapability("worker-thread", "chat-write:spaces/AAQA29JwOwg", "root");
    expect(mesh.activeCapabilitiesFor("worker-thread")).toEqual(["chat-write:spaces/AAQA29JwOwg"]);
  });

  it("grants channel-scoped slack-write by its base capability (#1003)", async () => {
    const { mesh, registry } = setup({
      grantableCapabilities: new Set(["slack-write"]),
    });
    registry.upsert({
      id: "worker-thread",
      charter: "doc-toolkit steward",
      parentId: "root",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });

    // The mount path already aggregates `slack-write:<channel>` rows by base;
    // the grant path has to accept them for that mount to be reachable.
    await mesh.grantCapability("worker-thread", "slack-write:*", "root");
    await mesh.grantCapability("worker-thread", "slack-write:C0123456789", "root");
    expect(mesh.activeCapabilitiesFor("worker-thread")).toEqual([
      "slack-write:*",
      "slack-write:C0123456789",
    ]);
  });

  it("a parent with a delegable secret grant delegates to its child, audited with peerId = grantor", async () => {
    const events: MeshEventInput[] = [];
    const { mesh } = setup({
      events: (e) => events.push(e),
      grantableCapabilities: new Set(["secret"]),
    });
    const parent = mesh.spawn({ charter: "parent", parentId: "root" });
    const child = mesh.spawn({ charter: "child", parentId: parent });
    await mesh.grantCapability(parent, "secret:gemini-api-key", "root", "descendants");
    expect(
      events.find((e) => e.kind === "capability_granted" && e.actorId === parent)
    ).toMatchObject({
      actorId: parent,
      detail: "secret:gemini-api-key",
      payload: JSON.stringify({ grantedBy: "root", delegable: "descendants" }),
    });

    await mesh.grantCapability(child, "secret:gemini-api-key", parent);
    expect(mesh.activeCapabilitiesFor(child)).toEqual(["secret:gemini-api-key"]);
    expect(
      events.find((e) => e.kind === "capability_granted" && e.actorId === child)
    ).toMatchObject({
      actorId: child,
      detail: "secret:gemini-api-key",
      payload: JSON.stringify({ grantedBy: parent }),
    });

    // Re-granting without `delegable` clears the flag in the emitted event too.
    await mesh.grantCapability(parent, "secret:gemini-api-key", "root");
    expect(
      events.filter((e) => e.kind === "capability_granted" && e.actorId === parent).at(-1)
    ).toMatchObject({
      actorId: parent,
      detail: "secret:gemini-api-key",
      payload: JSON.stringify({ grantedBy: "root" }),
    });

    // ...and revokes it again.
    await mesh.revokeCapability(child, "secret:gemini-api-key", parent);
    expect(mesh.activeCapabilitiesFor(child)).toEqual([]);
  });

  it("a parent with descendants reach delegates to descendants, not siblings or itself", async () => {
    const { mesh } = setup({
      grantableCapabilities: new Set(["secret"]),
    });
    const parent = mesh.spawn({ charter: "parent", parentId: "root" });
    const sibling = mesh.spawn({ charter: "sibling", parentId: "root" });
    const child = mesh.spawn({ charter: "child", parentId: parent });
    const grandchild = mesh.spawn({ charter: "grandchild", parentId: child });
    await mesh.grantCapability(parent, "secret:gemini-api-key", "root", "descendants");

    await expect(mesh.grantCapability(sibling, "secret:gemini-api-key", parent)).rejects.toThrow(
      /own subtree/
    );
    await expect(
      mesh.grantCapability(grandchild, "secret:gemini-api-key", parent)
    ).resolves.not.toThrow();
    await expect(mesh.grantCapability(parent, "secret:gemini-api-key", parent)).rejects.toThrow(
      /cannot delegate secret:gemini-api-key to itself/
    );
    await expect(
      mesh.grantCapability("ghost-grantee", "secret:gemini-api-key", parent)
    ).rejects.toThrow("unknown thread id: ghost-grantee");
    expect(mesh.activeCapabilitiesFor(sibling)).toEqual([]);
    expect(mesh.activeCapabilitiesFor(grandchild)).toEqual(["secret:gemini-api-key"]);
    // A non-descendant revoke is rejected (a parent can't strip a grant it did not make).
    await expect(mesh.revokeCapability(sibling, "secret:gemini-api-key", parent)).rejects.toThrow(
      /only a capability-admin holder or the grantor of an active grant may revoke/
    );
    await expect(
      mesh.revokeCapability("ghost-grantee", "secret:gemini-api-key", parent)
    ).rejects.toThrow("unknown thread id: ghost-grantee");
  });

  describe("generic secret capability containment and grant rules", () => {
    it("rejects bare secret and bare secret: grants", async () => {
      const { mesh } = setup({
        grantableCapabilities: new Set(["secret"]),
      });
      const child = mesh.spawn({ charter: "child", parentId: "root" });
      await expect(mesh.grantCapability(child, "secret", "root")).rejects.toThrow(
        /bare secret grant is not allowed/
      );
      await expect(mesh.grantCapability(child, "secret:", "root")).rejects.toThrow(
        /bare secret grant is not allowed/
      );
    });

    it("rejects path traversal, absolute paths, missing files, symlink escapes, and directories", async () => {
      const customSecretsDir = mkdtempSync(join(tmpdir(), "rusa-custom-secrets-"));
      const outsideDir = mkdtempSync(join(tmpdir(), "rusa-outside-"));
      writeFileSync(join(outsideDir, "outside-secret"), "outside");
      symlinkSync(join(outsideDir, "outside-secret"), join(customSecretsDir, "escape-link"));
      mkdirSync(join(customSecretsDir, "nested-dir"));
      writeFileSync(join(customSecretsDir, "valid-secret"), "hello");

      const { mesh } = setup({
        secretsDir: customSecretsDir,
        grantableCapabilities: new Set(["secret"]),
      });
      const child = mesh.spawn({ charter: "child", parentId: "root" });

      // Path traversal
      await expect(mesh.grantCapability(child, "secret:../outside", "root")).rejects.toThrow(
        /path traversal/
      );
      // Absolute path
      await expect(mesh.grantCapability(child, "secret:/etc/passwd", "root")).rejects.toThrow(
        /absolute path/
      );
      // Missing file
      await expect(mesh.grantCapability(child, "secret:missing-secret", "root")).rejects.toThrow(
        /secret file does not exist/
      );
      // Symlink escape
      await expect(mesh.grantCapability(child, "secret:escape-link", "root")).rejects.toThrow(
        /escapes secrets directory/
      );
      // Non-regular file (directory)
      await expect(mesh.grantCapability(child, "secret:nested-dir", "root")).rejects.toThrow(
        /regular file/
      );

      // Valid regular file succeeds
      await expect(
        mesh.grantCapability(child, "secret:valid-secret", "root")
      ).resolves.not.toThrow();
      expect(mesh.activeCapabilitiesFor(child)).toEqual(["secret:valid-secret"]);

      rmSync(customSecretsDir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    });

    it("a non-root parent cannot delegate a secret outside the explicit allow-list, even to a direct child and even when the file exists", async () => {
      const customSecretsDir = mkdtempSync(join(tmpdir(), "rusa-custom-secrets-"));
      // Every one of these is a real regular file inside the directory: the
      // refusal must come from AUTHORIZATION, not from containment.
      writeFileSync(join(customSecretsDir, "gemini-api-key"), "synthetic-gemini-value");
      writeFileSync(join(customSecretsDir, "mistral-api-key"), "synthetic-mistral-value");
      writeFileSync(join(customSecretsDir, "webhook-secret"), "synthetic-webhook-value");
      writeFileSync(join(customSecretsDir, "glass-goals-password"), "synthetic-password");

      const events: MeshEventInput[] = [];
      const { mesh } = setup({
        events: (e) => events.push(e),
        secretsDir: customSecretsDir,
        grantableCapabilities: new Set(["secret"]),
      });
      const parent = mesh.spawn({ charter: "parent", parentId: "root" });
      const child = mesh.spawn({ charter: "child", parentId: parent });

      for (const guessed of [
        "secret:webhook-secret",
        "secret:glass-goals-password",
        "secret:no-such-file",
        "secret",
        "secret:",
      ]) {
        await expect(mesh.grantCapability(child, guessed, parent)).rejects.toThrow(
          /lacks capability-admin and holds no delegable grant|bare secret grant/
        );
      }
      expect(mesh.activeCapabilitiesFor(child)).toEqual([]);
      expect(events.filter((e) => e.kind === "capability_granted")).toEqual([]);
      // The refusal is the same whether or not the guessed file exists: a
      // non-root grantor gets no existence oracle over the secrets directory.
      await expect(mesh.grantCapability(child, "secret:webhook-secret", parent)).rejects.toThrow(
        /lacks capability-admin and holds no delegable grant covering secret:webhook-secret/
      );
      await expect(mesh.grantCapability(child, "secret:no-such-file", parent)).rejects.toThrow(
        /lacks capability-admin and holds no delegable grant covering secret:no-such-file/
      );
      // Nor may the parent strip such a grant that root made.
      await mesh.grantCapability(child, "secret:webhook-secret", "root");
      await expect(mesh.revokeCapability(child, "secret:webhook-secret", parent)).rejects.toThrow(
        /cannot revoke secret:webhook-secret from .*: it was granted by root/
      );
      expect(mesh.activeCapabilitiesFor(child)).toEqual(["secret:webhook-secret"]);

      // Once granted with delegable: "descendants", the parent can delegate and revoke them.
      await mesh.grantCapability(parent, "secret:gemini-api-key", "root", "descendants");
      await mesh.grantCapability(parent, "secret:mistral-api-key", "root", "descendants");
      await mesh.grantCapability(child, "secret:gemini-api-key", parent);
      await mesh.grantCapability(child, "secret:mistral-api-key", parent);
      expect(mesh.activeCapabilitiesFor(child).sort()).toEqual([
        "secret:gemini-api-key",
        "secret:mistral-api-key",
        "secret:webhook-secret",
      ]);
      await mesh.revokeCapability(child, "secret:gemini-api-key", parent);
      await mesh.revokeCapability(child, "secret:mistral-api-key", parent);
      expect(mesh.activeCapabilitiesFor(child)).toEqual(["secret:webhook-secret"]);

      rmSync(customSecretsDir, { recursive: true, force: true });
    });

    it("root may grant any contained secret, and a delegated LLM-key grant still fails containment when the file is missing", async () => {
      const customSecretsDir = mkdtempSync(join(tmpdir(), "rusa-custom-secrets-"));
      writeFileSync(join(customSecretsDir, "webhook-secret"), "synthetic-webhook-value");

      const { mesh, capabilityGrants } = setup({
        secretsDir: customSecretsDir,
        grantableCapabilities: new Set(["secret"]),
      });
      const parent = mesh.spawn({ charter: "parent", parentId: "root" });
      const child = mesh.spawn({ charter: "child", parentId: parent });

      await mesh.grantCapability(child, "secret:webhook-secret", "root");
      expect(mesh.activeCapabilitiesFor(child)).toEqual(["secret:webhook-secret"]);
      // Parent holds a delegable grant for the secret, but no such file on this host: containment still gates it.
      capabilityGrants.grant({
        actorId: parent,
        capability: "secret:gemini-api-key",
        grantedBy: "root",
        grantedAt: "2026-01-01T00:00:00Z",
        delegable: "descendants",
      });
      await expect(mesh.grantCapability(child, "secret:gemini-api-key", parent)).rejects.toThrow(
        /secret file does not exist/
      );
      expect(mesh.activeCapabilitiesFor(child)).toEqual(["secret:webhook-secret"]);

      rmSync(customSecretsDir, { recursive: true, force: true });
    });

    it("revocation succeeds even if host secret file was deleted after grant", async () => {
      const customSecretsDir = mkdtempSync(join(tmpdir(), "rusa-custom-secrets-"));
      writeFileSync(join(customSecretsDir, "ephemeral-secret"), "hello");

      const { mesh } = setup({
        secretsDir: customSecretsDir,
        grantableCapabilities: new Set(["secret"]),
      });
      const child = mesh.spawn({ charter: "child", parentId: "root" });

      await mesh.grantCapability(child, "secret:ephemeral-secret", "root");
      expect(mesh.activeCapabilitiesFor(child)).toEqual(["secret:ephemeral-secret"]);

      // Delete file on host
      rmSync(join(customSecretsDir, "ephemeral-secret"));

      // Revocation must still succeed
      await expect(
        mesh.revokeCapability(child, "secret:ephemeral-secret", "root")
      ).resolves.toBeUndefined();
      expect(mesh.activeCapabilitiesFor(child)).toEqual([]);

      rmSync(customSecretsDir, { recursive: true, force: true });
    });
  });

  it("root grant and revoke on an unknown grantee throw unknown thread id error ", async () => {
    const { mesh } = setup({
      grantableCapabilities: new Set(["understanding-write", "secret"]),
    });
    await expect(
      mesh.grantCapability("ghost-grantee", "understanding-write", "root")
    ).rejects.toThrow("unknown thread id: ghost-grantee");
    await expect(
      mesh.revokeCapability("ghost-grantee", "understanding-write", "root")
    ).rejects.toThrow("unknown thread id: ghost-grantee");
  });

  it("reserves obligations-admin grant and revoke for the authenticated operator boundary (#1003)", async () => {
    const { mesh, capabilityGrants } = setup({
      grantableCapabilities: new Set([OBLIGATIONS_ADMIN_CAPABILITY]),
    });
    const child = mesh.spawn({ charter: "child", parentId: "root" });

    await expect(mesh.grantCapability(child, OBLIGATIONS_ADMIN_CAPABILITY, "root")).rejects.toThrow(
      /authenticated operator/
    );
    capabilityGrants.grant({
      actorId: child,
      capability: OBLIGATIONS_ADMIN_CAPABILITY,
      grantedBy: "operator:test",
      grantedAt: "2026-10-16T05:30:00.000Z",
    });
    await expect(
      mesh.revokeCapability(child, OBLIGATIONS_ADMIN_CAPABILITY, "root")
    ).rejects.toThrow(/authenticated operator/);
    expect(mesh.hasActiveCapability(child, OBLIGATIONS_ADMIN_CAPABILITY)).toBe(true);
  });

  it("a parent cannot grant an undelegable capability, even to its direct child", async () => {
    const { mesh } = setup({
      grantableCapabilities: new Set(["understanding-write", "secret"]),
    });
    const parent = mesh.spawn({ charter: "parent", parentId: "root" });
    const child = mesh.spawn({ charter: "child", parentId: parent });

    await expect(mesh.grantCapability(child, "understanding-write", parent)).rejects.toThrow(
      /lacks capability-admin and holds no delegable grant covering understanding-write/
    );
    expect(mesh.activeCapabilitiesFor(child)).toEqual([]);
    await expect(mesh.revokeCapability(child, "understanding-write", parent)).rejects.toThrow(
      /only a capability-admin holder or the grantor of an active grant may revoke/
    );
  });

  it("an unknown grantor is never root (fail-closed)", async () => {
    const { mesh, registry } = setup({
      grantableCapabilities: new Set(["understanding-write"]),
    });
    registry.upsert({
      id: "iu-thread",
      charter: "iu steward",
      parentId: "root",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });
    await expect(mesh.grantCapability("iu-thread", "understanding-write", "ghost")).rejects.toThrow(
      /lacks capability-admin/
    );
  });

  it("refuses grant authority to a parentless non-root record (ab-rig-holder shape) ", async () => {
    const { mesh, registry } = setup({
      grantableCapabilities: new Set(["understanding-write"]),
    });
    registry.upsert({
      id: "ab-rig-holder",
      charter: "rig holder",
      parentId: null,
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });
    registry.upsert({
      id: "legacy-parentless",
      charter: "legacy parentless record",
      parentId: null,
      executionConfig: { unsandboxed: true },
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });
    registry.upsert({
      id: "iu-thread",
      charter: "iu steward",
      parentId: "root",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });

    // Root has grant and revoke authority
    await expect(
      mesh.grantCapability("iu-thread", "understanding-write", "root")
    ).resolves.not.toThrow();
    await expect(
      mesh.revokeCapability("iu-thread", "understanding-write", "root")
    ).resolves.not.toThrow();

    // A sandboxed parentless record (ab-rig-holder shape) is refused grant & revoke authority
    await expect(
      mesh.grantCapability("iu-thread", "understanding-write", "ab-rig-holder")
    ).rejects.toThrow(
      /lacks capability-admin and holds no delegable grant covering understanding-write/
    );
    await expect(
      mesh.revokeCapability("iu-thread", "understanding-write", "ab-rig-holder")
    ).rejects.toThrow(
      /only a capability-admin holder or the grantor of an active grant may revoke/
    );

    // So is a parentless record that runs unsandboxed, as root does: neither
    // topology nor running unsandboxed confers authority
    await expect(
      mesh.grantCapability("iu-thread", "understanding-write", "legacy-parentless")
    ).rejects.toThrow(
      /lacks capability-admin and holds no delegable grant covering understanding-write/
    );
  });

  it("scopes a capability-admin holder's authority to its own subtree; a second parentless root holds none until granted (#549)", async () => {
    const { mesh, registry, capabilityGrants } = setup({
      grantableCapabilities: new Set(["understanding-write"]),
    });
    registry.upsert({
      id: "account-b-root",
      charter: "another account root",
      parentId: null,
      executionConfig: { unsandboxed: true },
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });
    registry.upsert({
      id: "account-b-child",
      charter: "another account child",
      parentId: "account-b-root",
      status: "active",
      createdAt: "2026-01-01T00:00:00Z",
    });

    await expect(
      mesh.grantCapability("account-b-child", "understanding-write", "root")
    ).rejects.toThrow(/own subtree/);
    // Being parentless confers nothing: the other tree's root is refused
    // until it holds capability-admin itself (a row, not a topology inference).
    await expect(
      mesh.grantCapability("account-b-child", "understanding-write", "account-b-root")
    ).rejects.toThrow(/lacks capability-admin/);
    capabilityGrants.grant({
      actorId: "account-b-root",
      capability: CAPABILITY_ADMIN_CAPABILITY,
      grantedBy: "test",
      grantedAt: "2026-01-01T00:00:00Z",
    });
    await expect(
      mesh.grantCapability("account-b-child", "understanding-write", "account-b-root")
    ).resolves.not.toThrow();
  });

  it('routes the grandfathered "root" id to a generated-id root', async () => {
    const generatedRootId = "11111111-1111-4111-8111-111111111111";
    const inboxStore = createMemoryInboxStore();
    const { mesh, tick } = setup({ rootId: generatedRootId, inboxStore });

    expect(mesh.sendMessage("root", "legacy address", "worker")).toEqual({ delivered: true });
    await tick();
    expect(inboxStore.entries.some((entry) => entry.actorId === generatedRootId)).toBe(true);
  });

  it('resolves the grandfathered "root" address across control entry points', async () => {
    const generatedRootId = "11111111-1111-4111-8111-111111111111";
    const inboxStore = createMemoryInboxStore();
    const { mesh, registry, root } = setup({
      rootId: generatedRootId,
      inboxStore,
      grantableCapabilities: new Set(["understanding-write"]),
    });

    expect(mesh.interrupt("root", TEST_USER_ID)).toEqual({ interrupted: false, status: "idle" });

    const markUnkillable = vi.spyOn(root, "markUnkillable");
    mesh.markUnkillable("root");
    expect(markUnkillable).toHaveBeenCalledOnce();

    const parent = mesh.spawn({ charter: "parent", parentId: "root" });
    const child = mesh.spawn({ charter: "child", parentId: parent });
    expect(registry.get(parent)?.parentId).toBe(generatedRootId);
    await mesh.grantCapability(parent, "understanding-write", "root");
    expect(mesh.activeCapabilitiesFor(parent)).toEqual(["understanding-write"]);
    mesh.reparentThread(child, "root");
    expect(registry.get(child)?.parentId).toBe(generatedRootId);

    expect(mesh.runNow("root", "test")).toEqual({ queued: true });
    const nudge = inboxStore.entries.find(
      (entry) => entry.actorId === generatedRootId && entry.payload.type === "operator.run_now"
    );
    expect(nudge).toBeDefined();
    expect(mesh.selectInboxEntries("root", [nudge?.id as string])).toHaveLength(1);
    expect(mesh.selectedInboxEntries(generatedRootId)).toEqual([nudge?.id]);

    mesh.setThreadTitle("root", "Generated root");
    mesh.setThreadCharter("root", "generated root charter");
    expect(registry.get(generatedRootId)).toMatchObject({
      title: "Generated root",
      charter: "generated root charter",
    });

    const retirement = setup({ rootId: generatedRootId });
    retirement.mesh.retire("root", { force: true });
    expect(retirement.registry.get(generatedRootId)?.status).toBe("retired");
  });

  it("installs the handled-entry guard only after durable selection succeeds", () => {
    const inboxStore = createMemoryInboxStore();
    const { mesh } = setup({ inboxStore });
    const [entry] = inboxStore.append([
      { actorId: "root", source: "mesh:parent", payload: payload("mesh.message") },
    ]);

    expect(() =>
      mesh.selectInboxEntries("root", [entry.id], () => {
        throw new Error("durable focus rejected");
      })
    ).toThrow("durable focus rejected");
    expect(mesh.selectedInboxEntries("root")).toEqual([]);

    expect(mesh.selectInboxEntries("root", [entry.id], () => {})).toEqual([entry]);
    expect(mesh.selectedInboxEntries("root")).toEqual([entry.id]);
  });

  it("emits a thread-snapshot refresh when inbox selection changes", () => {
    const inboxStore = createMemoryInboxStore();
    const { mesh } = setup({ inboxStore });
    const [entry] = inboxStore.append([
      { actorId: "root", source: "mesh:parent", payload: payload("mesh.message") },
    ]);
    const deltas: Array<{ actorId: string; refreshThreadSnapshot?: boolean }> = [];
    mesh.onRuntimeStateDelta((delta) => deltas.push(delta));

    mesh.selectInboxEntries("root", [entry.id]);

    expect(deltas.at(-1)).toMatchObject({
      actorId: "root",
      refreshThreadSnapshot: true,
    });
  });

  it("reviveThread flips retired -> active, recreates the actor, keeps sessionId, and runs onRevive", async () => {
    const revived: string[] = [];
    const { mesh, registry, tick } = setup({
      onRevive: (r) => revived.push(r.id),
    });

    const id = mesh.spawn({
      charter: "task",
      parentId: "root",
      conversationId: "sess-123",
    });

    expect(registry.get(id)?.sessionId).toBe("sess-123");

    await tick();

    // Retire the actor
    mesh.retire(id);
    expect(registry.get(id)?.status).toBe("retired");
    expect(mesh.get(id)).toBeUndefined();

    // Revive the actor
    mesh.reviveThread(id);
    expect(registry.get(id)?.status).toBe("active");

    const actor = mesh.get(id);
    expect(actor).toBeDefined();
    expect(registry.get(id)?.sessionId).toBe("sess-123");

    expect(revived).toEqual([id]);
  });

  it("reviveThread throws on active or unknown id", async () => {
    const { mesh } = setup();
    const id = mesh.spawn({ charter: "task", parentId: "root" });

    // Throws on active id
    expect(() => mesh.reviveThread(id)).toThrow(/status is active/);

    // Throws on unknown id
    expect(() => mesh.reviveThread("non-existent")).toThrow(/unknown thread/);
  });

  it("setThreadTitle patches the record title (and re-titles) and throws on unknown id", async () => {
    const { mesh, registry } = setup();
    const id = mesh.spawn({ charter: "task", parentId: "root" });

    mesh.setThreadTitle(id, "My Title");
    expect(registry.get(id)?.title).toBe("My Title");

    // re-title overwrites
    mesh.setThreadTitle(id, "New Title");
    expect(registry.get(id)?.title).toBe("New Title");

    // throws on unknown id
    expect(() => mesh.setThreadTitle("non-existent", "x")).toThrow(/unknown thread/);
  });

  it("setThreadCharter replaces the record charter (wholesale) and throws on unknown id", async () => {
    const { mesh, registry } = setup();
    const id = mesh.spawn({ charter: "advisory reviewer", parentId: "root" });

    mesh.setThreadCharter(id, "dummy-repo steward — owns the repo day-to-day");
    expect(registry.get(id)?.charter).toBe("dummy-repo steward — owns the repo day-to-day");

    // replace overwrites wholesale (no append/merge)
    mesh.setThreadCharter(id, "reassigned to a fresh task");
    expect(registry.get(id)?.charter).toBe("reassigned to a fresh task");

    // refuses an empty/whitespace charter (would silently wipe the mandate),
    // leaving the existing charter intact
    expect(() => mesh.setThreadCharter(id, "   ")).toThrow(/empty charter/);
    expect(registry.get(id)?.charter).toBe("reassigned to a fresh task");

    // throws on unknown id
    expect(() => mesh.setThreadCharter("non-existent", "x")).toThrow(/unknown thread/);
  });

  it("setActorModel updates the record model, emits event, and enforces authority", async () => {
    const events: MeshEventInput[] = [];
    const modelSets: Array<{ actorId: string; newModel?: string }> = [];
    const { mesh, registry } = setup({
      events: (event) => events.push(event),
      onModelSet: (actorId, modelConfig) =>
        modelSets.push({ actorId, newModel: modelConfig[0]?.model }),
      validateModel: (_record, modelConfig) => {
        const concrete = assertConcreteModelConfig(modelConfig);
        const list = Array.isArray(concrete) ? concrete : [concrete];
        return list.map((entry) => {
          const model = entry.model?.trim();
          if (!model)
            throw new Error(
              `modelConfig entry for provider "${entry.provider}" is missing a model`
            );
          if (model === "forbidden-model") throw new Error("forbidden model");
          return { provider: entry.provider, model, effort: entry.effort };
        });
      },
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
    const sibling = mesh.spawn({ charter: "sibling", parentId: "root" });

    // Parent can set a child's model. The child is idle, so the pool applies
    // immediately, without waiting for a dispatch (#652).
    mesh.setActorModel(child, { provider: "claude", model: "claude-opus-4-8" }, parent);
    expect(registry.get(child)?.modelConfig?.[0]?.model).toBe("claude-opus-4-8");
    expect(registry.get(child)?.desiredModelConfig).toBeUndefined();
    expect(modelSets).toEqual([{ actorId: child, newModel: "claude-opus-4-8" }]);
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "actor_model_set",
        actorId: child,

        detail: "claude:claude-sonnet-5 -> claude:claude-opus-4-8",
      })
    );

    // Root can set any child's model under the same boundary rule.
    mesh.setActorModel(parent, { provider: "claude", model: "gemini-3.1-pro" }, "root");
    expect(registry.get(parent)?.modelConfig?.[0]?.model).toBe("gemini-3.1-pro");

    // An actor cannot set its own model (tier-raising guard)
    expect(() =>
      mesh.setActorModel(child, { provider: "claude", model: "claude-opus-4-8" }, child)
    ).toThrow(/cannot set its own model/);

    // Sibling cannot set model on another thread
    expect(() =>
      mesh.setActorModel(child, { provider: "claude", model: "claude-opus-4-8" }, sibling)
    ).toThrow(/not an ancestor/);

    // Refuses an empty/whitespace modelConfig pool
    expect(() => mesh.setActorModel(child, { provider: "claude", model: "   " }, parent)).toThrow(
      /missing a model/
    );

    // Throws on unknown thread
    expect(() =>
      mesh.setActorModel("non-existent", { provider: "claude", model: "claude-opus-4-8" }, "root")
    ).toThrow(/unknown thread/);

    // Validation hook failure aborts before patching registry
    expect(() =>
      mesh.setActorModel(child, { provider: "claude", model: "forbidden-model" }, parent)
    ).toThrow(/forbidden model/);
    expect(registry.get(child)?.modelConfig?.[0]?.model).toBe("claude-opus-4-8");
  });

  it("persists, updates, and clears effort independently at run boundaries", async () => {
    const events: MeshEventInput[] = [];
    const validations: Array<{ model?: string; effort?: string }> = [];
    const { mesh, registry } = setup({
      events: (event) => events.push(event),
      validateModel: (_record, modelConfig) => {
        const concrete = assertConcreteModelConfig(modelConfig);
        const list = Array.isArray(concrete) ? concrete : [concrete];
        return list.map((entry) => {
          validations.push({ model: entry.model, effort: entry.effort });
          const model = entry.model?.trim();
          if (!model)
            throw new Error(
              `modelConfig entry for provider "${entry.provider}" is missing a model`
            );
          return { provider: entry.provider, model, effort: entry.effort };
        });
      },
    });
    const child = mesh.spawn({
      charter: "codex child",
      parentId: "root",
      modelConfig: { provider: "codex", model: "gpt-5.6-sol", effort: "high" },
    });
    expect(registry.get(child)?.modelConfig).toEqual([
      { provider: "codex", model: "gpt-5.6-sol", effort: "high" },
    ]);

    // A complete-object effort-only change: same provider/model, new effort.
    mesh.setActorModel(child, { provider: "codex", model: "gpt-5.6-sol", effort: "xhigh" }, "root");
    expect(registry.get(child)?.modelConfig?.[0]?.effort).toBe("xhigh");
    expect(registry.get(child)?.desiredModelConfig).toBeUndefined();
    expect(validations).toContainEqual({ model: "gpt-5.6-sol", effort: "xhigh" });
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "actor_model_set",
        actorId: child,
        detail: "codex:gpt-5.6-sol @ high -> codex:gpt-5.6-sol @ xhigh",
      })
    );

    // Omitting effort in the complete replacement restores the provider/model default.
    mesh.setActorModel(child, { provider: "codex", model: "gpt-5.6-sol" }, "root");
    expect(registry.get(child)?.modelConfig?.[0]?.effort).toBeUndefined();
    expect(registry.get(child)?.desiredModelConfig).toBeUndefined();
  });

  it("rejects an effort-only update when there is no current model on record to carry forward", () => {
    // A root using its provider's own default model (#169) has no concrete
    // model to record — commands/start.ts leaves `modelConfig` unset on that
    // ActorRecord entirely (see rootRecord construction). With no current
    // model to fall back to, an effort-only update has nothing to carry the
    // model from and must fail rather than silently pick a default; this
    // mirrors production's `fillModelConfigFromCurrent` + `validateModelConfigPool`
    // wiring in start.ts, which the fake `validateModel` below stands in for.
    const validations: Array<{ model?: string; effort?: string }> = [];
    const { mesh, registry } = setup({
      validateModel: (_record, modelConfig) => {
        const concrete = assertConcreteModelConfig(modelConfig);
        const list = Array.isArray(concrete) ? concrete : [concrete];
        return list.map((entry) => {
          validations.push({ model: entry.model, effort: entry.effort });
          const model = entry.model?.trim();
          if (!model)
            throw new Error(
              `modelConfig entry for provider "${entry.provider}" is missing a model`
            );
          return { provider: entry.provider, model, effort: entry.effort };
        });
      },
    });
    expect(registry.get("root")?.modelConfig).toBeUndefined();

    expect(() =>
      mesh.setActorModel("root", { provider: "claude", effort: "high" }, "root")
    ).toThrow(/missing a model/);
    expect(validations).toEqual([{ model: undefined, effort: "high" }]);
    expect(registry.get("root")?.desiredModelConfig).toBeUndefined();
  });

  it("lets only the root set its own portable model at its run boundary", async () => {
    const events: MeshEventInput[] = [];
    const modelSets: Array<{ actorId: string; newModel: string; record: ActorRecord }> = [];
    const { mesh, registry, root } = setup({
      events: (event) => events.push(event),
      onModelSet: (actorId, modelConfig, record) =>
        modelSets.push({ actorId, newModel: modelConfig[0]?.model, record }),
    });
    replaceRecord(registry, "root", {
      modelConfig: [{ provider: "claude", model: "claude-opus-4-8" }],
      context: { type: "portable", mode: "tail" },
    });
    const child = mesh.spawn({
      charter: "child",
      parentId: "root",
      modelConfig: { provider: "claude", model: "claude-sonnet-5" },
    });

    // The root sets its own model from inside a run, so the change waits for
    // that run to end.
    const running = vi.spyOn(root, "isRunning", "get").mockReturnValue(true);
    mesh.setActorModel("root", { provider: "codex", model: "gpt-5.6-sol" }, "root");

    expect(registry.get("root")?.modelConfig).toEqual([
      { provider: "claude", model: "claude-opus-4-8" },
    ]);
    expect(registry.get("root")?.desiredModelConfig).toEqual([
      { provider: "codex", model: "gpt-5.6-sol" },
    ]);
    expect(() =>
      mesh.setActorModel(child, { provider: "claude", model: "claude-opus-4-8" }, child)
    ).toThrow(/cannot set its own model/);

    running.mockReturnValue(false);
    await mesh.finishInboxRun("root");

    expect(registry.get("root")?.modelConfig).toEqual([
      { provider: "codex", model: "gpt-5.6-sol" },
    ]);
    expect(registry.get("root")?.desiredModelConfig).toBeUndefined();
    expect(modelSets).toEqual([
      {
        actorId: "root",
        newModel: "gpt-5.6-sol",
        record: expect.objectContaining({
          modelConfig: [{ provider: "codex", model: "gpt-5.6-sol" }],
        }),
      },
    ]);
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "actor_model_set",
        actorId: "root",
        detail: "claude:claude-opus-4-8 -> codex:gpt-5.6-sol",
      })
    );
  });

  it("setActorModel supports cross-provider moves for portable actors and rejects them for native actors", async () => {
    const events: MeshEventInput[] = [];
    const validations: Array<{ recordId: string; newModel?: string; newProvider?: string }> = [];
    const { mesh, registry } = setup({
      events: (event) => events.push(event),
      validateModel: (record, modelConfig) => {
        const concrete = assertConcreteModelConfig(modelConfig);
        const list = Array.isArray(concrete) ? concrete : [concrete];
        return list.map((entry) => {
          const provider = entry.provider ?? record.modelConfig?.[0]?.provider;
          validations.push({
            recordId: record.id,
            newModel: entry.model,
            newProvider: entry.provider,
          });
          if (provider === "antigravity" && entry.model === "invalid-model") {
            throw new Error("invalid model for antigravity");
          }
          const sel = normalizeModelEffortSelection(provider as string, entry.model, entry.effort);
          if (!sel.model) {
            throw new Error(`modelConfig entry for provider "${provider}" is missing a model`);
          }
          return { provider: provider as string, model: sel.model, effort: sel.effort };
        });
      },
    });

    // 1. Portable tail actor cross-provider move
    const portableChild = mesh.spawn({
      charter: "portable child",
      parentId: "root",
      modelConfig: { provider: "claude", model: "claude-opus-4-8" },
      context: { type: "portable", mode: "tail" },
    });
    mesh.setActorModel(
      portableChild,
      { provider: "antigravity", model: "gemini-3.7-flash-high" },
      "root"
    );
    expect(registry.get(portableChild)?.modelConfig).toEqual([
      { provider: "antigravity", model: "gemini-3.7-flash", effort: "high" },
    ]);
    expect(registry.get(portableChild)?.desiredModelConfig).toBeUndefined();
    expect(validations).toContainEqual({
      recordId: portableChild,
      newModel: "gemini-3.7-flash-high",
      newProvider: "antigravity",
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "actor_model_set",
        actorId: portableChild,
        detail: "claude:claude-opus-4-8 -> antigravity:gemini-3.7-flash @ high",
      })
    );

    // 2. Portable tail actor cross-provider move
    const tailChild = mesh.spawn({
      charter: "tail child",
      parentId: "root",
      modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      context: { type: "portable", mode: "tail" },
    });
    mesh.setActorModel(tailChild, { provider: "codex", model: "gpt-5.6-sol" }, "root");
    expect(registry.get(tailChild)?.modelConfig).toEqual([
      { provider: "codex", model: "gpt-5.6-sol" },
    ]);

    // 3. Validation failure aborts cross-provider move
    expect(() =>
      mesh.setActorModel(portableChild, { provider: "antigravity", model: "invalid-model" }, "root")
    ).toThrow(/invalid model for antigravity/);
    expect(registry.get(portableChild)?.modelConfig?.[0]?.model).toBe("gemini-3.7-flash");

    // 4. Non-portable (native context) actor rejects provider move
    const nativeChild = mesh.spawn({
      charter: "native child",
      parentId: "root",
      modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      context: { type: "native" },
    });
    expect(() =>
      mesh.setActorModel(
        nativeChild,
        { provider: "antigravity", model: "gemini-3.7-flash-high" },
        "root"
      )
    ).toThrow(/Cannot change provider on non-portable actor/);
    expect(registry.get(nativeChild)?.modelConfig).toEqual([
      { provider: "claude", model: "claude-sonnet-5" },
    ]);

    // 5. Default context (implicit native) rejects provider move
    const defaultContextChild = mesh.spawn({
      charter: "default child",
      parentId: "root",
      modelConfig: { provider: "claude", model: "claude-sonnet-5" },
    });
    expect(() =>
      mesh.setActorModel(
        defaultContextChild,
        { provider: "antigravity", model: "gemini-3.7-flash-high" },
        "root"
      )
    ).toThrow(/Cannot change provider on non-portable actor/);

    // 6. Native actor accepts model update when explicit provider equals existing provider
    mesh.setActorModel(nativeChild, { provider: "claude", model: "claude-opus-4-8" }, "root");
    expect(registry.get(nativeChild)?.modelConfig).toEqual([
      { provider: "claude", model: "claude-opus-4-8" },
    ]);

    // 7. Defers model/provider changes while actor is running; applies at run end
    const { provider: deferredRunProvider, releaseAll: releaseDeferred } = deferredProvider();
    const modelSetCalls: Array<{ actorId: string; newModel: string; record: ActorRecord }> = [];
    const busyMeshSetup = setup({
      sharedProvider: deferredRunProvider,
      events: (event) => events.push(event),
      onModelSet: (actorId, modelConfig, record) =>
        modelSetCalls.push({ actorId, newModel: modelConfig[0]?.model, record }),
    });

    const busyChild = busyMeshSetup.mesh.spawn({
      charter: "busy child",
      parentId: "root",
      modelConfig: { provider: "claude", model: "claude-opus-4-8" },
      context: { type: "portable", mode: "tail" },
    });

    // Start a run so the actor is running
    busyMeshSetup.mesh.sendMessage(busyChild, "run 1", "root");
    await busyMeshSetup.tick();
    expect(busyMeshSetup.mesh.activeRunState(busyChild)?.phase).toBe("running");

    // setActorModel does NOT reject when running; persists desiredModelConfig
    busyMeshSetup.mesh.setActorModel(
      busyChild,
      { provider: "antigravity", model: "gemini-3.7-flash", effort: "high" },
      "root"
    );
    expect(busyMeshSetup.registry.get(busyChild)?.modelConfig).toEqual([
      { provider: "claude", model: "claude-opus-4-8" },
    ]);
    expect(busyMeshSetup.registry.get(busyChild)?.desiredModelConfig).toEqual([
      { provider: "antigravity", model: "gemini-3.7-flash", effort: "high" },
    ]);
    expect(modelSetCalls).toHaveLength(0);

    // Overwrite test (last-write-wins before boundary)
    busyMeshSetup.mesh.setActorModel(
      busyChild,
      { provider: "codex", model: "gpt-5.6-sol" },
      "root"
    );
    expect(busyMeshSetup.registry.get(busyChild)?.desiredModelConfig).toEqual([
      { provider: "codex", model: "gpt-5.6-sol" },
    ]);

    // Complete the in-flight run; deferred model is applied at the run end boundary
    releaseDeferred();
    await busyMeshSetup.tick();
    expect(busyMeshSetup.registry.get(busyChild)?.modelConfig).toEqual([
      { provider: "codex", model: "gpt-5.6-sol" },
    ]);
    expect(busyMeshSetup.registry.get(busyChild)?.desiredModelConfig).toBeUndefined();
    expect(modelSetCalls).toContainEqual(
      expect.objectContaining({
        actorId: busyChild,
        newModel: "gpt-5.6-sol",
        record: expect.objectContaining({
          modelConfig: [{ provider: "codex", model: "gpt-5.6-sol" }],
        }),
      })
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "actor_model_set",
        actorId: busyChild,
        detail: "claude:claude-opus-4-8 -> codex:gpt-5.6-sol",
      })
    );

    // Queued run boundary test: occupy the one concurrency slot so this actor is
    // genuinely waiting in the mesh gate (rather than merely dirty while running).
    const queuedDeferred = deferredProvider();
    const queuedMeshSetup = setup({
      maxConcurrent: 1,
      sharedProvider: queuedDeferred.provider,
      events: (event) => events.push(event),
      onModelSet: (actorId, modelConfig, record) =>
        modelSetCalls.push({ actorId, newModel: modelConfig[0]?.model, record }),
    });
    const blocker = queuedMeshSetup.mesh.spawn({
      charter: "blocker",
      parentId: "root",
      modelConfig: { provider: "claude", model: "claude-sonnet-5" },
    });
    const queuedChild = queuedMeshSetup.mesh.spawn({
      charter: "queued child",
      parentId: "root",
      modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      context: { type: "portable", mode: "tail" },
    });
    queuedMeshSetup.mesh.sendMessage(blocker, "hold the slot", "root");
    await queuedMeshSetup.tick();
    expect(queuedMeshSetup.mesh.activeRunState(blocker)?.phase).toBe("running");

    queuedMeshSetup.mesh.sendMessage(queuedChild, "queued run", "root");
    await queuedMeshSetup.tick();
    expect(queuedMeshSetup.mesh.activeRunState(queuedChild)?.phase).toBe("queued");

    queuedMeshSetup.mesh.setActorModel(
      queuedChild,
      { provider: "claude", model: "claude-opus-4-8" },
      "root"
    );
    // Queued has no launched run to protect, so the tuple applies now (#652)
    // rather than at admission, and never at the end of the run it waited on.
    expect(queuedMeshSetup.registry.get(queuedChild)?.modelConfig).toEqual([
      { provider: "claude", model: "claude-opus-4-8" },
    ]);
    expect(queuedMeshSetup.registry.get(queuedChild)?.desiredModelConfig).toBeUndefined();

    // Releasing the blocker admits the queued run on the applied tuple.
    queuedDeferred.releaseAll();
    await queuedMeshSetup.tick();
    expect(queuedMeshSetup.mesh.activeRunState(queuedChild)?.phase).toBe("running");
    expect(queuedMeshSetup.registry.get(queuedChild)?.modelConfig).toEqual([
      { provider: "claude", model: "claude-opus-4-8" },
    ]);
    expect(queuedMeshSetup.registry.get(queuedChild)?.desiredModelConfig).toBeUndefined();
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "actor_model_set",
        actorId: queuedChild,
        detail: "claude:claude-sonnet-5 -> claude:claude-opus-4-8",
      })
    );

    // The now-launched run itself completes on the tuple it was admitted
    // with; nothing further is staged, so this release is a plain run end.
    queuedDeferred.releaseAll();
    await queuedMeshSetup.tick();
    expect(queuedMeshSetup.registry.get(queuedChild)?.modelConfig).toEqual([
      { provider: "claude", model: "claude-opus-4-8" },
    ]);
    expect(queuedMeshSetup.registry.get(queuedChild)?.desiredModelConfig).toBeUndefined();

    // 8. Dynamic provider halt check: moved actor obeys new provider's halt state on wake
    let providerBExecuted = false;
    let haltedProvider = "";
    const mockProviderA: CodingProvider = {
      name: "provider-a",
      providerName: "provider-a",
      run: async () => ({ success: true, exitCode: 0, output: "a" }),
    };
    const mockProviderB: CodingProvider = {
      name: "provider-b",
      providerName: "provider-b",
      run: async () => {
        providerBExecuted = true;
        return { success: true, exitCode: 0, output: "b" };
      },
    };
    const providerByName = new Map<string, CodingProvider>([["provider-a", mockProviderA]]);
    let dynamicMesh!: ActorMesh;
    const dynamicMeshSetup = setup({
      isHalted: (p) => p === haltedProvider,
      onModelSet: (actorId, modelConfig) => {
        if (modelConfig[0]?.provider === "provider-b") {
          providerByName.set("provider-b", mockProviderB);
        }
        // Production onModelSet wiring adopts the staged pool on the live actor;
        // ActorMesh itself never calls setModelConfig (see Actor.setModelConfig doc).
        dynamicMesh.get(actorId)?.setModelConfig?.(modelConfig);
      },
      createActor: (ctx) => {
        const actor = new Actor({
          id: ctx.record.id,
          cwd: `/tmp/${ctx.record.id}`,
          modelConfig: ctx.record.modelConfig ?? [{ provider: "provider-a" }],
          resolveProvider: (config) => {
            const base = providerByName.get(config.provider);
            if (!base) throw new Error(`no provider registered for ${config.provider}`);
            return {
              ...base,
              run: async (runOpts) => {
                const result = await base.run(runOpts);
                return result;
              },
            };
          },
          mcpServers: [],
          loadSessionId: () => ctx.getRecord()?.sessionId,
          saveSessionId: (id) => ctx.mesh.actors.patch(ctx.record.id, { sessionId: id }),
          buildPrompt: () => ({ prompt: "Work from your inbox." }),
          gate: ctx.gate,
          beforeRun: ctx.beforeRun,
          lifecycle: ctx.lifecycle,
          onRuntimeStateChanged: ctx.onRuntimeStateChanged,
          debounceMs: DEBOUNCE,
        });
        return actor;
      },
    });
    dynamicMesh = dynamicMeshSetup.mesh;
    const movingWorker = dynamicMeshSetup.mesh.spawn({
      charter: "moving worker",
      parentId: "root",
      modelConfig: { provider: "provider-a", model: "model-a" },
      context: { type: "portable", mode: "tail" },
    });
    // Move to provider-b
    dynamicMeshSetup.mesh.setActorModel(
      movingWorker,
      { provider: "provider-b", model: "model-b" },
      "root"
    );
    // movingWorker is idle, so the move applies immediately (#652).
    expect(dynamicMeshSetup.registry.get(movingWorker)?.modelConfig?.[0]?.provider).toBe(
      "provider-b"
    );
    dynamicMeshSetup.mesh.sendMessage(movingWorker, "run on the new provider", "root");
    await dynamicMeshSetup.tick();
    // The very next run launches on provider-b.
    expect(providerBExecuted).toBe(true);
    providerBExecuted = false;

    // When provider-b is halted, wake is skipped (provider-a halt does not block it)
    haltedProvider = "provider-b";
    dynamicMeshSetup.mesh.sendMessage(movingWorker, "do work", "root");
    await dynamicMeshSetup.tick();
    expect(providerBExecuted).toBe(false);

    // When provider-b is unhalted, wake runs on mockProviderB
    haltedProvider = "";
    dynamicMeshSetup.mesh.sendMessage(movingWorker, "do work", "root");
    await dynamicMeshSetup.tick();
    expect(providerBExecuted).toBe(true);
  });

  describe("setActorContext", () => {
    it("enforces authority: ancestor, admin subtree, self, retired, unknown", () => {
      const { mesh, registry, capabilityGrants } = setup();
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
      const sibling = mesh.spawn({
        charter: "sibling",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });

      // 1. Ancestor can set context mode
      const outcome = mesh.setActorContext(child, "brief", parent);
      expect(outcome).toBe("applied");
      expect(registry.get(child)?.context).toEqual({ type: "portable", mode: "brief" });

      // 2. Root (ancestor) can set context mode
      mesh.setActorContext(child, "tail", "root");
      expect(registry.get(child)?.context).toEqual({ type: "portable", mode: "tail" });

      // 3. Admin holder can set context mode in its own subtree
      capabilityGrants.grant({
        actorId: sibling,
        capability: ACTOR_ADMIN_CAPABILITY,
        grantedBy: "root",
        grantedAt: "2026-01-01T00:00:00Z",
      });
      const siblingChild = mesh.spawn({
        charter: "sibling child",
        parentId: sibling,
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });
      mesh.setActorContext(siblingChild, "brief", sibling);
      expect(registry.get(siblingChild)?.context).toEqual({ type: "portable", mode: "brief" });

      // 4. Admin holder cannot set context mode outside its subtree
      expect(() => mesh.setActorContext(child, "brief", sibling)).toThrow(/in its own subtree/);

      // 5. Actor cannot set its own context mode (even if admin)
      expect(() => mesh.setActorContext(sibling, "brief", sibling)).toThrow(
        /cannot change its own context mode/
      );
      expect(() => mesh.setActorContext(child, "brief", child)).toThrow(
        /cannot change its own context mode/
      );

      // 6. Non-ancestor non-admin cannot set context mode
      expect(() => mesh.setActorContext(sibling, "brief", parent)).toThrow(/not an ancestor/);

      // 7. Retired thread is refused
      const toRetire = mesh.spawn({
        charter: "retiring",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
      });
      mesh.retire(toRetire);
      expect(() => mesh.setActorContext(toRetire, "brief", "root")).toThrow(/retired thread/);

      // 8. Unknown thread is refused
      expect(() => mesh.setActorContext("unknown-id", "brief", "root")).toThrow(/unknown thread/);
    });

    it("enforces validation: unknown mode, compaction model unsupported, retired ledger mode, native with multi-entry or class", () => {
      const { mesh, registry } = setup();

      const singleModel = mesh.spawn({
        charter: "single model",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
        context: { type: "portable", mode: "tail" },
      });

      // 1. Unknown mode
      expect(() => mesh.setActorContext(singleModel, "invalid-mode", "root")).toThrow(
        /unknown context selection/
      );

      // 2. Compaction model unsupported
      expect(() =>
        mesh.setActorContext(singleModel, "native", "root", { compactionModel: "gemini-model" })
      ).toThrow(/compactionModel is not supported; portable ledger mode has been retired/);
      expect(() =>
        mesh.setActorContext(singleModel, "tail", "root", { compactionModel: "gemini-model" })
      ).toThrow(/compactionModel is not supported; portable ledger mode has been retired/);
      expect(() =>
        mesh.setActorContext(singleModel, "brief", "root", { compactionModel: "gemini-model" })
      ).toThrow(/compactionModel is not supported; portable ledger mode has been retired/);

      // 3. Retired ledger mode
      expect(() => mesh.setActorContext(singleModel, "ledger", "root")).toThrow(
        /portable ledger mode has been retired; use 'brief' or 'tail' mode instead/
      );

      // 4. Native with multi-entry pool
      const multiModel = mesh.spawn({
        charter: "multi model",
        parentId: "root",
        modelConfig: [
          { provider: "claude", model: "claude-sonnet-5" },
          { provider: "claude", model: "claude-opus-4-8" },
        ],
        context: { type: "portable", mode: "tail" },
      });
      expect(() => mesh.setActorContext(multiModel, "native", "root")).toThrow(
        /Cannot switch to native context on actor .* while it holds a multi-entry model pool.*narrow the pool first with set_actor_model/
      );

      // 5. Native with model class reference
      const classModel = mesh.spawn({
        charter: "class model",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
        context: { type: "portable", mode: "tail" },
      });
      registry.setModelSelection(classModel, { modelClass: "fast-tier" });
      expect(() => mesh.setActorContext(classModel, "native", "root")).toThrow(
        /Cannot switch to native context on actor .* while it holds a model class reference.*narrow the pool first with set_actor_model/
      );

      // 6. Native with single declared entry succeeds
      expect(() => mesh.setActorContext(singleModel, "native", "root")).not.toThrow();
      expect(registry.get(singleModel)?.context).toEqual({ type: "native" });
    });

    it("handles staged vs immediate application and emits actor_context_set", async () => {
      const events: MeshEventInput[] = [];
      const { provider: deferredRunProvider, releaseAll: releaseDeferred } = deferredProvider();
      const testSetup = setup({
        sharedProvider: deferredRunProvider,
        events: (event) => events.push(event),
      });

      const worker = testSetup.mesh.spawn({
        charter: "worker",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
        context: { type: "native" },
      });

      // 1. Idle actor applies immediately
      const appliedOutcome = testSetup.mesh.setActorContext(worker, "tail", "root");
      expect(appliedOutcome).toBe("applied");
      expect(testSetup.registry.get(worker)?.context).toEqual({ type: "portable", mode: "tail" });
      expect(testSetup.registry.get(worker)?.desiredContextConfig).toBeUndefined();
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: "actor_context_set",
          actorId: worker,
          detail: "native -> tail (applied)",
          payload: JSON.stringify({
            requester: "root",
            oldMode: "native",
            newMode: "tail",
            outcome: "applied",
          }),
        })
      );

      // 2. Running actor stages update and applies at run end
      testSetup.mesh.sendMessage(worker, "start run", "root");
      await testSetup.tick();
      expect(testSetup.mesh.activeRunState(worker)?.phase).toBe("running");

      const stagedOutcome = testSetup.mesh.setActorContext(worker, "brief", "root");
      expect(stagedOutcome).toBe("staged");
      // Still on tail while running
      expect(testSetup.registry.get(worker)?.context).toEqual({ type: "portable", mode: "tail" });
      expect(testSetup.registry.get(worker)?.desiredContextConfig).toEqual({
        type: "portable",
        mode: "brief",
      });
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: "actor_context_set",
          actorId: worker,
          detail: "tail -> brief (staged)",
          payload: JSON.stringify({
            requester: "root",
            oldMode: "tail",
            newMode: "brief",
            outcome: "staged",
          }),
        })
      );

      // Release run
      releaseDeferred();
      await testSetup.tick();

      // Now applied after run end
      expect(testSetup.registry.get(worker)?.context).toEqual({ type: "portable", mode: "brief" });
      expect(testSetup.registry.get(worker)?.desiredContextConfig).toBeUndefined();
    });

    it("manages state across context transitions (portable-to-portable, native-to-portable, portable-to-native)", () => {
      const { mesh, registry } = setup();

      // Native actor with sessionId
      const actor = mesh.spawn({
        charter: "transition actor",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
        context: { type: "native" },
        conversationId: "conv-native-123",
      });
      expect(registry.get(actor)?.sessionId).toBe("conv-native-123");

      // Native -> Portable: drops sessionId (invoked stateless)
      mesh.setActorContext(actor, "brief", "root");
      expect(registry.get(actor)?.context).toEqual({ type: "portable", mode: "brief" });
      expect(registry.get(actor)?.sessionId).toBeUndefined();

      // Portable -> Portable: preserves portable state
      mesh.setActorContext(actor, "tail", "root");
      expect(registry.get(actor)?.context).toEqual({ type: "portable", mode: "tail" });
      expect(registry.get(actor)?.sessionId).toBeUndefined();

      // Portable -> Native: starts fresh native session (sessionId stays undefined)
      mesh.setActorContext(actor, "native", "root");
      expect(registry.get(actor)?.context).toEqual({ type: "native" });
      expect(registry.get(actor)?.sessionId).toBeUndefined();
    });

    it("keeps context validation when the configured root switches itself", () => {
      const { mesh, registry } = setup();
      expect(() => mesh.setActorContext("root", "ledger", "root")).toThrow(
        /portable ledger mode has been retired; use 'brief' or 'tail' mode instead/
      );
      registry.setModelSelection("root", { modelClass: "root-tier" });
      expect(() => mesh.setActorContext("root", "native", "root")).toThrow(
        /holds a model class reference/
      );
      expect(registry.get("root")?.desiredContextConfig).toBeUndefined();
    });

    it("persists staged context mode and model changes durably across restart and applies before next launch", async () => {
      const db = new Database(":memory:");
      runMigrations(db);
      db.pragma("foreign_keys = ON");
      const actorRepo = new SqliteActorRepository(db);

      actorRepo.upsert({
        id: "root",
        charter: "Root",
        parentId: null,
        modelConfig: [{ provider: "claude", model: "claude-sonnet-5" }],
        context: { type: "native" },
        status: "active",
        createdAt: "2026-09-03T13:00:00.000Z",
      });

      const { provider: deferredRunProvider, releaseAll: releaseDeferred } = deferredProvider();
      const testSetup = setup({
        actors: actorRepo,
        sharedProvider: deferredRunProvider,
      });

      const worker = testSetup.mesh.spawn({
        charter: "worker",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
        context: { type: "native" },
      });

      testSetup.mesh.sendMessage(worker, "work", "root");
      await testSetup.tick();
      expect(testSetup.mesh.activeRunState(worker)?.phase).toBe("running");

      const contextOutcome = testSetup.mesh.setActorContext(worker, "tail", "root");
      expect(contextOutcome).toBe("staged");

      const modelOutcome = testSetup.mesh.setActorModel(
        worker,
        { provider: "codex", model: "gpt-5.6-sol" },
        "root"
      );
      expect(modelOutcome).toBe("staged");

      const rawRow = db
        .prepare("SELECT model_config, context_config FROM actors WHERE id = ?")
        .get(worker) as { model_config: string; context_config: string };
      const parsedContext = JSON.parse(rawRow.context_config);
      const parsedModel = JSON.parse(rawRow.model_config);
      expect(parsedContext.schemaVersion).toBe(3);
      expect(parsedContext.desired).toEqual({ type: "portable", mode: "tail" });
      expect(parsedModel.schemaVersion).toBe(5);
      expect(parsedModel.desiredEntries).toEqual([{ provider: "codex", model: "gpt-5.6-sol" }]);

      const reopenedRepo = new SqliteActorRepository(db);
      const reloadedWorker = reopenedRepo.get(worker);
      expect(reloadedWorker?.context).toEqual({ type: "native" });
      expect(reloadedWorker?.modelConfig).toEqual([
        { provider: "claude", model: "claude-sonnet-5" },
      ]);
      expect(reloadedWorker?.desiredContextConfig).toEqual({ type: "portable", mode: "tail" });
      expect(reloadedWorker?.desiredModelConfig).toEqual([
        { provider: "codex", model: "gpt-5.6-sol" },
      ]);

      const freshSetup = setup({
        actors: reopenedRepo,
      });

      const canRun = freshSetup.mesh.prepareRun(worker);
      expect(canRun).toBe(true);

      const launchedWorker = reopenedRepo.get(worker);
      expect(launchedWorker?.context).toEqual({ type: "portable", mode: "tail" });
      expect(launchedWorker?.desiredContextConfig).toBeUndefined();
      expect(launchedWorker?.modelConfig).toEqual([{ provider: "codex", model: "gpt-5.6-sol" }]);
      expect(launchedWorker?.desiredModelConfig).toBeUndefined();

      const clearedRow = db
        .prepare("SELECT model_config, context_config FROM actors WHERE id = ?")
        .get(worker) as { model_config: string; context_config: string };
      expect(JSON.parse(clearedRow.context_config)).toMatchObject({
        schemaVersion: 1,
        type: "portable",
      });
      expect(JSON.parse(clearedRow.context_config).desired).toBeUndefined();
      expect(JSON.parse(clearedRow.model_config)).toMatchObject({ schemaVersion: 2 });
      expect(JSON.parse(clearedRow.model_config).desiredEntries).toBeUndefined();

      releaseDeferred();
    });

    it("preserves other dimension when repeatedly setting model or context while staged", async () => {
      const { provider: deferredRunProvider, releaseAll: releaseDeferred } = deferredProvider();
      const testSetup = setup({
        sharedProvider: deferredRunProvider,
      });

      const worker = testSetup.mesh.spawn({
        charter: "worker",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
        context: { type: "native" },
      });

      testSetup.mesh.sendMessage(worker, "run", "root");
      await testSetup.tick();
      expect(testSetup.mesh.activeRunState(worker)?.phase).toBe("running");

      testSetup.mesh.setActorContext(worker, "tail", "root");
      expect(testSetup.registry.get(worker)?.desiredContextConfig).toEqual({
        type: "portable",
        mode: "tail",
      });

      testSetup.mesh.setActorModel(
        worker,
        { provider: "claude", model: "claude-opus-4-8" },
        "root"
      );
      expect(testSetup.registry.get(worker)?.desiredContextConfig).toEqual({
        type: "portable",
        mode: "tail",
      });
      expect(testSetup.registry.get(worker)?.desiredModelConfig).toEqual([
        { provider: "claude", model: "claude-opus-4-8" },
      ]);

      testSetup.mesh.setActorModel(worker, { provider: "codex", model: "gpt-5.6-sol" }, "root");
      expect(testSetup.registry.get(worker)?.desiredContextConfig).toEqual({
        type: "portable",
        mode: "tail",
      });
      expect(testSetup.registry.get(worker)?.desiredModelConfig).toEqual([
        { provider: "codex", model: "gpt-5.6-sol" },
      ]);

      testSetup.mesh.setActorContext(worker, "brief", "root");
      expect(testSetup.registry.get(worker)?.desiredContextConfig).toEqual({
        type: "portable",
        mode: "brief",
      });
      expect(testSetup.registry.get(worker)?.desiredModelConfig).toEqual([
        { provider: "codex", model: "gpt-5.6-sol" },
      ]);

      releaseDeferred();
    });

    it("clears old class binding for effective-target validation when concrete pool is staged", async () => {
      const { provider: deferredRunProvider, releaseAll: releaseDeferred } = deferredProvider();
      const testSetup = setup({
        sharedProvider: deferredRunProvider,
      });

      const worker = testSetup.mesh.spawn({
        charter: "worker",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
        context: { type: "portable", mode: "tail" },
      });
      testSetup.registry.setModelSelection(worker, { modelClass: "fast-tier" });

      testSetup.mesh.sendMessage(worker, "run", "root");
      await testSetup.tick();
      expect(testSetup.mesh.activeRunState(worker)?.phase).toBe("running");

      // Stage a concrete single-entry pool
      const modelOutcome = testSetup.mesh.setActorModel(
        worker,
        { provider: "claude", model: "claude-sonnet-5" },
        "root"
      );
      expect(modelOutcome).toBe("staged");

      // Staged native context must not throw old-class refusal because the staged
      // concrete pool clears the active class binding for effective target validation
      const contextOutcome = testSetup.mesh.setActorContext(worker, "native", "root");
      expect(contextOutcome).toBe("staged");

      expect(testSetup.mesh.validateCombinedEffectiveTarget(worker)).toBe(true);

      releaseDeferred();
      await testSetup.tick();

      const updated = testSetup.registry.get(worker);
      expect(updated?.modelClass).toBeUndefined();
      expect(updated?.modelConfig).toEqual([{ provider: "claude", model: "claude-sonnet-5" }]);
      expect(updated?.context).toEqual({ type: "native" });
      expect(updated?.desiredModelConfig).toBeUndefined();
      expect(updated?.desiredContextConfig).toBeUndefined();
    });

    it("atomically applies and clears combined durable target at run boundary", async () => {
      const db = new Database(":memory:");
      runMigrations(db);
      db.pragma("foreign_keys = ON");
      const actorRepo = new SqliteActorRepository(db);

      const { provider: deferredRunProvider, releaseAll: releaseDeferred } = deferredProvider();
      const testSetup = setup({
        actors: actorRepo,
        sharedProvider: deferredRunProvider,
      });

      const worker = testSetup.mesh.spawn({
        charter: "worker",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
        context: { type: "native" },
      });

      testSetup.mesh.sendMessage(worker, "work", "root");
      await testSetup.tick();
      expect(testSetup.mesh.activeRunState(worker)?.phase).toBe("running");

      expect(testSetup.mesh.setActorContext(worker, "tail", "root")).toBe("staged");
      expect(
        testSetup.mesh.setActorModel(worker, { provider: "codex", model: "gpt-5.6-sol" }, "root")
      ).toBe("staged");

      // Verify staged rows in DB before boundary
      const preRow = db
        .prepare("SELECT model_config, context_config FROM actors WHERE id = ?")
        .get(worker) as { model_config: string; context_config: string };
      const preModelJson = preRow.model_config;
      const preContextJson = preRow.context_config;

      // Install synthetic SQLite trigger that fails only when pending context is cleared
      db.exec(`
        CREATE TEMP TRIGGER synthetic_reject_context_clear BEFORE UPDATE ON actors
        WHEN json_extract(OLD.context_config, '$.desired') IS NOT NULL
         AND json_extract(NEW.context_config, '$.desired') IS NULL
        BEGIN SELECT RAISE(ABORT, 'synthetic context clear failure'); END;
      `);

      // Attempt prepareRun: must throw due to trigger abort
      const reopenedRepo = new SqliteActorRepository(db);
      const onModelSetSpy = vi.fn();
      const events: MeshEventInput[] = [];
      const freshSetup = setup({
        actors: reopenedRepo,
        onModelSet: onModelSetSpy,
        events: (e) => events.push(e),
      });

      expect(() => freshSetup.mesh.prepareRun(worker)).toThrow(/synthetic context clear failure/);

      // Verify that failure left BOTH active and pending dimensions completely unchanged in the DB
      const failedRow = db
        .prepare("SELECT model_config, context_config FROM actors WHERE id = ?")
        .get(worker) as { model_config: string; context_config: string };
      expect(failedRow.model_config).toBe(preModelJson);
      expect(failedRow.context_config).toBe(preContextJson);

      const workerAfterFail = reopenedRepo.get(worker);
      expect(workerAfterFail?.modelConfig).toEqual([
        { provider: "claude", model: "claude-sonnet-5" },
      ]);
      expect(workerAfterFail?.desiredModelConfig).toEqual([
        { provider: "codex", model: "gpt-5.6-sol" },
      ]);
      expect(workerAfterFail?.context).toEqual({ type: "native" });
      expect(workerAfterFail?.desiredContextConfig).toEqual({ type: "portable", mode: "tail" });

      // No callbacks or events published when boundary write aborted
      expect(onModelSetSpy).not.toHaveBeenCalled();
      const modelSetEvents = events.filter((e) => e.kind === "actor_model_set");
      expect(modelSetEvents).toHaveLength(0);

      // Drop the synthetic trigger and retry
      db.exec("DROP TRIGGER synthetic_reject_context_clear;");

      const retrySuccess = freshSetup.mesh.prepareRun(worker);
      expect(retrySuccess).toBe(true);

      // Verify both dimensions are now transitioned in DB
      const appliedRow = db
        .prepare("SELECT model_config, context_config FROM actors WHERE id = ?")
        .get(worker) as { model_config: string; context_config: string };
      expect(JSON.parse(appliedRow.context_config)).toMatchObject({
        schemaVersion: 1,
        type: "portable",
        mode: "tail",
      });
      expect(JSON.parse(appliedRow.context_config).desired).toBeUndefined();
      expect(JSON.parse(appliedRow.model_config)).toMatchObject({
        schemaVersion: 2,
        entries: [{ provider: "codex", model: "gpt-5.6-sol" }],
      });
      expect(JSON.parse(appliedRow.model_config).desiredEntries).toBeUndefined();

      // Callbacks and events published after successful durable transition
      expect(onModelSetSpy).toHaveBeenCalledTimes(1);
      const postEvents = events.filter((e) => e.kind === "actor_model_set");
      expect(postEvents).toHaveLength(1);

      releaseDeferred();
    });

    it("preserves scheduling for unchanged native actor bound to a single-entry model class while refusing transition to native while holding a class", () => {
      const db = new Database(":memory:");
      runMigrations(db);
      db.pragma("foreign_keys = ON");
      const classRepo = new ModelClassRepository(db);
      classRepo.upsert(
        "default-class",
        [{ provider: "claude", model: "claude-sonnet-5" }],
        new Date().toISOString()
      );
      classRepo.upsert(
        "worker-class",
        [{ provider: "claude", model: "claude-sonnet-5" }],
        new Date().toISOString()
      );
      const actorRepo = new SqliteActorRepository(db, undefined, classRepo);

      // Root is native and bound to a model class
      actorRepo.upsert({
        id: "root",
        charter: "Root",
        parentId: null,
        modelClass: "default-class",
        context: { type: "native" },
        status: "active",
        createdAt: "2026-09-03T13:00:00.000Z",
      });

      const { mesh, registry } = setup({
        actors: actorRepo,
        validateModel: (_record, input) => {
          if (isModelClassReference(input)) {
            const resolved = classRepo.get(input.class);
            if (!resolved) throw new Error(`unresolved class ${input.class}`);
            return resolved.modelConfig;
          }
          return Array.isArray(input)
            ? (input as ProviderModelConfig[])
            : ([input] as ProviderModelConfig[]);
        },
      });

      // 1. Unchanged native actor with a model class is schedulable and runs without refusal
      expect(mesh.validateCombinedEffectiveTarget("root")).toBe(true);
      expect(mesh.prepareRun("root")).toBe(true);

      // 2. A portable actor bound to a model class is refused when attempting to switch to native
      const worker = mesh.spawn({
        charter: "worker",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
        context: { type: "portable", mode: "tail" },
      });
      registry.setModelSelection(worker, { modelClass: "worker-class" });

      expect(() => mesh.setActorContext(worker, "native", "root")).toThrow(
        /Cannot switch to native context on actor .* while it holds a model class reference/
      );

      // 3. If a transition to native was somehow pending while holding a class, validateCombinedEffectiveTarget rejects it
      registry.patch(worker, {
        desiredContextConfig: { type: "native" },
      });
      expect(mesh.validateCombinedEffectiveTarget(worker)).toBe(false);
      expect(mesh.prepareRun(worker)).toBe(false);
    });

    it("enforces symmetric candidate validation in both staging orders between native transition and model class, preserving pending dimensions on refusal", async () => {
      const db = new Database(":memory:");
      runMigrations(db);
      db.pragma("foreign_keys = ON");
      const classRepo = new ModelClassRepository(db);
      classRepo.upsert(
        "worker-class",
        [{ provider: "claude", model: "claude-sonnet-5" }],
        new Date().toISOString()
      );
      const actorRepo = new SqliteActorRepository(db, undefined, classRepo);

      actorRepo.upsert({
        id: "root",
        charter: "Root",
        parentId: null,
        modelConfig: [{ provider: "claude", model: "claude-sonnet-5" }],
        context: { type: "native" },
        status: "active",
        createdAt: "2026-09-03T13:00:00.000Z",
      });

      const d = deferredProvider();
      const { mesh, registry, tick } = setup({
        actors: actorRepo,
        sharedProvider: d.provider,
        validateModel: (_record, input) => {
          if (isModelClassReference(input)) {
            const resolved = classRepo.get(input.class);
            if (!resolved) throw new Error(`unresolved class ${input.class}`);
            return resolved.modelConfig;
          }
          return Array.isArray(input)
            ? (input as ProviderModelConfig[])
            : ([input] as ProviderModelConfig[]);
        },
      });

      // Order A: setActorContext("native") staged first, then setActorModel({ class: "..." }) staged second
      const workerA = mesh.spawn({
        charter: "workerA",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
        context: { type: "portable", mode: "tail" },
      });
      mesh.sendMessage(workerA, "run A", "root");
      await tick();
      expect(mesh.activeRunState(workerA)?.phase).toBe("running");

      expect(mesh.setActorContext(workerA, "native", "root")).toBe("staged");
      expect(registry.get(workerA)?.desiredContextConfig).toEqual({ type: "native" });

      expect(() => mesh.setActorModel(workerA, { class: "worker-class" }, "root")).toThrow(
        /Cannot set a model class reference on actor .* while a transition to native context is pending/
      );
      // Refusal leaves pending dimensions intact
      expect(registry.get(workerA)?.desiredContextConfig).toEqual({ type: "native" });
      expect(registry.get(workerA)?.desiredModelClass).toBeUndefined();
      expect(registry.get(workerA)?.desiredModelConfig).toBeUndefined();

      // Order B: setActorModel({ class: "..." }) staged first, then setActorContext("native") staged second
      const workerB = mesh.spawn({
        charter: "workerB",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
        context: { type: "portable", mode: "tail" },
      });
      mesh.sendMessage(workerB, "run B", "root");
      await tick();
      expect(mesh.activeRunState(workerB)?.phase).toBe("running");

      expect(mesh.setActorModel(workerB, { class: "worker-class" }, "root")).toBe("staged");
      expect(registry.get(workerB)?.desiredModelClass).toBe("worker-class");

      expect(() => mesh.setActorContext(workerB, "native", "root")).toThrow(
        /Cannot switch to native context on actor .* while it holds a model class reference/
      );
      // Refusal leaves pending dimensions intact
      expect(registry.get(workerB)?.desiredModelClass).toBe("worker-class");
      expect(registry.get(workerB)?.desiredContextConfig).toBeUndefined();

      d.releaseAll();
      await tick();
    });

    it("accepts the same single-entry native target in either staging order when the running actor starts portable", async () => {
      const db = new Database(":memory:");
      runMigrations(db);
      db.pragma("foreign_keys = ON");
      const actorRepo = new SqliteActorRepository(db);

      actorRepo.upsert({
        id: "root",
        charter: "Root",
        parentId: null,
        modelConfig: [{ provider: "claude", model: "claude-sonnet-5" }],
        context: { type: "native" },
        status: "active",
        createdAt: "2026-09-03T13:00:00.000Z",
      });

      const d = deferredProvider();
      const { mesh, registry, tick } = setup({
        actors: actorRepo,
        sharedProvider: d.provider,
      });
      const nativeTarget = [{ provider: "gemini", model: "gemini-2.5-flash" }];

      // Order A: native first, then the single concrete target provider.
      const workerA = mesh.spawn({
        charter: "portable worker A",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
        context: { type: "portable", mode: "tail" },
      });
      mesh.sendMessage(workerA, "run A", "root");
      await tick();
      expect(mesh.activeRunState(workerA)?.phase).toBe("running");

      expect(mesh.setActorContext(workerA, "native", "root")).toBe("staged");
      expect(mesh.setActorModel(workerA, nativeTarget, "root")).toBe("staged");

      // Order B: the same target provider first, then native.
      const workerB = mesh.spawn({
        charter: "portable worker B",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
        context: { type: "portable", mode: "tail" },
      });
      mesh.sendMessage(workerB, "run B", "root");
      await tick();
      expect(mesh.activeRunState(workerB)?.phase).toBe("running");

      expect(mesh.setActorModel(workerB, nativeTarget, "root")).toBe("staged");
      expect(mesh.setActorContext(workerB, "native", "root")).toBe("staged");

      d.releaseAll();
      await tick();

      for (const worker of [workerA, workerB]) {
        const record = registry.get(worker);
        expect(record).toMatchObject({
          context: { type: "native" },
          modelConfig: nativeTarget,
        });
        expect(record?.sessionId).toBeUndefined();
        expect(record?.desiredContextConfig).toBeUndefined();
        expect(record?.desiredModelConfig).toBeUndefined();
      }
    });

    it("refuses staged native reversal after staged cross-provider model on running native actor, preserving pending dimensions on refusal", async () => {
      const db = new Database(":memory:");
      runMigrations(db);
      db.pragma("foreign_keys = ON");
      const actorRepo = new SqliteActorRepository(db);

      actorRepo.upsert({
        id: "root",
        charter: "Root",
        parentId: null,
        modelConfig: [{ provider: "claude", model: "claude-sonnet-5" }],
        context: { type: "native" },
        status: "active",
        createdAt: "2026-09-03T13:00:00.000Z",
      });

      const d = deferredProvider();
      const { mesh, registry, tick } = setup({
        actors: actorRepo,
        sharedProvider: d.provider,
      });

      const worker = mesh.spawn({
        charter: "native worker",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
        context: { type: "native" },
        conversationId: "sess-claude-1",
      });
      expect(registry.get(worker)?.sessionId).toBe("sess-claude-1");

      mesh.sendMessage(worker, "run", "root");
      await tick();
      expect(mesh.activeRunState(worker)?.phase).toBe("running");

      // 1. Running native actor stages portable context (e.g. tail)
      expect(mesh.setActorContext(worker, "tail", "root")).toBe("staged");
      expect(registry.get(worker)?.desiredContextConfig).toEqual({
        type: "portable",
        mode: "tail",
      });

      // 2. Stages cross-provider model (allowed because effective context is temporarily portable)
      expect(
        mesh.setActorModel(worker, [{ provider: "gemini", model: "gemini-2.5-flash" }], "root")
      ).toBe("staged");
      expect(registry.get(worker)?.desiredModelConfig).toEqual([
        { provider: "gemini", model: "gemini-2.5-flash" },
      ]);

      // 3. Reversing back to native while cross-provider model is staged is refused
      expect(() => mesh.setActorContext(worker, "native", "root")).toThrow(
        /Cannot switch to native context on actor .* while a cross-provider model change is staged \(claude -> gemini\)/
      );

      // Refusal leaves both pending dimensions intact
      expect(registry.get(worker)?.desiredContextConfig).toEqual({
        type: "portable",
        mode: "tail",
      });
      expect(registry.get(worker)?.desiredModelConfig).toEqual([
        { provider: "gemini", model: "gemini-2.5-flash" },
      ]);

      d.releaseAll();
      await tick();
    });

    it("preserves modelConfig updates and single-entry class binding for unchanged native actors absent context transition", () => {
      const db = new Database(":memory:");
      runMigrations(db);
      db.pragma("foreign_keys = ON");
      const classRepo = new ModelClassRepository(db);
      classRepo.upsert(
        "claude-class",
        [{ provider: "claude", model: "claude-sonnet-5" }],
        new Date().toISOString()
      );
      const actorRepo = new SqliteActorRepository(db, undefined, classRepo);

      actorRepo.upsert({
        id: "root",
        charter: "Root",
        parentId: null,
        modelConfig: [{ provider: "claude", model: "claude-sonnet-5" }],
        context: { type: "native" },
        status: "active",
        createdAt: "2026-09-03T13:00:00.000Z",
      });

      const { mesh, registry } = setup({
        actors: actorRepo,
        validateModel: (_record, input) => {
          if (isModelClassReference(input)) {
            const resolved = classRepo.get(input.class);
            if (!resolved) throw new Error(`unresolved class ${input.class}`);
            return resolved.modelConfig;
          }
          return Array.isArray(input)
            ? (input as ProviderModelConfig[])
            : ([input] as ProviderModelConfig[]);
        },
      });

      const worker = mesh.spawn({
        charter: "native worker",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
        context: { type: "native" },
      });

      // 1. Updating model to another model on the same provider succeeds
      mesh.setActorModel(worker, [{ provider: "claude", model: "claude-opus-4" }], "root");
      expect(registry.get(worker)?.modelConfig).toEqual([
        { provider: "claude", model: "claude-opus-4" },
      ]);

      // 2. Binding to a single-entry same-provider model class succeeds
      mesh.setActorModel(worker, { class: "claude-class" }, "root");
      expect(registry.get(worker)?.modelClass).toBe("claude-class");

      // 3. Effective target validation and scheduling succeed
      expect(mesh.validateCombinedEffectiveTarget(worker)).toBe(true);
      expect(mesh.prepareRun(worker)).toBe(true);
    });

    it("resumes retained portable ledger items and brief across portable -> native -> portable", () => {
      const db = new Database(":memory:");
      runMigrations(db);
      db.pragma("foreign_keys = ON");
      const actorRepo = new SqliteActorRepository(db);
      const contextStore = new DbPortableContextStore(db);

      actorRepo.upsert({
        id: "root",
        charter: "Root",
        parentId: null,
        modelConfig: [{ provider: "claude", model: "claude-sonnet-5" }],
        context: { type: "native" },
        status: "active",
        createdAt: "2026-09-03T13:00:00.000Z",
      });

      const { mesh } = setup({
        actors: actorRepo,
      });

      const worker = mesh.spawn({
        charter: "worker",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
        context: { type: "portable", mode: "brief" },
      });

      const initialSnapshot = {
        schemaVersion: 4 as const,
        actorId: worker,
        generation: 1,
        updatedAt: "2026-10-22T10:00:00.000Z",
        lastFoldedSourceId: "chat-1",
        compactor: null,
        items: [
          {
            id: "item-1",
            kind: "decision" as const,
            priority: "must" as const,
            status: "active" as const,
            statement: "Durable knowledge",
            evidence: [
              {
                eventId: "event-1",
                sender: "root",
                ts: "2026-10-22T10:00:00.000Z",
                quote: "Durable knowledge quote",
              },
            ],
            updatedAt: "2026-10-22T10:00:00.000Z",
          },
        ],
        brief: {
          text: "Persistent guidance",
          generation: 1,
          updatedAt: "2026-10-22T10:00:00.000Z",
        },
      };
      contextStore.save(initialSnapshot);

      expect(contextStore.load(worker).items).toHaveLength(1);
      expect(contextStore.load(worker).brief?.text).toBe("Persistent guidance");

      const mockRepos: Pick<Repositories, "actorRuns" | "obligations" | "meshChat"> = {
        actorRuns: { listRecentCompleted: () => [] } as unknown as Repositories["actorRuns"],
        obligations: { listOwned: () => [] } as unknown as Repositories["obligations"],
        meshChat: { listReceivedForActor: () => [] } as unknown as Repositories["meshChat"],
      };

      // Persisted legacy actor with mode: "ledger" is rejected before run launch
      const legacyActor: ActorRecord = {
        id: "legacy-worker",
        charter: "legacy",
        parentId: "root",
        modelConfig: [{ provider: "claude", model: "claude-sonnet-5" }],
        context: { type: "portable", mode: "ledger" },
        status: "active",
        createdAt: "2026-10-01T00:00:00.000Z",
      };
      expect(() =>
        assembleConfiguredPortableInjection(legacyActor, contextStore, mockRepos)
      ).toThrow(/portable ledger mode has been retired; use 'brief' or 'tail' mode instead/);

      // 1. Initial portable brief mode: prompt injection includes brief
      const workerBefore = actorRepo.get(worker);
      expect(workerBefore).toBeDefined();
      const initialBriefInj = workerBefore
        ? assembleConfiguredPortableInjection(workerBefore, contextStore, mockRepos)
        : undefined;
      expect(initialBriefInj?.priorContext).toContain("### Durable brief");
      expect(initialBriefInj?.priorContext).toContain("Persistent guidance");
      const initialBriefPrompt = buildWorkerPrompt(
        workerBefore?.charter ?? "",
        {
          threadId: worker,
          parentId: "root",
          gitIdentity: resolveMeshGitIdentity({
            name: "SiliconFamiliar",
            email: "siliconfamiliar@gmail.com",
          }),
        },
        initialBriefInj?.priorContext
      );
      expect(initialBriefPrompt).toContain("Persistent guidance");

      // 2. Switch to native: prompt injection is omitted
      mesh.setActorContext(worker, "native", "root");
      expect(actorRepo.get(worker)?.context).toEqual({ type: "native" });
      expect(actorRepo.get(worker)?.sessionId).toBeUndefined();

      const retainedInNative = contextStore.load(worker);
      expect(retainedInNative.items).toEqual(initialSnapshot.items);
      expect(retainedInNative.brief).toEqual(initialSnapshot.brief);

      const workerInNative = actorRepo.get(worker);
      expect(workerInNative).toBeDefined();
      const nativeInj = workerInNative
        ? assembleConfiguredPortableInjection(workerInNative, contextStore, mockRepos)
        : undefined;
      expect(nativeInj).toBeUndefined();
      const nativePrompt = buildWorkerPrompt(
        workerInNative?.charter ?? "",
        {
          threadId: worker,
          parentId: "root",
          gitIdentity: resolveMeshGitIdentity({
            name: "SiliconFamiliar",
            email: "siliconfamiliar@gmail.com",
          }),
        },
        nativeInj?.priorContext
      );
      expect(nativePrompt).not.toContain("Durable knowledge");
      expect(nativePrompt).not.toContain("Persistent guidance");

      // 3. Switch to brief: prompt injection resumes with retained brief
      mesh.setActorContext(worker, "brief", "root");
      expect(actorRepo.get(worker)?.context).toEqual({ type: "portable", mode: "brief" });
      const resumed = contextStore.load(worker);
      expect(resumed.items).toEqual(initialSnapshot.items);
      expect(resumed.brief).toEqual(initialSnapshot.brief);

      const workerInBrief = actorRepo.get(worker);
      expect(workerInBrief).toBeDefined();
      const briefInj = workerInBrief
        ? assembleConfiguredPortableInjection(workerInBrief, contextStore, mockRepos)
        : undefined;
      expect(briefInj?.priorContext).toContain("## Durable brief");
      expect(briefInj?.priorContext).toContain("Persistent guidance");
      const briefPrompt = buildWorkerPrompt(
        workerInBrief?.charter ?? "",
        {
          threadId: worker,
          parentId: "root",
          gitIdentity: resolveMeshGitIdentity({
            name: "SiliconFamiliar",
            email: "siliconfamiliar@gmail.com",
          }),
        },
        briefInj?.priorContext
      );
      expect(briefPrompt).toContain("Persistent guidance");
      expect(briefPrompt).not.toContain("Durable knowledge");
    });

    it("starts with empty portable state and drops sessionId when switching native -> portable from empty", () => {
      const db = new Database(":memory:");
      runMigrations(db);
      db.pragma("foreign_keys = ON");
      const actorRepo = new SqliteActorRepository(db);
      const contextStore = new DbPortableContextStore(db);

      actorRepo.upsert({
        id: "root",
        charter: "Root",
        parentId: null,
        modelConfig: [{ provider: "claude", model: "claude-sonnet-5" }],
        context: { type: "native" },
        status: "active",
        createdAt: "2026-09-03T13:00:00.000Z",
      });

      const { mesh } = setup({
        actors: actorRepo,
      });

      const worker = mesh.spawn({
        charter: "native worker",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-5" },
        context: { type: "native" },
        conversationId: "session-native-999",
      });
      expect(actorRepo.get(worker)?.sessionId).toBe("session-native-999");

      const mockRepos: Pick<Repositories, "actorRuns" | "obligations" | "meshChat"> = {
        actorRuns: { listRecentCompleted: () => [] } as unknown as Repositories["actorRuns"],
        obligations: { listOwned: () => [] } as unknown as Repositories["obligations"],
        meshChat: { listReceivedForActor: () => [] } as unknown as Repositories["meshChat"],
      };

      const workerNative = actorRepo.get(worker);
      expect(workerNative).toBeDefined();
      const nativeInj = workerNative
        ? assembleConfiguredPortableInjection(workerNative, contextStore, mockRepos)
        : undefined;
      expect(nativeInj).toBeUndefined();

      mesh.setActorContext(worker, "tail", "root");
      expect(actorRepo.get(worker)?.context).toEqual({ type: "portable", mode: "tail" });
      expect(actorRepo.get(worker)?.sessionId).toBeUndefined();

      const state = contextStore.load(worker);
      expect(state.items).toEqual([]);
      expect(state.brief).toBeNull();

      const workerTail = actorRepo.get(worker);
      expect(workerTail).toBeDefined();
      const tailInj = workerTail
        ? assembleConfiguredPortableInjection(workerTail, contextStore, mockRepos)
        : undefined;
      expect(tailInj?.priorContext).toBeUndefined();
    });
  });

  // #199/#652: a tuple set while an actor is queued/idle applies immediately,
  // so that actor's next run starts on it; only an in-flight run keeps its
  // launched tuple until it ends.
  describe("setActorModel dispatch-time boundary (#199, extended to pools)", () => {
    it("requotes a queued portable actor against its final replacement pool without stale launches", async () => {
      const launches: string[] = [];
      const completed: string[] = [];
      const halted = new Set<string>();
      const pacers = new Map<string, ProviderPacer>();
      const pacerFor = (provider: string): ProviderPacer => {
        let pacer = pacers.get(provider);
        if (!pacer) {
          pacer = new ProviderPacer(0);
          pacers.set(provider, pacer);
        }
        return pacer;
      };
      // The original lane is deliberately unavailable for a minute. A re-pin
      // must cancel this reservation instead of waiting to discover it stale.
      pacerFor("delayed-old").deferUntil(Date.now() + 60_000);
      pacerFor("replacement-delayed-first").deferUntil(Date.now() + 20_000);
      pacerFor("replacement-delayed-second").deferUntil(Date.now() + 30_000);

      let mesh!: ActorMesh;
      const configured = setup({
        isHalted: (provider) => (provider ? halted.has(provider) : false),
        onModelSet: (actorId, modelConfig) => mesh.get(actorId)?.setModelConfig?.(modelConfig),
        providerGate: (fn, candidates, request) =>
          submitPoolGate(
            fn,
            candidates.map((candidate) => ({
              config: candidate,
              lane: candidate.provider,
              pacer: pacerFor(candidate.provider),
            })),
            {
              responsive: request.responsive,
              threadId: request.threadId,
              enqueueNormal: request.enqueueNormal,
              onSelected: request.onSelected
                ? (selection) =>
                    request.onSelected?.({
                      provider: selection.candidate.provider,
                      lane: selection.lane,
                      model: selection.candidate.model ?? "",
                      effort: selection.candidate.effort,
                      declaredIndex: selection.declaredIndex,
                      eligibleAt: selection.eligibleAt,
                      responsive: selection.responsive,
                    })
                : undefined,
            }
          ),
        createActor: (ctx) => {
          const actor = new Actor({
            id: ctx.record.id,
            cwd: `/tmp/${ctx.record.id}`,
            modelConfig: ctx.record.modelConfig ?? [{ provider: "delayed-old", model: "old" }],
            resolveProvider: (selected) => ({
              name: selected.provider,
              providerName: selected.provider,
              run: async () => {
                launches.push(selected.provider);
                return { success: true, exitCode: 0, output: selected.provider };
              },
            }),
            mcpServers: [],
            loadSessionId: () => undefined,
            saveSessionId: () => {},
            buildPrompt: () => ({ prompt: "work" }),
            gate: ctx.gate,
            beforeRun: ctx.beforeRun,
            lifecycle: ctx.lifecycle,
            onQueuedRunCancelled: ctx.onQueuedRunCancelled,
            onRuntimeStateChanged: ctx.onRuntimeStateChanged,
            debounceMs: DEBOUNCE,
          });
          ctx.lifecycle.add({
            onEnd: (event) => {
              if (event.terminal.kind === "result") {
                completed.push(event.terminal.result.output);
              }
            },
          });
          return actor;
        },
      });
      mesh = configured.mesh;
      const { registry, tick } = configured;
      const worker = mesh.spawn({
        charter: "worker",
        parentId: "root",
        modelConfig: { provider: "delayed-old", model: "old" },
        context: { type: "portable", mode: "tail" },
      });

      mesh.sendMessage(worker, "work", "root");
      await tick();
      expect(mesh.activeRunState(worker)?.phase).toBe("queued");
      expect(mesh.getSelection(worker)?.provider).toBe("delayed-old");

      // Every replacement candidate can still be delayed. Re-admission must
      // retain that eligibility, choose the earlier quote, and never inherit
      // the removed delayed-old reservation.
      mesh.setActorModel(
        worker,
        [
          { provider: "replacement-delayed-first", model: "first" },
          { provider: "replacement-delayed-second", model: "second" },
        ],
        "root"
      );

      // Land a halt in the cancellation-to-requeue handoff, before the
      // cancelled reservation unwinds into its fresh admission. This exercises
      // Actor.cancelQueuedRun's rescheduling branch: the halt must retain this
      // one opportunity, launch nothing, and replay it only once on resume.
      halted.add("replacement-delayed-first");
      halted.add("replacement-delayed-second");
      expect(mesh.cancelHaltedQueuedRuns()).toEqual([worker]);
      await vi.advanceTimersByTimeAsync(0);
      expect(launches).toEqual([]);
      expect(mesh.activeRunState(worker)).toBeNull();
      expect(mesh.getSelection(worker)).toBeUndefined();

      halted.clear();
      expect(mesh.resumeCancelledRuns()).toEqual([worker]);
      await tick();
      expect(mesh.activeRunState(worker)?.phase).toBe("queued");
      expect(mesh.getSelection(worker)?.provider).toBe("replacement-delayed-first");

      // Two updates before the first cancellation unwinds coalesce through the
      // reschedule dirty bit. The intermediate pool must never reserve or
      // launch; the one dispatch uses the final pool's first candidate.
      mesh.setActorModel(
        worker,
        [
          { provider: "available-intermediate", model: "intermediate" },
          { provider: "available-intermediate-backup", model: "backup" },
        ],
        "root"
      );
      mesh.setActorModel(
        worker,
        [
          { provider: "available-final", model: "final" },
          { provider: "available-backup", model: "backup" },
        ],
        "root"
      );
      await vi.advanceTimersByTimeAsync(0);

      expect(launches).toEqual(["available-final"]);
      expect(completed).toEqual(["available-final"]);
      expect(registry.get(worker)?.modelConfig).toEqual([
        { provider: "available-final", model: "final" },
        { provider: "available-backup", model: "backup" },
      ]);
      expect(mesh.getSelection(worker)).toBeUndefined();
      expect(mesh.activeRunState(worker)).toBeNull();
    });

    it("applies a pool set while idle immediately, and the next run launches on it", async () => {
      const events: MeshEventInput[] = [];
      const seenModelAtRunStart: string[] = [];
      const { mesh, registry, tick } = setup({
        events: (event) => events.push(event),
        sharedProvider: {
          name: "test-provider",
          providerName: "test-provider",
          run: async () => {
            seenModelAtRunStart.push(registry.get(worker)?.modelConfig?.[0]?.model ?? "");
            return { success: true, exitCode: 0, output: "ok" };
          },
        },
      });

      const worker = mesh.spawn({
        charter: "worker",
        parentId: "root",
        modelConfig: { provider: "test-provider", model: "model-a" },
        context: { type: "portable", mode: "tail" },
      });

      // Idle, no unhandled inbox: the update applies now (#652) and must not
      // itself dispatch anything.
      mesh.setActorModel(worker, { provider: "test-provider", model: "model-b" }, "root");
      expect(mesh.activeRunState(worker)).toBeNull();
      expect(registry.get(worker)?.modelConfig?.[0]?.model).toBe("model-b");
      expect(registry.get(worker)?.desiredModelConfig).toBeUndefined();
      expect(events).toContainEqual(
        expect.objectContaining({ kind: "actor_model_set", actorId: worker })
      );

      // The next dispatch (a fresh message) runs on the new pool: the run
      // body itself observes "model-b", not "model-a".
      mesh.sendMessage(worker, "work", "root");
      await tick();

      expect(seenModelAtRunStart).toEqual(["model-b"]);
      expect(registry.get(worker)?.modelConfig?.[0]?.model).toBe("model-b");
      expect(registry.get(worker)?.desiredModelConfig).toBeUndefined();
      expect(events).toContainEqual(
        expect.objectContaining({ kind: "actor_model_set", actorId: worker })
      );
    });

    it("applies a pool set while queued immediately, and that same queued run launches on it", async () => {
      const seenModelAtRunStart: string[] = [];
      const deferred = deferredProvider();
      const { mesh, registry, tick } = setup({
        maxConcurrent: 1,
        sharedProvider: {
          name: "deferred",
          providerName: "deferred",
          run: async (opts) => {
            if (opts.cwd === `/tmp/${worker}`) {
              seenModelAtRunStart.push(registry.get(worker)?.modelConfig?.[0]?.model ?? "");
            }
            return deferred.provider.run(opts);
          },
        },
      });

      const blocker = mesh.spawn({ charter: "blocker", parentId: "root" });
      const worker = mesh.spawn({
        charter: "worker",
        parentId: "root",
        modelConfig: { provider: "deferred", model: "model-a" },
        context: { type: "portable", mode: "tail" },
      });

      mesh.sendMessage(blocker, "hold the slot", "root");
      await tick();
      expect(mesh.activeRunState(blocker)?.phase).toBe("running");

      mesh.sendMessage(worker, "work", "root");
      await tick();
      expect(mesh.activeRunState(worker)?.phase).toBe("queued");

      // Re-pin while queued, still behind the blocker: applied now (#652).
      mesh.setActorModel(worker, { provider: "deferred", model: "model-b" }, "root");
      expect(registry.get(worker)?.modelConfig?.[0]?.model).toBe("model-b");
      expect(registry.get(worker)?.desiredModelConfig).toBeUndefined();
      expect(mesh.activeRunState(worker)?.phase).toBe("queued");

      // Admit the queued run: its own body must already see "model-b".
      deferred.releaseAll();
      await tick();
      expect(mesh.activeRunState(worker)?.phase).toBe("running");
      expect(seenModelAtRunStart).toEqual(["model-b"]);
      expect(registry.get(worker)?.modelConfig?.[0]?.model).toBe("model-b");
      expect(registry.get(worker)?.desiredModelConfig).toBeUndefined();

      deferred.releaseAll();
      await tick();
    });

    it("persists a queued pool replacement before its reservation is re-admitted", async () => {
      const db = new Database(":memory:");
      try {
        runMigrations(db);
        const actors = new SqliteActorRepository(db);
        const deferred = deferredProvider();
        const { mesh, tick } = setup({
          actors: actors as unknown as InMemoryActorRepository,
          maxConcurrent: 1,
          sharedProvider: deferred.provider,
        });
        const blocker = mesh.spawn({ charter: "blocker", parentId: "root" });
        const worker = mesh.spawn({
          charter: "worker",
          parentId: "root",
          modelConfig: { provider: "deferred", model: "model-a" },
          context: { type: "portable", mode: "tail" },
        });

        mesh.sendMessage(blocker, "hold the one slot", "root");
        await tick();
        mesh.sendMessage(worker, "wait behind the blocker", "root");
        await tick();
        expect(mesh.activeRunState(worker)?.phase).toBe("queued");

        mesh.setActorModel(worker, { provider: "deferred", model: "model-b" }, "root");

        // The row changes before the old reservation can be released or the
        // replacement admission can launch, so a daemon restart at this point
        // reads the new selection rather than process-only staging (#652).
        expect(actors.get(worker)?.modelConfig).toEqual([
          { provider: "deferred", model: "model-b" },
        ]);
        expect(
          JSON.parse(
            (
              db.prepare("SELECT model_config FROM actors WHERE id = ?").get(worker) as {
                model_config: string;
              }
            ).model_config
          )
        ).toMatchObject({
          entries: [{ provider: "deferred", model: "model-b" }],
        });
        expect(mesh.activeRunState(worker)?.phase).toBe("queued");

        deferred.releaseAll();
        await tick();
        deferred.releaseAll();
        await tick();
      } finally {
        db.close();
      }
    });

    it("keeps an in-flight run on its already-launched pool; only the following run picks up the staged one", async () => {
      const seenModelAtRunStart: string[] = [];
      const deferred = deferredProvider();
      const { mesh, registry, tick } = setup({
        sharedProvider: {
          name: "deferred",
          providerName: "deferred",
          run: async (opts) => {
            seenModelAtRunStart.push(registry.get(worker)?.modelConfig?.[0]?.model ?? "");
            return deferred.provider.run(opts);
          },
        },
      });

      const worker = mesh.spawn({
        charter: "worker",
        parentId: "root",
        modelConfig: { provider: "deferred", model: "model-a" },
        context: { type: "portable", mode: "tail" },
      });

      mesh.sendMessage(worker, "run 1", "root");
      await tick();
      expect(mesh.activeRunState(worker)?.phase).toBe("running");
      expect(seenModelAtRunStart).toEqual(["model-a"]);

      // Staged mid-flight: must not disturb the run already underway.
      mesh.setActorModel(worker, { provider: "deferred", model: "model-b" }, "root");
      expect(registry.get(worker)?.modelConfig?.[0]?.model).toBe("model-a");
      expect(mesh.runningThreadIds()).toEqual(new Set([worker]));
      expect(mesh.queuedThreadIds()).toEqual(new Set());
      expect(deferred.pending()).toBe(1); // no requeue or second provider start

      deferred.releaseAll();
      await tick();
      expect(mesh.activeRunState(worker)).toBeNull();
      expect(registry.get(worker)?.modelConfig?.[0]?.model).toBe("model-b");
      expect(registry.get(worker)?.desiredModelConfig).toBeUndefined();

      // The following run is the first to actually execute on "model-b".
      mesh.sendMessage(worker, "run 2", "root");
      await tick();
      expect(seenModelAtRunStart).toEqual(["model-a", "model-b"]);

      deferred.releaseAll();
      await tick();
    });

    it("leaves a pool staged after an unlaunched terminal", async () => {
      const { mesh, registry } = setup();
      const unlaunched = mesh.spawn({
        charter: "unlaunched worker",
        parentId: "root",
        modelConfig: { provider: "deferred", model: "model-a" },
        context: { type: "portable", mode: "tail" },
      });
      const unlaunchedLive = mesh.get(unlaunched);
      if (!unlaunchedLive) throw new Error("unlaunched worker not live");

      // The false terminal is an interface-level guard: `actor.test.ts`
      // drives its producer through a real cancelled gate, while this focused
      // mesh test keeps the consumer's no-application rule explicit.
      const running = vi.spyOn(unlaunchedLive, "isRunning", "get").mockReturnValue(true);

      mesh.setActorModel(unlaunched, { provider: "deferred", model: "model-b" }, "root");
      expect(registry.get(unlaunched)?.modelConfig?.[0]?.model).toBe("model-a");
      running.mockReturnValue(false);

      // A start cancelled before launch is not the end of the run the change
      // waited on; it stays staged.
      await mesh.lifecycleFor(unlaunched).emit("onEnd", {
        actorId: unlaunched,
        runId: "run-unlaunched",
        terminal: { kind: "abandoned", reason: "start-cancelled", started: false },
      });
      expect(registry.get(unlaunched)?.modelConfig?.[0]?.model).toBe("model-a");
      expect(registry.get(unlaunched)?.desiredModelConfig?.[0]?.model).toBe("model-b");
    });

    it("applies a pool after the actor reports its real coalesced terminal", async () => {
      const deferred = deferredProvider();
      const { mesh, registry, tick } = setup({ sharedProvider: deferred.provider });
      const worker = mesh.spawn({
        charter: "worker",
        parentId: "root",
        modelConfig: { provider: "deferred", model: "model-a" },
        context: { type: "portable", mode: "tail" },
      });
      const live = mesh.get(worker);
      if (!live) throw new Error("worker not live");

      // Drive the launched case through Actor itself. A newer responsive
      // voice wake coalesces the live provider run; Actor's total finally
      // reports `{ kind: "abandoned", started: true }` to this mesh lifecycle.
      mesh.sendMessage(worker, "start the real provider run", "root");
      await tick();
      expect(deferred.pending()).toBe(1);
      expect(mesh.activeRunState(worker)?.phase).toBe("running");

      // The pool remains staged while the real provider attempt is live.
      mesh.setActorModel(worker, { provider: "deferred", model: "model-b" }, "root");
      expect(registry.get(worker)?.modelConfig?.[0]?.model).toBe("model-a");
      expect(registry.get(worker)?.desiredModelConfig?.[0]?.model).toBe("model-b");

      live.requestRun({ priority: "responsive", voiceTimestamp: Date.now() });
      deferred.releaseAll();
      await tick();

      // The coalesced, launched run ended without a result, so the staged
      // pool is now durable and live before its replacement run starts.
      expect(registry.get(worker)?.modelConfig?.[0]?.model).toBe("model-b");
      expect(registry.get(worker)?.desiredModelConfig).toBeUndefined();

      // Let the replacement opportunity settle so it cannot leak into a
      // neighboring fake-timer test.
      deferred.releaseAll();
      await tick();
    });

    it("emits actor_model_set when an idle actor's pool is applied, ahead of the next run", async () => {
      const trace: string[] = [];
      const { mesh, tick } = setup({
        events: (event) => {
          if (event.kind === "actor_model_set") trace.push(`event:${event.actorId}`);
        },
        sharedProvider: {
          name: "test-provider",
          providerName: "test-provider",
          run: async () => {
            trace.push("run-body");
            return { success: true, exitCode: 0, output: "ok" };
          },
        },
      });

      const worker = mesh.spawn({
        charter: "worker",
        parentId: "root",
        modelConfig: { provider: "test-provider", model: "model-a" },
        context: { type: "portable", mode: "tail" },
      });

      mesh.setActorModel(worker, { provider: "test-provider", model: "model-b" }, "root");
      // Idle: applied, so journalled, at once (#652).
      expect(trace).toEqual([`event:${worker}`]);

      mesh.sendMessage(worker, "work", "root");
      await tick();

      // Exactly one event, ahead of the run body; dispatch does not re-apply.
      expect(trace).toEqual([`event:${worker}`, "run-body"]);
    });

    it("re-pinning an idle actor with unhandled inbox dispatches exactly one run, already on the new pool", async () => {
      let runCount = 0;
      const seenModelAtRunStart: string[] = [];
      const { mesh, registry, tick } = setup({
        onQueued: (actorId, ctx) =>
          mesh.recordEvent({ kind: "run_queued", actorId, detail: ctx.mode }),
        sharedProvider: {
          name: "test-provider",
          providerName: "test-provider",
          run: async () => {
            runCount++;
            seenModelAtRunStart.push(registry.get(worker)?.modelConfig?.[0]?.model ?? "");
            if (runCount === 1) return { success: false, exitCode: 1, output: "failed" };
            return { success: true, exitCode: 0, output: "ok" };
          },
        },
      });

      const worker = mesh.spawn({
        charter: "worker",
        parentId: "root",
        modelConfig: { provider: "test-provider", model: "model-a" },
        context: { type: "portable", mode: "tail" },
      });

      mesh.sendMessage(worker, "work", "root");
      await tick();
      expect(runCount).toBe(1);
      expect(mesh.activeRunState(worker)).toBeNull(); // idle again, failed run left inbox unhandled

      // Re-pin: this is the #202 path (idle + unhandled inbox => immediate dispatch).
      mesh.setActorModel(worker, { provider: "test-provider", model: "model-c" }, "root");
      await tick();

      // Exactly one new run — the re-pin dispatch itself, not a duplicate.
      expect(runCount).toBe(2);
      expect(seenModelAtRunStart).toEqual(["model-a", "model-c"]);
      expect(registry.get(worker)?.modelConfig?.[0]?.model).toBe("model-c");
    });
  });

  // #199 amend gap 2 (extended to pools): the gate reads `this.opts.modelConfig`
  // once, before selecting a pacer lane. A pool staged while the request is
  // genuinely queued behind mesh capacity must not launch (and charge the
  // interval clock) under the stale lane it was submitted to.
  describe("cross-provider swap while queued is gated under the new provider (#199 amend gap 2, extended to pools)", () => {
    it("a provider swap staged while genuinely queued behind mesh capacity launches under the new provider, never the old one", async () => {
      const providerARuns: string[] = [];
      const providerBRuns: string[] = [];
      const liveActors = new Map<string, Actor>();
      const blockerDeferred = deferredProvider();
      const providerByName = new Map<string, CodingProvider>([
        [
          "provider-a",
          {
            name: "provider-a",
            providerName: "provider-a",
            run: async (runOpts) => {
              providerARuns.push(runOpts.cwd);
              return { success: true, exitCode: 0, output: "a" };
            },
          },
        ],
      ]);
      const pacers = new Map<string, ProviderPacer>();
      const pacerFor = (name: string): ProviderPacer => {
        let pacer = pacers.get(name);
        if (!pacer) {
          pacer = new ProviderPacer(0);
          pacers.set(name, pacer);
        }
        return pacer;
      };

      const { mesh, registry, tick } = setup({
        maxConcurrent: 1,
        onModelSet: (actorId, newModelConfig) => {
          if (newModelConfig[0]?.provider === "provider-b" && !providerByName.has("provider-b")) {
            providerByName.set("provider-b", {
              name: "provider-b",
              providerName: "provider-b",
              run: async (runOpts) => {
                providerBRuns.push(runOpts.cwd);
                return { success: true, exitCode: 0, output: "b" };
              },
            });
          }
          mesh.get(actorId)?.setModelConfig?.(newModelConfig);
        },
        // Mirrors the production providerGate wiring in start.ts: one
        // ProviderPacer lane per provider, revalidated (via applyPendingModel)
        // right before a queued request would actually start.
        providerGate: (fn, candidates, request) => {
          const selected = candidates[0];
          return pacerFor(selected.provider).submit(() => fn(selected), {
            responsive: request.responsive,
            threadId: request.threadId,
            enqueueNormal: request.enqueueNormal,
            revalidateProvider: request.threadId
              ? () => {
                  mesh.applyPendingModel(request.threadId as string);
                  const live = registry.get(request.threadId as string)?.modelConfig?.[0];
                  if (!live) return true;
                  return live.provider === selected.provider;
                }
              : undefined,
          });
        },
        createActor: (ctx) => {
          const isBlocker = ctx.record.charter === "blocker";
          const actor = new Actor({
            id: ctx.record.id,
            cwd: `/tmp/${ctx.record.id}`,
            modelConfig: isBlocker
              ? [{ provider: "blocker", model: "model-blocker" }]
              : (ctx.record.modelConfig ?? [{ provider: "provider-a", model: "model-a" }]),
            resolveProvider: isBlocker
              ? () => ({
                  ...blockerDeferred.provider,
                  run: async (runOpts) => {
                    const result = await blockerDeferred.provider.run(runOpts);
                    return result;
                  },
                })
              : (selected) => {
                  const base = providerByName.get(selected.provider);
                  if (!base) throw new Error(`no provider registered for ${selected.provider}`);
                  return base;
                },
            mcpServers: [],
            loadSessionId: () => ctx.getRecord()?.sessionId,
            saveSessionId: (id) => registry.patch(ctx.record.id, { sessionId: id }),
            buildPrompt: () => ({ prompt: "work" }),
            gate: ctx.gate,
            beforeRun: ctx.beforeRun,
            lifecycle: ctx.lifecycle,
            onRuntimeStateChanged: ctx.onRuntimeStateChanged,
            debounceMs: DEBOUNCE,
          });
          liveActors.set(ctx.record.id, actor);
          return actor;
        },
      });

      const blocker = mesh.spawn({
        charter: "blocker",
        parentId: "root",
        modelConfig: { provider: "blocker", model: "model-blocker" },
      });
      const worker = mesh.spawn({
        charter: "worker",
        parentId: "root",
        modelConfig: { provider: "provider-a", model: "model-a" },
        context: { type: "portable", mode: "tail" },
      });

      // Occupy the mesh's one concurrency slot.
      mesh.sendMessage(blocker, "hold the slot", "root");
      await tick();
      expect(mesh.activeRunState(blocker)?.phase).toBe("running");

      // Worker is genuinely queued behind mesh capacity, not merely staged.
      mesh.sendMessage(worker, "work", "root");
      await tick();
      expect(mesh.activeRunState(worker)?.phase).toBe("queued");

      // Stage the cross-provider swap while the request already sits in the
      // mesh queue — the exact race the retry/revalidation exists for.
      mesh.setActorModel(worker, { provider: "provider-b", model: "model-b" }, "root");
      expect(registry.get(worker)?.modelConfig?.[0]?.provider).toBe("provider-b");

      // Free the slot: the queued worker request is admitted for the first
      // time here, after the swap was applied.
      blockerDeferred.releaseAll();
      await tick();

      expect(registry.get(worker)?.modelConfig?.[0]?.provider).toBe("provider-b");
      expect(providerBRuns).toEqual([`/tmp/${worker}`]);
      expect(providerARuns).toEqual([]);
    });
  });

  // A queued-on-A ticket moved to an already-halted B must be parked directly
  // by setActorModel's all-candidates-halted branch. It cannot wait for the
  // stale ticket to reach a later dispatch boundary.
  describe("cross-provider swap onto an already-halted provider while genuinely queued (#199 amend gap 3, extended to pools)", () => {
    it("never invokes the halted provider, leaves nothing active, and replays once on resume without a fresh external delivery", async () => {
      const providerARuns: string[] = [];
      const providerBRuns: string[] = [];
      const liveActors = new Map<string, Actor>();
      const blockerDeferred = deferredProvider();
      const halted = new Set<string>();
      const providerByName = new Map<string, CodingProvider>([
        [
          "provider-a",
          {
            name: "provider-a",
            providerName: "provider-a",
            run: async (runOpts) => {
              providerARuns.push(runOpts.cwd);
              return { success: true, exitCode: 0, output: "a" };
            },
          },
        ],
      ]);
      const pacers = new Map<string, ProviderPacer>();
      const pacerFor = (name: string): ProviderPacer => {
        let pacer = pacers.get(name);
        if (!pacer) {
          pacer = new ProviderPacer(0);
          pacers.set(name, pacer);
        }
        return pacer;
      };

      const { mesh, registry, tick } = setup({
        maxConcurrent: 1,
        isHalted: (provider) => (provider ? halted.has(provider) : false),
        onModelSet: (actorId, newModelConfig) => {
          if (newModelConfig[0]?.provider === "provider-b" && !providerByName.has("provider-b")) {
            providerByName.set("provider-b", {
              name: "provider-b",
              providerName: "provider-b",
              run: async (runOpts) => {
                providerBRuns.push(runOpts.cwd);
                return { success: true, exitCode: 0, output: "b" };
              },
            });
          }
          mesh.get(actorId)?.setModelConfig?.(newModelConfig);
        },
        // Mirrors the production providerGate wiring in start.ts (same as the
        // gap-2 describe block above).
        providerGate: (fn, candidates, request) => {
          const selected = candidates[0];
          return pacerFor(selected.provider).submit(() => fn(selected), {
            responsive: request.responsive,
            threadId: request.threadId,
            enqueueNormal: request.enqueueNormal,
            revalidateProvider: request.threadId
              ? () => {
                  mesh.applyPendingModel(request.threadId as string);
                  const live = registry.get(request.threadId as string)?.modelConfig?.[0];
                  if (!live) return true;
                  return live.provider === selected.provider;
                }
              : undefined,
          });
        },
        createActor: (ctx) => {
          const isBlocker = ctx.record.charter === "blocker";
          const actor = new Actor({
            id: ctx.record.id,
            cwd: `/tmp/${ctx.record.id}`,
            modelConfig: isBlocker
              ? [{ provider: "blocker", model: "model-blocker" }]
              : (ctx.record.modelConfig ?? [{ provider: "provider-a", model: "model-a" }]),
            resolveProvider: isBlocker
              ? () => ({
                  ...blockerDeferred.provider,
                  run: async (runOpts) => {
                    const result = await blockerDeferred.provider.run(runOpts);
                    return result;
                  },
                })
              : (selected) => {
                  const base = providerByName.get(selected.provider);
                  if (!base) throw new Error(`no provider registered for ${selected.provider}`);
                  return base;
                },
            mcpServers: [],
            loadSessionId: () => ctx.getRecord()?.sessionId,
            saveSessionId: (id) => registry.patch(ctx.record.id, { sessionId: id }),
            buildPrompt: () => ({ prompt: "work" }),
            gate: ctx.gate,
            beforeRun: ctx.beforeRun,
            lifecycle: ctx.lifecycle,
            onQueuedRunCancelled: ctx.onQueuedRunCancelled,
            onRuntimeStateChanged: ctx.onRuntimeStateChanged,
            debounceMs: DEBOUNCE,
          });
          liveActors.set(ctx.record.id, actor);
          return actor;
        },
      });

      // Provider B is already halted, before anything is staged or queued.
      halted.add("provider-b");

      const blocker = mesh.spawn({
        charter: "blocker",
        parentId: "root",
        modelConfig: { provider: "blocker", model: "model-blocker" },
      });
      const worker = mesh.spawn({
        charter: "worker",
        parentId: "root",
        modelConfig: { provider: "provider-a", model: "model-a" },
        context: { type: "portable", mode: "tail" },
      });

      // Occupy the mesh's one concurrency slot.
      mesh.sendMessage(blocker, "hold the slot", "root");
      await tick();
      expect(mesh.activeRunState(blocker)?.phase).toBe("running");

      // Worker's beforeRun passes on provider-a (not halted) and sits
      // genuinely queued behind mesh capacity.
      mesh.sendMessage(worker, "work", "root");
      await tick();
      expect(mesh.activeRunState(worker)?.phase).toBe("queued");

      // Stage the cross-provider swap onto the already-halted provider-b.
      // The setter itself parks this queued reservation, without a later halt
      // scan or provider invocation.
      mesh.setActorModel(worker, { provider: "provider-b", model: "model-b" }, "root");
      expect(registry.get(worker)?.modelConfig?.[0]?.provider).toBe("provider-b");
      expect(halted.has("provider-b")).toBe(true);

      // Free the slot: the queued ticket is naturally selected here, well
      // after the swap was staged and B was halted.
      blockerDeferred.releaseAll();
      await tick();

      // The halted provider must never actually be invoked, and the run must
      // not be left dangling as active.
      expect(providerBRuns).toEqual([]);
      expect(providerARuns).toEqual([]);
      expect(mesh.runningThreadIds()).toEqual(new Set());
      expect(mesh.queuedThreadIds()).toEqual(new Set());
      expect(mesh.getSelection(worker)).toBeUndefined();

      // Clear the halt and drive the production resume/reconcile path: the
      // same unhandled work launches once on provider-b, with no fresh
      // external delivery.
      halted.delete("provider-b");
      expect(mesh.resumeCancelledRuns()).toEqual([worker]);
      mesh.reconcileUnseenInbox();
      await tick();

      expect(providerBRuns).toEqual([`/tmp/${worker}`]);
      expect(providerARuns).toEqual([]);
    });
  });

  // #169 pool-aware HALT keying: with a genuine multi-candidate pool wired
  // through `submitPoolGate` (mirroring the production providerGate in
  // start.ts), a queued run's cancellation must key off the *actual reserved
  // lane* (`mesh.getSelection`), not a whole-pool `allCandidatesHalted` scan —
  // otherwise a halt on the reserved lane is masked by a healthy, unreserved
  // sibling still sitting in the same declared pool.
  describe("cancellation keys off the actual reserved lane, not the whole pool (#169)", () => {
    it("cancels a queued run whose reserved lane is halted even though a healthy sibling remains in the pool, then resumes cleanly once cleared", async () => {
      const poolARuns: string[] = [];
      const poolBRuns: string[] = [];
      const liveActors = new Map<string, Actor>();
      const blockerDeferred = deferredProvider();
      const halted = new Set<string>();
      const providerByName = new Map<string, CodingProvider>([
        [
          "pool-a",
          {
            name: "pool-a",
            providerName: "pool-a",
            run: async (runOpts) => {
              poolARuns.push(runOpts.cwd);
              return { success: true, exitCode: 0, output: "a" };
            },
          },
        ],
        [
          "pool-b",
          {
            name: "pool-b",
            providerName: "pool-b",
            run: async (runOpts) => {
              poolBRuns.push(runOpts.cwd);
              return { success: true, exitCode: 0, output: "b" };
            },
          },
        ],
      ]);
      const pacers = new Map<string, ProviderPacer>();
      const pacerFor = (name: string): ProviderPacer => {
        let pacer = pacers.get(name);
        if (!pacer) {
          pacer = new ProviderPacer(0);
          pacers.set(name, pacer);
        }
        return pacer;
      };

      const { mesh, registry, tick } = setup({
        maxConcurrent: 1,
        isHalted: (provider) => (provider ? halted.has(provider) : false),
        // Mirrors the production providerGate wiring in start.ts: a real
        // multi-lane pool selection via `submitPoolGate`, not the naive
        // `candidates[0]` scaffold the gap-2/gap-3 blocks above use.
        providerGate: (fn, candidates, request) => {
          const lanes: PoolLaneCandidate<RawProviderModelConfig>[] = candidates.map((c) => ({
            config: c,
            lane: c.provider,
            pacer: pacerFor(c.provider),
          }));
          return submitPoolGate(fn, lanes, {
            responsive: request.responsive,
            threadId: request.threadId,
            enqueueNormal: request.enqueueNormal,
            isHalted: (c) => halted.has(c.provider),
            onSelected: request.threadId
              ? (selection) =>
                  request.onSelected?.({
                    provider: selection.candidate.provider,
                    lane: selection.lane,
                    model: selection.candidate.model ?? "",
                    effort: selection.candidate.effort,
                    declaredIndex: selection.declaredIndex,
                    eligibleAt: selection.eligibleAt,
                    responsive: selection.responsive,
                  })
              : undefined,
          });
        },
        createActor: (ctx) => {
          const isBlocker = ctx.record.charter === "blocker";
          const actor = new Actor({
            id: ctx.record.id,
            cwd: `/tmp/${ctx.record.id}`,
            modelConfig: isBlocker
              ? [{ provider: "blocker", model: "model-blocker" }]
              : (ctx.record.modelConfig ?? [{ provider: "pool-a", model: "model-a" }]),
            resolveProvider: isBlocker
              ? () => ({
                  ...blockerDeferred.provider,
                  run: async (runOpts) => {
                    const result = await blockerDeferred.provider.run(runOpts);
                    return result;
                  },
                })
              : (selected) => {
                  const base = providerByName.get(selected.provider);
                  if (!base) throw new Error(`no provider registered for ${selected.provider}`);
                  return base;
                },
            mcpServers: [],
            loadSessionId: () => ctx.getRecord()?.sessionId,
            saveSessionId: (id) => registry.patch(ctx.record.id, { sessionId: id }),
            buildPrompt: () => ({ prompt: "work" }),
            gate: ctx.gate,
            beforeRun: ctx.beforeRun,
            lifecycle: ctx.lifecycle,
            onQueuedRunCancelled: ctx.onQueuedRunCancelled,
            onRuntimeStateChanged: ctx.onRuntimeStateChanged,
            debounceMs: DEBOUNCE,
          });
          liveActors.set(ctx.record.id, actor);
          return actor;
        },
      });

      const blocker = mesh.spawn({
        charter: "blocker",
        parentId: "root",
        modelConfig: { provider: "blocker", model: "model-blocker" },
      });
      const worker = mesh.spawn({
        charter: "worker",
        parentId: "root",
        modelConfig: [
          { provider: "pool-a", model: "model-a" },
          { provider: "pool-b", model: "model-b" },
        ],
        context: { type: "portable", mode: "tail" },
      });

      // Occupy the mesh's one concurrency slot.
      mesh.sendMessage(blocker, "hold the slot", "root");
      await tick();
      expect(mesh.activeRunState(blocker)?.phase).toBe("running");

      // Worker is genuinely queued; with both lanes tied on quote, declaration
      // order picks pool-a as the reserved lane.
      mesh.sendMessage(worker, "work", "root");
      await tick();
      expect(mesh.activeRunState(worker)?.phase).toBe("queued");
      expect(mesh.getSelection(worker)?.provider).toBe("pool-a");
      expect(mesh.getSelection(worker)?.lane).toBe("pool-a");

      // Halt only the *reserved* lane. pool-b — still healthy and still sitting
      // in the same declared pool — must not mask this: a whole-pool
      // `allCandidatesHalted` check would see pool-b healthy and wrongly skip
      // cancellation, leaving the ticket set to launch on a halted provider.
      halted.add("pool-a");
      expect(mesh.cancelHaltedQueuedRuns()).toEqual([worker]);
      await tick();

      expect(mesh.queuedThreadIds()).toEqual(new Set());
      expect(mesh.getSelection(worker)).toBeUndefined();
      expect(poolARuns).toEqual([]);
      expect(poolBRuns).toEqual([]);

      // Clearing the halt and driving the production resume path re-admits
      // the worker from the healthy pool, with no fresh external delivery.
      halted.delete("pool-a");
      expect(mesh.resumeCancelledRuns()).toEqual([worker]);
      blockerDeferred.releaseAll();
      await tick();

      expect(poolARuns).toEqual([`/tmp/${worker}`]);
      expect(poolBRuns).toEqual([]);
      expect(mesh.runningThreadIds()).toEqual(new Set());
      expect(mesh.queuedThreadIds()).toEqual(new Set());
    });

    it("schedules a multi-model actor on an unhalted fallback when primary provider is halted (#625)", async () => {
      const poolARuns: string[] = [];
      const poolBRuns: string[] = [];
      const liveActors = new Map<string, Actor>();
      const halted = new Set<string>();
      const providerByName = new Map<string, CodingProvider>([
        [
          "pool-a",
          {
            name: "pool-a",
            providerName: "pool-a",
            run: async (runOpts) => {
              poolARuns.push(runOpts.cwd);
              return { success: true, exitCode: 0, output: "a" };
            },
          },
        ],
        [
          "pool-b",
          {
            name: "pool-b",
            providerName: "pool-b",
            run: async (runOpts) => {
              poolBRuns.push(runOpts.cwd);
              return { success: true, exitCode: 0, output: "b" };
            },
          },
        ],
      ]);
      const pacers = new Map<string, ProviderPacer>();
      const pacerFor = (name: string): ProviderPacer => {
        let pacer = pacers.get(name);
        if (!pacer) {
          pacer = new ProviderPacer(0);
          pacers.set(name, pacer);
        }
        return pacer;
      };

      const { mesh, registry, tick } = setup({
        maxConcurrent: 1,
        isHalted: (provider, _model) => {
          if (!provider) return false;
          return halted.has(provider);
        },
        providerGate: (fn, candidates, request) => {
          const lanes: PoolLaneCandidate<RawProviderModelConfig>[] = candidates.map((c) => ({
            config: c,
            lane: c.provider,
            pacer: pacerFor(c.provider),
          }));
          return submitPoolGate(fn, lanes, {
            responsive: request.responsive,
            threadId: request.threadId,
            enqueueNormal: request.enqueueNormal,
            isHalted: (c) => halted.has(c.provider),
          });
        },
        createActor: (ctx) => {
          const actor: Actor = new Actor({
            id: ctx.record.id,
            cwd: `/tmp/${ctx.record.id}`,
            modelConfig: ctx.record.modelConfig ?? [{ provider: "pool-a", model: "model-a" }],
            resolveProvider: (selected) => {
              const base = providerByName.get(selected.provider);
              if (!base) throw new Error(`no provider registered for ${selected.provider}`);
              return base;
            },
            mcpServers: [],
            loadSessionId: () => ctx.getRecord()?.sessionId,
            saveSessionId: (id) => registry.patch(ctx.record.id, { sessionId: id }),
            buildPrompt: () => ({ prompt: "work" }),
            gate: ctx.gate,
            beforeRun: ctx.beforeRun,
            lifecycle: ctx.lifecycle,
            onQueuedRunCancelled: ctx.onQueuedRunCancelled,
            onRuntimeStateChanged: ctx.onRuntimeStateChanged,
            debounceMs: DEBOUNCE,
          });
          liveActors.set(ctx.record.id, actor);
          return actor;
        },
      });

      const worker = mesh.spawn({
        charter: "worker",
        parentId: "root",
        modelConfig: [
          { provider: "pool-a", model: "model-a" },
          { provider: "pool-b", model: "model-b" },
        ],
        context: { type: "portable", mode: "tail" },
      });

      // Place a provider-wide halt on pool-a before the message arrives.
      halted.add("pool-a");

      // Send the actor a fresh message.
      mesh.sendMessage(worker, "fresh message", "root");
      await tick();

      // Expected: the scheduler filters halted pool-a and schedules on fallback pool-b.
      expect(poolARuns).toEqual([]);
      expect(poolBRuns).toEqual([`/tmp/${worker}`]);
    });

    it("blocks only matching entries from a model-scoped halt (#625)", async () => {
      const executedModels: string[] = [];
      const liveActors = new Map<string, Actor>();
      const haltedModels = new Set<string>();

      const { mesh, registry, tick } = setup({
        maxConcurrent: 1,
        isHalted: (provider, model) => {
          if (!provider) return false;
          return model ? haltedModels.has(`${provider}:${model}`) : false;
        },
        providerGate: (fn, candidates, request) => {
          const lanes: PoolLaneCandidate<RawProviderModelConfig>[] = candidates.map((c) => ({
            config: c,
            lane: `${c.provider}:${c.model}`,
            pacer: new ProviderPacer(0),
          }));
          return submitPoolGate(fn, lanes, {
            responsive: request.responsive,
            threadId: request.threadId,
            enqueueNormal: request.enqueueNormal,
            isHalted: (c) => (c.model ? haltedModels.has(`${c.provider}:${c.model}`) : false),
          });
        },
        createActor: (ctx) => {
          const actor = new Actor({
            id: ctx.record.id,
            cwd: `/tmp/${ctx.record.id}`,
            modelConfig: ctx.record.modelConfig ?? [{ provider: "pool-a", model: "model-1" }],
            resolveProvider: (selected) => ({
              name: selected.provider,
              providerName: selected.provider,
              run: async () => {
                executedModels.push(selected.model ?? "");
                return { success: true, exitCode: 0, output: "ok" };
              },
            }),
            mcpServers: [],
            loadSessionId: () => ctx.getRecord()?.sessionId,
            saveSessionId: (id) => registry.patch(ctx.record.id, { sessionId: id }),
            buildPrompt: () => ({ prompt: "work" }),
            gate: ctx.gate,
            beforeRun: ctx.beforeRun,
            lifecycle: ctx.lifecycle,
            onQueuedRunCancelled: ctx.onQueuedRunCancelled,
            onRuntimeStateChanged: ctx.onRuntimeStateChanged,
            debounceMs: DEBOUNCE,
          });
          liveActors.set(ctx.record.id, actor);
          return actor;
        },
      });

      const worker = mesh.spawn({
        charter: "worker",
        parentId: "root",
        modelConfig: [
          { provider: "pool-a", model: "model-1" },
          { provider: "pool-a", model: "model-2" },
        ],
        context: { type: "portable", mode: "tail" },
      });

      // Halt only model-1 from pool-a
      haltedModels.add("pool-a:model-1");

      mesh.sendMessage(worker, "fresh message", "root");
      await tick();

      // Only model-2 should have run
      expect(executedModels).toEqual(["model-2"]);
    });

    it("leaves an all-held pool unscheduled with existing retry semantics on unhalt (#625)", async () => {
      const runs: string[] = [];
      const liveActors = new Map<string, Actor>();
      const halted = new Set<string>();

      const { mesh, registry, tick } = setup({
        maxConcurrent: 1,
        isHalted: (provider) => (provider ? halted.has(provider) : false),
        providerGate: (fn, candidates, request) => {
          const lanes: PoolLaneCandidate<RawProviderModelConfig>[] = candidates.map((c) => ({
            config: c,
            lane: c.provider,
            pacer: new ProviderPacer(0),
          }));
          return submitPoolGate(fn, lanes, {
            responsive: request.responsive,
            threadId: request.threadId,
            enqueueNormal: request.enqueueNormal,
            isHalted: (c) => halted.has(c.provider),
          });
        },
        createActor: (ctx) => {
          const actor = new Actor({
            id: ctx.record.id,
            cwd: `/tmp/${ctx.record.id}`,
            modelConfig: ctx.record.modelConfig ?? [{ provider: "pool-a", model: "model-a" }],
            resolveProvider: (selected) => ({
              name: selected.provider,
              providerName: selected.provider,
              run: async () => {
                runs.push(selected.provider);
                return { success: true, exitCode: 0, output: "ok" };
              },
            }),
            mcpServers: [],
            loadSessionId: () => ctx.getRecord()?.sessionId,
            saveSessionId: (id) => registry.patch(ctx.record.id, { sessionId: id }),
            buildPrompt: () => ({ prompt: "work" }),
            gate: ctx.gate,
            beforeRun: ctx.beforeRun,
            lifecycle: ctx.lifecycle,
            onQueuedRunCancelled: ctx.onQueuedRunCancelled,
            onRuntimeStateChanged: ctx.onRuntimeStateChanged,
            debounceMs: DEBOUNCE,
          });
          liveActors.set(ctx.record.id, actor);
          return actor;
        },
      });

      const worker = mesh.spawn({
        charter: "worker",
        parentId: "root",
        modelConfig: [
          { provider: "pool-a", model: "model-a" },
          { provider: "pool-b", model: "model-b" },
        ],
        context: { type: "portable", mode: "tail" },
      });

      // Halt both providers in the pool
      halted.add("pool-a");
      halted.add("pool-b");

      mesh.sendMessage(worker, "fresh message", "root");
      await tick();

      // Remains unscheduled: no runs, not queued
      expect(runs).toEqual([]);
      expect(mesh.activeRunState(worker)).toBeNull();

      // Unhalt pool-a: reconcile unseen inbox restores eligibility without pool edit
      halted.delete("pool-a");
      mesh.reconcileUnseenInbox();
      await tick();

      expect(runs).toEqual(["pool-a"]);
    });

    it("preserves relative order of unheld entries when filtering precedes quota pacing (#625)", async () => {
      const selectedProviders: string[] = [];
      const liveActors = new Map<string, Actor>();
      const halted = new Set<string>();

      const { mesh, registry, tick } = setup({
        maxConcurrent: 1,
        isHalted: (provider) => (provider ? halted.has(provider) : false),
        providerGate: (fn, candidates, request) => {
          const lanes: PoolLaneCandidate<RawProviderModelConfig>[] = candidates.map((c) => ({
            config: c,
            lane: c.provider,
            pacer: new ProviderPacer(0),
          }));
          return submitPoolGate(fn, lanes, {
            responsive: request.responsive,
            threadId: request.threadId,
            enqueueNormal: request.enqueueNormal,
            isHalted: (c) => halted.has(c.provider),
          });
        },
        createActor: (ctx) => {
          const actor = new Actor({
            id: ctx.record.id,
            cwd: `/tmp/${ctx.record.id}`,
            modelConfig: ctx.record.modelConfig ?? [{ provider: "pool-a", model: "model-a" }],
            resolveProvider: (selected) => ({
              name: selected.provider,
              providerName: selected.provider,
              run: async () => {
                selectedProviders.push(selected.provider);
                return { success: true, exitCode: 0, output: "ok" };
              },
            }),
            mcpServers: [],
            loadSessionId: () => ctx.getRecord()?.sessionId,
            saveSessionId: (id) => registry.patch(ctx.record.id, { sessionId: id }),
            buildPrompt: () => ({ prompt: "work" }),
            gate: ctx.gate,
            beforeRun: ctx.beforeRun,
            lifecycle: ctx.lifecycle,
            onQueuedRunCancelled: ctx.onQueuedRunCancelled,
            onRuntimeStateChanged: ctx.onRuntimeStateChanged,
            debounceMs: DEBOUNCE,
          });
          liveActors.set(ctx.record.id, actor);
          return actor;
        },
      });

      const worker = mesh.spawn({
        charter: "worker",
        parentId: "root",
        modelConfig: [
          { provider: "pool-a", model: "model-a" },
          { provider: "pool-b", model: "model-b" },
          { provider: "pool-c", model: "model-c" },
        ],
        context: { type: "portable", mode: "tail" },
      });

      // Halt only pool-a; both pool-b and pool-c are available
      halted.add("pool-a");

      mesh.sendMessage(worker, "fresh message", "root");
      await tick();

      // Relative order of [pool-b, pool-c] preserved: pool-b chosen
      expect(selectedProviders).toEqual(["pool-b"]);
    });
  });

  // #347 responsive promotion. A queued normal run selected on a later-declared
  // lane because it quoted sooner is promoted by a responsive delivery, which
  // bypasses queues and pacing. Since #1351, responsive selection takes the
  // first-declared lane the controller is not throttling — but a lane waiting
  // out an exhaustion deferral is not unthrottled, so promotion keeps normal
  // admission's lane while recording the responsive selection; what survives
  // is a single immediate run.
  describe("responsive promotion reselects by the responsive lane rule (#347, #1351)", () => {
    it("promotes a queued run on its next-available lane, keeping the non-deferred lane, with exactly one immediate run", async () => {
      const poolARuns: string[] = [];
      const poolBRuns: string[] = [];
      const liveActors = new Map<string, Actor>();
      const blockerDeferred = deferredProvider();
      // pool-b runs block until released, so the promoted-but-not-yet-
      // finished state can be inspected before the run completes.
      const poolBGates: Array<() => void> = [];
      const providerByName = new Map<string, CodingProvider>([
        [
          "pool-a",
          {
            name: "pool-a",
            providerName: "pool-a",
            run: async (runOpts) => {
              poolARuns.push(runOpts.cwd);
              return { success: true, exitCode: 0, output: "a" };
            },
          },
        ],
        [
          "pool-b",
          {
            name: "pool-b",
            providerName: "pool-b",
            run: (runOpts) => {
              poolBRuns.push(runOpts.cwd);
              return new Promise((resolve) => {
                poolBGates.push(() => {
                  resolve({ success: true, exitCode: 0, output: "b" });
                });
              });
            },
          },
        ],
      ]);
      const pacers = new Map<string, ProviderPacer>();
      const pacerFor = (name: string): ProviderPacer => {
        let pacer = pacers.get(name);
        if (!pacer) {
          pacer = new ProviderPacer(0);
          pacers.set(name, pacer);
        }
        return pacer;
      };
      // pool-a is declared first but quotes later than pool-b: its pacer is
      // waiting out an exhaustion deferral (deferUntil is only ever set from
      // exhaustion deadlines). The initial normal selection therefore
      // reserves pool-b; promotion then reselects responsively, and under
      // #1351 a lane under an active exhaustion deferral is not unthrottled,
      // whatever its governing interval — so pool-b wins directly as the
      // sole unthrottled candidate under rule 1.
      pacerFor("pool-a").deferUntil(Date.now() + 20_000);

      const { mesh, registry, tick } = setup({
        maxConcurrent: 1,
        providerGate: (fn, candidates, request) => {
          const lanes: PoolLaneCandidate<RawProviderModelConfig>[] = candidates.map((c) => ({
            config: c,
            lane: c.provider,
            pacer: pacerFor(c.provider),
          }));
          return submitPoolGate(fn, lanes, {
            responsive: request.responsive,
            threadId: request.threadId,
            enqueueNormal: request.enqueueNormal,
            onSelected: request.threadId
              ? (selection) =>
                  request.onSelected?.({
                    provider: selection.candidate.provider,
                    lane: selection.lane,
                    model: selection.candidate.model ?? "",
                    effort: selection.candidate.effort,
                    declaredIndex: selection.declaredIndex,
                    eligibleAt: selection.eligibleAt,
                    responsive: selection.responsive,
                  })
              : undefined,
          });
        },
        createActor: (ctx) => {
          const isBlocker = ctx.record.charter === "blocker";
          const actor = new Actor({
            id: ctx.record.id,
            cwd: `/tmp/${ctx.record.id}`,
            modelConfig: isBlocker
              ? [{ provider: "blocker", model: "model-blocker" }]
              : (ctx.record.modelConfig ?? [{ provider: "pool-a", model: "model-a" }]),
            resolveProvider: isBlocker
              ? () => ({
                  ...blockerDeferred.provider,
                  run: async (runOpts) => {
                    const result = await blockerDeferred.provider.run(runOpts);
                    return result;
                  },
                })
              : (selected) => {
                  const base = providerByName.get(selected.provider);
                  if (!base) throw new Error(`no provider registered for ${selected.provider}`);
                  return base;
                },
            mcpServers: [],
            loadSessionId: () => ctx.getRecord()?.sessionId,
            saveSessionId: (id) => registry.patch(ctx.record.id, { sessionId: id }),
            buildPrompt: () => ({ prompt: "work" }),
            gate: ctx.gate,
            beforeRun: ctx.beforeRun,
            lifecycle: ctx.lifecycle,
            onQueuedRunCancelled: ctx.onQueuedRunCancelled,
            onRuntimeStateChanged: ctx.onRuntimeStateChanged,
            debounceMs: DEBOUNCE,
          });
          liveActors.set(ctx.record.id, actor);
          return actor;
        },
      });

      const blocker = mesh.spawn({
        charter: "blocker",
        parentId: "root",
        modelConfig: { provider: "blocker", model: "model-blocker" },
      });
      const worker = mesh.spawn({
        charter: "worker",
        parentId: "root",
        modelConfig: [
          { provider: "pool-a", model: "model-a" },
          { provider: "pool-b", model: "model-b" },
        ],
        context: { type: "portable", mode: "tail" },
      });

      // Occupy the mesh's one concurrency slot.
      mesh.sendMessage(blocker, "hold the slot", "root");
      await tick();
      expect(mesh.activeRunState(blocker)?.phase).toBe("running");

      // Worker queues behind mesh capacity, reserved on pool-b (the earlier
      // quote) even though pool-a is declared first.
      mesh.sendMessage(worker, "work", "root");
      await tick();
      expect(mesh.activeRunState(worker)?.phase).toBe("queued");
      expect(mesh.getSelection(worker)?.provider).toBe("pool-b");

      // A responsive delivery reselects under the responsive rule (#1351):
      // both lanes run at a zero governing interval, but pool-a's active
      // exhaustion deferral disqualifies it from the unthrottled class, so
      // pool-b wins directly as the sole unthrottled candidate under rule 1
      // — the lane normal admission reserved — and the run starts there at
      // once, still bypassing pacing/concurrency entirely (blocker holds the
      // mesh's only slot).
      mesh.sendMessage(worker, "urgent", TEST_USER_ID, "human-session");
      await vi.advanceTimersByTimeAsync(0);

      expect(poolARuns).toEqual([]);
      expect(poolBRuns).toEqual([`/tmp/${worker}`]);
      expect(mesh.getSelection(worker)?.provider).toBe("pool-b");
      expect(mesh.getSelection(worker)?.responsive).toBe(true);
      expect(mesh.runningThreadIds()).toEqual(new Set([blocker, worker]));

      poolBGates.splice(0).forEach((release) => {
        release();
      });
      blockerDeferred.releaseAll();
      await tick();

      expect(poolARuns).toEqual([]);
      expect(poolBRuns).toEqual([`/tmp/${worker}`]);
      expect(mesh.runningThreadIds()).toEqual(new Set());
      expect(mesh.queuedThreadIds()).toEqual(new Set());
    });
  });

  it("reparentThread moves the actor to a new parent and hands the new parent a handle", async () => {
    const { mesh, registry } = setup();
    const steward = mesh.spawn({ charter: "steward", parentId: "root" });
    const worker = mesh.spawn({ charter: "worker", parentId: "root" });

    mesh.reparentThread(worker, steward);
    expect(registry.get(worker)?.parentId).toBe(steward); // ownership moved
    // The new parent gained a handle so it can message the moved actor.
    expect(registry.get(steward)?.handles?.some((h) => h.id === worker)).toBe(true);
  });

  it("reparentThread rejects self, unknown, non-active parent, and cycles", async () => {
    const { mesh, registry } = setup();
    const a = mesh.spawn({ charter: "a", parentId: "root" });
    const b = mesh.spawn({ charter: "b", parentId: a }); // b is a's child

    // A top-level actor may move, but never beneath its own forest.
    expect(() => mesh.reparentThread("root", a)).toThrow(/cycle/);
    expect(() => mesh.reparentThread(a, a)).toThrow(/to itself/);
    expect(() => mesh.reparentThread(a, "non-existent")).toThrow(/unknown parent/);
    expect(() => mesh.reparentThread("non-existent", a)).toThrow(/unknown thread/);
    // Cycle: can't move `a` under its own descendant `b`.
    expect(() => mesh.reparentThread(a, b)).toThrow(/cycle/);
    // Non-active new parent: reports would drop into the void.
    const dead = mesh.spawn({ charter: "dead", parentId: "root" });
    registry.patch(dead, { status: "retired" });
    expect(() => mesh.reparentThread(b, dead)).toThrow(/non-active/);
  });

  it("setActorModel queues a run if the actor is idle and has unhandled inbox entries", async () => {
    let shouldFail = false;
    let runCount = 0;
    const events: MeshEventInput[] = [];
    const { mesh, tick } = setup({
      events: (e) => events.push(e),
      onQueued: (actorId, ctx) => {
        mesh.recordEvent({ kind: "run_queued", actorId, detail: ctx.mode });
      },
      sharedProvider: {
        name: "test-provider",
        providerName: "test-provider",
        run: async () => {
          runCount++;
          if (shouldFail) return { success: false, exitCode: 1, output: "failed" };
          return { success: true, exitCode: 0, output: "ok" };
        },
      },
    });

    const worker = mesh.spawn({
      charter: "worker",
      parentId: "root",
      modelConfig: { provider: "test-provider", model: "model-a" },
      context: { type: "portable", mode: "tail" },
    });

    // Queue a run that fails.
    shouldFail = true;
    mesh.sendMessage(worker, "work", "root");
    await tick();
    expect(runCount).toBe(1);

    expect(mesh.activeRunState(worker)).toBeNull(); // idle
    events.length = 0;

    // Re-pin should queue it now.
    mesh.setActorModel(worker, { provider: "test-provider", model: "model-c" }, "root");

    // Tick to let the new run execute.
    shouldFail = false;
    await tick();

    expect(runCount).toBe(2);
    expect(mesh.actors.get(worker)?.modelConfig?.[0]?.model).toBe("model-c");
    expect(events).toContainEqual(expect.objectContaining({ kind: "run_queued", actorId: worker }));
  });

  it("setActorModel does not queue an idle actor with an empty inbox", async () => {
    let runCount = 0;
    const { mesh, tick } = setup({
      sharedProvider: {
        name: "test-provider",
        providerName: "test-provider",
        run: async () => {
          runCount++;
          return { success: true, exitCode: 0, output: "ok" };
        },
      },
    });

    const worker = mesh.spawn({
      charter: "worker",
      parentId: "root",
      modelConfig: { provider: "test-provider", model: "model-a" },
      context: { type: "portable", mode: "tail" },
    });

    expect(mesh.activeRunState(worker)).toBeNull();

    mesh.setActorModel(worker, { provider: "test-provider", model: "model-b" }, "root");
    await tick();

    expect(runCount).toBe(0);
    expect(mesh.activeRunState(worker)).toBeNull();
    // Applied and persisted without a run (#652).
    expect(mesh.actors.get(worker)?.desiredModelConfig).toBeUndefined();
    expect(mesh.actors.get(worker)?.modelConfig?.[0]?.model).toBe("model-b");
  });

  it("setActorModel does not duplicate a running run", async () => {
    let runCount = 0;
    const deferred = deferredProvider();
    const { mesh, tick } = setup({
      sharedProvider: {
        name: "deferred",
        providerName: "deferred",
        run: async (opts) => {
          runCount++;
          return deferred.provider.run(opts);
        },
      },
    });

    const worker = mesh.spawn({
      charter: "worker",
      parentId: "root",
      modelConfig: { provider: "deferred", model: "model-a" },
      context: { type: "portable", mode: "tail" },
    });

    mesh.sendMessage(worker, "work", "root");
    await tick();
    expect(mesh.activeRunState(worker)?.phase).toBe("running");
    expect(runCount).toBe(1);

    // Re-pin while the run is in-flight.
    mesh.setActorModel(worker, { provider: "deferred", model: "model-b" }, "root");

    // Finish the in-flight run.
    deferred.releaseAll();
    await tick();

    expect(mesh.activeRunState(worker)).toBeNull();
    expect(runCount).toBe(1);
    expect(mesh.actors.get(worker)?.modelConfig?.[0]?.model).toBe("model-b");
  });

  it("setActorModel does not duplicate a queued run", async () => {
    let runCount = 0;
    const deferred = deferredProvider();
    const { mesh, tick } = setup({
      maxConcurrent: 1,
      sharedProvider: {
        name: "deferred",
        providerName: "deferred",
        run: async (opts) => {
          runCount++;
          return deferred.provider.run(opts);
        },
      },
    });

    const blocker = mesh.spawn({
      charter: "blocker",
      parentId: "root",
      modelConfig: { provider: "deferred", model: "model-blocker" },
    });

    const worker = mesh.spawn({
      charter: "worker",
      parentId: "root",
      modelConfig: { provider: "deferred", model: "model-a" },
      context: { type: "portable", mode: "tail" },
    });

    // Blocker occupies the concurrency slot.
    mesh.sendMessage(blocker, "block", "root");
    await tick();
    expect(mesh.activeRunState(blocker)?.phase).toBe("running");

    // Worker is queued behind the blocker.
    mesh.sendMessage(worker, "work", "root");
    await tick();
    expect(mesh.activeRunState(worker)?.phase).toBe("queued");
    expect(runCount).toBe(1);

    // Re-pin while the worker is queued.
    mesh.setActorModel(worker, { provider: "deferred", model: "model-b" }, "root");
    expect(mesh.activeRunState(worker)?.phase).toBe("queued");

    // Release the blocker so the worker is admitted.
    deferred.releaseAll();
    await tick();
    expect(mesh.activeRunState(worker)?.phase).toBe("running");
    expect(runCount).toBe(2);

    // Complete the worker's run.
    deferred.releaseAll();
    await tick();
    expect(mesh.activeRunState(worker)).toBeNull();
    expect(runCount).toBe(2);
    expect(mesh.actors.get(worker)?.modelConfig?.[0]?.model).toBe("model-b");
  });

  it("reviveThread rolls back to retired if re-instantiation fails, staying re-tryable ", async () => {
    let failRevive = true;
    const { mesh, registry, tick } = setup({
      onRevive: () => {
        if (failRevive) throw new Error("revive boom");
      },
    });
    const id = mesh.spawn({ charter: "task", parentId: "root" });
    await tick();
    mesh.retire(id);

    // A failure mid-revive rethrows and rolls the record back to retired (not
    // stranded active-but-not-live).
    expect(() => mesh.reviveThread(id)).toThrow(/revive boom/);
    expect(registry.get(id)?.status).toBe("retired");
    expect(mesh.get(id)).toBeUndefined();

    // Re-tryable: a subsequent revive then succeeds.
    failRevive = false;
    mesh.reviveThread(id);
    expect(registry.get(id)?.status).toBe("active");
    expect(mesh.get(id)).toBeDefined();
  });

  describe("Event Subscriptions (Phase 2)", () => {
    it("offers no second routing seam to construct a mesh with", () => {
      const { mesh } = setup();
      // Authority and delivery are the same object by construction: the mesh
      // reads its ladder off the manager it was given. A resolver passed
      // beside that manager is what let an embedder hold two disagreeing
      // policies, so the option no longer exists to pass.
      const options: ActorMeshOptions = {
        actors: new InMemoryActorRepository(),
        // @ts-expect-error - there is one event seam: the EventManager itself.
        eventSourceResolver: {},
      };
      expect(options).toBeDefined();
      expect(mesh).toBeDefined();
    });

    it("delivers in one turn, so a queued retirement cannot orphan a durable entry", async () => {
      const inboxStore = createMemoryInboxStore();
      const { mesh } = setup({ inboxStore });
      const worker = mesh.spawn({ charter: "repo worker", parentId: "root" });

      // Recipient liveness and the durable append are one turn. Suspend
      // between them and a retirement lands after a recipient was resolved as
      // live: the row is still written (SqliteInboxRepository.append
      // validates only non-empty actor ids, and the inbox table has no actor
      // foreign key), leaving durable unhandled work nobody alive can take.
      // The wake is not part of that turn: the after-commit seam issues it a
      // microtask later (#632), so here it runs after the retirement and is
      // refused, and this case asserts nothing about it. A microtask queued
      // before the call is the tightest interleaving available — it runs at
      // the first suspension point inside delivery, if the code has one at all. This now runs
      // against the production entry point itself (#393), so an `await`
      // introduced anywhere under `deliverExternalEvent` fails here.
      // Under #540, an actor cannot retire while holding a live event subscription.
      // A directed target targets the worker without a subscription blocker on worker,
      // while exercising the exact same synchronous liveness-check -> append
      // pipeline shared by all delivery routes under `deliverExternalEvent`.
      const retirement = Promise.resolve().then(() => mesh.retire(worker));
      const delivery = deliverCanonicalEvent(mesh, "github:dummy-org/dummy-repo", "repo event", {
        payload: payload("push"),
        directedTarget: worker,
      });

      const delivered = await delivery;
      await retirement;

      // The resolved value is the durable result itself (#481), so the row
      // the store holds and the row the caller was told about are the same.
      expect(delivered.entries.map((entry) => entry.actorId)).toEqual([worker]);
      expect(inboxStore.entries.filter((entry) => entry.actorId === worker)).toEqual(
        delivered.entries
      );
    });

    it("canonicalizes a legacy resource once for both routing and durable inbox source", async () => {
      const inboxStore = createMemoryInboxStore();
      const { mesh } = setup({ inboxStore });
      const worker = mesh.spawn({ charter: "issue worker", parentId: "root" });
      mesh.subscribeEventSource("github:dummy-org/dummy-repo/issues/456", worker, "root");

      await deliverCanonicalEvent(
        mesh,
        "github_issue:dummy-org/dummy-repo#456",
        "legacy issue event",
        {
          payload: payload("issues.opened"),
        }
      );

      expect(inboxStore.entries).toEqual([
        expect.objectContaining({
          actorId: worker,
          source: "github:dummy-org/dummy-repo/issues/456",
        }),
      ]);
    });

    it("subscribes and unsubscribes event sources and records audit events", () => {
      const events: MeshEventInput[] = [];
      const { mesh } = setup({ events: (e: MeshEventInput) => events.push(e) });
      const actorId = mesh.spawn({ charter: "worker", parentId: "root" });

      // Subscribe
      mesh.subscribeEventSource("github:dummy-org/dummy-repo", actorId, "root");
      expect(mesh.listSubscriptions()).toHaveLength(1);
      expect(mesh.listSubscriptions()[0]).toMatchObject({
        resource: "github:dummy-org/dummy-repo",
        actorId,
        subscribedBy: "root",
      });

      expect(events).toHaveLength(3); // handle_granted, actor_spawned, event_source_subscribed
      expect(events[2]).toMatchObject({
        kind: "event_source_subscribed",
        actorId,
        detail: "github:dummy-org/dummy-repo",
        payload: JSON.stringify({ subscribedBy: "root" }),
      });

      // Unsubscribe
      mesh.unsubscribeEventSource("github:dummy-org/dummy-repo", actorId, "2026-01-01T12:00:00Z");
      expect(mesh.listSubscriptions()[0].unsubscribedAt).toBe("2026-01-01T12:00:00Z");

      expect(events).toHaveLength(4);
      expect(events[3]).toMatchObject({
        kind: "event_source_unsubscribed",
        actorId,
        detail: "github:dummy-org/dummy-repo",
        body: "at=2026-01-01T12:00:00Z",
      });
    });

    it("enforces one active subscriber per resource and propagates throws", () => {
      const { mesh } = setup();
      const actor1 = mesh.spawn({ charter: "worker 1", parentId: "root" });
      const actor2 = mesh.spawn({ charter: "worker 2", parentId: "root" });

      const resource = "github:dummy-org/dummy-repo";

      mesh.subscribeEventSource(resource, actor1, "root");

      // subscribing another actor throws and propagates
      expect(() => mesh.subscribeEventSource(resource, actor2, "root")).toThrow(
        /already has an active subscriber/
      );

      // unsubscribing actor 1 allows actor 2 to subscribe
      mesh.unsubscribeEventSource(resource, actor1, "2026-01-01T12:00:00Z");
      expect(() => mesh.subscribeEventSource(resource, actor2, "root")).not.toThrow();
    });

    it("delegates a strict sub-resource to a descendant while the parent keeps the repo", async () => {
      const { mesh, tick, fake } = setup();
      const parent = mesh.spawn({ charter: "repo steward", parentId: "root" });
      const child = mesh.spawn({ charter: "pr worker", parentId: parent });

      mesh.subscribeEventSource("github:dummy-org/dummy-repo", parent, "root");
      mesh.delegateEventSource("github:dummy-org/dummy-repo/pulls/616", child, parent);

      expect(mesh.listSubscriptions()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            actorId: parent,
            resource: "github:dummy-org/dummy-repo",
            subscribedBy: "root",
          }),
          expect.objectContaining({
            actorId: child,
            resource: "github:dummy-org/dummy-repo/pulls/616",
            subscribedBy: parent,
          }),
        ])
      );

      deliverCanonicalEvent(mesh, "github:dummy-org/dummy-repo/pulls/616", "pr event", {
        payload: payload("pull_request.opened"),
      });
      deliverCanonicalEvent(mesh, "github:dummy-org/dummy-repo", "repo event", {
        payload: payload("push"),
      });
      await tick();

      expect(fake(child).calls).toHaveLength(1);
      expect(fake(child).calls[0]?.prompt).toContain("Work from your inbox");
      expect(fake(parent).calls).toHaveLength(1);
      expect(fake(parent).calls[0]?.prompt).toContain("Work from your inbox");
    });

    it("rejects delegation when the caller is not the effective owner", () => {
      const { mesh } = setup();
      const parent = mesh.spawn({ charter: "repo steward", parentId: "root" });
      const child = mesh.spawn({ charter: "pr worker", parentId: parent });

      mesh.subscribeEventSource("github:dummy-org/dummy-repo", parent, "root");

      expect(() =>
        mesh.delegateEventSource("github:dummy-org/other/pulls/1", child, parent)
      ).toThrow(/current effective owner/);
      expect(() => mesh.delegateEventSource("github:dummy-org", child, parent)).toThrow(
        /current effective owner/
      );
    });

    it("hands off an exact resource the delegator itself holds", async () => {
      // Mechanical creator subscriptions  make this the common case: the
      // creator holds github_pr:<repo>#<n> exactly and delegates it onward.
      const { mesh, tick, fake } = setup();
      const parent = mesh.spawn({ charter: "pr creator", parentId: "root" });
      const child = mesh.spawn({ charter: "pr worker", parentId: parent });
      const pr = "github:dummy-org/dummy-repo/pulls/616";

      mesh.subscribeEventSource(pr, parent, parent);

      expect(() => mesh.delegateEventSource(pr, child, parent)).not.toThrow();

      const subs = mesh.listSubscriptions();
      expect(subs.find((s) => s.actorId === parent)?.unsubscribedAt).toBe("2026-01-01T00:00:00Z");
      expect(subs.find((s) => s.actorId === child)).toMatchObject({
        resource: "github:dummy-org/dummy-repo/pulls/616",
        subscribedBy: parent,
        unsubscribedAt: undefined,
      });

      deliverCanonicalEvent(mesh, pr, "pr event", { payload: payload("pull_request.opened") });
      await tick();
      expect(fake(child).calls).toHaveLength(1);
      expect(fake(child).calls[0]?.prompt).toContain("Work from your inbox");
      expect(fake(parent).calls).toHaveLength(0);
    });

    it("lets an effective owner delegate to a sibling", () => {
      const { mesh } = setup();
      const parent = mesh.spawn({ charter: "repo steward", parentId: "root" });
      const sibling = mesh.spawn({ charter: "sibling", parentId: "root" });
      const pr = "github:dummy-org/dummy-repo/pulls/616";

      mesh.subscribeEventSource("github:dummy-org/dummy-repo", parent, "root");

      expect(() => mesh.delegateEventSource(pr, sibling, parent)).not.toThrow();
      expect(
        mesh
          .listSubscriptions()
          .find(
            (s) => s.actorId === sibling && s.resource === "github:dummy-org/dummy-repo/pulls/616"
          )?.subscribedBy
      ).toBe(parent);
    });

    it("lets an effective owner delegate to its parent", () => {
      const { mesh } = setup();
      const parent = mesh.spawn({ charter: "repo steward", parentId: "root" });
      const child = mesh.spawn({ charter: "child", parentId: parent });
      const pr = "github:dummy-org/dummy-repo/pulls/616";

      mesh.subscribeEventSource("github:dummy-org/dummy-repo", child, "root");

      expect(() => mesh.delegateEventSource(pr, parent, child)).not.toThrow();
      expect(
        mesh
          .listSubscriptions()
          .find(
            (s) => s.actorId === parent && s.resource === "github:dummy-org/dummy-repo/pulls/616"
          )?.subscribedBy
      ).toBe(child);
    });

    it("rejects reaching into a slice delegated away", () => {
      const { mesh } = setup();
      const repoOwner = mesh.spawn({ charter: "repo steward", parentId: "root" });
      const issueWorker = mesh.spawn({ charter: "issue worker", parentId: "root" });

      mesh.subscribeEventSource("github:dummy-org", "root", "root");
      mesh.delegateEventSource("github:dummy-org/dummy-repo", repoOwner, "root");

      expect(() =>
        mesh.delegateEventSource("github:dummy-org/dummy-repo/issues/720", issueWorker, "root")
      ).toThrow(/current effective owner/);
    });

    it("preserves same-resource conflicts for delegated resources", () => {
      const { mesh } = setup();
      const parent = mesh.spawn({ charter: "repo steward", parentId: "root" });
      const child1 = mesh.spawn({ charter: "pr worker 1", parentId: parent });
      const child2 = mesh.spawn({ charter: "pr worker 2", parentId: parent });
      const pr = "github:dummy-org/dummy-repo/pulls/616";

      mesh.subscribeEventSource("github:dummy-org/dummy-repo", parent, "root");
      mesh.delegateEventSource(pr, child1, parent);

      expect(() => mesh.delegateEventSource(pr, child2, parent)).toThrow(/current effective owner/);
    });

    it("lets root delegate a repo from its configured org source", async () => {
      const { mesh, tick, fake } = setup();
      const child = mesh.spawn({ charter: "repo steward", parentId: "root" });

      mesh.subscribeEventSource("github:dummy-org", "root", "root");
      mesh.delegateEventSource("github:dummy-org/dummy-repo", child, "root");

      deliverCanonicalEvent(mesh, "github:dummy-org/dummy-repo", "repo event", {
        payload: payload("push"),
      });
      deliverCanonicalEvent(mesh, "github:dummy-org/other", "other repo event", {
        payload: payload("issues.opened"),
      });
      await tick();

      expect(fake(child).calls).toHaveLength(1);
      expect(fake(child).calls[0]?.prompt).toContain("Work from your inbox");
      expect(fake("root").calls).toHaveLength(1);
      expect(fake("root").calls[0]?.prompt).toContain("Work from your inbox");
    });

    it("refuses child retirement until delegated events are reclaimed, then delivers to parent (#540)", async () => {
      const { mesh, tick, fake } = setup();
      const parent = mesh.spawn({ charter: "repo steward", parentId: "root" });
      const child = mesh.spawn({ charter: "pr worker", parentId: parent });

      mesh.subscribeEventSource("github:dummy-org/dummy-repo", parent, "root");
      mesh.delegateEventSource("github:dummy-org/dummy-repo/pulls/616", child, parent);

      expect(() => mesh.retire(child)).toThrow(RetirementBlockedError);
      mesh.reclaimEventSource("github:dummy-org/dummy-repo/pulls/616", parent);
      mesh.retire(child);

      deliverCanonicalEvent(mesh, "github:dummy-org/dummy-repo/pulls/616", "pr event", {
        payload: payload("pull_request.opened"),
      });
      await tick();

      expect(fake(child).calls).toHaveLength(0);
      expect(fake(parent).calls).toHaveLength(1);
      expect(fake(parent).calls[0]?.prompt).toContain("Work from your inbox");
    });

    it("bubbles delegated events back to the parent's broader subscription when the child unregisters and retires (#540)", async () => {
      const { mesh, tick, fake } = setup();
      const parent = mesh.spawn({ charter: "repo steward", parentId: "root" });
      const child = mesh.spawn({ charter: "pr worker", parentId: parent });
      const pr = "github:dummy-org/dummy-repo/pulls/616";

      mesh.subscribeEventSource("github:dummy-org/dummy-repo", parent, "root");
      mesh.delegateEventSource(pr, child, parent);

      // Child cannot retire while delegation is active
      expect(() => mesh.retire(child)).toThrow(RetirementBlockedError);

      // Child unregisters the delegation; now child can retire
      mesh.unsubscribeEventSource(pr, child, "2026-01-01T00:00:00Z");
      mesh.retire(child);

      // Sub-resource event now bubbles up to parent's broader repo subscription
      deliverCanonicalEvent(mesh, pr, "pr event", {
        payload: payload("pull_request.opened"),
      });
      await tick();

      expect(fake(child).calls).toHaveLength(0);
      expect(fake(parent).calls).toHaveLength(1);
      expect(fake(parent).calls[0]?.prompt).toContain("Work from your inbox");
    });

    it("lets a delegating parent reclaim a child-owned topic and receive its events again", async () => {
      const { mesh, tick, fake } = setup();
      const parent = mesh.spawn({ charter: "repo steward", parentId: "root" });
      const child = mesh.spawn({ charter: "pr worker", parentId: parent });
      const pr = "github:dummy-org/dummy-repo/pulls/616";

      mesh.subscribeEventSource("github:dummy-org/dummy-repo", parent, "root");
      mesh.delegateEventSource(pr, child, parent);

      deliverCanonicalEvent(mesh, pr, "before reclaim", {
        payload: payload("pull_request.opened"),
      });
      await tick();
      expect(fake(child).calls).toHaveLength(1);

      mesh.reclaimEventSource(pr, parent);
      deliverCanonicalEvent(mesh, pr, "after reclaim", { payload: payload("pull_request.opened") });
      await tick();

      expect(fake(parent).calls).toHaveLength(1);
      expect(fake(parent).calls[0]?.prompt).toContain("Work from your inbox");
      expect(
        mesh
          .listSubscriptions()
          .find(
            (s) => s.actorId === child && s.resource === "github:dummy-org/dummy-repo/pulls/616"
          )?.unsubscribedAt
      ).toBe("2026-01-01T00:00:00Z");
      expect(
        mesh
          .listSubscriptions()
          .find(
            (s) => s.actorId === parent && s.resource === "github:dummy-org/dummy-repo/pulls/616"
          )?.subscribedBy
      ).toBe(parent);
    });

    it("rejects reclaim by a non-owner", () => {
      const { mesh } = setup();
      const parent = mesh.spawn({ charter: "repo steward", parentId: "root" });
      const child = mesh.spawn({ charter: "pr worker", parentId: parent });
      const sibling = mesh.spawn({ charter: "sibling", parentId: "root" });
      const pr = "github:dummy-org/dummy-repo/pulls/616";

      mesh.subscribeEventSource("github:dummy-org/dummy-repo", parent, "root");
      mesh.delegateEventSource(pr, child, parent);

      expect(() => mesh.reclaimEventSource(pr, sibling)).toThrow(/effective owner after reclaim/);
    });

    it("refuses an ancestor bypassing the owner of the underlying source (#695 review)", () => {
      const { mesh } = setup();
      const parent = mesh.spawn({ charter: "repo steward", parentId: "root" });
      const child = mesh.spawn({ charter: "pr worker", parentId: parent });
      const pr = "github:dummy-org/dummy-repo/pulls/616";

      mesh.subscribeEventSource("github:dummy-org/dummy-repo", parent, "root");
      mesh.delegateEventSource(pr, child, parent);

      expect(() => mesh.reclaimEventSource(pr, "root")).toThrow(/effective owner after reclaim/);
      expect(
        mesh
          .listSubscriptions()
          .filter((s) => s.resource === pr && !s.unsubscribedAt)
          .map((s) => s.actorId)
      ).toEqual([child]);
    });

    it("lets only the delegator reclaim a delegated root source (#695 review)", () => {
      const { mesh } = setup();
      const delegator = mesh.spawn({ charter: "space steward", parentId: "root" });
      const branch = mesh.spawn({ charter: "other branch", parentId: "root" });
      const holder = mesh.spawn({ charter: "space worker", parentId: branch });
      const spaces = "gchat:spaces";

      mesh.subscribeEventSource(spaces, delegator, "root");
      mesh.delegateEventSource(spaces, holder, delegator);

      // No underlying source owner remains; the holder's own ancestors gain nothing.
      expect(() => mesh.reclaimEventSource(spaces, branch)).toThrow(/delegator of an unowned/);
      expect(() => mesh.reclaimEventSource(spaces, "root")).toThrow(/delegator of an unowned/);
      expect(
        mesh
          .listSubscriptions()
          .filter((s) => s.resource === spaces && !s.unsubscribedAt)
          .map((s) => s.actorId)
      ).toEqual([holder]);

      mesh.reclaimEventSource(spaces, delegator);
      expect(
        mesh
          .listSubscriptions()
          .filter((s) => s.resource === spaces && !s.unsubscribedAt)
          .map((s) => s.actorId)
      ).toEqual([delegator]);
    });

    it("an actor may self-delegate a strict descendant of a parent it effectively owns", () => {
      const { mesh } = setup();
      const actor = mesh.spawn({ charter: "repo steward", parentId: "root" });

      mesh.subscribeEventSource("github:dummy-org/dummy-repo", actor, "root");

      // Actor owns the repo. It can self-delegate a branch.
      expect(() =>
        mesh.delegateEventSource("github:dummy-org/dummy-repo/branches/staging", actor, actor)
      ).not.toThrow();
    });

    it("an actor may not self-delegate an unrelated resource", () => {
      const { mesh } = setup();
      const actor = mesh.spawn({ charter: "steward", parentId: "root" });

      mesh.subscribeEventSource("github:dummy-org/dummy-repo", actor, "root");

      // Cannot self-delegate an unrelated branch
      expect(() =>
        mesh.delegateEventSource("github:dummy-org/other-repo/branches/staging", actor, actor)
      ).toThrow(/strict descendant of an already-owned parent/);
    });

    it("holding only the exact resource is not sufficient", () => {
      const { mesh } = setup();
      const actor = mesh.spawn({ charter: "steward", parentId: "root" });
      const branch = "github:dummy-org/dummy-repo/branches/staging";

      // actor gets the branch exactly (not the parent repo)
      mesh.subscribeEventSource(branch, actor, "root");

      // Cannot self-delegate the exact resource they hold unless they own a parent
      expect(() => mesh.delegateEventSource(branch, actor, actor)).toThrow(
        /strict descendant of an already-owned parent/
      );
    });

    it("an existing exact row is ignored only while checking ancestor ownership", () => {
      const { mesh } = setup();
      const actor = mesh.spawn({ charter: "steward", parentId: "root" });
      const branch = "github:dummy-org/dummy-repo/branches/staging";

      // actor holds the repo (parent) AND holds the branch (exact)
      mesh.subscribeEventSource("github:dummy-org/dummy-repo", actor, "root");
      mesh.subscribeEventSource(branch, actor, "root");

      // Can self-delegate the exact resource because they ALSO own the parent
      expect(() => mesh.delegateEventSource(branch, actor, actor)).not.toThrow();
    });

    it("routes repo events to the subscriber when live", async () => {
      const { mesh, tick, fake } = setup();
      const actorId = mesh.spawn({ charter: "worker", parentId: "root" });

      // Subscribe worker to the repo
      mesh.subscribeEventSource("github:dummy-org/dummy-repo", actorId, "root");

      // Deliver event
      deliverCanonicalEvent(mesh, "github:dummy-org/dummy-repo", "suite completed", {
        payload: payload("check_suite.completed"),
      });
      await tick();

      // Subscriber should be woken
      expect(fake(actorId).calls).toHaveLength(1);
      expect(fake(actorId).calls[0]?.prompt).toContain("Work from your inbox");

      // Root should not be woken
      expect(fake("root").calls).toHaveLength(0);
    });

    it("bubbles repo events past a retired subscriber to the covering ancestor source", async () => {
      const { mesh, tick, fake } = setup();
      const actorId = mesh.spawn({ charter: "worker", parentId: "root" });

      // Real topology : root always holds the config-seeded org source;
      // the worker's repo sub is a delegated slice under it. A dead slice-holder
      // must NOT mean silent loss — the walk continues to the ancestor source.
      mesh.subscribeEventSource("github:dummy-org", "root", "root");
      mesh.subscribeEventSource("github:dummy-org/dummy-repo", actorId, "root");

      expect(() => mesh.retire(actorId)).toThrow(RetirementBlockedError);
      mesh.unsubscribeEventSource("github:dummy-org/dummy-repo", actorId, "2026-01-01T00:00:00Z");

      // Retire the worker (makes it not live)
      mesh.retire(actorId);

      // Deliver an allowlisted event. A non-allowlisted push would now stop at
      // the retired exact subscriber instead of waking the covering org owner.
      deliverCanonicalEvent(mesh, "github:dummy-org/dummy-repo", "suite completed", {
        payload: payload("check_suite.completed"),
      });
      await tick();

      // Retired subscriber should not be woken
      expect(fake(actorId).calls).toHaveLength(0);

      // Root should be woken (bubbled)
      expect(fake("root").calls).toHaveLength(1);
      expect(fake("root").calls[0]?.prompt).toContain("Work from your inbox");
    });

    it("routes issue events to issue subscriber when live", async () => {
      const { mesh, tick, fake } = setup();
      const actorId = mesh.spawn({ charter: "worker", parentId: "root" });

      mesh.subscribeEventSource("github:dummy-org/dummy-repo/issues/123", actorId, "root");

      deliverCanonicalEvent(mesh, "github:dummy-org/dummy-repo/issues/123", "new comment", {
        payload: payload("issue_comment.created"),
      });
      await tick();

      expect(fake(actorId).calls).toHaveLength(1);
      expect(fake(actorId).calls[0]?.prompt).toContain("Work from your inbox");
      expect(fake("root").calls).toHaveLength(0);
    });

    it("marks persisted inbox work seen only when its actor run is queued", async () => {
      const order: string[] = [];
      const appended: Array<{
        actorId: string;
        source: string;
        payload: { type: string; [key: string]: unknown };
      }> = [];
      const appendListeners: Array<(items: readonly InboxEntry[]) => void> = [];
      const inboxStore = {
        append: (inputs: typeof appended) => {
          order.push("persist");
          appended.push(...inputs);
          const inserted = inputs.map((input, index) => ({
            ...input,
            id: `entry-${index}`,
            deliveredAt: new Date("2026-01-01T00:00:00Z"),
            seenAt: null,
            handledAt: null,
            handledNote: null,
          }));
          for (const listener of appendListeners) listener(inserted);
          return inserted;
        },
        unseenEntryIds: () => appended.map((_, index) => `entry-${index}`),
        markSeen: () => {
          order.push("seen");
          return appended.map((input, index) => ({
            ...input,
            id: `entry-${index}`,
            deliveredAt: new Date("2026-01-01T00:00:00Z"),
            seenAt: new Date("2026-01-01T00:00:01Z"),
            handledAt: null,
          }));
        },
        // Honours responsiveOnly: these entries carry no priority, so dispatch
        // must read them as ordinary work and debounce rather than quick-start.
        countUnhandled: (_actorId: string, options: { responsiveOnly?: boolean } = {}) =>
          appended.filter(
            (entry) => !options.responsiveOnly || entry.payload.priority === "responsive"
          ).length,
        list: () => ({ entries: [], unhandledCount: 0, nextCursor: null }),
        // Event delivery no longer wakes its recipients itself (#632); the
        // after-commit notification is the one wake, as in the durable store.
        onItemsAppended: (listener: (items: readonly InboxEntry[]) => void) => {
          appendListeners.push(listener);
          return () => {};
        },
        onItemsHandled: () => () => {},
      } as unknown as InboxRepository;
      const { mesh, tick, fake } = setup({
        inboxStore,
        onInboxEntriesSeen: () => order.push("reaction"),
      });
      const actorId = mesh.spawn({ charter: "worker", parentId: "root" });
      const resource = "github:dummy-org/dummy-repo/issues/903" as const;
      mesh.subscribeEventSource(resource, actorId, "root");

      await deliverCanonicalEvent(mesh, resource, "new comment", {
        payload: { type: "issue_comment.created", commentId: 4959289232 },
      });
      expect(order).toEqual(["persist"]);
      await tick();

      expect(order).toEqual(["persist", "seen", "reaction"]);
      expect(appended).toEqual([
        {
          actorId,
          source: "github:dummy-org/dummy-repo/issues/903",
          payload: {
            type: "issue_comment.created",
            commentId: 4959289232,
            deliveryRole: "owner",
          },
        },
      ]);
      expect(fake(actorId).calls).toHaveLength(1);
      expect(fake(actorId).calls[0]?.prompt).toContain("Work from your inbox");
      expect(fake(actorId).calls[0]?.prompt).not.toContain("new comment");
    });

    it("leaves a halted provider unseen while another provider accepts inbox work", async () => {
      const inboxStore = createMemoryInboxStore();
      const queuedActors: string[] = [];
      let claudeHalted = true;
      const { mesh, tick, fake } = setup({
        inboxStore,
        isHalted: (provider) => claudeHalted && provider === "claude",
        onInboxEntriesSeen: (actorId) => queuedActors.push(actorId),
      });
      const halted = mesh.spawn({
        charter: "halted",
        parentId: "root",
        modelConfig: { provider: "claude", model: "claude-sonnet-4-6" },
      });
      const available = mesh.spawn({
        charter: "available",
        parentId: "root",
        modelConfig: { provider: "agy", model: "agy-model" },
      });
      const haltedResource = "github:dummy-org/dummy-repo/issues/1288" as const;
      const availableResource = "github:dummy-org/dummy-repo/issues/1291" as const;
      mesh.subscribeEventSource(haltedResource, halted, "root");
      mesh.subscribeEventSource(availableResource, available, "root");

      // Responsive is stated on the raw event, the one field the row and the
      // wake both read (#477); a `priority` inside the payload alone no longer
      // reaches the persisted row.
      await deliverCanonicalEvent(mesh, haltedResource, "halted comment", {
        payload: { type: "issue_comment.created", commentId: 1288 },
        priority: "responsive",
      });
      await deliverCanonicalEvent(mesh, availableResource, "available comment", {
        payload: { type: "issue_comment.created", commentId: 1291 },
      });
      await tick();

      expect(fake(halted).calls).toHaveLength(0);
      expect(fake(available).calls).toHaveLength(1);
      expect(inboxStore.entries.find((entry) => entry.actorId === halted)?.seenAt).toBeNull();
      expect(
        inboxStore.entries.find((entry) => entry.actorId === available)?.seenAt
      ).not.toBeNull();
      expect(queuedActors).toEqual([available]);

      claudeHalted = false;
      mesh.reconcileUnseenInbox();
      await vi.advanceTimersByTimeAsync(0);
      expect(fake(halted).calls).toHaveLength(1);
      expect(fake(available).calls).toHaveLength(1);
      expect(inboxStore.entries.find((entry) => entry.actorId === halted)?.seenAt).not.toBeNull();
      expect(queuedActors).toEqual([available, halted]);
    });

    it("fails loudly without a seen claim or nudge when inbox persistence fails", async () => {
      const onInboxEntriesSeen = vi.fn();
      const inboxStore = {
        append: () => {
          throw new Error("disk full");
        },
        // Partial fake: it never notifies, so the only wake here is whatever the
        // mesh path under test sends itself.
        onItemsAppended: () => () => {},
        onItemsHandled: () => () => {},
      } as unknown as InboxRepository;
      const { mesh, tick, fake } = setup({ inboxStore, onInboxEntriesSeen });
      const actorId = mesh.spawn({ charter: "worker", parentId: "root" });
      const resource = "github:dummy-org/dummy-repo/issues/903" as const;
      mesh.subscribeEventSource(resource, actorId, "root");

      await expect(
        deliverCanonicalEvent(mesh, resource, "new comment", {
          payload: { type: "issue_comment.created", commentId: 1 },
        })
      ).rejects.toThrow("disk full");
      await tick();

      expect(onInboxEntriesSeen).not.toHaveBeenCalled();
      expect(fake(actorId).calls).toHaveLength(0);
    });

    it("deduplicates inbox entries with deterministic ~128-bit keys", async () => {
      const appended: Array<{
        id?: string;
        actorId: string;
        source: string;
        payload: { type: string; [key: string]: unknown };
      }> = [];
      const inboxStore = {
        append: (inputs: typeof appended) => {
          appended.push(...inputs);
          return inputs.map((input) => ({
            ...input,
            id: input.id,
            deliveredAt: new Date("2026-01-01T00:00:00Z"),
            seenAt: null,
            handledAt: null,
          }));
        },
        countUnhandled: () => appended.length,
        list: () => ({ entries: [], unhandledCount: 0, nextCursor: null }),
        unseenEntryIds: () => [],
        markSeen: () => [],
        // Partial fake: it never notifies, so the only wake here is whatever the
        // mesh path under test sends itself.
        onItemsAppended: () => () => {},
        onItemsHandled: () => () => {},
      } as unknown as InboxRepository;

      const { mesh, tick } = setup({ inboxStore });
      const actorId = mesh.spawn({ charter: "worker", parentId: "root" });
      const resource = "github:dummy-org/dummy-repo/issues/903" as const;
      mesh.subscribeEventSource(resource, actorId, "root");

      // Deliver first event
      await deliverCanonicalEvent(mesh, resource, "comment 1", {
        payload: { type: "issue_comment.created", commentId: 1 },
        dedupeKey: "comment-1",
      });
      await tick();

      // Deliver second event with same dedupe key but different payload/recipient (or same)
      await deliverCanonicalEvent(mesh, resource, "comment 1 duplicate", {
        payload: { type: "issue_comment.created", commentId: 1 },
        dedupeKey: "comment-1",
      });
      await tick();

      expect(appended).toHaveLength(2);
      const id1 = appended[0].id;
      const id2 = appended[1].id;

      // Prove (a) deterministic for identical inputs
      expect(id1).toBe(id2);

      // Prove (b) ~128-bit width: starts with "dedupe:" and followed by exactly 32 hex characters
      expect(id1).toMatch(/^dedupe:[a-f0-9]{32}$/);
    });

    it("bubbles allowlisted issue events to repo subscriber when issue subscriber is not live/absent", async () => {
      const { mesh, tick, fake } = setup();
      const repoActorId = mesh.spawn({ charter: "repo worker", parentId: "root" });
      const issueActorId = mesh.spawn({ charter: "issue worker", parentId: "root" });

      mesh.subscribeEventSource("github:dummy-org/dummy-repo", repoActorId, "root");
      mesh.subscribeEventSource("github:dummy-org/dummy-repo/issues/123", issueActorId, "root");

      // Unsubscribe and retire issue subscriber so it is no longer live (#540)
      expect(() => mesh.retire(issueActorId)).toThrow(RetirementBlockedError);
      mesh.unsubscribeEventSource(
        "github:dummy-org/dummy-repo/issues/123",
        issueActorId,
        "2026-01-01T00:00:00Z"
      );
      mesh.retire(issueActorId);

      deliverCanonicalEvent(mesh, "github:dummy-org/dummy-repo/issues/123", "new comment", {
        payload: payload("issue_comment.created"),
      });
      await tick();

      // Issue worker should not be woken
      expect(fake(issueActorId).calls).toHaveLength(0);
      // Repo worker should be woken (bubbled)
      expect(fake(repoActorId).calls).toHaveLength(1);
      expect(fake(repoActorId).calls[0]?.prompt).toContain("Work from your inbox");
      // Root should not be woken
      expect(fake("root").calls).toHaveLength(0);
    });

    it("bubbles allowlisted issue events to org subscriber when issue and repo subscribers are absent", async () => {
      const { mesh, tick, fake } = setup();
      const orgActorId = mesh.spawn({ charter: "org worker", parentId: "root" });

      mesh.subscribeEventSource("github:dummy-org", orgActorId, "root");

      deliverCanonicalEvent(mesh, "github:dummy-org/dummy-repo/issues/123", "new comment", {
        payload: payload("issue_comment.created"),
      });
      await tick();

      // Org worker should be woken (bubbled up 2 levels)
      expect(fake(orgActorId).calls).toHaveLength(1);
      expect(fake(orgActorId).calls[0]?.prompt).toContain("Work from your inbox");
      // Root should not be woken
      expect(fake("root").calls).toHaveLength(0);
    });

    it("routes org-covered events with no more-specific subscriber to root", async () => {
      const { mesh, tick, fake } = setup();

      mesh.subscribeEventSource("github:dummy-org", "root", "root");
      deliverCanonicalEvent(mesh, "github:dummy-org/dummy-repo/issues/123", "new comment", {
        payload: payload("issues.opened"),
      });
      await tick();

      expect(fake("root").calls).toHaveLength(1);
      expect(fake("root").calls[0]?.prompt).toContain("Work from your inbox");
    });

    it("drops an event no subscription covers instead of waking root ", async () => {
      const { mesh, tick, fake } = setup();

      deliverCanonicalEvent(mesh, "github:dummy-org/dummy-repo/issues/123", "new comment", {
        payload: payload("issue_comment.created"),
      });
      await tick();

      // No configured/delegated source covers the resource: out-of-scope for
      // this instance — root must NOT be woken as a catch-all.
      expect(fake("root").calls).toHaveLength(0);
    });

    describe("ISSUE_NUM event-class bubble-up allowlist", () => {
      it("delivers a branch push to an exact branch subscriber", async () => {
        const { mesh, tick, fake } = setup();
        const branchOwner = mesh.spawn({ charter: "deploy staging", parentId: "root" });
        const repoOwner = mesh.spawn({ charter: "repo steward", parentId: "root" });
        const branch = "github:dummy-org/dummy-repo/branches/staging";

        mesh.subscribeEventSource(branch, branchOwner, "root");
        mesh.subscribeEventSource("github:dummy-org/dummy-repo", repoOwner, "root");

        await deliverCanonicalEvent(mesh, branch, "staging push", {
          payload: payload("push"),
        });
        await tick();

        expect(fake(branchOwner).calls).toHaveLength(1);
        expect(fake(repoOwner).calls).toHaveLength(0);
      });

      it("does not bubble a branch push without an exact subscriber", async () => {
        const { mesh, tick, fake, logs } = setup();
        const repoOwner = mesh.spawn({ charter: "repo steward", parentId: "root" });
        const branch = "github:dummy-org/dummy-repo/branches/worker";
        mesh.subscribeEventSource("github:dummy-org/dummy-repo", repoOwner, "root");

        await deliverCanonicalEvent(mesh, branch, "worker push", {
          payload: payload("push"),
        });
        await tick();

        expect(fake(repoOwner).calls).toHaveLength(0);
        expect(logs).toContain("event not covered by any subscription — dropped (worker push)");
      });

      it("still bubbles check_suite.completed to the repo owner", async () => {
        const { mesh, tick, fake } = setup();
        const repoOwner = mesh.spawn({ charter: "repo steward", parentId: "root" });
        const branch = "github:dummy-org/dummy-repo/branches/worker";
        mesh.subscribeEventSource("github:dummy-org/dummy-repo", repoOwner, "root");

        await deliverCanonicalEvent(mesh, branch, "suite complete", {
          payload: payload("check_suite.completed"),
        });
        await tick();

        expect(fake(repoOwner).calls).toHaveLength(1);
      });

      it("bubbles merged PR closure but not an unmerged closure", async () => {
        const { mesh, tick, fake } = setup();
        const repoOwner = mesh.spawn({ charter: "repo steward", parentId: "root" });
        const pr = "github:dummy-org/dummy-repo/pulls/1022";
        mesh.subscribeEventSource("github:dummy-org/dummy-repo", repoOwner, "root");

        await deliverCanonicalEvent(mesh, pr, "closed without merge", {
          payload: payload("pull_request.closed", false),
        });
        await tick();
        expect(fake(repoOwner).calls).toHaveLength(0);

        await deliverCanonicalEvent(mesh, pr, "merged", {
          payload: payload("pull_request.closed", true),
        });
        await tick();
        expect(fake(repoOwner).calls).toHaveLength(1);
      });

      it("derives bubbling from eventPayload directly without coupling to scalar options", async () => {
        const { mesh, tick, fake } = setup();
        const repoOwner = mesh.spawn({ charter: "repo steward", parentId: "root" });
        const pr = "github:dummy-org/dummy-repo/pulls/1022";
        mesh.subscribeEventSource("github:dummy-org/dummy-repo", repoOwner, "root");

        // Deliver an unmerged PR closure payload. Bubbling should NOT happen.
        await deliverCanonicalEvent(mesh, pr, "unmerged via payload", {
          payload: payload("pull_request.closed", false),
        });
        await tick();
        expect(fake(repoOwner).calls).toHaveLength(0);

        // Deliver a merged PR closure payload. Bubbling SHOULD happen.
        await deliverCanonicalEvent(mesh, pr, "merged via payload", {
          payload: payload("pull_request.closed", true),
        });
        await tick();
        expect(fake(repoOwner).calls).toHaveLength(1);
      });

      it("bubbles chat-space messages to chat but keeps mesh messages directly addressed", async () => {
        const { mesh, tick, fake } = setup();
        const recipient = mesh.spawn({ charter: "message recipient", parentId: "root" });
        mesh.subscribeEventSource("gchat:spaces", "root", "root");

        await deliverCanonicalEvent(mesh, "gchat:spaces/new", "chat message", {
          payload: payload("gchat.message"),
        });
        await tick();
        expect(fake("root").calls).toHaveLength(1);

        mesh.sendMessage(recipient, "direct mesh message", "root");
        await tick();
        expect(fake(recipient).calls).toHaveLength(1);
        expect(fake("root").calls).toHaveLength(1);
      });
    });

    it("directed-delivers to a live actor by id without covering subscription", async () => {
      const { mesh, tick, fake } = setup();
      const actorId = mesh.spawn({ charter: "addressed worker", parentId: "root" });

      deliverCanonicalEvent(mesh, "github:dummy-org/uncovered/issues/123", "directed comment", {
        directedTarget: actorId,
        payload: payload("issue_comment.created"),
      });
      await tick();

      expect(fake(actorId).calls).toHaveLength(1);
      expect(fake(actorId).calls[0]?.prompt).toContain("Work from your inbox");
      expect(fake("root").calls).toHaveLength(0);
    });

    it("directed-delivers to a live actor by handle", async () => {
      const actorId = "b4b43d69-5e63-4db2-b44b-35c031096aad";
      const { mesh, tick, fake } = setup({ idgen: () => actorId });
      expect(mesh.spawn({ charter: "cloudy worker", parentId: "root" })).toBe(actorId);

      deliverCanonicalEvent(mesh, "github:dummy-org/uncovered/issues/123", "directed comment", {
        directedTarget: "cloudy-porpoise",
        payload: payload("issue_comment.created"),
      });
      await tick();

      expect(fake(actorId).calls).toHaveLength(1);
      expect(fake(actorId).calls[0]?.prompt).toContain("Work from your inbox");
    });

    it("drops an invalid directive but not the event", async () => {
      const { mesh, tick, fake, logs } = setup();

      mesh.subscribeEventSource("github:dummy-org", "root", "root");
      deliverCanonicalEvent(mesh, "github:dummy-org/dummy-repo/issues/123", "normal fallback", {
        directedTarget: "not-live",
        payload: payload("issue_comment.created"),
      });
      await tick();

      expect(logs).toContain("mesh:deliver target not live: not-live — directive ignored");
      expect(fake("root").calls).toHaveLength(1);
      expect(fake("root").calls[0]?.prompt).toContain("Work from your inbox");
    });

    describe("an issue self-echo suppression with author stamps", () => {
      it("suppresses same-actor same-instance self-post", async () => {
        const { mesh, tick, fake, logs } = setup();
        mesh.subscribeEventSource("github:dummy-org", "root", "root");

        deliverCanonicalEvent(mesh, "github:dummy-org/dummy-repo/issues/123", "self-echo test", {
          stampedAuthor: { actorId: "root", instanceId: "staging-instance" },
          instanceId: "staging-instance",
          payload: payload("issue_comment.created"),
        });
        await tick();

        expect(
          logs.some((l) =>
            l.includes(
              "self-event suppressed by author stamp: actor=root instance=staging-instance"
            )
          )
        ).toBe(true);
        expect(fake("root").calls).toHaveLength(0);
      });

      it("delivers cross-instance same-actor same-bot events", async () => {
        const { mesh, tick, fake } = setup();
        mesh.subscribeEventSource("github:dummy-org", "root", "root");

        deliverCanonicalEvent(
          mesh,
          "github:dummy-org/dummy-repo/issues/123",
          "cross-instance test",
          {
            stampedAuthor: { actorId: "root", instanceId: "prod-instance" },
            instanceId: "staging-instance",
            payload: payload("issue_comment.created"),
          }
        );
        await tick();

        expect(fake("root").calls).toHaveLength(1);
        expect(fake("root").calls[0]?.prompt).toContain("Work from your inbox");
      });

      it("suppresses only matching destination in fanned multi-destination", async () => {
        const { mesh, tick, fake, logs } = setup();
        // biome-ignore lint/suspicious/noExplicitAny: test helper mock
        (mesh as any).eventSourceOwners.activeForResource = () => [
          {
            resource: "github:dummy-org",
            actorId: "root",
            subscribedBy: "root",
            subscribedAt: "2026-01-01T00:00:00Z",
          },
          {
            resource: "github:dummy-org",
            actorId: "t1",
            subscribedBy: "root",
            subscribedAt: "2026-01-01T00:00:00Z",
          },
        ];

        mesh.spawn({ charter: "t1-worker", parentId: "root" });

        deliverCanonicalEvent(mesh, "github:dummy-org/dummy-repo/issues/123", "fanned test", {
          stampedAuthor: { actorId: "t1", instanceId: "staging-instance" },
          instanceId: "staging-instance",
          payload: payload("issue_comment.created"),
        });
        await tick();

        expect(fake("root").calls).toHaveLength(1);
        expect(fake("root").calls[0]?.prompt).toContain("Work from your inbox");
        expect(
          logs.some((l) =>
            l.includes("self-event suppressed by author stamp: actor=t1 instance=staging-instance")
          )
        ).toBe(true);
        expect(fake("t1").calls).toHaveLength(0);
      });

      it("delivers when stamp identity is missing or unverifiable", async () => {
        const { mesh, tick, fake } = setup();
        mesh.subscribeEventSource("github:dummy-org", "root", "root");

        deliverCanonicalEvent(
          mesh,
          "github:dummy-org/dummy-repo/issues/123",
          "fail-open missing stamp",
          {
            stampedAuthor: null,
            instanceId: "staging-instance",
            payload: payload("issue_comment.created"),
          }
        );
        await tick();

        expect(fake("root").calls).toHaveLength(1);
        expect(fake("root").calls[0]?.prompt).toContain("Work from your inbox");
      });
    });

    // ISSUE_NUM made tracker writes stamped per-actor. That moves every peer
    // reply onto the stamped path — which means the stamp is now the sole thing
    // standing between "you woke on a colleague's answer" and silence. This
    // exercises the whole chain end to end (real stamping write tool → the
    // webhook's own resolveStampedAuthor → the mesh's delivery decision) rather
    // than hand-writing a stamp, so a change to any link fails here. The pair of
    // assertions is the point: suppression must be *author-scoped*. Widening it
    // to "unstamped or same-instance" would fix ISSUE_NUM's echo by making the mesh
    // deaf, and only the first assertion would catch that.
    describe("ISSUE_NUM peer replies still wake, through the stamped write path", () => {
      async function postAs(
        selfId: string,
        instanceId: string,
        repo: string,
        issueNumber: number,
        body: string
      ): Promise<string> {
        let posted: string | undefined;
        const issueClient = {
          postComment: async (_repo: string, _n: number, text: string) => {
            posted = text;
          },
        } as unknown as IssueClient;
        const server = createTrackerMcpServer(selfId, issueClient, { instanceId });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await server.connect(serverTransport);
        const client = new Client({ name: "test", version: "0.0.0" });
        await client.connect(clientTransport);
        await client.callTool({ name: "post_comment", arguments: { repo, issueNumber, body } });
        if (posted === undefined) throw new Error("post_comment did not reach the issue client");
        return posted;
      }

      it("wakes the peer and not the author", async () => {
        const repo = "dummy-org/dummy-repo";
        const issueNumber = 1334;
        const instanceId = "staging-instance";
        const { mesh, tick, fake, logs } = setup();
        // biome-ignore lint/suspicious/noExplicitAny: test helper mock
        (mesh as any).eventSourceOwners.activeForResource = () =>
          ["root", "t1"].map((actorId) => ({
            resource: "github:dummy-org",
            actorId,
            subscribedBy: "root",
            subscribedAt: "2026-01-01T00:00:00Z",
          }));
        mesh.spawn({ charter: "t1-worker", parentId: "root" });

        // t1 answers root on the issue, through the tool ISSUE_NUM forces it onto.
        const body = await postAs("t1", instanceId, repo, issueNumber, "Answering your question.");
        expect(body).toContain("Answering your question.");

        // The webhook comes back through the bot account, exactly as GitHub sends it.
        const stampedAuthor = resolveStampedAuthor({
          event: "issue_comment",
          action: "created",
          payload: { comment: { body } },
          sender: "dummy-repobot",
          botLogin: "dummy-repobot",
          repoFullName: repo,
          number: issueNumber,
        });
        expect(stampedAuthor).toEqual({ actorId: "t1", instanceId });

        deliverCanonicalEvent(mesh, `github:${repo}/issues/${issueNumber}`, "peer reply", {
          stampedAuthor,
          instanceId,
          payload: payload("issue_comment.created"),
        });
        await tick();

        // The peer wakes: this is the behavior ISSUE_NUM's fix must not cost us.
        expect(fake("root").calls).toHaveLength(1);
        expect(fake("root").calls[0]?.prompt).toContain("Work from your inbox");
        // The author does not: this is ISSUE_NUM itself.
        expect(fake("t1").calls).toHaveLength(0);
        expect(
          logs.some((l) =>
            l.includes(`self-event suppressed by author stamp: actor=t1 instance=${instanceId}`)
          )
        ).toBe(true);
      });
    });

    describe("ISSUE_NUM system:* mesh-wide suppression", () => {
      it("withholds a verified system:* stamped event from every destination, including non-authors", async () => {
        const { mesh, tick, fake, logs } = setup();
        // biome-ignore lint/suspicious/noExplicitAny: test helper mock
        (mesh as any).eventSourceOwners.activeForResource = () => [
          {
            resource: "github:dummy-org",
            actorId: "root",
            subscribedBy: "root",
            subscribedAt: "2026-01-01T00:00:00Z",
          },
          {
            resource: "github:dummy-org",
            actorId: "t1",
            subscribedBy: "root",
            subscribedAt: "2026-01-01T00:00:00Z",
          },
        ];
        mesh.spawn({ charter: "t1-worker", parentId: "root" });

        deliverCanonicalEvent(
          mesh,
          "github:dummy-org/dummy-repo/issues/1048",
          "system comment echo",
          {
            stampedAuthor: { actorId: MESH_SYSTEM, instanceId: "staging-instance" },
            instanceId: "staging-instance",
            payload: payload("issue_comment.created"),
          }
        );
        await tick();

        // Neither "root" nor "t1" is the stamp's actorId, so an author-match
        // rule would have delivered to both — the system:* rule withholds
        // delivery from BOTH regardless.
        expect(fake("root").calls).toHaveLength(0);
        expect(fake("t1").calls).toHaveLength(0);
        expect(
          logs.some((l) =>
            l.includes(
              `system-event suppressed by author stamp: actor=${MESH_SYSTEM} instance=staging-instance`
            )
          )
        ).toBe(true);
      });

      it("delivers when stampedAuthor is null even for a would-be system-shaped wake", async () => {
        const { mesh, tick, fake } = setup();
        mesh.subscribeEventSource("github:dummy-org", "root", "root");

        deliverCanonicalEvent(
          mesh,
          "github:dummy-org/dummy-repo/issues/1048",
          "unverified stamp fails open",
          {
            stampedAuthor: null,
            instanceId: "staging-instance",
            payload: payload("issue_comment.created"),
          }
        );
        await tick();

        // A null stampedAuthor means verification failed (or there was no
        // stamp) upstream — the CRITICAL fail-open rule: only a VERIFIED
        // stamp may suppress, so this must still deliver.
        expect(fake("root").calls).toHaveLength(1);
        expect(fake("root").calls[0]?.prompt).toContain("Work from your inbox");
      });

      it("does not suppress on an instanceId mismatch", async () => {
        const { mesh, tick, fake } = setup();
        mesh.subscribeEventSource("github:dummy-org", "root", "root");

        deliverCanonicalEvent(
          mesh,
          "github:dummy-org/dummy-repo/issues/1048",
          "cross-instance system stamp",
          {
            stampedAuthor: { actorId: MESH_SYSTEM, instanceId: "prod-instance" },
            instanceId: "staging-instance",
            payload: payload("issue_comment.created"),
          }
        );
        await tick();

        expect(fake("root").calls).toHaveLength(1);
        expect(fake("root").calls[0]?.prompt).toContain("Work from your inbox");
      });
    });
  });

  // Direct subscriptions, the second row class 0038 introduces. Ownership is
  // one actor per source and governs delegation; a subscription is many actors
  // per source, exact-source-only, and governs nothing. These tests fix the
  // seam between them.
  describe("direct event source subscriptions", () => {
    const REPO_SOURCE = "github:dummy-org/dummy-repo";
    const ISSUE = "github:dummy-org/dummy-repo/issues/5";

    it("delivers to the owner and every live subscriber, once each", async () => {
      const { mesh, tick, fake } = setup();
      const owner = mesh.spawn({ charter: "owner", parentId: "root" });
      const watcherA = mesh.spawn({ charter: "watcher a", parentId: "root" });
      const watcherB = mesh.spawn({ charter: "watcher b", parentId: "root" });

      mesh.subscribeEventSource(ISSUE, owner, "root");
      mesh.addEventSourceSubscriber(ISSUE, watcherA, watcherA);
      mesh.addEventSourceSubscriber(ISSUE, watcherB, watcherB);

      deliverCanonicalEvent(mesh, ISSUE, "issue event", { payload: payload("issues.opened") });
      await tick();

      expect(fake(owner).calls).toHaveLength(1);
      expect(fake(watcherA).calls).toHaveLength(1);
      expect(fake(watcherB).calls).toHaveLength(1);
    });

    /**
     * Two actors mid-run on a provider that never finishes on its own, so a
     * delivery's effect on each in-flight run is observable through the abort
     * signal the provider was handed.
     */
    function setupTwoRunningActors(opts: { maxConcurrent?: number } = {}) {
      const inboxStore = createMemoryInboxStore();
      const events: MeshEventInput[] = [];
      const signals = new Map<string, AbortSignal | undefined>();
      const resolvers = new Map<string, (result: Partial<RunResult>) => void>();
      // A shared provider's `calls` array is one object for every actor, so
      // per-actor run counts are kept here, keyed by the actor's cwd.
      const runs = new Map<string, number>();
      // Each admission's responsive flag as the scheduler saw it, per actor, so
      // a follow-up run can be shown to have kept the delivery's priority.
      const admissions = new Map<string, boolean[]>();
      const provider = new FakeProvider((opts) => {
        const actorId = opts.cwd.slice("/tmp/".length);
        runs.set(actorId, (runs.get(actorId) ?? 0) + 1);
        if (signals.has(actorId)) {
          return { success: true, exitCode: 0, output: "follow-up handled" };
        }
        signals.set(actorId, opts.signal);
        return new Promise<Partial<RunResult>>((resolve) => {
          resolvers.set(actorId, resolve);
        });
      });
      const harness = setup({
        inboxStore,
        events: (event) => events.push(event),
        sharedProvider: provider,
        maxConcurrent: opts.maxConcurrent,
        onQueued: (actorId, ctx) => {
          admissions.set(actorId, [...(admissions.get(actorId) ?? []), ctx.responsive]);
        },
      });
      const startRun = async (actorId: string) => {
        inboxStore.append([{ actorId, source: "mesh:root", payload: payload("mesh.message") }]);
        harness.mesh.dispatch(actorId);
        await harness.tick();
        expect(runs.get(actorId)).toBe(1);
        expect(signals.get(actorId)?.aborted).toBe(false);
      };
      const preemptions = () =>
        events.filter((event) => event.kind === "run_preempted").map((event) => event.actorId);
      const unhandledResponsive = (actorId: string) =>
        inboxStore.entries.filter(
          (entry) =>
            entry.actorId === actorId &&
            entry.handledAt === null &&
            entry.payload.priority === "responsive"
        );
      return {
        ...harness,
        inboxStore,
        signals,
        resolvers,
        runs,
        admissions,
        startRun,
        preemptions,
        unhandledResponsive,
      };
    }

    const responsiveIssueEvent = {
      sourceType: "timer",
      rawResource: ISSUE,
      rawPayload: payload("issues.opened"),
      priority: "responsive",
      eventSummary: "responsive issue event",
    } as const;

    // One delivery path to characterize: the transitional second entry point
    // this suite used to run these three cases twice through is gone (#393),
    // so production's own entry is what they fix — called directly below
    // rather than through an alias, so each case names the door it enters.

    describe("responsive fan-out via deliverExternalEvent", () => {
      it("preempts only the owner's active run; the subscriber gets a durable responsive wake", async () => {
        const t = setupTwoRunningActors();
        const owner = t.mesh.spawn({ charter: "owner", parentId: "root" });
        const watcher = t.mesh.spawn({ charter: "watcher", parentId: "root" });
        t.mesh.subscribeEventSource(ISSUE, owner, "root");
        t.mesh.addEventSourceSubscriber(ISSUE, watcher, watcher);
        await t.startRun(owner);
        await t.startRun(watcher);

        const delivery = await t.mesh.deliverExternalEvent(responsiveIssueEvent);
        await vi.advanceTimersByTimeAsync(0); // flush the after-commit append wake

        // Each copy carries the role it was routed under; the append seam, not
        // the delivery call, turns that into preempt versus join (#632).
        expect(
          delivery.entries.map((entry) => [entry.actorId, entry.payload.deliveryRole])
        ).toEqual([
          [owner, "owner"],
          [watcher, "subscriber"],
        ]);

        // The owner's run is replaced exactly once; the subscriber's is not.
        expect(t.signals.get(owner)?.aborted).toBe(true);
        expect(t.signals.get(owner)?.reason).toBe("interrupt:responsive-notification");
        expect(t.signals.get(watcher)?.aborted).toBe(false);
        expect(t.preemptions()).toEqual([owner]);

        // Append-before-notify held for both: each has its own durable copy.
        expect(t.unhandledResponsive(owner)).toHaveLength(1);
        expect(t.unhandledResponsive(watcher)).toHaveLength(1);

        // The owner's replacement run sees its entry.
        t.resolvers.get(owner)?.({
          success: false,
          exitCode: 143,
          cancelled: true,
          interrupted: true,
          output: "[Task interrupted by responsive-notification]",
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(t.runs.get(owner)).toBe(2);

        // The subscriber's run finishes on its own; the responsive entry then
        // earns a follow-up run rather than having been lost with an abort.
        expect(t.runs.get(watcher)).toBe(1);
        t.resolvers.get(watcher)?.({ success: true, exitCode: 0, output: "finished normally" });
        await vi.advanceTimersByTimeAsync(0);
        expect(t.runs.get(watcher)).toBe(2);
        // The follow-up was admitted as responsive work: not preempting is a
        // narrower change than downgrading the subscriber's copy to normal.
        expect(t.admissions.get(watcher)).toEqual([false, true]);
      });

      it("preempts nobody when routing finds only subscribers", async () => {
        const t = setupTwoRunningActors();
        const watcherA = t.mesh.spawn({ charter: "watcher a", parentId: "root" });
        const watcherB = t.mesh.spawn({ charter: "watcher b", parentId: "root" });
        t.mesh.addEventSourceSubscriber(ISSUE, watcherA, watcherA);
        t.mesh.addEventSourceSubscriber(ISSUE, watcherB, watcherB);
        await t.startRun(watcherA);
        await t.startRun(watcherB);

        const delivery = await t.mesh.deliverExternalEvent(responsiveIssueEvent);
        await vi.advanceTimersByTimeAsync(0); // flush the after-commit append wake

        expect(delivery.entries.map((entry) => entry.payload.deliveryRole)).toEqual([
          "subscriber",
          "subscriber",
        ]);
        expect(t.signals.get(watcherA)?.aborted).toBe(false);
        expect(t.signals.get(watcherB)?.aborted).toBe(false);
        expect(t.preemptions()).toEqual([]);
        expect(t.unhandledResponsive(watcherA)).toHaveLength(1);
        expect(t.unhandledResponsive(watcherB)).toHaveLength(1);
      });

      it("coalesces one turn's mixed roles for an actor to the preempting wake, in either order", async () => {
        // Fan-out destinations are deduplicated per event, so a mixed debt
        // needs two appends before the drain: a subscriber copy plus any
        // owner or unannotated row in the same turn (#632).
        const t = setupTwoRunningActors();
        const subscriberFirst = t.mesh.spawn({ charter: "subscriber first", parentId: "root" });
        const ownerFirst = t.mesh.spawn({ charter: "owner first", parentId: "root" });
        await t.startRun(subscriberFirst);
        await t.startRun(ownerFirst);
        const copy = (actorId: string, deliveryRole?: "owner" | "subscriber") =>
          t.inboxStore.append([
            {
              actorId,
              source: ISSUE,
              payload: { ...payload("issues.opened"), priority: "responsive", deliveryRole },
            },
          ]);

        copy(subscriberFirst, "subscriber");
        copy(subscriberFirst, "owner");
        copy(ownerFirst);
        copy(ownerFirst, "subscriber");
        await vi.advanceTimersByTimeAsync(0);

        expect(t.signals.get(subscriberFirst)?.aborted).toBe(true);
        expect(t.signals.get(ownerFirst)?.aborted).toBe(true);
        expect(t.preemptions()).toEqual([subscriberFirst, ownerFirst]);
      });

      it("still quick-starts an idle subscriber as responsive work", async () => {
        const t = setupTwoRunningActors();
        const owner = t.mesh.spawn({ charter: "owner", parentId: "root" });
        const watcher = t.mesh.spawn({ charter: "watcher", parentId: "root" });
        t.mesh.subscribeEventSource(ISSUE, owner, "root");
        t.mesh.addEventSourceSubscriber(ISSUE, watcher, watcher);
        await t.startRun(owner);

        await t.mesh.deliverExternalEvent(responsiveIssueEvent);
        // Responsive admission bypasses the ordinary debounce window.
        await vi.advanceTimersByTimeAsync(0);

        expect(t.runs.get(watcher)).toBe(1);
        expect(t.preemptions()).toEqual([owner]);
      });

      it("persists a landed directive as the owner's copy and preempts its target", async () => {
        // A directive makes its live target the sole owner and excludes
        // subscribers, so it is the owner role rather than a third one (#632).
        const t = setupTwoRunningActors();
        const owner = t.mesh.spawn({ charter: "owner", parentId: "root" });
        const watcher = t.mesh.spawn({ charter: "watcher", parentId: "root" });
        const target = t.mesh.spawn({ charter: "target", parentId: "root" });
        t.mesh.subscribeEventSource(ISSUE, owner, "root");
        t.mesh.addEventSourceSubscriber(ISSUE, watcher, watcher);
        await t.startRun(target);

        const delivery = await t.mesh.deliverExternalEvent({
          ...responsiveIssueEvent,
          directedTarget: target,
        });
        await vi.advanceTimersByTimeAsync(0);

        expect(
          delivery.entries.map((entry) => [entry.actorId, entry.payload.deliveryRole])
        ).toEqual([[target, "owner"]]);
        expect(t.signals.get(target)?.aborted).toBe(true);
        expect(t.preemptions()).toEqual([target]);
      });

      it("routes by the role it computed, not one the raw event payload claims", async () => {
        // The timer normalizer spreads `rawPayload`, so a `deliveryRole`
        // inside it reaches the fan-out. Routing's answer must replace it in
        // both directions before the seam reads it (#632).
        const t = setupTwoRunningActors();
        const owner = t.mesh.spawn({ charter: "owner", parentId: "root" });
        const watcher = t.mesh.spawn({ charter: "watcher", parentId: "root" });
        t.mesh.subscribeEventSource(ISSUE, owner, "root");
        t.mesh.addEventSourceSubscriber(ISSUE, watcher, watcher);
        await t.startRun(owner);
        await t.startRun(watcher);

        for (const claimed of ["subscriber", "owner"] as const) {
          await t.mesh.deliverExternalEvent({
            ...responsiveIssueEvent,
            rawPayload: { ...responsiveIssueEvent.rawPayload, deliveryRole: claimed },
          });
        }
        await vi.advanceTimersByTimeAsync(0);

        const roles = (actorId: string) =>
          t.unhandledResponsive(actorId).map((entry) => entry.payload.deliveryRole);
        expect(roles(owner)).toEqual(["owner", "owner"]);
        expect(roles(watcher)).toEqual(["subscriber", "subscriber"]);
        // A claimed "subscriber" cannot turn the owner's wake into a join, and
        // a claimed "owner" cannot make the subscriber's copy preempt.
        expect(t.signals.get(owner)?.aborted).toBe(true);
        expect(t.signals.get(watcher)?.aborted).toBe(false);
        expect(t.preemptions()).toEqual([owner]);
      });

      it("treats an unstated timer priority as normal on the row and in the wake alike", async () => {
        // The persisted copy and the nudge that carries it must agree about
        // the same event. An unstated priority once persisted as responsive
        // while waking as normal (#477); now neither side is responsive.
        const t = setupTwoRunningActors();
        const owner = t.mesh.spawn({ charter: "owner", parentId: "root" });
        const watcher = t.mesh.spawn({ charter: "watcher", parentId: "root" });
        t.mesh.subscribeEventSource(ISSUE, owner, "root");
        t.mesh.addEventSourceSubscriber(ISSUE, watcher, watcher);
        await t.startRun(owner);
        await t.startRun(watcher);

        const { priority: _unstated, ...unstatedIssueEvent } = responsiveIssueEvent;
        const delivery = await t.mesh.deliverExternalEvent(unstatedIssueEvent);

        // Persisted as ordinary work for every recipient.
        expect(delivery.entries).toHaveLength(2);
        for (const entry of delivery.entries) {
          expect(entry.payload.priority).toBeUndefined();
        }
        expect(t.unhandledResponsive(owner)).toHaveLength(0);
        expect(t.unhandledResponsive(watcher)).toHaveLength(0);

        // Woken as ordinary work: the owner's active run is not replaced.
        expect(t.signals.get(owner)?.aborted).toBe(false);
        expect(t.signals.get(watcher)?.aborted).toBe(false);
        expect(t.preemptions()).toEqual([]);

        // The follow-up run each recipient earns is admitted as normal work,
        // as the durable row says it should be.
        t.resolvers.get(owner)?.({ success: true, exitCode: 0, output: "finished normally" });
        t.resolvers.get(watcher)?.({ success: true, exitCode: 0, output: "finished normally" });
        await vi.advanceTimersByTimeAsync(0);
        expect(t.runs.get(owner)).toBe(2);
        expect(t.runs.get(watcher)).toBe(2);
        expect(t.admissions.get(owner)).toEqual([false, false]);
        expect(t.admissions.get(watcher)).toEqual([false, false]);
      });
    });

    // A previously stored Room entry notice is responsive work that joins the run in flight
    // rather than replacing it (#829). These go through ordinary dispatch, so
    // the stored row, not an after-commit hint, carries the policy.
    describe("Room entry notices join the active run (#829)", () => {
      const roomEntryNotice = () => ({
        type: "room.human_entry",
        version: 1,
        priority: "responsive" as const,
        interruption: "join" as const,
        episodeId: "episode-1",
        principalId: "human-1",
      });

      it("reaches a running actor without an abort, then earns one responsive follow-up", async () => {
        const t = setupTwoRunningActors();
        const participant = t.mesh.spawn({ charter: "participant", parentId: "root" });
        await t.startRun(participant);

        t.inboxStore.append([
          { actorId: participant, source: "room:entry", payload: roomEntryNotice() },
        ]);
        t.mesh.dispatch(participant);
        await vi.advanceTimersByTimeAsync(0);

        expect(t.signals.get(participant)?.aborted).toBe(false);
        expect(t.preemptions()).toEqual([]);
        expect(t.runs.get(participant)).toBe(1);
        expect(t.unhandledResponsive(participant)).toHaveLength(1);

        // Unrelated ordinary traffic re-reads the stored row; it still joins.
        t.inboxStore.append([
          { actorId: participant, source: "mesh:root", payload: payload("mesh.message") },
        ]);
        t.mesh.dispatch(participant);
        await vi.advanceTimersByTimeAsync(0);
        expect(t.signals.get(participant)?.aborted).toBe(false);
        expect(t.preemptions()).toEqual([]);

        t.resolvers.get(participant)?.({ success: true, exitCode: 0, output: "finished" });
        await vi.advanceTimersByTimeAsync(0);
        expect(t.runs.get(participant)).toBe(2);
        expect(t.admissions.get(participant)).toEqual([false, true]);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(t.runs.get(participant)).toBe(2);
      });

      it("promotes a queued run without preempting or adding a follow-up", async () => {
        const t = setupTwoRunningActors({ maxConcurrent: 1 });
        const busy = t.mesh.spawn({ charter: "busy", parentId: "root" });
        const participant = t.mesh.spawn({ charter: "participant", parentId: "root" });
        await t.startRun(busy);

        t.inboxStore.append([
          { actorId: participant, source: "mesh:root", payload: payload("mesh.message") },
        ]);
        t.mesh.dispatch(participant);
        await t.tick();
        expect(t.mesh.activeRunState(participant)).toEqual({
          actorId: participant,
          phase: "queued",
        });
        expect(t.runs.get(participant)).toBeUndefined();

        t.inboxStore.append([
          { actorId: participant, source: "room:entry", payload: roomEntryNotice() },
        ]);
        t.mesh.dispatch(participant);
        await vi.advanceTimersByTimeAsync(0);

        // Promoted out of the normal queue alongside the busy run.
        expect(t.runs.get(participant)).toBe(1);
        expect(t.signals.get(busy)?.aborted).toBe(false);
        expect(t.preemptions()).toEqual([]);

        // The notice joined the admitted opportunity: no second run for it.
        t.resolvers.get(participant)?.({ success: true, exitCode: 0, output: "finished" });
        t.resolvers.get(busy)?.({ success: true, exitCode: 0, output: "finished" });
        await vi.advanceTimersByTimeAsync(10_000);
        expect(t.runs.get(participant)).toBe(1);
        expect(t.runs.get(busy)).toBe(1);
      });
    });

    it("does not double-deliver to an actor that both owns and subscribes", async () => {
      const { mesh, tick, fake } = setup();
      const owner = mesh.spawn({ charter: "owner", parentId: "root" });

      mesh.subscribeEventSource(ISSUE, owner, "root");
      mesh.addEventSourceSubscriber(ISSUE, owner, owner);

      deliverCanonicalEvent(mesh, ISSUE, "issue event", { payload: payload("issues.opened") });
      await tick();

      expect(fake(owner).calls).toHaveLength(1);
    });

    it("delivers to a subscriber even when nobody owns the source", async () => {
      // An owner is not a precondition for a subscriber: the zero-destination
      // drop must count subscribers before it decides the event is uncovered.
      const { mesh, tick, fake } = setup();
      const watcher = mesh.spawn({ charter: "watcher", parentId: "root" });
      mesh.addEventSourceSubscriber(ISSUE, watcher, watcher);

      deliverCanonicalEvent(mesh, ISSUE, "issue event", { payload: payload("issues.opened") });
      await tick();

      expect(fake(watcher).calls).toHaveLength(1);
    });

    it("is exact-source only — it neither bubbles up nor reaches down", async () => {
      const { mesh, tick, fake } = setup();
      const upward = mesh.spawn({ charter: "subscribed to the issue", parentId: "root" });
      const downward = mesh.spawn({ charter: "subscribed to the repo", parentId: "root" });
      mesh.subscribeEventSource(REPO_SOURCE, "root", "root");
      mesh.addEventSourceSubscriber(ISSUE, upward, upward);
      mesh.addEventSourceSubscriber(REPO_SOURCE, downward, downward);

      // A repo-level event: the issue subscriber must not hear it (no reaching
      // down), the repo subscriber must (exact match).
      deliverCanonicalEvent(mesh, REPO_SOURCE, "repo event", { payload: payload("push") });
      await tick();
      expect(fake(upward).calls).toHaveLength(0);
      expect(fake(downward).calls).toHaveLength(1);

      // An issue-level event: the repo subscriber must not hear it. Ownership
      // bubbles; a subscription is a claim on one source and only that source.
      deliverCanonicalEvent(mesh, ISSUE, "issue event", { payload: payload("issues.opened") });
      await tick();
      expect(fake(upward).calls).toHaveLength(1);
      expect(fake(downward).calls).toHaveLength(1);
    });

    it("skips a subscriber that is not live", async () => {
      const { mesh, tick, fake } = setup();
      const owner = mesh.spawn({ charter: "owner", parentId: "root" });
      const watcher = mesh.spawn({ charter: "watcher", parentId: "root" });
      mesh.subscribeEventSource(ISSUE, owner, "root");
      mesh.addEventSourceSubscriber(ISSUE, watcher, watcher);
      expect(() => mesh.retire(watcher)).toThrow(RetirementBlockedError);
      mesh.removeEventSourceSubscriber(ISSUE, watcher);
      mesh.retire(watcher);

      deliverCanonicalEvent(mesh, ISSUE, "issue event", { payload: payload("issues.opened") });
      await tick();

      expect(fake(owner).calls).toHaveLength(1);
      expect(fake(watcher).calls).toHaveLength(0);
    });

    it("leaves a directed delivery directed", async () => {
      // `mesh:deliver` addresses one actor on purpose. Fanning it out to the
      // source's subscribers would turn every targeted hand-off into a broadcast.
      const { mesh, tick, fake } = setup();
      const target = mesh.spawn({ charter: "directed target", parentId: "root" });
      const watcher = mesh.spawn({ charter: "watcher", parentId: "root" });
      mesh.addEventSourceSubscriber(ISSUE, watcher, watcher);

      deliverCanonicalEvent(mesh, ISSUE, "issue event", {
        directedTarget: target,
        payload: payload("issues.opened"),
      });
      await tick();

      expect(fake(target).calls).toHaveLength(1);
      expect(fake(watcher).calls).toHaveLength(0);
    });

    it("still wakes a subscriber when the directive names a target that is not live", async () => {
      // The exemption above belongs to a directive that *landed*, not to the
      // presence of `directedTarget`. An ignored directive falls back to the
      // ownership ladder, and a standing interest in this source's events is
      // not defeated by someone else's failed hand-off.
      const { mesh, tick, fake, logs } = setup();
      const owner = mesh.spawn({ charter: "owner", parentId: "root" });
      const watcher = mesh.spawn({ charter: "watcher", parentId: "root" });
      mesh.subscribeEventSource(ISSUE, owner, "root");
      mesh.addEventSourceSubscriber(ISSUE, watcher, watcher);

      deliverCanonicalEvent(mesh, ISSUE, "issue event", {
        directedTarget: "not-live",
        payload: payload("issues.opened"),
      });
      await tick();

      expect(logs).toContain("mesh:deliver target not live: not-live — directive ignored");
      expect(fake(owner).calls).toHaveLength(1);
      expect(fake(watcher).calls).toHaveLength(1);
    });

    it("does not make a subscriber the effective owner", () => {
      // The hazard this pins: `effectiveOwnerOf` reads the head of the ownership
      // resolution, and delegate/reclaim are gated on it. A subscriber leaking
      // into that result would let anyone who subscribed to a source hand it
      // away or take it back.
      const { mesh } = setup();
      const owner = mesh.spawn({ charter: "owner", parentId: "root" });
      const watcher = mesh.spawn({ charter: "watcher", parentId: "root" });
      const outsider = mesh.spawn({ charter: "outsider", parentId: "root" });

      mesh.subscribeEventSource(ISSUE, owner, "root");
      mesh.addEventSourceSubscriber(ISSUE, watcher, watcher);

      expect(() => mesh.delegateEventSource(ISSUE, outsider, watcher)).toThrow(
        /current effective owner/
      );
      expect(() => mesh.reclaimEventSource(ISSUE, watcher)).toThrow();
      // And the owner is unaffected by the subscription sitting alongside it.
      expect(() => mesh.delegateEventSource(ISSUE, outsider, owner)).not.toThrow();
    });

    it("records an audit event for each add and removal", () => {
      const events: MeshEventInput[] = [];
      const { mesh } = setup({ events: (e: MeshEventInput) => events.push(e) });
      const watcher = mesh.spawn({ charter: "watcher", parentId: "root" });

      mesh.addEventSourceSubscriber(ISSUE, watcher, "root");
      mesh.removeEventSourceSubscriber(ISSUE, watcher);

      expect(events.filter((e) => e.kind.startsWith("event_source_subscriber_"))).toEqual([
        expect.objectContaining({
          kind: "event_source_subscriber_added",
          actorId: watcher,
          detail: ISSUE,
          payload: JSON.stringify({ subscribedBy: "root" }),
        }),
        expect.objectContaining({
          kind: "event_source_subscriber_removed",
          actorId: watcher,
          detail: ISSUE,
          payload: JSON.stringify({ removedBy: watcher }),
        }),
      ]);
    });

    // The parent-side exit for a direct subscription (#540): whoever can retire
    // the holder can also drop what blocks that retirement, and the audit row
    // names them rather than the holder.
    it("lets an ancestor remove a descendant's subscription, naming the remover in the audit event", () => {
      const events: MeshEventInput[] = [];
      const { mesh } = setup({ events: (e: MeshEventInput) => events.push(e) });
      const parent = mesh.spawn({ charter: "parent", parentId: "root" });
      const child = mesh.spawn({ charter: "child", parentId: parent });
      mesh.addEventSourceSubscriber(ISSUE, child, child);

      mesh.removeEventSourceSubscriber(ISSUE, child, "root");

      expect(mesh.listEventSourceSubscriptions()).toEqual([]);
      expect(events.filter((e) => e.kind === "event_source_subscriber_removed")).toEqual([
        expect.objectContaining({
          actorId: child,
          detail: ISSUE,
          payload: JSON.stringify({ removedBy: "root" }),
        }),
      ]);
    });

    it("refuses to let a non-ancestor remove another actor's subscription", () => {
      const { mesh } = setup();
      const watcher = mesh.spawn({ charter: "watcher", parentId: "root" });
      const peer = mesh.spawn({ charter: "peer", parentId: "root" });
      const child = mesh.spawn({ charter: "child", parentId: watcher });
      mesh.addEventSourceSubscriber(ISSUE, watcher, watcher);

      // A sibling has no authority over the holder…
      expect(() => mesh.removeEventSourceSubscriber(ISSUE, watcher, peer)).toThrow(
        /may only unsubscribe itself or its descendants/
      );
      // …and neither does the holder's own child: authority runs down the tree only.
      expect(() => mesh.removeEventSourceSubscriber(ISSUE, watcher, child)).toThrow(
        /may only unsubscribe itself or its descendants/
      );
      expect(mesh.listEventSourceSubscriptions().map((s) => s.actorId)).toEqual([watcher]);
    });

    it("stops delivering once the subscription is removed", async () => {
      const { mesh, tick, fake } = setup();
      const watcher = mesh.spawn({ charter: "watcher", parentId: "root" });
      mesh.addEventSourceSubscriber(ISSUE, watcher, watcher);
      mesh.removeEventSourceSubscriber(ISSUE, watcher);
      expect(mesh.listEventSourceSubscriptions()).toEqual([]);

      deliverCanonicalEvent(mesh, ISSUE, "issue event", { payload: payload("issues.opened") });
      await tick();
      expect(fake(watcher).calls).toHaveLength(0);
    });

    it("refuses to subscribe an unknown thread", () => {
      const { mesh } = setup();
      expect(() => mesh.addEventSourceSubscriber(ISSUE, "ghost", "root")).toThrow(
        /cannot subscribe unknown thread/
      );
    });

    it("refuses retirement while subscriptions remain, and retires once removed (#540)", () => {
      const { mesh } = setup();
      const actorId = mesh.spawn({ charter: "worker", parentId: "root" });
      mesh.subscribeEventSource(REPO_SOURCE, actorId, "root");
      mesh.addEventSourceSubscriber(ISSUE, actorId, actorId);

      expect(() => mesh.retire(actorId)).toThrow(RetirementBlockedError);

      mesh.unsubscribeEventSource(REPO_SOURCE, actorId, "2026-01-01T00:00:00Z");
      mesh.removeEventSourceSubscriber(ISSUE, actorId);

      expect(() => mesh.retire(actorId)).not.toThrow();

      expect(mesh.listSubscriptions().find((s) => s.actorId === actorId)?.unsubscribedAt).toBe(
        "2026-01-01T00:00:00Z"
      );
      expect(mesh.listEventSourceSubscriptions()).toEqual([]);
    });

    describe("configured scope", () => {
      it("refuses a subscription outside every configured event source", () => {
        const { mesh } = setup({ configuredEventSources: [REPO_SOURCE] });
        const watcher = mesh.spawn({ charter: "watcher", parentId: "root" });

        expect(() =>
          mesh.addEventSourceSubscriber("github:other-org/elsewhere", watcher, watcher)
        ).toThrow(/not anchored in a configured event source/);
        // The strict ancestor is refused too: config narrows this instance, and
        // subscribing to the whole org would widen it straight back out.
        expect(() => mesh.addEventSourceSubscriber("github:dummy-org", watcher, watcher)).toThrow(
          /not anchored in a configured event source/
        );
        expect(mesh.listEventSourceSubscriptions()).toEqual([]);
      });

      it("accepts the configured source itself and anything under it", () => {
        const { mesh } = setup({ configuredEventSources: [REPO_SOURCE] });
        const watcher = mesh.spawn({ charter: "watcher", parentId: "root" });

        mesh.addEventSourceSubscriber(REPO_SOURCE, watcher, watcher);
        mesh.addEventSourceSubscriber(ISSUE, watcher, watcher);
        expect(
          mesh
            .listEventSourceSubscriptions()
            .map((s) => s.resource)
            .sort()
        ).toEqual([ISSUE, REPO_SOURCE].sort());
      });
    });
  });

  describe("Scheduled messages", () => {
    it("rejects immediate self-sends and invalid delivery windows", () => {
      const { mesh } = setup();
      const t1 = mesh.spawn({ charter: "t1", parentId: "root" });
      const t2 = mesh.spawn({ charter: "t2", parentId: "root" });

      expect(() => mesh.sendMessage(t1, "hello", t1)).toThrow(/Immediate self-sends/);
      expect(() =>
        mesh.sendMessage(t1, "hello", t1, undefined, new Date(Date.now() + 30_000).toISOString())
      ).toThrow(/minimum 60s delay/);
      expect(() =>
        mesh.sendMessage(t1, "hello", t2, undefined, new Date(Date.now() - 1).toISOString())
      ).toThrow(/must be in the future/);
      expect(() =>
        mesh.sendMessage(
          t1,
          "hello",
          t2,
          undefined,
          new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
        )
      ).toThrow(/beyond max horizon/);
    });

    it("enforces the recipient cap from the authoritative host queue", () => {
      const { mesh, scheduledMessages } = setup();
      const recipient = mesh.spawn({ charter: "recipient", parentId: "root" });
      const sender = mesh.spawn({ charter: "sender", parentId: "root" });
      const deliverAt = new Date(Date.now() + 100_000).toISOString();

      for (let i = 0; i < 10; i++) {
        mesh.sendMessage(recipient, `msg ${i}`, sender, undefined, deliverAt);
      }

      expect(scheduledMessages.listForRecipient(recipient)).toHaveLength(10);
      expect(() => mesh.sendMessage(recipient, "11th msg", sender, undefined, deliverAt)).toThrow(
        /cap of 10 pending deliveries/
      );
    });

    it("places the complete message in the host queue and records acceptance once", () => {
      const chatRows: unknown[] = [];
      const events: MeshEventInput[] = [];
      const { mesh, scheduledMessages } = setup({
        recordChat: (row) => {
          chatRows.push(row);
          return row.id ?? "missing-id";
        },
        events: (event) => events.push(event),
      });
      const recipient = mesh.spawn({ charter: "recipient", parentId: "root" });
      const sender = mesh.spawn({ charter: "sender", parentId: "root" });
      const deliverAt = new Date(Date.now() + 100_000).toISOString();

      expect(
        mesh.sendMessage(
          recipient,
          "body with 'quotes' & newlines\nnext",
          sender,
          "session-1",
          deliverAt
        )
      ).toEqual({ delivered: true });

      expect(scheduledMessages.listForRecipient(recipient)).toEqual([
        expect.objectContaining({
          id: expect.any(String),
          toId: recipient,
          fromId: sender,
          body: "body with 'quotes' & newlines\nnext",
          deliverAt,
          sessionId: "session-1",
        }),
      ]);
      expect(chatRows).toHaveLength(1);
      expect(events.filter((event) => event.kind === "message_sent")).toHaveLength(1);
      expect(events.filter((event) => event.kind === "message_received")).toHaveLength(0);
    });

    it("replays a scheduled message with its send-time responsive stamp", () => {
      let selectedResponsive = true;
      let sender = "";
      const chat: Array<{ id?: string; responsive?: boolean; responsiveReason?: string }> = [];
      const inboxStore = createMemoryInboxStore();
      const { mesh, scheduledMessages } = setup({
        inboxStore,
        recordChat: (message) => {
          chat.push({
            id: message.id,
            responsive: message.responsive,
            responsiveReason: message.responsiveReason,
          });
          return message.id ?? "missing-id";
        },
      });
      const recipient = mesh.spawn({ charter: "recipient", parentId: "root" });
      sender = mesh.spawn({ charter: "sender", parentId: "root" });

      mesh.sendMessage(
        recipient,
        "frozen at send",
        sender,
        undefined,
        new Date(Date.now() + 100_000).toISOString(),
        {
          messageStamp: selectedResponsive
            ? { responsive: true, responsiveReason: "responsive obligation" }
            : { responsive: false },
        }
      );
      selectedResponsive = false;

      const scheduled = scheduledMessages.listForRecipient(recipient)[0];
      expect(scheduled).toMatchObject({
        responsive: true,
        responsiveReason: "responsive obligation",
      });
      if (!scheduled) throw new Error("expected scheduled message");
      mesh.deliverScheduledMessage(scheduled);

      expect(chat).toEqual([
        { id: scheduled.id, responsive: true, responsiveReason: "responsive obligation" },
        { id: scheduled.id, responsive: true, responsiveReason: "responsive obligation" },
      ]);
      expect(inboxStore.entries).toContainEqual(
        expect.objectContaining({
          id: scheduled.id,
          payload: expect.objectContaining({
            priority: "responsive",
            responsiveReason: "responsive obligation",
          }),
        })
      );
    });

    it("keeps a pre-#1104 pending human message responsive", () => {
      const chat: Array<{ id?: string; responsive?: boolean }> = [];
      const inboxStore = createMemoryInboxStore();
      const { mesh } = setup({
        inboxStore,
        recordChat: (message) => {
          chat.push({ id: message.id, responsive: message.responsive });
          return message.id ?? "missing-id";
        },
      });
      const recipient = mesh.spawn({ charter: "recipient", parentId: "root" });
      const legacy: ScheduledMessage = {
        id: "legacy-human-message",
        toId: recipient,
        fromId: TEST_USER_ID,
        body: "pending before the responsive stamp",
        deliverAt: new Date(Date.now() + 100_000).toISOString(),
      };

      mesh.deliverScheduledMessage(legacy);

      expect(chat).toEqual([{ id: legacy.id, responsive: true }]);
      expect(inboxStore.entries).toContainEqual(
        expect.objectContaining({
          id: legacy.id,
          payload: expect.objectContaining({ priority: "responsive" }),
        })
      );
    });

    it("does not write chat or audit state when the host rejects the job", () => {
      const scheduler = new FakeScheduledMessageScheduler();
      scheduler.scheduleMessageDeliveryImpl = () => {
        throw new Error("at rejected the job");
      };
      const recordChat = vi.fn(() => "unexpected");
      const events = vi.fn();
      const { mesh } = setup({ scheduledMessages: scheduler, recordChat, events });
      const recipient = mesh.spawn({ charter: "recipient", parentId: "root" });
      const sender = mesh.spawn({ charter: "sender", parentId: "root" });

      expect(() =>
        mesh.sendMessage(
          recipient,
          "scheduled message",
          sender,
          undefined,
          new Date(Date.now() + 100_000).toISOString()
        )
      ).toThrow(/at rejected the job/);
      expect(scheduler.listMessageDeliveries()).toEqual([]);
      expect(recordChat).not.toHaveBeenCalled();
      expect(
        events.mock.calls.some(
          ([event]) => event.kind === "message_sent" || event.kind === "message_received"
        )
      ).toBe(false);
    });

    it("removes the host job when the acceptance transaction fails", () => {
      const scheduler = new FakeScheduledMessageScheduler();
      const { mesh } = setup({
        scheduledMessages: scheduler,
        recordChat: (row) => row.id ?? "missing-id",
        events: () => {
          throw new Error("audit write failed");
        },
      });
      const recipient = mesh.spawn({ charter: "recipient", parentId: "root" });
      const sender = mesh.spawn({ charter: "sender", parentId: "root" });

      expect(() =>
        mesh.sendMessage(
          recipient,
          "scheduled message",
          sender,
          undefined,
          new Date(Date.now() + 100_000).toISOString()
        )
      ).toThrow(/audit write failed/);
      expect(scheduler.listMessageDeliveries()).toEqual([]);
    });

    it("#1005 retains and delivers a pre-import scheduled message addressed to root", () => {
      const inboxStore = createMemoryInboxStore();
      const { mesh, scheduledMessages } = setup({ rootId: "imported-uuid", inboxStore });
      const message = {
        id: "pre-import-message",
        toId: "root",
        fromId: "root",
        body: "keep",
        deliverAt: new Date(Date.now() + 100_000).toISOString(),
      };
      scheduledMessages.scheduleMessageDelivery(message);
      mesh.reconcilePendingDeliveries();
      expect(scheduledMessages.listMessageDeliveries()).toEqual([message]);
      mesh.deliverScheduledMessage(message);
      expect(inboxStore.entries).toContainEqual(
        expect.objectContaining({
          actorId: "imported-uuid",
          payload: expect.objectContaining({ messageId: message.id, fromId: "imported-uuid" }),
        })
      );
    });

    it("boot reconciliation keeps live recipients and removes jobs for inactive recipients", () => {
      const inboxStore = createMemoryInboxStore();
      const { mesh, scheduledMessages } = setup({ inboxStore });
      const recipient = mesh.spawn({ charter: "recipient", parentId: "root" });
      const sender = mesh.spawn({ charter: "sender", parentId: "root" });
      const deliverAt = new Date(Date.now() + 100_000).toISOString();
      scheduledMessages.scheduleMessageDelivery({
        id: "live-message",
        toId: recipient,
        fromId: sender,
        body: "keep",
        deliverAt,
      });
      scheduledMessages.scheduleMessageDelivery({
        id: "orphan-message",
        toId: "missing-recipient",
        fromId: sender,
        body: "drop",
        deliverAt,
      });

      mesh.reconcilePendingDeliveries();

      expect(scheduledMessages.listMessageDeliveries()).toEqual([
        expect.objectContaining({ id: "live-message" }),
      ]);
      expect(inboxStore.entries).toContainEqual(
        expect.objectContaining({
          actorId: sender,
          payload: expect.objectContaining({
            pendingMessageId: "orphan-message",
            note: expect.stringContaining("[scheduled message dropped]"),
          }),
        })
      );
    });

    describe("boot reconciliation across co-hosted instances sharing one at queue (#466)", () => {
      /**
       * A delivery time an hour ahead of the test clock, on a minute boundary as
       * `at` keeps it. The mesh accepts it as future, and its run minute cannot
       * have begun when the queue is re-read, so a missing job is unconfirmed
       * rather than excused as already run.
       */
      function futureDeliverAt() {
        return new Date(Math.ceil((Date.now() + 3_600_000) / 60_000) * 60_000).toISOString();
      }

      /** A per-user `at` queue every instance on the host reads and writes. */
      function sharedAtQueue() {
        const jobs: { id: string; script: string }[] = [
          {
            id: "legacy",
            // Written before message tags carried an instance: foreign to everyone.
            script: `# mc-message-delivery:bGVnYWN5\ncurl /wake-message -d 'payload=${Buffer.from(
              JSON.stringify({
                schemaVersion: 1,
                id: "legacy",
                toId: "nobody",
                fromId: "nobody",
                body: "legacy",
                deliverAt: futureDeliverAt(),
              })
            ).toString("base64url")}'\n`,
          },
        ];
        let next = 100;
        const at: AtIo = {
          schedule: (script) => {
            const id = String(next++);
            jobs.push({ id, script });
            return id;
          },
          list: () => jobs.map((job) => ({ ...job })),
          readJob: (id) => {
            const job = jobs.find((entry) => entry.id === id);
            return job ? { ...job } : null;
          },
          remove: (id) => {
            const index = jobs.findIndex((job) => job.id === id);
            if (index >= 0) jobs.splice(index, 1);
          },
        };
        return { at, jobs };
      }

      /** One instance: its own actor repository, crontab and OsScheduler over the shared queue. */
      function bootInstance(instanceId: string, at: AtIo) {
        let cronData = "";
        const cron: CrontabIo = {
          read: () => cronData,
          write: (data) => {
            cronData = data;
          },
        };
        const scheduler = new DefaultOsScheduler(new CrontabMutator(cron), at, {
          tokenFile: `${instanceId}/wake-token`,
          portFile: `${instanceId}/wake-port`,
          instanceId,
        });
        const inboxStore = createMemoryInboxStore();
        const { mesh } = setup({ scheduledMessages: scheduler, inboxStore });
        const recipient = mesh.spawn({ charter: "recipient", parentId: "root" });
        const sender = mesh.spawn({ charter: "sender", parentId: "root" });
        mesh.sendMessage(
          recipient,
          `scheduled on ${instanceId}`,
          sender,
          undefined,
          futureDeliverAt()
        );
        return { mesh, scheduler, inboxStore, recipient, sender };
      }

      it.each([
        ["prod then staging", ["prod", "staging"] as const],
        ["staging then prod", ["staging", "prod"] as const],
      ])("in boot order %s neither instance cancels the other's message or the legacy job", (_, order) => {
        const { at, jobs } = sharedAtQueue();
        const instances = {
          prod: bootInstance("/srv/rusa/prod", at),
          staging: bootInstance("/srv/rusa/staging", at),
        };
        const before = jobs.map((job) => ({ ...job }));
        expect(before.map((job) => job.id)).toEqual(["legacy", "100", "101"]);

        for (const name of order) instances[name].mesh.reconcilePendingDeliveries();

        expect(jobs).toEqual(before);
        for (const { scheduler, inboxStore, recipient } of Object.values(instances)) {
          expect(scheduler.listMessageDeliveries()).toEqual([
            expect.objectContaining({ toId: recipient }),
          ]);
          expect(inboxStore.entries).toEqual([]);
        }
      });

      it("returns no message id, and records no acceptance, when the at queue re-read does not show the job", () => {
        const { at, jobs } = sharedAtQueue();
        // `at` prints a job id, but the job never reaches the spool.
        const lossy: AtIo = { ...at, schedule: () => "200" };
        const cron: CrontabIo = { read: () => "", write: () => undefined };
        const scheduler = new DefaultOsScheduler(new CrontabMutator(cron), lossy, {
          tokenFile: "/srv/rusa/prod/wake-token",
          portFile: "/srv/rusa/prod/wake-port",
          instanceId: "/srv/rusa/prod",
        });
        const events: MeshEventInput[] = [];
        const chatRows = new Map<string, string>();
        const { mesh } = setup({
          scheduledMessages: scheduler,
          events: (event) => events.push(event),
          recordChat: (row) => {
            const id = row.id ?? "missing-id";
            chatRows.set(id, row.body);
            return id;
          },
        });
        const recipient = mesh.spawn({ charter: "recipient", parentId: "root" });
        const sender = mesh.spawn({ charter: "sender", parentId: "root" });
        events.length = 0;

        expect(() =>
          mesh.sendMessage(recipient, "lost in the spool", sender, undefined, futureDeliverAt())
        ).toThrow(AtEnqueueUnconfirmedError);

        expect(jobs.map((job) => job.id)).toEqual(["legacy"]);
        expect(events).toEqual([]);
        expect(chatRows.size).toBe(0);
        expect(scheduler.listMessageDeliveries()).toEqual([]);
      });

      it("bounds a scheduled send and its cancel by this instance's own message jobs, not the shared queue (#1274)", () => {
        const { at, jobs } = sharedAtQueue();
        // Host processes, priced as execAtIo spends them.
        let spawns = 0;
        const counted: AtIo = {
          schedule: (script, date) => {
            spawns++;
            return at.schedule(script, date);
          },
          list: () => {
            spawns += 1 + jobs.length;
            return at.list();
          },
          readJob: (id) => {
            spawns++;
            return at.readJob(id);
          },
          remove: (id) => {
            spawns++;
            at.remove(id);
          },
        };
        const staging = bootInstance("/srv/rusa/staging", at);
        for (let i = 0; i < 50; i++) {
          staging.scheduler.scheduleMessageDelivery({
            id: `staging-${i}`,
            toId: staging.recipient,
            fromId: staging.sender,
            body: "foreign",
            deliverAt: futureDeliverAt(),
          });
        }
        const prod = bootInstance("/srv/rusa/prod", counted);
        for (let i = 0; i < 30; i++) {
          prod.scheduler.scheduleObligationActivation(`ob-${i}`, {
            kind: "at",
            date: new Date(futureDeliverAt()),
          });
        }
        // Start-up's one full read.
        prod.mesh.reconcilePendingDeliveries();
        // 1 legacy + 51 staging messages + 30 prod activations + 1 prod message.
        expect(jobs).toHaveLength(83);
        const before = new Set(jobs.map((job) => job.id));

        spawns = 0;
        prod.mesh.sendMessage(prod.recipient, "bounded", prod.sender, undefined, futureDeliverAt());
        // Cap: 1 `at -c` for the one message prod knows it has pending. Write:
        // no stale job under a fresh id, then 1 `at` and 1 confirming `at -c`.
        expect(spawns).toBe(1 + 2);

        const sent = jobs.find((job) => !before.has(job.id));
        if (!sent) throw new Error("the scheduled send queued no job");
        const sentId = JSON.parse(
          Buffer.from(
            /payload=([A-Za-z0-9_-]+)/.exec(sent.script)?.[1] ?? "",
            "base64url"
          ).toString()
        ).id as string;

        spawns = 0;
        prod.mesh.cancelScheduledMessage(sentId, prod.sender);
        // 1 `at -c` to look it up, 1 to re-verify its tag, 1 `atrm`.
        expect(spawns).toBe(3);
        expect(jobs).toHaveLength(83);
        expect(jobs.some((job) => job.id === sent.id)).toBe(false);
      });

      it("still cancels its own job for a recipient it does not know, and only that one", () => {
        const { at, jobs } = sharedAtQueue();
        const prod = bootInstance("/srv/rusa/prod", at);
        const staging = bootInstance("/srv/rusa/staging", at);
        prod.scheduler.scheduleMessageDelivery({
          id: "prod-orphan",
          toId: "recipient-prod-never-knew",
          fromId: "sender",
          body: "drop",
          deliverAt: futureDeliverAt(),
        });

        staging.mesh.reconcilePendingDeliveries();
        prod.mesh.reconcilePendingDeliveries();

        // Only prod's own orphan (job 102) is gone: the legacy job, prod's
        // live message and staging's message all survive both reconciliations.
        expect(jobs.map((job) => job.id)).toEqual(["legacy", "100", "101"]);
        expect(prod.scheduler.listMessageDeliveries()).toEqual([
          expect.objectContaining({ toId: prod.recipient }),
        ]);
        expect(staging.scheduler.listMessageDeliveries()).toEqual([
          expect.objectContaining({ toId: staging.recipient }),
        ]);
      });
    });

    it("reconstructs acceptance history when a crash occurs after the at job is installed", () => {
      const chatRows = new Map<string, string>();
      const events: MeshEventInput[] = [];
      const { mesh } = setup({
        recordChat: (row) => {
          const id = row.id ?? "missing-id";
          chatRows.set(id, row.body);
          return id;
        },
        events: (event) => events.push(event),
      });
      const recipient = mesh.spawn({ charter: "recipient", parentId: "root" });
      const sender = mesh.spawn({ charter: "sender", parentId: "root" });
      events.length = 0;
      const message: ScheduledMessage = {
        id: "host-only-message",
        toId: recipient,
        fromId: sender,
        body: "survived in at",
        deliverAt: new Date(Date.now() - 1_000).toISOString(),
      };

      mesh.deliverScheduledMessage(message);

      expect(chatRows.get(message.id)).toBe(message.body);
      expect(events.map((event) => event.kind)).toEqual([
        "message_sent",
        "message_received",
        "handle_granted",
      ]);
    });

    it("makes callback retries idempotent without a local pending-message row", () => {
      const storedInbox = createMemoryInboxStore();
      let failAppend = true;
      const inboxStore: InboxRepository = {
        ...storedInbox,
        append: (inputs) => {
          if (failAppend) {
            failAppend = false;
            throw new Error("disk full");
          }
          return storedInbox.append(inputs);
        },
      };
      const eventIds = new Set<string>();
      const eventKinds: string[] = [];
      const chatIds = new Set<string>();
      const { mesh, scheduledMessages } = setup({
        inboxStore,
        recordChat: (row) => {
          const id = row.id ?? "missing-id";
          chatIds.add(id);
          return id;
        },
        events: (event) => {
          if (event.id && eventIds.has(event.id)) return;
          if (event.id) eventIds.add(event.id);
          if (event.kind === "message_sent" || event.kind === "message_received") {
            eventKinds.push(event.kind);
          }
        },
      });
      const recipient = mesh.spawn({ charter: "recipient", parentId: "root" });
      const sender = mesh.spawn({ charter: "sender", parentId: "root" });
      mesh.sendMessage(
        recipient,
        "retry me",
        sender,
        undefined,
        new Date(Date.now() + 100_000).toISOString()
      );
      const queued = scheduledMessages.listForRecipient(recipient)[0];
      expect(queued).toBeDefined();

      const callbackPayload = scheduledMessages.fire(queued.id);
      expect(() => mesh.deliverScheduledMessage(callbackPayload)).toThrow(/disk full/);
      expect(() => mesh.deliverScheduledMessage(callbackPayload)).not.toThrow();

      expect(chatIds).toEqual(new Set([queued.id]));
      expect(storedInbox.entries.filter((entry) => entry.actorId === recipient)).toHaveLength(1);
      expect(eventKinds).toEqual(["message_sent", "message_received"]);
    });

    it("survives a mesh restart because the complete payload remains in the host queue", () => {
      const actors = new InMemoryActorRepository();
      const scheduler = new FakeScheduledMessageScheduler();
      const inboxStore = createMemoryInboxStore();
      const { mesh: mesh1 } = setup({
        actors,
        scheduledMessages: scheduler,
        inboxStore,
        recordChat: (row) => row.id ?? "missing-id",
      });
      const recipient = mesh1.spawn({ charter: "recipient", parentId: "root" });
      const sender = mesh1.spawn({ charter: "sender", parentId: "root" });
      mesh1.sendMessage(
        recipient,
        "restart-boundary message",
        sender,
        undefined,
        new Date(Date.now() + 100_000).toISOString()
      );
      const queued = scheduler.listForRecipient(recipient)[0];
      mesh1.shutdownAll();

      const { mesh: mesh2 } = setup({
        actors,
        scheduledMessages: scheduler,
        inboxStore,
        recordChat: (row) => row.id ?? "missing-id",
      });
      mesh2.rehydrateAll();
      mesh2.deliverScheduledMessage(scheduler.fire(queued.id));

      expect(inboxStore.entries).toContainEqual(
        expect.objectContaining({
          id: queued.id,
          actorId: recipient,
          payload: expect.objectContaining({ type: "mesh.scheduled_message" }),
        })
      );
      expect(scheduler.listMessageDeliveries()).toEqual([]);
    });

    it("refuses even a forced retirement while a delivery is pending, and drops nothing", async () => {
      const inboxStore = createMemoryInboxStore();
      const { mesh, fake, tick, registry, scheduledMessages } = setup({ inboxStore });
      const sender = mesh.spawn({ charter: "sender", parentId: "root" });
      const recipient = mesh.spawn({ charter: "recipient", parentId: "root" });
      mesh.sendMessage(
        recipient,
        "long wait",
        sender,
        undefined,
        new Date(Date.now() + 100_000).toISOString()
      );
      const pendingMessageId = scheduledMessages.listForRecipient(recipient)[0]?.id as string;

      // Retirement no longer drops a pending delivery on any path (#191).
      // `force` overrides the run-in-flight guard; it was never a licence to
      // destroy the work itself, so the operator is told to decide this
      // message by name instead of having it dropped on their behalf.
      expect(() => mesh.retire(recipient, { force: true })).toThrow(RetirementBlockedError);
      await tick();

      expect(registry.get(recipient)?.status).toBe("active");
      expect(scheduledMessages.listForRecipient(recipient).map((m) => m.id)).toEqual([
        pendingMessageId,
      ]);
      // Nothing dropped means nobody notified: no mechanical notice, no run.
      expect(fake(sender).calls).toHaveLength(0);
      expect(inboxStore.entries).toEqual([]);

      // Once someone entitled to decide has decided, the retirement goes through.
      mesh.cancelScheduledMessage(pendingMessageId, "root", "recipient is going away");
      mesh.retire(recipient, { force: true });
      await tick();
      expect(registry.get(recipient)?.status).toBe("retired");
      expect(inboxStore.entries).toEqual([]);
    });

    it("routes a dropped-message notice to the sender's nearest live ancestor", async () => {
      const inboxStore = createMemoryInboxStore();
      const { mesh, fake, tick, scheduledMessages } = setup({ inboxStore });
      const grandparent = mesh.spawn({ charter: "grandparent", parentId: "root" });
      const sender = mesh.spawn({ charter: "sender", parentId: grandparent });
      const recipient = mesh.spawn({ charter: "recipient", parentId: "root" });
      mesh.sendMessage(
        recipient,
        "never arrive",
        sender,
        undefined,
        new Date(Date.now() + 100_000).toISOString()
      );

      const pending = scheduledMessages.listForRecipient(recipient)[0];
      expect(pending).toBeDefined();

      // Retirement drops nothing now (#191), so the surviving route to this
      // notice is the one it was always really for: the OS job firing after
      // the cancellation and retirement that raced it.
      mesh.cancelScheduledMessage(pending.id, grandparent, "recipient is going away");
      mesh.retire(sender);
      await tick();
      mesh.retire(recipient);
      await tick();
      mesh.deliverScheduledMessage(pending);
      await tick();

      expect(fake(grandparent).calls).toHaveLength(1);
      expect(inboxStore.entries[0]).toMatchObject({
        actorId: grandparent,
        payload: expect.objectContaining({
          note: expect.stringContaining("[scheduled message dropped]"),
          originalFromId: sender,
        }),
      });
      expect(scheduledMessages.listForRecipient(recipient)).toEqual([]);
    });
  });
  describe("retire cancels pending wakes & late wakes no-op ", () => {
    it("blocks retirement on an actor's own pending self-wake until it is cancelled", async () => {
      const inboxStore = createMemoryInboxStore();
      const { mesh, registry, fake, tick, scheduledMessages } = setup({ inboxStore });
      const parent = mesh.spawn({ charter: "parent", parentId: "root" });
      const worker = mesh.spawn({ charter: "worker", parentId: parent });

      // Actor schedules a wake for itself 100s in the future
      const deliverAt = new Date(Date.now() + 100000).toISOString();
      const res = mesh.sendMessage(worker, "self follow-up wake", worker, undefined, deliverAt);
      expect(res.delivered).toBe(true);
      const pending = scheduledMessages.listForRecipient(worker);
      expect(pending).toHaveLength(1);

      // Both endpoints are inside the subtree, so the wake is `internal` — and
      // it blocks like any other, force included (#191).
      expect(() => mesh.retire(worker, { force: true })).toThrow(RetirementBlockedError);
      expect(registry.get(worker)?.status).toBe("active");
      expect(scheduledMessages.listForRecipient(worker)).toHaveLength(1);

      // The parent decides the wake is moot; only then does the worker go.
      mesh.cancelScheduledMessage(pending[0].id, parent, "worker is done");
      mesh.retire(worker);
      await tick();

      expect(scheduledMessages.listForRecipient(worker)).toEqual([]);
      expect(registry.get(worker)?.status).toBe("retired");

      // Advance time past the deliverAt timestamp
      await vi.advanceTimersByTimeAsync(150000);

      // Nothing wakes, and nobody is told a message was dropped, because none was.
      expect(fake(worker).calls).toHaveLength(0);
      expect(fake(parent).calls).toHaveLength(0);
      expect(inboxStore.entries).toEqual([]);
    });

    it("deliverWake gracefully drops and returns false on retired actor without crashing", async () => {
      const inboxStore = createMemoryInboxStore();
      const logs: string[] = [];
      const { mesh, fake, tick } = setup({
        inboxStore,
        onRetire: (r) => logs.push(`onRetire:${r.id}`),
      });
      const worker = mesh.spawn({ charter: "worker", parentId: "root" });

      // Retire the worker
      mesh.retire(worker);
      await tick();

      // Attempt deliverWake against retired worker
      const delivered = mesh.deliverWake(worker, "late cron wake");
      expect(delivered).toBe(false);

      // Advance time
      await tick();

      // Worker provider should never be invoked
      expect(fake(worker).calls).toHaveLength(0);
    });

    it("a late host callback after retirement is a deduplicated drop", async () => {
      const inboxStore = createMemoryInboxStore();
      const { mesh, fake, tick, scheduledMessages } = setup({ inboxStore });
      const parent = mesh.spawn({ charter: "parent", parentId: "root" });
      const worker = mesh.spawn({ charter: "worker", parentId: parent });

      const deliverAt = new Date(Date.now() + 100000).toISOString();
      mesh.sendMessage(worker, "late message", parent, undefined, deliverAt);
      const pending = scheduledMessages.listForRecipient(worker)[0];
      expect(pending).toBeDefined();

      mesh.cancelScheduledMessage(pending.id, parent, "worker is done");
      mesh.retire(worker);
      await tick();

      // An `at` process may already have started while cancellation raced it,
      // and curl may retry the callback. Both must stay harmless, and the
      // sender hears about it once rather than once per callback.
      mesh.deliverScheduledMessage(pending);
      mesh.deliverScheduledMessage(pending);
      await tick();

      // Worker should not have run
      expect(fake(worker).calls).toHaveLength(0);
      expect(inboxStore.entries.filter((entry) => entry.actorId === parent)).toHaveLength(1);
    });

    it("queued run in concurrency limiter for an actor force-retired while queued skips execution", async () => {
      let executedWorker2 = false;
      const deferred = deferredProvider();
      const { mesh } = setup({
        maxConcurrent: 1,
        createActor: (ctx) => {
          const provider: CodingProvider = {
            name: "test-provider",
            providerName: "test-provider",
            run: async (opts) => {
              if (ctx.record.id === "t2") {
                executedWorker2 = true;
              }
              const res = await deferred.provider.run(opts);
              return res;
            },
          };
          const actor = new Actor({
            id: ctx.record.id,
            cwd: `/tmp/${ctx.record.id}`,
            modelConfig: [{ provider: "test-provider" }],
            resolveProvider: () => provider,
            mcpServers: [],
            loadSessionId: () => undefined,
            saveSessionId: () => {},
            buildPrompt: () => ({ prompt: "prompt" }),
            gate: ctx.gate,
            beforeRun: ctx.beforeRun,
            lifecycle: ctx.lifecycle,
            debounceMs: DEBOUNCE,
          });
          return actor;
        },
      });

      const worker1 = mesh.spawn({ charter: "worker1", parentId: "root" });
      const worker2 = mesh.spawn({ charter: "worker2", parentId: "root" });

      // Worker 1 starts running and occupies the single concurrency slot
      mesh.sendMessage(worker1, "task 1", "root");
      await vi.advanceTimersByTimeAsync(DEBOUNCE + 1);

      // Worker 2 is queued behind worker 1
      mesh.sendMessage(worker2, "task 2", "root");
      await vi.advanceTimersByTimeAsync(DEBOUNCE + 1);

      expect(mesh.activeRunState(worker2)?.phase).toBe("queued");

      // Force-retire worker2 while queued
      mesh.retire(worker2, { force: true });
      expect(mesh.actors.get(worker2)?.status).toBe("retired");

      // Release worker1 so concurrency slot opens
      deferred.releaseAll();
      await vi.advanceTimersByTimeAsync(5000);

      // Worker 2 should have been skipped in invoke / beforeRun and not executed run
      expect(executedWorker2).toBe(false);
    });

    it("admitted run in gate for an actor retired before invoke drops without onRunEnd or failure forwarding ", async () => {
      let runInvoke!: () => Promise<unknown>;
      let onRunEndCalled = false;
      const deferred = deferredProvider();

      const { mesh } = setup({
        createActor: (ctx) => {
          const provider: CodingProvider = {
            name: "test-provider",
            providerName: "test-provider",
            run: async (opts) => {
              const res = await deferred.provider.run(opts);
              return res;
            },
          };
          const actor = new Actor({
            id: ctx.record.id,
            cwd: `/tmp/${ctx.record.id}`,
            modelConfig: [{ provider: "test-provider" }],
            resolveProvider: () => provider,
            mcpServers: [],
            loadSessionId: () => undefined,
            saveSessionId: () => {},
            buildPrompt: () => ({ prompt: "prompt" }),
            gate: <T>(
              fn: (selected: RawProviderModelConfig) => Promise<T>,
              candidates: readonly RawProviderModelConfig[],
              resp: boolean
            ): RunStartHandle<T> => {
              if (ctx.record.id === "t1") {
                let resolve!: (val: unknown) => void;
                let reject!: (err: unknown) => void;
                const result = new Promise<unknown>((res, rej) => {
                  resolve = res;
                  reject = rej;
                });
                runInvoke = async () => {
                  try {
                    const res = await fn(candidates[0] ?? { provider: "test-provider" });
                    resolve(res);
                    return res;
                  } catch (err) {
                    reject(err);
                    throw err;
                  }
                };
                return {
                  result: result as unknown as Promise<T>,
                  started: true,
                  promote: () => {},
                  cancel: () => false,
                };
              }
              return ctx.gate(fn, candidates, resp);
            },
            beforeRun: ctx.beforeRun,
            lifecycle: ctx.lifecycle,
            debounceMs: DEBOUNCE,
          });
          ctx.lifecycle.add({
            onEnd: (event) => {
              if (ctx.record.id === "t1" && event.terminal.kind === "result") {
                onRunEndCalled = true;
              }
            },
          });
          return actor;
        },
      });

      const worker = mesh.spawn({ charter: "worker", parentId: "root" });
      mesh.sendMessage(worker, "task", "root");
      await vi.advanceTimersByTimeAsync(DEBOUNCE + 1);

      expect(runInvoke).toBeDefined();

      // Retire worker after gate admission but before invoke
      mesh.retire(worker, { force: true });
      expect(mesh.actors.get(worker)?.status).toBe("retired");

      // Invoke now executes post-admission
      await expect(runInvoke()).rejects.toThrow(RunStartCancelledError);
      await vi.advanceTimersByTimeAsync(100);

      expect(onRunEndCalled).toBe(false);
    });

    it("messages from agents and humans to retired actors return delivered false", () => {
      const { mesh } = setup();
      const worker = mesh.spawn({ charter: "worker", parentId: "root" });
      mesh.retire(worker);

      const msgRes = mesh.sendMessage(worker, "hello", "root");
      expect(msgRes.delivered).toBe(false);
      if (!msgRes.delivered) {
        expect(msgRes.status).toBe("retired");
      }

      const humanRes = mesh.sendMessage(worker, "hello from human", TEST_USER_ID, "session-1");
      expect(humanRes.delivered).toBe(false);
      if (!humanRes.delivered) {
        expect(humanRes.status).toBe("retired");
      }
    });
  });

  describe("interrupt & runNow ", () => {
    it("interrupt requires ancestor authority (rejects non-ancestor peers)", () => {
      const { mesh } = setup();
      const parent = mesh.spawn({ charter: "parent", parentId: "root" });
      const child = mesh.spawn({ charter: "child", parentId: parent });
      const peer = mesh.spawn({ charter: "peer", parentId: "root" });

      expect(() => mesh.interrupt(child, peer)).toThrow(/may only interrupt its descendants/);
      expect(() => mesh.interrupt(child, parent)).not.toThrow();
      expect(() => mesh.interrupt(child, "00000000-0000-4000-8000-000000000001")).not.toThrow();
    });

    it("scopes generated-root interrupt authority to its own subtree ", () => {
      const generatedRootId = "11111111-1111-4111-8111-111111111111";
      const { mesh, registry } = setup({ rootId: generatedRootId });
      const ownChild = mesh.spawn({ charter: "own child", parentId: "root" });
      const otherRoot = mesh.spawn({ charter: "another account root", parentId: "root" });
      registry.patch(otherRoot, { parentId: null });
      const otherChild = mesh.spawn({ charter: "other child", parentId: otherRoot });

      expect(() => mesh.interrupt(ownChild, "root")).not.toThrow();
      expect(() => mesh.interrupt(otherChild, "root")).toThrow(
        /may only interrupt its descendants/
      );
    });

    it("interrupt on running actor aborts and respects highwatermark (no new inbox items -> stays idle)", async () => {
      const inboxStore = createMemoryInboxStore();
      const events: MeshEventInput[] = [];
      let resolveRun!: (res: RunResult) => void;
      const { mesh, tick, fake } = setup({
        inboxStore,
        events: (e) => events.push(e),
        sharedProvider: new FakeProvider(() => {
          return new Promise<RunResult>((resolve) => {
            resolveRun = resolve;
          });
        }),
      });

      const worker = mesh.spawn({ charter: "worker", parentId: "root" });
      inboxStore.append([
        {
          actorId: worker,
          source: "root",
          payload: { type: "task", content: "initial task" },
        },
      ]);
      mesh.dispatch(worker);
      await tick();

      expect(mesh.activeRunState(worker)).toEqual({ actorId: worker, phase: "running" });
      expect(fake(worker).calls).toHaveLength(1);

      // Interrupt without any new inbox items
      const res = mesh.interrupt(worker, "00000000-0000-4000-8000-000000000001");
      expect(res.interrupted).toBe(true);

      // Provider finishes with interrupted result
      resolveRun({
        success: false,
        exitCode: 143,
        cancelled: true,
        interrupted: true,
        output: "[Task interrupted by 00000000-0000-4000-8000-000000000001]",
      });
      await tick();

      // Since no new inbox items arrived since run start, worker does NOT run again
      expect(fake(worker).calls).toHaveLength(1);
      expect(mesh.activeRunState(worker)).toBeNull();
      expect(
        events.some((e) =>
          e.detail?.includes("interrupted by 00000000-0000-4000-8000-000000000001")
        )
      ).toBe(true);
    });

    it("interrupt on running actor runs immediately if a new inbox item arrived after run start", async () => {
      const inboxStore = createMemoryInboxStore();
      let resolveRun!: (res: RunResult) => void;
      let runIndex = 0;
      const { mesh, tick, fake } = setup({
        inboxStore,
        sharedProvider: new FakeProvider(() => {
          return new Promise<RunResult>((resolve) => {
            if (runIndex++ === 0) {
              resolveRun = resolve;
            } else {
              resolve({ success: true, exitCode: 0, output: "done" });
            }
          });
        }),
      });

      const worker = mesh.spawn({ charter: "worker", parentId: "root" });
      inboxStore.append([
        {
          actorId: worker,
          source: "root",
          deliveredAt: new Date(Date.now() - 10000),
          payload: { type: "task", content: "initial task" },
        },
      ]);
      mesh.dispatch(worker);
      await tick();

      expect(mesh.activeRunState(worker)).toEqual({ actorId: worker, phase: "running" });
      expect(fake(worker).calls).toHaveLength(1);

      // While running, a new inbox item arrives (arrived AFTER run start)
      inboxStore.append([
        {
          actorId: worker,
          source: "root",
          deliveredAt: new Date(Date.now() + 1000),
          payload: { type: "task", content: "new correction message" },
        },
      ]);

      // Interrupt the first run
      const res = mesh.interrupt(worker, "00000000-0000-4000-8000-000000000001");
      expect(res.interrupted).toBe(true);

      resolveRun({
        success: false,
        exitCode: 143,
        cancelled: true,
        interrupted: true,
        output: "[Task interrupted by 00000000-0000-4000-8000-000000000001]",
      });
      await tick();

      // Because the new inbox item arrived after run start, the worker wakes and runs again!
      expect(fake(worker).calls).toHaveLength(2);
    });

    it("runNow appends responsive nudge item and triggers a run", async () => {
      const inboxStore = createMemoryInboxStore();
      const { mesh, tick, fake } = setup({ inboxStore });
      const worker = mesh.spawn({ charter: "worker", parentId: "root" });

      expect(fake(worker).calls).toHaveLength(0);

      const res = mesh.runNow(worker, "dashboard");
      expect(res.queued).toBe(true);
      await tick();

      expect(fake(worker).calls).toHaveLength(1);
      const entry = inboxStore.entries.find((e) => e.actorId === worker);
      expect(entry?.payload).toMatchObject({
        type: "operator.run_now",
        priority: "responsive",
      });
    });

    it("runNow still replaces an active run — explicit control is not event fan-out", async () => {
      const inboxStore = createMemoryInboxStore();
      const events: MeshEventInput[] = [];
      let signal: AbortSignal | undefined;
      let runIndex = 0;
      const { mesh, tick, fake } = setup({
        inboxStore,
        events: (e) => events.push(e),
        sharedProvider: new FakeProvider((opts) => {
          if (runIndex++ === 0) {
            signal = opts.signal;
            return new Promise<RunResult>(() => {});
          }
          return { success: true, exitCode: 0, output: "" };
        }),
      });
      const worker = mesh.spawn({ charter: "worker", parentId: "root" });
      inboxStore.append([{ actorId: worker, source: "root", payload: payload("task") }]);
      mesh.dispatch(worker);
      await tick();
      expect(fake(worker).calls).toHaveLength(1);
      expect(signal?.aborted).toBe(false);

      expect(mesh.runNow(worker, "dashboard")).toEqual({ queued: true });

      expect(signal?.aborted).toBe(true);
      expect(signal?.reason).toBe("interrupt:responsive-notification");
      expect(events.filter((e) => e.kind === "run_preempted").map((e) => e.actorId)).toEqual([
        worker,
      ]);
    });

    it("runNow throws when target actor is unknown ", () => {
      const { mesh } = setup();
      expect(() => mesh.runNow("ghost-actor", "dashboard")).toThrow(
        "cannot run unknown actor ghost-actor"
      );
    });
  });

  describe("obligation-governed event source ownership", () => {
    /** A stand-in obligation store: the mesh only ever asks it one question. */
    const owning = (byRef: Record<string, string>): ActorMeshOptions["obligations"] => ({
      findLiveByExternalRef: (ref) => (byRef[ref] ? { ownerId: byRef[ref] } : null),
    });

    const REF = "github:MEK-Org/rusa/issues/33";
    const issue = REF;

    /**
     * Deliver an event and report which actors it woke.
     *
     * Uses a shared provider that records which thread it ran: a spawned actor
     * is only woken by the event once something actually runs it.
     */
    async function wokenBy(
      obligations: ActorMeshOptions["obligations"],
      wire: (mesh: ReturnType<typeof setup>["mesh"]) => void,
      resource: EventResource,
      afterFirstDelivery?: (mesh: ReturnType<typeof setup>["mesh"]) => void,
      deliveryOptions?: (
        mesh: ReturnType<typeof setup>["mesh"]
      ) => Omit<CanonicalEventOptions, "payload">
    ): Promise<string[]> {
      const running: string[] = [];
      const provider = new FakeProvider((opts) => {
        // The scaffold names the running actor's own thread id in its prompt,
        // which is the only handle a shared provider has on who it is running.
        const id = /thread `([^`]+)`/.exec(opts.prompt ?? "")?.[1] ?? "";
        if (id) running.push(id);
        return {};
      });
      const env = setup({ obligations, sharedProvider: provider });
      const mesh = env.mesh;
      wire(mesh);
      deliverCanonicalEvent(mesh, resource, "event", {
        ...deliveryOptions?.(mesh),
        payload: payload("issues.opened"),
      });
      await env.tick();
      if (afterFirstDelivery) {
        afterFirstDelivery(mesh);
        await env.tick();
      }
      return [...new Set(running)];
    }

    it("routes a linked issue to the obligation owner, superseding a manual delegation", async () => {
      let delegate = "";
      let owner = "";
      const woken = await wokenBy(
        owning({ [REF]: "t2" }),
        (mesh) => {
          delegate = mesh.spawn({ charter: "earlier delegate", parentId: "root" });
          owner = mesh.spawn({ charter: "obligation owner", parentId: "root" });
          mesh.subscribeEventSource(issue, delegate, "root");
        },
        issue
      );

      expect(owner).toBe("t2");
      expect(woken).toEqual([owner]);
      expect(woken).not.toContain(delegate);
    });

    // The obligation rung *returns* from inside the ownership ladder — it is a
    // terminating answer, not one more candidate. Direct subscribers are
    // therefore resolved outside the ladder entirely; resolve them inside it and
    // the most authoritative routing case in the mesh would be the one case that
    // silently starves them.
    it("wakes a direct subscriber even when a live obligation terminates the ownership climb", async () => {
      let owner = "";
      let watcher = "";
      const woken = await wokenBy(
        owning({ [REF]: "t2" }),
        (mesh) => {
          watcher = mesh.spawn({ charter: "watcher", parentId: "root" });
          owner = mesh.spawn({ charter: "obligation owner", parentId: "root" });
          mesh.addEventSourceSubscriber(issue, watcher, watcher);
        },
        issue
      );

      expect(owner).toBe("t2");
      expect(woken.sort()).toEqual([owner, watcher].sort());
    });

    it("falls back to subscriptions when no live obligation is linked", async () => {
      let delegate = "";
      const lookedUp: string[] = [];
      const woken = await wokenBy(
        {
          findLiveByExternalRef: (ref) => {
            lookedUp.push(ref);
            return null;
          },
        },
        (mesh) => {
          delegate = mesh.spawn({ charter: "delegate", parentId: "root" });
          mesh.subscribeEventSource(issue, delegate, "root");
        },
        issue
      );

      expect(woken).toEqual([delegate]);
      expect(lookedUp).toEqual([REF]);
    });

    it("maps a linked pull request to its obligation owner", async () => {
      const pull = "github:MEK-Org/rusa/pulls/33";
      let owner = "";
      const woken = await wokenBy(
        owning({ "github:MEK-Org/rusa/pulls/33": "t1" }),
        (mesh) => {
          owner = mesh.spawn({ charter: "pull request owner", parentId: "root" });
        },
        pull
      );

      expect(woken).toEqual([owner]);
    });

    it("keeps a directed target from bypassing the obligation owner", async () => {
      let directedTarget = "";
      let owner = "";
      const woken = await wokenBy(
        owning({ [REF]: "t2" }),
        (mesh) => {
          directedTarget = mesh.spawn({ charter: "directed target", parentId: "root" });
          owner = mesh.spawn({ charter: "obligation owner", parentId: "root" });
        },
        issue,
        undefined,
        () => ({ directedTarget })
      );

      expect(woken).toEqual([owner]);
      expect(woken).not.toContain(directedTarget);
    });

    it("still wakes a subscriber when a live obligation overrides the directive", async () => {
      // The obligation beats the directive, so the delivery never becomes
      // `directed` and the subscriber is merged as usual. Worth pinning
      // separately: this is the one directed path where ownership is decided by
      // the obligation branch, and a future change that set `directed` as soon
      // as a target was named would silently drop the subscriber here.
      let owner = "";
      let watcher = "";
      let directedTarget = "";
      const woken = await wokenBy(
        owning({ [REF]: "t3" }),
        (mesh) => {
          watcher = mesh.spawn({ charter: "watcher", parentId: "root" });
          directedTarget = mesh.spawn({ charter: "directed target", parentId: "root" });
          owner = mesh.spawn({ charter: "obligation owner", parentId: "root" });
          mesh.addEventSourceSubscriber(issue, watcher, watcher);
        },
        issue,
        undefined,
        () => ({ directedTarget })
      );

      expect(owner).toBe("t3");
      expect(woken.sort()).toEqual([owner, watcher].sort());
      expect(woken).not.toContain(directedTarget);
    });

    it("routes the next event to a reassigned obligation owner without synchronizing subscriptions", async () => {
      const ownerByRef: Record<string, string> = {};
      let firstOwner = "";
      let secondOwner = "";
      const woken = await wokenBy(
        owning(ownerByRef),
        (mesh) => {
          firstOwner = mesh.spawn({ charter: "first obligation owner", parentId: "root" });
          secondOwner = mesh.spawn({ charter: "reassigned obligation owner", parentId: "root" });
          ownerByRef[REF] = firstOwner;
        },
        issue,
        (mesh) => {
          // This is the repository state change made by reassign(). No event
          // subscription write accompanies it: routing reads ownership anew.
          ownerByRef[REF] = secondOwner;
          deliverCanonicalEvent(mesh, issue, "event", { payload: payload("issues.edited") });
        }
      );

      expect(woken).toEqual([firstOwner, secondOwner]);
    });

    it("routes through the real repository after an actual reassignment", async () => {
      const db = new Database(":memory:");
      try {
        runMigrations(db);
        const repository = new ObligationRepository(db, (id) => id === "t1" || id === "t2");
        repository.create({
          id: "linked-work",
          title: "Linked work",
          ownerId: "t1",
          externalRef: REF,
        });

        let firstOwner = "";
        let secondOwner = "";
        const woken = await wokenBy(
          repository,
          (mesh) => {
            firstOwner = mesh.spawn({ charter: "first owner", parentId: "root" });
            secondOwner = mesh.spawn({ charter: "second owner", parentId: "root" });
          },
          issue,
          (mesh) => {
            repository.reassign("linked-work", secondOwner, "system:mesh");
            deliverCanonicalEvent(mesh, issue, "event", { payload: payload("issues.edited") });
          }
        );

        expect(firstOwner).toBe("t1");
        expect(woken).toEqual([firstOwner, secondOwner]);
      } finally {
        db.close();
      }
    });

    it("routes the next event to the parent that inherited a retiring actor's obligation", async () => {
      const ownerByRef: Record<string, string> = {};
      let retiringOwner = "";
      let parent = "";
      const woken = await wokenBy(
        owning(ownerByRef),
        (mesh) => {
          parent = mesh.spawn({ charter: "parent", parentId: "root" });
          retiringOwner = mesh.spawn({ charter: "retiring obligation owner", parentId: parent });
          ownerByRef[REF] = retiringOwner;
        },
        issue,
        (mesh) => {
          // Mirrors inheritRetiringActorObligationsInternal(): the live claim
          // stays the same and its owner changes to the retiring actor's parent.
          ownerByRef[REF] = parent;
          deliverCanonicalEvent(mesh, issue, "event", { payload: payload("issues.edited") });
        }
      );

      expect(woken).toEqual([retiringOwner, parent]);
    });

    it("wakes nobody when the obligation owner is the human operator", async () => {
      const woken = await wokenBy(
        owning({ [REF]: "00000000-0000-4000-8000-000000000001" }),
        (mesh) => {
          const delegate = mesh.spawn({ charter: "stale delegate", parentId: "root" });
          mesh.subscribeEventSource(issue, delegate, "root");
        },
        issue
      );

      // No surrogate actor stands in for a human owner, and the earlier
      // subscriber must not remain authoritative. The walk stops rather than
      // bubbling; their attention belongs on the dashboard surface.
      expect(woken).toEqual([]);
    });

    it("does not revive a stale subscriber when the governing actor is absent", async () => {
      const woken = await wokenBy(
        owning({ [REF]: "retired-owner" }),
        (mesh) => {
          const delegate = mesh.spawn({ charter: "stale delegate", parentId: "root" });
          mesh.subscribeEventSource(issue, delegate, "root");
        },
        issue
      );

      // Ownership inheritance normally rewrites this id during retirement, but
      // routing must remain fail-closed if it observes an inconsistent instant.
      expect(woken).toEqual([]);
    });

    it("leaves repo-level sources to subscriptions even when an obligation claims the repo", async () => {
      // Repo-level obligations are valid identity claims, but #85 is an
      // identifier migration rather than an expansion of obligation-governed
      // routing. Only issue/PR events and their descendants are governed here.
      const repoResource = "github:MEK-Org/rusa";
      let steward = "";
      const woken = await wokenBy(
        owning({ "github:MEK-Org/rusa": "someone-else" }),
        (mesh) => {
          steward = mesh.spawn({ charter: "repo steward", parentId: "root" });
          mesh.subscribeEventSource(repoResource, steward, "root");
        },
        repoResource
      );

      expect(woken).toEqual([steward]);
    });

    it("reports the obligation owner when an exact obligation outranks an exact stored subscription (#369)", () => {
      const issueRef = "github:synthetic-org/synthetic-repo/issues/101";
      const obligationsByRef: Record<string, string | null> = {};
      const env = setup({
        obligations: {
          findLiveByExternalRef: (ref) => {
            const ownerId = obligationsByRef[ref];
            return ownerId ? { ownerId } : null;
          },
        },
      });
      const worker = env.mesh.spawn({ charter: "worker", parentId: "root" });
      obligationsByRef[issueRef] = worker;
      env.mesh.subscribeEventSource(issueRef, "root", "root");

      const route = env.mesh.resolveEffectiveRoute(issueRef);
      expect(route.governingSource).toBe("obligation");
      expect(route.principal).toBe(worker);
      expect(route.resourceLevel).toBe(issueRef);
      expect(route.isLive).toBe(true);

      // Root delegation guard fails because root is superseded by the live obligation
      expect(() => env.mesh.delegateEventSource(issueRef, worker, "root")).toThrow(
        /caller is not the current effective owner/
      );
    });

    it("falls back to stored subscription when obligation becomes terminal (#369)", () => {
      const issueRef = "github:synthetic-org/synthetic-repo/issues/102";
      let liveObligationOwner: string | null = null;
      const env = setup({
        obligations: {
          findLiveByExternalRef: (ref) =>
            ref === issueRef && liveObligationOwner ? { ownerId: liveObligationOwner } : null,
        },
      });
      const worker = env.mesh.spawn({ charter: "worker", parentId: "root" });
      liveObligationOwner = worker;
      env.mesh.subscribeEventSource(issueRef, "root", "root");

      // While live, obligation governs
      const liveRoute = env.mesh.resolveEffectiveRoute(issueRef);
      expect(liveRoute.governingSource).toBe("obligation");
      expect(liveRoute.principal).toBe(worker);
      expect(liveRoute.isLive).toBe(true);

      // Obligation resolves/terminates (findLiveByExternalRef returns null)
      liveObligationOwner = null;

      // Effective route falls back to root's stored subscription
      const terminalRoute = env.mesh.resolveEffectiveRoute(issueRef);
      expect(terminalRoute.governingSource).toBe("subscription");
      expect(terminalRoute.principal).toBe("root");
      expect(terminalRoute.resourceLevel).toBe(issueRef);
      expect(terminalRoute.isLive).toBe(true);

      // Root can now delegate because root is the effective owner
      expect(() => env.mesh.delegateEventSource(issueRef, worker, "root")).not.toThrow();
    });

    it("treats direct subscriptions as delivery-only without conferring ownership (#369)", () => {
      const issueRef = "github:synthetic-org/synthetic-repo/issues/103";
      const env = setup();
      const subscriber = env.mesh.spawn({ charter: "watcher", parentId: "root" });
      const target = env.mesh.spawn({ charter: "target", parentId: "root" });
      env.mesh.subscribeEventSource(issueRef, "root", "root");
      env.mesh.addEventSourceSubscriber(issueRef, subscriber, subscriber);

      // Diagnostic reports root (stored subscription owner), not the direct subscriber
      const route = env.mesh.resolveEffectiveRoute(issueRef);
      expect(route.governingSource).toBe("subscription");
      expect(route.principal).toBe("root");
      expect(route.resourceLevel).toBe(issueRef);
      expect(route.isLive).toBe(true);

      // Direct subscriber cannot delegate the resource
      expect(() => env.mesh.delegateEventSource(issueRef, target, subscriber)).toThrow(
        /caller is not the current effective owner/
      );
    });

    it("reports uncovered effective route when stored subscription owner is dead (#369)", () => {
      const issueRef = "github:synthetic-org/synthetic-repo/issues/104";
      const env = setup();
      const worker = env.mesh.spawn({ charter: "worker", parentId: "root" });
      env.mesh.subscribeEventSource(issueRef, worker, "root");

      // Before worker dies, worker is the effective owner
      const activeRoute = env.mesh.resolveEffectiveRoute(issueRef);
      expect(activeRoute.governingSource).toBe("subscription");
      expect(activeRoute.principal).toBe(worker);
      expect(activeRoute.isLive).toBe(true);

      // Worker is retired/dead and no longer in the RunManager's live registry
      (env.mesh as unknown as { runs: { forget(id: string): void } }).runs.forget(worker);

      const deadRoute = env.mesh.resolveEffectiveRoute(issueRef);
      // Route is uncovered because subscriber is dead and has no live ancestor owner
      expect(deadRoute.governingSource).toBeNull();
      expect(deadRoute.principal).toBeNull();
      expect(deadRoute.resourceLevel).toBeNull();
      expect(deadRoute.isLive).toBe(false);

      // Reconciles delegation refusal: neither worker nor root can delegate
      expect(() => env.mesh.delegateEventSource(issueRef, "root", worker)).toThrow(
        /caller is not the current effective owner/
      );
      expect(() => env.mesh.delegateEventSource(issueRef, worker, "root")).toThrow(
        /caller is not the current effective owner/
      );
    });
  });

  describe("retirement preflight is fail-closed on undisposed work (#191)", () => {
    const inFuture = (): string => new Date(Date.now() + 100_000).toISOString();

    /**
     * A mesh whose obligation store answers from a map the test fills after
     * spawning, since owner ids are only known once the actors exist.
     */
    function meshWithObligations(opts: Parameters<typeof setup>[0] = {}) {
      const owned = new Map<string, LiveObligationSummary[]>();
      const env = setup({
        ...opts,
        obligations: {
          findLiveByExternalRef: () => null,
          listLiveOwnedBy: (ownerId) => owned.get(ownerId) ?? [],
        },
      });
      return { ...env, owned };
    }

    it("refuses on a grandchild's live obligation and retires nothing in the subtree", () => {
      const { mesh, registry, owned } = meshWithObligations();
      const child = mesh.spawn({ charter: "child", parentId: "root" });
      const grandchild = mesh.spawn({ charter: "grandchild", parentId: child });
      owned.set(grandchild, [{ id: "ob-9", status: "ready", title: "answer the review" }]);

      expect(() => mesh.retire(child)).toThrow(RetirementBlockedError);
      try {
        mesh.retire(child);
      } catch (err) {
        const blocked = err as RetirementBlockedError;
        expect(blocked.blockers.obligations).toEqual([
          {
            obligationId: "ob-9",
            ownerId: grandchild,
            status: "ready",
            title: "answer the review",
          },
        ]);
        expect(blocked.message).toContain("ob-9");
        expect(blocked.message).toContain("answer the review");
        expect(blocked.message).toContain("Nothing was retired");
      }

      // The refusal is a preflight: the named thread AND its descendant are
      // untouched, so a blocker two levels down cannot leave a half-torn tree.
      expect(registry.get(child)?.status).toBe("active");
      expect(registry.get(grandchild)?.status).toBe("active");
      expect(mesh.get(child)).toBeDefined();
      expect(mesh.get(grandchild)).toBeDefined();
    });

    it("blocks on a message scheduled TO the subtree and leaves it pending", () => {
      const { mesh, registry, scheduledMessages } = meshWithObligations();
      const peer = mesh.spawn({ charter: "peer", parentId: "root" });
      const target = mesh.spawn({ charter: "target", parentId: "root" });
      mesh.sendMessage(target, "later", peer, undefined, inFuture());
      const messageId = scheduledMessages.listMessageDeliveries()[0].id;

      expect(() => mesh.retire(target)).toThrow(
        new RegExp(`${messageId} \\[incoming\\] ${peer} -> ${target}`)
      );
      expect(registry.get(target)?.status).toBe("active");
      // Refusing must not dispose of the thing it refused over.
      expect(scheduledMessages.listMessageDeliveries()).toHaveLength(1);
    });

    it("blocks on a message scheduled BY the subtree to an outside peer", () => {
      const { mesh, registry, scheduledMessages } = meshWithObligations();
      const peer = mesh.spawn({ charter: "peer", parentId: "root" });
      const target = mesh.spawn({ charter: "target", parentId: "root" });
      mesh.sendMessage(peer, "recheck the deploy", target, undefined, inFuture());
      const messageId = scheduledMessages.listMessageDeliveries()[0].id;

      expect(() => mesh.retire(target)).toThrow(
        new RegExp(`${messageId} \\[outgoing\\] ${target} -> ${peer}`)
      );
      expect(registry.get(target)?.status).toBe("active");
      expect(scheduledMessages.listMessageDeliveries()).toHaveLength(1);
    });

    it("reports a self-scheduled wake as internal to the subtree", () => {
      const { mesh } = meshWithObligations();
      const target = mesh.spawn({ charter: "target", parentId: "root" });
      mesh.sendMessage(target, "wake myself", target, undefined, inFuture());

      expect(mesh.retirementBlockers(target).messages).toMatchObject([
        { fromId: target, toId: target, direction: "internal" },
      ]);
    });

    it("refuses cancellation by an actor outside the message's ancestry", () => {
      const { mesh, scheduledMessages } = meshWithObligations();
      const peer = mesh.spawn({ charter: "peer", parentId: "root" });
      const target = mesh.spawn({ charter: "target", parentId: "root" });
      const stranger = mesh.spawn({ charter: "stranger", parentId: "root" });
      mesh.sendMessage(target, "later", peer, undefined, inFuture());
      const messageId = scheduledMessages.listMessageDeliveries()[0].id;

      expect(() => mesh.cancelScheduledMessage(messageId, stranger)).toThrow(
        /may only cancel scheduled messages/
      );
      expect(scheduledMessages.listMessageDeliveries()).toHaveLength(1);

      // ...and an id that is no longer pending is named as such rather than
      // silently succeeding.
      expect(() => mesh.cancelScheduledMessage("no-such-message", "root")).toThrow(
        /unknown pending message id/
      );
    });

    it("retires once the retirer has disposed of every blocker, recording who decided", () => {
      const events: Array<{ kind: string; actorId?: string; detail?: string; payload?: string }> =
        [];
      const { mesh, registry, scheduledMessages, owned } = meshWithObligations({
        events: (e) => events.push(e),
      });
      const parent = mesh.spawn({ charter: "parent", parentId: "root" });
      const worker = mesh.spawn({ charter: "worker", parentId: parent });
      const peer = mesh.spawn({ charter: "peer", parentId: "root" });
      mesh.sendMessage(worker, "inbound", peer, undefined, inFuture());
      mesh.sendMessage(peer, "outbound", worker, undefined, inFuture());
      owned.set(worker, [{ id: "ob-1", status: "waiting", title: null }]);

      const initial = mesh.retirementBlockers(worker);
      expect(initial.messages.map((m) => m.direction).sort()).toEqual(["incoming", "outgoing"]);
      expect(initial.obligations).toHaveLength(1);

      // The retirer cancels both directions on its ancestor authority.
      for (const message of initial.messages) {
        mesh.cancelScheduledMessage(message.messageId, parent, "worker is done");
      }
      expect(scheduledMessages.listMessageDeliveries()).toEqual([]);
      const cancellations = events.filter((e) => e.kind === "scheduled_message_cancelled");
      expect(cancellations).toHaveLength(2);
      expect(cancellations[0]).toMatchObject({
        actorId: parent,
        detail: initial.messages[0].messageId,
      });
      expect(JSON.parse(cancellations[0].payload ?? "{}")).toMatchObject({
        messageId: initial.messages[0].messageId,
        cancelledBy: parent,
        reason: "worker is done",
      });

      // Messages alone are not enough: the obligation still holds the door.
      expect(() => mesh.retire(worker)).toThrow(/ob-1/);
      expect(registry.get(worker)?.status).toBe("active");

      owned.set(worker, []);
      mesh.retire(worker);
      expect(registry.get(worker)?.status).toBe("retired");
    });

    it("refuses the operator's force too, and destroys nothing un-audited", () => {
      const events: Array<{ kind: string; actorId?: string; detail?: string }> = [];
      const { mesh, registry, owned, scheduledMessages } = meshWithObligations({
        events: (e) => events.push(e),
      });
      const worker = mesh.spawn({ charter: "worker", parentId: "root" });
      owned.set(worker, [{ id: "ob-2", status: "ready", title: "unfinished" }]);
      mesh.sendMessage(worker, "wake myself", worker, undefined, inFuture());

      // `force` answers "a run is in flight and I cannot wait for it". It was
      // never an answer to "someone's work is undisposed of", so it does not
      // buy past this boundary — and because nothing is destroyed here, there
      // is no destruction that escapes the cancellation audit either.
      expect(() => mesh.retire(worker, { force: true })).toThrow(RetirementBlockedError);
      expect(registry.get(worker)?.status).toBe("active");
      expect(scheduledMessages.listMessageDeliveries()).toHaveLength(1);
      expect(events.filter((e) => e.kind === "scheduled_message_cancelled")).toEqual([]);

      // The operator disposes of both blockers explicitly, and the message's
      // end is recorded with a decider's name on it.
      const [pending] = mesh.retirementBlockers(worker).messages;
      mesh.cancelScheduledMessage(pending.messageId, "root", "worker is wedged, wake is moot");
      owned.set(worker, []);
      mesh.retire(worker, { force: true });

      expect(registry.get(worker)?.status).toBe("retired");
      expect(events.filter((e) => e.kind === "scheduled_message_cancelled")).toMatchObject([
        { actorId: "root", detail: pending.messageId },
      ]);
    });

    it("blocks on work orphaned under an already-retired descendant", () => {
      const { mesh, registry, owned, scheduledMessages } = meshWithObligations();
      const parent = mesh.spawn({ charter: "parent", parentId: "root" });
      const child = mesh.spawn({ charter: "child", parentId: parent });
      const peer = mesh.spawn({ charter: "peer", parentId: "root" });
      mesh.retire(child);
      expect(registry.get(child)?.status).toBe("retired");

      // Rows a pre-#191 teardown could leave behind: an obligation and an
      // outgoing send whose owner is a `retired` record. Walking only active
      // children would skip exactly these, and the ancestor would then retire
      // straight over the orphans the preflight exists to catch.
      owned.set(child, [{ id: "ob-orphan", status: "ready", title: "left behind" }]);
      mesh.sendMessage(peer, "stale handoff", child, undefined, inFuture());
      const messageId = scheduledMessages.listMessageDeliveries()[0].id;

      const blockers = mesh.retirementBlockers(parent);
      expect(blockers.obligations).toMatchObject([{ obligationId: "ob-orphan", ownerId: child }]);
      expect(blockers.messages).toMatchObject([
        { messageId, fromId: child, toId: peer, direction: "outgoing" },
      ]);
      expect(() => mesh.retire(parent)).toThrow(RetirementBlockedError);
      expect(registry.get(parent)?.status).toBe("active");

      // The run guard keeps its own, narrower scope: a retired thread cannot
      // have a run in flight, so it stays out of that walk.
    });
  });

  describe("refuses actor retirement while live event subscriptions remain (#540)", () => {
    it("refuses retirement when target holds an event source ownership and unblocks on unsubscribe", () => {
      const { mesh, registry } = setup();
      const worker = mesh.spawn({ charter: "worker", parentId: "root" });
      const resource = "github:dummy-org/dummy-repo";

      mesh.subscribeEventSource(resource, worker, "root");

      expect(() => mesh.retire(worker)).toThrow(RetirementBlockedError);
      try {
        mesh.retire(worker);
      } catch (err) {
        expect(err).toBeInstanceOf(RetirementBlockedError);
        const blocked = err as RetirementBlockedError;
        expect(blocked.blockers.subscriptions).toEqual([
          { resource, actorId: worker, kind: "ownership" },
        ]);
        expect(blocked.message).toContain(`cannot retire ${worker}`);
        expect(blocked.message).toContain("1 live event subscription(s) owned in its subtree");
        expect(blocked.message).toContain(`${resource} [ownership] held by ${worker}`);
        expect(blocked.message).toContain(
          "[ownership]: the holder delegates it onward (delegate_event_source, its parent included) " +
            "or the owner above it reclaims it (reclaim_event_source)"
        );
        expect(blocked.message).toContain(
          "[subscription]: the holder unsubscribes (unsubscribe_event_source), or an ancestor " +
            "unsubscribes it for them (unsubscribe_event_source with thread_id set to the holder)"
        );
      }

      // Preflight fail-closed: worker remains active
      expect(registry.get(worker)?.status).toBe("active");

      // Unsubscribe unblocks retirement
      mesh.unsubscribeEventSource(resource, worker, "2026-01-01T00:00:00Z");
      expect(() => mesh.retire(worker)).not.toThrow();
      expect(registry.get(worker)?.status).toBe("retired");
    });

    it("refuses retirement when target holds a direct event subscription and unblocks on removal", () => {
      const { mesh, registry } = setup();
      const worker = mesh.spawn({ charter: "worker", parentId: "root" });
      const resource = "github:dummy-org/dummy-repo";

      mesh.subscribeEventSource(resource, "root", "root");
      mesh.addEventSourceSubscriber(resource, worker, worker);

      expect(() => mesh.retire(worker)).toThrow(RetirementBlockedError);
      try {
        mesh.retire(worker);
      } catch (err) {
        expect(err).toBeInstanceOf(RetirementBlockedError);
        const blocked = err as RetirementBlockedError;
        expect(blocked.blockers.subscriptions).toEqual([
          { resource, actorId: worker, kind: "subscription" },
        ]);
        expect(blocked.message).toContain(`${resource} [subscription] held by ${worker}`);
      }

      expect(registry.get(worker)?.status).toBe("active");

      // Remove subscription unblocks retirement
      mesh.removeEventSourceSubscriber(resource, worker);
      expect(() => mesh.retire(worker)).not.toThrow();
      expect(registry.get(worker)?.status).toBe("retired");
    });

    // The wedged-holder case that motivated the ancestor path: a child that
    // opened a PR is mechanically subscribed to it and will never unsubscribe
    // itself if it has stopped responding. Its parent must still be able to
    // retire it — explicitly, by disposing of the subscription first, never by
    // a flag or as a side effect of retire().
    it("lets the parent dispose of a wedged child's direct subscription, then retire it (#540)", () => {
      const { mesh, registry } = setup();
      const parent = mesh.spawn({ charter: "parent", parentId: "root" });
      const child = mesh.spawn({ charter: "child", parentId: parent });
      const pr = "github:dummy-org/dummy-repo/pulls/12";
      mesh.subscribeEventSource("github:dummy-org/dummy-repo", "root", "root");
      mesh.addEventSourceSubscriber(pr, child, child);

      expect(() => mesh.retire(child)).toThrow(RetirementBlockedError);
      expect(() => mesh.retire(child, { force: true })).toThrow(RetirementBlockedError);
      expect(registry.get(child)?.status).toBe("active");

      // A peer of the parent has no say over the child's subscription.
      const peer = mesh.spawn({ charter: "peer", parentId: "root" });
      expect(() => mesh.removeEventSourceSubscriber(pr, child, peer)).toThrow(
        /may only unsubscribe itself or its descendants/
      );
      expect(() => mesh.retire(child)).toThrow(RetirementBlockedError);

      mesh.removeEventSourceSubscriber(pr, child, parent);
      expect(mesh.retirementBlockers(child).subscriptions).toEqual([]);
      expect(() => mesh.retire(child)).not.toThrow();
      expect(registry.get(child)?.status).toBe("retired");
    });

    it("enumerates multiple subscriptions (ownership and direct) and requires disposing all", () => {
      const { mesh, registry } = setup();
      const worker = mesh.spawn({ charter: "worker", parentId: "root" });
      const repo1 = "github:dummy-org/repo-1";
      const repo2 = "github:dummy-org/repo-2";

      mesh.subscribeEventSource(repo1, worker, "root");
      mesh.subscribeEventSource(repo2, "root", "root");
      mesh.addEventSourceSubscriber(repo2, worker, worker);

      const blockers = mesh.retirementBlockers(worker);
      expect(blockers.subscriptions).toEqual(
        expect.arrayContaining([
          { resource: repo1, actorId: worker, kind: "ownership" },
          { resource: repo2, actorId: worker, kind: "subscription" },
        ])
      );
      expect(blockers.subscriptions).toHaveLength(2);

      expect(() => mesh.retire(worker)).toThrow(RetirementBlockedError);

      // Disposing one is not enough
      mesh.unsubscribeEventSource(repo1, worker, "2026-01-01T00:00:00Z");
      expect(() => mesh.retire(worker)).toThrow(RetirementBlockedError);
      expect(registry.get(worker)?.status).toBe("active");

      // Disposing the second allows retirement
      mesh.removeEventSourceSubscriber(repo2, worker);
      expect(() => mesh.retire(worker)).not.toThrow();
      expect(registry.get(worker)?.status).toBe("retired");
    });

    it("unblocks retirement when delegated event source is reclaimed or transferred", () => {
      const { mesh, registry } = setup();
      const parent = mesh.spawn({ charter: "parent", parentId: "root" });
      const child = mesh.spawn({ charter: "child", parentId: parent });
      const pr = "github:dummy-org/dummy-repo/pulls/10";

      mesh.subscribeEventSource("github:dummy-org/dummy-repo", parent, "root");
      mesh.delegateEventSource(pr, child, parent);

      expect(() => mesh.retire(child)).toThrow(RetirementBlockedError);
      expect(registry.get(child)?.status).toBe("active");

      // Reclaim by parent unblocks child retirement
      mesh.reclaimEventSource(pr, parent);
      expect(() => mesh.retire(child)).not.toThrow();
      expect(registry.get(child)?.status).toBe("retired");
    });

    it("blocks ancestor retirement when a descendant holds an active subscription", () => {
      const { mesh, registry } = setup();
      const parent = mesh.spawn({ charter: "parent", parentId: "root" });
      const child = mesh.spawn({ charter: "child", parentId: parent });
      const repo = "github:dummy-org/dummy-repo";

      mesh.subscribeEventSource(repo, child, "root");

      expect(() => mesh.retire(parent)).toThrow(RetirementBlockedError);
      try {
        mesh.retire(parent);
      } catch (err) {
        expect(err).toBeInstanceOf(RetirementBlockedError);
        const blocked = err as RetirementBlockedError;
        expect(blocked.blockers.subscriptions).toEqual([
          { resource: repo, actorId: child, kind: "ownership" },
        ]);
        expect(blocked.message).toContain(`cannot retire ${parent}`);
        expect(blocked.message).toContain(`${repo} [ownership] held by ${child}`);
      }

      // Preflight fail-closed: neither parent nor child is retired
      expect(registry.get(parent)?.status).toBe("active");
      expect(registry.get(child)?.status).toBe("active");

      // Once child subscription is unsubscribed, parent retirement cascades cleanly
      mesh.unsubscribeEventSource(repo, child, "2026-01-01T00:00:00Z");
      expect(() => mesh.retire(parent)).not.toThrow();
      expect(registry.get(parent)?.status).toBe("retired");
      expect(registry.get(child)?.status).toBe("retired");
    });

    it("formats combined blockers across obligations, messages, and subscriptions", () => {
      const inFuture = (): string => new Date(Date.now() + 100_000).toISOString();
      const owned = new Map<string, LiveObligationSummary[]>();
      const { mesh, registry } = setup({
        obligations: {
          findLiveByExternalRef: () => null,
          listLiveOwnedBy: (ownerId) => owned.get(ownerId) ?? [],
        },
      });
      const worker = mesh.spawn({ charter: "worker", parentId: "root" });
      const peer = mesh.spawn({ charter: "peer", parentId: "root" });
      const repo = "github:dummy-org/dummy-repo";

      owned.set(worker, [{ id: "ob-combo", status: "ready", title: "review pr" }]);
      mesh.sendMessage(peer, "ping", worker, undefined, inFuture());
      mesh.subscribeEventSource(repo, worker, "root");

      expect(() => mesh.retire(worker)).toThrow(RetirementBlockedError);
      try {
        mesh.retire(worker);
      } catch (err) {
        expect(err).toBeInstanceOf(RetirementBlockedError);
        const blocked = err as RetirementBlockedError;
        expect(blocked.blockers.obligations).toHaveLength(1);
        expect(blocked.blockers.messages).toHaveLength(1);
        expect(blocked.blockers.subscriptions).toHaveLength(1);

        expect(blocked.message).toContain("1 live obligation(s) owned in its subtree");
        expect(blocked.message).toContain("ob-combo");
        expect(blocked.message).toContain("1 pending scheduled message(s)");
        expect(blocked.message).toContain("1 live event subscription(s) owned in its subtree");
        expect(blocked.message).toContain(`${repo} [ownership] held by ${worker}`);
      }

      expect(registry.get(worker)?.status).toBe("active");
    });

    it("does not allow force: true to bypass subscription blockers", () => {
      const { mesh, registry } = setup();
      const worker = mesh.spawn({ charter: "worker", parentId: "root" });
      const repo = "github:dummy-org/dummy-repo";

      mesh.subscribeEventSource(repo, worker, "root");

      expect(() => mesh.retire(worker, { force: true })).toThrow(RetirementBlockedError);
      expect(registry.get(worker)?.status).toBe("active");

      mesh.unsubscribeEventSource(repo, worker, "2026-01-01T00:00:00Z");
      expect(() => mesh.retire(worker, { force: true })).not.toThrow();
      expect(registry.get(worker)?.status).toBe("retired");
    });
  });

  // NOTE(MEK-Org/rusa#169): "canonicalizes antigravity effort on spawn,
  // update, and restart" used to live here, exercising ActorMesh's own
  // parsing of legacy Codex/Antigravity model-pin syntax (e.g. "Gemini 3.7
  // Flash (High)") through scalar provider/model/effort fields on spawn and
  // setActorModel. ActorMesh no longer does that parsing itself — every
  // modelConfig entry is opaque to it unless a validateSpawn/validateModel
  // hook is wired in. The underlying canonicalization behavior
  // (normalizeModelEffortSelection / parseCodexModel) is covered directly in
  // src/providers/reasoning-effort.test.ts and src/providers/antigravity.test.ts,
  // and persistence of a canonicalized modelConfig across a restart is
  // covered in actor-mesh-restart-persistence.test.ts. Removed rather than
  // rewritten.

  describe("resolveDirectChildHandle and getActorHandle (#323)", () => {
    it("resolves a direct child by handle case-insensitively and with trimming", () => {
      const { mesh } = setup();
      const parent = mesh.spawn({ charter: "parent", parentId: "root" });
      const child = mesh.spawn({ charter: "child", parentId: parent });
      const handle = mesh.getActorHandle(child);

      const resolved = mesh.resolveDirectChildHandle(parent, `  ${handle.toUpperCase()}  `);
      expect(resolved.id).toBe(child);
      expect(resolved.parentId).toBe(parent);
    });

    it("fails when resolving with a blank or whitespace-only handle", () => {
      const { mesh } = setup();
      const parent = mesh.spawn({ charter: "parent", parentId: "root" });
      mesh.spawn({ charter: "child", parentId: parent });

      expect(() => mesh.resolveDirectChildHandle(parent, "   ")).toThrow(
        /child handle must not be blank/
      );
    });

    it("fails when resolving an unknown child handle", () => {
      const { mesh } = setup();
      const parent = mesh.spawn({ charter: "parent", parentId: "root" });
      mesh.spawn({ charter: "child", parentId: parent });

      expect(() => mesh.resolveDirectChildHandle(parent, "non-existent-handle")).toThrow(
        /unknown child handle: "non-existent-handle"/
      );
    });

    it("refuses to resolve children belonging to a different parent", () => {
      const { mesh } = setup();
      const parentA = mesh.spawn({ charter: "parent A", parentId: "root" });
      const childA = mesh.spawn({ charter: "child A", parentId: parentA });
      const handleA = mesh.getActorHandle(childA);

      const parentB = mesh.spawn({ charter: "parent B", parentId: "root" });

      expect(() => mesh.resolveDirectChildHandle(parentB, handleA)).toThrow(
        new RegExp(`unknown child handle: "${handleA}"`)
      );
    });

    it("fails when direct children have ambiguous duplicate handles", () => {
      const { mesh } = setup({
        handleForId: (id) => {
          if (id === "t2" || id === "t3") return "twin-badger";
          return id;
        },
      });

      const parent = mesh.spawn({ charter: "parent", parentId: "root" });
      const child1 = mesh.spawn({ charter: "child 1", parentId: parent });
      const child2 = mesh.spawn({ charter: "child 2", parentId: parent });
      expect(mesh.getActorHandle(child1)).toBe("twin-badger");
      expect(mesh.getActorHandle(child2)).toBe("twin-badger");

      expect(() => mesh.resolveDirectChildHandle(parent, "twin-badger")).toThrow(
        /ambiguous child handle "twin-badger": matches multiple child threads/
      );
    });

    it("ignores retired children so handle collisions with retired siblings do not cause ambiguity", () => {
      const { mesh, registry } = setup({
        handleForId: (id) => {
          if (id === "t2" || id === "t3") return "twin-badger";
          return id;
        },
      });

      const parent = mesh.spawn({ charter: "parent", parentId: "root" });
      const child1 = mesh.spawn({ charter: "child 1", parentId: parent });
      const child2 = mesh.spawn({ charter: "child 2", parentId: parent });
      expect(mesh.getActorHandle(child1)).toBe("twin-badger");
      expect(mesh.getActorHandle(child2)).toBe("twin-badger");

      // When child1 is retired, resolving "twin-badger" resolves cleanly to active child2
      mesh.retire(child1);
      expect(registry.get(child1)?.status).toBe("retired");
      expect(registry.get(child2)?.status).toBe("active");

      const resolved = mesh.resolveDirectChildHandle(parent, "twin-badger");
      expect(resolved.id).toBe(child2);

      // When child2 is also retired, resolving "twin-badger" throws unknown child handle
      mesh.retire(child2);
      expect(() => mesh.resolveDirectChildHandle(parent, "twin-badger")).toThrow(
        /unknown child handle: "twin-badger"/
      );
    });

    it("refuses setActorModel on retired threads", () => {
      const { mesh } = setup();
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

      mesh.retire(child);
      expect(() =>
        mesh.setActorModel(child, { provider: "claude", model: "claude-opus-4-8" }, parent)
      ).toThrow(new RegExp(`Cannot set model on retired thread: ${child}`));
    });
  });
});

describe("strict obligation handling (#382, #917)", () => {
  let db: Database.Database;
  let repo: ObligationRepository;
  let inboxStore: ReturnType<typeof createMemoryInboxStore>;

  beforeEach(() => {
    db = new Database(":memory:");
    runMigrations(db);
    repo = new ObligationRepository(db);
    inboxStore = createMemoryInboxStore();
  });

  afterEach(() => db.close());

  function strictMesh(
    events?: MeshEventSink,
    completedFocusEntryCounts?: ActorMeshOptions["completedFocusEntryCounts"]
  ) {
    const fixture = setup({
      events,
      completedFocusEntryCounts,
      inboxStore,
      closure: repo,
      obligations: {
        findLiveByExternalRef: (ref) => repo.findLiveByExternalRef(ref),
        get: (id) => repo.get(id),
        listDirectChildEdges: (parentId) => repo.listDirectChildEdges(parentId),
        listPrerequisiteEdges: (dependentId) => repo.listPrerequisiteEdges(dependentId),
      },
    });
    repo.setActorExists((id) => fixture.registry.get(id)?.status === "active");
    repo.setPrincipalKind((id) =>
      id === "system:mesh"
        ? "system"
        : id === TEST_USER_ID
          ? "user"
          : fixture.registry.get(id)
            ? "actor"
            : undefined
    );
    return fixture;
  }

  async function selectHead(
    mesh: ActorMesh,
    actorId: string,
    obligationId: string
  ): Promise<string> {
    await mesh.deliverReadyHeadAttention(actorId, { id: obligationId, intent: "handle it" }, null);
    await mesh.actorQueued(actorId, { responsive: false, mode: "ordinary" });
    const entry = inboxStore.entries.find(
      (candidate) =>
        candidate.actorId === actorId &&
        candidate.payload.type === "obligation.ready_head" &&
        candidate.payload.obligationId === obligationId
    );
    if (!entry) throw new Error("expected ready-head inbox entry");
    mesh.selectInboxEntries(actorId, [entry.id]);
    return entry.id;
  }

  async function selectDirectFocus(
    mesh: ActorMesh,
    actorId: string,
    obligationId: string
  ): Promise<void> {
    mesh.sendMessage(actorId, "focus this obligation", "root");
    await mesh.actorQueued(actorId, { responsive: false, mode: "ordinary" });
    const entry = inboxStore.entries
      .filter(
        (candidate) => candidate.actorId === actorId && candidate.payload.type === "mesh.message"
      )
      .at(-1);
    if (!entry) throw new Error("expected direct-focus inbox entry");
    mesh.selectInboxEntries(actorId, [entry.id], undefined, obligationId);
  }

  async function selectMessage(mesh: ActorMesh, actorId: string): Promise<string> {
    mesh.sendMessage(actorId, "no obligation here", "root");
    await mesh.actorQueued(actorId, { responsive: false, mode: "ordinary" });
    const entry = inboxStore.entries
      .filter(
        (candidate) => candidate.actorId === actorId && candidate.payload.type === "mesh.message"
      )
      .at(-1);
    if (!entry) throw new Error("expected regular-message inbox entry");
    mesh.selectInboxEntries(actorId, [entry.id]);
    return entry.id;
  }

  /**
   * Every closure shortfall the armed run would be rejected for, one per line,
   * decided the way the writer decides it at return (#1289).
   */
  function rejection(mesh: ActorMesh, actorId: string): string {
    const query = mesh.runClosureQuery(actorId);
    const actors = meshRegistries.get(mesh);
    if (!query) return "";
    if (!actors) throw new Error("expected a mesh built by setup()");
    return inboxClosureShortfalls({ obligations: repo, actors }, query)
      .map((shortfall) => shortfall.message)
      .join("\n");
  }

  function worker(mesh: ActorMesh, charter = "worker"): string {
    return mesh.spawn({
      charter,
      parentId: "root",
      modelConfig: { provider: "claude", model: "claude-sonnet-5" },
    });
  }

  it("enforces every worker without enrollment and records an actionable rejection at return", async () => {
    const events: MeshEventInput[] = [];
    const { mesh } = strictMesh((event) => events.push(event));
    const first = worker(mesh, "first");
    const second = worker(mesh, "second");
    repo.create({ id: "strict-head", title: "Strict head", ownerId: first });
    repo.create({ id: "other-head", title: "Other head", ownerId: second });

    await selectHead(mesh, first, "strict-head");
    await selectHead(mesh, second, "other-head");

    expect(rejection(mesh, first)).toMatch(
      /selected head obligation strict-head \("Strict head"\) was not finished or decomposed/
    );
    expect(rejection(mesh, second)).toMatch(
      /selected head obligation other-head \("Other head"\) was not finished or decomposed/
    );
    await mesh.finishInboxRun(first, { successful: true });
    await mesh.finishInboxRun(second, { successful: true });
    expect(events.filter((event) => event.kind === "run_return_rejected")).toEqual([
      expect.objectContaining({
        actorId: first,
        detail: expect.stringContaining("Return rejected for head obligation strict-head"),
        payload: expect.stringContaining('"obligationId":"strict-head"'),
      }),
      expect.objectContaining({
        actorId: second,
        detail: expect.stringContaining("Return rejected for head obligation other-head"),
        payload: expect.stringContaining('"obligationId":"other-head"'),
      }),
    ]);
  });

  it("arms strict handling from the focused obligation status at selection", async () => {
    const { mesh } = strictMesh();

    const directReady = worker(mesh, "direct ready");
    repo.create({ id: "direct-ready", title: "Direct ready", ownerId: directReady });
    await selectDirectFocus(mesh, directReady, "direct-ready");
    expect(mesh.runDisciplineNotice(directReady)).toContain("direct-ready");
    expect(rejection(mesh, directReady)).toMatch(/selected head obligation direct-ready/);

    const directWaiting = worker(mesh, "direct waiting");
    repo.create({ id: "direct-waiting", title: "Direct waiting", ownerId: directWaiting });
    repo.create({ id: "direct-blocker", title: "Direct blocker", ownerId: directWaiting });
    repo.addPrerequisite("direct-waiting", "direct-blocker", "system:mesh");
    await selectDirectFocus(mesh, directWaiting, "direct-waiting");
    expect(mesh.runDisciplineNotice(directWaiting)).toBeUndefined();
    // The selection-time decision remains stable when the focused work becomes ready later.
    repo.setTerminalStatus("direct-blocker", "done", null, null, "system:mesh");
    expect(repo.get("direct-waiting")?.status).toBe("ready");
    expect(rejection(mesh, directWaiting)).toBe("");

    const staleHead = worker(mesh, "stale ready-head");
    repo.create({ id: "stale-head", title: "Stale head", ownerId: staleHead });
    await mesh.deliverReadyHeadAttention(staleHead, { id: "stale-head", intent: "stale" }, null);
    repo.create({
      id: "already-waiting-child",
      parentId: "stale-head",
      title: "Already waiting child",
      ownerId: staleHead,
      creatorId: staleHead,
    });
    expect(repo.get("stale-head")?.status).toBe("waiting");
    await mesh.actorQueued(staleHead, { responsive: false, mode: "ordinary" });
    const staleEntry = inboxStore.entries.find(
      (candidate) =>
        candidate.actorId === staleHead &&
        candidate.payload.type === "obligation.ready_head" &&
        candidate.payload.obligationId === "stale-head"
    );
    if (!staleEntry) throw new Error("expected stale ready-head inbox entry");
    mesh.selectInboxEntries(staleHead, [staleEntry.id]);
    expect(mesh.runDisciplineNotice(staleHead)).toBeUndefined();
    expect(rejection(mesh, staleHead)).toBe("");

    const currentHead = worker(mesh, "current ready-head");
    repo.create({ id: "current-head", title: "Current head", ownerId: currentHead });
    await selectHead(mesh, currentHead, "current-head");
    expect(mesh.runDisciplineNotice(currentHead)).toContain("current-head");
    expect(rejection(mesh, currentHead)).toMatch(/selected head obligation current-head/);
  });

  it("unions selected ready heads with owned direct focus without arming foreign focus", async () => {
    const { mesh } = strictMesh();
    const subject = worker(mesh, "union subject");
    const other = worker(mesh, "other owner");
    repo.create({ id: "selected-head", title: "Selected head", ownerId: subject });
    repo.create({ id: "owned-direct", title: "Owned direct", ownerId: subject });
    repo.create({ id: "foreign-direct", title: "Foreign direct", ownerId: other });

    // An explicit foreign focus cannot replace the selected head's closure
    // requirement. It remains resolver context, not this actor's commitment.
    await mesh.deliverReadyHeadAttention(subject, { id: "selected-head", intent: "head" }, null);
    await mesh.actorQueued(subject, { responsive: false, mode: "ordinary" });
    const headEntry = inboxStore.entries.find(
      (entry) =>
        entry.actorId === subject &&
        entry.payload.type === "obligation.ready_head" &&
        entry.payload.obligationId === "selected-head"
    );
    if (!headEntry) throw new Error("expected selected ready-head entry");
    mesh.selectInboxEntries(subject, [headEntry.id], undefined, "foreign-direct");
    expect(mesh.runDisciplineNotice(subject)).toContain("selected-head");
    expect(mesh.runDisciplineNotice(subject)).not.toContain("foreign-direct");
    expect(rejection(mesh, subject)).toMatch(/selected head obligation selected-head/);
    mesh.abandonInboxRun(subject);

    // When both are owned and ready, each selection-time focus remains armed.
    await mesh.deliverReadyHeadAttention(subject, { id: "selected-head", intent: "head" }, null);
    await mesh.actorQueued(subject, { responsive: false, mode: "ordinary" });
    const secondHeadEntry = inboxStore.entries
      .filter(
        (entry) =>
          entry.actorId === subject &&
          entry.payload.type === "obligation.ready_head" &&
          entry.payload.obligationId === "selected-head" &&
          !entry.handledAt
      )
      .at(-1);
    if (!secondHeadEntry) throw new Error("expected second selected ready-head entry");
    mesh.selectInboxEntries(subject, [secondHeadEntry.id], undefined, "owned-direct");
    repo.setTerminalStatus("selected-head", "done", null, null, subject);
    expect(rejection(mesh, subject)).toMatch(/selected head obligation owned-direct/);
    repo.setTerminalStatus("owned-direct", "done", null, null, subject);
    expect(rejection(mesh, subject)).toBe("");
  });

  it("does not arm a ready head reassigned to another actor before selection", async () => {
    const { mesh } = strictMesh();
    const formerOwner = worker(mesh, "former owner");
    const newOwner = worker(mesh, "new owner");
    repo.create({ id: "moved-head", title: "Moved head", ownerId: formerOwner });
    await mesh.deliverReadyHeadAttention(formerOwner, { id: "moved-head", intent: "moved" }, null);
    await mesh.actorQueued(formerOwner, { responsive: false, mode: "ordinary" });
    const movedEntry = inboxStore.entries.find(
      (entry) =>
        entry.actorId === formerOwner &&
        entry.payload.type === "obligation.ready_head" &&
        entry.payload.obligationId === "moved-head"
    );
    if (!movedEntry) throw new Error("expected moved ready-head entry");

    // The durable entry outlives the transfer; the row stays ready, but it is
    // now the new owner's commitment, not the former owner's.
    repo.reassign("moved-head", newOwner, "root");
    expect(repo.get("moved-head")?.status).toBe("ready");
    mesh.selectInboxEntries(formerOwner, [movedEntry.id]);
    expect(mesh.runDisciplineNotice(formerOwner)).toBeUndefined();
    expect(rejection(mesh, formerOwner)).toBe("");
  });

  it("accepts terminal exits and a worker-created live child", async () => {
    const { mesh } = strictMesh();
    for (const [id, terminal] of [
      ["done", "done"],
      ["cancelled", "cancelled"],
      ["scheduled", "scheduled"],
    ] as const) {
      const subject = worker(mesh, id);
      repo.create({ id, title: id, ownerId: subject });
      await selectHead(mesh, subject, id);
      if (terminal === "scheduled") {
        repo.setRecurrence(id, { policy: "cron", cronExpr: "0 0 * * *" }, "system:mesh");
        repo.setTerminalStatus(id, "done", null, null, "system:mesh");
      } else {
        repo.setTerminalStatus(id, terminal, null, null, "system:mesh");
      }
      expect(rejection(mesh, subject)).toBe("");
    }

    const subject = worker(mesh, "decomposer");
    repo.create({ id: "parent", title: "Parent", ownerId: subject });
    await selectHead(mesh, subject, "parent");
    repo.create({
      id: "child",
      parentId: "parent",
      title: "Child",
      ownerId: subject,
      creatorId: subject,
    });
    expect(rejection(mesh, subject)).toBe("");
  });

  it("rejects an other-authored child after ready selection, but accepts a newly added unmet prerequisite", async () => {
    const { mesh } = strictMesh();
    const subject = worker(mesh);
    repo.create({ id: "parent", title: "Parent", ownerId: subject });
    await selectHead(mesh, subject, "parent");
    repo.create({
      id: "other-child",
      parentId: "parent",
      title: "Other child",
      ownerId: subject,
      creatorId: "another-actor",
    });
    expect(rejection(mesh, subject)).toMatch(/pre-existing work/);

    repo.create({ id: "review", title: "Review", ownerId: TEST_USER_ID });
    repo.addPrerequisite("parent", "review", "system:mesh");
    expect(rejection(mesh, subject)).toBe("");
  });

  it("does not accept a cancelled prerequisite and clears enforcement on an abandoned run", async () => {
    const { mesh } = strictMesh();
    const subject = worker(mesh);
    repo.create({ id: "first", title: "First", ownerId: subject });
    await selectHead(mesh, subject, "first");
    repo.create({ id: "cancelled-gate", title: "Cancelled gate", ownerId: subject });
    repo.setTerminalStatus("cancelled-gate", "cancelled", null, null, "system:mesh");
    repo.addPrerequisite("first", "cancelled-gate", "system:mesh");
    expect(rejection(mesh, subject)).toMatch(/pre-existing work/);

    mesh.abandonInboxRun(subject);
    expect(rejection(mesh, subject)).toBe("");
    expect(mesh.runDisciplineNotice(subject)).toBeUndefined();

    // The next selection arms only its own head, not the abandoned one.
    repo.create({ id: "after-failure", title: "After failure", ownerId: subject });
    await selectHead(mesh, subject, "after-failure");
    expect(rejection(mesh, subject)).toMatch(/selected head obligation after-failure/);
    expect(rejection(mesh, subject)).not.toMatch(/first/);
  });

  /**
   * The handoff surface a worker actually has (#420): its own obligations MCP
   * with the production owner-or-ancestor policy over the mesh's real ancestry
   * and the production owner resolver over the registry.
   */
  async function obligationsMcpFor(
    mesh: ActorMesh,
    registry: InMemoryActorRepository,
    actorId: string
  ): Promise<Client> {
    const server = createObligationsMcpServer(obligationStore(db, repo), actorId, {
      resolveOwner: (raw) =>
        resolveObligationOwner(registry, raw, {
          get: (id) =>
            id === TEST_USER_ID
              ? { kind: "user", id, email: "user@example.test", createdAt: "t" }
              : undefined,
        }),
      canManage: (callerId, obligation) =>
        canManageObligation(callerId, obligation, mesh.isAncestorOf.bind(mesh)),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "strict-handoff", version: "0.0.0" });
    await client.connect(clientTransport);
    return client;
  }

  async function callTool(client: Client, name: string, args: Record<string, unknown>) {
    return (await client.callTool({ name, arguments: args })) as { isError?: boolean };
  }

  /** Route repository head transitions the way runStart's readyHeadSink does. */
  function wireLiveReadyHeads(mesh: ActorMesh): void {
    repo.setActorExists((id) => mesh.isLiveActor(id));
    repo.setReadyHeadListener(async ({ ownerId, epoch, head, previousHeadId, sequence }) => {
      await mesh.deliverReadyHeadAttention(
        ownerId,
        head === null ? null : { id: head.id, intent: head.intent },
        previousHeadId,
        sequence,
        epoch
      );
    });
  }

  function headEntries(actorId: string, obligationId: string) {
    return inboxStore.entries.filter(
      (entry) =>
        entry.actorId === actorId &&
        entry.payload.type === "obligation.ready_head" &&
        entry.payload.obligationId === obligationId
    );
  }

  /** Select the latest head attention already delivered, without injecting any. */
  async function selectDeliveredHead(
    mesh: ActorMesh,
    actorId: string,
    obligationId: string
  ): Promise<void> {
    await mesh.actorQueued(actorId, { responsive: false, mode: "ordinary" });
    const entry = headEntries(actorId, obligationId).at(-1);
    if (!entry) throw new Error(`expected delivered ready-head attention for ${actorId}`);
    mesh.selectInboxEntries(actorId, [entry.id]);
  }

  it("hands a strict head to a sibling over the real obligations MCP, delivers it live, and accepts the transfer back", async () => {
    const { mesh, registry } = strictMesh();
    wireLiveReadyHeads(mesh);
    const reviewer = worker(mesh, "reviewer");
    const implementer = worker(mesh, "implementer");
    const reviewerMcp = await obligationsMcpFor(mesh, registry, reviewer);
    const implementerMcp = await obligationsMcpFor(mesh, registry, implementer);

    // Attention arrives through the production listener, not an injection.
    repo.create({ id: "review", title: "Review", ownerId: reviewer });
    await selectDeliveredHead(mesh, reviewer, "review");

    // Checkpoint first, reassign second: the reviewer and implementer are
    // siblings, so the owner-or-ancestor policy admits the reviewer's write
    // only while it still owns the head.
    expect(
      (
        await callTool(reviewerMcp, "set_checkpoint", {
          id: "review",
          checkpoint: "Findings recorded; implementer should correct the patch.",
        })
      ).isError
    ).toBeFalsy();
    expect(
      (await callTool(reviewerMcp, "reassign_obligation", { id: "review", owner_id: implementer }))
        .isError
    ).toBeFalsy();
    expect(
      (await callTool(reviewerMcp, "set_checkpoint", { id: "review", checkpoint: "too late" }))
        .isError
    ).toBe(true);

    // The committed transition reached the recipient's durable inbox in this
    // process, before the outgoing run ended and with no restart.
    expect(headEntries(implementer, "review")).toHaveLength(1);

    expect(rejection(mesh, reviewer)).toBe("");
    await mesh.finishInboxRun(reviewer);
    expect(repo.get("review")).toMatchObject({
      id: "review",
      ownerId: implementer,
      status: "ready",
      checkpointBy: reviewer,
    });
    expect(repo.listDirectChildEdges("review")).toEqual([]);

    // Correction and re-review: the same obligation travels back the same way,
    // as a second, distinct wake for the reviewer.
    expect(headEntries(reviewer, "review")).toHaveLength(1);
    await selectDeliveredHead(mesh, implementer, "review");
    expect(
      (
        await callTool(implementerMcp, "set_checkpoint", {
          id: "review",
          checkpoint: "Corrections are ready; reviewer should re-review.",
        })
      ).isError
    ).toBeFalsy();
    expect(
      (await callTool(implementerMcp, "reassign_obligation", { id: "review", owner_id: reviewer }))
        .isError
    ).toBeFalsy();
    expect(headEntries(reviewer, "review")).toHaveLength(2);
    expect(rejection(mesh, implementer)).toBe("");
    expect(repo.get("review")).toMatchObject({
      id: "review",
      ownerId: reviewer,
      status: "ready",
      checkpointBy: implementer,
    });
    expect(repo.listDirectChildEdges("review")).toEqual([]);
  });

  it("recovers a handed-off head into the recipient's queue after the process is interrupted before delivery", async () => {
    const { mesh, registry } = strictMesh();
    const reviewer = worker(mesh, "reviewer");
    const implementer = worker(mesh, "implementer");
    repo.create({ id: "review", title: "Review", ownerId: reviewer });
    await selectHead(mesh, reviewer, "review");
    repo.setCheckpoint("review", "Findings recorded; implementer should correct.", reviewer);
    // No listener is wired: the row and head transition commit, and the
    // process dies before anything reaches the recipient's inbox.
    repo.reassign("review", implementer, reviewer);
    expect(rejection(mesh, reviewer)).toBe("");
    expect(headEntries(implementer, "review")).toHaveLength(0);

    // Rebuild the mesh and recover the recipient's head from the durable
    // transition, exactly as boot reconciliation does.
    const resumed = setup({
      actors: registry,
      inboxStore,
      closure: repo,
      obligations: {
        findLiveByExternalRef: (ref) => repo.findLiveByExternalRef(ref),
        get: (id) => repo.get(id),
        listDirectChildEdges: (parentId) => repo.listDirectChildEdges(parentId),
        listPrerequisiteEdges: (dependentId) => repo.listPrerequisiteEdges(dependentId),
      },
    });
    resumed.mesh.rehydrateAll();
    await resumed.mesh.reconcileReadyHeads(repo);
    expect(headEntries(implementer, "review")).toHaveLength(1);
    expect(repo.get("review")).toMatchObject({ ownerId: implementer, status: "ready" });
  });

  it("rejects a handoff carrying a checkpoint from an earlier run, or one this actor did not own at selection", async () => {
    const { mesh, registry } = strictMesh();
    wireLiveReadyHeads(mesh);
    const source = worker(mesh, "source");
    const recipient = worker(mesh, "recipient");
    const sourceMcp = await obligationsMcpFor(mesh, registry, source);

    // Run 1: checkpoint, then leave legally on a new unmet prerequisite.
    repo.create({ id: "stale", title: "Stale standing", ownerId: source });
    await selectDeliveredHead(mesh, source, "stale");
    expect(
      (
        await callTool(sourceMcp, "set_checkpoint", {
          id: "stale",
          checkpoint: "Round one: waiting on the gate.",
        })
      ).isError
    ).toBeFalsy();
    repo.create({ id: "gate", title: "Gate", ownerId: recipient });
    repo.addPrerequisite("stale", "gate", source);
    expect(rejection(mesh, source)).toBe("");
    await mesh.finishInboxRun(source);

    // The gate clears and the head comes back to the source. Run 2 hands it off
    // without saying where round two stands: the standing it carries describes
    // the previous run, so the transfer is not a checkpointed handoff.
    repo.setTerminalStatus("gate", "done", null, null, recipient);
    await selectDeliveredHead(mesh, source, "stale");
    expect(
      (await callTool(sourceMcp, "reassign_obligation", { id: "stale", owner_id: recipient }))
        .isError
    ).toBeFalsy();
    expect(rejection(mesh, source)).toMatch(/left over from before this run/);
    mesh.abandonInboxRun(source);

    // Attention was delivered while the source owned the head, but an ancestor
    // moved it before the source selected. Selection arms only a head this
    // actor owns (#673), so the stale entry is not the source's commitment and
    // no transfer is attributed to its run.
    repo.create({ id: "moved", title: "Moved before selection", ownerId: source });
    repo.reassign("moved", recipient, "root");
    await mesh.actorQueued(source, { responsive: false, mode: "ordinary" });
    const stale = inboxStore.entries.find(
      (entry) =>
        entry.actorId === source &&
        entry.payload.type === "obligation.ready_head" &&
        entry.payload.obligationId === "moved"
    );
    if (!stale) throw new Error("expected the pre-transfer attention");
    mesh.selectInboxEntries(source, [stale.id]);
    expect(mesh.runDisciplineNotice(source)).toBeUndefined();
    expect(rejection(mesh, source)).toBe("");
  });

  it("records a head unreadable at selection and fails closed on a handoff of it", async () => {
    // A concurrent write can leave a head briefly unreadable exactly when it is
    // selected. Selection still admits it — every other exit is judged from the
    // live row — but the run has no baseline to attribute a transfer to, and a
    // later re-selection must not quietly supply one.
    const unreadable = new Set<string>(["unreadable"]);
    const { mesh } = setup({
      inboxStore,
      closure: repo,
      obligations: {
        findLiveByExternalRef: (ref) => repo.findLiveByExternalRef(ref),
        get: (id) => (unreadable.has(id) ? null : repo.get(id)),
        listDirectChildEdges: (parentId) => repo.listDirectChildEdges(parentId),
        listPrerequisiteEdges: (dependentId) => repo.listPrerequisiteEdges(dependentId),
      },
    });
    const source = worker(mesh, "source");
    const recipient = worker(mesh, "recipient");

    repo.create({ id: "unreadable", title: "Unreadable at selection", ownerId: source });
    await selectHead(mesh, source, "unreadable");

    // The row reads again and the same head is selected a second time inside
    // this run: the null baseline stands, so the handoff still has nothing to
    // be attributed to.
    unreadable.delete("unreadable");
    await mesh.deliverReadyHeadAttention(source, { id: "unreadable", intent: "handle it" }, null);
    const reselected = inboxStore.entries
      .filter(
        (entry) =>
          entry.actorId === source &&
          entry.payload.type === "obligation.ready_head" &&
          entry.payload.obligationId === "unreadable"
      )
      .at(-1);
    if (!reselected) throw new Error("expected a second ready-head entry");
    mesh.selectInboxEntries(source, [reselected.id]);
    repo.setCheckpoint("unreadable", "Standing recorded for the recipient.", source);
    repo.reassign("unreadable", recipient, source);
    expect(rejection(mesh, source)).toMatch(/could not be read when selected/);
    mesh.abandonInboxRun(source);

    // The same unreadable selection still leaves the other exits open.
    unreadable.add("closed");
    repo.create({ id: "closed", title: "Closed after an unreadable selection", ownerId: source });
    await selectHead(mesh, source, "closed");
    unreadable.delete("closed");
    repo.setTerminalStatus("closed", "done", null, null, source);
    expect(rejection(mesh, source)).toBe("");
  });

  it("rejects strict handoffs without the outgoing checkpoint or to a recipient nothing will wake", async () => {
    const { mesh, registry } = strictMesh();
    const source = worker(mesh, "source");
    const recipient = worker(mesh, "recipient");
    const retired = worker(mesh, "retired recipient");
    const sourceMcp = await obligationsMcpFor(mesh, registry, source);
    const handoff = async (id: string, ownerId: string) =>
      callTool(sourceMcp, "reassign_obligation", { id, owner_id: ownerId });

    // Missing checkpoint: a real ownership transfer alone remains insufficient.
    repo.create({ id: "missing-checkpoint", title: "Missing checkpoint", ownerId: source });
    await selectHead(mesh, source, "missing-checkpoint");
    expect((await handoff("missing-checkpoint", recipient)).isError).toBeFalsy();
    expect(rejection(mesh, source)).toMatch(/without a checkpoint written by this actor/);
    mesh.abandonInboxRun(source);

    // Self-reassignment is a no-op, even with a fresh checkpoint.
    repo.create({ id: "self", title: "Self handoff", ownerId: source });
    await selectHead(mesh, source, "self");
    repo.setCheckpoint("self", "I cannot hand this off to myself.", source);
    expect((await handoff("self", source)).isError).toBeFalsy();
    expect(rejection(mesh, source)).toMatch(/obligation is still ready/);
    mesh.abandonInboxRun(source);

    // The production owner resolver refuses a retired recipient, so the
    // transfer fails and the source still owns the selected head.
    mesh.retire(retired);
    repo.create({ id: "failed", title: "Failed handoff", ownerId: source });
    await selectHead(mesh, source, "failed");
    repo.setCheckpoint("failed", "Transfer attempt failed; source still owns it.", source);
    expect((await handoff("failed", retired)).isError).toBe(true);
    expect(repo.get("failed")?.ownerId).toBe(source);
    expect(rejection(mesh, source)).toMatch(/obligation is still ready/);
    mesh.abandonInboxRun(source);

    // The operator is a legitimate owner but not an actor any inbox wakes, so
    // handing the head to a human is a question for a person, not a handoff.
    repo.create({ id: "to-human", title: "Human handoff", ownerId: source });
    await selectHead(mesh, source, "to-human");
    repo.setCheckpoint("to-human", "Needs an operator decision.", source);
    expect((await handoff("to-human", "00000000-0000-4000-8000-000000000001")).isError).toBeFalsy();
    expect(rejection(mesh, source)).toMatch(/not an active actor that can be woken/);
    mesh.abandonInboxRun(source);

    // Nothing mints a system owner through the surface; the repository accepts
    // this direct mutation and enforcement still fails closed on it.
    repo.create({ id: "to-system", title: "System handoff", ownerId: source });
    await selectHead(mesh, source, "to-system");
    repo.setCheckpoint("to-system", "Nobody will be woken for this.", source);
    repo.reassign("to-system", "system:mesh", source);
    expect(rejection(mesh, source)).toMatch(/not an active actor that can be woken/);
  });

  it("rejects a handoff to an ancestor that is mid-retirement even though its record still reads active", async () => {
    // Retirement marks each actor retired only on the way back out of the
    // subtree, so the parent still reads active while its child's onRetire
    // fires. A handoff landing there during that window is accepted by the
    // repository and destroyed with the parent.
    let observed: string | null = null;
    let parentStatusDuringTeardown: string | undefined;
    const { mesh, registry } = setup({
      inboxStore,
      closure: repo,
      obligations: {
        findLiveByExternalRef: (ref) => repo.findLiveByExternalRef(ref),
        get: (id) => repo.get(id),
        listDirectChildEdges: (parentId) => repo.listDirectChildEdges(parentId),
        listPrerequisiteEdges: (dependentId) => repo.listPrerequisiteEdges(dependentId),
      },
      onRetire: (record) => {
        if (record.id !== child) return;
        repo.reassign("to-retiring", parent, source);
        parentStatusDuringTeardown = registry.get(parent)?.status;
        observed = rejection(mesh, source) || "accepted";
      },
    });
    const source = worker(mesh, "source");
    const parent = worker(mesh, "retiring parent");
    const child = mesh.spawn({ charter: "retiring child", parentId: parent });
    repo.create({ id: "to-retiring", title: "Handoff into teardown", ownerId: source });
    await selectHead(mesh, source, "to-retiring");
    repo.setCheckpoint("to-retiring", "Handing this to the parent.", source);

    mesh.retire(parent);
    expect(parentStatusDuringTeardown).toBe("active");
    expect(observed).toMatch(/not an active actor that can be woken/);
  });

  it("resolves the root alias for both the recipient and the selection-time owner", async () => {
    // Production keys root's record by a minted instance id while callers and
    // repository rows may still say "root"; the predicate resolves the alias
    // the same way reconciliation and ancestry do.
    const rootId = "root-3f1a";
    const { mesh, registry } = setup({
      rootId,
      inboxStore,
      closure: repo,
      obligations: {
        findLiveByExternalRef: (ref) => repo.findLiveByExternalRef(ref),
        get: (id) => repo.get(id),
        listDirectChildEdges: (parentId) => repo.listDirectChildEdges(parentId),
        listPrerequisiteEdges: (dependentId) => repo.listPrerequisiteEdges(dependentId),
      },
    });
    const source = worker(mesh, "source");
    const sourceMcp = await obligationsMcpFor(mesh, registry, source);

    // Over the MCP, root is addressed by its real id; the literal alias names
    // no record and is refused by the production owner resolver.
    repo.create({ id: "to-root", title: "Escalate to root", ownerId: source });
    await selectHead(mesh, source, "to-root");
    repo.setCheckpoint("to-root", "Needs root's decision; standing recorded.", source);
    expect(
      (await callTool(sourceMcp, "reassign_obligation", { id: "to-root", owner_id: "root" }))
        .isError
    ).toBe(true);
    expect(
      (await callTool(sourceMcp, "reassign_obligation", { id: "to-root", owner_id: rootId }))
        .isError
    ).toBeFalsy();
    expect(rejection(mesh, source)).toBe("");
    await mesh.finishInboxRun(source);

    // A row that says "root" — written by a surface that still uses the legacy
    // address — is the same active recipient, not an unknown actor.
    repo.create({ id: "to-root-alias", title: "Escalate to root alias", ownerId: source });
    await selectHead(mesh, source, "to-root-alias");
    repo.setCheckpoint("to-root-alias", "Standing recorded for root.", source);
    repo.reassign("to-root-alias", "root", source);
    expect(rejection(mesh, source)).toBe("");
    await mesh.finishInboxRun(source);

    // Symmetrically, a head whose row names root by its alias was owned by
    // root at selection, so root itself can hand it down. Root is held to the
    // same closure as any worker — no enrollment, no exemption (#917).
    repo.create({ id: "from-root", title: "Delegated by root", ownerId: "root" });
    await selectHead(mesh, rootId, "from-root");
    expect(mesh.runDisciplineNotice(rootId)).toContain("from-root");
    expect(rejection(mesh, rootId)).toMatch(/selected head obligation from-root/);
    repo.setCheckpoint("from-root", "Standing recorded; worker should take it.", rootId);
    repo.reassign("from-root", source, "root");
    expect(rejection(mesh, rootId)).toBe("");
  });

  it("does not constrain runs selected from regular messages rather than head attention", async () => {
    const { mesh } = strictMesh();
    const subject = worker(mesh);

    repo.create({ id: "ob-unrelated", title: "Unrelated Task", ownerId: subject });
    mesh.sendMessage(subject, "general message", "root");
    await mesh.actorQueued(subject, { responsive: false, mode: "ordinary" });
    const msgEntry = inboxStore.entries.find(
      (e) => e.actorId === subject && e.payload.type === "mesh.message"
    );
    if (!msgEntry) throw new Error("expected message inbox entry");
    mesh.selectInboxEntries(subject, [msgEntry.id]);

    expect(rejection(mesh, subject)).toBe("");
    await mesh.finishInboxRun(subject);
  });

  it("evaluates standing/apex nodes when re-readied, and accepts question child for operator continuation", async () => {
    const { mesh } = strictMesh();
    const subject = worker(mesh);

    repo.create({ id: "standing-effort", title: "Standing Maintenance", ownerId: subject });
    repo.create({
      id: "initial-child",
      parentId: "standing-effort",
      title: "Initial Task",
      ownerId: subject,
      creatorId: subject,
    });

    repo.setTerminalStatus("initial-child", "done", null, null, "system:mesh");
    expect(repo.get("standing-effort")?.status).toBe("ready");

    await selectHead(mesh, subject, "standing-effort");

    expect(rejection(mesh, subject)).toMatch(
      /selected head obligation standing-effort \("Standing Maintenance"\) was not finished or decomposed/
    );

    repo.create({
      id: "standing-question",
      parentId: "standing-effort",
      title: "More work needed under standing maintenance?",
      ownerId: "00000000-0000-4000-8000-000000000001",
      creatorId: subject,
    });
    expect(repo.get("standing-effort")?.status).toBe("waiting");

    expect(rejection(mesh, subject)).toBe("");
    await mesh.finishInboxRun(subject);
  });

  it("records only the closure's committed shortfalls when its write committed but an effect failed (#1289)", async () => {
    const events: MeshEventInput[] = [];
    const { mesh } = strictMesh((event) => events.push(event));
    const closed = worker(mesh, "closed");
    const open = worker(mesh, "open");
    repo.create({ id: "closed-head", title: "Closed head", ownerId: closed });
    repo.create({ id: "open-head", title: "Open head", ownerId: open });
    await selectHead(mesh, closed, "closed-head");
    await selectHead(mesh, open, "open-head");
    repo.setTerminalStatus("closed-head", "done", null, null, closed);

    // The closure write commits and answers, then one of its effects fails.
    const meshWriter = (mesh as unknown as { writer: Pick<MeshObligationWriter, "write"> }).writer;
    const committedWrites: string[] = [];
    (mesh as unknown as { writer: Pick<MeshObligationWriter, "write"> }).writer = {
      write: (async (op: string, input: unknown) => {
        const result = await meshWriter.write(op as never, input as never);
        if (op !== "obligations.closureShortfalls") return result;
        committedWrites.push(op);
        throw new MeshWriteCommittedError(
          `write ${op} committed, but 1 of its 1 effects failed to deliver`,
          {
            result,
            failures: [new Error("attention append failed")],
          }
        );
      }) as Pick<MeshObligationWriter, "write">["write"],
    };

    await mesh.finishInboxRun(closed, { successful: true });
    await mesh.finishInboxRun(open, { successful: true });

    expect(committedWrites).toHaveLength(2);
    const rejected = events.filter((event) => event.kind === "run_return_rejected");
    expect(rejected).toEqual([
      expect.objectContaining({
        actorId: open,
        detail: expect.stringContaining("Return rejected for head obligation open-head"),
      }),
    ]);
    expect(JSON.stringify(rejected)).not.toContain("closure could not be read");
  });

  it("preserves failed-run handling without a return rejection", async () => {
    const events: MeshEventInput[] = [];
    const { mesh } = strictMesh((event) => events.push(event));
    const subject = worker(mesh);

    repo.create({ id: "ob-crashed", title: "Crashing Task", ownerId: subject });
    await selectHead(mesh, subject, "ob-crashed");

    await expect(mesh.finishInboxRun(subject, { successful: false })).resolves.toBeUndefined();
    expect(repo.get("ob-crashed")?.status).toBe("ready");
    expect(events.some((event) => event.kind === "run_return_rejected")).toBe(false);
  });

  it("preserves head-only notification ordering through the production ready-head listener", () => {
    const { mesh } = strictMesh();
    const subject = worker(mesh);
    // Exactly what runStart wires: repository head transitions route into the
    // mesh's attention delivery. Without this, no repository mutation could
    // ever append an entry and the "no early notification" assertion below
    // would hold even if head routing were broken.
    repo.setReadyHeadListener(async ({ ownerId, epoch, head, previousHeadId, sequence }) => {
      await mesh.deliverReadyHeadAttention(
        ownerId,
        head === null ? null : { id: head.id, intent: head.intent },
        previousHeadId,
        sequence,
        epoch
      );
    });
    const headEntries = () =>
      inboxStore.entries.filter(
        (entry) => entry.actorId === subject && entry.payload.type === "obligation.ready_head"
      );

    repo.create({ id: "head-1", title: "Head 1", ownerId: subject, priority: 10 });
    // The listener — not a manual call — delivered the first head.
    expect(headEntries().map((entry) => entry.payload.obligationId)).toEqual(["head-1"]);

    repo.create({ id: "blocker", title: "Blocker", ownerId: subject, priority: 50 });
    repo.create({ id: "head-2", title: "Head 2", ownerId: subject, priority: 100 });
    repo.addPrerequisite("head-2", "blocker", "system:mesh");
    expect(repo.get("head-2")?.status).toBe("waiting");
    const beforeUnblock = headEntries().length;

    // head-2 goes waiting -> ready behind head-1, which stays the head: the
    // owner's head never changes, so no attention is emitted early.
    repo.setTerminalStatus("blocker", "done", null, null, "system:mesh");
    expect(repo.get("head-2")?.status).toBe("ready");
    expect(headEntries().length).toBe(beforeUnblock);

    // Ordinary later delivery: head-1 finishing makes head-2 the head, and the
    // same production listener path appends it with no manual injection.
    repo.setTerminalStatus("head-1", "done", null, null, "system:mesh");
    expect(headEntries().map((entry) => entry.payload.obligationId)).toEqual(["head-1", "head-2"]);
  });

  it("tells the run its discipline at the selection that arms enforcement, and says nothing to a run that armed nothing", async () => {
    const { mesh } = strictMesh();
    const subject = worker(mesh, "told");
    const control = worker(mesh, "message-only control");
    repo.create({ id: "told-head", title: "Told head", ownerId: subject });

    // Nothing is in force before the selection that arms it.
    expect(mesh.runDisciplineNotice(subject)).toBeUndefined();

    await selectHead(mesh, subject, "told-head");
    await selectMessage(mesh, control);

    const notice = mesh.runDisciplineNotice(subject);
    expect(notice).not.toMatch(/experiment/i);
    expect(notice).toContain("told-head");
    // The exits it names are the exits enforcement accepts, worded once.
    const exits =
      "complete it, cancel it, schedule it, snooze it until a future time with `set_snooze`, add a new unmet prerequisite, create a new live direct child, or write your own current checkpoint and then reassign the still-ready obligation to a distinct active actor";
    expect(notice).toContain(exits);
    expect(rejection(mesh, subject)).toMatch(exits);

    // A run that selected no head is told nothing, and returns unchecked.
    expect(mesh.runDisciplineNotice(control)).toBeUndefined();
    expect(rejection(mesh, control)).toBe("");
  });

  it("names every armed head and holds each of them to a legal exit when one selection arms several", async () => {
    const { mesh } = strictMesh();
    const subject = worker(mesh, "two heads");
    repo.create({ id: "first-head", title: "First head", ownerId: subject });
    repo.create({ id: "second-head", title: "Second head", ownerId: subject });
    await mesh.deliverReadyHeadAttention(subject, { id: "first-head", intent: "first" }, null);
    await mesh.deliverReadyHeadAttention(
      subject,
      { id: "second-head", intent: "second" },
      "first-head"
    );
    await mesh.actorQueued(subject, { responsive: false, mode: "ordinary" });
    const entryIds = inboxStore.entries
      .filter(
        (entry) => entry.actorId === subject && entry.payload.type === "obligation.ready_head"
      )
      .map((entry) => entry.id);
    expect(entryIds).toHaveLength(2);
    mesh.selectInboxEntries(subject, entryIds);

    // One selection, one notice: both heads by id, and the rule stated for
    // every one of them rather than for "that obligation".
    const notice = mesh.runDisciplineNotice(subject);
    expect(notice).toContain("first-head");
    expect(notice).toContain("second-head");
    expect(notice).toMatch(/every selected head/);
    expect(notice).toMatch(/leaves any selected head/);
    expect(notice).not.toMatch(/experiment/i);

    // Finishing one head is not enough: enforcement still names the other.
    repo.setTerminalStatus("first-head", "done", null, null, "system:mesh");
    expect(rejection(mesh, subject)).toMatch(
      /selected head obligation second-head \("Second head"\) was not finished or decomposed/
    );
    repo.setTerminalStatus("second-head", "done", null, null, "system:mesh");
    expect(rejection(mesh, subject)).toBe("");
  });

  it("refuses head selection for every actor, root included, when the mesh has no closure reads", async () => {
    // A partial port — every embedder built before #382 has one — must not
    // quietly skip closure.
    const { mesh } = setup({
      inboxStore,
      obligations: { findLiveByExternalRef: (ref) => repo.findLiveByExternalRef(ref) },
    });
    const subject = worker(mesh, "worker");
    repo.create({ id: "partial-head", title: "Partial head", ownerId: subject });
    repo.create({ id: "partial-root-head", title: "Root head", ownerId: "root" });

    for (const [actorId, obligationId] of [
      [subject, "partial-head"],
      ["root", "partial-root-head"],
    ] as const) {
      await expect(selectHead(mesh, actorId, obligationId)).rejects.toThrow(
        /this mesh has no obligation closure port .* wired, and every head selection is held to strict closure/
      );
      // Nothing was armed and nothing was committed, so no return can pass
      // unchecked on a stale selection either.
      expect(mesh.selectedInboxEntries(actorId)).toEqual([]);
    }

    // A run that selects no head needs no closure reads.
    await expect(selectMessage(mesh, subject)).resolves.toBeDefined();
    expect(rejection(mesh, subject)).toBe("");
  });

  describe("snoozed heads (#722)", () => {
    const T0 = Date.parse("2026-01-01T00:00:00Z");
    const HOUR = 3_600_000;
    let clock: number;

    beforeEach(() => {
      clock = T0;
      repo = new ObligationRepository(db, undefined, () => clock);
      // `rusa start` attaches the host scheduler; without one a snooze is refused.
      repo.setOsScheduler({
        instanceId: "test",
        scheduleObligationActivation: () => {},
        cancelObligationActivation: () => {},
        listObligationActivations: () => [],
        canScheduleAt: () => true,
      });
    });

    function snoozeMesh() {
      return setup({
        inboxStore,
        now: () => new Date(clock).toISOString(),
        closure: repo,
        obligations: {
          findLiveByExternalRef: (ref) => repo.findLiveByExternalRef(ref),
          get: (id) => repo.get(id),
          listDirectChildEdges: (parentId) => repo.listDirectChildEdges(parentId),
          listPrerequisiteEdges: (dependentId) => repo.listPrerequisiteEdges(dependentId),
        },
      });
    }

    it("names snooze as an exit in both the discipline notice and the rejection (#819)", async () => {
      const { mesh } = snoozeMesh();
      const subject = worker(mesh, "told about snooze");
      repo.create({ id: "head", title: "Head", ownerId: subject });
      await selectHead(mesh, subject, "head");
      const snoozeExit = "snooze it until a future time with `set_snooze`";
      expect(mesh.runDisciplineNotice(subject)).toContain(snoozeExit);
      expect(rejection(mesh, subject)).toContain(snoozeExit);
    });

    it("closes a ready head snoozed during the run", async () => {
      const { mesh } = snoozeMesh();
      const subject = worker(mesh, "snoozes mid-run");
      repo.create({ id: "head", title: "Head", ownerId: subject });
      await selectHead(mesh, subject, "head");
      expect(rejection(mesh, subject)).toMatch(/selected head obligation head/);

      repo.writeSnooze("head", new Date(T0 + HOUR).toISOString(), subject);
      expect(rejection(mesh, subject)).toBe("");
    });

    it("closes a directly focused ready obligation snoozed before the run", async () => {
      const { mesh } = snoozeMesh();
      const subject = worker(mesh, "snoozed before");
      repo.create({ id: "deferred", title: "Deferred", ownerId: subject });
      repo.writeSnooze("deferred", new Date(T0 + HOUR).toISOString(), subject);
      await selectDirectFocus(mesh, subject, "deferred");
      expect(rejection(mesh, subject)).toBe("");
    });

    it("closes a waiting head that gained no new work once it is snoozed", async () => {
      const { mesh } = snoozeMesh();
      const subject = worker(mesh, "waiting head");
      const other = worker(mesh, "someone else");
      repo.create({ id: "head", title: "Head", ownerId: subject });
      await selectHead(mesh, subject, "head");
      // Someone else's child makes the head wait without this run decomposing it.
      repo.create({
        id: "theirs",
        parentId: "head",
        title: "Theirs",
        ownerId: other,
        creatorId: other,
      });
      expect(repo.get("head")?.status).toBe("waiting");
      expect(rejection(mesh, subject)).toMatch(/gained neither/);

      repo.writeSnooze("head", new Date(T0 + HOUR).toISOString(), subject);
      expect(rejection(mesh, subject)).toBe("");
      // The snooze defers attention only; the child still blocks the head.
      expect(repo.get("head")?.status).toBe("waiting");
    });

    it("an expired snooze is cleared at return and the ordinary check applies again", async () => {
      const { mesh } = snoozeMesh();
      const subject = worker(mesh, "expires mid-run");
      repo.create({ id: "head", title: "Head", ownerId: subject });
      await selectHead(mesh, subject, "head");
      repo.writeSnooze("head", new Date(T0 + HOUR).toISOString(), subject);

      clock = T0 + HOUR;
      expect(rejection(mesh, subject)).toMatch(/selected head obligation head/);
      expect(repo.get("head")?.snoozedUntil).toBeNull();
      expect(repo.listHistory("head")[0]).toMatchObject({
        mutationKind: "snooze",
        actingPrincipal: "system:mesh",
      });
    });
  });

  describe("closure at successful return (#828)", () => {
    function returningMesh(counts: Map<string, number>) {
      const events: MeshEventInput[] = [];
      const { mesh, registry } = strictMesh(
        (event) => events.push(event),
        () => counts
      );
      // The bounded retry is asserted as the decision to dispatch; the run it
      // would launch is the ordinary retry path covered elsewhere.
      const dispatch = vi.spyOn(mesh, "dispatch").mockResolvedValue(true);
      const rejections = () => events.filter((event) => event.kind === "run_return_rejected");
      /**
       * Why the inbox tool's write would refuse to mark `entryIds` handled,
       * or "" when it would mark them: the mesh's closure question, decided
       * the way the write decides it (#1289).
       */
      const handlingRefusal = (actorId: string, entryIds: string[]) => {
        const closure = mesh.inboxHandlingClosure(actorId, entryIds);
        if (!closure) return "";
        return inboxClosureShortfalls({ obligations: repo, actors: registry }, closure)
          .map((shortfall) => `Cannot mark handled: ${shortfall.message}`)
          .join(" ");
      };
      return { mesh, dispatch, rejections, handlingRefusal };
    }

    it("rejects a return that leaves a selected head as found: the attention stays unhandled, retries once, then escalates", async () => {
      const counts = new Map<string, number>();
      const { mesh, dispatch, rejections, handlingRefusal } = returningMesh(counts);
      const subject = worker(mesh, "returns early");
      repo.create({ id: "left-head", title: "Left head", ownerId: subject });

      const entryId = await selectHead(mesh, subject, "left-head");
      // Delivering the attention woke the actor; only the return's own retry counts below.
      dispatch.mockClear();
      expect(handlingRefusal(subject, [entryId])).toMatch(
        /Cannot mark handled: selected head obligation left-head \("Left head"\) was not finished or decomposed\. Reason: obligation is still ready/
      );
      await mesh.finishInboxRun(subject, { successful: true, runId: "first-return" });

      expect(rejections()).toEqual([
        expect.objectContaining({
          actorId: subject,
          detail: "Return rejected for head obligation left-head: obligation is still ready",
          payload: JSON.stringify({
            obligationId: "left-head",
            title: "Left head",
            reason: "obligation is still ready",
          }),
        }),
      ]);
      expect(inboxStore.read(subject, entryId)?.handledAt).toBeFalsy();
      expect(dispatch).toHaveBeenCalledWith(subject);

      // The retry returns the same way: no new retry state, the existing
      // budget is spent, and the parent is told.
      dispatch.mockClear();
      counts.set(entryId, 1);
      await mesh.actorQueued(subject, { responsive: false, mode: "ordinary" });
      mesh.selectInboxEntries(subject, [entryId]);
      await mesh.finishInboxRun(subject, { successful: true, runId: "retry-return" });

      expect(rejections()).toHaveLength(2);
      expect(inboxStore.read(subject, entryId)?.handledAt).toBeFalsy();
      expect(dispatch).not.toHaveBeenCalledWith(subject);
      const escalation = inboxStore
        .list("root")
        .entries.find((entry) => entry.source === `mesh:mechanical:${subject}`);
      expect(escalation?.payload.status).toBe("exhausted_inbox");
      expect(escalation?.payload.note).toContain(entryId);
      expect(escalation?.payload.note).toContain(
        'Strict head closure shortfalls recorded at return:\n- Head obligation left-head ("Left head"): obligation is still ready'
      );
    });

    it("refuses mark handled for every entry of a direct focus selection until the focus closes", async () => {
      const { mesh, handlingRefusal } = returningMesh(new Map());
      const subject = worker(mesh, "focused");
      repo.create({ id: "focus", title: "Focus", ownerId: subject });
      await selectDirectFocus(mesh, subject, "focus");
      const [entryId] = mesh.selectedInboxEntries(subject);
      if (!entryId) throw new Error("expected a selected entry");

      expect(handlingRefusal(subject, [entryId])).toMatch(/selected head obligation focus/);
      repo.setTerminalStatus("focus", "done", null, null, "system:mesh");
      expect(handlingRefusal(subject, [entryId])).toBe("");
    });

    it("does not guard or check a return that armed nothing", async () => {
      const { mesh, rejections } = returningMesh(new Map());
      const control = worker(mesh, "message-only control");
      const entryId = await selectMessage(mesh, control);

      expect(mesh.inboxHandlingClosure(control, [entryId])).toBeNull();
      await mesh.finishInboxRun(control, { successful: true });
      expect(rejections()).toEqual([]);
    });

    it.each([
      [
        "terminal",
        (_subject: string) => repo.setTerminalStatus("head", "done", null, null, "system:mesh"),
      ],
      [
        "snoozed",
        (subject: string) => {
          // `rusa start` attaches the host scheduler; without one a snooze is refused.
          repo.setOsScheduler({
            instanceId: "test",
            scheduleObligationActivation: () => {},
            cancelObligationActivation: () => {},
            listObligationActivations: () => [],
            canScheduleAt: () => true,
          });
          repo.writeSnooze("head", "2999-01-01T00:00:00.000Z", subject);
        },
      ],
      [
        "handed off with this run's checkpoint",
        (subject: string, recipient: string) => {
          repo.setCheckpoint("head", "Handing over with findings.", subject);
          repo.reassign("head", recipient, subject);
        },
      ],
      [
        "waiting on a new live child",
        (subject: string) =>
          repo.create({
            id: "child",
            parentId: "head",
            title: "Child",
            ownerId: subject,
            creatorId: subject,
          }),
      ],
      [
        "waiting on a new unmet prerequisite",
        () => {
          repo.create({ id: "gate", title: "Gate", ownerId: TEST_USER_ID });
          repo.addPrerequisite("head", "gate", "system:mesh");
        },
      ],
    ] as const)("accepts a return that leaves the head %s", async (_label, close) => {
      const { mesh, rejections, handlingRefusal } = returningMesh(new Map());
      const subject = worker(mesh, "closes");
      const recipient = worker(mesh, "recipient");
      repo.create({ id: "head", title: "Head", ownerId: subject });
      const entryId = await selectHead(mesh, subject, "head");

      close(subject, recipient);
      expect(handlingRefusal(subject, [entryId])).toBe("");
      inboxStore.markHandled(subject, [entryId]);
      await mesh.finishInboxRun(subject, { successful: true, runId: "closed-return" });

      // Nothing is rejected and nothing is left for the bounded retry.
      expect(rejections()).toEqual([]);
      expect(inboxStore.read(subject, entryId)?.handledAt).toBeTruthy();
    });
  });
});

describe("run end when finishing fails (#1289 C1b)", () => {
  it("still accounts the run and clears its selection, and reports the failure", async () => {
    const { mesh, logs } = setup();
    const worker = mesh.spawn({ charter: "worker", parentId: "root" });
    const failure = new Error("finishing failed");
    vi.spyOn(mesh, "finishInboxRun").mockRejectedValue(failure);
    const accountRun = vi.spyOn(mesh, "accountRun").mockImplementation(() => {});
    const clearSelection = vi.spyOn(mesh, "clearSelection");
    const result = { success: true } as RunResult;

    await mesh.lifecycleFor(worker).emit("onEnd", {
      actorId: worker,
      runId: "run-1",
      terminal: { kind: "result", result },
    });

    expect(accountRun).toHaveBeenCalledWith(worker, result, "run-1");
    expect(clearSelection).toHaveBeenCalledWith(worker);
    expect(logs).toContain("lifecycle onEnd listener failed: finishing failed");
  });
});

describe("accountRun token accounting (#443)", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "rusa-account-run-test-"));
    initDb(tempDir);
  });

  afterEach(() => {
    closeDb();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("records token accounting for root using its concrete run id and preserving fields", () => {
    const rootId = "root-custom-id";
    const runId = "root-run-id";
    const { mesh } = setup({ rootId });

    mesh.accountRun(
      rootId,
      {
        success: true,
        output: "test output",
        exitCode: 0,
        tokenUsage: {
          provider: "claude",
          model: "claude-sonnet-4-6",
          scrapedAt: "2026-09-12T12:00:00.000Z",
          uncachedInput: 200,
          cacheRead: 80,
          output: 40,
          reasoning: null,
          response: null,
        },
      },
      runId
    );

    const records = getDb()
      .prepare("SELECT * FROM run_token_records WHERE run_id = ?")
      .all(runId) as Array<Record<string, unknown>>;

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      run_id: runId,
      provider: "claude",
      model: "claude-sonnet-4-6",
      scraped_at: "2026-09-12T12:00:00.000Z",
      uncached_input: 200,
      cache_read: 80,
      output: 40,
      reasoning: null,
      response: null,
    });
  });

  it("preserves honest absence when provider supplies no usage or null counts", () => {
    const { mesh } = setup();

    // 1. result with no tokenUsage does not write a record
    mesh.accountRun("root", {
      success: true,
      output: "no tokens",
      exitCode: 0,
    });

    let records = getDb().prepare("SELECT * FROM run_token_records").all();
    expect(records).toHaveLength(0);

    // 2. unattributed tokenUsage preserves nulls without synthesizing zeroes
    const runId = "root-codex-run";
    mesh.accountRun(
      "root",
      {
        success: true,
        output: "unattributed tokens",
        exitCode: 0,
        tokenUsage: {
          provider: "codex",
          model: "gpt-5.6-sol",
          scrapedAt: "2026-09-12T12:05:00.000Z",
          uncachedInput: null,
          cacheRead: null,
          output: null,
          reasoning: null,
          response: null,
        },
      },
      runId
    );

    records = getDb().prepare("SELECT * FROM run_token_records WHERE run_id = ?").all(runId);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      run_id: runId,
      provider: "codex",
      model: "gpt-5.6-sol",
      uncached_input: null,
      cache_read: null,
      output: null,
      reasoning: null,
      response: null,
    });
  });

  it("records token accounting for worker actors", () => {
    const { mesh } = setup();
    const workerId = mesh.spawn({ charter: "subactor", parentId: "root" });
    const runId = "worker-run-id";

    mesh.accountRun(
      workerId,
      {
        success: true,
        output: "worker done",
        exitCode: 0,
        tokenUsage: {
          provider: "claude",
          model: "claude-haiku-4-5",
          scrapedAt: "2026-09-12T12:10:00.000Z",
          uncachedInput: 50,
          cacheRead: 10,
          output: 5,
          reasoning: null,
          response: null,
        },
      },
      runId
    );

    const records = getDb().prepare("SELECT * FROM run_token_records WHERE run_id = ?").all(runId);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      run_id: runId,
      provider: "claude",
      model: "claude-haiku-4-5",
      uncached_input: 50,
      cache_read: 10,
      output: 5,
    });
  });

  describe("bounded inbox retry and exhaustion (#664)", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("does not recover selected work after a failed provider return", async () => {
      const inboxStore = createMemoryInboxStore();
      const provider = new FakeProvider(() => ({
        success: false,
        exitCode: 1,
        output: "provider failed",
      }));
      const { mesh, tick } = setup({ inboxStore, sharedProvider: provider });
      const worker = mesh.spawn({ charter: "worker", parentId: "root" });
      await tick();

      inboxStore.append([
        {
          id: "failed-item",
          actorId: worker,
          source: "mesh:root",
          payload: payload("mesh.message"),
        },
      ]);
      await tick();

      expect(provider.calls).toHaveLength(1);
      // A second debounce would expose an automatic recovery if the
      // successful-return gate were removed.
      await tick();
      expect(provider.calls).toHaveLength(1);
    });

    it("dispatches one retry for unhandled selected work and stops on exhaustion", async () => {
      const inboxStore = createMemoryInboxStore();
      const { mesh, fake, tick } = setup({
        inboxStore,
      });

      const worker = mesh.spawn({ charter: "worker", parentId: "root" });
      await tick();

      let completed = 0;
      mesh.lifecycleFor(worker).add({
        onEnd: (event) => {
          if (event.terminal.kind === "result") completed++;
        },
      });

      (
        mesh as unknown as {
          completedFocusEntryCounts: (
            actorId: string,
            excludeRunId?: string
          ) => ReadonlyMap<string, number>;
        }
      ).completedFocusEntryCounts = () => new Map([["item-1", completed]]);

      inboxStore.append([
        { id: "item-1", actorId: worker, source: "mesh:root", payload: payload("mesh.message") },
      ]);
      expect(mesh.hasOnlyExhaustedWork(worker)).toBe(false);

      await tick();
      // It ran initial run + 1 retry = 2 calls
      expect(fake(worker).calls).toHaveLength(2);

      // On second completion, retry budget is exhausted
      expect(mesh.hasOnlyExhaustedWork(worker)).toBe(true);

      // Further tick does not dispatch a third run
      await tick();
      expect(fake(worker).calls).toHaveLength(2);

      // reconcileInbox skips the exhausted actor
      mesh.reconcileInbox();
      await tick();
      expect(fake(worker).calls).toHaveLength(2);

      // When the entry is marked handled, exhaustion clears
      inboxStore.markHandled(worker, ["item-1"]);
      expect(mesh.hasOnlyExhaustedWork(worker)).toBe(false);
    });

    it("uses durable prior completions after restart instead of granting a third attempt", async () => {
      const inboxStore = createMemoryInboxStore();
      const { mesh, fake, tick } = setup({ inboxStore });
      const worker = mesh.spawn({ charter: "worker", parentId: "root" });
      await tick();

      let completed = 1;
      mesh.lifecycleFor(worker).add({
        onEnd: (event) => {
          if (event.terminal.kind === "result") completed++;
        },
      });

      // A prior process completed the first selection without handling it.
      // This mesh receives the resumed run, whose own terminal row has not yet
      // been recorded when finishInboxRun checks the durable count.
      (
        mesh as unknown as {
          completedFocusEntryCounts: (
            actorId: string,
            excludeRunId?: string
          ) => ReadonlyMap<string, number>;
        }
      ).completedFocusEntryCounts = () => new Map([["resumed-item", completed]]);
      inboxStore.append([
        {
          id: "resumed-item",
          actorId: worker,
          source: "mesh:root",
          payload: payload("mesh.message"),
        },
      ]);

      await tick();
      expect(fake(worker).calls).toHaveLength(1);
      expect(mesh.hasOnlyExhaustedWork(worker)).toBe(true);

      mesh.reconcileInbox();
      await tick();
      expect(fake(worker).calls).toHaveLength(1);
    });

    it("rejects a durably exhausted selection while accepting newly delivered work", () => {
      const inboxStore = createMemoryInboxStore();
      const { mesh } = setup({ inboxStore });
      const db = new Database(":memory:");
      runMigrations(db);
      const runs = new ActorRunRepository(db);
      const focus = new InboxFocusRepository(db, () => new Date("2026-01-01T00:00:00.000Z"));
      const durableInbox = new SqliteInboxRepository(
        db,
        () => new Date("2026-01-01T00:00:00.000Z")
      );

      durableInbox.append([
        { id: "old-item", actorId: "root", source: "mesh:root", payload: payload("mesh.message") },
        { id: "new-item", actorId: "root", source: "mesh:root", payload: payload("mesh.message") },
      ]);
      const recordSelection = (runId: string, entryId: string) => {
        runs.start({
          id: runId,
          actorId: "root",
          modelConfig: { version: 1, provider: "fake", model: "test" },
        });
        focus.recordSelection({
          runId,
          actorId: "root",
          entryIds: [entryId],
          primaryObligationId: null,
          resolution: "explicit",
        });
        runs.complete(runId, { success: true, exitCode: 0, output: "returned unhandled" });
      };
      // Both durable run rows record an ordinary successful selection of the
      // old entry. The next selection must require a meaningful change.
      recordSelection("old-first", "old-item");
      recordSelection("old-recovery", "old-item");
      (
        mesh as unknown as {
          completedFocusEntryCounts: (
            actorId: string,
            entryIds: readonly string[],
            excludeRunId?: string
          ) => ReadonlyMap<string, number>;
        }
      ).completedFocusEntryCounts = (actorId, entryIds, excludeRunId) =>
        runs.completedFocusEntryCounts(actorId, entryIds, excludeRunId);

      inboxStore.append([
        { id: "old-item", actorId: "root", source: "mesh:root", payload: payload("mesh.message") },
        { id: "new-item", actorId: "root", source: "mesh:root", payload: payload("mesh.message") },
      ]);

      expect(() => mesh.selectInboxEntries("root", ["old-item"])).toThrow(/needs attention/i);
      expect(mesh.selectInboxEntries("root", ["new-item"])).toHaveLength(1);
      expect(mesh.hasOnlyExhaustedWork("root")).toBe(false);
    });

    it("escalates exhausted inbox work to parent with failure notice and wakes parent (#748)", async () => {
      const inboxStore = createMemoryInboxStore();
      const { mesh, fake, tick } = setup({ inboxStore });
      const worker = mesh.spawn({ charter: "worker", parentId: "root" });
      await tick();

      let completed = 0;
      mesh.lifecycleFor(worker).add({
        onEnd: (event) => {
          if (event.terminal.kind === "result") completed++;
        },
      });

      (
        mesh as unknown as {
          completedFocusEntryCounts: (
            actorId: string,
            excludeRunId?: string
          ) => ReadonlyMap<string, number>;
        }
      ).completedFocusEntryCounts = () => new Map([["exhausted-item", completed]]);

      inboxStore.append([
        {
          id: "exhausted-item",
          actorId: worker,
          source: "mesh:root",
          payload: payload("mesh.message"),
        },
      ]);

      // Initial run + 1 retry = 2 calls
      await tick();
      expect(fake(worker).calls).toHaveLength(2);

      // Parent (root) received mechanical failure notice
      const parentInbox = inboxStore.list("root");
      const failureNotice = parentInbox.entries.find(
        (e) => e.source === `mesh:mechanical:${worker}`
      );
      expect(failureNotice).toBeDefined();
      expect(failureNotice?.payload.type).toBe("mesh.mechanical_note");
      expect(failureNotice?.payload.status).toBe("exhausted_inbox");
      expect(failureNotice?.payload.actorId).toBe(worker);
      expect(failureNotice?.payload.note).toContain("[inbox recovery exhausted]");
      expect(failureNotice?.payload.note).toContain(worker);
      expect(failureNotice?.payload.note).toContain("exhausted-item");
      expect(failureNotice?.payload.note).toContain("skipped mark_handled");
      expect(failureNotice?.payload.note).toContain("release_selection_lock");
      expect(failureNotice?.payload.note).toContain("mark_exhausted_inbox_handled");
      expect(failureNotice?.payload.note).toContain(`thread_id '${worker}'`);
      expect(failureNotice?.payload.note).toContain("remind the child in mesh chat");

      // Root was dispatched due to the notice delivery
      await tick();
      expect(fake("root").calls.length).toBeGreaterThanOrEqual(1);
    });

    it("does not escalate root exhaustion to a parent (#748)", async () => {
      const inboxStore = createMemoryInboxStore();
      const { mesh } = setup({ inboxStore });

      let completed = 1;
      (
        mesh as unknown as {
          completedFocusEntryCounts: (
            actorId: string,
            excludeRunId?: string
          ) => ReadonlyMap<string, number>;
        }
      ).completedFocusEntryCounts = () => new Map([["root-item", completed]]);

      inboxStore.append([
        {
          id: "root-item",
          actorId: "root",
          source: "mesh:operator",
          payload: payload("mesh.message"),
        },
      ]);

      mesh.selectInboxEntries("root", ["root-item"]);
      // Root finishes run without handling, reaching recovery limit
      completed = 2;
      await mesh.finishInboxRun("root", { successful: true, runId: "root-run-1" });

      expect(() => mesh.selectInboxEntries("root", ["root-item"])).toThrow(/needs attention/i);
      // No mechanical notices appended anywhere
      const rootList = inboxStore.list("root", { status: "all" });
      const mechanical = rootList.entries.filter((e) => e.source.startsWith("mesh:mechanical:"));
      expect(mechanical).toHaveLength(0);
    });

    /**
     * A mesh whose parent clearance commits through the writer over a durable
     * inbox, as production's does (#1289). The writer reads the same actors
     * and focus counts the mesh does.
     */
    function clearanceMesh(
      opts: Pick<
        Parameters<typeof setup>[0] & object,
        "completedFocusEntryCounts" | "sharedProvider" | "events"
      > = {}
    ) {
      const db = new Database(":memory:");
      runMigrations(db);
      const inboxStore = new SqliteInboxRepository(db);
      const actors = new InMemoryActorRepository();
      const counts = opts.completedFocusEntryCounts ?? (() => new Map<string, number>());
      const capabilityGrants = new InMemoryCapabilityGrantStore();
      const experimentEnrollments = new InMemoryExperimentEnrollmentStore();
      const writer = createInProcessMeshWriter(db, {
        obligations: new ObligationRepository(db),
        inbox: inboxStore,
        actors,
        actorRuns: { completedFocusEntryCounts: (actorId, entryIds) => counts(actorId, entryIds) },
        grants: capabilityGrants,
        experiments: experimentEnrollments,
      });
      const fixture = setup({
        inboxStore,
        actors,
        writer,
        capabilityGrants,
        experimentEnrollments,
        completedFocusEntryCounts: counts,
        sharedProvider: opts.sharedProvider,
        events: opts.events,
      });
      return { ...fixture, inboxStore, db };
    }

    it("enforces authority checks for parent inbox actions (#748)", async () => {
      let child = "";
      const { mesh, tick, inboxStore } = clearanceMesh({
        completedFocusEntryCounts: (actorId) =>
          actorId === child ? new Map([["exhausted-1", 2]]) : new Map(),
      });
      const parent = mesh.spawn({ charter: "parent", parentId: "root" });
      child = mesh.spawn({ charter: "child", parentId: parent });
      const stranger = mesh.spawn({ charter: "stranger", parentId: "root" });
      await tick();

      inboxStore.append([
        { id: "exhausted-1", actorId: child, source: "chat", payload: payload("mesh.message") },
      ]);

      // Child cannot self-clear
      await expect(
        mesh.releaseChildInboxSelectionLock(child, child, ["exhausted-1"], "note")
      ).rejects.toThrow(/self-clear/i);
      await expect(
        mesh.markChildInboxHandled(child, child, ["exhausted-1"], "handled it")
      ).rejects.toThrow(/self-clear/i);

      // Stranger cannot clear
      await expect(
        mesh.releaseChildInboxSelectionLock(stranger, child, ["exhausted-1"], "note")
      ).rejects.toThrow(/Only the parent thread/i);
      await expect(
        mesh.markChildInboxHandled(stranger, child, ["exhausted-1"], "handled it")
      ).rejects.toThrow(/Only the parent thread/i);

      // Root has no mesh parent and cannot be cleared by an actor
      await expect(
        mesh.releaseChildInboxSelectionLock(parent, "root", ["exhausted-1"], "note")
      ).rejects.toThrow(/Root has no parent in the mesh/i);
      await expect(
        mesh.markChildInboxHandled(parent, "root", ["exhausted-1"], "handled it")
      ).rejects.toThrow(/Root has no parent in the mesh/i);

      // Empty note is rejected for both releaseChildInboxSelectionLock and markChildInboxHandled
      await expect(
        mesh.releaseChildInboxSelectionLock(parent, child, ["exhausted-1"], "   ")
      ).rejects.toThrow(/note cannot be empty/i);
      await expect(
        mesh.markChildInboxHandled(parent, child, ["exhausted-1"], "   ")
      ).rejects.toThrow(/note cannot be empty/i);
    });

    it("rejects parent clearance outside the exhaustion path (#748)", async () => {
      const { mesh, tick, inboxStore } = clearanceMesh({
        completedFocusEntryCounts: () =>
          new Map([
            ["exhausted-1", 2],
            ["unexhausted-1", 1],
          ]),
      });
      const parent = mesh.spawn({ charter: "parent", parentId: "root" });
      const child = mesh.spawn({ charter: "child", parentId: parent });
      await tick();

      inboxStore.append([
        { id: "exhausted-1", actorId: child, source: "chat", payload: payload("mesh.message") },
        { id: "unexhausted-1", actorId: child, source: "chat", payload: payload("mesh.message") },
      ]);

      // Non-exhausted entry is rejected
      await expect(
        mesh.releaseChildInboxSelectionLock(parent, child, ["unexhausted-1"], "note")
      ).rejects.toThrow(/not exhausted/i);
      await expect(
        mesh.markChildInboxHandled(parent, child, ["unexhausted-1"], "note")
      ).rejects.toThrow(/not exhausted/i);

      // Non-existent entry is rejected
      await expect(
        mesh.releaseChildInboxSelectionLock(parent, child, ["missing-entry"], "note")
      ).rejects.toThrow(/not found/i);

      // Already handled entry is rejected
      inboxStore.markHandled(child, ["exhausted-1"]);
      await expect(
        mesh.releaseChildInboxSelectionLock(parent, child, ["exhausted-1"], "note")
      ).rejects.toThrow(/already handled/i);
    });

    it("fails closed when inboxStore is missing (#748)", async () => {
      const { mesh } = clearanceMesh();
      (mesh as unknown as { inboxStore?: unknown }).inboxStore = undefined;
      const parent = mesh.spawn({ charter: "parent", parentId: "root" });
      const child = mesh.spawn({ charter: "child", parentId: parent });
      await expect(
        mesh.releaseChildInboxSelectionLock(parent, child, ["exhausted-1"], "note")
      ).rejects.toThrow(/Inbox is not configured/i);
    });

    it("fails closed when no writer is configured (#1289)", async () => {
      const { mesh } = setup();
      (mesh as unknown as { writer?: unknown }).writer = undefined;
      const parent = mesh.spawn({ charter: "parent", parentId: "root" });
      const child = mesh.spawn({ charter: "child", parentId: parent });
      await expect(
        mesh.releaseChildInboxSelectionLock(parent, child, ["exhausted-1"], "note")
      ).rejects.toThrow(/Inbox is not configured/i);
      await expect(
        mesh.markChildInboxHandled(parent, child, ["exhausted-1"], "note")
      ).rejects.toThrow(/Inbox is not configured/i);
    });

    it("releases selection lock via append-only re-queue with audit trail (#748)", async () => {
      const countsMap = new Map([["item-1", 2]]);
      // Stand in for the run repository so every retry loop stays bounded: the
      // child's released item stays exhausted, its replacement accrues one
      // completed focus run per child run since release, and any other actor
      // (the parent woken by the exhaustion notice) accrues its prior runs on
      // every entry it holds. The run being finished is excluded, as in prod.
      let child = "";
      let replacementId = "";
      let replacementCompletedRuns: () => number = () => 0;
      let priorRuns: (actorId: string) => number = () => 0;

      const { mesh, fake, tick, inboxStore } = clearanceMesh({
        completedFocusEntryCounts: (actorId) => {
          if (actorId === child) {
            return new Map([...countsMap, [replacementId, replacementCompletedRuns()]]);
          }
          const prior = priorRuns(actorId);
          return new Map(
            inboxStore.list(actorId, { status: "all" }).entries.map((e) => [e.id, prior])
          );
        },
      });
      priorRuns = (actorId) => Math.max(0, (fake(actorId)?.calls.length ?? 0) - 1);

      const parent = mesh.spawn({ charter: "parent", parentId: "root" });
      child = mesh.spawn({ charter: "child", parentId: parent });
      await tick();

      inboxStore.append([
        { id: "item-1", actorId: child, source: "chat", payload: payload("mesh.message") },
      ]);

      // Child cannot select while locked
      expect(() => mesh.selectInboxEntries(child, ["item-1"])).toThrow(/needs attention/i);

      // Parent releases selection lock
      const initialCalls = fake(child).calls.length;
      replacementCompletedRuns = () => Math.max(0, fake(child).calls.length - initialCalls - 1);
      const res = await mesh.releaseChildInboxSelectionLock(
        parent,
        child,
        ["item-1"],
        "released after investigating"
      );
      expect(res.released).toEqual(["item-1"]);
      expect(res.replacements).toHaveLength(1);
      replacementId = res.replacements[0];
      expect(replacementId).not.toBe("item-1");

      // Original entry is marked handled with attributed audit note
      const original = inboxStore.read(child, "item-1");
      expect(original?.handledAt).not.toBeNull();
      expect(original?.handledNote).toBe(
        `Released by parent (${parent}) for re-handling: released after investigating`
      );

      // Replacement entry is unhandled in child's inbox with matching source and payload
      const replacement = inboxStore.read(child, replacementId);
      expect(replacement?.handledAt).toBeNull();
      expect(replacement?.source).toBe("chat");
      expect(replacement?.payload).toEqual(payload("mesh.message"));

      // Old entry is handled, fresh entry has 0 completed focus runs and is selectable.
      expect(mesh.selectInboxEntries(child, [replacementId])).toHaveLength(1);

      // Child is dispatched upon release, and the replacement gets the full
      // bounded recovery: one run plus one retry, then no further dispatch.
      await tick();
      await tick();
      expect(fake(child).calls.length - initialCalls).toBe(2);
    });

    it("marks exhausted child work handled with audit note (#748)", async () => {
      const countsMap = new Map([["item-1", 2]]);

      const { mesh, tick, inboxStore } = clearanceMesh({
        completedFocusEntryCounts: () => countsMap,
      });

      const parent = mesh.spawn({ charter: "parent", parentId: "root" });
      const child = mesh.spawn({ charter: "child", parentId: parent });
      await tick();

      inboxStore.append([
        { id: "item-1", actorId: child, source: "chat", payload: payload("mesh.message") },
      ]);

      // Parent marks handled
      const res = await mesh.markChildInboxHandled(
        parent,
        child,
        ["item-1"],
        "confirmed review feedback was completed in PR #730"
      );
      expect(res.handled).toHaveLength(1);
      expect(res.handled[0].id).toBe("item-1");

      // Entry is marked handled and bears audit note
      const readEntry = inboxStore.read(child, "item-1");
      expect(readEntry?.handledAt).not.toBeNull();
      expect(readEntry?.handledNote).toBe(
        `Marked handled by parent (${parent}): confirmed review feedback was completed in PR #730`
      );

      // The entry is gone from the unhandled selection set after handling.
      expect(mesh.hasOnlyExhaustedWork(child)).toBe(false);
    });

    it.each([
      ["idle", 0],
      ["running other work", 1],
    ] as const)("wakes a released child %s with exactly one dispatch (#1289)", async (state, preemptions) => {
      let child = "";
      const events: MeshEventInput[] = [];
      const d = deferredProvider();
      const { mesh, tick, inboxStore } = clearanceMesh({
        completedFocusEntryCounts: (actorId) =>
          actorId === child ? new Map([["item-1", 2]]) : new Map(),
        sharedProvider: d.provider,
        events: (event) => events.push(event),
      });
      const parent = mesh.spawn({ charter: "parent", parentId: "root" });
      child = mesh.spawn({ charter: "child", parentId: parent });
      await tick();
      if (state === "running other work") {
        inboxStore.append([
          { id: "other", actorId: child, source: "chat", payload: payload("mesh.message") },
        ]);
        mesh.dispatch(child);
        await tick();
        expect(d.pending()).toBe(1);
      }
      // Responsive work, so every extra dispatch that finds it unseen would
      // preempt whatever run the previous one admitted.
      inboxStore.append([
        {
          id: "item-1",
          actorId: child,
          source: "chat",
          payload: { ...payload("mesh.message"), priority: "responsive" },
        },
      ]);
      const dispatched = vi.spyOn(mesh, "dispatch");

      await mesh.releaseChildInboxSelectionLock(parent, child, ["item-1"], "released");
      await tick();

      // The replacement's committed append effect is the only wake. A busy
      // child's unrelated run is preempted once by the arriving responsive
      // work; the run admitted for the replacement is never preempted.
      expect(dispatched.mock.calls).toEqual([[child]]);
      const childEvents = events.filter((event) => event.actorId === child);
      expect(childEvents.filter((event) => event.kind === "run_preempted")).toHaveLength(
        preemptions
      );
      expect(d.pending()).toBe(1);
    });

    it("preserves unhandled entries if atomic replacement fails during release (#748)", async () => {
      const countsMap = new Map([["item-1", 2]]);

      const { mesh, tick, inboxStore } = clearanceMesh({
        completedFocusEntryCounts: () => countsMap,
      });

      const parent = mesh.spawn({ charter: "parent", parentId: "root" });
      const child = mesh.spawn({ charter: "child", parentId: parent });
      await tick();

      inboxStore.append([
        { id: "item-1", actorId: child, source: "chat", payload: payload("mesh.message") },
      ]);

      // Simulate a failure in replaceEntries (e.g. database insertion error)
      const originalReplace = inboxStore.replaceEntries;
      inboxStore.replaceEntries = () => {
        throw new Error("simulated sqlite insertion failure");
      };

      await expect(
        mesh.releaseChildInboxSelectionLock(parent, child, ["item-1"], "releasing")
      ).rejects.toThrow("simulated sqlite insertion failure");

      // The original entry was NOT marked handled — it remains in the child's inbox
      const entry = inboxStore.read(child, "item-1");
      expect(entry?.handledAt).toBeNull();
      expect(entry?.handledNote).toBeNull();

      // The entry remains unhandled but cannot be re-selected while exhausted.
      expect(() => mesh.selectInboxEntries(child, ["item-1"])).toThrow(/needs attention/i);

      // Restore and verify release works cleanly
      inboxStore.replaceEntries = originalReplace;
      const res = await mesh.releaseChildInboxSelectionLock(
        parent,
        child,
        ["item-1"],
        "retry release"
      );
      expect(res.released).toEqual(["item-1"]);
      expect(inboxStore.read(child, "item-1")?.handledAt).not.toBeNull();
    });
  });

  describe("cancelling empty queued runs (#787)", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("cancels a queued run when the last unhandled inbox item is marked handled", async () => {
      const d = deferredProvider();
      const inboxStore = createMemoryInboxStore();
      const { mesh, tick } = setup({
        inboxStore,
        maxConcurrent: 1,
        sharedProvider: d.provider,
      });

      const runningWorker = mesh.spawn({ charter: "occupy slot", parentId: "root" });
      const queuedWorker = mesh.spawn({ charter: "queued worker", parentId: "root" });

      mesh.sendMessage(runningWorker, "first task", "root");
      await tick();
      expect(mesh.runningThreadIds().has(runningWorker)).toBe(true);

      mesh.sendMessage(queuedWorker, "second task", "root");
      await tick();
      expect(mesh.queuedThreadIds().has(queuedWorker)).toBe(true);
      expect(inboxStore.countUnhandled(queuedWorker)).toBe(1);

      // Now the last unhandled item for queuedWorker is marked handled:
      const [entry] = inboxStore.list(queuedWorker, { status: "unhandled" }).entries;
      expect(entry).toBeDefined();
      inboxStore.markHandled(queuedWorker, [entry.id]);
      await tick();

      // The queued run should be cancelled and no longer queued:
      expect(mesh.queuedThreadIds().has(queuedWorker)).toBe(false);
      expect(inboxStore.countUnhandled(queuedWorker)).toBe(0);

      // When the running worker completes and frees the concurrency slot,
      // the queued worker must NOT run because its run was cancelled:
      d.releaseAll();
      await tick();
      await tick();

      expect(d.pending()).toBe(0);
      expect(mesh.runningThreadIds().has(queuedWorker)).toBe(false);
      expect(mesh.queuedThreadIds().has(queuedWorker)).toBe(false);
    });

    it("drops work cleared during async onQueued before its provider reservation exists", async () => {
      const inboxStore = createMemoryInboxStore();
      const provider = new FakeProvider();
      let releaseQueued!: () => void;
      let queued!: () => void;
      const queuedEntered = new Promise<void>((resolve) => (queued = resolve));
      const queuedHold = new Promise<void>((resolve) => (releaseQueued = resolve));
      const { mesh, tick } = setup({
        inboxStore,
        createActor: (ctx) => {
          ctx.lifecycle.add({
            onQueued: async () => {
              queued();
              await queuedHold;
            },
          });
          return new Actor({
            id: ctx.record.id,
            cwd: `/tmp/${ctx.record.id}`,
            modelConfig: ctx.record.modelConfig ?? [{ provider: provider.providerName }],
            resolveProvider: () => provider,
            mcpServers: [],
            loadSessionId: () => ctx.getRecord()?.sessionId,
            saveSessionId: () => {},
            buildPrompt: () => ({ prompt: "Work from your inbox." }),
            gate: ctx.gate,
            beforeRun: ctx.beforeRun,
            admitRun: ctx.admitRun,
            lifecycle: ctx.lifecycle,
            onQueuedRunCancelled: ctx.onQueuedRunCancelled,
            onRuntimeStateChanged: ctx.onRuntimeStateChanged,
            debounceMs: DEBOUNCE,
          });
        },
      });
      const worker = mesh.spawn({ charter: "queued worker", parentId: "root" });
      mesh.sendMessage(worker, "work to clear", "root");
      await tick();
      await queuedEntered;

      const [entry] = inboxStore.list(worker, { status: "unhandled" }).entries;
      inboxStore.markHandled(worker, [entry.id]);
      releaseQueued();
      await tick();

      expect(provider.calls).toHaveLength(0);
      expect(mesh.runningThreadIds().has(worker)).toBe(false);
    });

    it("preserves an already-running turn when its inbox item is marked handled", async () => {
      const d = deferredProvider();
      const inboxStore = createMemoryInboxStore();
      const { mesh, tick } = setup({
        inboxStore,
        sharedProvider: d.provider,
      });

      const worker = mesh.spawn({ charter: "worker", parentId: "root" });
      mesh.sendMessage(worker, "active task", "root");
      await tick();

      expect(mesh.runningThreadIds().has(worker)).toBe(true);
      expect(d.pending()).toBe(1);

      const [entry] = inboxStore.list(worker, { status: "unhandled" }).entries;
      inboxStore.markHandled(worker, [entry.id]);
      await tick();

      // The active run is preserved:
      expect(mesh.runningThreadIds().has(worker)).toBe(true);
      expect(d.pending()).toBe(1);

      d.releaseAll();
      await tick();
      expect(mesh.runningThreadIds().has(worker)).toBe(false);
    });

    it("keeps the run queued when other unhandled inbox items remain", async () => {
      const d = deferredProvider();
      const inboxStore = createMemoryInboxStore();
      const { mesh, tick } = setup({
        inboxStore,
        maxConcurrent: 1,
        sharedProvider: d.provider,
      });

      const runningWorker = mesh.spawn({ charter: "occupy slot", parentId: "root" });
      const queuedWorker = mesh.spawn({ charter: "queued worker", parentId: "root" });

      mesh.sendMessage(runningWorker, "first task", "root");
      await tick();
      expect(mesh.runningThreadIds().has(runningWorker)).toBe(true);

      mesh.sendMessage(queuedWorker, "task 1", "root");
      mesh.sendMessage(queuedWorker, "task 2", "root");
      await tick();

      expect(mesh.queuedThreadIds().has(queuedWorker)).toBe(true);
      expect(inboxStore.countUnhandled(queuedWorker)).toBe(2);

      const [firstEntry] = inboxStore.list(queuedWorker, { status: "unhandled" }).entries;
      inboxStore.markHandled(queuedWorker, [firstEntry.id]);
      await tick();

      // Since 1 unhandled item remains, the run stays queued:
      expect(mesh.queuedThreadIds().has(queuedWorker)).toBe(true);
      expect(inboxStore.countUnhandled(queuedWorker)).toBe(1);

      // Release running worker: queued worker claims the slot:
      d.releaseAll();
      await tick();
      expect(mesh.runningThreadIds().has(queuedWorker)).toBe(true);
      d.releaseAll();
      await tick();
    });

    it("re-dispatches newly arriving work after an empty queued run was cancelled", async () => {
      const d = deferredProvider();
      const inboxStore = createMemoryInboxStore();
      const { mesh, tick } = setup({
        inboxStore,
        maxConcurrent: 1,
        sharedProvider: d.provider,
      });

      const runningWorker = mesh.spawn({ charter: "occupy slot", parentId: "root" });
      const queuedWorker = mesh.spawn({ charter: "queued worker", parentId: "root" });

      mesh.sendMessage(runningWorker, "first task", "root");
      await tick();

      mesh.sendMessage(queuedWorker, "cancelled task", "root");
      await tick();
      expect(mesh.queuedThreadIds().has(queuedWorker)).toBe(true);

      const [entry] = inboxStore.list(queuedWorker, { status: "unhandled" }).entries;
      inboxStore.markHandled(queuedWorker, [entry.id]);
      await tick();

      expect(mesh.queuedThreadIds().has(queuedWorker)).toBe(false);

      // New work arrives for queuedWorker:
      mesh.sendMessage(queuedWorker, "fresh task", "root");
      await tick();

      expect(mesh.queuedThreadIds().has(queuedWorker)).toBe(true);
      expect(inboxStore.countUnhandled(queuedWorker)).toBe(1);

      d.releaseAll();
      await tick();
      expect(mesh.runningThreadIds().has(queuedWorker)).toBe(true);
      d.releaseAll();
      await tick();
    });

    it("replays work delivered while an empty queued cancellation unwinds", async () => {
      const d = deferredProvider();
      const inboxStore = createMemoryInboxStore();
      const { mesh, tick } = setup({
        inboxStore,
        maxConcurrent: 1,
        sharedProvider: d.provider,
      });

      const runningWorker = mesh.spawn({ charter: "occupy slot", parentId: "root" });
      const queuedWorker = mesh.spawn({ charter: "queued worker", parentId: "root" });
      mesh.sendMessage(runningWorker, "first task", "root");
      await tick();
      mesh.sendMessage(queuedWorker, "cancelled task", "root");
      await tick();
      expect(mesh.queuedThreadIds().has(queuedWorker)).toBe(true);

      const [entry] = inboxStore.list(queuedWorker, { status: "unhandled" }).entries;
      inboxStore.markHandled(queuedWorker, [entry.id]);
      // Deliver before the cancelled gate's rejection reaches runOnce's finally.
      mesh.sendMessage(queuedWorker, "fresh task during unwind", "root");
      await tick();

      expect(inboxStore.countUnhandled(queuedWorker)).toBe(1);
      expect(mesh.queuedThreadIds().has(queuedWorker)).toBe(true);
      d.releaseAll();
      await tick();
      expect(mesh.runningThreadIds().has(queuedWorker)).toBe(true);
      d.releaseAll();
      await tick();
    });

    it("cancels empty queued run through SqliteInboxRepository", async () => {
      const db = new Database(":memory:");
      runMigrations(db);
      const sqliteInbox = new SqliteInboxRepository(db);

      const d = deferredProvider();
      const { mesh, tick } = setup({
        inboxStore: sqliteInbox,
        maxConcurrent: 1,
        sharedProvider: d.provider,
      });

      const runningWorker = mesh.spawn({ charter: "occupy slot", parentId: "root" });
      const queuedWorker = mesh.spawn({ charter: "queued worker", parentId: "root" });

      mesh.sendMessage(runningWorker, "first task", "root");
      await tick();
      expect(mesh.runningThreadIds().has(runningWorker)).toBe(true);

      mesh.sendMessage(queuedWorker, "second task", "root");
      await tick();
      expect(mesh.queuedThreadIds().has(queuedWorker)).toBe(true);

      const [entry] = sqliteInbox.list(queuedWorker, { status: "unhandled" }).entries;
      expect(entry).toBeDefined();
      sqliteInbox.markHandled(queuedWorker, [entry.id]);
      await tick();

      expect(mesh.queuedThreadIds().has(queuedWorker)).toBe(false);
      expect(sqliteInbox.countUnhandled(queuedWorker)).toBe(0);

      db.close();
    });
  });

  describe("actor forests (#1003)", () => {
    const dummyActor = (id: string): MeshActor => ({
      id,
      requestRun: () => {},
      markUnkillable: () => {},
      close: () => {},
      preemptForResponsive: () => ({ preempted: false }),
      isRunning: false,
    });
    const topLevel = (id: string): ActorRecord => ({
      id,
      charter: id,
      parentId: null,
      executionConfig: { unsandboxed: true },
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    it("adopts a second parentless actor alongside the first", () => {
      const { mesh, registry } = setup();

      mesh.adopt(topLevel("second"), dummyActor("second"));

      expect(
        registry
          .list()
          .filter((a) => a.parentId === null)
          .map((a) => a.id)
          .sort()
      ).toEqual(["root", "second"]);
      expect(mesh.isLiveActor("second")).toBe(true);
    });

    it("re-adopts a top-level actor without duplicating it", () => {
      const { mesh, registry } = setup();
      mesh.adopt({ ...topLevel("root"), title: "Root again" }, dummyActor("root"));

      expect(registry.list().filter((a) => a.parentId === null)).toHaveLength(1);
      expect(registry.get("root")?.title).toBe("Root again");
    });

    it("moves a top-level actor and its subtree beneath another forest", () => {
      const { mesh, registry } = setup();
      registry.upsert(topLevel("other"));
      const otherChild = mesh.spawn({ charter: "other child", parentId: "other" });
      const target = mesh.spawn({ charter: "target", parentId: "root" });

      mesh.reparentThread("other", target);

      expect(registry.get("other")?.parentId).toBe(target);
      expect(registry.get(otherChild)?.parentId).toBe("other");
      expect(mesh.isAncestorOf("root", otherChild)).toBe(true);
      expect(registry.get(target)?.handles?.some((h) => h.id === "other")).toBe(true);
    });

    it("detaches an actor to top level; the former ancestors lose reach at once", () => {
      const events: MeshEventInput[] = [];
      const { mesh, registry } = setup({ events: (e) => events.push(e) });
      const steward = mesh.spawn({ charter: "steward", parentId: "root" });
      const worker = mesh.spawn({ charter: "worker", parentId: steward });
      const grandchild = mesh.spawn({ charter: "grandchild", parentId: worker });
      const handlesBefore = registry.get(steward)?.handles;

      mesh.reparentThread(worker, null);

      expect(registry.get(worker)?.parentId).toBeNull();
      expect(registry.get(grandchild)?.parentId).toBe(worker);
      expect(mesh.isAncestorOf(steward, worker)).toBe(false);
      expect(mesh.isAncestorOf("root", grandchild)).toBe(false);
      // Handles are a graph, ownership is the tree: detaching leaves them alone.
      expect(registry.get(steward)?.handles).toEqual(handlesBefore);
      expect(events.filter((e) => e.kind === "actor_reparented").at(-1)).toMatchObject({
        actorId: worker,
        payload: JSON.stringify({ fromParentId: steward, toParentId: null }),
      });
    });

    it("refuses to detach a top-level actor or move a non-active one", () => {
      const { mesh, registry } = setup();
      const a = mesh.spawn({ charter: "a", parentId: "root" });
      const b = mesh.spawn({ charter: "b", parentId: "root" });

      expect(() => mesh.reparentThread("root", null)).toThrow(/already top-level/);
      registry.patch(b, { status: "retired" });
      expect(() => mesh.reparentThread(b, a)).toThrow(/non-active thread/);
      expect(() => mesh.reparentThread(b, null)).toThrow(/non-active thread/);
      expect(registry.get(b)?.parentId).toBe("root");
    });
  });
});

const TEST_USER_ID = "00000000-0000-4000-8000-000000000001";

/**
 * #1071: an owner that is only *queued* has no run of its own in flight, so
 * nothing it is doing can have caused a head transition, and nothing will read
 * a buffered one until the queue drains. These cases drive the real migrated
 * SQLite obligation and inbox repositories through the production listener
 * wiring (start.ts) into a real mesh, `RunManager` and `Actor`, queued behind
 * either the mesh concurrency cap or `ProviderPacer` via `submitPoolGate`.
 */
describe("ready-head attention while the owner is only queued (#1071)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  type QueueKind = "capacity" | "pacing";

  function harness(
    queue: QueueKind | "none",
    ports: Pick<
      Parameters<typeof setup>[0] & object,
      "completedFocusEntryCounts" | "isVoiceSessionActive"
    > = {}
  ) {
    const db = new Database(":memory:");
    runMigrations(db);
    let clock = Date.parse("2026-10-15T00:00:00.000Z");
    const repo = new ObligationRepository(db, undefined, () => clock);
    const inbox = new SqliteInboxRepository(db);
    const blocker = deferredProvider();
    const owned = deferredProvider();
    const pacers = new Map<string, ProviderPacer>();
    const pacerFor = (lane: string): ProviderPacer => {
      let pacer = pacers.get(lane);
      if (!pacer) {
        pacer = new ProviderPacer(0);
        pacers.set(lane, pacer);
      }
      return pacer;
    };

    const fixture = setup({
      ...ports,
      inboxStore: inbox,
      maxConcurrent: queue === "capacity" ? 1 : 4,
      obligations: {
        findLiveByExternalRef: (ref) => repo.findLiveByExternalRef(ref),
        get: (id) => repo.get(id),
        latestReassignment: (id) => repo.latestReassignment(id),
        listDirectChildEdges: (parentId) => repo.listDirectChildEdges(parentId),
        listPrerequisiteEdges: (dependentId) => repo.listPrerequisiteEdges(dependentId),
        readyHeadRecords: () => repo.readyHeadRecords(),
      },
      providerGate:
        queue === "pacing"
          ? (fn, candidates, request) =>
              submitPoolGate(
                fn,
                candidates.map((candidate) => ({
                  config: candidate,
                  lane: candidate.provider,
                  pacer: pacerFor(candidate.provider),
                })),
                {
                  responsive: request.responsive,
                  threadId: request.threadId,
                  enqueueNormal: request.enqueueNormal,
                  onSelected: request.onSelected
                    ? (selection) =>
                        request.onSelected?.({
                          provider: selection.candidate.provider,
                          lane: selection.lane,
                          model: selection.candidate.model ?? "",
                          effort: selection.candidate.effort,
                          declaredIndex: selection.declaredIndex,
                          eligibleAt: selection.eligibleAt,
                          responsive: selection.responsive,
                        })
                    : undefined,
                }
              )
          : undefined,
      createActor: (ctx) =>
        new Actor({
          id: ctx.record.id,
          cwd: `/tmp/${ctx.record.id}`,
          modelConfig: [
            ctx.record.charter === "blocker"
              ? { provider: "blocker", model: "m" }
              : { provider: "paced", model: "m" },
          ],
          resolveProvider: () =>
            ctx.record.charter === "blocker" ? blocker.provider : owned.provider,
          mcpServers: [],
          loadSessionId: () => undefined,
          saveSessionId: () => {},
          buildPrompt: () => ({ prompt: "Work from your inbox." }),
          gate: ctx.gate,
          beforeRun: ctx.beforeRun,
          admitRun: ctx.admitRun,
          lifecycle: ctx.lifecycle,
          onQueuedRunCancelled: ctx.onQueuedRunCancelled,
          onRuntimeStateChanged: ctx.onRuntimeStateChanged,
          debounceMs: DEBOUNCE,
        }),
    });
    const { mesh, registry, tick } = fixture;
    repo.setActorExists((id) => registry.get(id)?.status === "active");
    repo.setPrincipalKind((id) =>
      id.startsWith("system:")
        ? "system"
        : id === TEST_USER_ID
          ? "user"
          : registry.get(id)
            ? "actor"
            : undefined
    );
    // The production sinks, as start.ts installs them.
    repo.setReadyHeadListener(async ({ ownerId, epoch, head, previousHeadId, sequence }) => {
      await mesh.deliverReadyHeadAttention(
        ownerId,
        head === null
          ? null
          : { id: head.id, intent: head.intent, responsive: head.effectiveResponsive },
        previousHeadId,
        sequence,
        epoch
      );
    });
    repo.setResponsiveReadyListener(async (obligation, actingPrincipal) => {
      await mesh.deliverResponsiveReadyAttention(
        obligation.ownerId,
        { id: obligation.id, intent: obligation.intent, readyCount: obligation.readyCount },
        actingPrincipal === obligation.ownerId
      );
    });

    const owner = mesh.spawn({
      charter: "owner",
      parentId: "root",
      modelConfig: { provider: "paced", model: "m" },
    });
    const starts: Array<{ responsive: boolean; unhandled: string[] }> = [];
    mesh.lifecycleFor(owner).add({
      onStart: (event) => {
        starts.push({
          responsive: event.responsive,
          unhandled: inbox
            .list(owner, { status: "unhandled" })
            .entries.map(
              (entry) => (entry.payload as { obligationId?: string }).obligationId ?? ""
            ),
        });
      },
    });

    const rowsFor = (obligationId: string) =>
      inbox
        .list(owner, { status: "all", limit: 100 })
        .entries.filter(
          (entry) => (entry.payload as { obligationId?: string }).obligationId === obligationId
        );
    const settle = async () => {
      await tick();
      await vi.advanceTimersByTimeAsync(0);
    };

    /** Deliver, start and handle the first ready episode, then leave the owner idle. */
    const handleFirstEpisode = async (obligationId: string) => {
      await settle();
      const [first] = rowsFor(obligationId);
      expect(first).toBeDefined();
      inbox.markHandled(owner, [first.id]);
      owned.releaseAll();
      await settle();
      expect(mesh.activeRunState(owner)).toBeNull();
      starts.length = 0;
    };

    /** Put the owner into an ordinary run that is queued and has not started. */
    const queueOwner = async () => {
      if (queue === "capacity") {
        const slot = mesh.spawn({
          charter: "blocker",
          parentId: "root",
          modelConfig: { provider: "blocker", model: "m" },
        });
        mesh.sendMessage(slot, "hold the only slot", "root");
        await settle();
        expect(mesh.activeRunState(slot)?.phase).toBe("running");
      } else {
        // Hold the owner's lane well past anything these cases tick through,
        // so an ordinary run waits in provider pacing until a case releases
        // it. Set here, not at construction: every start resets the lane clock.
        pacerFor("paced").deferUntil(Date.now() + 60_000);
      }
      mesh.sendMessage(owner, "ordinary work", "root");
      await settle();
      expect(mesh.activeRunState(owner)?.phase).toBe("queued");
      expect(starts).toEqual([]);
    };

    return {
      db,
      repo,
      inbox,
      mesh,
      owner,
      starts,
      blocker,
      owned,
      rowsFor,
      settle,
      handleFirstEpisode,
      queueOwner,
      logs: fixture.logs,
      advanceClock: (ms: number) => {
        clock += ms;
      },
    };
  }

  /** A parent owned by the owner, waiting on one child owned by the user. */
  function blockedParent(
    h: ReturnType<typeof harness>,
    responsiveness: "explicit" | "inherited"
  ): { parentId: string } {
    const anchor =
      responsiveness === "inherited"
        ? h.repo.create({
            ownerId: TEST_USER_ID,
            title: "Responsive anchor",
            responsive: true,
            creatorId: TEST_USER_ID,
          })
        : null;
    const parent = h.repo.create({
      parentId: anchor?.id ?? null,
      ownerId: h.owner,
      title: "Responsive parent",
      intent: "act on the answer",
      responsive: responsiveness === "explicit" ? true : null,
      creatorId: TEST_USER_ID,
    });
    expect(h.repo.get(parent.id)?.effectiveResponsive).toBe(true);
    return { parentId: parent.id };
  }

  const queuedCases = (["capacity", "pacing"] as const).flatMap((queue) =>
    (["explicit", "inherited"] as const).flatMap((responsiveness) =>
      (["done", "cancelled"] as const).map((release) => ({ queue, responsiveness, release }))
    )
  );

  it.each(
    queuedCases
  )("delivers one immediate responsive row and one responsive start: $queue queue, $responsiveness responsiveness, final child $release", async ({
    queue,
    responsiveness,
    release,
  }) => {
    const h = harness(queue);
    const { parentId } = blockedParent(h, responsiveness);
    await h.handleFirstEpisode(parentId);

    const child = h.repo.create({
      parentId,
      ownerId: TEST_USER_ID,
      title: "Question for the user",
      creatorId: h.owner,
    });
    expect(h.repo.get(parentId)?.status).toBe("waiting");
    await h.queueOwner();

    h.repo.setTerminalStatus(child.id, release, "answered", null, TEST_USER_ID);
    const parent = h.repo.get(parentId);
    expect(parent?.status).toBe("ready");
    expect(parent?.readyCount).toBe(2);

    // Immediately after release, before any scheduler turn: exactly one
    // durable, unhandled, responsive row for the new episode.
    const fresh = () => h.rowsFor(parentId).filter((entry) => entry.handledAt === null);
    expect(fresh()).toHaveLength(1);
    expect(fresh()[0].payload.priority).toBe("responsive");

    // The queued ordinary opportunity gives way to exactly one responsive run.
    await h.settle();
    expect(h.starts.map((start) => start.responsive)).toEqual([true]);
    expect(h.mesh.activeRunState(h.owner)?.phase).toBe("running");
    if (queue === "capacity") expect(h.blocker.pending()).toBe(1);

    // The cancelled queue's lifecycle has ended, and so has the responsive
    // run, which handled the episode's row: neither adds a second row for the
    // same episode, nor a further start. (A run returning without selecting
    // its ready head would earn one follow-up start instead, #1359.)
    h.inbox.markHandled(h.owner, [fresh()[0].id]);
    h.owned.releaseAll();
    h.blocker.releaseAll();
    await h.settle();
    expect(fresh()).toHaveLength(0);
    expect(h.rowsFor(parentId)).toHaveLength(2);
    expect(h.starts.map((start) => start.responsive)).toEqual([true]);
    expect(h.mesh.activeRunState(h.owner)).toBeNull();
    h.db.close();
  });

  it("keeps buffering a head transition that lands during a running own run until it settles", async () => {
    const h = harness("none");
    const { parentId } = blockedParent(h, "explicit");
    await h.handleFirstEpisode(parentId);
    const child = h.repo.create({
      parentId,
      ownerId: TEST_USER_ID,
      title: "Question for the user",
      creatorId: h.owner,
    });

    h.mesh.sendMessage(h.owner, "ordinary work", "root");
    await h.settle();
    expect(h.mesh.activeRunState(h.owner)?.phase).toBe("running");

    h.repo.setTerminalStatus(child.id, "done", "answered", null, TEST_USER_ID);
    expect(h.rowsFor(parentId)).toHaveLength(1);

    h.owned.releaseAll();
    await h.settle();
    const fresh = h.rowsFor(parentId).filter((entry) => entry.handledAt === null);
    expect(fresh).toHaveLength(1);
    expect(fresh[0].payload.priority).toBe("responsive");
    h.owned.releaseAll();
    await h.settle();
    expect(h.rowsFor(parentId)).toHaveLength(2);
    h.db.close();
  });

  it("delivers one row at once to an owner outside any run, unchanged", async () => {
    const h = harness("none");
    const { parentId } = blockedParent(h, "explicit");
    await h.handleFirstEpisode(parentId);
    const child = h.repo.create({
      parentId,
      ownerId: TEST_USER_ID,
      title: "Question for the user",
      creatorId: h.owner,
    });

    h.repo.setTerminalStatus(child.id, "done", "answered", null, TEST_USER_ID);
    expect(h.rowsFor(parentId).filter((entry) => entry.handledAt === null)).toHaveLength(1);
    await h.settle();
    expect(h.starts.map((start) => start.responsive)).toEqual([true]);
    h.owned.releaseAll();
    await h.settle();
    expect(h.rowsFor(parentId)).toHaveLength(2);
    h.db.close();
  });

  /** A daily cron obligation whose first episode was handled and completed. */
  async function completedCron(h: ReturnType<typeof harness>) {
    const recurring = h.repo.create({
      ownerId: h.owner,
      title: "Daily sweep",
      recurrence: { policy: "cron", cronExpr: "0 3 * * *" },
      creatorId: TEST_USER_ID,
    });
    await h.handleFirstEpisode(recurring.id);
    h.repo.setTerminalStatus(recurring.id, "done", "swept", null, h.owner);
    expect(h.repo.get(recurring.id)?.status).toBe("scheduled");
    // Advance the repository clock to the next 03:00Z occurrence.
    h.advanceClock(3 * 60 * 60 * 1000);
    return recurring.id;
  }

  it("announces a cron re-ready to an idle owner", async () => {
    const h = harness("none");
    const recurringId = await completedCron(h);

    h.repo.wakeScheduled(recurringId, "system:mesh");
    expect(h.repo.get(recurringId)?.status).toBe("ready");
    expect(h.rowsFor(recurringId).filter((entry) => entry.handledAt === null)).toHaveLength(1);
    await h.settle();
    expect(h.starts).toHaveLength(1);
    expect(h.starts[0].unhandled).toContain(recurringId);
    h.owned.releaseAll();
    await h.settle();
    h.db.close();
  });

  it.each([
    "capacity",
    "pacing",
  ] as const)("hands a cron re-ready that lands while the owner is %s-queued to that queued run when it starts", async (queue) => {
    const h = harness(queue);
    const recurringId = await completedCron(h);
    await h.queueOwner();

    h.repo.wakeScheduled(recurringId, "system:mesh");
    expect(h.repo.get(recurringId)?.status).toBe("ready");
    // Durable at once, not held for the end of a run that has not started.
    expect(h.rowsFor(recurringId).filter((entry) => entry.handledAt === null)).toHaveLength(1);

    // Free the queue: the pacing deferral elapses, or the slot holder ends.
    if (queue === "pacing") await vi.advanceTimersByTimeAsync(60_000);
    else h.blocker.releaseAll();
    await h.settle();
    expect(h.starts).toHaveLength(1);
    expect(h.starts[0].unhandled).toContain(recurringId);

    // The run that started with it does not announce it again at settlement.
    h.owned.releaseAll();
    await h.settle();
    expect(h.rowsFor(recurringId)).toHaveLength(2);
    h.owned.releaseAll();
    await h.settle();
    h.db.close();
  });

  describe("a successful return that selected nothing while its ready head waited (#1359)", () => {
    /** A responsive cron obligation, completed once, re-readied for an idle owner. */
    async function reReadiedResponsiveCron(h: ReturnType<typeof harness>) {
      const recurring = h.repo.create({
        ownerId: h.owner,
        title: "Quota reading",
        recurrence: { policy: "cron", cronExpr: "0 3 * * *" },
        responsive: true,
        creatorId: TEST_USER_ID,
      });
      await h.handleFirstEpisode(recurring.id);
      h.repo.setTerminalStatus(recurring.id, "done", "read", null, h.owner);
      h.advanceClock(3 * 60 * 60 * 1000);
      h.repo.wakeScheduled(recurring.id, "system:mesh");
      expect(h.repo.get(recurring.id)?.status).toBe("ready");
      await h.settle();
      expect(h.starts.map((start) => start.responsive)).toEqual([true]);
      expect(h.starts[0].unhandled).toContain(recurring.id);
      return recurring.id;
    }

    const parentNotices = (h: ReturnType<typeof harness>) =>
      h.inbox
        .list("root", { status: "all", limit: 100 })
        .entries.filter((entry) => entry.payload.status === "unselected_ready_head");
    const recordedReturn = (h: ReturnType<typeof harness>) =>
      h.logs.some((line) => line.includes("returned without selecting"));

    /** Select and handle one entry the way the inbox MCP server does. */
    const selectAndHandle = (h: ReturnType<typeof harness>, entryId: string) => {
      h.mesh.selectInboxEntries(h.owner, [entryId]);
      h.inbox.markHandled(h.owner, [entryId], undefined, "answered");
      // Production's inbox server calls this on every mark_handled (`onHandled`).
      h.mesh.inboxHandled(h.owner);
    };

    it("gives the stranded ready head one more run, then tells the parent", async () => {
      const h = harness("none");
      const recurringId = await reReadiedResponsiveCron(h);

      // The activation run returns success having made no tool call.
      h.owned.releaseAll();
      await h.settle();

      // No unrelated wake arrives, yet the owner runs again with the head.
      expect(h.starts).toHaveLength(2);
      expect(h.starts[1].unhandled).toContain(recurringId);
      expect(
        h.logs.some(
          (line) => line.includes("returned without selecting") && line.includes(recurringId)
        )
      ).toBe(true);
      expect(parentNotices(h)).toEqual([]);

      // A second no-op return over the same attention is not retried again:
      // the parent hears about it instead.
      h.owned.releaseAll();
      await h.settle();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.starts).toHaveLength(2);
      const notices = parentNotices(h);
      expect(notices).toHaveLength(1);
      expect(String(notices[0].payload.note)).toContain(recurringId);
      expect(notices[0].payload.actorId).toBe(h.owner);
      // The attention stays unhandled and selectable for the owner's next run.
      expect(h.rowsFor(recurringId).filter((entry) => entry.handledAt === null)).toHaveLength(1);
      expect(h.mesh.hasOnlyExhaustedWork(h.owner)).toBe(false);
      h.db.close();
    });

    it.each([
      [
        "snoozes",
        (h: ReturnType<typeof harness>, id: string) =>
          h.repo.writeSnooze(id, "2026-10-16T00:00:00.000Z", h.owner),
      ],
      [
        "completes",
        (h: ReturnType<typeof harness>, id: string) =>
          h.repo.setTerminalStatus(id, "done", "read", null, h.owner),
      ],
      [
        "handles the attention of",
        (h: ReturnType<typeof harness>, id: string) => {
          const [row] = h.rowsFor(id).filter((entry) => entry.handledAt === null);
          h.inbox.markHandled(h.owner, [row.id]);
        },
      ],
    ] as const)("adds no wake when the run %s the head without selecting", async (_label, act) => {
      const h = harness("none");
      const recurringId = await reReadiedResponsiveCron(h);

      act(h, recurringId);
      h.owned.releaseAll();
      await h.settle();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.starts).toHaveLength(1);
      expect(parentNotices(h)).toEqual([]);
      h.db.close();
    });

    /** An ordinary head and a direct message delivered together to an idle owner. */
    async function messageWithOrdinaryHead(h: ReturnType<typeof harness>) {
      const head = h.repo.create({
        ownerId: h.owner,
        title: "Ordinary head",
        creatorId: TEST_USER_ID,
      });
      h.mesh.sendMessage(h.owner, "a direct question", "root");
      await h.settle();
      expect(h.starts.map((start) => start.responsive)).toEqual([false]);
      const unhandled = h.inbox.list(h.owner, { status: "unhandled" }).entries;
      const message = unhandled.find((entry) => entry.payload.type === "mesh.message");
      const attention = unhandled.find((entry) => entry.payload.obligationId === head.id);
      expect(message).toBeDefined();
      expect(attention?.payload.type).toBe("obligation.ready_head");
      return { headId: head.id, messageId: message?.id ?? "", attentionId: attention?.id ?? "" };
    }

    it("leaves runs that select and answer messages to the handled-entry follow-up", async () => {
      // The steward's pinned case: a message-woken actor answers and returns
      // while an ordinary head sits ready. Its mark_handled already wakes it
      // again because work remains, so the rule records nothing, even when
      // two runs in a row each answer a message and defer the head.
      const h = harness("none");
      const { headId, messageId } = await messageWithOrdinaryHead(h);

      selectAndHandle(h, messageId);
      h.mesh.sendMessage(h.owner, "a second question", "root");
      h.owned.releaseAll();
      await h.settle();
      expect(h.starts).toHaveLength(2);
      expect(h.starts[1].unhandled).toContain(headId);

      const second = h.inbox
        .list(h.owner, { status: "unhandled" })
        .entries.find((entry) => entry.payload.type === "mesh.message");
      expect(second).toBeDefined();
      selectAndHandle(h, second?.id ?? "");
      h.owned.releaseAll();
      await h.settle();
      expect(h.starts).toHaveLength(3);
      expect(h.starts[2].unhandled).toEqual([headId]);
      expect(recordedReturn(h)).toBe(false);
      expect(parentNotices(h)).toEqual([]);
      h.db.close();
    });

    it("starts the count over after a selecting run, and can tell the parent again", async () => {
      // Two unselected returns in a row tell the parent. A run that selects
      // anything shows the actor has its inbox tools, so the count starts over
      // and a later pair of strands reaches the parent again.
      const h = harness("none");
      const { headId, messageId } = await messageWithOrdinaryHead(h);

      // 1-2. Two runs select nothing: one follow-up, then the first notice.
      h.owned.releaseAll();
      await h.settle();
      expect(h.starts).toHaveLength(2);
      h.owned.releaseAll();
      await h.settle();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.starts).toHaveLength(2);
      expect(parentNotices(h)).toHaveLength(1);

      // 3. A later run answers the message; its mark_handled wakes it again.
      h.mesh.sendMessage(h.owner, "nudge", "root");
      await h.settle();
      expect(h.starts).toHaveLength(3);
      selectAndHandle(h, messageId);
      h.owned.releaseAll();
      await h.settle();
      expect(h.starts).toHaveLength(4);
      expect(parentNotices(h)).toHaveLength(1);

      // 4. That run selects nothing: the count started over, so it earns a
      // follow-up rather than a notice...
      h.owned.releaseAll();
      await h.settle();
      expect(h.starts).toHaveLength(5);
      expect(h.starts.at(-1)?.unhandled).toContain(headId);
      expect(parentNotices(h)).toHaveLength(1);

      // 5. ...and a second unselected return reaches the parent again.
      h.owned.releaseAll();
      await h.settle();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.starts).toHaveLength(5);
      expect(parentNotices(h)).toHaveLength(2);
      h.db.close();
    });

    it("adds no wake when the run selected the head itself", async () => {
      // Selected head attention belongs to the selected-work retry and strict
      // head closure, not to this rule.
      const h = harness("none");
      const { headId, attentionId, messageId } = await messageWithOrdinaryHead(h);

      h.mesh.selectInboxEntries(h.owner, [messageId, attentionId]);
      h.repo.setTerminalStatus(headId, "done", "finished", null, h.owner);
      h.inbox.markHandled(h.owner, [messageId, attentionId], undefined, "answered and finished");
      h.owned.releaseAll();
      await h.settle();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.starts).toHaveLength(1);
      expect(parentNotices(h)).toEqual([]);
      expect(recordedReturn(h)).toBe(false);
      h.db.close();
    });

    it("adds no wake for exhausted attention", async () => {
      // Attention already exhausted by the selected-work retry has been
      // reported, and selecting it is refused, so a follow-up would be futile.
      const counts = new Map<string, number>();
      const h = harness("none", { completedFocusEntryCounts: () => counts });
      const { attentionId } = await messageWithOrdinaryHead(h);
      counts.set(attentionId, 2);
      h.owned.releaseAll();
      await h.settle();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.starts).toHaveLength(1);
      expect(parentNotices(h)).toEqual([]);
      h.db.close();
    });

    it.each([
      ["an ordinary", false],
      ["a responsive", true],
    ] as const)("holds its count while a voice session holds %s head's wake", async (_label, responsive) => {
      // Run manager holds a follow-up for seen work while a voice session is
      // active, and the session's end re-nudges held work, so the rule adds no
      // wake then; the count it had stands rather than starting over.
      let voice = false;
      const h = harness("none", { isVoiceSessionActive: () => voice });
      if (responsive) await reReadiedResponsiveCron(h);
      else await messageWithOrdinaryHead(h);

      // 1. A no-op return earns the one follow-up.
      h.owned.releaseAll();
      await h.settle();
      expect(h.starts).toHaveLength(2);

      // 2. The next no-op return happens during a voice session: nothing.
      voice = true;
      h.owned.releaseAll();
      await h.settle();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.starts).toHaveLength(2);
      expect(parentNotices(h)).toEqual([]);

      // 3. After the session, the next no-op return is the second in the
      // count: the parent is told and no further follow-up is added.
      voice = false;
      h.mesh.sendMessage(h.owner, "after the call", "root");
      await h.settle();
      expect(h.starts).toHaveLength(3);
      h.owned.releaseAll();
      await h.settle();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.starts).toHaveLength(3);
      expect(parentNotices(h)).toHaveLength(1);
      h.db.close();
    });

    it("counts only the owner's current head, not one a higher-priority head demoted", async () => {
      // Entries are appended per head transition and none is retired when the
      // head moves, so a demoted head's older entry stays unhandled while that
      // obligation is still ready. Leaving it is correct prioritisation: when
      // the new head clears, the demoted one gets a fresh transition entry.
      const h = harness("none");
      const demoted = h.repo.create({
        ownerId: h.owner,
        title: "Ordinary head, later demoted",
        creatorId: TEST_USER_ID,
      });
      await h.settle();
      expect(h.starts).toHaveLength(1);
      expect(h.starts[0].unhandled).toEqual([demoted.id]);

      // Mid-run, a responsive obligation becomes the owner's head.
      const head = h.repo.create({
        ownerId: h.owner,
        title: "Responsive head",
        responsive: true,
        creatorId: TEST_USER_ID,
      });
      expect(h.repo.readyHeads().get(h.owner)).toBe(head.id);

      // The run returns without selecting the demoted head's entry. The new
      // head's own transition entry is what wakes the owner, once.
      h.owned.releaseAll();
      await h.settle();
      expect(h.starts).toHaveLength(2);
      expect(h.starts[1].unhandled).toEqual(expect.arrayContaining([demoted.id, head.id]));
      expect(recordedReturn(h)).toBe(false);

      // Two returns that leave the current head unselected earn its one
      // follow-up and then a parent notice naming the head alone.
      h.owned.releaseAll();
      await h.settle();
      expect(h.starts).toHaveLength(3);
      h.owned.releaseAll();
      await h.settle();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.starts).toHaveLength(3);
      const notices = parentNotices(h);
      expect(notices).toHaveLength(1);
      expect(String(notices[0].payload.note)).toContain(head.id);
      expect(String(notices[0].payload.note)).not.toContain(demoted.id);
      h.db.close();
    });
  });
});

describe("obligation manage policy at the write (#1289)", () => {
  // The obligations MCP over the production policy (`canManageObligation`) and
  // the production in-process writer. A grant revocation or a reparent that
  // has happened before a write is decided refuses it before anything is
  // written or delivered, including one that happens while the tool awaits
  // matcher validation, its only await before the write.
  let db: Database.Database;
  let repo: ObligationRepository;

  beforeEach(() => {
    db = new Database(":memory:");
    runMigrations(db);
    repo = new ObligationRepository(db);
  });

  afterEach(() => db.close());

  function world() {
    const fixture = setup();
    const { mesh, capabilityGrants, registry } = fixture;
    const manager = mesh.spawn({ charter: "manager", parentId: "root" });
    const worker = mesh.spawn({ charter: "worker", parentId: manager });
    const elsewhere = mesh.spawn({ charter: "elsewhere", parentId: "root" });
    const admin = mesh.spawn({ charter: "admin", parentId: "root" });
    capabilityGrants.grant({
      actorId: admin,
      capability: OBLIGATIONS_ADMIN_CAPABILITY,
      grantedBy: "operator:test",
      grantedAt: "2026-11-12T00:00:00.000Z",
    });
    repo.setActorExists((id) => registry.get(id)?.status === "active");
    repo.create({ id: "target", title: "target", ownerId: worker });
    const effects: string[] = [];
    repo.setReadyHeadListener((change) => {
      effects.push(`ready-head:${change.ownerId}`);
    });
    const revokeAdmin = () =>
      capabilityGrants.revoke(admin, OBLIGATIONS_ADMIN_CAPABILITY, "2026-11-12T00:01:00.000Z");
    return { mesh, manager, worker, elsewhere, admin, effects, revokeAdmin };
  }

  async function call(
    mesh: ActorMesh,
    actorId: string,
    name: string,
    args: Record<string, unknown>,
    validateCompletionMatcher?: () => Promise<void>
  ): Promise<{ isError?: boolean; text: string }> {
    const server = createObligationsMcpServer(obligationStore(db, repo), actorId, {
      canManage: (callerId, obligation) => mesh.canManageObligation(callerId, obligation),
      validateCompletionMatcher,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "manage-policy", version: "0.0.0" });
    await client.connect(clientTransport);
    const result = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: { type: string; text?: string }[];
    };
    return { isError: result.isError, text: result.content[0]?.text ?? "" };
  }

  const matcher = { kind: "pr_merged", pr: "github:MEK-Org/rusa/pulls/1" };

  it("lets an obligations-admin and an owner's ancestor write", async () => {
    const { mesh, manager, admin, elsewhere, effects } = world();

    const byAdmin = await call(mesh, admin, "reassign_obligation", {
      id: "target",
      owner_id: elsewhere,
    });
    expect(byAdmin.isError).toBeFalsy();
    expect(repo.require("target").ownerId).toBe(elsewhere);
    expect(effects).toContain(`ready-head:${elsewhere}`);

    const byAncestor = await call(mesh, "root", "set_completion_matcher", {
      id: "target",
      matcher,
    });
    expect(byAncestor.isError).toBeFalsy();
    expect(repo.require("target").completionMatcher).not.toBeNull();

    const notAncestor = await call(mesh, manager, "set_checkpoint", {
      id: "target",
      checkpoint: "standing",
    });
    expect(notAncestor.isError).toBe(true);
  });

  it("refuses an admin whose grant was revoked, without writing or delivering anything", async () => {
    const { mesh, admin, elsewhere, worker, effects, revokeAdmin } = world();
    revokeAdmin();

    const refused = await call(mesh, admin, "reassign_obligation", {
      id: "target",
      owner_id: elsewhere,
    });

    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("not authorized to reassign this obligation");
    expect(repo.require("target").ownerId).toBe(worker);
    expect(effects).toEqual([]);
  });

  it("refuses a former ancestor after a reparent, without writing or delivering anything", async () => {
    const { mesh, manager, worker, elsewhere, effects } = world();
    mesh.reparentThread(worker, elsewhere);

    const refused = await call(mesh, manager, "reassign_obligation", {
      id: "target",
      owner_id: manager,
    });

    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("not authorized to reassign this obligation");
    expect(repo.require("target").ownerId).toBe(worker);
    expect(effects).toEqual([]);

    const byNewAncestor = await call(mesh, elsewhere, "reassign_obligation", {
      id: "target",
      owner_id: elsewhere,
    });
    expect(byNewAncestor.isError).toBeFalsy();
    expect(repo.require("target").ownerId).toBe(elsewhere);
  });

  it("refuses an unauthorized caller before awaiting matcher validation", async () => {
    const { mesh, manager, elsewhere, worker, effects } = world();
    let validations = 0;
    const validate = async () => {
      validations += 1;
    };

    const matcherRefused = await call(
      mesh,
      elsewhere,
      "set_completion_matcher",
      { id: "target", matcher },
      validate
    );
    expect(matcherRefused.isError).toBe(true);
    expect(matcherRefused.text).toContain("not authorized to manage this obligation");

    const createRefused = await call(
      mesh,
      elsewhere,
      "create_obligation",
      { title: "blocked", owner_id: worker, blocked_by: ["target"], completion_matcher: matcher },
      validate
    );
    expect(createRefused.isError).toBe(true);
    expect(createRefused.text).toContain(
      "not authorized to manage this obligation's prerequisites"
    );

    expect(validations).toBe(0);
    expect(repo.require("target").completionMatcher).toBeNull();
    expect(effects).toEqual([]);

    // An authorized caller is still validated once, then written.
    const allowed = await call(
      mesh,
      manager,
      "set_completion_matcher",
      { id: "target", matcher },
      validate
    );
    expect(allowed.isError).toBeFalsy();
    expect(validations).toBe(1);
    expect(repo.require("target").completionMatcher).not.toBeNull();
  });

  it("refuses a revocation or reparent made while matcher validation is awaited", async () => {
    const { mesh, manager, worker, elsewhere, admin, effects, revokeAdmin } = world();

    const revoked = await call(
      mesh,
      admin,
      "set_completion_matcher",
      { id: "target", matcher },
      async () => revokeAdmin()
    );
    expect(revoked.isError).toBe(true);
    expect(revoked.text).toContain("not authorized to manage this obligation");

    const reparented = await call(
      mesh,
      manager,
      "create_obligation",
      {
        title: "blocked",
        owner_id: worker,
        blocked_by: ["target"],
        completion_matcher: matcher,
      },
      async () => mesh.reparentThread(worker, elsewhere)
    );
    expect(reparented.isError).toBe(true);
    expect(reparented.text).toContain("not authorized to manage this obligation's prerequisites");

    expect(repo.require("target").completionMatcher).toBeNull();
    expect(repo.listOwned(worker).map((obligation) => obligation.id)).toEqual(["target"]);
    expect(effects).toEqual([]);
  });
});

describe("pnpm relink hold through the real mesh admission boundary (#1379)", () => {
  it("starts no run for a worker that gets work while a rename is in flight until the pass, outliving its caller, ends", async () => {
    const root = mkdtempSync(join(tmpdir(), "rusa-relink-hold-"));
    try {
      let released = false;
      let linkedAtRelease = false;
      const runStarts: Array<{ released: boolean; linked: boolean }> = [];
      const files: string[] = [];
      const allLinked = () => files.every((file) => statSync(file).nlink > 1);
      const provider: CodingProvider = {
        name: "probe",
        providerName: "probe",
        run: async () => {
          runStarts.push({ released, linked: allLinked() });
          return { success: true, output: "", exitCode: 0 };
        },
      };
      const { mesh, registry } = setup({ sharedProvider: provider });
      const worker = mesh.spawn({ charter: "worker", parentId: "root" });

      const workersDir = join(root, "workers");
      const projectDir = join(workersDir, worker, "repo");
      const packageDir = join(
        projectDir,
        "node_modules",
        ".pnpm",
        "bulk@1.0.0",
        "node_modules",
        "bulk"
      );
      const storeDir = join(root, "store", "v10");
      mkdirSync(packageDir, { recursive: true });
      writeFileSync(join(projectDir, "node_modules", ".modules.yaml"), `storeDir: ${storeDir}\n`);
      for (let i = 0; i < 3; i++) {
        const file = join(packageDir, `f${i}.js`);
        writeFileSync(file, `module.exports = ${i};\n`);
        const storeFile = await pnpmStoreFileForContent(file, storeDir);
        mkdirSync(dirname(storeFile), { recursive: true });
        writeFileSync(storeFile, `module.exports = ${i};\n`);
        files.push(file);
      }

      // While the rename onto one of the 3 files is in flight, work reaches
      // the worker and the caller gives up. The rename stays pending for 10
      // debounce windows, long enough for the mesh to start a run if anything
      // let it.
      let runsAtRelease = -1;
      let callerGivesUp!: () => void;
      const callerTimeout = new Promise<string>((resolve) => {
        callerGivesUp = () => resolve("caller-timeout");
      });
      renameHook.current = async (to) => {
        if (to !== files[1]) return;
        mesh.sendMessage(worker, "work arriving mid-rename", "root");
        callerGivesUp();
        await new Promise((resolve) => setTimeout(resolve, DEBOUNCE * 10));
      };
      // Wired as start.ts wires the tool.
      const deps: PnpmHardlinksToolDeps = {
        hasCapability: () => true,
        workersDir,
        actors: registry,
        hasRunUnderway: (workerId) => mesh.hasRunUnderway(workerId),
        holdRuns: (workerId) => {
          const release = mesh.holdRuns(workerId);
          return () => {
            linkedAtRelease = allLinked();
            runsAtRelease = runStarts.length;
            released = true;
            release();
          };
        },
      };

      const scan = runForceRelinkWorkers(deps, { dryRun: false });
      const callerSaw = await Promise.race([scan.then(() => "settled"), callerTimeout]);
      expect(callerSaw).toBe("caller-timeout");

      const summary = await scan;
      expect(summary[0]?.projects[0]).toEqual(
        expect.objectContaining({ relinked: 3, failed: 0, invariantProblems: 0 })
      );
      // No run started at any point of the pass, the in-flight rename included.
      expect(runsAtRelease).toBe(0);
      expect(linkedAtRelease).toBe(true);

      // The release dispatches the work that waited, once, on the relinked tree.
      await vi.waitFor(() => expect(runStarts).toHaveLength(1));
      expect(runStarts).toEqual([{ released: true, linked: true }]);
    } finally {
      renameHook.current = null;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("responsive recovery after pool exhaustion (#1382)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T10:00:00.000Z"));
  });
  afterEach(() => vi.useRealTimers());

  /**
   * A half-hourly responsive obligation behind real admission, with every
   * lane's quota reading controlled by `exhausted`. `refresh` is the quota
   * update path start.ts runs after each throttle tick.
   */
  async function exhaustionFixture() {
    const { PoolExhaustedError } = await import("./concurrency-limiter.js");
    const db = new Database(":memory:");
    runMigrations(db);
    const repo = new ObligationRepository(
      db,
      (id) => id === "t1" || id === "root",
      () => Date.now()
    );
    const state = { exhausted: false };
    const queue = new UnifiedAdmissionQueue<RawProviderModelConfig>();
    const pacer = new ProviderPacer(0);
    const inboxStore = createMemoryInboxStore();
    const { mesh, fake, tick } = setup({
      inboxStore,
      closure: repo,
      obligations: repo,
      providerGate: (fn, candidates, request) =>
        queue.enqueue(
          fn,
          candidates.map((config) => ({ config, lane: config.provider, pacer })),
          {
            responsive: request.responsive,
            threadId: request.threadId,
            enqueueNormal: request.enqueueNormal,
            isExhausted: () => state.exhausted,
            onResponsivePoolExhausted: () => new PoolExhaustedError("model pool exhausted"),
          }
        ),
    });
    const worker = mesh.spawn({ charter: "half-hourly responsive", parentId: "root" });
    const refusals: unknown[] = [];
    const failedEnds: string[] = [];
    mesh.lifecycleFor(worker).add({
      onError: (event) => {
        refusals.push(event.error);
      },
      onEnd: (event) => {
        if (event.terminal.kind === "result" && !event.terminal.result.success) {
          failedEnds.push(event.runId);
        }
      },
    });
    // The previous cycle is done before attention is wired, so the only
    // occurrence under test is the one that comes due while exhausted.
    repo.create({
      id: "half-hourly",
      title: "Half-hourly",
      ownerId: worker,
      responsive: true,
      recurrence: { policy: "cron", cronExpr: "*/30 * * * *" },
    });
    repo.setTerminalStatus("half-hourly", "done", "previous cycle", null, worker);
    expect(repo.get("half-hourly")?.status).toBe("scheduled");
    repo.setReadyHeadListener(async (change) => {
      await mesh.deliverReadyHeadAttention(
        change.ownerId,
        change.head === null
          ? null
          : {
              id: change.head.id,
              intent: change.head.intent,
              responsive: change.head.effectiveResponsive,
            },
        change.previousHeadId,
        change.sequence,
        change.epoch
      );
    });
    repo.setResponsiveReadyListener(async (obligation, acting) => {
      await mesh.deliverResponsiveReadyAttention(
        obligation.ownerId,
        { id: obligation.id, intent: obligation.intent, readyCount: obligation.readyCount },
        acting === obligation.ownerId
      );
    });
    await tick();
    const runs = () => fake(worker).calls.length;
    const refresh = async () => {
      mesh.resumeExhaustedRefusals(() => state.exhausted);
      queue.refresh();
      await tick();
      await tick();
    };
    // The 10:30 occurrence comes due while every lane reads exhausted.
    const refuseOccurrence = async () => {
      state.exhausted = true;
      vi.setSystemTime(new Date("2026-12-08T10:30:00.000Z"));
      await repo.wakeScheduled("half-hourly", "system:mesh");
      await tick();
      await tick();
    };
    return {
      db,
      repo,
      mesh,
      tick,
      worker,
      state,
      inboxStore,
      runs,
      refresh,
      refuseOccurrence,
      refusals,
      failedEnds,
      PoolExhaustedError,
    };
  }

  it("gives the unserved occurrence one start once eligibility returns, none while exhausted", async () => {
    const f = await exhaustionFixture();
    await f.refuseOccurrence();
    // Fail-fast reporting is unchanged: one refusal, reported as a failed run.
    expect(f.runs()).toBe(0);
    expect(f.refusals).toHaveLength(1);
    expect(f.refusals[0]).toBeInstanceOf(f.PoolExhaustedError);
    expect(f.failedEnds).toHaveLength(1);
    expect(f.repo.get("half-hourly")).toMatchObject({ status: "ready", nextReadyAt: null });

    // Cron boundaries into the ready row stay coalesced.
    for (const at of ["11:00", "11:30"]) {
      vi.setSystemTime(new Date(`2026-12-08T${at}:00.000Z`));
      await f.repo.wakeScheduled("half-hourly", "system:mesh");
      await f.tick();
    }
    // Refreshes while still exhausted start nothing and report nothing new.
    await f.refresh();
    await f.refresh();
    expect(f.runs()).toBe(0);
    expect(f.refusals).toHaveLength(1);
    expect(f.failedEnds).toHaveLength(1);

    f.state.exhausted = false;
    await f.refresh();
    expect(f.runs()).toBe(1);
    // The opportunity is spent: further refreshes do not start another run.
    await f.refresh();
    expect(f.runs()).toBe(1);
    f.db.close();
  });

  it("does not replay when an independent wake started a run first", async () => {
    const f = await exhaustionFixture();
    await f.refuseOccurrence();
    expect(f.runs()).toBe(0);

    // Quota recovers, and an unrelated message reaches the worker before the
    // next refresh: that run serves the pending occurrence.
    f.state.exhausted = false;
    f.mesh.sendMessage(f.worker, "unrelated", "root");
    await f.tick();
    await f.tick();
    expect(f.runs()).toBe(1);

    await f.refresh();
    await f.refresh();
    expect(f.runs()).toBe(1);
    f.db.close();
  });

  it("does not replay once the refused occurrence is no longer pending", async () => {
    const f = await exhaustionFixture();
    // Responsive work that a run which did start was shown and left unhandled.
    // Pushed without a wake; the unrelated message starts that run.
    f.inboxStore.entries.push({
      id: "left-over",
      actorId: f.worker,
      source: "mesh:root",
      deliveredAt: new Date("2026-12-08T10:00:00.000Z"),
      seenAt: null,
      handledAt: null,
      handledNote: null,
      payload: {
        type: "mesh.message",
        messageId: "left-over",
        fromId: "root",
        priority: "responsive",
      },
    });
    f.mesh.sendMessage(f.worker, "unrelated", "root");
    await f.tick();
    await f.tick();
    expect(f.runs()).toBe(1);

    await f.refuseOccurrence();
    expect(f.runs()).toBe(1);
    expect(f.refusals).toHaveLength(1);
    // The refused occurrence is handled elsewhere; what the earlier run left stays.
    const shown = new Set(["left-over"]);
    for (const entry of f.inboxStore.entries) {
      if (entry.actorId !== f.worker || entry.handledAt) continue;
      if (entry.payload.type === "mesh.message") shown.add(entry.id);
      else entry.handledAt = new Date("2026-12-08T10:31:00.000Z");
    }
    expect(
      f.inboxStore.entries
        .filter((entry) => entry.actorId === f.worker && !entry.handledAt)
        .map((entry) => entry.id)
        .sort()
    ).toEqual([...shown].sort());

    f.state.exhausted = false;
    await f.refresh();
    expect(f.runs()).toBe(1);
    f.db.close();
  });

  it("replays an occurrence at most once even if the replay is refused again", async () => {
    const f = await exhaustionFixture();
    await f.refuseOccurrence();
    expect(f.refusals).toHaveLength(1);

    // A replay predicate that disagrees with admission (which still reads every
    // candidate exhausted) wakes the actor once; that wake is refused again.
    expect(f.mesh.resumeExhaustedRefusals(() => false)).toEqual([f.worker]);
    await f.tick();
    await f.tick();
    expect(f.refusals).toHaveLength(2);
    expect(f.failedEnds).toHaveLength(2);

    // The occurrence has had its opportunity: no refusal per tick follows.
    expect(f.mesh.resumeExhaustedRefusals(() => false)).toEqual([]);
    f.state.exhausted = false;
    await f.refresh();
    expect(f.runs()).toBe(0);
    expect(f.refusals).toHaveLength(2);
    f.db.close();
  });
});
