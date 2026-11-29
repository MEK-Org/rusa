import type { ActorOptions, PromptBuild, RunAbandon } from "../actor/actor.js";
import type { ActorRuntimeState } from "../actor/actor-mesh.js";
import type { ActorRecord } from "../actor/actor-record.js";
import type { ActorRunMode, RunNudge } from "../actor/trigger-runner.js";
import type { ActorLiveness } from "../actor/workspace-sweep.js";
import type { ChatAttachmentDataRef } from "../chat/types.js";
import type { RawProviderModelConfig } from "../providers/model-config.js";
import type { CodingProvider, McpServerSpec, RunResult } from "../providers/types.js";
import type { InboxPayload } from "../repositories/inbox-repository.js";

/** Existing follower gateway request-body bound, including the JSON envelope. */
export const FOLLOWER_HTTP_BODY_LIMIT_BYTES = 8 * 1024 * 1024;
/** Ordinary `/events` batches carry at most this many events. */
export const FOLLOWER_EVENT_BATCH_MAX_EVENTS = 100;

/**
 * Negotiated lossless transfer of one event too large for an ordinary batch
 * (#876). The leader advertises it on `/register`; a follower sends fragments
 * only to a leader that did. It is additive and does not change the protocol
 * version: ordinary `/events` is unchanged, and an unadvertising leader leaves
 * such an event parked on the follower.
 */
export interface EventTransferCapability {
  version: 1;
  /** Largest original serialized event the leader reassembles. */
  maxEventBytes: number;
  /** Largest raw fragment, before base64 and the request envelope. */
  maxFragmentBytes: number;
}
export const EVENT_TRANSFER_CAPABILITY: EventTransferCapability = {
  version: 1,
  maxEventBytes: 64 * 1024 * 1024,
  maxFragmentBytes: 1024 * 1024,
};

/**
 * Negotiated bounded execution (#1020). A follower that retains its runs'
 * prompts and output on its own disk offers it on `/register`; the leader
 * echoes it only if it understands it. Only then does the follower bind runs
 * to itself (`runStart.material`), send `runPromptRef` instead of a prompt and
 * a bounded `complete`, and answer `materialRead`. It is additive and does
 * not change the protocol version: either side without it keeps sending and
 * receiving full text.
 */
export interface BoundedExecutionCapability {
  version: 1;
}
export const BOUNDED_EXECUTION_CAPABILITY: BoundedExecutionCapability = { version: 1 };

/**
 * Negotiated workspace sweep (#1338). A follower that sweeps retired actors'
 * working and provider-scratch directories offers it on `/register`; the
 * leader echoes it only if it understands it, and only then sends
 * `workspaceSweep` commands. Additive and does not change the protocol
 * version: a follower without it receives no `workspaceSweep` command.
 */
export interface WorkspaceSweepCapability {
  version: 1;
}
export const WORKSPACE_SWEEP_CAPABILITY: WorkspaceSweepCapability = { version: 1 };

/**
 * Negotiated Chat attachment uploads (#795). A follower offers this on
 * `/register`; the leader sends the new `fileOp` variant only when that offer
 * is present. Older v9 followers keep their existing download support and
 * never receive an upload operation.
 */
export interface ChatAttachmentUploadCapability {
  version: 1;
}
export const CHAT_ATTACHMENT_UPLOAD_CAPABILITY: ChatAttachmentUploadCapability = { version: 1 };

/**
 * Negotiated leader→follower command acknowledgements (#1371). A follower offers
 * `{ version: 1 }` on `/register`; the leader echoes `{ version: 1, streamId }`
 * scoped to the current in-memory `RemoteInstance`. When negotiated, the leader
 * numbers commands with a monotonic `seq` and retains them across `/poll`
 * flushes until the follower echoes `commandStreamId` and `ackSeq` on a later
 * `/poll`. `ackSeq` is a transport acknowledgement meaning every command up to
 * `ackSeq` reached the follower's dispatcher exactly once (it does not report
 * command success or failure; outcomes travel on the events channel). Additive
 * and does not change the protocol version.
 */
export interface CommandAckCapability {
  version: 1;
}
export interface CommandAckNegotiated {
  version: 1;
  /** Random identifier for the leader's current in-memory command stream. */
  streamId: string;
}
export const COMMAND_ACK_CAPABILITY: CommandAckCapability = { version: 1 };

export interface FollowerWorkspaceSweepCommand {
  type: "workspaceSweep";
  actors: ActorLiveness[];
}

/**
 * Draft #1020: installed actors use this instance's ordinary coordinator.
 * Version 2 adds durable inter-instance inbox acknowledgement. Version 3
 * hands the actor record itself to the follower: `install` carries pointers for
 * the record's parent and handle targets, and the leader keeps a pointer. An
 * older peer stays on the legacy path rather than receiving commands it cannot
 * settle.
 */
export const INSTANCE_EXECUTION_CAPABILITY = { version: 3 } as const;

/** An actor the installed record links to, and the instance that hosts it. */
export interface InstanceActorPointer {
  id: string;
  instance: string;
  /** Display copy only, cached like a message body; never authority. */
  title?: string;
}
export interface QuotaObservation {
  provider: string;
  model?: string;
  observedAt: string;
  intervalMs: number;
}
export interface InstanceEntityRef {
  instance: string;
  kind: "message" | "run";
  id: string;
}
/** Serializable inbox notification; entity content is fetched explicitly. */
export interface InstanceInboxEvent {
  id: string;
  actorId: string;
  source: string;
  deliveredAt: string;
  payload: InboxPayload;
}

/** One fragment of an event transfer, posted to `/events/transfer`. */
export interface EventTransferFragment {
  transferId: string;
  eventId: string;
  /** Byte length of the original UTF-8 serialized event. */
  totalBytes: number;
  /** SHA-256 hex of the original serialized event. */
  digest: string;
  index: number;
  offset: number;
  /** Base64 of the raw fragment bytes. */
  data: string;
  /** SHA-256 hex of the raw fragment bytes. */
  fragmentDigest: string;
}

/**
 * The leader's answer to a fragment. `fragment` retains bytes but has not
 * delivered the event; only `complete` does. `restart` asks for fragment zero of
 * the same event; `busy` is retryable backpressure; `refused` will not change
 * until capability, configuration or an operator does.
 */
export type EventTransferReply =
  | { status: "fragment"; receivedBytes: number }
  | { status: "complete" }
  | { status: "restart"; reason: string }
  | { status: "busy"; reason: string }
  | { status: "refused"; reason: string; maxEventBytes?: number };

/**
 * The event a follower's queue holds parked at its head (#880): identities and
 * sizes only, never content. The follower reports it, or `null` when nothing
 * is parked, on each `/poll`; the leader lists the latest report in follower
 * status. It is additive and does not change the protocol version: a leader
 * built before it ignores the field, and a follower built before it omits it.
 */
export interface FollowerParkedEvent {
  reason: string;
  eventId: string;
  eventType: string;
  /** Byte length of the original serialized event. */
  bytes: number;
  /** ISO time the head parked for this reason; kept while it stays parked. */
  since: string;
}

// Commands/events multiplexed by actor ID over the authenticated instance connection.
//
// Compatibility rule (#719): the leader deploys first and must keep followers on the
// previous protocol fully working until the reconciler updates them. So every bump
// to N keeps N−1 working (the leader adapts to any v(N−1) shape it changed, and never
// sends a v(N−1) follower a command it cannot parse) and drops N−2. When you bump
// this, delete the adapters that only served the version now falling out of range.
//
// #725 added optional fields without a bump: the leader numbers each pool it sends
// (`init`, `modelConfig`) and the follower echoes that number on `admit`. A follower
// built before #725 (v7 or v8) omits it, and the leader falls back to its own view
// of the queued report. Pre- and post-#725 v8 followers share a version, so the
// fallback lives until v8 leaves the window, not at the next bump. It is tagged
// `pre-echo adapter (#725): remove once OLDEST_FOLLOWER_PROTOCOL_VERSION > 8`.
//
// v9 (#1013) adds the `fileOp` command and its `fileOpResult` event. The leader
// sends `fileOp` only to a v9 follower; a v8 follower's actors keep the
// file-tool refusal. #795 adds its upload variant behind
// `CHAT_ATTACHMENT_UPLOAD_CAPABILITY`, so it does not change that window.
export const INSTANCE_PROTOCOL_VERSION = 9;
/** Oldest follower protocol the leader still admits; see the rule above. */
export const OLDEST_FOLLOWER_PROTOCOL_VERSION = INSTANCE_PROTOCOL_VERSION - 1;
export const COORDINATOR_RECONNECTED_ERROR = "Coordinator reconnected";
export const COORDINATOR_RECONNECTED_WITHOUT_ADMISSION_ERROR =
  "Coordinator reconnected without the queued admission";
/** The leader replaced a queued actor's pool; re-run the same admission against it. */
export const COORDINATOR_MODEL_CONFIG_CHANGED_ERROR = "Coordinator model configuration changed";
/** An operator interrupt or a provider halt cancelled the queued admission before it started. */
export const COORDINATOR_ADMISSION_CANCELLED_ERROR = "Coordinator cancelled the queued admission";
export interface Bootstrap {
  id: string;
  cwd: string;
  sessionId?: string;
  /** The actor's declared candidate pool. */
  modelConfig?: RawProviderModelConfig[];
  /** The leader's generation for `modelConfig`, echoed on `admit` (#725). */
  modelConfigGeneration?: number;
  providerOptions?: Record<string, unknown>;
  mcpServers?: McpServerSpec[];
  actorOptions?: Pick<ActorOptions, "sandbox" | "addDirs" | "timeoutMs" | "debounceMs">;
  /** True when reconnecting to an existing actor runtime (avoids duplicate host error). */
  reconnect?: boolean;
  /**
   * True when the leader kept an unstarted admission for this actor across the
   * transport loss. The follower answers by re-announcing that one pending
   * request; every other pending call is still rejected on reconnect.
   */
  resumeAdmission?: boolean;
}

export interface RunSnapshot {
  record: ActorRecord;
  prompt: string;
  promptBuild?: PromptBuild;
  mcpServers?: McpServerSpec[];
  /** Capability state read by the leader at this run's provider admission. */
  computerUse?: boolean;
  /** The candidate the leader's pacing gate reserved for this run. */
  selected?: RawProviderModelConfig;
  /**
   * True when the leader admitted this run at responsive priority. A promotion
   * decided on the leader is only reliably visible to the follower here; the
   * responsive wake behind it can lose the race with this reply on the wire.
   */
  responsive?: boolean;
}

export interface ProviderBridge {
  sendMessage(to: string, body: string): Promise<unknown>;
}

export type ProviderFactory = (
  bridge: ProviderBridge,
  options: Record<string, unknown>,
  /** The leader-admitted tuple that this adapter must execute. */
  selected?: RawProviderModelConfig
) => CodingProvider;

export type Request =
  | { op: "beforeRun"; mode: ActorRunMode }
  | { op: "prepareMount" }
  | { op: "complete"; result: RunResult }
  | {
      op: "admit";
      candidates: RawProviderModelConfig[];
      responsive: boolean;
      /** The final admission check must distinguish ordinary work from session work. */
      mode: ActorRunMode;
      /**
       * True when this is the follower re-announcing an admission the leader
       * retained, under the request id the leader's gate still answers on.
       */
      resume?: boolean;
      /**
       * The pool generation `candidates` were quoted under, as last numbered by
       * the leader. Absent from a follower built before #725.
       */
      modelConfigGeneration?: number;
    }
  | { op: "sendMessage"; to: string; body: string }
  /**
   * The provider tuple the follower actually instantiated, after its own config
   * filled anything the admitted tuple omitted. A request rather than an event:
   * the follower waits for the reply before invoking the provider.
   */
  | { op: "providerAttempt"; attempt: RawProviderModelConfig };

/**
 * A provider file operation a follower runs for one of its own actors. The
 * leader has already authorized it; the follower uses its own credentials and
 * keeps file bytes on its own host (#1013, #795).
 */
export type FollowerFileOperation =
  | {
      kind: "chatAttachmentDownload";
      resourceName: string;
      destinationPath: string;
      /** The leader's byte limit for this actor; the follower also applies its own. */
      maxBytes: number;
    }
  | { kind: "driveFileDownload"; fileId: string; destinationPath: string }
  | {
      kind: "chatAttachmentUpload";
      spaceName: string;
      filePath: string;
      filename: string;
      mimeType: string;
      /** The leader's byte limit for this actor; the follower also applies its own. */
      maxBytes: number;
    };

export interface FollowerFileDownloadResult {
  /** Absolute path on the follower. */
  path: string;
  bytes: number;
  sha256: string;
  name?: string;
  contentType?: string;
}

/** An upload runs entirely on the follower; only Chat's opaque reference returns to the leader. */
export interface FollowerChatAttachmentUploadResult {
  attachmentDataRef: ChatAttachmentDataRef;
}

export type FollowerFileOperationResult =
  | FollowerFileDownloadResult
  | FollowerChatAttachmentUploadResult;

export type LeaderCommand =
  | { type: "install"; record: ActorRecord; pointers: InstanceActorPointer[] }
  | { type: "inbox"; entries: InstanceInboxEvent[] }
  /** Sender-side delivery settlement; actor handling remains independent. */
  | { type: "inboxDeliveryAcknowledged"; entryId: string }
  | { type: "quota"; observations: QuotaObservation[] }
  | { type: "executionRead" }
  | { type: "entityRead"; requestId: string; requesterId: string; ref: InstanceEntityRef }
  | { type: "init"; bootstrap: Bootstrap }
  /** Replace the follower Actor's next-run pool without resetting its runtime. */
  | {
      type: "modelConfig";
      modelConfig: RawProviderModelConfig[];
      /** The leader's number for this pool, echoed on `admit`; absent before #725. */
      generation?: number;
    }
  | { type: "wake"; nudge?: RunNudge }
  /** Ask the follower to replace its current opportunity with responsive work. */
  | { type: "preempt"; requestId: number }
  /** Operator interrupt of the run the follower is executing. */
  | { type: "interrupt"; by: string }
  /**
   * The leader is cancelling this actor's unstarted admission. Sent before the
   * admission's error reply, so the follower's Actor keeps the opportunity for
   * `resumeCancelled` when retain is true, or drops it when retain is false.
   */
  | { type: "cancelQueued"; retain?: boolean }
  /** Replay a cancelled queued opportunity; `nudge` covers a follower that kept none. */
  | { type: "resumeCancelled"; nudge: RunNudge }
  | { type: "unkillable" }
  | { type: "stop" }
  | { type: "reply"; requestId: number; value?: unknown; error?: string }
  /** v9 downloads and negotiated Chat uploads; answered by `fileOpResult`. */
  | { type: "fileOp"; requestId: string; operation: FollowerFileOperation }
  /**
   * Bounded execution: read one retained original of this actor's run on this
   * host; answered by `materialReadResult`. Without `attempt` a prompt read
   * returns the latest attempt.
   */
  | {
      type: "materialRead";
      requestId: string;
      runId: string;
      kind: "prompt" | "output";
      attempt?: number;
    };

/** A follower's answer to `materialRead`; `content` is the original's bytes in base64. */
export type MaterialReadReply =
  | { status: "ok"; attempt?: number; bytes: number; sha256: string; content: string }
  | { status: "missing"; attempt?: number }
  | { status: "tooLarge"; attempt?: number; bytes: number; sha256: string }
  | { status: "integrity" }
  | { status: "error"; error: string };

export type ActorEvent =
  | { type: "inboxEvent"; fromId: string; entry: InstanceInboxEvent }
  /** Receiver emitted only after its local inbox row committed. */
  | { type: "inboxAcknowledged"; entryId: string }
  | { type: "entityReadResult"; requestId: string; value?: unknown; error?: string }
  | { type: "executionSnapshot"; observedAt: string; state: ActorRuntimeState }
  | { type: "ready"; pid: number }
  /** The follower's observed outcome of a leader preemption request. */
  | {
      type: "preempted";
      requestId: number;
      preempted: boolean;
      phase?: "running" | "queued" | "winding_down";
    }
  | { type: "request"; requestId: number; request: Request }
  | { type: "release"; requestId: number }
  /** Wire state; "winding_down" is retained for v7/v8 follower compatibility until OLDEST_FOLLOWER_PROTOCOL_VERSION > 8. */
  | { type: "state"; state: ActorRuntimeState | "winding_down"; yielded?: boolean }
  | { type: "session"; sessionId: string }
  | { type: "queued"; responsive: boolean; mode: ActorRunMode; runId?: string }
  | { type: "error"; error: string }
  | { type: "result"; result: RunResult }
  | {
      type: "runStart";
      responsive: boolean;
      injectRecord?: PromptBuild["injectRecord"];
      /** The candidate this run actually launched on, for leader-side accounting. */
      selected: RawProviderModelConfig;
      runId?: string;
      /**
       * Bounded execution: this run's prompts and output are retained on the
       * sending host, which is where the leader reads them from.
       */
      material?: BoundedExecutionCapability;
    }
  /**
   * The full prompt. On a run bound to its host, `attempt` is the prompt's
   * retention key and the event is the fallback when the host could not retain it.
   */
  | { type: "runPrompt"; runId: string; prompt: string; attempt?: number }
  /** Bounded execution: the prompt is retained on the host under this attempt. */
  | { type: "runPromptRef"; runId: string; attempt: number; bytes: number; sha256: string }
  | { type: "firstChunk" }
  | { type: "abandoned"; abandon: RunAbandon }
  | { type: "coalesced"; count: number; ageMs: number }
  | { type: "log"; chunk: string }
  | { type: "fatal"; error: string }
  /** v9 downloads and negotiated Chat uploads: exactly one of result or error. */
  | {
      type: "fileOpResult";
      requestId: string;
      result?: FollowerFileOperationResult;
      error?: string;
    }
  /** Bounded execution: the answer to `materialRead`. */
  | { type: "materialReadResult"; requestId: string; result: MaterialReadReply };

export type FollowerUpdateStatusPhase =
  | "pending"
  | "fetching"
  | "building"
  | "draining"
  | "restarting"
  | "failed"
  | "already_current";

export type FollowerUpdateStep = "pull" | "install" | "build" | "drain";

export interface FollowerUpdateStatus {
  updateId: string;
  status: FollowerUpdateStatusPhase;
  step?: FollowerUpdateStep;
  error?: string;
  oldSha?: string;
  newSha?: string;
  rollbackFailed?: boolean;
  timestamp: string;
}

export interface FollowerUpdateCommand {
  type: "update";
  updateId: string;
  targetSha?: string;
  branch?: string;
}

export interface FollowerUpdateStatusEvent {
  type: "update_status";
  updateId: string;
  status: FollowerUpdateStatusPhase;
  step?: FollowerUpdateStep;
  error?: string;
  oldSha?: string;
  newSha?: string;
  rollbackFailed?: boolean;
}
