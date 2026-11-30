import type Database from "better-sqlite3";
import type { CapabilityGrantStore } from "../../actor/capability-grants.js";
import type { ExperimentEnrollmentStore } from "../../actor/experiments.js";
import type { HostJobStore } from "../../actor/host-job-store.js";
import type { ObligationActivationScheduler } from "../../actor/os-scheduler.js";
import { inboxEntryHiddenFrom, sharedChatScope } from "../../dashboard/human-chat-scope.js";
import type { PrincipalRef } from "../../principals/principal-ref.js";
import type { InboxRepository } from "../../repositories/inbox-repository.js";
import {
  createInProcessMeshWriter,
  type MeshObligationWriter,
  type MeshWriteRepos,
} from "../mesh-write-operations.js";
import { ActorRunRepository } from "./actor-run-repository.js";
import { AvailabilityHoldRepository } from "./availability-hold-repository.js";
import { DbCapabilityGrantStore } from "./capability-grant-repository.js";
import { ChatRoomRepository } from "./chat-room-repository.js";
import { DbEventSourceOwnerStore } from "./event-source-owner-repository.js";
import { DbEventSourceSubscriptionStore } from "./event-source-subscription-repository.js";
import { DbExperimentEnrollmentStore } from "./experiment-enrollment-repository.js";
import { DbHostJobStore } from "./host-job-repository.js";
import { InboxFocusRepository } from "./inbox-focus-repository.js";
import { InboxMetricRepository } from "./inbox-metric-repository.js";
import { InstanceActorRepository } from "./instance-actor-repository.js";
import { LegacyImportReceiptRepository } from "./legacy-import-receipt-repository.js";
import { MaintenanceRepository } from "./maintenance-repository.js";
import { MeshChatRepository } from "./mesh-chat-repository.js";
import { MeshEventRepository } from "./mesh-event-repository.js";
import { ModelClassRepository } from "./model-class-repository.js";
import { ModelScrapeRepository } from "./model-scrape-repository.js";
import { ObligationRepository } from "./obligation-repository.js";
import { DbPortableContextStore } from "./portable-context-repository.js";
import { PrincipalRepository } from "./principal-repository.js";
import { PushDeviceTokenRepository } from "./push-device-token-repository.js";
import { QuotaScrapeRepository } from "./quota-scrape-repository.js";
import { RawInputRepository } from "./raw-input-repository.js";
import { ReferenceCacheRepository } from "./reference-cache-repository.js";
import { RunPromptRepository } from "./run-prompt-repository.js";
import { SqliteActorRepository } from "./sqlite-actor-repository.js";
import {
  type InboxListenerErrorHandler,
  SqliteInboxRepository,
} from "./sqlite-inbox-repository.js";

/**
 * The host-local execution capabilities a follower instance writes and reads
 * (#1019): run accounting, retained prompts and model scrapes, plus the #1020
 * draft local execution port. Actor rows on this port are installed control
 * snapshots, while inbox consumption and run focus are owned here. Global
 * obligation, placement and grant mutation APIs remain absent.
 */
export type InstanceExecutionRepositories = Pick<
  Repositories,
  "actors" | "inbox" | "inboxFocus" | "meshChat" | "referenceCache" | "actorRuns" | "runPrompts"
> & {
  /**
   * This instance's writer (#1289), narrowed to inbox operations: the local
   * inbox marks go through it so their effects keep commit order, while
   * obligation and grant writes stay off the execution port.
   */
  readonly writer: Pick<MeshObligationWriter, "write">;
};

/** Refuse every write operation outside the `inbox.` family. */
function inboxOnlyWriter(writer: MeshObligationWriter): Pick<MeshObligationWriter, "write"> {
  return Object.freeze({
    write: ((op, input) => {
      if (!String(op).startsWith("inbox.")) {
        return Promise.reject(
          new Error(`write ${String(op)} is not on the instance execution port`)
        );
      }
      return writer.write(op, input);
    }) as MeshObligationWriter["write"],
  });
}

export interface FollowerRepositories {
  /** Locally owned execution state; global obligations and grants stay off this port. */
  readonly execution?: InstanceExecutionRepositories;
  readonly actorRuns: Pick<
    ActorRunRepository,
    "start" | "complete" | "abandon" | "abandonOpen" | "listRecentCompleted"
  >;
  readonly runPrompts: Pick<RunPromptRepository, "recordForActor">;
  /**
   * This host's own model scrapes. Antigravity resolves an explicit selection
   * against the process-local catalog at launch, so a follower restores and
   * refreshes that catalog itself (#878).
   */
  readonly modelScrapes: Pick<
    ModelScrapeRepository,
    | "recordRaw"
    | "recordParsed"
    | "recordParseError"
    | "getLatestForProvider"
    | "getLatestParsedForProvider"
  >;
}

export function createFollowerRepositories(db: Database.Database): FollowerRepositories {
  const runs = new ActorRunRepository(db);
  const prompts = new RunPromptRepository(db);
  const scrapes = new ModelScrapeRepository(db);
  const local = new Repositories(db);
  return Object.freeze({
    execution: Object.freeze({
      actors: local.actors,
      inbox: local.inbox,
      inboxFocus: local.inboxFocus,
      meshChat: local.meshChat,
      referenceCache: local.referenceCache,
      actorRuns: runs,
      runPrompts: prompts,
      writer: inboxOnlyWriter(createInProcessMeshWriter(db, local.meshWriteRepos())),
    }),
    actorRuns: Object.freeze({
      start: (opts) => runs.start(opts),
      complete: (id, opts) => runs.complete(id, opts),
      abandon: (id, reason, endedAt) => runs.abandon(id, reason, endedAt),
      abandonOpen: (reason, endedAt) => runs.abandonOpen(reason, endedAt),
      listRecentCompleted: (actorId, limit) => runs.listRecentCompleted(actorId, limit),
    } satisfies FollowerRepositories["actorRuns"]),
    runPrompts: Object.freeze({
      recordForActor: (actorId, runId, prompt) => prompts.recordForActor(actorId, runId, prompt),
    } satisfies FollowerRepositories["runPrompts"]),
    modelScrapes: Object.freeze({
      recordRaw: (opts) => scrapes.recordRaw(opts),
      recordParsed: (id, models) => scrapes.recordParsed(id, models),
      recordParseError: (id, error) => scrapes.recordParseError(id, error),
      getLatestForProvider: (provider) => scrapes.getLatestForProvider(provider),
      getLatestParsedForProvider: (provider) => scrapes.getLatestParsedForProvider(provider),
    } satisfies FollowerRepositories["modelScrapes"]),
  });
}

/**
 * Aggregate of the entity repositories the actor mesh + the retained
 * `understanding/` subsystem use. The v2 orchestrator/dashboard repositories
 * were removed in the legacy cleanup ; only these three remain:
 *  - meshEvents  — actor-mesh observability (`rusa report`)
 *  - rawInputs   — understanding ingest
 *  - maintenance — the distillation work queue
 */
export class Repositories {
  readonly runPrompts: RunPromptRepository;
  readonly actorRuns: ActorRunRepository;
  /** Hosted actors, plus pointers and cached copies of actors hosted elsewhere (#1020 draft). */
  readonly actors: InstanceActorRepository;
  readonly availabilityHolds: AvailabilityHoldRepository;
  readonly capabilityGrants: CapabilityGrantStore;
  readonly chatRoom: ChatRoomRepository;
  readonly eventSourceOwners: DbEventSourceOwnerStore;
  readonly experimentEnrollments: ExperimentEnrollmentStore;
  readonly eventSourceSubscriptions: DbEventSourceSubscriptionStore;
  readonly hostJobs: HostJobStore;
  readonly legacyImportReceipts: LegacyImportReceiptRepository;
  readonly meshEvents: MeshEventRepository;
  readonly rawInputs: RawInputRepository;
  readonly maintenance: MaintenanceRepository;
  readonly inbox: InboxRepository;
  /**
   * The same object as {@link inbox}, kept concretely so wiring that only the
   * SQLite implementation offers stays reachable from the composition root
   * without widening the abstract contract every other caller sees.
   */
  private readonly sqliteInbox: SqliteInboxRepository;
  readonly inboxFocus: InboxFocusRepository;
  readonly inboxMetrics: InboxMetricRepository;
  readonly meshChat: MeshChatRepository;
  readonly quotaScrapes: QuotaScrapeRepository;
  readonly modelScrapes: ModelScrapeRepository;
  readonly modelClasses: ModelClassRepository;
  readonly obligations: ObligationRepository;
  readonly portableContext: DbPortableContextStore;
  readonly principals: PrincipalRepository;
  readonly pushDeviceTokens: PushDeviceTokenRepository;
  readonly referenceCache: ReferenceCacheRepository;

  constructor(db: Database.Database) {
    this.runPrompts = new RunPromptRepository(db);
    this.actorRuns = new ActorRunRepository(db);
    // Constructed before the actor repository, which writes an actor's principal
    // in the same transaction as the actor row.
    this.principals = new PrincipalRepository(db);
    this.pushDeviceTokens = new PushDeviceTokenRepository(db);
    // Constructed before the actor repository, which resolves a class-bound
    // actor's pool from the live class row on every read.
    this.modelClasses = new ModelClassRepository(db);
    this.referenceCache = new ReferenceCacheRepository(db);
    this.actors = new InstanceActorRepository(
      new SqliteActorRepository(db, this.principals, this.modelClasses),
      this.referenceCache
    );
    this.availabilityHolds = new AvailabilityHoldRepository(db);
    this.capabilityGrants = new DbCapabilityGrantStore(db);
    this.chatRoom = new ChatRoomRepository(db);
    this.eventSourceOwners = new DbEventSourceOwnerStore(db);
    this.experimentEnrollments = new DbExperimentEnrollmentStore(db);
    this.eventSourceSubscriptions = new DbEventSourceSubscriptionStore(db);
    this.hostJobs = new DbHostJobStore(db);
    this.legacyImportReceipts = new LegacyImportReceiptRepository(db);
    this.meshEvents = new MeshEventRepository(db);
    this.rawInputs = new RawInputRepository(db);
    this.maintenance = new MaintenanceRepository(db);
    this.sqliteInbox = new SqliteInboxRepository(db);
    this.inbox = this.sqliteInbox;
    this.inboxFocus = new InboxFocusRepository(db);
    this.meshChat = new MeshChatRepository(db);
    this.inboxMetrics = new InboxMetricRepository(db, () => {
      // One sample asks about the same few principals once per entry.
      const kinds = new Map<string, PrincipalRef | undefined>();
      const scope = sharedChatScope({
        get: (id) => {
          if (!kinds.has(id)) kinds.set(id, this.principals.get(id));
          return kinds.get(id);
        },
      });
      return (entry) => inboxEntryHiddenFrom(entry, this.meshChat, scope);
    });
    this.quotaScrapes = new QuotaScrapeRepository(db);
    this.modelScrapes = new ModelScrapeRepository(db);
    this.obligations = new ObligationRepository(db);
    this.obligations.setPrincipalKind((principalId) => this.principals.get(principalId)?.kind);
    this.portableContext = new DbPortableContextStore(db);
  }

  /**
   * Wire the actor-existence probe against the authoritative actor repository.
   *
   * Separate from construction to keep the obligation repository's callback explicit.
   * Called from `runStart`; without it the obligation store cannot tell a live
   * actor from a typo, which is the omission that let owner drift back in
   * through the write boundary.
   */
  setActorExists(probe: (actorId: string) => boolean): void {
    this.obligations.setActorExists(probe);
  }

  setOsScheduler(scheduler: ObligationActivationScheduler): void {
    this.obligations.setOsScheduler(scheduler);
  }

  /**
   * Journal failures of advisory `onItemsAppended` listeners. Built from a
   * Database alone, the container has no logger of its own; without this line
   * a listener that throws is contained and unrecorded.
   */
  setInboxListenerErrorHandler(handler: InboxListenerErrorHandler): void {
    this.sqliteInbox.setListenerErrorHandler(handler);
  }

  /** The repositories the mesh writer's operations reach (#1289). */
  meshWriteRepos(): MeshWriteRepos {
    return {
      obligations: this.obligations,
      inbox: this.sqliteInbox,
      actors: this.actors,
      actorRuns: this.actorRuns,
      grants: this.capabilityGrants,
      experiments: this.experimentEnrollments,
    };
  }
}

export type { ActorRun, ActorRunOutcome } from "./actor-run-repository.js";
export { ActorRunRepository } from "./actor-run-repository.js";
export type {
  AvailabilityHold,
  AvailabilityHoldScope,
  SetAvailabilityHold,
} from "./availability-hold-repository.js";
export { AvailabilityHoldRepository } from "./availability-hold-repository.js";
export type { ChatRoomMember } from "./chat-room-repository.js";
export { ChatRoomRepository } from "./chat-room-repository.js";
export { DbEventSourceOwnerStore } from "./event-source-owner-repository.js";
export { DbEventSourceSubscriptionStore } from "./event-source-subscription-repository.js";
export { DbExperimentEnrollmentStore } from "./experiment-enrollment-repository.js";
export { DbHostJobStore } from "./host-job-repository.js";
export type { InboxFocusResolution, RunInboxFocus } from "./inbox-focus-repository.js";
export { InboxFocusRepository } from "./inbox-focus-repository.js";
export {
  ALL_INBOX_METRIC_NAMES,
  INBOX_METRIC_NAMES,
  type InboxMetricEntry,
  InboxMetricRepository,
} from "./inbox-metric-repository.js";
export { LegacyImportReceiptRepository } from "./legacy-import-receipt-repository.js";
export { MaintenanceRepository } from "./maintenance-repository.js";
export type { MeshChat } from "./mesh-chat-repository.js";
export { MeshChatRepository } from "./mesh-chat-repository.js";
export type { MeshEvent, MeshEventKind } from "./mesh-event-repository.js";
export { MeshEventRepository } from "./mesh-event-repository.js";
export type { MetricQueryRange, MetricSample } from "./metric-repository.js";
export { MetricRepository } from "./metric-repository.js";
export type { ModelClass } from "./model-class-repository.js";
export { ModelClassRepository } from "./model-class-repository.js";
export type { ModelScrape } from "./model-scrape-repository.js";
export { ModelScrapeRepository } from "./model-scrape-repository.js";
export type {
  CreateObligationInput,
  ListOwnedObligationsOptions,
} from "./obligation-repository.js";
export { MAX_OBLIGATION_PAGE_LIMIT, ObligationRepository } from "./obligation-repository.js";
export { DbPortableContextStore } from "./portable-context-repository.js";
export type { CreateUserInput } from "./principal-repository.js";
export { normalizeEmail, PrincipalRepository } from "./principal-repository.js";
export type { PushDeviceToken } from "./push-device-token-repository.js";
export { PushDeviceTokenRepository } from "./push-device-token-repository.js";
export { QuotaScrapeRepository } from "./quota-scrape-repository.js";
export type { RawInput } from "./raw-input-repository.js";
export { RawInputRepository } from "./raw-input-repository.js";
export { ReferenceCacheRepository } from "./reference-cache-repository.js";
export { SqliteActorRepository } from "./sqlite-actor-repository.js";
export type { InboxListenerErrorHandler } from "./sqlite-inbox-repository.js";
export { SqliteInboxRepository } from "./sqlite-inbox-repository.js";
