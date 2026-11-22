import { randomUUID } from "node:crypto";
import { parseChatWriteScope } from "../chat/chat-write-scope.js";
import { type ChatWakeMode, chatWakeModeFromConfig } from "../chat/wake-mode.js";
import { assertSecretContainment, secretsDirPath } from "../config/secrets.js";
import { getDb } from "../db/index.js";
import type { MeshObligationWriter } from "../db/mesh-write-operations.js";
import { MeshWriteCommittedError } from "../db/mesh-writer.js";
import type { MeshChat } from "../db/repositories/mesh-chat-repository.js";
import type { PrincipalRepository } from "../db/repositories/principal-repository.js";
import { MESH_SYSTEM } from "../mcp/stamp.js";
import {
  isReadyForAttention,
  type Obligation,
  type ObligationReassignment,
  type ObligationStatus,
  prerequisiteEdgeKey,
} from "../obligations/obligation.js";
import { canManageObligation } from "../obligations/owner.js";
import { type Logger, nullLogger } from "../observability/logger.js";
import {
  assertConcreteModelConfig,
  describeModelConfigPool,
  isModelClassReference,
  type ModelConfigInput,
  type ProviderModelConfig,
  type RawProviderModelConfig,
} from "../providers/model-config.js";
import type { AbortReason } from "../providers/termination-attribution.js";
import type { RunResult } from "../providers/types.js";
import { parseReference } from "../references/reference.js";
import type {
  ActorRepository,
  ContextSelectionChange,
  ModelSelectionChange,
} from "../repositories/actor-repository.js";
import {
  EmptyInboxRepository,
  type InboxAppendInput,
  type InboxEntry,
  type InboxPayload,
  type InboxRepository,
  type MarkHandledResult,
} from "../repositories/inbox-repository.js";
import {
  type DurableEventDelivery,
  deduplicatedInboxEntryId,
  type EventManager,
  type EventRoutingKernel,
  type EventSourceOwnershipDiagnostic,
  type RawIntegrationEvent,
} from "../runtime/event-manager.js";
import {
  type MeshProviderGate,
  type QueuedSelection,
  type ResponsiveArrival,
  type ResponsiveArrivalDisposition,
  RunManager,
  VOICE_INBOX_PAYLOAD_TYPE,
} from "../runtime/run-manager.js";
import { randomSupportedVoiceName } from "../voice/tts-voices.js";
import type { VoiceDefinition } from "../voice/voice-catalog.js";
import { googleVoiceConfig } from "../voice/voice-config.js";
import {
  MAX_VOICE_TRANSFER_NOTE_CHARS,
  renderVoiceTransferContext,
} from "../voice/voice-transfer-context.js";
import {
  type ActorLifecycle,
  type ActorLifecycleListener,
  type ActorLifecycleListenerFailure,
  createActorLifecycle,
} from "./actor-lifecycle.js";
import type { ActorHandle, ActorRecord, ActorStatus, ContextConfig } from "./actor-record.js";
import {
  ACTOR_ADMIN_CAPABILITY,
  HOST_GLOBAL_CAPABILITIES,
  MODEL_ADMIN_CAPABILITY,
  OBLIGATIONS_ADMIN_CAPABILITY,
  OPERATOR_PROVISIONED_CAPABILITIES,
} from "./administrative-capabilities.js";
import {
  type CapabilityGrantStore,
  type CapabilityPolicy,
  type DelegationReach,
  effectiveActiveGrants,
  type GrantMutationEffect,
  InMemoryCapabilityGrantStore,
} from "./capability-grants.js";
import { PoolExhaustedError, type RunStartHandle } from "./concurrency-limiter.js";
import { assertSpawnContextSupported, resolveContextSelection } from "./context-selection.js";
import {
  type EventResource,
  type EventSourceOwnerStore,
  type EventSourceOwnership,
  type EventSourceSubscription,
  type EventSourceSubscriptionStore,
  InMemoryEventSourceOwnerStore,
  InMemoryEventSourceSubscriptionStore,
  isSubResourceOf,
  resourceKey,
} from "./event-subscriptions.js";
import {
  assertKnownExperiment,
  EXPERIMENTS,
  type ExperimentDefinition,
  type ExperimentEnrollment,
  type ExperimentEnrollmentChange,
  type ExperimentEnrollmentStore,
  type ExperimentRegistry,
  experimentNames,
  InMemoryExperimentEnrollmentStore,
  isKnownExperiment,
} from "./experiments.js";
import {
  assertGrantAuthority,
  type GrantAuthorityReader,
  isAncestorIn,
} from "./grant-authority.js";
import { generateHandle } from "./handle-generator.js";
import {
  type HeadClosureQuery,
  type HeadClosureShortfall,
  headClosureShortfall,
  type SelectedHeadSnapshot,
  STRICT_HEAD_CLOSURE_EXITS,
} from "./head-closure.js";
import {
  DROPPED_MESSAGE_DETAIL,
  type MeshEventSink,
  NOOP_MESH_EVENT_SINK,
  RUN_TERMINAL_EVENT_KINDS,
} from "./mesh-events.js";
import { type MessageStamp, stampHuman } from "./message-stamp.js";
import type { ScheduledMessage, ScheduledMessageScheduler } from "./os-scheduler.js";
import {
  type ResponsiveInterruptionVerdict,
  type ShadowResponsiveInterruptionClassifier,
  shadowPrediction,
  shadowReactionTarget,
} from "./responsive-interruption.js";
import type { ActorRunMode, RunNudge } from "./trigger-runner.js";

/** `from` attributed to a mechanical (cron-driven) wake delivery — not a peer actor. */
export const SCHEDULER_SENDER_ID = "scheduler";

type ResponsiveReadyAttention = { id: string; intent: string | null; readyCount?: number };
/** The net head change a run made to its own queue, taken at the run's end. */
type RunHeadAttention = {
  from: string | null;
  to: { id: string; intent: string | null; responsive?: boolean };
  epoch: string;
};

/** Runtime contract the mesh needs for routing; provider-backed Actor is one implementation. */
export interface MeshActor {
  readonly id: string;
  requestRun(nudge?: RunNudge): void;
  markUnkillable(): void;
  close(): void;
  readonly isRunning: boolean;
  readonly isQueued?: boolean;
  cancelQueuedRun?(opts?: { retain?: boolean }): boolean;
  /** Cancel a queued reservation and re-admit its same work against current next-run config. */
  rescheduleQueuedRun?(): boolean;
  resumeCancelledRun?(): boolean;
  preemptForResponsive(): { preempted: false } | { preempted: true; phase: "running" | "queued" };
  interrupt?(by: string): { interrupted: boolean; runStartTime?: Date; wasQueued?: boolean };
  getInterruptedWatermark?(): Date | null;
  clearInterruptWatermark?(): void;
  setModelConfig?(modelConfig: ProviderModelConfig[]): void;
  /** Present on provider-backed actors that receive the lifecycle contract. */
  readonly lifecycle?: ActorLifecycle;
}

export type ActorRuntimeState = "queued" | "running" | "idle";

export interface ActorRuntimeStateDelta {
  streamId: string;
  revision: number;
  actorId: string;
  runState: ActorRuntimeState;
  /**
   * State-only deltas are patched in the dashboard without a list fetch. Set
   * this when another thread-list field changed while the run state stayed the
   * same, such as the current inbox focus selected by a running actor.
   */
  refreshThreadSnapshot?: boolean;
}

export interface ActorRuntimeStateSnapshot {
  streamId: string;
  revision: number;
  states: ReadonlyMap<string, ActorRuntimeState>;
}

export interface SpawnRequest {
  /**
   * Execution placement, not persisted on the record. A target is
   * only admitted when the runtime declares placement support through
   * {@link ActorMeshOptions.supportsExecutionTarget}; otherwise the spawn is
   * rejected rather than quietly running the actor in this process.
   */
  executionTarget?: string;
  /** What the new actor owns — authored by the spawning message (B.5). */
  charter: string;
  /** Parent actor, or null for a top-level actor created by the operator. */
  parentId: string | null;
  /**
   * The child's declared provider/model/effort pool — a single entry or a
   * bounded, non-empty, portable-only-above-length-one array (design MEK-Org/rusa#169).
   */
  modelConfig: ModelConfigInput;
  /** Working-memory ownership and portable-context policy. Missing means native. */
  context?: ContextConfig;
  /** Peers to seed the child's address book with (introductions at birth). */
  handles?: ActorHandle[];
  /**
   * Resume an existing provider conversation as this actor's session instead of
   * minting a fresh one. The id is CLI-specific, so it must belong to the chosen
   * `provider` (e.g. an agy conversation for an `antigravity` actor). The actor's
   * charter rides on top of that conversation's accumulated context — this is how
   * you promote an existing conversation into a mesh actor.
   */
  conversationId?: string;
  /** A brief one-line description of what this actor is tasked with, shown under its name in the dashboard. */
  title?: string;
  /**
   * Record the new actor as running outside managed sandboxing (#550). Spawn's
   * default is sandboxed and every existing caller omits this; the operator
   * dashboard's first-actor bootstrap is the only path that may pass `true`,
   * and root control gates that case (empty mesh) before it reaches spawn.
   */
  unsandboxed?: boolean;
}

export type MessageDeliveryResult =
  | { delivered: true }
  | { delivered: false; status?: ActorStatus };

/**
 * One thread's in-flight run.
 *
 * Scheduling remains keyed by actor: the host-owned run journal carries the
 * execution's durable identity, while this state only answers whether the one
 * actor is queued or running. The retire refusal therefore names
 * the thread whose execution prevents retirement.
 */
export interface ActiveRunState {
  actorId: string;
  /** `running` = inside the provider call; `queued` = past its gate, awaiting admission. */
  phase: "running" | "queued";
}

export interface RetireOptions {
  /**
   * Run-guard override: retire immediately even if a run in the subtree is actively
   * running. Operator / root-control only.
   *
   * Deliberately *not* an override for the undisposed-work preflight (#191). Force
   * exists because a wedged actor must stay retirable, and a wedged run is the mesh's
   * own problem to break; a live obligation or an undelivered message is somebody's
   * work, and no flag turns "I could not wait for this run" into "throw that away".
   */
  force?: boolean;
  /**
   * Retire even if runs in the subtree are queued (cancelling the queued runs),
   * but still refuse if any thread in the subtree is actively running.
   */
  forceQueued?: boolean;
}

/** Host-owned live-session operations used by the actor transfer primitive. */
export interface VoiceSessionTransferPort {
  /** Read the caller's unambiguous active session before any authority moves. */
  activeSessionFor(actorId: string): { sessionId: string; principalId: string };
  /** Atomically rebind the caller's active session and return its same UUID. */
  transferActiveSession(fromActorId: string, targetActorId: string): string;
  /** Restore a just-rebound session before its durable handoff was accepted. */
  revertActiveSessionTransfer(sessionId: string, fromActorId: string, targetActorId: string): void;
  /** Tell the dashboard browser that owns this session to reconnect to target. */
  notifySessionTransferred(sessionId: string, targetActorId: string): void;
}

/** One live obligation, in the detail a retirement refusal needs to name it. */
export interface LiveObligationSummary {
  id: string;
  status: string;
  title: string | null;
}

/**
 * The narrow slice of the obligation store the mesh reads.
 *
 * `listLiveOwnedBy` is what lets retirement fail closed on unfinished work; a
 * mesh wired without it — an isolated test, an embedder built before
 * obligations existed — still retires on the run-in-flight guard alone.
 */
export interface MeshObligationPort {
  findLiveByExternalRef(ref: string): { ownerId: string } | null;
  listLiveOwnedBy?(ownerId: string): readonly LiveObligationSummary[];
  /** Point read and unbounded edge reads used only for strict run-local closure. */
  get?(id: string): Obligation | null;
  listDirectChildEdges?(
    parentId: string
  ): Array<{ id: string; status: ObligationStatus; creatorId: string | null }>;
  listPrerequisiteEdges?(
    dependentId: string
  ): Array<{ prerequisiteId: string; status: ObligationStatus }>;
  /** The latest reassignment's message (#947), carried on ready-head attention. */
  latestReassignment?(id: string): ObligationReassignment | null;
  /** Each owner's current rank-1 ready head, in `listOwned` order (#1359). */
  readyHeadRecords?(): Iterable<{ ownerId: string; headId: string; responsive: boolean }>;
}

/**
 * The narrower contract strict obligation handling (#382) actually requires.
 *
 * These reads stay optional on {@link MeshObligationPort} so an embedder that
 * never selects obligation attention keeps working, but they are not optional
 * for head selection: every actor is held to head closure (#917), so selecting
 * a head without this contract is a misconfiguration, not a soft mode.
 * {@link ActorMesh.selectInboxEntries} refuses head attention in that state
 * rather than arming a run whose heads it could not read.
 */
export type MeshObligationClosurePort = MeshObligationPort &
  Required<Pick<MeshObligationPort, "get" | "listDirectChildEdges" | "listPrerequisiteEdges">>;

/** Whether a wired port can answer every read strict closure needs. */
export function supportsObligationClosureReads(
  port: MeshObligationPort | undefined
): port is MeshObligationClosurePort {
  return Boolean(port?.get && port.listDirectChildEdges && port.listPrerequisiteEdges);
}

/**
 * Every head in `heads` refused as unverifiable. Selection refuses to arm a
 * run without the closure reads, so this is the second half of the same
 * fail-closed rule: an armed head never counts as closed on evidence the mesh
 * cannot read.
 */
function unreadableClosure(heads: ReadonlySet<string>): HeadClosureShortfall[] {
  return [...heads].map((obligationId) =>
    headClosureShortfall(
      obligationId,
      null,
      "the mesh obligation closure port is unavailable, so closure cannot be verified"
    )
  );
}

/** One live obligation owned inside a retiring subtree (#191). */
export interface ObligationRetirementBlocker {
  obligationId: string;
  ownerId: string;
  status: string;
  title: string | null;
}

/**
 * One pending scheduled message with an endpoint inside a retiring subtree
 * (#191). `direction` is stated relative to that subtree: `incoming` = awaiting
 * delivery to it, `outgoing` = scheduled by it, `internal` = both.
 */
export interface MessageRetirementBlocker {
  messageId: string;
  fromId: string;
  toId: string;
  deliverAt: string;
  direction: "incoming" | "outgoing" | "internal";
}

/** One live event subscription owned inside a retiring subtree (#540). */
export interface SubscriptionRetirementBlocker {
  resource: string;
  actorId: string;
  kind: "ownership" | "subscription";
}

/** Everything a subtree must dispose of before it can retire — see {@link ActorMesh.retirementBlockers}. */
export interface RetirementBlockers {
  obligations: ObligationRetirementBlocker[];
  messages: MessageRetirementBlocker[];
  subscriptions: SubscriptionRetirementBlocker[];
}

/**
 * Effective event routing authority diagnostic (#369).
 * Distinguishes the governing source, principal, resource level, and liveness for a canonical resource.
 */
/**
 * Public diagnostic from the shared routing kernel (#369). Its field-level
 * #369 semantics live with {@link EventSourceOwnershipDiagnostic}, where the
 * ladder constructs the value.
 */
export type EffectiveRouteDiagnostic = EventSourceOwnershipDiagnostic;

/**
 * The public shape of one currently-owned event source. Config is deliberately
 * an object rather than a feature-specific schema: each event-source consumer
 * owns the version and keys it understands.
 */
export interface EventSourceConfigView {
  resource: EventResource;
  config: Record<string, unknown> | null;
}

function readEventSourceConfig(raw: string | null | undefined): Record<string, unknown> | null {
  if (raw === null || raw === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("configuration is not an object");
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    throw new Error(
      `cannot read event-source configuration: ${error instanceof Error ? error.message : "invalid JSON"}`
    );
  }
}

/**
 * Retirement refused because the subtree still holds work someone has to decide
 * about. Carries the blockers structurally as well as in the message, so a
 * caller that wants to act on them doesn't have to parse prose back out.
 */
export class RetirementBlockedError extends Error {
  constructor(
    readonly blockers: RetirementBlockers,
    message: string
  ) {
    super(message);
    this.name = "RetirementBlockedError";
  }
}

/** Human-readable subject line for a retire refusal — see {@link ActorMesh.retire}. */
/**
 * Bare object-or-array normalization for embedders that skip config-aware
 * validation (tests). Still enforces the one invariant that must never be
 * bypassed: a missing/blank model must fail loudly rather than silently
 * resolve to a provider default (#169).
 */
function normalizeModelConfigList(input: ModelConfigInput): ProviderModelConfig[] {
  // No config in hand here, so a named class cannot be resolved — reject the
  // reference rather than reading it as a tuple with a missing provider.
  const concrete = assertConcreteModelConfig(input);
  const list = Array.isArray(concrete) ? concrete : [concrete];
  return list.map((entry) => {
    const model = entry.model?.trim();
    if (!model) {
      throw new Error(
        `modelConfig entry for provider "${entry.provider}" is missing a model — omitted/blank models are not allowed, since that would silently select the provider's default`
      );
    }
    return { provider: entry.provider, model, effort: entry.effort };
  });
}

function describeActiveRuns(target: string, busy: readonly ActiveRunState[]): string {
  const named = busy.map((r) => `${r.actorId} (${r.phase})`).join(", ");
  const self = busy.find((r) => r.actorId === target);
  if (busy.length === 1) {
    return self
      ? `it has a run in flight — ${named}`
      : `a thread in its subtree has a run in flight — ${named}`;
  }
  return `${busy.length} threads in its subtree have runs in flight — ${named}`;
}

/** How many blockers of each kind a refusal spells out before summarising the rest. */
const LISTED_RETIREMENT_BLOCKERS = 10;

function listWithOverflow<T>(items: readonly T[], render: (item: T) => string): string[] {
  const lines = items.slice(0, LISTED_RETIREMENT_BLOCKERS).map(render);
  if (items.length > LISTED_RETIREMENT_BLOCKERS) {
    lines.push(`  …and ${items.length - LISTED_RETIREMENT_BLOCKERS} more`);
  }
  return lines;
}

/**
 * The retirement refusal an actor actually reads. Every blocker is named by a
 * stable id and paired with the operation that clears it, because the whole
 * point of refusing is that the caller can then resolve each one and retry —
 * a refusal that only says "there is pending work" leaves them nothing to do.
 */
function describeRetirementBlockers(target: string, blockers: RetirementBlockers): string {
  const lines: string[] = [];
  if (blockers.obligations.length > 0) {
    lines.push(
      `${blockers.obligations.length} live obligation(s) owned in its subtree — reassign or finish each:`
    );
    lines.push(
      ...listWithOverflow(
        blockers.obligations,
        (o) =>
          `  ${o.obligationId} [${o.status}] owned by ${o.ownerId}${o.title ? ` — ${o.title}` : ""}`
      )
    );
  }
  if (blockers.messages.length > 0) {
    lines.push(
      `${blockers.messages.length} pending scheduled message(s) touching its subtree — ` +
        "cancel each with cancel_scheduled_message, re-sending any that still matter:"
    );
    lines.push(
      ...listWithOverflow(
        blockers.messages,
        (m) => `  ${m.messageId} [${m.direction}] ${m.fromId} -> ${m.toId} at ${m.deliverAt}`
      )
    );
  }
  if (blockers.subscriptions.length > 0) {
    // Each kind names the tool that actually clears it, and each kind has an
    // exit the retirer can take without the holder's cooperation — a wedged
    // holder must not make its subtree unretirable. Ownership is only ever
    // reached by delegation (root owns the configured roots; nothing else mints
    // it), so it leaves the same way: the holder delegates it onward — its
    // parent included — or the owner above it reclaims it. A direct
    // subscription is dropped by its holder, or by any ancestor naming the
    // holder (the same authority that retires it). `unsubscribe_event_source`
    // is deliberately not an ownership release: ownership with no receiver
    // would route by whichever ancestor happens to be live, which is the
    // implicit fallback #540 refuses to add.
    lines.push(
      `${blockers.subscriptions.length} live event subscription(s) owned in its subtree — ` +
        "[ownership]: the holder delegates it onward (delegate_event_source, its parent included) " +
        "or the owner above it reclaims it (reclaim_event_source); " +
        "[subscription]: the holder unsubscribes (unsubscribe_event_source), or an ancestor " +
        "unsubscribes it for them (unsubscribe_event_source with thread_id set to the holder):"
    );
    lines.push(
      ...listWithOverflow(
        blockers.subscriptions,
        (s) => `  ${s.resource} [${s.kind}] held by ${s.actorId}`
      )
    );
  }
  return [
    `cannot retire ${target}: its subtree still holds work that needs an explicit decision.`,
    ...lines,
    "Nothing was retired. Resolve every blocker above, then retire again.",
  ].join("\n");
}

/**
 * Principals that act with operator authority rather than as a thread in the
 * ownership tree: the root LLM's control surface, a human, and the e2e
 * controller. Their scope is enforced by the surface that mints them, not by
 * ancestry, since none of them is a node in the tree to begin with.
 */
function isTrustedControlPrincipal(by: string, principals?: PrincipalRepository): boolean {
  return (
    by === "root-llm" ||
    by === "e2e-controller" ||
    (principals !== undefined && principals.getUser(by) !== undefined)
  );
}

export interface MechanicalInboxForensics {
  runId?: string;
  actorId?: string;
  originalFromId?: string;
  pendingMessageId?: string;
  exitCode?: number;
  status?: string;
  abortReason?: AbortReason;
}

/** What the mesh hands the factory to build a live {@link Actor} for a record. */
export interface ActorFactoryContext {
  executionTarget?: string;
  /** The record at spawn time. Use {@link getRecord} for the *current* state. */
  record: ActorRecord;
  /** Read the live record (charter + handles can change between wakes). */
  getRecord: () => ActorRecord | undefined;
  mesh: ActorMesh;
  /** Ordered actor/run observers, already registered with mesh bookkeeping first. */
  lifecycle: ActorLifecycle;
  /**
   * Wrap the provider run in the shared cross-actor concurrency gate. The
   * actor supplies its declared candidate pool; the gate atomically selects
   * (quotes/reserves) the earliest-eligible canonical provider pacing lane —
   * declaration order breaks ties — and hands the selected tuple to `fn`.
   */
  gate: <T>(
    fn: (selected: RawProviderModelConfig) => Promise<T>,
    candidates: readonly RawProviderModelConfig[],
    responsive: boolean
  ) => RunStartHandle<T>;
  /** Lease check run before each wake; returns false (and retires) when exhausted. */
  beforeRun: (context: { mode: ActorRunMode }) => boolean;
  /** Final admission after provider pacing selects a run, before it launches. */
  admitRun?: (context: { responsive: boolean; mode: ActorRunMode; preflight?: boolean }) => boolean;
  /** Forward the actor-owned runtime state to the mesh-wide sequencer. */
  onRuntimeStateChanged: (state: ActorRuntimeState) => void;
  /**
   * Fires when a genuinely queued (not yet started) run is cancelled —
   * an operator HALT or an explicit interrupt — so the mesh can clear any
   * recorded {@link QueuedSelection} for this actor. Never fires once the
   * run has actually started; onEnd is the clearing point for that case.
   */
  onQueuedRunCancelled?: () => void;
}

export type ActorFactory = (ctx: ActorFactoryContext) => MeshActor;

export interface RetireCleanup {
  name: string;
  /**
   * Physical teardown that would destroy in-flight work must wait for the
   * actor's active run to emit its matching run_end.
   */
  deferUntilRunEnd?: boolean;
  run: (record: ActorRecord) => void | Promise<void>;
}

interface ActorMeshBaseOptions {
  actors: ActorRepository;
  principals?: PrincipalRepository;
  /** This account/subtree's root id. Also backs the grandfathered `"root"` address alias. */
  rootId?: string;
  /** Builds a live Actor for a thread record (resolves provider/cwd/mcp/session). */
  createActor: ActorFactory;
  /**
   * Synchronous, config-aware normalization/validation gate run before a spawn
   * id or durable record is created — bounds the pool, enforces portable-only
   * above length one, validates each tuple, and rejects duplicates.
   */
  validateSpawn?: (req: SpawnRequest) => { modelConfig: ProviderModelConfig[]; warnings: string[] };
  /**
   * Placement gate, consulted for every spawn that names an
   * `executionTarget`. Fail-closed by omission: a runtime that cannot place
   * actors elsewhere leaves this unset, and an explicit target is then refused
   * instead of degrading into a silent local run on the leader.
   */
  supportsExecutionTarget?: (target: string) => boolean;
  /**
   * Synchronous, config-aware validator before staging an actor's
   * `desiredModelConfig` replacement.
   */
  validateModel?: (record: ActorRecord, modelConfig: ModelConfigInput) => ProviderModelConfig[];
  /**
   * Synchronous validator before staging or applying an actor's context mode change.
   */
  validateContext?: (record: ActorRecord, context: ContextConfig) => void;
  /** Cross-actor concurrency cap for non-responsive runs (default 4). */
  maxConcurrent?: number;
  /**
   * Legacy promise-only rate gate. New runtime wiring should use
   * {@link providerGate}; retained for embedders that do not need promotion.
   */
  rateLimit?: <T>(fn: () => Promise<T>, provider: string) => Promise<T>;
  /**
   * Provider pacing composed with the mesh's normal-run concurrency queue.
   * Given the actor's declared candidate pool, atomically selects (quotes and
   * reserves) the earliest-eligible canonical provider lane — with
   * declaration order breaking unresolvable ties — and invokes `fn` with the
   * winning tuple. A responsive run uses that same selection, then bypasses
   * pacing/concurrency after its candidate is reserved.
   */
  providerGate?: MeshProviderGate;
  /**
   * Mesh-wide emergency brake consulted in every worker's `beforeRun`: when it
   * returns true the run is skipped (and, being a skip, won't self-continue), so
   * the mesh quiesces within one run-cycle. Defaults to never-halted.
   */
  isHalted?: (provider?: string, model?: string) => boolean;
  /**
   * Second, independent run-gate term consulted in every worker's `beforeRun`:
   * the in-memory graceful-shutdown brake (see {@link GracefulShutdown}). Kept
   * separate from {@link isHalted} on purpose — the operator HALT is a durable
   * file-backed emergency brake, this is a transient process-local drain a
   * `redeploy` engages before bouncing the service. A fresh process boots it
   * `false`, so there is nothing to clear on restart. Defaults to never-shutting.
   */
  isShuttingDown?: () => boolean;
  /** Id generator — override in tests for determinism. */
  idgen?: () => string;
  /** Clock for `createdAt` — override in tests. */
  now?: () => string;
  /** Display handle resolver for directed delivery. Defaults to deterministic actor handles. */
  handleForId?: (id: string) => string;
  /**
   * Called once per actor as it's retired (after its actor is closed, before the
   * record is marked retired), for resource teardown the mesh doesn't own — e.g.
   * removing the actor's MCP endpoint and its working directory.
   */
  onRetire?: (record: ActorRecord) => void;
  /**
   * Ordered actor/run observers. The mesh's own queue and terminal bookkeeping
   * is always registered first; host integrations follow this declared order.
   */
  lifecycleListeners?: readonly ActorLifecycleListener[];
  /** Forward observer errors to host telemetry or structured logging. */
  onLifecycleError?: (failure: ActorLifecycleListenerFailure) => void;
  /**
   * Called when a run's inbox work finishes, for out-of-band results the mesh
   * doesn't own (e.g. a git-bridge deliverable). `notifyingParent` is true only
   * when the provider returned successfully from a run that selected work its
   * parent sent — the sole case where returned text is delivered to the parent.
   * The hook still fires on every other finish so a consumer can flush pending
   * per-actor state; otherwise a deliverable produced on an external, scheduled,
   * or failed run would linger and leak into a later, unrelated parent notice.
   */
  onRunReturned?: (actorId: string, ctx: { notifyingParent: boolean }) => string | null | undefined;
  /**
   * Durable successful-return counts for the given selected inbox entries.
   * The optional exclusion makes retry eligibility independent of lifecycle
   * listener ordering while the current run is being recorded.
   */
  completedFocusEntryCounts?: (
    actorId: string,
    entryIds: readonly string[],
    excludeRunId?: string
  ) => ReadonlyMap<string, number>;
  /**
   * The process's shared writer (#1289). A parent's clearance of its child's
   * exhausted inbox work goes through it, so the authority check and the write
   * it authorizes run in one transaction. Required with an inbox; see
   * {@link ActorMeshOptions}.
   */
  writer?: Pick<MeshObligationWriter, "write">;
  /**
   * Called once per actor at genuine birth — inside {@link spawn}, after the live
   * actor is registered — for out-of-band side effects the mesh doesn't own (e.g.
   * kicking off avatar generation, ISSUE_NUM). Deliberately NOT invoked by
   * {@link rehydrate} (boot restore) or {@link adopt} (the root), so it fires
   * exactly once per real spawn and never re-runs on restart. Mirrors
   * {@link onRetire}: invoked in a try/catch so a hook throw can't break spawning.
   * The hook must not block — it kicks work off and returns immediately; spawn
   * stays synchronous and returns the id right away (B.5's non-blocking rule).
   */
  onSpawn?: (record: ActorRecord) => void;
  /**
   * Called once per actor as it's revived (after its record is marked active,
   * before the live actor is re-instantiated), for out-of-band side effects the
   * mesh doesn't own — e.g. recreating the actor's working directory.
   */
  onRevive?: (record: ActorRecord) => void;
  /**
   * Called after a capability grant is durably recorded, for live resource
   * wiring the mesh does not own. The production wiring uses this to mount the
   * endpoint and update the actor's provider config for its next run. Runs in
   * the grant's writer effect delivery, in commit order (#1289 D1); it must
   * not await a write it did not make.
   */
  onCapabilityGranted?: (actorId: string, capability: string) => void;
  /**
   * Called when a capability is revoked from an actor , for resource
   * teardown the mesh doesn't own — namely unmounting the granted MCP endpoint so
   * revocation takes effect IMMEDIATELY (a 404), not only at the actor's next
   * reconstruction. Invoked in a try/catch so a hook throw can't break revoke.
   * A writer revocation runs it in that write's effect delivery, in commit
   * order (#1289 D1), and later deliveries wait until it settles; it must not
   * await a write it did not make.
   */
  onCapabilityRevoked?: (actorId: string, capability: string) => Promise<void> | void;
  /**
   * Called after an actor's model is durably updated in the repository,
   * for live resource / provider updating on the active actor.
   */
  onModelSet?: (actorId: string, modelConfig: ProviderModelConfig[], record: ActorRecord) => void;
  /**
   * Per-actor durable-registration cleanup hooks run during retire. Each hook is
   * failure-isolated so one broken teardown cannot stop the rest of the cascade.
   */
  retireCleanups?: RetireCleanup[];
  events?: MeshEventSink;
  /** Durable record store for message content. */
  recordChat?: (opts: {
    id?: string;
    senderId: string;
    recipientId: string;
    body: string;
    sessionId?: string;
    responsive?: boolean;
    responsiveReason?: string;
  }) => string;
  /**
   * Durable store of per-actor capability grants (ISSUE_NUM, phase 1a). Defaults to an
   * in-memory store; the wiring supplies the SQLite-backed one. It is also the
   * sole source of administrative authority (#549): a `capability-admin`
   * holder grants, and only allow-listed capabilities can be granted (see
   * {@link grantableCapabilities}).
   */
  capabilityGrants?: CapabilityGrantStore;
  /**
   * Authority no grant row records (#1087): the default actor's role-derived
   * capabilities, and the grantor whose rows confer nothing. Grant and
   * experiment writes decide authority from it plus the transaction's grant
   * rows (#1289 D1), so it must describe the same view as
   * {@link capabilityGrants}' `activeFor`; the wiring builds both from one
   * policy. Without it, every active grant row counts.
   */
  capabilityPolicy?: () => CapabilityPolicy;
  /**
   * Durable store of per-actor experiment enrollments (#394). Defaults to an
   * in-memory store; the wiring supplies the SQLite-backed one, which is what
   * makes an enrollment survive a restart. Only an `experiment-admin` holder
   * administers enrollments and only registered experiment names are accepted
   * — both enforced here in the mesh, never in the store.
   */
  experimentEnrollments?: ExperimentEnrollmentStore;
  /**
   * The experiment registry enrollments are checked against. Defaults to the
   * hard-coded {@link EXPERIMENTS}; tests of the rollout seam supply their own
   * so it stays exercised while the production registry is empty.
   */
  experimentRegistry?: ExperimentRegistry;
  eventSourceOwners?: EventSourceOwnerStore;
  eventSourceSubscriptions?: EventSourceSubscriptionStore;
  /**
   * The single external-event seam: the host-assembled EventManager, which
   * carries the one routing kernel as {@link EventManager.routing}. Mesh reads
   * its authority ladder from that manager rather than accepting a resolver
   * beside it, so a mesh with two competing routing policies cannot be
   * constructed at all.
   *
   * Mesh retains the manager only to append through it before dispatching the
   * recipients the delivery persisted entries for.
   */
  eventManager?: EventManager;
  /**
   * The event sources this instance is configured for. Direct subscriptions are
   * refused outside them, which is what keeps a subscription from reopening the
   * scope narrowing `config.yaml` closed. Omitted by meshes built without a
   * config (tests, the e2e runner), where there is no scope to enforce.
   */
  configuredEventSources?: readonly EventResource[];
  /**
   * Ownership authority for issue/PR event sources. Optional: without
   * it, routing falls back entirely to subscriptions, which is what every mesh
   * built before obligations existed does.
   */
  obligations?: MeshObligationPort;
  /** Durable actor inbox used for singleton wake recovery. Optional for isolated tests. */
  inboxStore?: InboxRepository;
  /** Optional voice pool for newly spawned actors. */
  supportedVoices?: readonly VoiceDefinition[];
  /** Host-owned leased walkie authority; absent preserves existing dispatch semantics. */
  isVoiceSessionActive?: (actorId: string) => boolean;
  /**
   * Host-owned in-memory session registry. The mesh owns target authorization,
   * inbox delivery, and the durable handoff projection; this port owns only the
   * atomic live-session rebind and dashboard transport notification.
   */
  voiceSessionTransfer?: VoiceSessionTransferPort;
  /** Read existing durable rows for the session; never creates a transcript store. */
  listVoiceSessionChat?: (sessionId: string) => MeshChat[];
  /** General lifecycle hook matching onRunReturned. */
  onQueued?: (actorId: string, context: { responsive: boolean; mode: ActorRunMode }) => void;
  /** Best-effort receipts for entries first accepted into an execution opportunity. */
  onInboxEntriesSeen?: (actorId: string, entries: readonly InboxEntry[]) => void;
  /** Optional JEV policy. In shadow mode (default), it never changes dispatch. In active mode, it conditionally suppresses preemption. */
  responsiveInterruption?: ShadowResponsiveInterruptionClassifier;
  /** The single authority for JEV responsive-interruption mode. Defaults to "shadow". */
  responsiveInterruptionMode?: "shadow" | "active";
  /**
   * Posts a shadow verdict as a reaction on the chat message that arrived.
   * Only ever called when `responsiveInterruption` is also supplied, so an
   * install without the opt-in policy posts nothing even if this is wired.
   */
  reactToChatMessage?: (messageName: string, emoji: string) => Promise<void>;
  /**
   * The allow-list of grantable capability names — typically the keys of the
   * wiring's grantable-MCP registry. A grant of any name outside this set is
   * rejected, bounding what the primitive can ever hand out. Defaults to empty.
   */
  grantableCapabilities?: ReadonlySet<string>;
  /**
   * Configured custom MCP capabilities mapped to their fixed upstream user. A
   * grant of one is accepted only as `<capability>:<user>:read|write`.
   */
  customMcpUserIds?: ReadonlyMap<string, string>;
  /** Host-owned one-shot messages. Production supplies the `at`-backed OS scheduler. */
  scheduledMessages?: ScheduledMessageScheduler;
  /** Atomic boundary for recording a scheduled message's chat/audit rows. */
  withTransaction?: (fn: () => void) => void;
  /** Structured lifecycle records for the host-owned voice transfer boundary. */
  voiceTransferLogger?: Logger;
  /** Host secrets directory for containment checks on generic secret grants. Defaults to secretsDirPath(). */
  secretsDir?: string;
  log?: (msg: string) => void;
}

/**
 * A mesh with a durable inbox marks it seen, decides run-end closure and
 * clears a child's exhausted work through the writer (#1289), so one needs
 * the other.
 */
export type ActorMeshOptions = ActorMeshBaseOptions &
  (
    | { inboxStore?: undefined }
    | { inboxStore: InboxRepository; writer: Pick<MeshObligationWriter, "write"> }
  );

/**
 * The actor scheduler (design Part D — the v2 pump repurposed). It owns the
 * {@link ActorRepository} (durable records) and the set of *live* actors,
 * and provides the mesh's primitives:
 *
 * - {@link spawn} — create a child actor (record + live instance) and return its
 *   id immediately (never blocks the parent — B.5's async rule). It does **not**
 *   wake the child: spawn is not an implicit message; a separate {@link sendMessage}
 *   is what puts the actor to work.
 * - {@link sendMessage} — route a message to a thread's inbox (the one primitive
 *   that subsumes dispatch/postComment/report). Async: a reply arrives later as a
 *   new inbound wake, never a blocking return value.
 * - {@link retire} — the parent's judgment that a child is done; closes the actor
 *   and its subtree and marks the records retired (B.5).
 *
 * The root is created by the wiring and {@link adopt}ed so workers can message it.
 * Execution coordination is not Mesh's: {@link RunManager} owns the live
 * actors, their construction, dispatch, admission, and terminal cleanup. Mesh
 * keeps the durable records and hands the manager an actor id.
 */
interface HeadClosureRunState {
  headObligationIds: Set<string>;
  /**
   * Each strict head as it stood when this actor first selected it in this
   * run, or null when the closure could not read it then. Handoff evidence is
   * scoped to the run against this snapshot, exactly as the child and
   * prerequisite exits are scoped against the pre-existing id sets below: the
   * run must have started with this actor owning the head, and the checkpoint
   * it hands off with must be a rewrite made during the run rather than a
   * standing left over from an earlier one.
   *
   * The first observation is the one kept. Re-selecting the same head later in
   * the run must not refresh the baseline, or a mid-run rewrite followed by a
   * re-selection would read as "unchanged" and a mid-run transfer as "never
   * owned".
   */
  selectedHeads: Map<string, SelectedHeadSnapshot | null>;
  preExistingChildIds: Map<string, Set<string>>;
  preExistingPrerequisiteIds: Map<string, Set<string>>;
  /**
   * The armed heads each selected inbox entry is attention for: a ready-head
   * entry for its own obligation, and every entry of a direct-focus selection
   * for that focus. Marking an entry handled is refused while any of these
   * heads still falls short of closure.
   */
  headsByEntryId: Map<string, Set<string>>;
}

/**
 * Responsive arrivals an active policy is holding back from a running actor's
 * live selection, by inbox entry id: still being weighed, or judged able to
 * wait for the follow-up turn. A decision applies only while its record is
 * still the actor's current one, so any run or selection change that replaces
 * or drops the record makes every earlier decision stale.
 */
interface ActiveInterruptionSuppression {
  pending: Set<string>;
  queued: Set<string>;
}

export class ActorMesh {
  readonly actors: ActorRepository;
  readonly principals?: PrincipalRepository;
  private readonly createActor: ActorFactory;
  private readonly validateSpawn?: (req: SpawnRequest) => {
    modelConfig: ProviderModelConfig[];
    warnings: string[];
  };
  private readonly supportsExecutionTarget?: (target: string) => boolean;
  private readonly validateModel?: (
    record: ActorRecord,
    modelConfig: ModelConfigInput
  ) => ProviderModelConfig[];
  private readonly validateContext?: (record: ActorRecord, context: ContextConfig) => void;
  /** The execution coordinator: live actors, construction, dispatch, admission. */
  private readonly runs: RunManager;
  private readonly isHalted: (provider?: string, model?: string) => boolean;
  private readonly isShuttingDown: () => boolean;
  private readonly idgen: () => string;
  private readonly now: () => string;
  private readonly handleForId: (id: string) => string;
  private readonly rootId?: string;
  private readonly onRetire?: (record: ActorRecord) => void;
  private readonly lifecycleListeners: readonly ActorLifecycleListener[];
  private readonly onLifecycleError?: ActorMeshOptions["onLifecycleError"];
  private readonly onRunReturned?: ActorMeshOptions["onRunReturned"];
  private readonly onSpawn?: (record: ActorRecord) => void;
  private readonly onRevive?: (record: ActorRecord) => void;
  private readonly onCapabilityGranted?: (actorId: string, capability: string) => void;
  private readonly onCapabilityRevoked?: (
    actorId: string,
    capability: string
  ) => Promise<void> | void;
  /**
   * The last unresolved-class reason reported per actor, so a permanently
   * broken binding emits one event rather than one per dispatch attempt.
   * Cleared when the class resolves again.
   */
  private readonly reportedModelClassFailures = new Map<string, string>();
  private readonly onModelSet?: (
    actorId: string,
    modelConfig: ProviderModelConfig[],
    record: ActorRecord
  ) => void;
  private readonly retireCleanups: RetireCleanup[];
  private readonly events: MeshEventSink;
  private readonly recordChat?: (opts: {
    id?: string;
    senderId: string;
    recipientId: string;
    body: string;
    sessionId?: string;
    responsive?: boolean;
    responsiveReason?: string;
  }) => string;
  readonly eventManager?: EventManager;
  private readonly grants: CapabilityGrantStore;
  private readonly experiments: ExperimentEnrollmentStore;
  private readonly capabilityPolicy: () => CapabilityPolicy | null;
  private readonly experimentRegistry: ExperimentRegistry;
  private readonly eventSourceOwners: EventSourceOwnerStore;
  private readonly eventSourceSubscriptions: EventSourceSubscriptionStore;
  private readonly configuredEventSources: readonly EventResource[] | undefined;
  private readonly obligations?: MeshObligationPort;
  /** Captured at selection so root enrollment changes never alter an active run. */
  private readonly headClosureRuns = new Map<string, HeadClosureRunState>();
  private readonly inboxStore?: InboxRepository;
  private unsubscribeInboxAppends?: () => void;
  private unsubscribeInboxHandled?: () => void;
  private unsubscribeGrantMutations?: () => void;
  private dispatchJoiningActiveRunPort?: (actorId: string) => Promise<boolean>;
  /**
   * Recipients of durably committed inbox rows that nothing has woken yet, with
   * the strongest wake their rows are owed. See {@link scheduleAppendedWork}.
   */
  private readonly appendWakesOwed = new Map<string, "preempt" | "join">();
  private readonly supportedVoices: readonly VoiceDefinition[];
  private readonly isVoiceSessionActive: (actorId: string) => boolean;
  private readonly voiceSessionTransfer?: VoiceSessionTransferPort;
  private readonly listVoiceSessionChat?: (sessionId: string) => MeshChat[];
  private readonly onQueued?: ActorMeshOptions["onQueued"];
  private readonly onInboxEntriesSeen?: ActorMeshOptions["onInboxEntriesSeen"];
  private readonly responsiveInterruption?: ShadowResponsiveInterruptionClassifier;
  private readonly responsiveInterruptionMode: "shadow" | "active";
  private readonly activeSuppressions = new Map<string, ActiveInterruptionSuppression>();
  /** Outstanding {@link holdRuns} counts per actor (#1379). */
  private readonly runHolds = new Map<string, number>();
  /** Actors a hold refused at an admission boundary; the last release wakes only these. */
  private readonly heldBackRuns = new Set<string>();
  /**
   * Actors whose final admission (`admitRun`) passed and that have not yet
   * published a runtime state since: the run is crossing into execution.
   * {@link hasRunUnderway} counts them, so a check right after {@link holdRuns}
   * sees a run admitted just before the hold without waiting a turn.
   */
  private readonly admittedRuns = new Set<string>();
  /**
   * Actors whose start was refused by `admitRun` because graceful shutdown was
   * engaged in the gate-to-queue window (#1396). Replayed by
   * {@link resumeCancelledRuns} if shutdown is cancelled (e.g. dry-run cancel).
   */
  private readonly shutdownRefusedRuns = new Set<string>();
  /**
   * Responsive starts that admission refused because every candidate read
   * exhausted (#1382), keyed by actor, holding the responsive inbox entries
   * that refused start was for. {@link resumeExhaustedRefusals} replays each
   * one once; any run that starts in the meantime serves it instead.
   *
   * The record, rather than waking every idle actor with unhandled responsive
   * work on each quota refresh, is what keeps a refresh from re-waking actors
   * that saw responsive entries and deliberately left them unhandled. It is
   * memory only: after a restart, boot inbox reconciliation dispatches every
   * actor with unhandled work once, and a refusal of that dispatch records the
   * occurrence afresh.
   */
  private readonly exhaustedRefusals = new Map<string, readonly string[]>();
  /**
   * Per actor, the responsive entries that already had their opportunity in
   * this process: those unhandled when its latest run started, plus those a
   * replay has woken it for. A refusal never records these, so each occurrence
   * gets at most one replay, even if that replay is refused again (#1382).
   */
  private readonly responsiveOffered = new Map<string, Set<string>>();
  private readonly reactToChatMessage?: ActorMeshOptions["reactToChatMessage"];
  private readonly grantable: ReadonlySet<string>;
  private readonly customMcpUserIds: ReadonlyMap<string, string>;
  private readonly secretsDir: string;
  private readonly log: (msg: string) => void;
  private readonly voiceTransferLog: Logger;
  private scheduledMessages?: ScheduledMessageScheduler;
  private readonly withTransaction: (fn: () => void) => void;
  private readonly runtimeStreamId = randomUUID();
  /** Direct callers without repository changes use this mesh-local epoch. */
  private readonly directReadyHeadEpoch = randomUUID();
  private runtimeRevision = 0;
  private readonly runtimeStateListeners = new Set<(delta: ActorRuntimeStateDelta) => void>();
  private readonly activeRunCounts = new Map<string, number>();
  private readonly deferredRetireCleanups = new Map<
    string,
    { record: ActorRecord; cleanups: RetireCleanup[] }
  >();
  setScheduledMessageScheduler(scheduler: ScheduledMessageScheduler): void {
    this.scheduledMessages = scheduler;
  }

  private readonly selectedInboxEntryIds = new Map<string, string[]>();
  /**
   * Actors whose own run has started and not yet ended, for the ready-head
   * window below. A run that is only queued — behind the concurrency cap or in
   * provider pacing — is outside it: nothing it has done can have moved the
   * head, and nothing would read a buffered transition until the queue drained,
   * so its head attention lands at once (#1071).
   */
  private readonly actorsInRun = new Set<string>();
  /**
   * The unhandled ready-head attention each actor's run started with (#1359).
   * A successful return is judged against this set only, entry by entry, so
   * attention that arrived mid-run, which wakes the actor on its own, is never
   * counted here.
   */
  private readonly runStartReadyHeadEntries = new Map<string, readonly string[]>();
  /**
   * Consecutive successful returns that selected nothing while attention for
   * the actor's current rank-1 head stayed unhandled, per actor and entry
   * (#1359): the first earns one follow-up run, the second tells the parent,
   * and later ones add nothing. Any successful run that selects something, or
   * a return that leaves nothing stranded, starts the count over.
   * Process-local, since boot reconciliation re-nudges unhandled work after a
   * restart anyway.
   */
  private readonly unselectedReadyHeadReturns = new Map<string, Map<string, number>>();
  /**
   * Ready-head churn observed while an actor is mid-run, collapsed at run end
   * into the single net transition (#1645 follow-up, operator 2026-08-30).
   *
   * An actor that files a question under the obligation it is working moves its
   * own head twice in one run — once when the parent is created, again when the
   * child makes that parent wait — so delivering per mutation wakes it about
   * work it just did, and about a head that had already gone waiting by the
   * time the entry landed. `from` is the head the first change displaced; `to`
   * is the head as of the latest change, or null once the queue has no head.
   */
  private readonly runHeadNet = new Map<
    string,
    {
      from: string | null;
      to: { id: string; intent: string | null; responsive?: boolean } | null;
      epoch: string;
    }
  >();
  /**
   * Responsive-ready attention buffered while an actor is mid-run (#632).
   *
   * Generalizes the ready-head deferral principle: an actor must not be
   * interrupted mid-run by downstream results of its own actions. Delivering
   * per mutation would trigger eager preemption or require complex mid-run
   * join disambiguation; instead, self-caused attention is deferred until
   * the run finishes, deduplicated per obligation, and flushed into the inbox
   * if the obligation is still ready and responsive. The buffer is deliberately
   * transient: a process loss re-derives this durable obligation fact through
   * boot {@link reconcileResponsiveReadyAttention}; a live run always flushes
   * through the lifecycle's result or non-result terminal path before another
   * run opens its window.
   */
  private readonly runResponsiveReadyAttention = new Map<
    string,
    Map<string, ResponsiveReadyAttention>
  >();
  /**
   * Ids whose {@link retire} is currently unwinding. A subtree retire recurses
   * into children *before* marking itself retired, so an ancestor mid-retire
   * still reads `status: "active"` in the repository — see
   * {@link resolveDropNotifyTarget}, which must not hand a notification to one.
   */
  private readonly retiring = new Set<string>();
  private readonly lifecycles = new Map<string, ActorLifecycle>();
  private readonly completedFocusEntryCounts?: (
    actorId: string,
    entryIds: readonly string[],
    excludeRunId?: string
  ) => ReadonlyMap<string, number>;
  private readonly writer?: Pick<MeshObligationWriter, "write">;

  constructor(opts: ActorMeshOptions) {
    this.actors = opts.actors;
    this.completedFocusEntryCounts = opts.completedFocusEntryCounts;
    this.writer = opts.writer;
    this.principals = opts.principals;
    this.rootId = opts.rootId;
    this.createActor = opts.createActor;
    this.validateSpawn = opts.validateSpawn;
    this.supportsExecutionTarget = opts.supportsExecutionTarget;
    this.validateModel = opts.validateModel;
    this.validateContext = opts.validateContext;
    this.grants = opts.capabilityGrants ?? new InMemoryCapabilityGrantStore();
    this.experiments = opts.experimentEnrollments ?? new InMemoryExperimentEnrollmentStore();
    this.capabilityPolicy = opts.capabilityPolicy ?? (() => null);
    this.experimentRegistry = opts.experimentRegistry ?? EXPERIMENTS;
    this.eventSourceOwners = opts.eventSourceOwners ?? new InMemoryEventSourceOwnerStore();
    this.eventSourceSubscriptions =
      opts.eventSourceSubscriptions ?? new InMemoryEventSourceSubscriptionStore();
    this.configuredEventSources = opts.configuredEventSources;
    this.obligations = opts.obligations;
    this.inboxStore = opts.inboxStore;
    this.log = opts.log ?? (() => {});
    this.supportedVoices = opts.supportedVoices ?? [];
    this.isVoiceSessionActive = opts.isVoiceSessionActive ?? (() => false);
    this.voiceSessionTransfer = opts.voiceSessionTransfer;
    this.listVoiceSessionChat = opts.listVoiceSessionChat;
    this.onQueued = opts.onQueued;
    this.onInboxEntriesSeen = opts.onInboxEntriesSeen;
    this.responsiveInterruption = opts.responsiveInterruption;
    this.responsiveInterruptionMode = opts.responsiveInterruptionMode ?? "shadow";
    this.reactToChatMessage = opts.reactToChatMessage;
    // A host-global capability is never grantable through the mesh (#549), so
    // a wiring that lists one — the maintenance servers are registered like
    // any other grantable server — neither advertises nor grants it here.
    this.grantable = new Set(
      [...(opts.grantableCapabilities ?? [])].filter((cap) => !HOST_GLOBAL_CAPABILITIES.has(cap))
    );
    this.customMcpUserIds = opts.customMcpUserIds ?? new Map();
    this.secretsDir = opts.secretsDir ?? secretsDirPath();
    if (!opts.inboxStore) {
      this.log(
        "ActorMesh constructed without an inboxStore; dispatch is disabled until durable inbox storage is wired"
      );
    }
    this.runs = new RunManager({
      inbox: opts.inboxStore ?? new EmptyInboxRepository(),
      maxConcurrent: opts.maxConcurrent,
      providerGate: opts.providerGate,
      rateLimit: opts.rateLimit,
      constructActor: (record) => this.createActor(this.factoryContext(record)),
      recordStatus: (actorId) => this.actors.get(actorId)?.status,
      isVoiceSessionActive: (actorId) => this.isVoiceSessionActive(actorId),
      // The dispatch that joins a queued run awaits this before requesting
      // it (#1289 C1b), and owns its failure.
      markInboxSeen: async (actorId) => {
        await this.markInboxSeen(actorId);
      },
      onPreempted: (actorId, phase) => {
        this.recordEvent({
          kind: "run_preempted",
          actorId,
          detail: phase,
          payload: JSON.stringify({ reason: "responsive_notification" }),
        });
      },
      // Only wired when a classifier exists. The hook's presence is what
      // switches `RunManager` into collecting rows, so supplying it
      // unconditionally would make every deployment pay for an observer that
      // has nothing to observe — and would strand the default-path early exit.
      ...(this.responsiveInterruption
        ? {
            onResponsiveArrived: (
              actorId: string,
              arrivals: readonly ResponsiveArrival[],
              isRunning: boolean
            ) => {
              return this.handleResponsiveArrivals(actorId, arrivals, isRunning);
            },
            isPreemptionSuppressed: (actorId: string) => this.isPreemptionSuppressed(actorId),
          }
        : {}),
      onInternalPort: (port) => {
        this.dispatchJoiningActiveRunPort = port.dispatchJoiningActiveRun;
      },
      log: (msg) => this.log(msg),
    });
    this.isHalted = opts.isHalted ?? (() => false);
    this.isShuttingDown = opts.isShuttingDown ?? (() => false);
    this.idgen = opts.idgen ?? (() => randomUUID());
    this.now = opts.now ?? (() => new Date().toISOString());
    this.handleForId = opts.handleForId ?? generateHandle;
    this.onRetire = opts.onRetire;
    this.lifecycleListeners = opts.lifecycleListeners ?? [];
    this.onLifecycleError = opts.onLifecycleError;
    this.onRunReturned = opts.onRunReturned;
    this.onSpawn = opts.onSpawn;
    this.onRevive = opts.onRevive;
    this.onCapabilityGranted = opts.onCapabilityGranted;
    this.onCapabilityRevoked = opts.onCapabilityRevoked;
    // The writer delivers each committed grant or revocation here, in commit
    // order with every other write's effects (#1289 D1).
    this.unsubscribeGrantMutations = this.grants.mutations.on((effect) =>
      this.deliverGrantMutation(effect)
    );
    this.onModelSet = opts.onModelSet;
    this.retireCleanups = [
      ...(opts.retireCleanups ?? []),
      { name: "event subscriptions", run: (record) => this.retireEventSubscriptions(record) },
    ];
    this.events = opts.events ?? NOOP_MESH_EVENT_SINK;
    this.recordChat = opts.recordChat;
    this.voiceTransferLog = opts.voiceTransferLogger ?? nullLogger;
    this.scheduledMessages = opts.scheduledMessages;
    this.withTransaction = opts.withTransaction ?? ((fn) => fn());
    this.eventManager = opts.eventManager;
    if (opts.inboxStore) {
      this.unsubscribeInboxAppends = opts.inboxStore.onItemsAppended((items) => {
        this.scheduleAppendedWork(items);
      });
      this.unsubscribeInboxHandled = opts.inboxStore.onItemsHandled((actorId) => {
        this.cancelEmptyQueuedRun(actorId);
        this.onItemsMarkedHandled(actorId);
      });
    }
  }

  /**
   * Standardized message emission for the ISSUE_NUM spine.
   *
   * `opts.id`, when supplied, is a stable idempotency key (e.g. a
   * scheduled-delivery id minted once at schedule time): the chat row
   * and its events all derive their ids from it so a retry after a crash
   * between the chat write and the caller's own durable bookkeeping re-runs
   * this as a safe no-op (`INSERT OR IGNORE`) instead of duplicating the
   * message.
   */
  recordMessageEmitted(opts: {
    id?: string;
    fromId: string;
    toId: string;
    body: string;
    sessionId?: string;
    responsive: boolean;
    responsiveReason?: string;
    isDrop: boolean;
  }): string | undefined {
    const fromId = this.resolveThreadId(opts.fromId);
    const toId = this.resolveThreadId(opts.toId);
    const msgId = this.writeChatRow({
      id: opts.id,
      fromId,
      toId,
      body: opts.body,
      sessionId: opts.sessionId,
      responsive: opts.responsive,
      responsiveReason: opts.responsiveReason,
    });

    this.recordEvent({
      id: opts.id ? `${opts.id}:sent` : undefined,
      kind: "message_sent",
      actorId: fromId,
      detail: opts.sessionId ?? (opts.isDrop ? DROPPED_MESSAGE_DETAIL : undefined),
      payload: msgId ? JSON.stringify({ messageId: msgId, to: toId }) : undefined,
    });

    if (!opts.isDrop) {
      this.recordEvent({
        id: opts.id ? `${opts.id}:received` : undefined,
        kind: "message_received",
        actorId: toId,
        detail: opts.sessionId,
        payload: msgId ? JSON.stringify({ messageId: msgId, from: fromId }) : undefined,
      });
    }
    return msgId;
  }

  private writeChatRow(opts: {
    id?: string;
    fromId: string;
    toId: string;
    body: string;
    sessionId?: string;
    responsive: boolean;
    responsiveReason?: string;
  }): string | undefined {
    if (!this.recordChat) return undefined;
    try {
      return this.recordChat({
        id: opts.id,
        senderId: opts.fromId,
        recipientId: opts.toId,
        body: opts.body,
        sessionId: opts.sessionId,
        responsive: opts.responsive,
        responsiveReason: opts.responsiveReason,
      });
    } catch (err) {
      this.log(`recordChat failed: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  /** Persist the chat row and sent event when a normalized scheduled message is accepted. */
  recordScheduledMessageSent(opts: ScheduledMessage): string | undefined {
    const fromId = this.resolveThreadId(opts.fromId);
    const toId = this.resolveThreadId(opts.toId);
    if (!this.recordChat) {
      throw new Error("Scheduled message acceptance requires durable chat storage");
    }
    const messageId = this.recordChat({
      id: opts.id,
      senderId: fromId,
      recipientId: toId,
      body: opts.body,
      sessionId: opts.sessionId,
      responsive: opts.responsive,
      responsiveReason: opts.responsiveReason,
    });
    const event = {
      id: `${opts.id}:sent`,
      kind: "message_sent" as const,
      actorId: fromId,
      detail: opts.sessionId,
      payload: JSON.stringify({ messageId, to: toId }),
    };
    // This is part of the acceptance transaction, so unlike ordinary
    // best-effort observability, a persistence failure must reach the caller.
    this.events(event);
    this.updateActiveRunState(event);
    return messageId;
  }

  private recordScheduledMessageReceived(delivery: ScheduledMessage): void {
    const fromId = this.resolveThreadId(delivery.fromId);
    const toId = this.resolveThreadId(delivery.toId);
    this.recordEvent({
      id: `${delivery.id}:received`,
      kind: "message_received",
      actorId: toId,
      detail: delivery.sessionId,
      payload: JSON.stringify({ messageId: delivery.id, from: fromId }),
    });
  }

  /** Record a mesh event; the sink is best-effort and never breaks routing. */
  recordEvent(...args: Parameters<MeshEventSink>): void {
    const [event] = args;
    try {
      this.events(...args);
    } catch (err) {
      this.log(`event sink failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.updateActiveRunState(event);
  }

  /**
   * Return the one lifecycle fanout for an actor. The execution coordinator
   * receives this before construction so observers cannot be smuggled through
   * actor invocation inputs as logging or accounting callbacks.
   */
  lifecycleFor(actorId: string): ActorLifecycle {
    const existing = this.lifecycles.get(actorId);
    if (existing) return existing;
    const lifecycle = createActorLifecycle(
      [
        {
          onQueued: async (event) => {
            await this.actorQueued(event.actorId, event);
          },
          onStart: (event) => {
            this.actorStarted(event.actorId);
          },
          onError: (event) => {
            this.recordExhaustedRefusal(event.actorId, event.error);
          },
          onEnd: (event) => {
            // A result waits on its closure check. An abandoned run waits
            // only on appending attention its run buffered (#1289 C2); with
            // none it ends synchronously, and the listeners after this one
            // see it at once.
            const { terminal } = event;
            if (terminal.kind === "result") {
              return this.finishInboxRun(event.actorId, {
                successful: terminal.result.success,
                runId: event.runId,
              }).finally(() => {
                // The run happened even if finishing it failed: it is
                // accounted, and a selection is run-scoped regardless of its
                // terminal shape. A failure still reaches the lifecycle.
                this.accountRun(event.actorId, terminal.result, event.runId);
                this.clearSelection(event.actorId);
              });
            }
            const flushed = this.abandonInboxRun(event.actorId);
            // A launched run that ended without a result still ended: a pool
            // staged while it ran is due now, not at some later dispatch (#652).
            if (terminal.started) {
              this.applyPendingTarget(event.actorId);
            }
            this.clearSelection(event.actorId);
            // Its buffered attention is appended through the writer; the end
            // settles once those rows have (#1289 C2).
            return flushed;
          },
        },
        ...this.lifecycleListeners,
      ],
      (failure) => {
        this.log(
          `lifecycle ${failure.event} listener failed: ${failure.error instanceof Error ? failure.error.message : String(failure.error)}`
        );
        this.onLifecycleError?.(failure);
      }
    );
    this.lifecycles.set(actorId, lifecycle);
    return lifecycle;
  }

  /**
   * Register an externally-created actor (the root) so the mesh can route
   * messages to it and the repository knows it exists. Idempotent on the record.
   *
   * Boot passes the configured actor's stored record as it stands, so nothing
   * from config is merged in after its one-time import (#1002). The merge onto
   * any existing record is kept for callers that supply a partial record; a
   * field the record omits keeps its stored value.
   */
  adopt(record: ActorRecord, actor: MeshActor): void {
    const existing = this.actors.get(record.id);
    this.actors.upsert(existing ? { ...existing, ...record } : record);
    this.runs.register(record.id, actor);
    if (actor.lifecycle) this.lifecycles.set(record.id, actor.lifecycle);
    else this.lifecycleFor(record.id);
    this.actorRuntimeStateChanged(record.id, this.runtimeStateOf(actor));
  }

  /**
   * Recreate the live {@link Actor} for an existing record — boot restore for
   * actors the repository persisted across a restart. Unlike {@link spawn} it
   * mints no record, grants no handle, and does **not** wake the actor: waking it
   * with no reason would be a phantom run. No-op if it's already live or not
   * active (retired threads stay dead).
   *
   * Rehydration alone does not wake: after all active actors are live, boot-time
   * inbox reconciliation nudges actors with durable work.
   */
  rehydrate(record: ActorRecord): void {
    if (this.runs.isLive(record.id)) return; // already live (e.g. the adopted root)
    if (record.status !== "active") return; // don't revive retired threads
    try {
      const actor = this.runs.instantiate(record);
      this.actorRuntimeStateChanged(record.id, this.runtimeStateOf(actor));
      this.log(`rehydrated ${record.id} (parent ${record.parentId})`);
    } catch (err) {
      this.log(
        `rehydrate(${record.id}) failed, skipping: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  /**
   * Rehydrate every active actor the repository knows about. Call once on boot
   * *after* the root is adopted, so a worker's parent is live before the worker
   * is. Already-live (root) and retired records are skipped.
   */
  rehydrateAll(): void {
    for (const record of this.actors.list()) this.rehydrate(record);
  }

  /**
   * Boot reconciliation for the OS-owned pending-message queue. The `at` jobs
   * are already armed and contain their own payloads; the mesh only removes
   * jobs whose recipients can no longer receive them.
   */
  reconcilePendingDeliveries(): void {
    if (!this.scheduledMessages) return;
    for (const message of this.pendingScheduledMessages()) {
      const recipient = this.actors.get(message.toId);
      if (recipient?.status === "active") continue;
      try {
        this.notifyScheduledDeliveryDropped(message.toId, message);
        this.scheduledMessages.cancelMessageDelivery(message.id);
        this.log(`cancelled scheduled message ${message.id} for inactive actor ${message.toId}`);
      } catch (err) {
        this.log(
          `failed to cancel scheduled message ${message.id} for inactive actor ${message.toId}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }

  /** Boot recovery: nudge each live actor with durable unhandled work at most once. */
  reconcileInbox(): void {
    if (!this.inboxStore) return;
    try {
      for (const work of this.inboxStore.actorsWithUnhandled()) {
        const actorId = work.actorId;
        this.reconcileActorInbox(actorId).catch((err) =>
          this.log(
            `inbox reconciliation for ${actorId} failed: ${err instanceof Error ? err.message : String(err)}`
          )
        );
      }
    } catch (err) {
      // Recovery is a nudge over durable state, not the durability boundary.
      // A later run/sweep can still list the entries; keep boot/shutdown races
      // failure-isolated while making the missed nudge journal-visible.
      this.log(`inbox reconciliation failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * One actor's share of {@link reconcileInbox}: nudge its durable unhandled
   * work unless it is retired or holds only exhausted entries. A remote handle
   * calls this when it drops an admission its follower did not reclaim, since
   * no delivery is coming to wake the work that admission was for (#613).
   */
  async reconcileActorInbox(actorId: string): Promise<boolean> {
    const record = this.actors.get(actorId);
    if (record && record.status !== "active") return false;
    if (this.hasOnlyExhaustedWork(actorId)) return false;
    return this.dispatch(actorId);
  }

  /** Resume recovery: nudge only work that never passed a pre-run halt gate. */
  reconcileUnseenInbox(): void {
    if (!this.inboxStore) return;
    try {
      for (const work of this.inboxStore.actorsWithUnseen()) {
        const record = this.actors.get(work.actorId);
        if (record && record.status !== "active") continue;
        this.wake(work.actorId, "unseen inbox reconciliation");
      }
    } catch (err) {
      this.log(
        `unseen inbox reconciliation failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  /**
   * Boot recovery for ready-head inbox attention (#1645).
   *
   * Verifies that every active actor with a ready head has durable attention in
   * its inbox. Entries are scoped to the source repository's epoch (#513):
   * dedupe is exactly-once within that repository lifetime, repeated reconcile
   * passes over an unchanged head stay silent, and any restart delivers at
   * most the operator-accepted one duplicate attention entry per ready head.
   * Scoping boot reconciliation to the repository epoch guarantees that a
   * missed recurrence whose live append was lost (e.g.
   * process crash between commit and append) always delivers a recovery
   * attention after restart, without colliding with an earlier handled repair
   * entry from a previous process generation.
   */
  async reconcileReadyHeads(obligations: {
    readyHeadEpoch: string;
    readyHeadRecords(): Iterable<{ ownerId: string; headId: string; responsive: boolean }>;
    get(id: string): { id: string; intent: string | null } | null;
  }): Promise<void> {
    if (!this.inboxStore) return;
    try {
      for (const { ownerId, headId, responsive } of obligations.readyHeadRecords()) {
        if (ownerId.startsWith("system:")) continue;
        const actorId = this.resolveThreadId(ownerId);
        const record = this.actors.get(actorId);
        if (!record || record.status !== "active") continue;
        const head = obligations.get(headId);
        if (!head) continue;
        await this.appendReadyHeadEntry(
          actorId,
          { id: head.id, intent: head.intent, responsive },
          null,
          null,
          obligations.readyHeadEpoch
        );
      }
    } catch (err) {
      this.log(
        `ready-head reconciliation failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  /**
   * The mesh's only dispatch input: tell a `RunManager` that an actor may have
   * durable work. The call carries no priority, no item, and no nudge — every
   * one of those is read back out of the inbox — so no caller can describe work
   * the durable record does not already hold. It returns whether an execution
   * opportunity was requested; a dispatch against an actor with nothing
   * unhandled is a no-op, and a dispatch lost entirely is recovered by
   * reconciliation rather than by the sender retrying.
   *
   * Dispatch replaces an in-flight run when the durable work is responsive —
   * operator control, human messages, and `runNow` all mean "now". The one wake
   * that may not is an event copy persisted with a `subscriber` delivery role;
   * that decision lives in {@link scheduleAppendedWork} and
   * {@link dispatchJoiningActiveRun}, so no caller of this method can turn
   * preemption off.
   */
  async dispatch(actorId: string): Promise<boolean> {
    const resolved = this.resolveThreadId(actorId);
    this.appendWakesOwed.delete(resolved);
    return this.runs.dispatch(resolved);
  }

  /**
   * A {@link dispatch} its caller does not wait for, because the caller's own
   * answer is about the work it already made durable, not about the run
   * (#1289 C1b). Its failure is reported here, so it is never silently
   * dropped, and costs only latency: the work stays unhandled, so the next
   * dispatch of this actor or reconciliation still finds it.
   */
  private wake(actorId: string, context: string): void {
    this.dispatch(actorId).catch((err) => this.reportWakeFailure(actorId, context, err));
  }

  /** {@link wake} through {@link dispatchJoiningActiveRun}. */
  private wakeJoining(actorId: string, context: string): void {
    this.dispatchJoiningActiveRun(actorId).catch((err) =>
      this.reportWakeFailure(actorId, context, err)
    );
  }

  private reportWakeFailure(actorId: string, context: string, err: unknown): void {
    this.log(
      `${context} dispatch for ${actorId} failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  isPreemptionSuppressed(actorId: string): boolean {
    actorId = this.resolveThreadId(actorId);
    return this.activeSuppressions.has(actorId);
  }

  private handleResponsiveArrivals(
    actorId: string,
    incoming: readonly ResponsiveArrival[],
    wasRunning: boolean
  ): ResponsiveArrivalDisposition | undefined {
    if (this.responsiveInterruptionMode === "active") {
      return this.handleActiveResponsiveArrivals(actorId, incoming, wasRunning);
    }
    this.shadowResponsiveInterruptions(actorId, incoming, wasRunning);
  }

  private hasLiveUnhandledSelection(actorId: string, selectedEntryIds: readonly string[]): boolean {
    if (selectedEntryIds.length === 0) return false;
    const inbox = this.inboxStore;
    if (!inbox) return false;
    for (const id of selectedEntryIds) {
      const entry = inbox.read(actorId, id);
      if (entry && !entry.handledAt) {
        return true;
      }
    }
    return false;
  }

  /**
   * Drop the actor's held arrivals once the selection they were weighed
   * against no longer stands. Preempt only if one of them is still unhandled
   * and not now part of the run's own selection: otherwise no responsive work
   * is left for a replacement run, and cancelling would only discard the
   * running turn.
   */
  private invalidateActiveInterruption(actorId: string): void {
    const resolved = this.resolveThreadId(actorId);
    const active = this.activeSuppressions.get(resolved);
    if (!active) return;
    this.activeSuppressions.delete(resolved);
    if (!this.runs.liveActor(resolved)?.isRunning) return;
    const selected = new Set(this.selectedInboxEntries(resolved));
    const remaining = [...active.pending, ...active.queued].some((id) => {
      const entry = this.inboxStore?.read(resolved, id);
      return entry && !entry.handledAt && !selected.has(id);
    });
    if (remaining) this.runs.preemptLiveActor(resolved);
  }

  private clearActiveInterruption(actorId: string): void {
    const resolved = this.resolveThreadId(actorId);
    this.activeSuppressions.delete(resolved);
  }

  /**
   * Held arrivals wait on the live selection as a whole, the same test that
   * admitted them: handling one selected entry while others remain open keeps
   * them held. Once the last one is handled, an arrival already judged able to
   * wait keeps waiting for the follow-up turn, so the run can finish its tail
   * steps; the record stays until the run ends, so a later poke cannot preempt
   * it. An arrival still being weighed has no verdict and nothing left to be
   * weighed against, so it falls back to interrupting.
   */
  private onItemsMarkedHandled(actorId: string): void {
    const resolved = this.resolveThreadId(actorId);
    const active = this.activeSuppressions.get(resolved);
    if (!active) return;
    if (this.hasLiveUnhandledSelection(resolved, [...this.selectedInboxEntries(resolved)])) return;
    if (active.pending.size > 0) this.invalidateActiveInterruption(resolved);
  }

  private handleActiveResponsiveArrivals(
    actorId: string,
    incoming: readonly ResponsiveArrival[],
    wasRunning: boolean
  ): ResponsiveArrivalDisposition | undefined {
    const classifier = this.responsiveInterruption;
    if (!classifier || incoming.length === 0 || !wasRunning) return;

    // Explicit Run Now always interrupts immediately without JEV call.
    // Any interrupting batchrow wins: if any row is operator.run_now, preemption cannot be suppressed.
    // The dispatch preempts on its own, so held arrivals are simply dropped.
    if (incoming.some(({ entry }) => entry.payload.type === "operator.run_now")) {
      this.clearActiveInterruption(actorId);
      return { suppressPreemption: false };
    }

    const interrupting = incoming.filter(({ baseline }) => baseline === "interrupt");
    if (interrupting.length === 0) return;

    const selectedEntryIds = [...this.selectedInboxEntries(actorId)];
    if (!this.hasLiveUnhandledSelection(actorId, selectedEntryIds)) {
      // No live unhandled selection: baseline interrupts without JEV call
      this.clearActiveInterruption(actorId);
      return { suppressPreemption: false };
    }

    const active = this.activeSuppressions.get(actorId) ?? {
      pending: new Set<string>(),
      queued: new Set<string>(),
    };
    this.activeSuppressions.set(actorId, active);

    for (const { entry, baseline } of interrupting) {
      const incomingEntryId = entry.id;
      const evaluationId = this.idgen();
      active.pending.add(incomingEntryId);
      // Apply a decision only to the record it was made for; returns whether it applied.
      const settle = (outcome: "interrupt" | "queue"): boolean => {
        if (this.activeSuppressions.get(actorId) !== active) return false;
        if (!active.pending.has(incomingEntryId)) return false;
        if (outcome === "interrupt") {
          this.invalidateActiveInterruption(actorId);
        } else {
          active.pending.delete(incomingEntryId);
          active.queued.add(incomingEntryId);
        }
        return true;
      };

      void classifier
        .evaluate({
          evaluationId,
          actorId,
          incomingEntryId,
          selectedEntryIds,
          pendingEntryIds: [],
        })
        .then((decision) => {
          const applied = settle(decision.outcome);
          this.recordEvent({
            kind: "responsive_interruption_shadow",
            actorId,
            detail: "active",
            payload: JSON.stringify({ evaluationId, baseline, decision, applied }),
          });
          const prediction = shadowPrediction(decision);
          if (prediction) this.postShadowReaction(entry.payload, prediction, incomingEntryId);
        })
        .catch(() => {
          this.log(`responsive interruption active observation failed for ${incomingEntryId}`);
          settle("interrupt");
        });
    }

    return { suppressPreemption: true };
  }

  /**
   * Fire-and-forget shadow decisions over the exact rows the durable inbox
   * identified as newly arrived, before its normal preemption path runs. Only
   * ids cross this seam: message bodies, issue text, and other operational
   * content stay in their source stores.
   *
   * The comparison sets are read synchronously, before the `void`, because
   * they describe the actor's state at the moment the row arrived. Deferring
   * the read past the await boundary would let the run this dispatch is about
   * to preempt change its own selection first, and the decision would then be
   * scored against a world that the arrival had already altered.
   */
  private shadowResponsiveInterruptions(
    actorId: string,
    incoming: readonly ResponsiveArrival[],
    wasRunning: boolean
  ): void {
    const classifier = this.responsiveInterruption;
    if (!classifier || incoming.length === 0 || !wasRunning) return;
    const selectedEntryIds = [...this.selectedInboxEntries(actorId)];
    // Unselected rows are only ever the fallback for an actor holding no
    // selection, so a selection spares the full unhandled scan entirely.
    const pendingEntryIds =
      selectedEntryIds.length > 0 ? [] : this.unselectedInboxEntryIds(actorId, selectedEntryIds);
    for (const { entry, baseline } of incoming) {
      // Explicit Run Now is an operator control, not a classifier candidate.
      // Direct interrupt() does not dispatch at all, preserving its hard path.
      if (entry.payload.type === "operator.run_now") continue;
      const incomingEntryId = entry.id;
      const evaluationId = this.idgen();
      void classifier
        .evaluate({ evaluationId, actorId, incomingEntryId, selectedEntryIds, pendingEntryIds })
        .then((decision) => {
          this.recordEvent({
            kind: "responsive_interruption_shadow",
            actorId,
            detail: "shadow",
            payload: JSON.stringify({ evaluationId, baseline, decision }),
          });
          // The audit row is recorded first and independently: a chat space
          // the bot cannot react in must not cost the measurement this whole
          // feature exists to collect.
          const prediction = shadowPrediction(decision);
          if (prediction) this.postShadowReaction(entry.payload, prediction, incomingEntryId);
        })
        .catch(() => {
          // `evaluate` resolves rather than throws, so this arm covers only a
          // failure to record the observation. It emits no decision — one
          // audit shape means a consumer parses one schema — and exists so a
          // fire-and-forget promise cannot reject unhandled.
          this.log(`responsive interruption shadow observation failed for ${incomingEntryId}`);
        });
    }
  }

  /**
   * Show a shadow verdict where the operator already is, on the arriving chat
   * message. Gated on the classifier's own presence rather than a separate
   * knob, so the opt-in that turns the policy on is the same one that turns
   * this on and a default install posts nothing.
   */
  private postShadowReaction(
    payload: Readonly<Record<string, unknown>>,
    verdict: ResponsiveInterruptionVerdict,
    incomingEntryId: string
  ): void {
    const react = this.reactToChatMessage;
    if (!react) return;
    const target = shadowReactionTarget(payload, verdict);
    if (!target) return;
    // A reaction is an observation aid, never a delivery guarantee. Failures
    // are logged rather than retried; the audit event already holds the
    // verdict either way.
    void react(target.messageName, target.emoji).catch(() =>
      this.log(`responsive interruption shadow reaction failed for ${incomingEntryId}`)
    );
  }

  /** Read the entire durable unhandled set minus the selected rows; a
   * classifier must not infer a comparison target from a convenient first page
   * or a racing "latest" row. */
  private unselectedInboxEntryIds(actorId: string, selectedEntryIds: readonly string[]): string[] {
    const inbox = this.inboxStore;
    if (!inbox) return [];
    const selected = new Set(selectedEntryIds);
    let cursor: string | undefined;
    const entryIds: string[] = [];
    do {
      const page = inbox.list(actorId, { status: "unhandled", limit: 100, cursor });
      for (const entry of page.entries) {
        if (!selected.has(entry.id)) entryIds.push(entry.id);
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return entryIds;
  }

  /**
   * The dispatch that schedules without interrupting. Responsive work still
   * passes the voice hold and is admitted; what it does not do is replace a
   * run already in flight. Private and named so "responsive but not
   * preempting" cannot leak into a control path — its one caller is the
   * after-commit append seam, for rows an event fan-out persisted with a
   * `subscriber` delivery role: only an event's effective owner may have its
   * active run replaced. Self-caused mid-run ready attention is deferred to
   * run end (#632).
   */
  private async dispatchJoiningActiveRun(dest: string): Promise<boolean> {
    const resolved = this.resolveThreadId(dest);
    const dispatchJoiningActiveRun = this.dispatchJoiningActiveRunPort;
    if (!dispatchJoiningActiveRun) return false;
    this.appendWakesOwed.delete(resolved);
    return dispatchJoiningActiveRun(resolved);
  }

  /**
   * The seam between a durable inbox write and scheduling (#388).
   *
   * Every row `append` commits leaves its recipient owed one content-free
   * {@link dispatch} attempt. The notification is advisory by the store's
   * contract — a refused or lost attempt costs latency, not correctness, because
   * {@link reconcileInbox} replays the same fact out of `actorsWithUnhandled()`
   * at boot.
   *
   * The debt is settled by whoever reaches the actor first, and this pays only
   * what nobody else did. Appending paths that still wake their own recipient
   * in the same turn clear the debt, which is what stops a second dispatch from
   * cancelling and re-queueing the run the first one just admitted. What is
   * left over is work that became durable with no one attempting to schedule
   * it: external event fan-out, responsive ready attention (including
   * self-caused attention flushed after its producer's run), and anything
   * else appended without a caller wake. That work gets one content-free
   * attempt instead of waiting for the next boot.
   *
   * The attempt's strength comes from the rows themselves (#632). A row an
   * event fan-out persisted with `deliveryRole: "subscriber"` is owed only a
   * wake that joins a run in flight — a subscriber's copy is entitled to be
   * admitted, never to abort a run that event does not belong to. Every other
   * row, including an owner's copy and anything without a role, is owed the
   * ordinary {@link dispatch}. A recipient's rows coalesce to the strongest
   * wake owed, so one owner copy among subscriber copies still preempts.
   *
   * Deferring to a microtask is what gives the appending turn its chance, and
   * the store's contract asks a listener to stay cheap and hand off rather
   * than block the appender.
   */
  private scheduleAppendedWork(items: readonly InboxEntry[]): void {
    let owed = false;
    for (const item of items) {
      // Keyed the way the two dispatches key their deletes, so a row addressed
      // to "root" and a dispatch of the concrete root id are the same debt.
      const actorId = this.resolveThreadId(item.actorId);
      const wake = item.payload.deliveryRole === "subscriber" ? "join" : "preempt";
      const existing = this.appendWakesOwed.get(actorId);
      if (existing === undefined) owed = true;
      if (existing !== "preempt") this.appendWakesOwed.set(actorId, wake);
    }
    // The only writer above queues this drain whenever it adds a new debt; a
    // drain snapshots and clears the whole map, so an already-owed id only has
    // its wake strengthened here.
    if (!owed) return;
    queueMicrotask(() => {
      const unpaid = [...this.appendWakesOwed];
      this.appendWakesOwed.clear();
      // An advisory wake is never allowed to become the appender's problem,
      // and is not awaited here: this drain runs after the append's effect
      // delivery has returned and holds nothing a dispatch needs (#1289 C1b).
      // A failure is logged, and boot reconciliation still covers it.
      for (const [actorId, wake] of unpaid) {
        if (wake === "join") this.wakeJoining(actorId, "inbox notification");
        else this.wake(actorId, "inbox notification");
      }
    });
  }

  /**
   * Lifecycle boundary after the halt gate and before scheduler admission.
   * The run-scoped state is reset before the seen mark is awaited; the run
   * itself waits on this, so it starts with its entries seen.
   */
  async actorQueued(
    actorId: string,
    context: { responsive: boolean; mode: ActorRunMode }
  ): Promise<InboxEntry[]> {
    actorId = this.resolveThreadId(actorId);
    this.selectedInboxEntryIds.delete(actorId);
    this.clearActiveInterruption(actorId);
    this.headClosureRuns.delete(actorId);
    const entries = context.mode === "ordinary" ? await this.markInboxSeen(actorId) : [];
    try {
      this.onQueued?.(actorId, context);
    } catch (err) {
      this.log(`onQueued(${actorId}) failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return entries;
  }

  /**
   * Lifecycle boundary where the run's provider work begins: open the
   * run-scoped head window. An actor absent from the window — idle, or only
   * queued — delivers head attention immediately, which is what every non-run
   * producer wants (#1071).
   */
  actorStarted(actorId: string): void {
    actorId = this.resolveThreadId(actorId);
    this.actorsInRun.add(actorId);
    // A run that starts sees the same inbox a replay would have (#1382).
    this.exhaustedRefusals.delete(actorId);
    try {
      this.responsiveOffered.set(
        actorId,
        new Set(
          this.unhandledInboxEntries(actorId)
            .filter((entry) => entry.payload.priority === "responsive")
            .map((entry) => entry.id)
        )
      );
    } catch (err) {
      this.log(
        `responsive entries at run start for ${actorId} could not be read: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    this.runHeadNet.delete(actorId);
    this.runResponsiveReadyAttention.delete(actorId);
    // A failed read only forgoes the #1359 follow-up; it must not fail a start.
    try {
      this.runStartReadyHeadEntries.set(
        actorId,
        this.unhandledInboxEntries(actorId)
          .filter((entry) => entry.payload.type === "obligation.ready_head")
          .map((entry) => entry.id)
      );
    } catch (err) {
      this.runStartReadyHeadEntries.delete(actorId);
      this.log(
        `ready-head attention at run start for ${actorId} could not be read: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  /**
   * Mark the entries this actor has unseen now seen through the writer. The
   * mark names them when requested, so one that commits later never stamps an
   * entry delivered meanwhile: that entry's own dispatch still finds it
   * arriving (#1289 C1b). With none unseen there is nothing to write. A mark
   * that committed counts as made even if its answer was lost on the way back:
   * its entries are then reported to no receipt listener, but they are seen.
   * One that did not commit, or may not have, rejects and is not retried here.
   */
  private async markInboxSeen(actorId: string): Promise<InboxEntry[]> {
    if (!this.inboxStore) return [];
    if (!this.writer) throw new Error("this mesh has no writer configured");
    const entryIds = this.inboxStore.unseenEntryIds(actorId);
    if (entryIds.length === 0) return [];
    let entries: InboxEntry[];
    try {
      entries = await this.writer.write("inbox.markSeen", { actorId, entryIds });
    } catch (err) {
      if (!(err instanceof MeshWriteCommittedError)) throw err;
      this.log(`inbox seen mark for ${actorId}: ${err.message}`);
      entries = Array.isArray(err.result) ? (err.result as InboxEntry[]) : [];
    }
    if (entries.length > 0 && this.onInboxEntriesSeen) {
      try {
        this.onInboxEntriesSeen(actorId, entries);
      } catch (err) {
        this.log(
          `inbox receipt failed for ${actorId}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    return entries;
  }

  /**
   * Establish the run-scoped subset that may be marked handled. When supplied,
   * `beforeCommit` must durably record the selection; the in-memory guard is
   * installed only after that callback succeeds.
   */
  selectInboxEntries(
    actorId: string,
    entryIds: string[],
    beforeCommit?: (entries: InboxEntry[]) => void,
    focusedObligationId?: string
  ): InboxEntry[] {
    actorId = this.resolveThreadId(actorId);
    const inboxStore = this.inboxStore;
    if (!inboxStore) throw new Error("Inbox is not configured");
    const unique = [...new Set(entryIds)];
    if (unique.length === 0 || unique.length > 100 || unique.length !== entryIds.length) {
      throw new Error("Select between 1 and 100 unique inbox entry ids");
    }
    const exhausted = this.exhaustedInboxEntryIds(actorId, unique);
    if (exhausted.size > 0) {
      throw new Error(
        `Selected inbox work needs attention after its bounded recovery: ${[...exhausted].join(", ")}`
      );
    }
    const entries = unique.map((id) => {
      const entry = inboxStore.read(actorId, id);
      if (!entry) throw new Error(`Inbox entry not found: ${id}`);
      if (entry.handledAt) throw new Error(`Inbox entry already handled: ${id}`);
      if (this.isVoiceSessionActive(actorId) && entry.payload.priority !== "responsive") {
        throw new Error("ordinary inbox work is held while a voice session is active");
      }
      return entry;
    });
    // Snapshot the selected focus now. A direct focus and selected ready-head
    // attention both contribute: supplying an explicit id must not let an
    // actor bypass a ready head included in the same selection. Direct focus
    // only arms its owning actor; the resolver may record another live row as
    // context, but strict head closure is a commitment of its owner.
    const readyHeadObligationIds = entries.flatMap((entry) =>
      entry.payload.type === "obligation.ready_head" &&
      typeof entry.payload.obligationId === "string"
        ? [entry.payload.obligationId]
        : []
    );
    const focusedObligationIds = [
      ...(focusedObligationId !== undefined ? [focusedObligationId] : []),
      ...readyHeadObligationIds,
    ];
    // Fail closed, and fail here — before the selection commits, so nothing has
    // run yet on heads the mesh cannot read. Every actor is held to head
    // closure (#917), so a mesh without closure reads is a misconfiguration to
    // fix by wiring the port, not a run that silently opts out.
    const closure = this.obligations;
    if (focusedObligationIds.length > 0 && !supportsObligationClosureReads(closure)) {
      throw new Error(
        `Cannot select head attention for ${actorId}: this mesh has no obligation closure port (get, listDirectChildEdges, listPrerequisiteEdges) wired, and every head selection is held to strict closure. Wire the closure port.`
      );
    }
    // Status is a selection-time fact. Keeping only ready focuses in the run
    // state makes a later waiting -> ready transition stay unarmed, while a
    // ready -> waiting transition retains the existing legal exit checks for
    // the run that selected it. A transiently unreadable row
    // remains fail-closed, as it did before status-aware selection: silently
    // releasing a strict run on a failed closure read would be less safe.
    const headObligationIds = supportsObligationClosureReads(closure)
      ? [...new Set(focusedObligationIds)].filter((obligationId) => {
          const focused = closure.get(obligationId);
          // A ready-head read that vanishes remains fail-closed as before. A
          // readable focus must belong to this actor at selection before it can
          // arm a run: an explicit id may name a foreign row, and a durable
          // ready-head entry can outlive a reassignment made after delivery.
          // A foreign row is never this actor's closure commitment.
          if (focused === null) return readyHeadObligationIds.includes(obligationId);
          return focused.status === "ready" && this.resolveThreadId(focused.ownerId) === actorId;
        })
      : [];
    beforeCommit?.(entries);
    this.selectedInboxEntryIds.set(actorId, unique);
    this.invalidateActiveInterruption(actorId);
    if (headObligationIds.length > 0 && supportsObligationClosureReads(closure)) {
      const run: HeadClosureRunState = this.headClosureRuns.get(actorId) ?? {
        headObligationIds: new Set<string>(),
        selectedHeads: new Map<string, SelectedHeadSnapshot | null>(),
        preExistingChildIds: new Map<string, Set<string>>(),
        preExistingPrerequisiteIds: new Map<string, Set<string>>(),
        headsByEntryId: new Map<string, Set<string>>(),
      };
      this.headClosureRuns.set(actorId, run);
      for (const entry of entries) {
        const heads = new Set<string>();
        if (
          entry.payload.type === "obligation.ready_head" &&
          typeof entry.payload.obligationId === "string" &&
          headObligationIds.includes(entry.payload.obligationId)
        ) {
          heads.add(entry.payload.obligationId);
        }
        if (focusedObligationId !== undefined && headObligationIds.includes(focusedObligationId)) {
          heads.add(focusedObligationId);
        }
        if (heads.size === 0) continue;
        const existing = run.headsByEntryId.get(entry.id);
        run.headsByEntryId.set(entry.id, existing ? new Set([...existing, ...heads]) : heads);
      }
      for (const obligationId of headObligationIds) {
        run.headObligationIds.add(obligationId);
        if (!run.selectedHeads.has(obligationId)) {
          // An unreadable head is recorded as such rather than left absent, so
          // a later re-selection cannot quietly supply a baseline the run did
          // not start with. The closure check then fails closed on a handoff of
          // it; every other exit is judged from the live row as before.
          const selected = closure.get(obligationId);
          run.selectedHeads.set(
            obligationId,
            selected
              ? {
                  ownerId: selected.ownerId,
                  checkpoint: selected.checkpoint,
                  checkpointAt: selected.checkpointAt,
                  checkpointBy: selected.checkpointBy,
                }
              : null
          );
        }
        if (!run.preExistingChildIds.has(obligationId)) {
          run.preExistingChildIds.set(
            obligationId,
            new Set(closure.listDirectChildEdges(obligationId).map((child) => child.id))
          );
        }
        if (!run.preExistingPrerequisiteIds.has(obligationId)) {
          run.preExistingPrerequisiteIds.set(
            obligationId,
            new Set(
              closure
                .listPrerequisiteEdges(obligationId)
                .map((prerequisite) => prerequisite.prerequisiteId)
            )
          );
        }
      }
    }
    const actor = this.runs.liveActor(actorId);
    if (actor) {
      this.actorRuntimeStateChanged(actorId, this.runtimeStateOf(actor), {
        refreshThreadSnapshot: true,
      });
    }
    return entries;
  }

  /**
   * The head-closure discipline in force for this actor's current run, or
   * undefined when its selections armed no head — the text an actor is told at
   * selection.
   *
   * This reads the armed run state, so it states exactly the heads selection
   * armed. It is per head: a selection of several is told that each one must
   * take a legal exit, not just the first.
   */
  runDisciplineNotice(actorId: string): string | undefined {
    actorId = this.resolveThreadId(actorId);
    const runState = this.headClosureRuns.get(actorId);
    if (!runState || runState.headObligationIds.size === 0) return undefined;
    const heads = [...runState.headObligationIds];
    const selected =
      heads.length === 1 ? `head obligation ${heads[0]}` : `head obligations ${heads.join(", ")}`;
    return `This run selected ${selected}. Before you return, every selected head must ${STRICT_HEAD_CLOSURE_EXITS}. Its attention cannot be marked handled until it does, and a return that leaves any selected head as it was found is rejected: the attention stays unhandled for one bounded retry, then escalates to your parent.`;
  }

  /**
   * The closure question for every armed head of this actor's current run, or
   * null when the run armed nothing (#382, #828): what its return is judged
   * by. A head is closed when it is terminal, snoozed, handed off with this
   * run's checkpoint, or waiting on a new live direct child or a new unmet
   * prerequisite.
   *
   * Test-facing: {@link recordReturnRejections} builds the same question at
   * return. Tests use this to probe closure mid-run without ending the run,
   * which {@link inboxHandlingClosure} cannot stand in for: it covers only the
   * latest selection's entries, while a run's armed heads accumulate across
   * its selections.
   */
  runClosureQuery(actorId: string): HeadClosureQuery | null {
    actorId = this.resolveThreadId(actorId);
    const runState = this.headClosureRuns.get(actorId);
    if (!runState || runState.headObligationIds.size === 0) return null;
    return this.headClosureQuery(actorId, runState, runState.headObligationIds);
  }

  /**
   * The closure question marking `entryIds` handled must pass, or null when
   * they are attention for no armed head of this actor's run. Selected
   * entries are refused handling while a head they are attention for falls
   * short of closure; handled_at only moves forward, so that refusal is where
   * "the attention stays unhandled" is decided, and a return that still falls
   * short is then recorded and rides the ordinary bounded retry.
   *
   * The writer answers the question inside the transaction that marks the
   * entries (#1289), so nothing can land between the verdict and the mark.
   * Without the closure reads it is refused here instead, fail closed, as
   * {@link closureShortfalls} refuses it at return.
   */
  inboxHandlingClosure(actorId: string, entryIds: readonly string[]): HeadClosureQuery | null {
    actorId = this.resolveThreadId(actorId);
    const runState = this.headClosureRuns.get(actorId);
    if (!runState) return null;
    const heads = new Set(entryIds.flatMap((id) => [...(runState.headsByEntryId.get(id) ?? [])]));
    if (heads.size === 0) return null;
    if (!supportsObligationClosureReads(this.obligations)) {
      const shortfalls = unreadableClosure(heads);
      throw new Error(`Cannot mark handled: ${shortfalls.map((s) => s.message).join(" ")}`);
    }
    return this.headClosureQuery(actorId, runState, heads);
  }

  /**
   * The closure question for `heads` of this actor's run, as plain data: what
   * a write operation needs to decide closure inside its own transaction. It
   * refers to the run's live baseline and the mesh's retirement set; the
   * writer copies its input when the write is submitted, on the main thread
   * where they live, so later changes to either do not reach a submitted write.
   */
  private headClosureQuery(
    actorId: string,
    runState: HeadClosureRunState,
    heads: ReadonlySet<string>
  ): HeadClosureQuery {
    return {
      actorId,
      heads: [...heads],
      baseline: {
        selectedHeads: runState.selectedHeads,
        preExistingChildIds: runState.preExistingChildIds,
        preExistingPrerequisiteIds: runState.preExistingPrerequisiteIds,
      },
      rootId: this.rootId ?? null,
      retiring: this.retiring,
    };
  }

  /**
   * Record each armed head a successful return left unclosed. Its attention
   * was refused handling, so the ordinary bounded retry and parent escalation
   * that follow in {@link finishInboxRun} carry it from here. A closure read
   * that throws is recorded as a rejection of every armed head rather than
   * allowed to abort the rest of run finishing.
   */
  private async recordReturnRejections(
    actorId: string,
    runState: HeadClosureRunState | undefined
  ): Promise<Array<{ obligationId: string; title: string | null; reason: string }>> {
    if (!runState || runState.headObligationIds.size === 0) return [];
    let shortfalls: Array<Pick<HeadClosureShortfall, "obligationId" | "title" | "reason">>;
    try {
      // The writer clears the heads' due snoozes and decides closure in one
      // transaction (#1289), as the inbox mark does. Without it the return
      // is refused fail closed, like a closure read that throws.
      if (!this.writer) throw new Error("this mesh has no writer configured");
      shortfalls = await this.writer.write("obligations.closureShortfalls", {
        closure: this.headClosureQuery(actorId, runState, runState.headObligationIds),
      });
    } catch (err) {
      // A closure that committed (its due snoozes cleared) answered its
      // shortfalls even if an effect of that write failed: use them rather
      // than refusing every head (#1289).
      if (err instanceof MeshWriteCommittedError && Array.isArray(err.result)) {
        this.log(`closure at return for ${actorId}: ${err.message}`);
        shortfalls = err.result as typeof shortfalls;
      } else {
        const reason = `closure could not be read at return: ${err instanceof Error ? err.message : String(err)}`;
        shortfalls = [...runState.headObligationIds].map((obligationId) => ({
          obligationId,
          title: null,
          reason,
        }));
      }
    }
    for (const { obligationId, title, reason } of shortfalls) {
      this.recordEvent({
        kind: "run_return_rejected",
        actorId,
        detail: `Return rejected for head obligation ${obligationId}: ${reason}`,
        payload: JSON.stringify({ obligationId, title, reason }),
      });
      this.log(
        `return from ${actorId} rejected: head obligation ${obligationId} not finished or decomposed (${reason})`
      );
    }
    return shortfalls;
  }

  selectedInboxEntries(actorId: string): readonly string[] {
    actorId = this.resolveThreadId(actorId);
    return this.selectedInboxEntryIds.get(actorId) ?? [];
  }

  async finishInboxRun(
    actorId: string,
    outcome: { successful?: boolean; runId?: string } = {}
  ): Promise<void> {
    actorId = this.resolveThreadId(actorId);
    // The run's state is read before the closure write is awaited, and the
    // rest of finishing follows it with nothing else awaited. While it waits,
    // this actor's next run cannot be queued: the run's own onEnd is still
    // settling, and neither the local actor nor a remote handle admits the
    // next run before it has (#1289 C1b). So the run state cleared below is
    // still this run's, and attention arriving meanwhile is buffered with the
    // rest of this run's and flushed with it.
    const selectedIds = [...this.selectedInboxEntries(actorId)];
    const startReadyHeads = this.runStartReadyHeadEntries.get(actorId);
    this.runStartReadyHeadEntries.delete(actorId);
    const runState = this.headClosureRuns.get(actorId);
    // A failed run is not a return the actor chose, so it keeps the ordinary
    // failure route below rather than a closure rejection.
    const rejections =
      outcome.successful !== false ? await this.recordReturnRejections(actorId, runState) : [];
    try {
      this.deliverReturnedRunResult(actorId, selectedIds, outcome);
    } catch (err) {
      this.log(
        `run result delivery failed for ${actorId}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    this.selectedInboxEntryIds.delete(actorId);
    this.clearActiveInterruption(actorId);
    this.headClosureRuns.delete(actorId);
    await this.flushRunAttention(actorId);
    // Both factory-created workers and the externally-created root finish runs
    // through this boundary. Applying here covers a tuple staged mid-run: it
    // stays on the launched tuple and only picks up the new one now, for the
    // run after. A tuple set while idle/queued was already applied by
    // {@link setActorModel}, so this call is then a no-op.
    this.applyPendingTarget(actorId);

    // A real provider failure follows the ordinary failure route.  The one
    // bounded retry is exclusively a recovery for selected work a provider
    // successfully returned without handling.
    if (
      outcome.successful !== false &&
      selectedIds.length > 0 &&
      this.inboxStore &&
      this.completedFocusEntryCounts
    ) {
      const unhandledIds = selectedIds.filter((id) => {
        const entry = this.inboxStore?.read(actorId, id);
        return entry && !entry.handledAt;
      });

      if (unhandledIds.length > 0) {
        // Count only prior successful returns.  Excluding this run means the
        // calculation is unchanged if a later lifecycle listener has already
        // persisted its terminal row.
        const priorCounts = this.completedFocusEntryCounts(actorId, unhandledIds, outcome.runId);
        const hasRetryableUnhandled = unhandledIds.some((id) => (priorCounts.get(id) ?? 0) + 1 < 2);

        // An older exhausted entry must not consume a later entry's one
        // recovery attempt when a multi-item selection contains both.
        if (hasRetryableUnhandled) {
          // Not awaited: this run's end must not wait on the run after it.
          this.wake(actorId, "selected work retry");
        } else {
          this.log(
            `actor ${actorId} exhausted selected work retries for entries: ${unhandledIds.join(", ")}`
          );
        }

        const exhaustedIds = unhandledIds.filter((id) => (priorCounts.get(id) ?? 0) + 1 >= 2);
        if (exhaustedIds.length > 0) {
          this.escalateExhaustedInboxWorkToParent(actorId, exhaustedIds, outcome.runId, rejections);
        }
      }
    }

    // A run that selected nothing armed no head, owes no selected-work retry
    // and marked nothing handled, so nothing brings its ready head back until
    // an unrelated wake (#1359). A run that selected anything is already
    // covered: unhandled selected work earns the retry above, and each
    // mark_handled that leaves work unhandled wakes the actor again.
    if (outcome.successful !== false) {
      if (selectedIds.length > 0) this.unselectedReadyHeadReturns.delete(actorId);
      else this.recoverUnselectedReadyHeads(actorId, startReadyHeads, outcome.runId);
    }
  }

  /**
   * One follow-up for a successful run that selected nothing while ready-head
   * attention it started with still names its head (#1359).
   *
   * The attention counts as stranded while its entry is unhandled and its
   * obligation is still this actor's current head: a run that handled the
   * entry, snoozed or closed the head, or handed it off leaves nothing here.
   * Neither does a head that a higher-ranked one demoted: transition entries
   * are never retired when the head moves, so its older entry stays unhandled,
   * but deferring it is the queue's own order, and when it becomes the head
   * again its fresh transition entry wakes the actor. For the same reason
   * `obligation.ready_responsive` attention is out of scope: it is written
   * only for responsive work behind the head (#531), so it never names the
   * current head, and the same transition entry covers it once it does.
   * An entry exhausted by the selected-work retry is not stranded either:
   * its parent has already been told and selection refuses it.
   * The first such return wakes the actor once; the second tells its parent
   * and adds no wake, so a provider that keeps returning before any tool call
   * cannot loop. The entry stays unhandled and selectable either way.
   *
   * The count starts over only on a definite answer: a run that selected
   * something, or attention that is no longer stranded. A return this cannot
   * judge keeps it: an unread run-start snapshot or head, or an active voice
   * session, which holds the follow-up wake and whose end re-nudges held work.
   */
  private recoverUnselectedReadyHeads(
    actorId: string,
    startEntryIds: readonly string[] | undefined,
    runId: string | undefined
  ): void {
    const inboxStore = this.inboxStore;
    const obligations = this.obligations;
    // A mesh that cannot read heads cannot tell a stranded head from a
    // demoted one, so it adds no wake rather than a possibly wrong one. A run
    // that outlived its actor's retirement leaves nothing to count.
    if (!inboxStore || !obligations?.readyHeadRecords || !this.isActiveActor(actorId)) {
      this.unselectedReadyHeadReturns.delete(actorId);
      return;
    }
    if (startEntryIds === undefined || this.isVoiceSessionActive(actorId)) return;
    const candidates: Array<{ entryId: string; obligationId: string }> = [];
    const exhausted = this.exhaustedInboxEntryIds(actorId, startEntryIds);
    for (const entryId of startEntryIds) {
      const entry = inboxStore.read(actorId, entryId);
      const obligationId = entry?.payload.obligationId;
      if (!entry || entry.handledAt || typeof obligationId !== "string") continue;
      if (exhausted.has(entryId)) continue;
      candidates.push({ entryId, obligationId });
    }
    let currentHeadId: string | null = null;
    if (candidates.length > 0) {
      try {
        for (const record of obligations.readyHeadRecords()) {
          if (this.resolveThreadId(record.ownerId) === actorId) {
            currentHeadId = record.headId;
            break;
          }
        }
      } catch (err) {
        this.log(
          `ready head for ${actorId} could not be read after its run returned: ${err instanceof Error ? err.message : String(err)}`
        );
        return;
      }
    }
    // Rank 1 is ready, unsnoozed and owned by this actor by construction.
    const stranded = candidates.filter((item) => item.obligationId === currentHeadId);
    if (stranded.length === 0) {
      this.unselectedReadyHeadReturns.delete(actorId);
      return;
    }

    const prior = this.unselectedReadyHeadReturns.get(actorId);
    const counts = new Map<string, number>();
    for (const { entryId } of stranded) counts.set(entryId, (prior?.get(entryId) ?? 0) + 1);
    this.unselectedReadyHeadReturns.set(actorId, counts);

    const obligationIds = stranded.map((item) => item.obligationId);
    this.recordEvent({
      kind: "run_returned_without_selection",
      actorId,
      detail: `Run returned successfully without selecting ready head attention: ${obligationIds.join(", ")}`,
      payload: JSON.stringify({
        runId: runId ?? null,
        obligationIds,
        entryIds: stranded.map((item) => item.entryId),
      }),
    });
    this.log(
      `run of ${actorId} returned without selecting ready head attention: ${obligationIds.join(", ")}`
    );

    if (stranded.some((item) => counts.get(item.entryId) === 1)) {
      // Not awaited: this run's end must not wait on the run after it.
      this.wake(actorId, "unselected ready head retry");
    }
    const escalated = stranded.filter((item) => counts.get(item.entryId) === 2);
    if (escalated.length > 0) this.escalateUnselectedReadyHeads(actorId, escalated, runId);
  }

  private escalateUnselectedReadyHeads(
    actorId: string,
    stranded: ReadonlyArray<{ entryId: string; obligationId: string }>,
    runId: string | undefined
  ): void {
    const parentId = this.actors.get(actorId)?.parentId;
    if (!parentId || !this.isActiveActor(parentId)) {
      this.log(
        `run of ${actorId} again returned without selecting ready head attention; no active parent to tell`
      );
      return;
    }
    const lines = stranded
      .map((item) => `- Head obligation ${item.obligationId} (inbox entry ${item.entryId})`)
      .join("\n");
    const note =
      `[ready head unselected] Child ${actorId} returned successfully twice without selecting anything while ready head attention it started with was unhandled. The mesh gave it one follow-up run and will not wake it again for this:\n${lines}\n\n` +
      "The heads are still ready and their attention unhandled; the child will see them on its next wake. A provider that returns before making any tool call looks like this. First check whether the child's recent runs had their inbox tools; if they did, remind it to select ready heads and close, snooze or hand them off.";
    this.deliverMechanicalInboxNotice(
      parentId,
      note,
      actorId,
      { runId: runId ?? actorId, actorId, status: "unselected_ready_head" },
      // Keyed on the run, like exhausted work: an entry that strands again
      // after a selecting run reset its count must reach the parent again.
      runId
        ? `unselected-ready-head:${actorId}:${runId}`
        : `unselected-ready-head:${actorId}:${stranded
            .map((item) => item.entryId)
            .sort()
            .join(",")}`
    );
  }

  /**
   * Hand the parent any out-of-band result of a run it asked for (#828).
   *
   * A successful provider return from a run that selected work its parent sent
   * is the one place this result reaches the parent. Every other finish only
   * lets the host flush its pending state. A run that fails instead reaches the
   * parent through the failure route.
   */
  private deliverReturnedRunResult(
    actorId: string,
    selectedIds: readonly string[],
    outcome: { successful?: boolean; runId?: string }
  ): void {
    if (!this.onRunReturned) return;
    const parentId = this.actors.get(actorId)?.parentId;
    const inboxStore = this.inboxStore;
    const notifyingParent = !!(
      outcome.successful !== false &&
      parentId &&
      inboxStore &&
      selectedIds.some((entryId) => inboxStore.read(actorId, entryId)?.payload.fromId === parentId)
    );
    const result = this.onRunReturned(actorId, { notifyingParent });
    if (!notifyingParent || !parentId || !result) return;
    this.deliverMechanicalInboxNotice(parentId, `[run result] ${actorId}\n\n${result}`, actorId, {
      runId: outcome.runId ?? actorId,
      actorId,
      status: "returned",
    });
  }

  private escalateExhaustedInboxWorkToParent(
    actorId: string,
    exhaustedIds: readonly string[],
    runId?: string,
    closureShortfalls?: readonly { obligationId: string; title?: string | null; reason: string }[]
  ): void {
    if (actorId === this.rootId) {
      return;
    }
    const record = this.actors.get(actorId);
    const parentId = record?.parentId;
    if (!parentId || !this.isActiveActor(parentId)) {
      return;
    }

    let note =
      `[inbox recovery exhausted] Child ${actorId} exhausted bounded recovery for selected inbox entries: ${exhaustedIds.join(", ")}.\n\n` +
      "Please investigate why recovery exhausted. In cases observed so far, the child completed the work but skipped mark_handled; other possible causes include a tool failure, a run killed before it finished, or work that genuinely could not be handled.\n\n" +
      `If the investigation reveals a convention slip, remind the child in mesh chat and update its charter (and its children's charters). Then use release_selection_lock or mark_exhausted_inbox_handled with thread_id '${actorId}' to resolve the entries.`;

    if (closureShortfalls && closureShortfalls.length > 0) {
      const shortfallLines = closureShortfalls
        .map(
          (s) =>
            `- Head obligation ${s.obligationId}${s.title ? ` ("${s.title}")` : ""}: ${s.reason}`
        )
        .join("\n");
      note += `\n\nStrict head closure shortfalls recorded at return:\n${shortfallLines}`;
    }

    this.deliverMechanicalInboxNotice(
      parentId,
      note,
      actorId,
      {
        runId: runId ?? actorId,
        actorId,
        status: "exhausted_inbox",
      },
      runId
        ? `exhausted:${actorId}:${runId}`
        : `exhausted:${actorId}:${exhaustedIds.slice().sort().join(",")}`
    );
  }

  hasOnlyExhaustedWork(actorId: string): boolean {
    actorId = this.resolveThreadId(actorId);
    const entries = this.unhandledInboxEntries(actorId);
    if (entries.length === 0) return false;
    return (
      this.exhaustedInboxEntryIds(
        actorId,
        entries.map((entry) => entry.id)
      ).size === entries.length
    );
  }

  private unhandledInboxEntries(actorId: string): InboxEntry[] {
    if (!this.inboxStore) return [];
    const entries: InboxEntry[] = [];
    const visitedCursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = this.inboxStore.list(actorId, { status: "unhandled", limit: 100, cursor });
      entries.push(...page.entries);
      cursor = page.nextCursor ?? undefined;
      if (cursor && visitedCursors.has(cursor)) {
        this.log(`inbox cursor repeated while reading unhandled work for ${actorId}`);
        break;
      }
      if (cursor) visitedCursors.add(cursor);
    } while (cursor);
    return entries;
  }

  private exhaustedInboxEntryIds(actorId: string, entryIds: readonly string[]): Set<string> {
    if (!this.completedFocusEntryCounts || entryIds.length === 0) return new Set();
    const counts = this.completedFocusEntryCounts(actorId, entryIds);
    return new Set(entryIds.filter((id) => (counts.get(id) ?? 0) >= 2));
  }

  /**
   * The writer a parent's clearance of exhausted child work goes through, and
   * the validated note it carries. The authority check runs inside the write
   * (#1289), against the transaction's state, so a reparent or a handling that
   * commits first is seen by the check rather than overwritten by its write.
   */
  private parentClearance(
    callerId: string,
    childId: string,
    entryIds: readonly string[],
    note: string,
    emptyNote: string
  ): {
    writer: Pick<MeshObligationWriter, "write">;
    input: {
      callerId: string;
      childId: string;
      entryIds: string[];
      note: string;
      rootId: string | null;
    };
  } {
    const trimmedNote = note.trim();
    if (!trimmedNote) throw new Error(emptyNote);
    if (!this.inboxStore || !this.writer) throw new Error("Inbox is not configured");
    return {
      writer: this.writer,
      input: {
        callerId,
        childId,
        entryIds: [...entryIds],
        note: trimmedNote,
        rootId: this.rootId ?? null,
      },
    };
  }

  /**
   * Release the selection lock on exhausted inbox entries for a child thread.
   * Marks the exhausted entries handled with an attributed audit note and
   * appends fresh replacement entries so the work returns to ordinary
   * unhandled work. The child is woken by the replacements' committed append
   * effect, the one dispatch {@link scheduleAppendedWork} owes it; that runs
   * before this method's continuation, so a dispatch here would be a second
   * one, which can cancel and re-queue the run the first just admitted.
   */
  async releaseChildInboxSelectionLock(
    callerId: string,
    childId: string,
    entryIds: readonly string[],
    note: string
  ): Promise<{ released: string[]; replacements: string[] }> {
    const { writer, input } = this.parentClearance(
      callerId,
      childId,
      entryIds,
      note,
      "note cannot be empty — explain why these inbox items are being released for re-handling"
    );
    const result = await writer.write("inbox.releaseChildSelectionLock", input);
    return {
      released: result.released,
      replacements: result.replacements.map((r) => r.id),
    };
  }

  /**
   * Mark exhausted inbox entries handled on behalf of a child thread with an audit note.
   */
  async markChildInboxHandled(
    callerId: string,
    childId: string,
    entryIds: readonly string[],
    note: string
  ): Promise<{ handled: MarkHandledResult[] }> {
    const { writer, input } = this.parentClearance(
      callerId,
      childId,
      entryIds,
      note,
      "note cannot be empty — explain how this inbox item was handled or why no action was needed"
    );
    const result = await writer.write("inbox.markChildHandled", input);
    this.inboxHandled(result.childId);
    return { handled: result.handled };
  }

  /**
   * Close the run-scoped inbox state for a run that ended without a result.
   * It does not consume a staged model change itself: the lifecycle `onEnd`
   * applies one only when the abandoned run had actually launched.
   */
  abandonInboxRun(actorId: string): Promise<void> | undefined {
    actorId = this.resolveThreadId(actorId);
    this.selectedInboxEntryIds.delete(actorId);
    this.runStartReadyHeadEntries.delete(actorId);
    this.clearActiveInterruption(actorId);
    this.headClosureRuns.delete(actorId);
    return this.flushRunAttention(actorId);
  }

  /**
   * Close the run's head window and deliver what it buffered (#1289 C2). The
   * window closes and both buffers are taken before anything is awaited, so
   * attention arriving while the appends are in flight is delivered as an
   * idle actor's rather than buffered into a run that has ended. The appends
   * go through the writer and are awaited, so the run's end, and the next run
   * that waits on it, sees their rows. One failing does not stop the other;
   * neither rejects, because the run has ended either way. A run that
   * buffered nothing returns nothing to await and ends at once.
   */
  private flushRunAttention(actorId: string): Promise<void> | undefined {
    const head = this.takeRunHeadAttention(actorId);
    const responsive = this.runResponsiveReadyAttention.get(actorId);
    this.runResponsiveReadyAttention.delete(actorId);
    if (!head && !(responsive && responsive.size > 0)) return undefined;
    return this.appendRunAttention(actorId, head, responsive);
  }

  private async appendRunAttention(
    actorId: string,
    head: RunHeadAttention | null,
    responsive: ReadonlyMap<string, ResponsiveReadyAttention> | undefined
  ): Promise<void> {
    if (head) {
      try {
        await this.appendReadyHeadEntry(actorId, head.to, head.from, null, head.epoch);
      } catch (err) {
        this.log(
          `run-end ready-head attention for ${actorId} failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    if (responsive && responsive.size > 0) {
      try {
        await this.flushRunResponsiveReadyAttention(actorId, responsive);
      } catch (err) {
        this.log(
          `run-end responsive-ready attention for ${actorId} failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }

  /**
   * Deliver at most one entry for everything a run did to its own ready head.
   *
   * The net transition is the head the run started with against the head it
   * ended with. If they match, the run churned and settled back — nothing to
   * say. If it ended with no head at all (every ready obligation became a
   * waiting parent, typically because the actor filed a question for a human
   * under it), there is nothing to point at, so nothing is delivered.
   */
  private takeRunHeadAttention(actorId: string): RunHeadAttention | null {
    this.actorsInRun.delete(actorId);
    const net = this.runHeadNet.get(actorId);
    this.runHeadNet.delete(actorId);
    if (!net) return null;
    // It settled back where it started, or it ended with no head at all — in
    // the last case there is no obligation to point the actor at.
    if (net.to === null || net.to.id === net.from) {
      this.log(
        `ready-head attention for ${actorId} suppressed at run end: net ${net.from ?? "none"} -> ${net.to?.id ?? "none"}`
      );
      return null;
    }
    return { from: net.from, to: net.to, epoch: net.epoch };
  }

  /**
   * Deliver deferred responsive-ready attention for an actor whose run has
   * finished (#632). An actor creating self-assigned obligations mid-run
   * buffers them so it cannot self-interrupt; once the run completes, this
   * checks whether each obligation is still live, owned, and ready, and
   * appends attention entries to the inbox for a follow-up run. The append
   * listener is the sole scheduling seam: valid rows are committed together so
   * one actor receives at most one advisory dispatch attempt.
   */
  private async flushRunResponsiveReadyAttention(
    actorId: string,
    pending: ReadonlyMap<string, ResponsiveReadyAttention>
  ): Promise<void> {
    if (!this.inboxStore) return;
    const record = this.actors.get(actorId);
    if (!record || record.status !== "active") return;

    // The production mesh always wires this read through the obligation
    // repository. An isolated embedder without it cannot prove that a
    // buffered item is still live and responsive, so it must not deliver a
    // potentially stale responsive wake.
    const obligationPort = this.obligations;
    if (!obligationPort?.get) return;

    const entries: InboxAppendInput[] = [];
    for (const obligation of pending.values()) {
      let live: Obligation | null;
      try {
        // Call through the port so class-backed implementations retain their
        // receiver. A read failure fails this entry closed but must not abort
        // the rest of finishInboxRun (notably staged model application).
        live = obligationPort.get(obligation.id);
      } catch (err) {
        this.log(
          `deferred responsive-ready read for ${obligation.id} failed: ${err instanceof Error ? err.message : String(err)}`
        );
        continue;
      }
      if (
        !live ||
        this.resolveThreadId(live.ownerId) !== actorId ||
        !isReadyForAttention(live) ||
        !live.effectiveResponsive
      ) {
        continue;
      }
      entries.push(this.responsiveReadyAttentionEntry(actorId, obligation));
    }
    if (entries.length > 0) await this.appendInbox(entries);
  }

  /**
   * Durable attention for an actor that gained a new ready head (#1645).
   *
   * The obligation store stays the work-state authority; this is only the wake
   * surface. `append` is `ON CONFLICT(id) DO NOTHING`, so exact-once comes from
   * the entry id — but the id is derived from the *transition* (which head this
   * one displaced), not from the resulting head alone.
   *
   * Keying on the head alone made the id permanent per (actor, obligation),
   * which is exactly-once but not live. An actor notified about head H that
   * marked the entry handled while deferring H, then worked a higher-priority
   * H0, got nothing at all when H became its head again: no entry, no nudge,
   * and `reconcileInbox` could not rescue it because the only entry for H was
   * already handled. Keying on `previousHeadId -> head.id` makes that a
   * distinct transition, so the actor is woken again.
   *
   * Dedupe is scoped to the repository's epoch: the
   * repository's sequence numbers restart at 1 on every boot, so a genuine
   * repeated transition (the same `previousHeadId -> headId` recurring after a
   * restart) reuses a triple a handled pre-restart entry already claimed. The
   * epoch keeps that recurrence a distinct inbox entry instead of letting the
   * conflict clause swallow a real wake — exactly-once within a repository
   * lifetime. The accepted cost, per the operator ruling on
   * #513 (recomputable table removed; process-local dedupe), is at most one
   * duplicate attention entry when a committed transition is replayed across
   * a restart. Boot reconciliation in {@link reconcileReadyHeads} likewise
   * scopes its entry to the repository epoch, so a head that recurred
   * after its transition's append was lost does not collide with an already-handled
   * entry from an earlier process generation.
   *
   * A run-collapsed transition has no repository sequence. Repeating its
   * identical net `previousHeadId -> headId` within one repository lifetime
   * therefore remains deliberately deduplicated after the first entry.
   */
  deliverReadyHeadAttention(
    actorId: string,
    /** The new head, or null when the owner no longer has one. */
    head: { id: string; intent: string | null; responsive?: boolean } | null,
    previousHeadId: string | null = null,
    sequence: number | null = null,
    epoch: string = this.directReadyHeadEpoch
  ): Promise<boolean> {
    actorId = this.resolveThreadId(actorId);
    // Mid-run: accumulate rather than deliver. `from` is fixed by the first
    // change of the run so the collapsed entry describes where the run started,
    // not where its last mutation happened to leave off.
    if (this.actorsInRun.has(actorId)) {
      const net = this.runHeadNet.get(actorId);
      this.runHeadNet.set(actorId, { from: net ? net.from : previousHeadId, to: head, epoch });
      return Promise.resolve(false);
    }
    if (head === null) return Promise.resolve(false);
    return this.appendReadyHeadEntry(actorId, head, previousHeadId, sequence, epoch);
  }

  /**
   * Append inbox entries through the writer (#1289 C2), answering the rows
   * this call inserted. The append's own effect (its listeners' bookkeeping)
   * is delivered before this settles. A write that committed counts as made
   * even if its effects or its answer were lost: its inserted rows are
   * answered when the writer returned them, and none otherwise. One that did
   * not commit, or may not have, rejects and is not retried here.
   */
  private async appendInbox(entries: InboxAppendInput[]): Promise<InboxEntry[]> {
    if (!this.writer) throw new Error("this mesh has no writer configured");
    try {
      return await this.writer.write("inbox.append", { entries });
    } catch (err) {
      if (!(err instanceof MeshWriteCommittedError)) throw err;
      this.log(`inbox append: ${err.message}`);
      return Array.isArray(err.result) ? (err.result as InboxEntry[]) : [];
    }
  }

  /**
   * The actor's state is read before the append is awaited. The row's wake is
   * the advisory one the append seam owes it, which re-reads its target.
   */
  private async appendReadyHeadEntry(
    actorId: string,
    head: { id: string; intent: string | null; responsive?: boolean },
    previousHeadId: string | null,
    sequence: number | null,
    /** Epoch from the repository whose sequence produced this transition. */
    epoch: string
  ): Promise<boolean> {
    if (!this.inboxStore) return false;
    const record = this.actors.get(actorId);
    if (!record || record.status !== "active") return false;
    // Live transitions and boot repairs are keyed on
    // (repository epoch, transition, sequence): exactly-once within that
    // repository lifetime, and never silently suppressed after its sequence
    // restarts in a replacement repository (#513).
    const seqKey = sequence !== null ? `:${sequence}` : "";
    const entryId = deduplicatedInboxEntryId(
      `obligation-head:${epoch}:${actorId}:${previousHeadId ?? "none"}->${head.id}${seqKey}`,
      actorId
    );
    const responsive = head.responsive === true;
    const latestReassignment = this.readLatestReassignment(head.id);
    const entries = await this.appendInbox([
      {
        id: entryId,
        actorId,
        source: `obligation:${head.id}`,
        payload: {
          type: "obligation.ready_head",
          obligationId: head.id,
          intent: head.intent ?? undefined,
          // Why the obligation was handed here (#947), so the owner can act on
          // it without a further read. Absent when there is no such message.
          ...(latestReassignment ? { latestReassignment } : {}),
          // A responsive head's attention is immediately responsive work:
          // it preempts where the inbox model admits preemption. The priority
          // written here is the only thing that makes the dispatch the append
          // seam owes this row responsive.
          ...(responsive ? { priority: "responsive" as const } : {}),
        } as unknown as InboxPayload,
      },
    ]);
    // The after-commit append seam owes the row its one ordinary, preemptive
    // wake (#632). A second wake here would be a second dispatch of the same
    // work, now that the append is awaited and the seam's drain runs first.
    return entries.length > 0;
  }

  /**
   * The head's latest reassignment message, read when its attention is
   * appended. The message only enriches the entry, so a failed read omits it
   * rather than costing the owner their attention.
   */
  private readLatestReassignment(obligationId: string): ObligationReassignment | null {
    try {
      return this.obligations?.latestReassignment?.(obligationId) ?? null;
    } catch (err) {
      this.log(
        `latest reassignment read failed for ${obligationId}: ${err instanceof Error ? err.message : String(err)}`
      );
      return null;
    }
  }

  /**
   * Durable attention for a responsive obligation that became ready behind its
   * owner's queue head (#531). The head path announces a new head; this path
   * covers the responsive work that lands behind one, which would otherwise
   * wait for the head to clear before the owner ever heard about it.
   *
   * The dedupe key is per (obligation, ready episode) — one announcement per
   * ready episode, the same one-shot contract as
   * {@link deliverPrerequisiteCancelledAttention} with the episode counter
   * standing in for the permanent cancelled fact. A permanent per-obligation
   * key would be exactly-once but not live: a recurring responsive obligation
   * re-armed behind a persistent head, or a non-recurring one cycling
   * waiting→ready more than once, would re-arm into a key the owner already
   * handled and never be announced again. Keying on the obligation's
   * `readyCount` makes every new episode a distinct entry; a replay of the
   * same committed episode is still a silent `ON CONFLICT DO NOTHING`.
   */
  private responsiveReadyAttentionEntry(
    actorId: string,
    obligation: ResponsiveReadyAttention
  ): InboxAppendInput {
    const episodeKey = obligation.readyCount !== undefined ? `:${obligation.readyCount}` : "";
    return {
      id: deduplicatedInboxEntryId(
        `obligation-ready-responsive:${obligation.id}${episodeKey}`,
        actorId
      ),
      actorId,
      source: `obligation:${obligation.id}`,
      payload: {
        type: "obligation.ready_responsive",
        obligationId: obligation.id,
        intent: obligation.intent ?? undefined,
        priority: "responsive",
      } as unknown as InboxPayload,
    };
  }

  deliverResponsiveReadyAttention(
    ownerId: string,
    obligation: ResponsiveReadyAttention,
    /**
     * The owner made its own obligation ready mid-run: defer delivery until the
     * end of the run (#632). Generalizes the ready-head deferral principle: an
     * actor must not be interrupted mid-run by downstream results of its own
     * actions. When the run finishes, flushRunResponsiveReadyAttention delivers
     * entries for any obligations that remain ready.
     * Any other cause is external responsive work and preempts immediately.
     * This path only covers the ready-responsive sink that carries its acting
     * principal; self-scheduled messages and event fan-out have separate
     * delivery semantics and remain outside this slice.
     */
    selfCausedMidRun = false
  ): Promise<boolean> {
    if (!this.inboxStore) return Promise.resolve(false);
    const actorId = this.resolveThreadId(ownerId);
    const record = this.actors.get(actorId);
    if (!record || record.status !== "active") return Promise.resolve(false);

    // Mid-run self-caused ready attention: defer delivery until the end of
    // the run. Generalizes the ready-head deferral principle (#632):
    // an actor should not be interrupted mid-run by downstream results of its
    // own actions. When the run finishes, flushRunResponsiveReadyAttention delivers
    // entries for any obligations that remain ready.
    if (selfCausedMidRun && this.actorsInRun.has(actorId)) {
      let pending = this.runResponsiveReadyAttention.get(actorId);
      if (!pending) {
        pending = new Map();
        this.runResponsiveReadyAttention.set(actorId, pending);
      }
      pending.set(obligation.id, obligation);
      return Promise.resolve(true);
    }

    // The after-commit append seam owes this row its ordinary, preemptive
    // wake (#632); an unannotated row is never a joining wake.
    return this.appendInbox([this.responsiveReadyAttentionEntry(actorId, obligation)]).then(
      (entries) => entries.length > 0
    );
  }

  /**
   * Boot recovery for responsive-ready attention (#531). The fact set is
   * always recoverable from obligation state (ready, responsive-resolved,
   * actor-owned, behind the owner's head), so this replays that query through
   * the same idempotent delivery path used at the moment of transition —
   * `append` is `ON CONFLICT(id) DO NOTHING`, so a transition already delivered
   * is a silent no-op.
   */
  async reconcileResponsiveReadyAttention(obligations: {
    listResponsiveReadyAttention(): Iterable<{
      id: string;
      ownerId: string;
      intent: string | null;
      readyCount?: number;
    }>;
  }): Promise<void> {
    if (!this.inboxStore) return;
    try {
      for (const obligation of obligations.listResponsiveReadyAttention()) {
        if (obligation.ownerId.startsWith("system:")) {
          continue;
        }
        const actorId = this.resolveThreadId(obligation.ownerId);
        const record = this.actors.get(actorId);
        if (!record || record.status !== "active") continue;
        await this.deliverResponsiveReadyAttention(obligation.ownerId, obligation);
      }
    } catch (err) {
      this.log(
        `responsive-ready reconciliation failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  /**
   * Durable attention for a dependent left permanently blocked because a
   * prerequisite was cancelled (#212). Unlike a ready head, this is a one-shot
   * terminal fact rather than something that keeps changing while an actor
   * runs — no sequence number is needed, only exact-once delivery of the one
   * (dependent, prerequisite) pair.
   */
  async deliverPrerequisiteCancelledAttention(
    actorId: string,
    dependentObligationId: string,
    prerequisiteId: string
  ): Promise<boolean> {
    if (!this.inboxStore) return false;
    actorId = this.resolveThreadId(actorId);
    const record = this.actors.get(actorId);
    if (!record || record.status !== "active") return false;
    const entryId = deduplicatedInboxEntryId(
      `obligation-prereq-cancelled:${prerequisiteEdgeKey(dependentObligationId, prerequisiteId)}`,
      actorId
    );
    const entries = await this.appendInbox([
      {
        id: entryId,
        actorId,
        source: `obligation:${dependentObligationId}`,
        payload: {
          type: "obligation.prerequisite_cancelled",
          obligationId: dependentObligationId,
          prerequisiteId,
        } as unknown as InboxPayload,
      },
    ]);
    // The after-commit append seam owes the row its wake (#632).
    return entries.length > 0;
  }

  /**
   * Boot recovery for cancellation-repair attention (#212). The fact itself is
   * always recoverable from obligation state (a live dependent whose named
   * prerequisite is cancelled), so this simply replays that query through the
   * same idempotent delivery path used at the moment of cancellation.
   */
  async reconcileCancelledPrerequisiteAttention(obligations: {
    listPrerequisiteCancellationAttention(): Iterable<{
      dependentId: string;
      dependentOwnerId: string;
      prerequisiteId: string;
    }>;
  }): Promise<void> {
    if (!this.inboxStore) return;
    try {
      for (const {
        dependentId,
        dependentOwnerId,
        prerequisiteId,
      } of obligations.listPrerequisiteCancellationAttention()) {
        if (dependentOwnerId.startsWith("system:")) {
          continue;
        }
        const actorId = this.resolveThreadId(dependentOwnerId);
        const record = this.actors.get(actorId);
        if (!record || record.status !== "active") continue;
        await this.deliverPrerequisiteCancelledAttention(actorId, dependentId, prerequisiteId);
      }
    } catch (err) {
      this.log(
        `prerequisite-cancellation reconciliation failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  /**
   * Durable owner attention for a completion matcher whose PR closed without
   * merging (#190). One notice per matcher installation: the key carries the
   * matcher's `set_at`, so replays and boot reconciliation are silent no-ops
   * while a replaced matcher that closes unmerged again is announced again.
   * Human owners see the recorded state on the dashboard instead.
   */
  async deliverCompletionMatcherClosedUnmergedAttention(
    ownerId: string,
    obligationId: string,
    matcherSetAt: string
  ): Promise<boolean> {
    if (!this.inboxStore) return false;
    if (ownerId.startsWith("system:")) return false;
    const actorId = this.resolveThreadId(ownerId);
    const record = this.actors.get(actorId);
    if (!record || record.status !== "active") return false;
    const entries = await this.appendInbox([
      {
        id: deduplicatedInboxEntryId(
          `obligation-matcher-closed-unmerged:${obligationId}:${matcherSetAt}`,
          actorId
        ),
        actorId,
        source: `obligation:${obligationId}`,
        payload: {
          type: "obligation.completion_matcher_closed_unmerged",
          obligationId,
        } as unknown as InboxPayload,
      },
    ]);
    // The after-commit append seam owes the row its wake (#632).
    return entries.length > 0;
  }

  /** Boot recovery for {@link deliverCompletionMatcherClosedUnmergedAttention}. */
  async reconcileCompletionMatcherClosedUnmergedAttention(obligations: {
    listCompletionMatcherClosedUnmergedAttention(): Iterable<{
      obligationId: string;
      ownerId: string;
      matcherSetAt: string;
    }>;
  }): Promise<void> {
    if (!this.inboxStore) return;
    try {
      for (const attention of obligations.listCompletionMatcherClosedUnmergedAttention()) {
        await this.deliverCompletionMatcherClosedUnmergedAttention(
          attention.ownerId,
          attention.obligationId,
          attention.matcherSetAt
        );
      }
    } catch (err) {
      this.log(
        `completion-matcher attention reconciliation failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  inboxHandled(actorId: string): void {
    actorId = this.resolveThreadId(actorId);
    if (this.inboxStore && this.inboxStore.countUnhandled(actorId) > 0) {
      this.wake(actorId, "handled-entry follow-up");
    }
  }

  /**
   * Called once by the leased voice registry on explicit end or lease expiry.
   * The durable inbox remains the source of truth; this is only the one
   * ordinary nudge that lets held background work resume. It returns whether
   * that nudge was asked for; the nudge itself is a {@link wake}.
   */
  notifyVoiceSessionEnded(actorId: string): boolean {
    actorId = this.resolveThreadId(actorId);
    if (!this.inboxStore) return false;
    const total = this.inboxStore.countUnhandled(actorId);
    const responsive = this.inboxStore.countUnhandled(actorId, { responsiveOnly: true });
    if (total <= responsive) return false;
    this.wake(actorId, "voice session end");
    return true;
  }

  /**
   * Transfer the caller's one active leased voice session to a target the
   * caller already holds as a messaging capability. The session remains
   * process-local; the receiving actor gets a responsive, durable inbox entry
   * whose context is mechanically rendered from existing `mesh_chat` rows.
   */
  transferVoiceSession(
    fromActorId: string,
    targetHandleOrId: string,
    handoffNote?: string
  ): { sessionId: string; targetActorId: string } {
    fromActorId = this.resolveThreadId(fromActorId);
    const source = this.actors.get(fromActorId);
    if (!source || source.status !== "active" || !this.runs.isLive(fromActorId)) {
      throw new Error("source actor is not active");
    }
    const target = this.resolveHeldActiveActor(fromActorId, targetHandleOrId);
    if (target.id === fromActorId) throw new Error("cannot transfer a voice session to itself");
    const transfer = this.voiceSessionTransfer;
    if (!transfer) throw new Error("voice session transfer is unavailable on this instance");
    const inboxStore = this.inboxStore;
    if (!inboxStore) throw new Error("voice session transfer requires a durable inbox");
    if (handoffNote !== undefined && handoffNote.trim().length > MAX_VOICE_TRANSFER_NOTE_CHARS) {
      throw new Error(`handoff note must be at most ${MAX_VOICE_TRANSFER_NOTE_CHARS} characters`);
    }

    // Read and render before rebinding. If the durable context projection is
    // unavailable, no live authority moves and the caller can retry safely.
    const { sessionId, principalId } = transfer.activeSessionFor(fromActorId);
    const context = renderVoiceTransferContext(
      this.listVoiceSessionChat?.(sessionId) ?? [],
      handoffNote
    );
    transfer.transferActiveSession(fromActorId, target.id);
    let inserted: InboxEntry[];
    try {
      inserted = inboxStore.append([
        {
          actorId: target.id,
          source: `voice:transfer:${fromActorId}`,
          payload: {
            type: "voice.transfer",
            priority: "responsive",
            fromId: fromActorId,
            principalId,
            sessionId,
            context,
          },
        },
      ]);
      if (inserted.length !== 1) {
        throw new Error("voice session transfer handoff was not durably inserted");
      }
    } catch (error) {
      // Authority moves only after durable context has been rendered, and it
      // moves back if the durable handoff cannot be written. The source is not
      // released until after this point, so a failed write leaves its ordinary
      // work held exactly as it was before the request.
      try {
        transfer.revertActiveSessionTransfer(sessionId, fromActorId, target.id);
      } catch (rollbackError) {
        this.log(
          `voice session transfer rollback failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`
        );
      }
      this.voiceTransferLog.error("voice_session_transfer", {
        outcome: "handoff_not_recorded",
        sessionId,
        sourceActorId: fromActorId,
        targetActorId: target.id,
        err: error,
      });
      throw error;
    }
    // The responsive row is now durable; releasing the source through the
    // existing session-end path preserves normal-work deferral semantics.
    this.notifyVoiceSessionEnded(fromActorId);
    if (inserted.length > 0) {
      this.wake(target.id, "voice transfer recipient (after durable handoff)");
    }
    // The control is intentionally last: the recipient has durable work before
    // the browser changes selection/reconnects to it.
    try {
      transfer.notifySessionTransferred(sessionId, target.id);
      this.voiceTransferLog.info("voice_session_transfer", {
        outcome: "control_scheduled",
        sessionId,
        sourceActorId: fromActorId,
        targetActorId: target.id,
      });
    } catch (error) {
      // VoiceService records asynchronous leased-SSE dispatch failures itself;
      // retain observability as well for a synchronous transfer-port failure.
      this.voiceTransferLog.warn("voice_session_transfer", {
        outcome: "control_dispatch_failed",
        sessionId,
        sourceActorId: fromActorId,
        targetActorId: target.id,
        err: error,
      });
    }
    return { sessionId, targetActorId: target.id };
  }

  /** Resolve an active live actor from the caller's own handle set. */
  private resolveHeldActiveActor(requesterId: string, targetHandleOrId: string): ActorRecord {
    const requested = targetHandleOrId.trim();
    if (!requested) throw new Error("target actor must not be blank");
    const requester = this.actors.get(requesterId);
    if (!requester) throw new Error("source actor not found");

    const normalized = requested.toLowerCase();
    if (requested === requesterId || this.handleForId(requesterId).toLowerCase() === normalized) {
      throw new Error("cannot transfer a voice session to itself");
    }
    const held = (requester.handles ?? []).filter((handle) => handle.origin !== "message");
    const matches = held
      .map((handle) => this.actors.get(handle.id))
      .filter((record): record is ActorRecord =>
        Boolean(
          record &&
            (record.id === requested || this.handleForId(record.id).toLowerCase() === normalized)
        )
      );
    if (matches.length === 0) {
      throw new Error("target actor is not a handle held by the caller");
    }
    if (matches.length > 1) {
      throw new Error(`target actor handle is ambiguous: ${requested}`);
    }
    const target = matches[0];
    if (target.status === "retired") throw new Error("target actor is retired");
    if (!this.runs.isLive(target.id)) throw new Error("target actor is not live");
    return target;
  }

  /**
   * Refuse an execution placement this runtime cannot honour.
   *
   * Called before the spawn id, the record, or the parent's handle exist, so a
   * refused placement leaves nothing behind to clean up — and, more importantly,
   * so a target the runtime does not understand can never fall through to a
   * local Actor. Omitted target still means local; a supplied one means that
   * instance or an error.
   */
  private assertPlacementSupported(executionTarget: string | undefined): void {
    if (executionTarget === undefined) return;
    const target = executionTarget.trim();
    if (target && this.supportsExecutionTarget?.(target)) return;
    throw new Error(
      `executionTarget ${JSON.stringify(executionTarget)} is not available: this runtime has no remote placement support`
    );
  }

  /**
   * Create a child actor (record + live instance) and return its id immediately.
   * Spawning is **not** an implicit message: the child is born idle with an empty
   * inbox and does **not** run. To put it to work, {@link sendMessage} it — that
   * wake is the one and only thing that starts a run. This keeps spawn (bring an
   * actor into existence) and message (give it something to do) as two distinct
   * operations, and is consistent with {@link rehydrate}, which also never wakes.
   */
  spawn(req: SpawnRequest): string {
    return this.spawnWithWarnings(req).id;
  }

  /**
   * Like {@link spawn}, returning both the new actor id and any non-fatal
   * per-entry model-config warnings surfaced by `validateSpawn` (#1394).
   */
  spawnWithWarnings(req: SpawnRequest): { id: string; warnings: string[] } {
    const charter = req.charter?.trim();
    if (!charter) throw new Error("charter is required");
    this.assertPlacementSupported(req.executionTarget);
    assertSpawnContextSupported(req);
    const validated = this.validateSpawn?.(req);
    const modelConfig = validated
      ? validated.modelConfig
      : normalizeModelConfigList(req.modelConfig);
    const warnings = validated ? validated.warnings : [];
    if (modelConfig.length === 0) {
      throw new Error("modelConfig must declare at least one provider/model entry");
    }
    const id = this.idgen();
    const parentId = req.parentId === null ? null : this.resolveThreadId(req.parentId);
    // Store provenance only when the caller declared a class in modelConfig.
    // The validation gate resolves that reference to this concrete snapshot;
    // an explicit tuple/pool cannot attach an arbitrary class label.
    const modelClass = isModelClassReference(req.modelConfig) ? req.modelConfig.class : undefined;
    const record: ActorRecord = {
      id,
      charter,
      parentId,
      modelConfig,
      ...(modelClass !== undefined ? { modelClass } : {}),
      context: req.context,
      handles: req.handles ? [...req.handles] : undefined,
      // Seed the session so the actor's first run resumes this conversation
      // instead of creating a fresh one (loadSessionId reads record.sessionId).
      sessionId: req.conversationId,
      title: req.title,
      // A spawned child is sandboxed by default. `unsandboxed: true` is only
      // ever passed by the operator first-actor bootstrap (root control gates
      // the empty-mesh case); every other caller omits it (#550).
      ...(req.executionTarget !== undefined || req.unsandboxed === true
        ? {
            executionConfig: {
              ...(req.unsandboxed === true ? { unsandboxed: true } : {}),
              ...(req.executionTarget !== undefined
                ? { executionTarget: req.executionTarget }
                : {}),
            },
          }
        : {}),
      // Every actor gets its own walkie-talkie voice at birth so a transfer or
      // multi-actor chat is audible as different speakers; the operator can
      // re-pick it from the actor info panel at any time.
      voiceConfig:
        this.supportedVoices.length > 0
          ? structuredClone(
              this.supportedVoices[Math.floor(Math.random() * this.supportedVoices.length)]
                .voiceConfig
            )
          : googleVoiceConfig(randomSupportedVoiceName()),
      status: "active",
      createdAt: this.now(),
    };
    this.actors.upsert(record);
    // Spawning grants the parent a handle to the child, so it can message it.
    // No role — the parent authored the charter, so the child's charter is the
    // truthful label (resolved at prompt time).
    if (parentId !== null) this.grantHandle(parentId, { id });
    let actor: MeshActor;
    try {
      // `record.executionConfig.executionTarget` is `req.executionTarget`, so the placement a
      // spawn asked for reaches the factory through the record like every
      // other construction input.
      actor = this.runs.instantiate(record);
    } catch (err) {
      if (parentId !== null) this.revokeHandle(parentId, id);
      this.actors.patch(id, { status: "retired" });
      throw err;
    }
    this.actorRuntimeStateChanged(id, this.runtimeStateOf(actor));
    void this.lifecycleFor(id).emit("onSpawn", { actorId: id });
    // Genuine-birth side-effect hook (out-of-band, fire-and-forget) — e.g. kick
    // off avatar generation . Guarded like onRetire so a hook throw can
    // never break spawning, and only here (not createActor, which rehydrate
    // shares, nor adopt) so it fires exactly once per real spawn.
    if (this.onSpawn) {
      try {
        this.onSpawn(record);
      } catch (err) {
        this.log(`onSpawn(${id}) failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    this.log(`spawned ${id} (parent ${parentId})`);
    this.recordEvent({
      kind: "actor_spawned",
      actorId: id,
      detail: charter,
      body: `modelConfig=${describeModelConfigPool(modelConfig)}`,
      // TODO: Consider extracting the human or controller principal and storing it in payload.requestedBy
      payload: JSON.stringify({ parentId }),
    });
    return { id, warnings };
  }

  /**
   * Introduce `handle`'s actor to `toId`'s address book — the parent handing a
   * child a capability to message a peer (e.g. giving a coder the reviewer's
   * handle). Idempotent per id; no-op if `toId` is unknown. The grantee's next
   * directory read shows it.
   */
  grantHandle(toId: string, handle: ActorHandle): void {
    toId = this.resolveThreadId(toId);
    handle = { ...handle, id: this.resolveThreadId(handle.id) };
    const rec = this.actors.get(toId);
    if (!rec) return;
    if (handle.id === toId) return; // don't hand an actor its own handle
    // A pairwise role label is not stored: the holder sees the target's own
    // title or charter (#814).
    const entry: ActorHandle = {
      id: handle.id,
      ...(handle.origin ? { origin: handle.origin } : {}),
    };
    const handles = (rec.handles ?? []).filter((h) => h.id !== handle.id);
    handles.push(entry);
    this.actors.patch(toId, { handles });
    this.recordEvent({
      kind: "handle_granted",
      actorId: toId,
      payload: JSON.stringify({
        handleId: handle.id,
        ...(entry.origin ? { origin: entry.origin } : {}),
      }),
    });
  }

  /**
   * A delivered actor message is an introduction to its sender (#187). Keep
   * this at the delivery boundary rather than the send boundary: a dropped or
   * merely scheduled message must not mint an address-book capability.
   *
   * Human principals deliberately stay outside actor handles. A known retired
   * actor remains an attributable sender, so the recipient can inspect its
   * context and attempt the requested reply; the normal send path then reports
   * that it is no longer live.
   */
  private introduceMessageSender(toId: string, fromId: string): void {
    if (this.principals !== undefined && this.principals.getUser(fromId) !== undefined) {
      return;
    }
    const recipient = this.actors.get(toId);
    const sender = this.actors.get(fromId);
    if (!recipient || !sender || recipient.id === sender.id) return;
    // A parent is already a stable address-book alias, listed from its edge.
    // Do not turn that topology edge into a duplicate explicit handle.
    if (recipient.parentId !== null && this.resolveThreadId(recipient.parentId) === sender.id) {
      return;
    }
    // Callback retries re-enter the delivery seam. Do not record a second
    // handle_granted event once the durable address-book entry exists.
    if ((recipient.handles ?? []).some((handle) => handle.id === sender.id)) return;
    this.grantHandle(recipient.id, { id: sender.id, origin: "message" });
  }

  /**
   * Remove `targetId` from `toId`'s address book. Idempotent; no-op if `toId` is
   * unknown or does not hold a handle to `targetId`.
   */
  revokeHandle(toId: string, targetId: string): void {
    toId = this.resolveThreadId(toId);
    targetId = this.resolveThreadId(targetId);
    const rec = this.actors.get(toId);
    if (!rec) return;
    const current = rec.handles ?? [];
    const handles = current.filter((h) => h.id !== targetId);
    if (handles.length === current.length) return;
    this.actors.patch(toId, { handles });
  }

  /**
   * Whether `actorId` currently holds `capability` as an active grant (#549).
   * This is the only source of administrative authority: a parentless record
   * and the literal `root` address confer nothing on their own. Fail-closed —
   * an unknown or unaddressed actor holds nothing.
   */
  hasActiveCapability(actorId: string | undefined, capability: string): boolean {
    if (!actorId) return false;
    return this.grants.activeFor(this.resolveThreadId(actorId)).includes(capability);
  }

  /** Resolve the legacy root alias at an external mutation boundary. */
  resolveActorId(actorId: string): string {
    return this.resolveThreadId(actorId);
  }

  /** Resolve the legacy root address without making the literal id an authority signal. */
  private resolveThreadId(actorId: string): string {
    return actorId === "root" && this.rootId ? this.rootId : actorId;
  }

  /**
   * The grant and experiment authority checks' reads, as this mesh sees them
   * now. The writes decide authority again inside their transaction; this
   * view only orders a refusal ahead of checks that would otherwise disclose
   * something to an unauthorized caller.
   */
  private grantAuthorityReader(): GrantAuthorityReader {
    const policy = this.capabilityPolicy();
    return {
      actor: (id) => this.actors.get(id),
      activeGrants: (id) => effectiveActiveGrants(this.grants.list(), id, policy),
    };
  }

  /** The writer, which every grant and experiment write goes through (#1289 D1). */
  private requireWriter(): Pick<MeshObligationWriter, "write"> {
    if (!this.writer) throw new Error("this mesh has no writer configured");
    return this.writer;
  }

  /**
   * Grant an extra `capability` to a specific actor by id.
   * We enforce the allow-list so the primitive can never hand out a capability
   * the wiring didn't mark grantable, plus grantor authorization (#1346): a
   * `capability-admin` holder may grant most grantable capabilities in its
   * subtree; an operator-provisioned capability is refused here regardless of
   * grantor. Any other grantor (or an admin acting outside its subtree) may
   * delegate a capability only if it holds a covering active grant with a
   * `delegable` reach (`"descendants"` or `"anyone"`). Idempotent per
   * (actorId, capability). MCP-server grants take effect on a live actor's
   * next run; secrets are rebound by its next sandboxed run.
   * Throws if the capability isn't grantable or the grantor lacks authority.
   */
  async grantCapability(
    actorId: string,
    capability: string,
    grantedBy: string,
    delegable?: DelegationReach
  ): Promise<void> {
    actorId = this.resolveThreadId(actorId);
    grantedBy = this.resolveThreadId(grantedBy);
    if (!actorId.trim()) throw new Error("actorId is required");
    let baseCapability = capability;
    if (capability.startsWith("chat-write:")) {
      baseCapability = "chat-write";
    } else if (capability.startsWith("slack-write:")) {
      baseCapability = "slack-write";
    } else if (capability.startsWith("calendar-read:")) {
      baseCapability = "calendar-read";
    } else if (capability.startsWith("calendar-write:")) {
      baseCapability = "calendar-write";
    } else if (capability.startsWith("email-send:")) {
      baseCapability = "email-send";
    } else if (capability.startsWith("drive-read:")) {
      baseCapability = "drive-read";
    } else if (capability.startsWith("secret:")) {
      baseCapability = "secret";
    }
    const customBase = capability.split(":", 1)[0] as string;
    const customUserId = this.customMcpUserIds.get(customBase);
    if (customUserId !== undefined) {
      const prefix = `${customBase}:${customUserId}:`;
      if (capability !== `${prefix}read` && capability !== `${prefix}write`) {
        throw new Error(
          `${customBase} grant must be exactly ${prefix}read or ${prefix}write; got ${capability}`
        );
      }
      baseCapability = customBase;
    }
    if (capability === "chat-write" || capability === "chat-write:") {
      throw new Error(
        `bare chat-write grant is not allowed; must specify a space (e.g. chat-write:spaces/AAAA)`
      );
    }
    if (
      baseCapability === "chat-write" &&
      parseChatWriteScope(capability.slice("chat-write:".length)) === undefined
    ) {
      throw new Error(
        `chat-write grant must name '*', a space (chat-write:spaces/AAAA) or one thread in it (chat-write:spaces/AAAA/threads/BBBB); got ${capability}`
      );
    }
    if (capability === "calendar-read" || capability === "calendar-read:") {
      throw new Error(
        `bare calendar-read grant is not allowed; must specify a calendar ID or account email`
      );
    }
    if (capability === "calendar-read:account:") {
      throw new Error(`calendar-read grant must specify an account email`);
    }
    if (capability === "calendar-write" || capability === "calendar-write:") {
      throw new Error(`bare calendar-write grant is not allowed; must specify a calendar ID`);
    }
    if (capability === "email-send" || capability === "email-send:") {
      throw new Error(
        `bare email-send grant is not allowed; must specify a recipient (e.g. email-send:person@example.com)`
      );
    }
    if (capability === "secret" || capability === "secret:") {
      throw new Error(
        `bare secret grant is not allowed; must specify a secret filename (e.g. secret:gemini-api-key)`
      );
    }
    // A host-global capability (`update`, `pnpm-hardlinks`, `model-admin`)
    // acts on the whole daemon, so no subtree bound can contain a grant of it:
    // refused for every grantor, the grantee itself included — the self-grant
    // is exactly how a delegated capability-admin holder would otherwise widen
    // into host authority. Startup no longer seeds these rows, and no operator
    // path creates one yet (#1087); an existing row stands (#549).
    if (HOST_GLOBAL_CAPABILITIES.has(capability)) {
      throw new Error(
        `${capability} is host-global and is never granted through the mesh; no creation path exists yet (#1087), an existing row stands, and a revocation is one-way`
      );
    }
    if (OPERATOR_PROVISIONED_CAPABILITIES.has(capability)) {
      throw new Error(
        `${capability} is provisioned only by an authenticated operator; actor-facing grants cannot create it`
      );
    }
    // One rule: the BASE must be grantable (`secret` for every `secret:<file>`).
    // Per-name authority — which secret files a non-root parent may delegate —
    // lives in assertGrantAuthority, not here.
    if (!this.grantable.has(baseCapability)) {
      throw new Error(
        `not a grantable capability: ${capability} (grantable: ${[...this.grantable].join(", ") || "none"})`
      );
    }
    // Decided here first so an unauthorized grantor is refused before the
    // secret check below can tell it whether a secret file exists. The write
    // decides it again against its own transaction, which is what counts.
    assertGrantAuthority(this.grantAuthorityReader(), {
      grantorId: grantedBy,
      granteeId: actorId,
      capability,
      verb: "grant",
      ...(delegable ? { delegable } : {}),
    });
    if (baseCapability === "secret") {
      const secretFilename = capability.slice("secret:".length);
      assertSecretContainment(secretFilename, this.secretsDir);
    }
    await this.requireWriter().write("grants.grant", {
      grant: {
        actorId,
        capability,
        grantedBy,
        grantedAt: this.now(),
        ...(delegable ? { delegable } : {}),
      },
      policy: this.capabilityPolicy(),
    });
  }

  /**
   * What one committed grant or revocation owes the mesh, delivered by the
   * writer in commit order (#1289 D1): the audit event, then the live-resource
   * hook. A revocation's delivery settles when its unmount hook does, so later
   * deliveries wait behind it. Hook failures are logged, never thrown, so a
   * hook cannot fail a write that has already committed.
   */
  private deliverGrantMutation(effect: GrantMutationEffect): Promise<void> | void {
    const { actorId, capability } = effect;
    const describe = (err: unknown) => (err instanceof Error ? err.message : String(err));
    if (effect.change === "granted") {
      this.recordEvent({
        kind: "capability_granted",
        actorId,
        detail: capability,
        payload: JSON.stringify({
          grantedBy: effect.by,
          ...(effect.delegable ? { delegable: effect.delegable } : {}),
        }),
      });
      try {
        this.onCapabilityGranted?.(actorId, capability);
      } catch (err) {
        this.log(`onCapabilityGranted failed: ${describe(err)}`);
      }
      return;
    }
    this.recordEvent({ kind: "capability_revoked", actorId, detail: capability });
    if (!this.onCapabilityRevoked) return;
    let pending: Promise<void> | void;
    try {
      pending = this.onCapabilityRevoked(actorId, capability);
    } catch (err) {
      this.log(`onCapabilityRevoked failed: ${describe(err)}`);
      return;
    }
    if (pending instanceof Promise) {
      return pending.catch((err) => this.log(`onCapabilityRevoked failed: ${describe(err)}`));
    }
  }

  /**
   * Revoke a previously-granted `capability` from `actorId`, subject to the same
   * grantor authorization as {@link grantCapability}: a `capability-admin`
   * holder revokes most capabilities in its subtree; an operator-provisioned
   * capability is refused here regardless of grantor. Any other `revokedBy`
   * only revokes an active grant it made (`grantedBy === revokedBy`). No-op on
   * the store if not active, but the unmount hook still
   * fires so a stale mounted endpoint is torn down idempotently. A mounted
   * endpoint admits each request against the actor's capabilities, so it
   * refuses new requests once the revocation commits; the unmount hook
   * ({@link ActorMeshOptions.onCapabilityRevoked}) then runs in this write's
   * ordered effect delivery and closes its sessions, possibly after an earlier
   * delivery settles (#1289 D1). A request already running is not cancelled.
   * A granted secret disappears at the actor's next spawn. Resolves once the
   * hook has settled.
   */
  async revokeCapability(actorId: string, capability: string, revokedBy: string): Promise<void> {
    actorId = this.resolveThreadId(actorId);
    revokedBy = this.resolveThreadId(revokedBy);
    if (OPERATOR_PROVISIONED_CAPABILITIES.has(capability)) {
      throw new Error(
        `${capability} is provisioned only by an authenticated operator; actor-facing revocations cannot change it`
      );
    }
    await this.requireWriter().write("grants.revoke", {
      actorId,
      capability,
      revokedBy,
      at: this.now(),
      policy: this.capabilityPolicy(),
    });
  }

  /**
   * Enroll an actor in a hard-coded experiment (#394) — the rollout primitive
   * that keeps "try this on a few actors first" from becoming a permanent
   * column on `actors`.
   *
   * Authorized by the `experiment-admin` capability over the caller's own
   * subtree, decided inside the write. Enrollment is strictly post-spawn — the actor must
   * already exist — and a retired actor is refused, matching
   * {@link setActorModel}: enrolling a thread that is not going to run again
   * records an intent nothing will ever read.
   *
   * Idempotent: `changed` is true when this call actually enrolled the actor,
   * false when it was already enrolled; `actorId` is the canonical thread id
   * the enrollment is keyed on (a legacy `"root"` address resolves), so a
   * caller can correlate the response with {@link listExperimentEnrollments}.
   * Only a real change records an event. Throws if the experiment is not
   * registered, the actor is unknown or retired, or the caller lacks authority.
   */
  async enrollActorInExperiment(
    actorId: string,
    experiment: string,
    enrolledBy: string
  ): Promise<ExperimentEnrollmentChange> {
    actorId = this.resolveThreadId(actorId);
    enrolledBy = this.resolveThreadId(enrolledBy);
    const name = assertKnownExperiment(experiment, this.experimentRegistry);
    const enrollment: ExperimentEnrollment = {
      actorId,
      experiment: name,
      enrolledBy,
      enrolledAt: this.now(),
    };
    const changed = await this.requireWriter().write("experiments.enroll", {
      enrollment,
      policy: this.capabilityPolicy(),
    });
    if (!changed) return { actorId, changed: false };
    this.recordEvent({
      kind: "experiment_enrolled",
      actorId,
      detail: name,
      payload: JSON.stringify({ enrolledBy }),
    });
    return { actorId, changed: true };
  }

  /**
   * Remove an actor's enrollment, subject to the same `experiment-admin`
   * authority as {@link enrollActorInExperiment}. Idempotent: `changed` is true when a real
   * enrollment was removed, false when there was nothing to remove, and only a
   * real change records an event.
   *
   * A retired actor may be unenrolled, deliberately unlike enrollment. An
   * enrollment outlives retirement so a revived actor resumes the rollout it
   * was in; withdrawing a rollout from a retired actor must therefore not
   * require reviving it first.
   *
   * Similarly, unenrollment does not require the experiment to still be
   * registered in code: if an experiment was removed from the registry, any
   * lingering durable rows can still be cleanly unenrolled via this path
   * without requiring manual SQL. The event's `detail` is then the stored
   * name, which no consumer checks against the registry.
   */
  async unenrollActorFromExperiment(
    actorId: string,
    experiment: string,
    unenrolledBy: string
  ): Promise<ExperimentEnrollmentChange> {
    actorId = this.resolveThreadId(actorId);
    unenrolledBy = this.resolveThreadId(unenrolledBy);
    const changed = await this.requireWriter().write("experiments.unenroll", {
      actorId,
      experiment,
      unenrolledBy,
      policy: this.capabilityPolicy(),
    });
    if (!changed) return { actorId, changed: false };
    this.recordEvent({
      kind: "experiment_unenrolled",
      actorId,
      detail: experiment,
      payload: JSON.stringify({ unenrolledBy }),
    });
    return { actorId, changed: true };
  }

  /**
   * The runtime evaluation API: is this actor in this experiment right now?
   * Read straight through to the durable store, so an enrollment made by
   * another connection takes effect without a restart.
   *
   * An unregistered name answers false rather than throwing. That is not
   * leniency: a name outside the registry can never have been enrolled, so
   * false is the only correct answer, and a call site deciding behavior should
   * not have to guard against its own registry constant.
   */
  isEnrolledInExperiment(actorId: string, experiment: string): boolean {
    if (!isKnownExperiment(experiment, this.experimentRegistry)) return false;
    return this.experiments.isEnrolled(this.resolveThreadId(actorId), experiment);
  }

  /** The registered experiments in name order — the registry half of the readback view. */
  listRegisteredExperiments(): Array<{ name: string } & ExperimentDefinition> {
    return experimentNames(this.experimentRegistry).map((name) => ({
      name,
      ...this.experimentRegistry[name],
    }));
  }

  /** Every current enrollment in (actorId, experiment) order — the administrator's readback view. */
  listExperimentEnrollments(actorId?: string): ExperimentEnrollment[] {
    const enrollments = this.experiments.list();
    if (!actorId) return enrollments;
    const targetId = this.resolveThreadId(actorId);
    return enrollments.filter((enrollment) => enrollment.actorId === targetId);
  }

  /** Every grant, active and revoked — for the `list_grants` tool + audit. */
  listGrants(): ReturnType<CapabilityGrantStore["list"]> {
    return this.grants.list();
  }

  /**
   * The capabilities currently active for an actor — consulted by the wiring when
   * building an actor's MCP set, to mount the granted servers on top of the
   * default worker set.
   */
  activeCapabilitiesFor(actorId: string | undefined): string[] {
    return actorId ? this.grants.activeFor(this.resolveThreadId(actorId)) : [];
  }

  private activeSubscriptionHeldBy(actorId: string, resource: EventResource): boolean {
    return this.eventSourceOwners
      .activeForResource(resource)
      .some((subscription) => subscription.actorId === actorId);
  }

  /**
   * The one routing kernel, read off the single event seam. There is no setter
   * and no fallback construction: if the host assembled a manager, its ladder
   * is the mesh's ladder by identity.
   */
  private get routing(): EventRoutingKernel | undefined {
    return this.eventManager?.routing;
  }

  /**
   * The live **owner** destinations for an event, walking the ownership ladder:
   * a live obligation claiming the source, then an explicit ownership row, then
   * (for bubble-eligible event classes) the same two questions of the parent
   * resource.
   *
   * Ownership only. Direct subscribers are resolved and merged by
   * {@link HierarchicalEventSourceResolver.resolveRecipients}, never here —
   * this function is also what {@link effectiveOwnerOf} answers with, so a
   * subscriber appearing in its result would let anyone who subscribed to a
   * source delegate or reclaim it.
   */
  /**
   * Resolve effective event routing decision and diagnostic for an event resource (#369).
   * Single-sources the hierarchy traversal, obligation precedence, exact-resource ignoring,
   * liveness check, and parent bubbling across delivery, delegation guards, and audit inspection.
   *
   * Note: Bubbling policy is enforced only when `opts.enforceBubblingPolicy` is true (for event
   * delivery in {@link deliverExternalEvent}); delegation guards and audit inspection walk
   * ancestors unconditionally to determine governing authority.
   */
  private resolveRoutingDecision(
    resource: EventResource,
    opts: {
      ignoreExactResource?: EventResource;
      eventPayload?: InboxPayload;
      enforceBubblingPolicy?: boolean;
      /** A precomputed exact-resource lookup; `null` means it found no claim. */
      exactObligationOwner?: string | null;
    } = {}
  ): { diagnostic: EffectiveRouteDiagnostic; destinations: string[] } {
    const routing = this.routing;
    if (!routing) {
      throw new Error("Event routing requires a host-assembled EventManager");
    }
    const decision = routing.resolveOwner(resource, opts);
    return { diagnostic: decision.diagnostic, destinations: decision.ownerIds };
  }

  /**
   * The live **owner** destinations for an event, walking the ownership ladder:
   * a live obligation claiming the source, then an explicit ownership row, then
   * (for bubble-eligible event classes) the same two questions of the parent
   * resource.
   *
   * Ownership only. Direct subscribers are resolved and merged by
   * {@link HierarchicalEventSourceResolver.resolveRecipients}, never here —
   * this function is also what {@link effectiveOwnerOf} answers with, so a
   * subscriber appearing in its result would let anyone who subscribed to a
   * source delegate or reclaim it.
   */
  private resolveLiveOwnerDestinations(
    resource: EventResource,
    opts: {
      ignoreExactResource?: EventResource;
      eventPayload?: InboxPayload;
      enforceBubblingPolicy?: boolean;
      /** A precomputed exact-resource lookup; `null` means it found no claim. */
      exactObligationOwner?: string | null;
    } = {}
  ): string[] {
    return this.resolveRoutingDecision(resource, opts).destinations;
  }

  private effectiveOwnerOf(
    resource: EventResource,
    opts: { ignoreExactResource?: EventResource } = {}
  ): string | undefined {
    return this.resolveLiveOwnerDestinations(resource, opts)[0];
  }

  /**
   * Subscribe an actor to an event source. Records an audit event.
   * Throws if another actor is already actively subscribed to the event source.
   */
  subscribeEventSource(resource: EventResource, actorId: string, subscribedBy: string): void {
    actorId = this.resolveThreadId(actorId);
    subscribedBy = this.resolveThreadId(subscribedBy);
    const subscription: EventSourceOwnership = {
      resource: resourceKey(resource),
      actorId,
      subscribedBy,
      subscribedAt: this.now(),
    };
    this.eventSourceOwners.subscribe(subscription);
    this.recordEvent({
      kind: "event_source_subscribed",
      actorId,
      detail: resourceKey(resource),
      payload: JSON.stringify({ subscribedBy }),
    });
  }

  delegateEventSource(resource: EventResource, childThreadId: string, delegatedBy: string): void {
    childThreadId = this.resolveThreadId(childThreadId);
    delegatedBy = this.resolveThreadId(delegatedBy);
    const child = this.actors.get(childThreadId);
    if (!child) {
      throw new Error(`cannot delegate to unknown thread: ${childThreadId}`);
    }
    if (child.status !== "active") {
      throw new Error(
        `cannot delegate to non-active thread: ${childThreadId} (status: ${child.status})`
      );
    }

    if (childThreadId === delegatedBy) {
      if (this.effectiveOwnerOf(resource, { ignoreExactResource: resource }) !== delegatedBy) {
        throw new Error(
          "cannot self-delegate a resource unless it is a strict descendant of an already-owned parent"
        );
      }
    }

    if (this.effectiveOwnerOf(resource) !== delegatedBy) {
      throw new Error(
        `cannot delegate ${resourceKey(resource)}: caller is not the current effective owner`
      );
    }

    // Additive creator subscriptions are delivery-only and do not confer
    // ownership; only an independently effective ancestor owner may delegate
    // when no exact ownership is held. If the delegator holds an exact active
    // ownership claim it is handing off, release it first (mirroring
    // reclaimEventSource) so the store's one-active-subscriber invariant
    // admits the child.
    const config = this.eventSourceOwners.getConfig(resource);
    if (this.activeSubscriptionHeldBy(delegatedBy, resource)) {
      this.unsubscribeEventSource(resource, delegatedBy, this.now());
    }

    this.subscribeEventSource(resource, childThreadId, delegatedBy);
    // Config is meaningful only on this exact live handoff. The store does not
    // infer a value from tombstones, so an unrelated later subscription starts
    // unconfigured.
    if (config !== undefined) this.eventSourceOwners.setConfig(resource, config);
  }

  /**
   * Reclaim an exact delegated event source, pointing it back at the caller when
   * the caller would be the effective owner after that exact delegation is removed,
   * or when no owner of an underlying source remains and the caller is the actor
   * that delegated the current row. The latter is the delegator's escape hatch for
   * a delegated root source: removing its only exact row leaves no source-level
   * owner to establish the former condition. It grants nothing to other ancestors
   * and never bypasses an actor that still owns an underlying source (#695 review).
   */
  reclaimEventSource(resource: EventResource, reclaimedBy: string): void {
    reclaimedBy = this.resolveThreadId(reclaimedBy);
    if (this.activeSubscriptionHeldBy(reclaimedBy, resource)) {
      return;
    }

    const current = this.eventSourceOwners.activeForResource(resource)[0];
    if (!current) {
      throw new Error(`cannot reclaim ${resourceKey(resource)}: no active subscription`);
    }

    const underlyingOwner = this.effectiveOwnerOf(resource, { ignoreExactResource: resource });
    const delegatedRootSource =
      underlyingOwner === undefined &&
      current.subscribedBy === reclaimedBy &&
      current.subscribedBy !== current.actorId;
    if (underlyingOwner !== reclaimedBy && !delegatedRootSource) {
      throw new Error(
        `cannot reclaim ${resourceKey(resource)}: caller is not the effective owner after reclaim or the delegator of an unowned root source`
      );
    }

    const config = this.eventSourceOwners.getConfig(resource);
    const at = this.now();
    this.unsubscribeEventSource(resource, current.actorId, at);
    this.subscribeEventSource(resource, reclaimedBy, reclaimedBy);
    if (config !== undefined) this.eventSourceOwners.setConfig(resource, config);
  }

  /**
   * List the caller's active exact event-source ownership rows together with
   * their stored configuration. This is intentionally a durable-row view,
   * rather than the actor-admin audit view exposed by `list_subscriptions`:
   * every listed row accepts `setEventSourceConfig`, so config-implied root
   * sources, which have no durable row, are omitted (#695 review).
   * A live obligation can temporarily govern delivery for the same resource,
   * but does not disclose or rewrite the row's opaque configuration.
   */
  listEventSources(callerId: string): EventSourceConfigView[] {
    const ownerId = this.resolveThreadId(callerId);
    return this.eventSourceOwners
      .list()
      .filter((source) => source.actorId === ownerId && !source.unsubscribedAt)
      .flatMap((source) => {
        const config = this.eventSourceOwners.getConfig(source.resource);
        return config === undefined
          ? []
          : [{ resource: source.resource, config: readEventSourceConfig(config) }];
      });
  }

  /**
   * Replace the opaque configuration object on an event source whose active
   * exact ownership row belongs to the caller. Configuring a source never
   * changes routing or retirement blockers: self-delegate it or receive an
   * exact delegation first. A live obligation can temporarily govern delivery,
   * but cannot read, clear, or change that durable row's configuration.
   */
  setEventSourceConfig(
    resource: EventResource,
    config: Record<string, unknown> | null,
    callerId: string
  ): EventSourceConfigView {
    const ownerId = this.resolveThreadId(callerId);
    const canonicalResource = resourceKey(resource);
    const exactOwner = this.eventSourceOwners.activeForResource(canonicalResource)[0];
    if (exactOwner?.actorId !== ownerId) {
      throw new Error(
        `cannot configure ${canonicalResource}: caller needs an active exact source; self-delegate it or receive an exact delegation first`
      );
    }
    if (this.eventSourceOwners.getConfig(canonicalResource) === undefined) {
      throw new Error(
        `cannot configure ${canonicalResource}: it is implied by configured event sources and has no durable row; self-delegate a descendant source to configure it`
      );
    }
    this.eventSourceOwners.setConfig(
      canonicalResource,
      config === null ? null : JSON.stringify(config)
    );
    // Never put arbitrary operator configuration into the event payload.
    this.recordEvent({
      kind: "event_source_config_set",
      actorId: ownerId,
      detail: canonicalResource,
      payload: JSON.stringify({ configured: config !== null }),
    });
    return { resource: canonicalResource, config };
  }

  /**
   * The stored wake mode of one Google Chat space or Slack conversation, or
   * `undefined` when it follows its integration's default (#692, #1037).
   * Callers supply `gchat:spaces/<id>` or `slack:channels/<id>`.
   * Only the exact conversation row counts, without
   * inheriting a parent, thread, or global policy. Read for every arrival, so
   * a change governs the next message; the host is the caller, so no ownership
   * check applies here.
   *
   * An unexpected or unparseable inbound conversation cannot have a stored mode;
   * it falls back safely to `undefined` so ingestion keeps the built-in default
   * without throwing before the emergency halt brake (#695 review).
   */
  chatWakeModeFor(conversation: EventResource): ChatWakeMode | undefined {
    let ref: ReturnType<typeof parseReference>;
    try {
      ref = parseReference(conversation);
    } catch {
      return undefined;
    }
    const collection =
      ref.scheme === "gchat" ? "spaces" : ref.scheme === "slack" ? "channels" : undefined;
    if (ref.segments.length !== 2 || ref.segments[0] !== collection) return undefined;
    return chatWakeModeFromConfig(this.eventSourceOwners.getConfig(ref.key));
  }

  /**
   * Unsubscribe an actor from an event source. Records an audit event.
   */
  unsubscribeEventSource(resource: EventResource, actorId: string, at: string): void {
    actorId = this.resolveThreadId(actorId);
    this.eventSourceOwners.unsubscribe(resource, actorId, at);
    this.recordEvent({
      kind: "event_source_unsubscribed",
      actorId,
      detail: resourceKey(resource),
      body: `at=${at}`,
    });
  }

  /**
   * List all ownership claims (both active and released) for audit.
   */
  listSubscriptions(): EventSourceOwnership[] {
    return this.eventSourceOwners.list();
  }

  /**
   * Resolve effective event routing authority for a canonical resource (#369).
   *
   * Answers ownership and delegation authority via an unconditional ancestor walk,
   * reconciling the precedence rule used by delegation guards (e.g. {@link delegateEventSource}):
   * a live obligation claim at any rung of the resource hierarchy outranks
   * stored subscriptions at that rung or higher rungs. Stored subscriptions
   * fall back to most-specific-live-subscriber-wins with parent bubbling.
   *
   * Note: This walk is unconditional for authority inspection. A reported
   * ancestor-level route is only deliverable by {@link deliverExternalEvent} for
   * bubble-eligible event classes; non-bubbling event classes are exact-only.
   * Direct subscriptions are delivery-only and never confer ownership.
   */
  resolveEffectiveRoute(
    resource: EventResource,
    opts: { ignoreExactResource?: EventResource } = {}
  ): EffectiveRouteDiagnostic {
    const canonical = resourceKey(resource);
    return this.resolveRoutingDecision(canonical, opts).diagnostic;
  }

  /**
   * Add a direct subscriber to an event source. Records an audit event.
   *
   * Unlike {@link subscribeEventSource} this takes no ownership and refuses
   * nothing on contention: many actors may subscribe to one source, and a
   * subscription neither displaces the owner nor competes for the source.
   *
   * It does refuse a resource outside {@link ActorMeshOptions.configuredEventSources},
   * so subscribing cannot widen this instance past the scope `config.yaml`
   * declares. `reconcileEventSourceSubscriptions` re-applies the same rule to
   * durable rows at every boot, for the case where the config narrows later.
   */
  addEventSourceSubscriber(resource: EventResource, actorId: string, subscribedBy: string): void {
    actorId = this.resolveThreadId(actorId);
    subscribedBy = this.resolveThreadId(subscribedBy);
    if (!this.actors.get(actorId)) {
      throw new Error(`cannot subscribe unknown thread: ${actorId}`);
    }
    if (
      this.configuredEventSources &&
      !this.configuredEventSources.some((configured) => isSubResourceOf(resource, configured))
    ) {
      throw new Error(
        `cannot subscribe to ${resourceKey(resource)}: not anchored in a configured event source`
      );
    }
    this.eventSourceSubscriptions.subscribe({
      resource: resourceKey(resource),
      actorId,
      subscribedBy,
      subscribedAt: this.now(),
    });
    this.recordEvent({
      kind: "event_source_subscriber_added",
      actorId,
      detail: resourceKey(resource),
      payload: JSON.stringify({ subscribedBy }),
    });
  }

  /**
   * Remove a direct subscriber from an event source. Records an audit event
   * naming who removed it.
   *
   * The holder may always drop its own subscription. An ancestor may drop a
   * descendant's, and nobody else may: this is the parent-side exit the
   * retirement guard (#540) needs, because every actor that opens a PR or
   * issue is mechanically subscribed to it, and a holder that has wedged will
   * never unsubscribe itself. Ancestor scope is the same authority that
   * retires the holder, so whoever can retire a subtree can also dispose of
   * what blocks that retirement — explicitly, by naming the resource and the
   * holder, never as a side effect of `retire()` or of any flag.
   */
  removeEventSourceSubscriber(
    resource: EventResource,
    actorId: string,
    removedBy: string = actorId
  ): void {
    actorId = this.resolveThreadId(actorId);
    removedBy = this.resolveThreadId(removedBy);
    if (removedBy !== actorId && !this.isAncestorOf(removedBy, actorId)) {
      throw new Error(
        `actor ${removedBy} may only unsubscribe itself or its descendants from ` +
          `${resourceKey(resource)} (cannot unsubscribe ${actorId})`
      );
    }
    this.eventSourceSubscriptions.unsubscribe(resource, actorId);
    this.recordEvent({
      kind: "event_source_subscriber_removed",
      actorId,
      detail: resourceKey(resource),
      payload: JSON.stringify({ removedBy }),
    });
  }

  /** Every direct subscription — the audit/inspection view. */
  listEventSourceSubscriptions(): EventSourceSubscription[] {
    return this.eventSourceSubscriptions.list();
  }

  /**
   * The one way an event enters the mesh. The host's three ingress paths —
   * GitHub, Chat, and timer — arrive with an explicit raw source shape;
   * EventManager owns normalize → route → append, and Mesh's after-commit
   * append seam owns the wake.
   *
   * #393 collapsed the transitional `deliverEvent` into this method: routing,
   * source canonicalization, author suppression, durable append, and
   * owners-then-subscribers ordering now have one implementation, and the
   * characterization suite enters where production enters.
   *
   * That collapse also dropped a capability rather than only a duplicate:
   * `deliverEvent` without an `inboxPayload` could route, suppress, and wake
   * with no inbox row behind the wake. Delivery now always leaves a durable
   * row, and a notification without one is not expressible — which is the
   * point, because a woken actor that restarts before it reads finds nothing
   * to work from. Nothing replaces that shape: {@link deliverWake}, the other
   * way to reach a live actor, records its own durable row too.
   *
   * CRITICAL: the body runs to completion in one turn. No `await` may appear
   * between recipient resolution and the durable append — the manager's
   * normalize/route/append is synchronous for exactly this reason, and this
   * method stays async only for its public contract. Yield anywhere in here
   * and an actor can retire after being resolved as live, leaving a durable
   * unhandled row with nobody alive to take it. `actor-mesh.test.ts` pins this
   * with a retirement queued as a microtask before the call.
   *
   * The wake is not issued here (#632). Each persisted copy carries the
   * `deliveryRole` it was routed under, and the after-commit append seam
   * ({@link scheduleAppendedWork}) gives an owner's copy the ordinary
   * dispatch and a subscriber's copy a wake that joins rather than replaces
   * its active run. A subscriber-only route therefore preempts nobody.
   *
   * What the one-turn rule guarantees is therefore resolution plus append,
   * not the wake. The wake is advisory and arrives a microtask later, so a
   * retirement already queued can land first; the run manager then refuses
   * and logs that dispatch. The row is the same either way: it was appended
   * while its recipient was live, exactly as when the wake was synchronous
   * and the retirement followed it.
   */
  async deliverExternalEvent(raw: RawIntegrationEvent): Promise<DurableEventDelivery> {
    if (!this.eventManager) {
      throw new Error("External event delivery requires a host-assembled EventManager");
    }
    // Returned so a host-level alarm can tell an uncovered drop from a delivery
    // and fall back to its own channel rather than trusting mesh routing (#481).
    return this.eventManager.handleExternalEvent(raw);
  }

  /** A narrow live-actor read port for the host-assembled routing kernel. */
  isLiveActor(actorId: string): boolean {
    return this.runs.isLive(actorId);
  }

  /** A narrow handle/id resolution port for directed delivery. */
  resolveLiveActorId(handleOrId: string): { id: string } | undefined {
    return this.resolveLiveActor(handleOrId);
  }

  private resolveLiveActor(handleOrId: string): MeshActor | undefined {
    handleOrId = this.resolveThreadId(handleOrId);
    const actor = this.runs.liveActor(handleOrId);
    if (actor) return actor;

    for (const [id, candidate] of this.runs.liveEntries()) {
      if (this.handleForId(id) === handleOrId) return candidate;
    }
    return undefined;
  }

  /**
   * One delivery path for every mesh principal. Authentication binds human
   * senders at ingress; actor tools bind their sender to the calling actor.
   * Agents receive durable inbox attention; users receive durable chat/events.
   */
  sendMessage(
    toId: string,
    body: string,
    fromId: string,
    sessionId?: string,
    deliverAt?: string,
    options: { voice?: boolean; messageStamp?: MessageStamp } = {}
  ): MessageDeliveryResult {
    toId = this.resolveThreadId(toId);
    fromId = this.resolveThreadId(fromId);
    const humanSender = this.principals?.getUser(fromId);
    if (humanSender?.disabledAt) throw new Error("Message sender is disabled");
    // An immutable creation-time snapshot. A user is stamped by the shared
    // ingress policy; actor endpoints can only supply a host-created stamp
    // bound to their current run, never a caller-provided priority or
    // obligation id.
    const stamp = humanSender ? stampHuman() : options.messageStamp;
    const responsive = stamp?.responsive ?? false;
    const responsiveReason = stamp?.responsiveReason;

    const humanRecipient = this.principals?.getUser(toId);
    if (humanRecipient) {
      if (humanRecipient.disabledAt) throw new Error("Message recipient is disabled");
      if (deliverAt) throw new Error("Scheduled delivery requires an agent recipient");
      const messageId = this.recordMessageEmitted({
        fromId,
        toId,
        body,
        sessionId,
        responsive,
        responsiveReason,
        isDrop: false,
      });
      if (!messageId) {
        throw new Error("User message delivery requires durable chat storage");
      }
      // The replying actor is `fromId`; the human it answers is `toId` (#1400).
      if (sessionId && this.inboxStore) {
        this.inboxStore.markVoiceSessionAnswered(fromId, toId, sessionId, messageId);
      }
      return { delivered: true };
    }

    if (fromId === toId && !deliverAt) {
      throw new Error(
        "Immediate self-sends are not supported. Use deliver_at for a scheduled wake."
      );
    }

    if (deliverAt) {
      const ms = new Date(deliverAt).getTime();
      if (Number.isNaN(ms)) throw new Error(`Invalid deliverAt timestamp: ${deliverAt}`);
      const delay = ms - Date.now();
      if (delay < 0) throw new Error(`deliver_at must be in the future, got delay=${delay}ms`);
      if (fromId === toId && delay < 60000) {
        throw new Error(
          `Self-send requires a strictly-future deliver_at (minimum 60s delay), got delay=${delay}ms`
        );
      }
      if (delay > 2073600000) {
        // 24 days
        throw new Error(`deliver_at beyond max horizon (24 days), got delay=${delay}ms`);
      }
      const rec = this.actors.get(toId);
      if (!rec || rec.status !== "active") {
        return { delivered: false, status: rec?.status };
      }
      if (!this.scheduledMessages) {
        throw new Error("Scheduled-message OS scheduler is not configured");
      }
      // Only this instance's own known message jobs are read back here, so
      // the cost of a send follows its own pending messages rather than the
      // length of the shared host queue (#1274).
      const pendingForRecipient = this.scheduledMessages
        .listKnownMessageDeliveries()
        .map((message) => this.resolveScheduledMessage(message))
        .filter((message) => message.toId === toId).length;
      if (pendingForRecipient >= 10) {
        throw new Error(
          `Cannot schedule message: recipient ${toId} has reached the cap of 10 pending deliveries.`
        );
      }

      const pending: ScheduledMessage = {
        id: randomUUID(),
        toId,
        fromId,
        body,
        deliverAt,
        sessionId,
        responsive,
        ...(responsiveReason ? { responsiveReason } : {}),
      };
      this.scheduledMessages.scheduleMessageDelivery(pending);
      try {
        this.withTransaction(() => this.recordScheduledMessageSent(pending));
      } catch (error) {
        try {
          this.scheduledMessages.cancelMessageDelivery(pending.id);
        } catch (cancelError) {
          this.log(
            `failed to roll back scheduled message ${pending.id}: ${cancelError instanceof Error ? cancelError.message : String(cancelError)}`
          );
        }
        throw error;
      }
      return { delivered: true };
    }

    const rec = this.actors.get(toId);
    if (!rec || rec.status !== "active") {
      this.log(`message to ${toId} from ${fromId} dropped — recipient not active`);
      return { delivered: false, status: rec?.status };
    }

    const target = this.runs.liveActor(toId);
    const messageId = this.recordMessageEmitted({
      fromId,
      toId,
      body,
      sessionId,
      responsive,
      responsiveReason,
      isDrop: !target,
    });
    if (!target) {
      this.log(`message to ${toId} from ${fromId} dropped — no live actor`);
      return { delivered: false, status: this.actors.get(toId)?.status };
    }
    if (this.inboxStore) {
      if (!messageId) throw new Error("Actor message delivery requires durable chat storage");
      this.inboxStore.append([
        {
          actorId: toId,
          source: `mesh:${fromId}`,
          payload: {
            type: options.voice ? VOICE_INBOX_PAYLOAD_TYPE : "mesh.message",
            ...(responsive ? { priority: "responsive" as const } : {}),
            ...(responsiveReason ? { responsiveReason } : {}),
            messageId,
            fromId,
            sessionId,
          },
        },
      ]);
      this.introduceMessageSender(toId, fromId);
    }
    if (this.inboxStore) this.wake(toId, "message delivery");
    else target.requestRun(responsive ? { priority: "responsive" } : {});
    return { delivered: true };
  }

  /**
   * `delivery.responsive` (#189) marks the notice responsive so the recipient's
   * wake takes the responsive lane past provider pacing. It joins rather than
   * replaces a run already in flight: a failure report is urgent enough to skip
   * the queue, not to abort the supervisor's current work.
   */
  deliverMechanicalInboxNotice(
    toId: string,
    note: string,
    fromId: string,
    forensics: MechanicalInboxForensics = {},
    id?: string,
    delivery: { responsive?: boolean } = {}
  ): MessageDeliveryResult {
    if (!this.inboxStore) throw new Error("Mechanical inbox delivery requires an inbox store");
    toId = this.resolveThreadId(toId);
    fromId = this.resolveThreadId(fromId);
    const rec = this.actors.get(toId);
    if (!rec || rec.status !== "active") {
      this.log(`mechanical inbox notice to ${toId} from ${fromId} dropped — no active actor`);
      return { delivered: false, status: rec?.status };
    }

    // ISSUE_NUM: a mechanical notice (run-failure / scheduled-drop) is NOT
    // a mesh message and must never surface in the root⇄child conversation. We
    // store the human-readable note INLINE in the inbox payload and record NO
    // mesh_chat row and NO message_sent/received events. The canonical run
    // record already lives in the run subsystem; `forensics.runId` carries the
    // pointer back to that run item. Regressed 07-26  by minting the
    // note via recordChat; this restores the 2833bde29 inline-note form.
    const inserted = this.inboxStore.append([
      {
        id,
        actorId: toId,
        source: `mesh:mechanical:${fromId}`,
        payload: {
          type: "mesh.mechanical_note",
          note,
          ...forensics,
          fromId,
          ...(delivery.responsive ? { priority: "responsive" as const } : {}),
        },
      },
    ]);
    if (inserted.length === 0) return { delivered: true };
    if (delivery.responsive) this.wakeJoining(toId, "message delivery");
    else this.wake(toId, "message delivery");
    return { delivered: true };
  }

  /**
   * Deliver a mechanical wake to an actor's inbox — the cron-backed nightly
   * trigger (ISSUE_NUM, phase 1c). The wake endpoint calls this when a cron job fires;
   * timing and durability live in cron, so this is purely stateless delivery. The
   * wake is audited as a `scheduled_wake` mesh_event and, when the actor is live,
   * delivered as a durable chat row referenced by the actor inbox. Returns whether
   * the actor was live, so the endpoint can answer 200 (delivered) vs 404 (no live
   * actor). At-least-once by nature → the nightly distill must be idempotent.
   */
  deliverWake(actorId: string, reason: string, priority?: "normal" | "responsive"): boolean {
    const rawActorId = actorId;
    const colonIdx = actorId.indexOf(":");
    const baseActorId = colonIdx >= 0 ? actorId.slice(0, colonIdx) : actorId;
    const resolvedId = this.resolveThreadId(baseActorId);
    const rec = this.actors.get(resolvedId);
    const isLive = Boolean(rec && rec.status === "active" && this.runs.isLive(resolvedId));
    const target = isLive ? this.runs.liveActor(resolvedId) : undefined;
    const isResponsive = priority === "responsive";
    const messageId = target
      ? this.recordMessageEmitted({
          fromId: SCHEDULER_SENDER_ID,
          toId: resolvedId,
          body: reason,
          responsive: isResponsive,
          isDrop: false,
        })
      : undefined;
    this.recordEvent({
      kind: "scheduled_wake",
      actorId: resolvedId,
      detail: target ? undefined : DROPPED_MESSAGE_DETAIL,
      payload: JSON.stringify({
        from: SCHEDULER_SENDER_ID,
        ...(colonIdx >= 0 ? { slot: rawActorId } : {}),
        ...(messageId ? { messageId } : {}),
        ...(isResponsive ? { priority: "responsive" } : {}),
      }),
    });
    if (!target) {
      this.log(
        `scheduled wake for ${rawActorId} dropped — ${rec?.status === "retired" ? "recipient retired" : "no live actor"}`
      );
      return false;
    }
    if (!this.inboxStore) {
      target.requestRun(isResponsive ? { priority: "responsive" } : {});
      return true;
    }
    if (!messageId) {
      this.log(`scheduled wake for ${resolvedId} could not persist an inbox pointer`);
      return false;
    }
    this.inboxStore.append([
      {
        actorId: resolvedId,
        source: `mesh:${SCHEDULER_SENDER_ID}`,
        payload: {
          type: "scheduled.wake",
          messageId,
          fromId: SCHEDULER_SENDER_ID,
          ...(colonIdx >= 0 ? { slot: rawActorId } : {}),
          ...(isResponsive ? { priority: "responsive" } : {}),
        },
      },
    ]);
    this.wake(resolvedId, "wake delivery");
    return true;
  }

  /**
   * Active by durable record and not currently being torn down. Retiring a
   * subtree recurses into children first and only marks each actor retired on
   * the way back out, so an ancestor unwinding its own retire still reads as
   * active right up until it's torn down.
   */
  private isActiveActor(id: string): boolean {
    return this.actors.get(id)?.status === "active" && !this.retiring.has(id);
  }

  markUnkillable(actorId: string): void {
    actorId = this.resolveThreadId(actorId);
    const target = this.runs.liveActor(actorId);
    if (target) {
      target.markUnkillable();
    }
  }

  /**
   * Retire a thread and its entire subtree.
   *
   * **Refuses while any thread in that subtree has a run in flight** (an issue),
   * unless `force` or `forceQueued` is set. Retiring mid-run destroys work that is still being done:
   * the actor is `close()`d and marked retired synchronously, its provider call is
   * abandoned, and whatever that run was going to write is lost. The A/B rig learned
   * this the expensive way — the live root read two identically chartered arms as
   * duplicates and retired one *while it was building*, and the survivor's numbers
   * were then reported as a comparison. Deferring the destructive cleanups (which the
   * mesh already does) makes that loss quieter, not smaller.
   *
   * `force` exists for the operator's lever — a wedged actor must stay retirable.
   *
   * `forceQueued` cancels queued runs in the subtree before retirement, but still refuses
   * if any thread in the subtree is actively running (inside the provider call). This is
   * the flag the `retire_thread` MCP tool passes, so an actor's `force: true` overrides
   * only the *queued*-run refusal.
   *
   * **Also refuses while the subtree still holds undisposed work** — a live
   * obligation, a scheduled message in either direction (#191), or a live event
   * subscription (#540). That refusal names every blocker so the retirer can
   * reassign, finish, cancel, transfer, or unsubscribe each one and retry; nothing
   * is dropped mechanically as a fallback, because a dropped delivery is a decision
   * nobody made. **No flag passes it**, `force` included: the two refusals answer
   * different questions, and overriding "someone is still working" was never a licence
   * to destroy the work itself. The subtree cascade skips it by going through
   * {@link retireUnchecked} instead — the entry call already cleared the whole subtree,
   * and re-asking mid-teardown would only re-answer the same question against a tree
   * that is already coming apart.
   *
   * @throws when the subtree has running runs (or queued runs without `force`/`forceQueued`).
   * @throws {RetirementBlockedError} when the subtree holds live obligations, pending messages, or live event subscriptions.
   */
  retire(id: string, opts: RetireOptions = {}): void {
    id = this.resolveThreadId(id);
    if (!opts.force) {
      const busy = this.activeRunsInSubtree(id);
      if (busy.length > 0) {
        if (opts.forceQueued) {
          const runningBusy = busy.filter((r) => r.phase !== "queued");
          if (runningBusy.length > 0) {
            throw new Error(
              `cannot retire ${id}: ${describeActiveRuns(id, runningBusy)}. ` +
                "Retiring mid-run abandons the provider call and destroys that run's work — " +
                "wait for its run to end and retire then."
            );
          }
        } else {
          throw new Error(
            `cannot retire ${id}: ${describeActiveRuns(id, busy)}. ` +
              "Retiring mid-run abandons the provider call and destroys that run's work — " +
              "wait for its run to end and retire then."
          );
        }
      }
    }
    // Outside the `force` branch on purpose: see the doc comment above.
    const blockers = this.retirementBlockers(id);
    if (
      blockers.obligations.length > 0 ||
      blockers.messages.length > 0 ||
      blockers.subscriptions.length > 0
    ) {
      throw new RetirementBlockedError(blockers, describeRetirementBlockers(id, blockers));
    }
    this.retireUnchecked(id);
  }

  /**
   * Tear down one thread with both retirement guards already answered — the
   * subtree cascade's entry point, and never reachable from outside the mesh.
   */
  private retireUnchecked(id: string): void {
    // Marked before the child recursion: children retiring below us must be able
    // to see that we are on our way out, since the repository won't say so until
    // this call finishes. Cleared in the finally so a throwing cleanup can't
    // leave a live actor permanently marked as retiring.
    this.retiring.add(id);
    try {
      this.retireInner(id);
    } finally {
      this.retiring.delete(id);
    }
  }

  /**
   * Interrupt a running or queued actor.
   *
   * Ancestor or trusted operator principal only: an actor may only interrupt its descendants.
   * Aborts the in-flight provider call cleanly, sets the interrupted watermark to the
   * interrupted run's start time, and only schedules a re-run if newer unhandled inbox
   * items have arrived after the interrupted run started.
   */
  interrupt(targetId: string, by: string): { interrupted: boolean; status?: string } {
    targetId = this.resolveThreadId(targetId);
    by = this.resolveThreadId(by);
    this.clearActiveInterruption(targetId);
    const target = this.runs.liveActor(targetId);
    if (!target) {
      return { interrupted: false, status: "not_live" };
    }
    // `root-llm` is a RootControlPrincipal, not a thread id. RootControlService
    // scopes its target to the injected rootId's subtree before calling here;
    // human/e2e principals are operator-level bypasses by design.
    if (!isTrustedControlPrincipal(by, this.principals) && !this.isAncestorOf(by, targetId)) {
      throw new Error(
        `actor ${by} may only interrupt its descendants (cannot interrupt ${targetId})`
      );
    }

    const res = target.interrupt ? target.interrupt(by) : { interrupted: false };
    if (res.interrupted) {
      this.recordEvent({
        kind: "root_control_action",
        actorId: targetId,
        detail: `interrupted by ${by}`,
        payload: JSON.stringify({ action: "interrupt", by, targetId }),
      });

      // If new inbox items arrived after the interrupted run started (and wasn't just a queued run being cancelled), wake the actor.
      const runStartTime = res.runStartTime;
      if (runStartTime && this.inboxStore && !res.wasQueued) {
        const unhandled = this.inboxStore.list(targetId, { status: "unhandled" }).entries;
        const hasNewWork = unhandled.some((e) => e.deliveredAt > runStartTime);
        if (hasNewWork) {
          this.wake(targetId, "post-interrupt");
        }
      }
      return { interrupted: true };
    }
    return { interrupted: false, status: "idle" };
  }

  /**
   * Bypasses quota throttling / queue for an actor by adding a contentless responsive
   * nudge item to the actor's inbox and triggering a responsive run.
   */
  runNow(targetId: string, source: string = "operator"): { queued: boolean } {
    targetId = this.resolveThreadId(targetId);
    const record = this.actors.get(targetId);
    if (!record) {
      throw new Error(`cannot run unknown actor ${targetId}`);
    }
    if (record.status === "retired") {
      throw new Error(`cannot run actor ${targetId}: actor is not active`);
    }
    const target = this.runs.liveActor(targetId);
    target?.clearInterruptWatermark?.();

    if (this.inboxStore) {
      this.inboxStore.append([
        {
          actorId: targetId,
          source: `operator:${source}`,
          payload: {
            type: "operator.run_now",
            priority: "responsive",
          },
        },
      ]);
    }
    this.wake(targetId, "run-now");
    return { queued: true };
  }

  /**
   * In-flight run state for one thread, or null when it has no run in flight.
   *
   * Read from the LIVE ACTOR (`isRunning`/`isQueued`), not from the event counter
   * that {@link runRetireCleanups} uses. The two remain separate on purpose:
   *  - This one is synchronous with the actor itself. The counter is downstream of
   *    the event sink, so it is only ever as correct as the terminal events that
   *    reach it — which is precisely how it drifted before ISSUE_NUM, when the two
   *    result-less terminal paths emitted nothing and it never returned to zero.
   *    It is sound now (every opportunity closes with a `RUN_TERMINAL_EVENT_KINDS`
   *    event, emitted from the same `finally` that clears these flags), but a guard
   *    whose failure mode is "this thread can never be retired" should not depend
   *    on an event arriving.
   *  - Conversely the cleanup path cannot use this one: `retireInner` deletes from
   *    the live registry before it runs the cleanups, so by then every thread reads idle.
   */
  activeRunState(actorId: string): ActiveRunState | null {
    actorId = this.resolveThreadId(actorId);
    const actor = this.runs.liveActor(actorId);
    if (!actor) return null;
    if (actor.isRunning) {
      return { actorId, phase: "running" };
    }
    if (actor.isQueued) return { actorId, phase: "queued" };
    return null;
  }

  /** One synchronous capture used to populate both the REST cursor and thread states. */
  runtimeStateSnapshot(): ActorRuntimeStateSnapshot {
    return {
      streamId: this.runtimeStreamId,
      revision: this.runtimeRevision,
      states: new Map(
        [...this.runs.liveEntries()].map(([actorId, actor]) => [
          actorId,
          this.runtimeStateOf(actor),
        ])
      ),
    };
  }

  /** Subscribe to already-sequenced runtime deltas. */
  onRuntimeStateDelta(listener: (delta: ActorRuntimeStateDelta) => void): () => void {
    this.runtimeStateListeners.add(listener);
    return () => this.runtimeStateListeners.delete(listener);
  }

  /** The sole revision authority for actor-published runtime transitions. */
  actorRuntimeStateChanged(
    actorId: string,
    runState: ActorRuntimeState,
    options: { refreshThreadSnapshot?: boolean } = {}
  ): void {
    const delta: ActorRuntimeStateDelta = {
      streamId: this.runtimeStreamId,
      revision: ++this.runtimeRevision,
      actorId,
      runState,
      ...(options.refreshThreadSnapshot ? { refreshThreadSnapshot: true } : {}),
    };
    for (const listener of this.runtimeStateListeners) {
      try {
        listener(delta);
      } catch (err) {
        this.log(
          `runtime state listener failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }

  private runtimeStateOf(actor: MeshActor): ActorRuntimeState {
    if (actor.isRunning) return "running";
    return actor.isQueued ? "queued" : "idle";
  }

  /**
   * Every thread at or below `id`, the scope each whole-subtree retirement check
   * shares. Whole-subtree because retire is whole-subtree: checking only the named
   * thread would still let a retire two levels up tear down a busy grandchild, or
   * one still holding a live obligation. The visited set is defensive insurance
   * against a pre-corrupted cyclic tree, matching {@link reparentThread}'s cycle guard.
   *
   * `includeRetired` chooses which question is being asked. A retired thread can
   * never have a run in flight, so the run guard stops at active children. Work
   * outlives its owner, though: a subtree retired before #191 landed can still hold
   * live obligations and scheduled messages under a `retired` record, and skipping
   * those rows would let an ancestor retire over exactly the orphans this preflight
   * exists to catch.
   */
  private subtreeActorIds(id: string, opts: { includeRetired?: boolean } = {}): string[] {
    const ids: string[] = [];
    const seen = new Set<string>();
    const walk = (cursor: string): void => {
      if (seen.has(cursor)) return;
      seen.add(cursor);
      ids.push(cursor);
      for (const child of this.actors.children(cursor)) {
        if (opts.includeRetired || child.status === "active") walk(child.id);
      }
    };
    walk(id);
    return ids;
  }

  /**
   * Every thread at or below `id` with a run in flight — the retire guard's input, and
   * what {@link listChildRunStates} reports.
   */
  activeRunsInSubtree(id: string): ActiveRunState[] {
    id = this.resolveThreadId(id);
    const busy: ActiveRunState[] = [];
    for (const actorId of this.subtreeActorIds(id)) {
      const state = this.activeRunState(actorId);
      if (state) busy.push(state);
    }
    return busy;
  }

  /**
   * Everything in `id`'s subtree that needs an explicit decision before it can
   * retire: live obligations owned anywhere in it, pending scheduled
   * messages with either endpoint in it, and live event subscriptions held in it (#540).
   *
   * Both message directions block by decision (#191). Inbound alone is the
   * narrower rule, but it leaves a retired actor able to speak later with no
   * live sender to answer for what it said or to handle a failed delivery. The
   * alternative — letting the retirer name outgoing sends to preserve — is
   * machinery for a case nobody has hit yet; if rescheduling a handoff turns out
   * to be routine, that is the evidence for building it.
   *
   * The walk covers retired descendants as well as active ones. Ownership is a
   * property of the work, not of whether its owner is still running, so an
   * obligation or a send left behind by an already-retired child is still this
   * subtree's to answer for — and answering for it is the whole point.
   *
   * Read-only, and safe to call before deciding to retire: the same list the
   * refusal would print.
   */
  retirementBlockers(id: string): RetirementBlockers {
    id = this.resolveThreadId(id);
    const subtree = new Set(this.subtreeActorIds(id, { includeRetired: true }));
    const obligations: ObligationRetirementBlocker[] = [];
    for (const ownerId of subtree) {
      for (const obligation of this.obligations?.listLiveOwnedBy?.(ownerId) ?? []) {
        obligations.push({
          obligationId: obligation.id,
          ownerId,
          status: obligation.status,
          title: obligation.title,
        });
      }
    }
    const messages: MessageRetirementBlocker[] = [];
    for (const message of this.pendingScheduledMessages()) {
      const incoming = subtree.has(message.toId);
      const outgoing = subtree.has(message.fromId);
      if (!incoming && !outgoing) continue;
      messages.push({
        messageId: message.id,
        fromId: message.fromId,
        toId: message.toId,
        deliverAt: message.deliverAt,
        direction: incoming && outgoing ? "internal" : incoming ? "incoming" : "outgoing",
      });
    }
    const subscriptions: SubscriptionRetirementBlocker[] = [];
    for (const sub of this.eventSourceOwners.list()) {
      if (subtree.has(sub.actorId) && !sub.unsubscribedAt) {
        subscriptions.push({
          resource: sub.resource,
          actorId: sub.actorId,
          kind: "ownership",
        });
      }
    }
    for (const sub of this.eventSourceSubscriptions.list()) {
      if (subtree.has(sub.actorId)) {
        subscriptions.push({
          resource: sub.resource,
          actorId: sub.actorId,
          kind: "subscription",
        });
      }
    }
    return { obligations, messages, subscriptions };
  }

  /**
   * Cancel one pending scheduled message on the authority of an actor entitled
   * to decide its fate: either endpoint, an ancestor of either (the same
   * boundary retirement uses), or a trusted operator principal.
   *
   * The disposition half of the fail-closed retirement boundary (#191).
   * Retirement refuses while a scheduled message touches the subtree; the
   * retirer cancels what no longer matters and re-sends what does, and the
   * `scheduled_message_cancelled` event records who decided — so a message that
   * never arrives has a decider's name on it rather than a teardown's.
   */
  cancelScheduledMessage(
    messageId: string,
    by: string,
    reason?: string
  ): { messageId: string; fromId: string; toId: string; deliverAt: string } {
    by = this.resolveThreadId(by);
    // One read of the jobs known under this message's own tag, not a scan of
    // the host queue (#1274).
    const found = this.scheduledMessages?.readMessageDelivery(messageId) ?? null;
    const message = found ? this.resolveScheduledMessage(found) : null;
    if (!message) {
      throw new Error(
        `unknown pending message id: ${messageId} — it may have already been delivered or cancelled`
      );
    }
    const authorized =
      isTrustedControlPrincipal(by, this.principals) ||
      this.isAncestorOf(by, message.fromId) ||
      this.isAncestorOf(by, message.toId);
    if (!authorized) {
      throw new Error(
        `actor ${by} may only cancel scheduled messages it sent or receives, or that involve one of its descendants (cannot cancel ${messageId})`
      );
    }
    this.scheduledMessages?.cancelMessageDelivery(messageId);
    this.recordEvent({
      kind: "scheduled_message_cancelled",
      actorId: by,
      detail: messageId,
      payload: JSON.stringify({
        messageId,
        fromId: message.fromId,
        toId: message.toId,
        deliverAt: message.deliverAt,
        cancelledBy: by,
        ...(reason ? { reason } : {}),
      }),
    });
    this.log(
      `scheduled message ${messageId} (${message.fromId} -> ${message.toId} at ${message.deliverAt}) cancelled by ${by}`
    );
    return {
      messageId,
      fromId: message.fromId,
      toId: message.toId,
      deliverAt: message.deliverAt,
    };
  }

  /**
   * Direct children of `parentId` with their in-flight run state — what `list_threads`
   * needs to show a parent which of its reports is busy. Root had no way to tell a
   * mid-run child from an idle one, which is half of why ISSUE_NUM happened at all: the
   * information that would have made the retire obviously wrong was not on the screen.
   */
  listChildRunStates(parentId: string): Map<string, "running" | "queued" | "idle"> {
    parentId = this.resolveThreadId(parentId);
    const states = new Map<string, "running" | "queued" | "idle">();
    for (const child of this.actors.children(parentId)) {
      states.set(child.id, this.activeRunState(child.id)?.phase ?? "idle");
    }
    return states;
  }

  /** Return the display handle for an actor thread id. */
  getActorHandle(actorId: string): string {
    return this.handleForId(this.resolveThreadId(actorId));
  }

  /**
   * Resolve a direct child actor record by display handle for a given requester.
   * Performs trim and case-insensitive matching against direct reports.
   * Throws if handle is blank, unknown, or ambiguous.
   */
  resolveDirectChildHandle(requesterId: string, handle: string): ActorRecord {
    requesterId = this.resolveThreadId(requesterId);
    const normalized = handle.trim().toLowerCase();
    if (!normalized) {
      throw new Error("child handle must not be blank");
    }
    const directChildren = this.list().filter(
      (r) => r.parentId === requesterId && r.status === "active"
    );
    const matches = directChildren.filter(
      (r) => this.handleForId(r.id).toLowerCase() === normalized
    );
    if (matches.length === 0) {
      throw new Error(`unknown child handle: "${handle}"`);
    }
    if (matches.length > 1) {
      throw new Error(
        `ambiguous child handle "${handle}": matches multiple child threads (${matches.map((m) => m.id).join(", ")})`
      );
    }
    return matches[0];
  }

  /**
   * The actors `requesterId` has been introduced to, retired ones included (#1231):
   * its parent, then the handles it holds, which include the children it spawned or
   * was reparented. A topology read only: it grants nothing and mints no handle.
   */
  listDirectory(requesterId: string): ActorRecord[] {
    const requester = this.actors.get(this.resolveActorId(requesterId));
    if (!requester) return [];
    const ids = new Set<string>();
    if (requester.parentId !== null) ids.add(this.resolveActorId(requester.parentId));
    for (const handle of requester.handles ?? []) ids.add(handle.id);
    ids.delete(requester.id);
    return [...ids]
      .map((id) => this.actors.get(id))
      .filter((record): record is ActorRecord => record !== undefined);
  }

  private retireInner(id: string): void {
    for (const child of this.actors.children(id)) {
      if (child.status === "active") this.retireUnchecked(child.id);
    }
    this.runs.release(id);
    const record = this.actors.get(id);
    // No mechanical drop of this thread's pending deliveries here (#191). Every
    // entry into retirement now preflights the whole subtree for scheduled
    // messages in either direction, so reaching teardown means someone already
    // decided each one by name through `cancelScheduledMessage` — which is also
    // the only place the `scheduled_message_cancelled` audit record is written.
    // Dropping here would have been a second, unaudited way for a message to
    // die, reachable only by racing a check that cannot actually be raced.
    if (record) void this.lifecycleFor(id).emit("onRetire", { actorId: id });
    if (record && this.onRetire) {
      try {
        this.onRetire(record);
      } catch (err) {
        this.log(`onRetire(${id}) failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // Revoke any active capabilities on retire, so they aren't auto-restored on revive
    // but the grant records survive (marked with revokedAt).
    const activeCaps = this.grants.activeFor(id);
    for (const cap of activeCaps) {
      this.grants.revoke(id, cap, this.now());
      if (this.onCapabilityRevoked) {
        try {
          const res = this.onCapabilityRevoked(id, cap);
          if (res instanceof Promise) {
            res.catch((err) => {
              this.log(
                `onCapabilityRevoked(${id}, ${cap}) failed: ${err instanceof Error ? err.message : String(err)}`
              );
            });
          }
        } catch (err) {
          this.log(
            `onCapabilityRevoked(${id}, ${cap}) failed: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
    }

    // Mark retired before physical teardown so routing/handle resolution stops
    // immediately even when a destructive cleanup is deferred until run_end.
    this.actors.patch(id, { status: "retired" });
    this.recordEvent({
      kind: "actor_retired",
      actorId: id,
    });
    if (record) this.runRetireCleanups(record);
    this.lifecycles.delete(id);
    // Per-actor model-class and #1359 return bookkeeping die with the actor.
    this.reportedModelClassFailures.delete(id);
    this.unselectedReadyHeadReturns.delete(id);
    this.log(`retired ${id}`);
  }

  private runRetireCleanups(record: ActorRecord): void {
    const deferred: RetireCleanup[] = [];
    for (const cleanup of this.retireCleanups) {
      if (cleanup.deferUntilRunEnd && this.hasActiveRun(record.id)) {
        deferred.push(cleanup);
        continue;
      }
      this.runRetireCleanup(cleanup, record);
    }
    if (deferred.length > 0) {
      const existing = this.deferredRetireCleanups.get(record.id);
      this.deferredRetireCleanups.set(record.id, {
        record,
        cleanups: [...(existing?.cleanups ?? []), ...deferred],
      });
      this.log(
        `deferred ${deferred.length} retire cleanup(s) for ${record.id} until active run_end`
      );
    }
  }

  private runRetireCleanup(cleanup: RetireCleanup, record: ActorRecord): void {
    try {
      const result = cleanup.run(record);
      if (result && typeof result === "object" && "then" in result) {
        result.catch((err) => this.logRetireCleanupFailure(cleanup.name, record.id, err));
      }
    } catch (err) {
      this.logRetireCleanupFailure(cleanup.name, record.id, err);
    }
  }

  private updateActiveRunState(event: Parameters<MeshEventSink>[0]): void {
    if (!event.actorId) return;
    if (event.kind === "run_queued") {
      this.activeRunCounts.set(event.actorId, (this.activeRunCounts.get(event.actorId) ?? 0) + 1);
      return;
    }
    // Every terminal kind decrements, not just `run_end`. A run that ends without
    // a result emits `run_abandoned` instead, and counting only `run_end` is what
    // made this counter monotonic for any actor that ever hit one .
    if (!(RUN_TERMINAL_EVENT_KINDS as readonly string[]).includes(event.kind)) return;

    const next = (this.activeRunCounts.get(event.actorId) ?? 0) - 1;
    if (next > 0) {
      this.activeRunCounts.set(event.actorId, next);
      return;
    }
    this.activeRunCounts.delete(event.actorId);
    this.flushDeferredRetireCleanups(event.actorId);
  }

  private hasActiveRun(actorId: string): boolean {
    return (this.activeRunCounts.get(actorId) ?? 0) > 0;
  }

  private flushDeferredRetireCleanups(actorId: string): void {
    const pending = this.deferredRetireCleanups.get(actorId);
    if (!pending || this.hasActiveRun(actorId)) return;
    this.deferredRetireCleanups.delete(actorId);
    for (const cleanup of pending.cleanups) {
      try {
        const result = cleanup.run(pending.record);
        if (result && typeof result === "object" && "then" in result) {
          result.catch((err) => this.logRetireCleanupFailure(cleanup.name, actorId, err));
        }
      } catch (err) {
        this.logRetireCleanupFailure(cleanup.name, actorId, err);
      }
    }
  }

  private logRetireCleanupFailure(name: string, actorId: string, err: unknown): void {
    this.log(
      `retire cleanup ${name}(${actorId}) failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  /**
   * Safety net cleanup: removes any lingering event subscriptions or ownerships
   * for the retiring actor.
   *
   * Under standard {@link retire}, this is unreachable because `retirementBlockers`
   * refuses retirement if any active event subscription or ownership remains in the
   * subtree. It is preserved here as a defense-in-depth safety net during teardown
   * so that no active routing records can survive an actor's retirement.
   */
  private retireEventSubscriptions(record: ActorRecord): void {
    const at = this.now();
    for (const subscription of this.eventSourceOwners.list()) {
      if (subscription.actorId !== record.id || subscription.unsubscribedAt) continue;
      this.unsubscribeEventSource(subscription.resource, record.id, at);
    }
    // Ownership is released into a tombstone because the record of who held a
    // source outlives the holder. A subscription has no such record to keep —
    // it is live routing for an actor that no longer runs — so it is removed.
    for (const subscription of this.eventSourceSubscriptions.list()) {
      if (subscription.actorId !== record.id) continue;
      this.removeEventSourceSubscriber(subscription.resource, record.id);
    }
  }

  /**
   * Revive a retired thread — the inverse of {@link retire}. Re-instantiates the
   * actor (a fresh cap-URL endpoint via the rehydrate path) and resumes its
   * provider conversation from the retained sessionId, so it wakes back up knowing
   * what it knew. It comes back **inert**: idle (root must `send_message` it to put
   * it to work), with **no capability grants** (retire revoked them — root
   * re-grants if needed) and an **empty working directory** (retire rmSync'd it; an
   * `onRevive` hook recreates it empty). Revive restores the *conversation*, NOT the
   * *filesystem* — uncommitted work/clones are gone; the actor re-derives its
   * workspace like a spawn. Atomic: a failure mid-revive rolls the record back to
   * retired so it stays re-tryable.
   */
  /**
   * Set a thread's parent-authored display title  on an existing record — the
   * post-spawn path the spawn-time `title` field otherwise lacked. Root-only at the
   * tool layer; here it just validates the thread exists and patches the durable
   * record (the dashboard reads the record, so it reflects immediately). Used to
   * backfill titles on actors spawned before titles existed, or to re-title.
   */
  setThreadTitle(id: string, title: string): void {
    id = this.resolveThreadId(id);
    const record = this.actors.get(id);
    if (!record) {
      throw new Error(`Cannot set title on unknown thread: ${id}`);
    }
    this.actors.patch(id, { title });
  }

  /**
   * Replace a thread's charter on an existing record — the post-spawn path the
   * spawn-time `charter` otherwise lacked (charter was immutable once spawned).
   * The tool layer confines it to the caller's strict descendants (#1284); here
   * it just validates the thread exists and patches the durable record. The charter is the actor's standing brief, read
   * fresh from the record each run and re-injected into its prompt (see
   * `buildWorkerPrompt(r.charter, …)` in start.ts), so a new charter takes effect
   * on the actor's next wake. Use to re-scope a long-lived actor durably (e.g.
   * promote an elder to a steward) rather than re-scoping by message alone, which
   * a session reap can lose — the charter is the durable re-derivation anchor.
   */
  setThreadCharter(id: string, charter: string): void {
    id = this.resolveThreadId(id);
    const record = this.actors.get(id);
    if (!record) {
      throw new Error(`Cannot set charter on unknown thread: ${id}`);
    }
    // A charter is an actor's whole mandate; an empty one would silently wipe it
    // on the next wake (higher stakes than an empty title). Refuse it.
    if (!charter.trim()) {
      throw new Error(`Cannot set an empty charter on thread: ${id}`);
    }
    this.actors.patch(id, { charter });
    // Audit the durable re-scope on the timeline (detail = a charter excerpt, per
    // MeshEventInput) — promotions and other re-charters should be inspectable
    // alongside reparent/grant/retire.
    this.recordEvent({
      kind: "actor_charter_set",
      actorId: id,
      detail: charter.slice(0, 140),
    });
  }

  /**
   * Stage a full replacement of an existing actor's declared modelConfig pool.
   * Capability- or parent-gated: a `model-admin` holder may set the model for
   * any thread in its subtree, itself included; any other caller may only set
   * the model for its own descendants (and never its own).
   * A pool of more than one entry, or a change of provider, requires a
   * portable (tail/brief) actor — a native provider session can't move.
   * The replacement is atomic (the whole pool or nothing). A run already in
   * flight keeps its launched pool and the replacement applies when that run
   * ends; an idle or queued actor has it applied and persisted now (#652), so
   * it never waits in process memory for a dispatch that may not come before
   * a restart.
   */
  setActorModel(
    id: string,
    modelConfig: ModelConfigInput,
    requestedBy: string
  ): "applied" | "staged" {
    id = this.resolveThreadId(id);
    requestedBy = this.resolveThreadId(requestedBy);
    const record = this.actors.get(id);
    if (!record) {
      throw new Error(`Cannot set model on unknown thread: ${id}`);
    }
    if (record.status === "retired") {
      throw new Error(`Cannot set model on retired thread: ${id}`);
    }
    if (this.hasActiveCapability(requestedBy, MODEL_ADMIN_CAPABILITY)) {
      if (!this.isAncestorOf(requestedBy, id)) {
        throw new Error(
          `Cannot set model on thread ${id}: ${requestedBy} may only set models in its own subtree`
        );
      }
    } else {
      if (requestedBy === id) {
        throw new Error(`Cannot set model: an actor cannot set its own model (${id})`);
      }
      if (!this.isAncestorOf(requestedBy, id)) {
        throw new Error(
          `Cannot set model on thread ${id}: caller ${requestedBy} is not an ancestor of ${id}`
        );
      }
    }
    const validated =
      this.validateModel?.(record, modelConfig) ?? normalizeModelConfigList(modelConfig);
    if (validated.length === 0) {
      throw new Error(`Cannot set an empty modelConfig on thread: ${id}`);
    }
    const effectiveContext = record.desiredContextConfig ?? record.context;
    const portable = effectiveContext?.type === "portable";
    if (validated.length > 1 && !portable) {
      throw new Error(
        `Cannot set a modelConfig pool of more than one entry on non-portable actor ${id} (context mode: ${effectiveContext?.type ?? "native"}). Only portable (tail/brief) actors can use a multi-candidate pool.`
      );
    }
    const currentProvider = record.modelConfig?.[0]?.provider;
    // A running portable actor may jointly stage a fresh native context and a
    // single concrete provider.  Comparing that target provider with the
    // portable actor's current provider would make the valid target depend on
    // whether context or model was staged first.  Native actors retain their
    // existing provider fence, including a native -> portable -> native
    // reversal while a cross-provider model is pending.
    const transitioningFromPortableToNative =
      record.context?.type === "portable" && record.desiredContextConfig?.type === "native";
    if (
      !portable &&
      !transitioningFromPortableToNative &&
      validated.length === 1 &&
      currentProvider !== undefined &&
      validated[0].provider !== currentProvider
    ) {
      throw new Error(
        `Cannot change provider on non-portable actor ${id} (context mode: ${effectiveContext?.type ?? "native"}). Only portable (tail/brief) actors can be moved across providers.`
      );
    }
    if (isModelClassReference(modelConfig) && record.desiredContextConfig?.type === "native") {
      throw new Error(
        `Cannot set a model class reference on actor ${id} while a transition to native context is pending: native sessions require exactly one declared entry; clear the pending context transition or specify a concrete model.`
      );
    }
    // Boundary contract (#199, #652): an in-flight run completes on its
    // already-launched pool, and the staged pool applies at that run's end
    // (see {@link finishInboxRun}). An idle or queued actor has no launched
    // run, so there is nothing to wait for: apply and persist now. Staged
    // selections are persisted in the versioned actor document and survive restarts.
    const desiredModelClass = isModelClassReference(modelConfig) ? modelConfig.class : undefined;
    this.actors.patch(id, {
      desiredModelConfig: validated,
      // An explicit replacement deliberately clears any prior class label;
      // equality with a class's current entries is not provenance.
      desiredModelClass,
    });
    const phase = this.activeRunState(id)?.phase;
    const staged = phase === "running";
    if (!staged) this.applyPendingTarget(id);

    // A queued reservation has already quoted one of the old pool's lanes.
    // Replacing that pool must release the old quote now and pass the same
    // single-flight work back through admission, rather than waiting until the
    // stale lane eventually becomes available to discover the change. The
    // actor's dirty bit coalesces repeated updates into exactly one replacement
    // opportunity; a live provider run has no pending reservation, so it keeps
    // its launched pool through its normal run boundary.
    const liveActor = this.runs.liveActor(id);
    if (liveActor && this.requeueQueuedRunForModelChange(liveActor, validated)) {
      return staged ? "staged" : "applied";
    }

    if (this.inboxStore && this.runs.isLive(id) && this.activeRunState(id) === null) {
      const unhandled = this.inboxStore.list(id, { status: "unhandled" }).entries;
      if (unhandled.length > 0) {
        this.wake(id, "model change");
      }
    }
    return staged ? "staged" : "applied";
  }

  /**
   * Return the effective model class for an actor, taking pending staged
   * model changes into account. A pending concrete pool clears the active class
   * binding; a pending class reference replaces it; if no model change is staged,
   * the active class binding remains.
   */
  effectiveModelClass(record: ActorRecord): string | undefined {
    if (record.desiredModelClass !== undefined) {
      return record.desiredModelClass;
    }
    if (record.desiredModelConfig !== undefined) {
      return undefined;
    }
    return record.modelClass;
  }

  /**
   * Return the effective model pool for an actor, taking pending staged
   * model changes into account.
   */
  effectiveModelConfig(record: ActorRecord): ProviderModelConfig[] | undefined {
    return record.desiredModelConfig ?? record.modelConfig;
  }

  /**
   * Apply any staged model and context configuration replacements at the run
   * boundary in one atomic transaction.
   * Both factory-created workers and the externally-constructed root invoke it at
   * their dispatch boundary. An idle or queued actor applies immediately; a
   * running actor applies at run end.
   */
  applyPendingTarget(id: string): void {
    const record = this.actors.get(id);
    if (!record) return;

    const hasPendingModel = record.desiredModelConfig !== undefined;
    const hasPendingContext = record.desiredContextConfig !== undefined;

    if (!hasPendingModel && !hasPendingContext) {
      this.refreshClassBoundPool(id, record);
      return;
    }

    const oldModelConfig = record.modelConfig;
    const newModelConfig = record.desiredModelConfig;
    const boundClass = record.desiredModelClass;

    const newContext = record.desiredContextConfig;
    const wasPortable = record.context?.type === "portable";
    const targetContext = newContext ?? record.context;
    const isPortable = targetContext?.type === "portable";
    const oldProvider = record.modelConfig?.[0]?.provider;
    const newProvider = (record.desiredModelConfig ?? record.modelConfig)?.[0]?.provider;
    const providerChanged =
      oldProvider !== undefined && newProvider !== undefined && newProvider !== oldProvider;
    const resetSession =
      (newContext !== undefined &&
        ((wasPortable && !isPortable) || (!wasPortable && isPortable))) ||
      (!isPortable && providerChanged);

    const modelChanges: ModelSelectionChange | undefined = hasPendingModel
      ? {
          modelConfig: newModelConfig,
          modelClass: boundClass,
          desiredModelConfig: undefined,
          desiredModelClass: undefined,
        }
      : undefined;

    const contextChanges: ContextSelectionChange | undefined = hasPendingContext
      ? {
          context: newContext,
          desiredContextConfig: undefined,
          ...(resetSession ? { sessionId: undefined } : {}),
        }
      : resetSession
        ? {
            context: record.context,
            desiredContextConfig: undefined,
            sessionId: undefined,
          }
        : undefined;

    // Persist both dimensions in a single atomic database transaction.
    this.actors.applyPendingSelections(id, {
      model: modelChanges,
      context: contextChanges,
    });

    const verified = this.actors.get(id);
    if (!verified) throw new Error(`Failed to reload thread after update: ${id}`);

    if (newModelConfig !== undefined) {
      if (boundClass !== undefined) {
        if (verified.modelClass !== boundClass) {
          throw new Error(`Failed to verify deferred model class update for thread: ${id}`);
        }
        if (!verified.modelConfig) {
          throw new Error(
            `Model class "${boundClass}" applied to thread ${id} no longer resolves: ${verified.modelClassError ?? "unknown reason"}`
          );
        }
      } else if (JSON.stringify(verified.modelConfig) !== JSON.stringify(newModelConfig)) {
        throw new Error(`Failed to verify deferred model update for thread: ${id}`);
      }

      const appliedModelConfig = verified.modelConfig ?? newModelConfig;
      // Publish before journalling. The durable `actor_model_set` event below is
      // the record that this pool reached the actor, so a publication that threw
      // must not leave that claim behind.
      this.onModelSet?.(id, appliedModelConfig, verified);

      this.recordEvent({
        kind: "actor_model_set",
        actorId: id,
        detail: `${oldModelConfig ? describeModelConfigPool(oldModelConfig) : "default"} -> ${describeModelConfigPool(appliedModelConfig)}${boundClass !== undefined ? ` (class "${boundClass}")` : ""}`,
      });
    }

    if (newModelConfig === undefined) {
      this.refreshClassBoundPool(id, verified);
    }
  }

  applyPendingModel(id: string): void {
    this.applyPendingTarget(id);
  }

  /**
   * Hand a class-bound actor's current class definition to the live actor
   * object at its dispatch boundary.
   *
   * The record already reads through to the class row, so nothing durable
   * changes here — but a running actor caches the pool it was constructed
   * with, and without this refresh an edit made after construction would not
   * reach the actor's next run (#626). An unresolvable class is left to the
   * pre-run gate, which refuses the run outright.
   */
  private refreshClassBoundPool(id: string, record: ActorRecord): void {
    if (record.modelClass === undefined || !record.modelConfig) return;
    if (!this.runs.liveActor(id)?.setModelConfig) return;
    // Unconditional: the publication is one idempotent field assignment on the
    // live actor, so republishing an unchanged pool costs less than the
    // bookkeeping that would skip it, and every dispatch boundary re-asserts
    // the class's current definition.
    this.onModelSet?.(id, record.modelConfig, record);
  }

  /**
   * Update an actor's context mode in-place.
   *
   * Ancestor or subtree admin authority, with self changes limited to the configured
   * root. Retired actors are refused.
   *
   * A switch to native is refused while the actor holds a multi-entry pool or class reference.
   * Staged for running actors; applied immediately for idle or queued actors.
   */
  setActorContext(
    id: string,
    contextSelection: unknown,
    requestedBy: string,
    optsOrCompactionModel?: { compactionModel?: unknown } | string
  ): "applied" | "staged" {
    id = this.resolveThreadId(id);
    requestedBy = this.resolveThreadId(requestedBy);
    const record = this.actors.get(id);
    if (!record) {
      throw new Error(`Cannot set context mode on unknown thread: ${id}`);
    }
    const rootSelfUpdate = id === this.rootId && requestedBy === id;
    if (!rootSelfUpdate && (id === this.rootId || id === "root" || !record.parentId)) {
      throw new Error(
        `Cannot set context mode on root actor ${id}: only the configured root can change its own context mode.`
      );
    }
    if (record.status === "retired") {
      throw new Error(`Cannot set context mode on retired thread: ${id}`);
    }
    if (requestedBy === id && !rootSelfUpdate) {
      throw new Error(
        `Cannot set context mode: an actor cannot change its own context mode (${id})`
      );
    }
    const hasAdmin =
      this.hasActiveCapability(requestedBy, ACTOR_ADMIN_CAPABILITY) ||
      this.hasActiveCapability(requestedBy, MODEL_ADMIN_CAPABILITY);
    if (hasAdmin) {
      if (!this.isAncestorOf(requestedBy, id)) {
        throw new Error(
          `Cannot set context mode on thread ${id}: ${requestedBy} may only set context mode in its own subtree`
        );
      }
    } else {
      if (!this.isAncestorOf(requestedBy, id)) {
        throw new Error(
          `Cannot set context mode on thread ${id}: caller ${requestedBy} is not an ancestor of ${id}`
        );
      }
    }

    const compactionModel =
      typeof optsOrCompactionModel === "string"
        ? optsOrCompactionModel
        : optsOrCompactionModel?.compactionModel;

    const validated = resolveContextSelection(contextSelection, { compactionModel });
    if (!validated) {
      throw new Error("context_mode is required");
    }

    if (this.validateContext) {
      this.validateContext(record, validated);
    } else {
      assertSpawnContextSupported({ context: validated });
    }

    if (validated.type === "native") {
      const effectiveClass = this.effectiveModelClass(record);
      if (effectiveClass !== undefined) {
        throw new Error(
          `Cannot switch to native context on actor ${id} while it holds a model class reference ("${effectiveClass}"): native sessions require exactly one declared entry; narrow the pool first with set_actor_model.`
        );
      }
      const effectivePool = this.effectiveModelConfig(record);
      if ((effectivePool?.length ?? 0) > 1) {
        throw new Error(
          `Cannot switch to native context on actor ${id} while it holds a multi-entry model pool (${effectivePool?.length} candidates): native sessions require exactly one declared entry; narrow the pool first with set_actor_model.`
        );
      }
      const activeProvider = record.modelConfig?.[0]?.provider;
      const targetProvider = effectivePool?.[0]?.provider;
      if (
        record.context?.type !== "portable" &&
        activeProvider !== undefined &&
        targetProvider !== undefined &&
        targetProvider !== activeProvider
      ) {
        throw new Error(
          `Cannot switch to native context on actor ${id} while a cross-provider model change is staged (${activeProvider} -> ${targetProvider}): native actors cannot change providers; clear the staged model or select a model on provider "${activeProvider}".`
        );
      }
    }

    this.actors.patch(id, {
      desiredContextConfig: validated,
    });

    const phase = this.activeRunState(id)?.phase;
    const staged = phase === "running";
    if (!staged) {
      this.applyPendingTarget(id);
    }

    const oldMode = record.context?.type === "portable" ? record.context.mode : "native";
    const newMode = validated.type === "portable" ? validated.mode : "native";
    const outcome = staged ? "staged" : "applied";

    this.recordEvent({
      kind: "actor_context_set",
      actorId: id,
      detail: `${oldMode} -> ${newMode} (${outcome})`,
      payload: JSON.stringify({
        requester: requestedBy,
        oldMode,
        newMode,
        outcome,
      }),
    });

    return outcome;
  }

  /**
   * Pure read of why a class-bound actor cannot be scheduled. Querying this
   * never emits an event, so dashboard and diagnostic callers can inspect the
   * record without changing its timeline.
   */
  modelClassError(id: string): string | undefined {
    return this.actors.get(id)?.modelClassError;
  }

  /** Record a coalesced visible failure at a boot or dispatch refusal site. */
  reportModelClassFailure(id: string, reason = this.modelClassError(id)): void {
    if (reason === undefined) return;
    if (this.reportedModelClassFailures.get(id) !== reason) {
      this.reportedModelClassFailures.set(id, reason);
      this.recordEvent({
        kind: "actor_model_class_unresolved",
        actorId: id,
        detail: reason,
      });
    }
  }

  /** Forget a prior visible failure after the class resolves again. */
  clearModelClassFailure(id: string): void {
    if (this.reportedModelClassFailures.has(id)) this.reportedModelClassFailures.delete(id);
  }

  /**
   * Move an actor to a new parent (the re-org primitive — e.g. promote a steward
   * and reparent workers under it), or detach it to top level with `null`.
   * Changes who receives the actor's reports and failure notices and who may
   * retire it (ownership is the `parentId` edge), and grants a new parent a
   * handle so it can message the actor. The actor's own subtree rides along —
   * it stays attached, so the whole branch moves. Administrative reach is the
   * live ancestry, so a former parent loses it the moment the edge changes.
   *
   * This is the validation authority, not the authorization one: callers decide
   * who may move what (#1003). Every check runs against the records as they
   * stand now — the moved actor must be active, a destination must be a
   * different, known, active actor that is not in the moved actor's subtree
   * (cycle), and `null` refuses an actor that is already top-level. Existing
   * handles (incl. the old parent's) are left intact — handles are a graph,
   * ownership is the tree.
   */
  reparentThread(id: string, newParentId: string | null): void {
    id = this.resolveThreadId(id);
    if (newParentId !== null) newParentId = this.resolveThreadId(newParentId);
    const record = this.actors.get(id);
    if (!record) {
      throw new Error(`Cannot reparent unknown thread: ${id}`);
    }
    // A retired actor has no live branch to reorganize; reviving is its own act.
    if (record.status !== "active") {
      throw new Error(`Cannot reparent non-active thread ${id} (status: ${record.status})`);
    }
    if (newParentId === null) {
      if (record.parentId === null) {
        throw new Error(`Cannot detach ${id}: it is already top-level`);
      }
    } else {
      this.assertReparentDestination(id, newParentId);
    }
    this.actors.patch(id, { parentId: newParentId });
    if (newParentId !== null) this.grantHandle(newParentId, { id }); // the new parent can now message the actor
    this.recordEvent({
      kind: "actor_reparented",
      actorId: id,
      payload: JSON.stringify({ fromParentId: record.parentId, toParentId: newParentId }),
    });
  }

  private assertReparentDestination(id: string, newParentId: string): void {
    if (id === newParentId) {
      throw new Error(`Cannot reparent ${id} to itself`);
    }
    const newParent = this.actors.get(newParentId);
    if (!newParent) {
      throw new Error(`Cannot reparent ${id} to unknown parent: ${newParentId}`);
    }
    // The new parent must be live, else the actor's reports would drop into
    // a retired void.
    if (newParent.status !== "active") {
      throw new Error(
        `Cannot reparent ${id} under non-active parent ${newParentId} (status: ${newParent.status})`
      );
    }
    // Cycle guard: walk up from the proposed parent; if we reach `id`, the move
    // would make `id` its own ancestor. The visited-set is defensive insurance so a
    // pre-corrupted cyclic tree can't spin this forever.
    const seen = new Set<string>();
    for (
      let cursor: string | null | undefined = newParentId;
      cursor != null && !seen.has(cursor);
      cursor = this.actors.get(cursor)?.parentId
    ) {
      if (cursor === id) {
        throw new Error(`Cannot reparent ${id} under its own descendant ${newParentId} (cycle)`);
      }
      seen.add(cursor);
    }
  }

  reviveThread(id: string): void {
    id = this.resolveThreadId(id);
    const record = this.actors.get(id);
    if (!record) {
      throw new Error(`Cannot revive unknown thread: ${id}`);
    }
    if (record.status !== "retired") {
      throw new Error(`Cannot revive thread ${id}: status is ${record.status} (expected retired)`);
    }

    this.actors.patch(id, { status: "active" });
    const updatedRecord = this.actors.get(id);
    if (!updatedRecord) {
      throw new Error(`Failed to retrieve record for revived thread: ${id}`);
    }

    // Atomic revive: if workdir-recreate, re-instantiate, or endpoint mount throws,
    // roll the record back to retired so a failed revive is immediately re-tryable
    // rather than stranded active-but-not-live (elder review of ISSUE_NUM).
    try {
      this.onRevive?.(updatedRecord);
      const actor = this.runs.instantiate(updatedRecord);
      this.actorRuntimeStateChanged(id, this.runtimeStateOf(actor));
    } catch (err) {
      this.runs.forget(id);
      this.actors.patch(id, { status: "retired" });
      this.log(
        `reviveThread(${id}) failed, rolled back to retired: ${err instanceof Error ? err.message : String(err)}`
      );
      throw err;
    }

    this.recordEvent({
      kind: "actor_revived",
      actorId: id,
      payload: updatedRecord.parentId
        ? JSON.stringify({ parentId: updatedRecord.parentId })
        : undefined,
    });
    this.log(`revived ${id}`);
  }

  /** The live actor for an id, if any. */
  get(id: string): MeshActor | undefined {
    return this.runs.liveActor(this.resolveThreadId(id));
  }

  /**
   * Whether `callerId` may manage an obligation owned by `obligation.ownerId`
   * through the obligations MCP: it holds an active obligations-admin grant,
   * or it is the owner or one of the owner's ancestors. Decided from the
   * grants and actor tree as they stand at the call.
   */
  canManageObligation(callerId: string, obligation: Pick<Obligation, "ownerId">): boolean {
    return (
      this.hasActiveCapability(callerId, OBLIGATIONS_ADMIN_CAPABILITY) ||
      canManageObligation(callerId, obligation, this.isAncestorOf.bind(this))
    );
  }

  /** True if `ancestorId` is `id` itself or any ancestor up the ownership tree. */
  isAncestorOf(ancestorId: string, id: string): boolean {
    return isAncestorIn(
      { actor: (actorId) => ({ parentId: this.actors.parentOf(actorId) }) },
      this.resolveThreadId(ancestorId),
      this.resolveThreadId(id)
    );
  }

  /**
   * Stop all live actors' timers without retiring them (graceful shutdown). The
   * repository is untouched, so active actors can be rehydrated on the next boot.
   */
  shutdownAll(): void {
    this.unsubscribeInboxAppends?.();
    this.unsubscribeInboxAppends = undefined;
    this.unsubscribeInboxHandled?.();
    this.unsubscribeInboxHandled = undefined;
    this.unsubscribeGrantMutations?.();
    this.unsubscribeGrantMutations = undefined;
    this.appendWakesOwed.clear();
    this.runResponsiveReadyAttention.clear();
    this.activeSuppressions.clear();
    // Holds end only through their own release; with nothing held back, a
    // release after shutdown wakes nothing.
    this.heldBackRuns.clear();
    this.admittedRuns.clear();
    this.shutdownRefusedRuns.clear();
    this.exhaustedRefusals.clear();
    this.responsiveOffered.clear();
    this.runs.closeAll();
  }

  /** All thread records (active and retired). */
  list(): ActorRecord[] {
    return this.actors.list();
  }

  /** Slots currently running (for diagnostics/tests). */
  get inFlight(): number {
    return this.runs.inFlight;
  }

  /**
   * Schedule a run through provider pacing and the normal-only mesh queue.
   * Given the actor's declared candidate pool, atomically selects the
   * earliest-eligible canonical provider lane (declaration order breaks
   * ties) and invokes `fn` with the winning tuple.
   */
  gateRun<T>(
    fn: (selected: RawProviderModelConfig) => Promise<T>,
    candidates: readonly RawProviderModelConfig[],
    responsive = false,
    threadId?: string
  ): RunStartHandle<T> {
    return this.runs.gateRun(fn, candidates, responsive, threadId);
  }

  /**
   * Read-only snapshot of the declared tuple a queued run has actually
   * reserved, for MCP/dashboard exposure. `undefined` once the run starts,
   * is cancelled, or ends — never a stale reservation.
   */
  getSelection(id: string): QueuedSelection | undefined {
    return this.runs.selectionFor(id);
  }

  /** Clear a recorded selection at start/cancel/end so it never outlives the reservation it describes. */
  clearSelection(id: string): void {
    this.runs.clearSelection(id);
  }

  /**
   * A synchronous, read-only snapshot of the ids of every live actor that is
   * running at the provider right now. Runs waiting in either scheduler queue
   * are deliberately excluded. Built in one synchronous
   * pass over the live map (no awaits), so the dashboard can classify every
   * thread against a single non-torn view. Live actors only (the root included,
   * since it's adopted into `live`); the threads handler joins the repository, so
   * an active-but-not-running thread reads idle and a retired one reads retired.
   * Read-only: observes existing state, never schedules, wakes, or mutates.
   */
  runningThreadIds(): Set<string> {
    const ids = new Set<string>();
    for (const [id, actor] of this.runs.liveEntries()) {
      if (actor.isRunning || this.admittedRuns.has(id)) ids.add(id);
    }
    return ids;
  }

  /** Actors that passed their pre-run gate but are waiting for their run to start. */
  queuedThreadIds(): Set<string> {
    const ids = new Set<string>();
    for (const [id, actor] of this.runs.liveEntries()) {
      if (actor.isQueued) ids.add(id);
    }
    return ids;
  }

  /**
   * The modelConfig pool a thread's next run will actually launch on.
   * A staged selection is normally consumed immediately by `setActorModel`; when one
   * remains for a run boundary (mid-run, an admission gap, or an all-halted
   * preflight), every halt-gate check must still consult it instead of the
   * record's current `modelConfig`. Otherwise a staged move to an
   * already-halted pool slips through a still-open old pool's gate.
   */
  private launchModelConfig(id: string): ProviderModelConfig[] | undefined {
    const rec = this.actors.get(id);
    return rec?.desiredModelConfig ?? rec?.modelConfig;
  }

  /** True only when every declared candidate in the pool is halted. */
  private allCandidatesHalted(modelConfig: readonly ProviderModelConfig[] | undefined): boolean {
    if (!modelConfig || modelConfig.length === 0) return false;
    return modelConfig.every((c) => this.isHalted(c.provider, c.model));
  }

  /**
   * Validate that the combined effective configuration (merging any staged
   * model/context changes with the actor's current state) is valid to run.
   *
   * Transition-specific constraints (such as refusing native context while
   * holding a model class reference or multi-entry pool) apply when a context
   * transition is pending (record.desiredContextConfig !== undefined).
   * Unchanged native actors already bound to a valid model class preserve
   * their existing scheduling.
   */
  validateCombinedEffectiveTarget(id: string): boolean {
    const record = this.actors.get(id);
    if (!record) return false;

    if (record.desiredContextConfig !== undefined) {
      const targetContext = record.desiredContextConfig;
      if (targetContext.type === "native") {
        const effectiveClass = this.effectiveModelClass(record);
        if (effectiveClass !== undefined) {
          return false;
        }
        const effectivePool = this.effectiveModelConfig(record);
        if ((effectivePool?.length ?? 0) > 1) {
          return false;
        }
        const activeProvider = record.modelConfig?.[0]?.provider;
        const targetProvider = effectivePool?.[0]?.provider;
        if (
          record.context?.type !== "portable" &&
          activeProvider !== undefined &&
          targetProvider !== undefined &&
          targetProvider !== activeProvider
        ) {
          return false;
        }
      } else if (targetContext.type === "portable") {
        try {
          assertSpawnContextSupported({ context: targetContext });
        } catch {
          return false;
        }
      }
    }
    return true;
  }

  /**
   * Apply the shared pre-run admission rule used by the externally constructed
   * root and every mesh-created actor. It checks the staged-or-current pool
   * before committing it, so an all-held staged pool is left intact for a
   * future eligible run; a pool with any unheld candidate remains schedulable.
   */
  prepareRun(id: string): boolean {
    const rec = this.actors.get(id);
    if (!rec || rec.status !== "active") return false;
    if (this.allCandidatesHalted(this.launchModelConfig(id)) || this.isShuttingDown()) {
      return false;
    }
    if (this.runHolds.has(id)) {
      this.heldBackRuns.add(id);
      return false;
    }
    if (!this.validateCombinedEffectiveTarget(id)) {
      return false;
    }
    this.applyPendingTarget(id);
    // A staged rebind or explicit pin is the supported repair path for a
    // broken current class. Apply it before inspecting the current binding so
    // an idle actor can repair itself on its next dispatch (#626).
    const modelClassError = this.modelClassError(id);
    if (modelClassError !== undefined) {
      this.reportModelClassFailure(id, modelClassError);
      return false;
    }
    this.clearModelClassFailure(id);
    return true;
  }

  /**
   * Cancel queued starts whose *actual reserved lane* is halted — keys off
   * the recorded {@link QueuedSelection}, not the whole declared pool, so a
   * halt on one candidate never cancels a reservation already sitting on a
   * different, still-healthy candidate in the same pool. Falls back to the
   * whole-pool check only when no selection has been recorded (a
   * `providerGate` that never wired `onSelected`, or a request gated before
   * this reservation existed).
   */
  cancelHaltedQueuedRuns(): string[] {
    const cancelled: string[] = [];
    for (const [id, actor] of this.runs.liveEntries()) {
      const selection = this.runs.selectionFor(id);
      const halted = selection
        ? this.isHalted(selection.provider, selection.model)
        : this.allCandidatesHalted(this.launchModelConfig(id));
      if (halted && actor.cancelQueuedRun?.()) {
        cancelled.push(id);
      }
    }
    return cancelled;
  }

  /**
   * Cancel every currently queued run, retaining each scheduling opportunity for
   * {@link resumeCancelledRuns}. Used when graceful shutdown engages so the
   * shutdown barrier waits only on runs that are already executing (#1396).
   */
  cancelQueuedRuns(): string[] {
    const cancelled: string[] = [];
    for (const [id, actor] of this.runs.liveEntries()) {
      if (actor.cancelQueuedRun?.()) {
        cancelled.push(id);
      }
    }
    return cancelled;
  }

  /** Replay starts canceled or refused by a halt or shutdown once neither blocks the actor. */
  resumeCancelledRuns(): string[] {
    if (this.isShuttingDown()) return [];
    const resumed: string[] = [];
    for (const [id, actor] of this.runs.liveEntries()) {
      if (this.allCandidatesHalted(this.launchModelConfig(id))) continue;
      const replayedCancelled = actor.resumeCancelledRun?.() ?? false;
      const replayedRefused = this.shutdownRefusedRuns.delete(id);
      if (replayedCancelled) {
        resumed.push(id);
      } else if (replayedRefused && this.hasRunnableInbox(id)) {
        actor.requestRun();
        resumed.push(id);
      }
    }
    for (const id of [...this.shutdownRefusedRuns]) {
      if (!this.runs.liveActor(id)) this.shutdownRefusedRuns.delete(id);
    }
    return resumed;
  }

  /**
   * Remember a responsive start that admission refused before launch because
   * no candidate had quota (#1382). The refusal is still reported as a failed
   * run; this only keeps the opportunity, tied to the responsive entries
   * pending at that moment that have not yet had one (see
   * {@link responsiveOffered}), so a later quota refresh can replay it.
   */
  private recordExhaustedRefusal(actorId: string, error: unknown): void {
    if (!(error instanceof PoolExhaustedError)) return;
    const id = this.resolveThreadId(actorId);
    if (this.actorsInRun.has(id)) return;
    try {
      const offered = this.responsiveOffered.get(id);
      const pending = this.unhandledInboxEntries(id)
        .filter((entry) => entry.payload.priority === "responsive" && !offered?.has(entry.id))
        .map((entry) => entry.id);
      if (pending.length > 0) this.exhaustedRefusals.set(id, pending);
    } catch (err) {
      this.log(
        `exhausted refusal for ${id} could not read its inbox: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  /**
   * Replay, once, each responsive start that a pool-exhaustion refusal turned
   * away (#1382). Call after each quota refresh. An actor is woken
   * only while at least one entry its refused start was for is still
   * unhandled and at least one candidate in its pool is neither halted nor
   * `isExhausted`; while its whole pool stays exhausted the opportunity is
   * kept, so repeated refreshes start nothing. A run that started meanwhile
   * already cleared it. Returns the actors woken.
   */
  resumeExhaustedRefusals(isExhausted: (provider: string, model: string) => boolean): string[] {
    const resumed: string[] = [];
    for (const [id, entryIds] of [...this.exhaustedRefusals]) {
      const record = this.actors.get(id);
      if (!record || record.status !== "active" || !this.runs.isLive(id)) {
        this.exhaustedRefusals.delete(id);
        this.responsiveOffered.delete(id);
        continue;
      }
      let pending: boolean;
      try {
        pending = this.hasLiveUnhandledSelection(id, entryIds);
      } catch (err) {
        this.log(
          `exhausted refusal for ${id} could not read its inbox: ${err instanceof Error ? err.message : String(err)}`
        );
        continue;
      }
      if (!pending) {
        this.exhaustedRefusals.delete(id);
        continue;
      }
      const pool = this.launchModelConfig(id) ?? [];
      const eligible = pool.some(
        (c) => !this.isHalted(c.provider, c.model) && !isExhausted(c.provider, c.model)
      );
      if (!eligible) continue;
      this.exhaustedRefusals.delete(id);
      const offered = this.responsiveOffered.get(id) ?? new Set<string>();
      for (const entryId of entryIds) offered.add(entryId);
      this.responsiveOffered.set(id, offered);
      this.wake(id, "exhausted refusal replay");
      resumed.push(id);
    }
    return resumed;
  }

  /**
   * If an actor's unhandled inbox items have dropped to zero while its run is
   * still queued (in provider pacing or the concurrency limiter), cancel the
   * queued run without retaining a scheduling opportunity. Active runs and
   * runs with remaining durable work are preserved.
   */
  cancelEmptyQueuedRun(actorId: string): boolean {
    const resolved = this.resolveThreadId(actorId);
    const actor = this.runs.liveActor(resolved);
    if (!actor || actor.isRunning || !actor.isQueued) return false;
    if (this.hasRunnableInbox(resolved)) return false;
    return actor.cancelQueuedRun?.({ retain: false }) === true;
  }

  /**
   * Keep `actorId` from starting runs until the returned release is called
   * (#1379): host maintenance that rewrites an idle worker's files needs it to
   * stay idle for the whole operation, not just at one check. Both admission
   * boundaries refuse while held — the pre-run gate and the final admission a
   * queued run passes just before it launches — so a run that was queued when
   * the hold began is dropped at launch with its work left unhandled. A run
   * already past admission is not stopped: right after taking the hold, the
   * holder must find {@link hasRunUnderway} false before relying on it. Holds
   * nest. If a hold refused an admission, the last release dispatches the
   * durable work that is waiting; otherwise it wakes nothing. Releasing twice
   * is a no-op.
   */
  holdRuns(actorId: string): () => void {
    const id = this.resolveThreadId(actorId);
    this.runHolds.set(id, (this.runHolds.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.runHolds.get(id) ?? 1) - 1;
      if (remaining > 0) {
        this.runHolds.set(id, remaining);
        return;
      }
      this.runHolds.delete(id);
      if (this.heldBackRuns.delete(id) && this.hasRunnableInbox(id)) {
        this.wake(id, "run hold release");
      }
    };
  }

  /**
   * Whether `actorId` has a run that is queued, running, or has passed its
   * final admission and is starting (#1379). Synchronous. Read right after
   * {@link holdRuns}, false means no run can start until the hold is released:
   * every later admission is refused, and the one already decided is counted.
   */
  hasRunUnderway(actorId: string): boolean {
    const id = this.resolveThreadId(actorId);
    const actor = this.runs.liveActor(id);
    return this.admittedRuns.has(id) || actor?.isRunning === true || actor?.isQueued === true;
  }

  /**
   * The durable-work half of the run admission predicate, shared by every
   * admission boundary: worker factory contexts and the host-wired root.
   */
  hasRunnableInbox(actorId: string): boolean {
    if (!this.inboxStore) return true;
    const actor = this.runs.liveActor(actorId);
    const watermark = actor?.getInterruptedWatermark?.();
    if (watermark) {
      const entries = this.inboxStore.list(actorId, { status: "unhandled" }).entries;
      return entries.some((entry) => entry.deliveredAt > watermark);
    }
    return this.inboxStore.countUnhandled(actorId) > 0;
  }

  /**
   * Requeue a reservation after its actor's model pool was explicitly
   * replaced. This is model-change recovery, not quota rebalancing: #672
   * leaves unclaimed work in the shared admission list until a compatible lane
   * claims it, so coordinator updates never cancel/re-pin active actors.
   */
  private requeueQueuedRunForModelChange(
    actor: MeshActor,
    modelConfig: readonly ProviderModelConfig[] | undefined
  ): boolean {
    if (this.allCandidatesHalted(modelConfig) || this.isShuttingDown()) {
      return actor.cancelQueuedRun?.() === true;
    }
    return actor.rescheduleQueuedRun?.() === true;
  }

  private factoryContext(record: ActorRecord): ActorFactoryContext {
    return {
      record,
      getRecord: () => this.actors.get(record.id),
      executionTarget: record.executionConfig?.executionTarget,
      mesh: this,
      lifecycle: this.lifecycleFor(record.id),
      gate: (fn, candidates, responsive) => this.gateRun(fn, candidates, responsive, record.id),
      beforeRun: () => {
        if (!this.prepareRun(record.id)) return false;
        return this.hasRunnableInbox(record.id);
      },
      admitRun: ({ responsive, preflight }) => {
        if (this.isShuttingDown()) {
          this.shutdownRefusedRuns.add(record.id);
          return false;
        }
        if (this.runHolds.has(record.id)) {
          this.heldBackRuns.add(record.id);
          return false;
        }
        const admitted =
          this.hasRunnableInbox(record.id) && (responsive || !this.isVoiceSessionActive(record.id));
        if (admitted && !preflight) this.admittedRuns.add(record.id);
        return admitted;
      },
      onRuntimeStateChanged: (state) => {
        // Any published transition ends the admitted window: the run is now
        // running, or it ended or was cancelled before starting.
        this.admittedRuns.delete(record.id);
        this.actorRuntimeStateChanged(record.id, state);
      },
      onQueuedRunCancelled: () => {
        this.admittedRuns.delete(record.id);
        this.clearSelection(record.id);
      },
    };
  }

  /** Record per-run token usage for accounting. */
  accountRun(actorId: string, result: RunResult, runId?: string): void {
    if (!result.tokenUsage) return;
    if (!runId) {
      throw new Error(`token accounting requires a runId for actor ${actorId}`);
    }
    const usage = result.tokenUsage;
    try {
      getDb()
        .prepare(
          `INSERT INTO run_token_records
            (id, run_id, provider, model, scraped_at, uncached_input, cache_read, output, reasoning, response)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          randomUUID(),
          runId,
          usage.provider,
          usage.model,
          usage.scrapedAt,
          usage.uncachedInput,
          usage.cacheRead,
          usage.output,
          usage.reasoning,
          usage.response
        );
    } catch (err) {
      this.log(
        `token accounting write failed for ${runId}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  /**
   * Who should hear that a scheduled message will never arrive: the sender if
   * it's genuinely live, else its nearest live ancestor.
   *
   * "Live" here is {@link isActiveActor}, narrower than `status === "active"`:
   * notifying an ancestor unwinding its own retire would post into an actor
   * that is about to be closed — the notification is accepted and then
   * destroyed, which looks identical to delivering it.
   *
   * The walk can't stop at the first parent for the same reason: when a whole
   * subtree goes down, that parent is usually mid-retire too.
   */
  private resolveDropNotifyTarget(fromId: string): string | null {
    if (this.isActiveActor(fromId)) return fromId;

    const seen = new Set<string>([fromId]);
    let next = this.actors.get(fromId)?.parentId;
    while (next && !seen.has(next)) {
      if (this.isActiveActor(next)) return next;
      seen.add(next);
      next = this.actors.get(next)?.parentId;
    }
    return null;
  }

  private notifyScheduledDeliveryDropped(toId: string, scheduled: ScheduledMessage): void {
    const notifyTarget = this.resolveDropNotifyTarget(scheduled.fromId);

    if (notifyTarget) {
      this.deliverMechanicalInboxNotice(
        notifyTarget,
        `[scheduled message dropped] recipient ${toId} retired before delivery: ${scheduled.body.slice(0, 800)}`,
        MESH_SYSTEM,
        {
          runId: toId,
          actorId: toId,
          originalFromId: scheduled.fromId,
          pendingMessageId: scheduled.id,
        },
        `${scheduled.id}:dropped`
      );
    }
  }

  private normalizeScheduledMessage(scheduled: ScheduledMessage): ScheduledMessage & {
    responsive: boolean;
  } {
    const fromId = this.resolveThreadId(scheduled.fromId);
    return {
      ...scheduled,
      fromId,
      toId: this.resolveThreadId(scheduled.toId),
      // Jobs written before #1104 have no stamp. Preserve the former human
      // treatment only for that historical shape; every new job is explicit.
      responsive: scheduled.responsive ?? this.principals?.getUser(fromId) !== undefined,
    };
  }

  deliverScheduledMessage(scheduled: ScheduledMessage): void {
    scheduled = this.normalizeScheduledMessage(scheduled);
    const { id: messageId, toId } = scheduled;
    // Heal the only cross-system crash window: the host job is installed
    // before acceptance history is committed so a failed DB transaction can
    // still be rolled back by cancelling the job. If the process dies between
    // those steps, the complete payload in `at` can recreate the stable-id chat
    // and sent-event rows before delivery. Normal callbacks simply hit the
    // repositories' INSERT-OR-IGNORE path.
    this.withTransaction(() => this.recordScheduledMessageSent(scheduled));
    const rec = this.actors.get(toId);
    if (!rec || rec.status !== "active") {
      this.log(`scheduled delivery ${messageId} for ${toId} dropped — recipient retired`);
      this.notifyScheduledDeliveryDropped(toId, scheduled);
      return;
    }

    // The endpoint may be retried by curl. Both the inbox entry and event use
    // the message's stable id, so repeated callbacks converge without a local
    // pending-message row.
    this.recordScheduledMessageReceived(scheduled);
    if (this.inboxStore) {
      this.inboxStore.append([
        {
          id: messageId,
          actorId: toId,
          source: `mesh:${scheduled.fromId}`,
          payload: {
            type: "mesh.scheduled_message",
            ...(scheduled.responsive ? { priority: "responsive" as const } : {}),
            ...(scheduled.responsiveReason ? { responsiveReason: scheduled.responsiveReason } : {}),
            messageId,
            fromId: scheduled.fromId,
            sessionId: scheduled.sessionId,
          },
        },
      ]);
      this.introduceMessageSender(toId, scheduled.fromId);
      this.wake(toId, "scheduled message");
      return;
    }

    const target = this.runs.liveActor(toId);
    if (!target) throw new Error(`scheduled delivery target ${toId} is not available`);
    target.requestRun(scheduled.responsive ? { priority: "responsive" } : {});
  }

  private pendingScheduledMessages(): ScheduledMessage[] {
    return (this.scheduledMessages?.listMessageDeliveries() ?? []).map((message) =>
      this.resolveScheduledMessage(message)
    );
  }

  private resolveScheduledMessage(message: ScheduledMessage): ScheduledMessage {
    return {
      ...message,
      fromId: this.resolveThreadId(message.fromId),
      toId: this.resolveThreadId(message.toId),
    };
  }

  /**
   * Scheduled messages visible to an actor, used by the MCP projection.
   *
   * The id leads: it is the only handle on a pending message, so an actor that
   * has to cancel one — because retirement refused until it did (#191) — can
   * name the exact message rather than describing it.
   */
  listPendingMessagesFor(actorId: string): Array<{
    messageId: string;
    recipient: string;
    sender: string;
    deliverAt: string;
    body: string;
  }> {
    actorId = this.resolveThreadId(actorId);
    return this.pendingScheduledMessages()
      .filter((message) => message.fromId === actorId || message.toId === actorId)
      .map((message) => ({
        messageId: message.id,
        recipient: message.toId,
        sender: message.fromId,
        deliverAt: message.deliverAt,
        body: message.body,
      }));
  }
}
