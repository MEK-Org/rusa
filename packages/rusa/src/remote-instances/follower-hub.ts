import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  request as proxyRequest,
  type ServerResponse,
} from "node:http";
import type { ActorRecord } from "../actor/actor-record.js";
import type { ActorLiveness } from "../actor/workspace-sweep.js";
import type { MeshChat } from "../db/repositories/mesh-chat-repository.js";
import { MCP_HEADERS_TIMEOUT_MS, MCP_KEEP_ALIVE_TIMEOUT_MS } from "../mcp/http-server.js";
import { type Logger, nullLogger } from "../observability/logger.js";
import type { McpServerSpec } from "../providers/types.js";
import type { InboxRepository } from "../repositories/inbox-repository.js";
import type { ActorChannel } from "./actor-channel.js";
import { EventTransferReceiver, type EventTransferStep } from "./follower-event-transfer.js";
import {
  FollowerUpdateReconciler,
  type ReconciliationStatus,
} from "./follower-update-reconciler.js";
import type { FollowerUpdateTriggerStore } from "./follower-update-trigger-store.js";
import { isFullCommitSha, isSafeFollowerBranch } from "./follower-update-validation.js";
import type {
  ActorEvent,
  FollowerFileOperation,
  FollowerFileOperationResult,
  FollowerParkedEvent,
  FollowerUpdateCommand,
  FollowerUpdateStatus,
  FollowerUpdateStatusEvent,
  FollowerWorkspaceSweepCommand,
  InstanceEntityRef,
  LeaderCommand,
  QuotaObservation,
} from "./protocol.js";
import {
  BOUNDED_EXECUTION_CAPABILITY,
  FOLLOWER_HTTP_BODY_LIMIT_BYTES,
  INSTANCE_EXECUTION_CAPABILITY,
  INSTANCE_PROTOCOL_VERSION,
  OLDEST_FOLLOWER_PROTOCOL_VERSION,
  WORKSPACE_SWEEP_CAPABILITY,
} from "./protocol.js";
import {
  FollowerDedupeTracker,
  type MaterialReadRequest,
  MaterialReadUnavailableError,
  RemoteInstance,
} from "./remote-instance.js";
import type { RunMaterialRead } from "./run-material.js";
import { isSafeFollowerBind } from "./safe-bind.js";

/** Whether a `/register` body offers the bounded execution this leader speaks (#1020). */
function offersBoundedExecution(body: Record<string, unknown>): boolean {
  const offer = body.boundedExecution as { version?: unknown } | null | undefined;
  return typeof offer === "object" && offer !== null && offer.version === 1;
}

/** Whether a `/register` body offers the workspace sweep this leader speaks (#1338). */
function offersWorkspaceSweep(body: Record<string, unknown>): boolean {
  const offer = body.workspaceSweep as { version?: unknown } | null | undefined;
  return typeof offer === "object" && offer !== null && offer.version === 1;
}

/** Whether a `/register` body offers negotiated Chat attachment uploads (#795). */
function offersChatAttachmentUpload(body: Record<string, unknown>): boolean {
  const offer = body.chatAttachmentUpload as { version?: unknown } | null | undefined;
  return typeof offer === "object" && offer !== null && offer.version === 1;
}

/** Whether a `/register` body offers leader→follower command acknowledgements (#1371). */
function offersCommandAck(body: Record<string, unknown>): boolean {
  const offer = body.commandAck as { version?: unknown } | null | undefined;
  return typeof offer === "object" && offer !== null && offer.version === 1;
}

export interface FollowerInfo {
  id: string;
  platform: string;
  pid: number;
  actors: string[];
  lastSeen: string;
  commitSha?: string;
  protocolVersion?: number;
  updateStatus?: FollowerUpdateStatus;
  /** The follower's parked queue head, `null` when none; absent if it has not reported (#880). */
  parkedEvent?: FollowerParkedEvent | null;
}

export interface FollowerActorCommand {
  actorId: string;
  message: LeaderCommand;
}

export type FollowerCommand = (
  | FollowerActorCommand
  | FollowerUpdateCommand
  | FollowerWorkspaceSweepCommand
) & {
  /** Per-stream monotonic sequence number when `commandAck` is negotiated (#1371). */
  seq?: number;
};

export interface FollowerEvent {
  eventId: string;
  actorId: string;
  message:
    | ActorEvent
    | { type: "exit"; code: number | null; signal: NodeJS.Signals | null }
    | FollowerUpdateStatusEvent;
}

export interface FollowerHubOptions {
  instanceExecution?: {
    instanceId: string;
    actor: (id: string) => ActorRecord | undefined;
    /** The instance an actor was handed to, from its pointer row; undefined when local. */
    host: (id: string) => string | undefined;
    inbox: InboxRepository;
    message: (id: string) => MeshChat | null;
    quota: (followerId: string) => QuotaObservation[];
  };
  logger?: Logger;
  triggerStore?: FollowerUpdateTriggerStore;
  /** Replaces the default event-transfer receiver and its limits; for tests. */
  eventTransfers?: EventTransferReceiver;
  /**
   * Follower instance IDs allowed to enroll; any other ID is refused even with
   * a valid enrollment token. `rusa start` always passes the leader's `peers`
   * follower entries (#1024); omitting it leaves enrollment token-only, which
   * only harnesses and tests do.
   */
  allowedFollowerIds?: Iterable<string>;
}

function isFollowerEvent(event: unknown): event is FollowerEvent {
  const candidate = event as FollowerEvent | null;
  return (
    !!candidate &&
    typeof candidate.eventId === "string" &&
    !!candidate.eventId.trim() &&
    typeof candidate.actorId === "string" &&
    !!candidate.message &&
    typeof candidate.message.type === "string"
  );
}

const PARKED_CODE = /^[a-z0-9_]{1,64}$/;
const PARKED_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

/**
 * Rebuilds a reported parked head from its known fields, so nothing else a
 * follower sends reaches status. A malformed report reads as not reported.
 */
function parseParkedEvent(value: unknown): FollowerParkedEvent | null | undefined {
  if (value === null) return null;
  const candidate = value as Partial<Record<keyof FollowerParkedEvent, unknown>> | undefined;
  if (typeof candidate !== "object") return undefined;
  const { reason, eventId, eventType, bytes, since } = candidate;
  const parkedAt = typeof since === "string" ? Date.parse(since) : Number.NaN;
  if (
    typeof reason !== "string" ||
    !PARKED_CODE.test(reason) ||
    typeof eventId !== "string" ||
    !PARKED_ID.test(eventId) ||
    typeof eventType !== "string" ||
    !PARKED_ID.test(eventType) ||
    !Number.isSafeInteger(bytes) ||
    (bytes as number) < 0 ||
    !Number.isFinite(parkedAt)
  ) {
    return undefined;
  }
  return {
    reason,
    eventId,
    eventType,
    bytes: bytes as number,
    since: new Date(parkedAt).toISOString(),
  };
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > FOLLOWER_HTTP_BODY_LIMIT_BYTES) throw new Error("Request too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}
function reply(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}

/** One authoritative leader, persistent followers, multiple actor hosts per follower.
 * HTTP is restricted to a tailnet/loopback bind. Tailscale supplies link encryption.
 * Control requests use an enrollment secret; MCP URLs are per-actor capabilities.
 */
export class FollowerHub {
  readonly leaderToken = randomBytes(16).toString("hex");
  private static readonly MAX_TRACKED_FOLLOWERS = 128;
  private static readonly STALE_AFTER_MS = 45_000;
  private readonly log: Logger;
  private readonly dedupeTrackers = new Map<string, FollowerDedupeTracker>();
  private readonly eventTransfers: EventTransferReceiver;
  private transferReads = 0;
  /** Followers for which the current lapsed-contact interval has been reported. */
  private readonly staleFollowerIds = new Set<string>();
  /** Generations that a confirmed replacement made permanently stale. */
  private readonly supersededGenerations = new Map<string, Set<string>>();
  private followers = new Map<string, RemoteInstance>();
  private routes = new Map<string, { followerId: string; actorId: string; target: string }>();
  private onRegisterListeners: ((follower: RemoteInstance) => void)[] = [];
  private onActorExitListeners: ((follower: RemoteInstance, actorId: string) => void)[] = [];
  private onUpdateStatusListeners: ((followerId: string, status: FollowerUpdateStatus) => void)[] =
    [];
  private onPlacementReleasedListeners: ((followerId: string) => void)[] = [];
  readonly triggerStore?: FollowerUpdateTriggerStore;
  readonly reconciler?: FollowerUpdateReconciler;
  private sweep = setInterval(() => this.sweepFollowers(), 5000);
  private sweepFollowers(): void {
    const now = Date.now();
    // Contact age is advisory. It gates new dispatch but does not prove that a
    // follower process or any in-flight provider run has ended.
    for (const follower of this.followers.values()) {
      if (
        now - follower.seen > FollowerHub.STALE_AFTER_MS &&
        !this.staleFollowerIds.has(follower.id)
      ) {
        this.staleFollowerIds.add(follower.id);
        this.log.warn("follower_contact_stale", {
          followerId: follower.id,
          lastSeen: new Date(follower.seen).toISOString(),
        });
      }
    }
    for (const followerId of this.eventTransfers.sweep()) {
      this.log.warn("follower_event_transfer_expired", { followerId });
    }
    for (const [id, tracker] of this.dedupeTrackers) {
      if (!this.followers.has(id) && now - tracker.lastSeen > 3600_000) {
        this.dedupeTrackers.delete(id);
      }
    }
  }
  private server = createServer((req, res) => {
    void this.handle(req, res).catch((error) => {
      if (!res.headersSent) reply(res, 400, { error: String(error) });
      else res.destroy();
    });
  });
  private origin = "";
  private readonly allowedFollowerIds?: ReadonlySet<string>;
  constructor(
    private readonly token: string,
    private readonly opts?: FollowerHubOptions
  ) {
    if (token.length < 32) throw new Error("Follower token must be at least 32 characters");
    // Keep follower-hub connections alive matching MCP HTTP timeouts (MEK-Org/rusa#1194, #294).
    this.server.keepAliveTimeout = MCP_KEEP_ALIVE_TIMEOUT_MS;
    this.server.headersTimeout = MCP_HEADERS_TIMEOUT_MS;
    this.log = (opts?.logger ?? nullLogger).child({ component: "follower-gateway" });
    this.sweep.unref();
    this.eventTransfers = opts?.eventTransfers ?? new EventTransferReceiver();
    this.triggerStore = opts?.triggerStore;
    if (opts?.allowedFollowerIds) this.allowedFollowerIds = new Set(opts.allowedFollowerIds);
    if (this.triggerStore) {
      this.reconciler = new FollowerUpdateReconciler(this.triggerStore, this, {
        logger: this.log,
      });
    }
  }

  ownsExecution(followerId: string): boolean {
    return this.followers.get(followerId)?.ownsExecution === true;
  }

  async readMessage(requesterId: string, ref: InstanceEntityRef): Promise<MeshChat> {
    const local = this.opts?.instanceExecution;
    if (!local || ref.kind !== "message") throw new Error("Message entity reads unsupported");
    const message =
      ref.instance === local.instanceId
        ? local.message(ref.id)
        : ((await this.followers.get(ref.instance)?.entityRead(requesterId, ref)) as
            | MeshChat
            | undefined);
    if (
      !message ||
      message.id !== ref.id ||
      (message.senderId !== requesterId && message.recipientId !== requesterId)
    )
      throw new Error("Message absent, unavailable or not visible");
    return message;
  }

  onRegister(callback: (follower: RemoteInstance) => void): () => void {
    this.onRegisterListeners.push(callback);
    return () => {
      const idx = this.onRegisterListeners.indexOf(callback);
      if (idx >= 0) this.onRegisterListeners.splice(idx, 1);
    };
  }

  onActorExit(callback: (follower: RemoteInstance, actorId: string) => void): () => void {
    this.onActorExitListeners.push(callback);
    return () => {
      const idx = this.onActorExitListeners.indexOf(callback);
      if (idx >= 0) this.onActorExitListeners.splice(idx, 1);
    };
  }

  /**
   * Called with a follower whose update hold ({@link isPlacementHeld}) has just
   * lifted, so the runs it refused can be asked for again.
   */
  onPlacementReleased(callback: (followerId: string) => void): () => void {
    this.onPlacementReleasedListeners.push(callback);
    return () => {
      const idx = this.onPlacementReleasedListeners.indexOf(callback);
      if (idx >= 0) this.onPlacementReleasedListeners.splice(idx, 1);
    };
  }

  /**
   * Whether a new run on this follower must wait for its own update (#1272):
   * an update it is running now, or the trigger's update the reconciler holds
   * it for. Placement itself is never refused for this; only run admission
   * consults it, and {@link onPlacementReleased} fires when it lifts.
   */
  isPlacementHeld(followerId: string): boolean {
    const follower = this.followers.get(followerId);
    if (!follower) return false;
    if (follower.isUpdateInProgress()) return true;
    return this.reconciler?.holdsPlacement(follower) ?? false;
  }

  private releaseIfLifted(followerIds: readonly string[]): void {
    for (const followerId of followerIds) {
      if (this.isPlacementHeld(followerId)) continue;
      this.log.info("follower_placement_released", { followerId });
      for (const listener of this.onPlacementReleasedListeners) {
        try {
          listener(followerId);
        } catch (err) {
          this.log.warn("follower_placement_listener_error", { followerId, err });
        }
      }
    }
  }

  private heldFollowerIds(): string[] {
    return [...this.followers.keys()].filter((id) => this.isPlacementHeld(id));
  }

  onUpdateStatus(callback: (followerId: string, status: FollowerUpdateStatus) => void): () => void {
    this.onUpdateStatusListeners.push(callback);
    return () => {
      const idx = this.onUpdateStatusListeners.indexOf(callback);
      if (idx >= 0) this.onUpdateStatusListeners.splice(idx, 1);
    };
  }

  /** Single source for reconciliation state; the reconciler owns the shape. */
  getReconciliationStatus(): ReconciliationStatus {
    return (
      this.reconciler?.getStatus() ?? {
        state: "none",
        activeTrigger: null,
        allConnectedCurrent: false,
        armed: false,
      }
    );
  }

  /** Permit automatic reconciliation; the leader calls this once boot has completed. */
  armReconciliation(): void {
    // Arming ends the boot window: release every follower it was holding that
    // is not now the one with the pending automatic attempt.
    const held = this.heldFollowerIds();
    this.reconciler?.arm();
    this.releaseIfLifted(held);
  }
  async listen(host: string, port: number): Promise<string> {
    // Never accidentally expose the follower gateway on every public interface.
    if (!isSafeFollowerBind(host)) {
      throw new Error("Bind the follower gateway to loopback or a Tailscale IPv4 address");
    }
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, host, () => {
        this.server.off("error", reject);
        resolve();
      });
    });
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("No gateway address");
    this.origin = `http://${host}:${address.port}`;
    return this.origin;
  }
  list(): FollowerInfo[] {
    return [...this.followers.values()].map((f) => ({
      id: f.id,
      platform: f.platform,
      pid: f.pid,
      actors: [...f.hosts.keys()],
      lastSeen: new Date(f.seen).toISOString(),
      commitSha: f.commitSha,
      protocolVersion: f.protocolVersion,
      updateStatus: f.updateStatus,
      parkedEvent: f.parkedEvent,
    }));
  }
  updateFollower(
    followerId: string,
    options?: { targetSha?: string; branch?: string }
  ): FollowerUpdateStatus {
    const follower = this.followers.get(followerId);
    if (!follower) throw new Error(`Follower ${followerId} is not connected`);
    follower.assertDispatchable();
    if (follower.isUpdateInProgress()) {
      throw new Error(`Follower ${followerId} already has an update in progress`);
    }
    if (options?.targetSha !== undefined && !isFullCommitSha(options.targetSha)) {
      throw new Error("Invalid target SHA");
    }
    if (options?.branch !== undefined && !isSafeFollowerBranch(options.branch)) {
      throw new Error("Invalid update branch");
    }
    const updateId = randomBytes(16).toString("hex");
    const status: FollowerUpdateStatus = {
      updateId,
      status: "pending",
      newSha: options?.targetSha,
      timestamp: new Date().toISOString(),
    };
    follower.setUpdateStatus(status);
    follower.enqueueUpdate({
      type: "update",
      updateId,
      targetSha: options?.targetSha,
      branch: options?.branch,
    });
    this.log.info("follower_update_triggered", {
      followerId,
      updateId,
      targetSha: options?.targetSha,
      branch: options?.branch,
    });
    for (const listener of this.onUpdateStatusListeners) {
      try {
        listener(followerId, status);
      } catch (err) {
        this.log.warn("follower_update_status_listener_error", { followerId, err });
      }
    }
    return status;
  }
  updateAllFollowers(options?: { targetSha?: string; branch?: string }): FollowerUpdateStatus[] {
    const statuses: FollowerUpdateStatus[] = [];
    for (const followerId of this.followers.keys()) {
      try {
        statuses.push(this.updateFollower(followerId, options));
      } catch (err) {
        this.log.warn("follower_update_all_partial_failure", { followerId, err });
      }
    }
    return statuses;
  }
  getFollowerUpdateStatus(followerId: string): FollowerUpdateStatus | undefined {
    return this.followers.get(followerId)?.updateStatus;
  }
  createHost(followerId: string, actorId: string): ActorChannel {
    const follower = this.followers.get(followerId);
    if (!follower) throw new Error(`Follower ${followerId} is not connected`);
    follower.assertDispatchable();
    const host = follower.createHost(actorId);
    host.once("exit", () => {
      for (const [key, route] of this.routes)
        if (route.actorId === actorId) this.routes.delete(key);
    });
    return host;
  }
  /** Reattach a persisted leader actor to the same follower process generation. */
  rebindHost(followerId: string, actorId: string): ActorChannel {
    const follower = this.followers.get(followerId);
    if (!follower) throw new Error(`Follower ${followerId} is not connected`);
    const host = follower.rebindHost(actorId);
    host.once("exit", () => {
      for (const [key, route] of this.routes)
        if (route.actorId === actorId) this.routes.delete(key);
    });
    return host;
  }
  /**
   * Has the follower hosting an actor run one provider file operation for it.
   * Undefined when that follower does not support the requested operation.
   */
  fileOp(
    followerId: string,
    actorId: string,
    operation: FollowerFileOperation
  ): Promise<FollowerFileOperationResult> | undefined {
    const follower = this.followers.get(followerId);
    if (!follower) {
      return Promise.reject(new Error(`Follower ${followerId} is not connected`));
    }
    return follower.fileOp(actorId, operation);
  }
  /** Read one retained original from the follower that executed the run (#1020). */
  materialRead(
    followerId: string,
    actorId: string,
    request: MaterialReadRequest
  ): Promise<RunMaterialRead | { status: "error"; error: string }> {
    const follower = this.followers.get(followerId);
    if (!follower) {
      return Promise.reject(
        new MaterialReadUnavailableError("offline", `Follower ${followerId} is not connected`)
      );
    }
    return follower.materialRead(actorId, request);
  }
  stopActor(followerId: string, actorId: string): void {
    const follower = this.followers.get(followerId);
    if (!follower) return;
    follower.stopActor(actorId);
    for (const [key, route] of this.routes) {
      if (route.actorId === actorId) this.routes.delete(key);
    }
  }

  /** Whether the connected follower still has an active host channel for this actor. */
  hasActorHost(followerId: string, actorId: string): boolean {
    return this.followers.get(followerId)?.hosts.has(actorId) ?? false;
  }

  /** Ask a capable connected follower to sweep retired actors' workspaces (#1338). */
  sweepWorkspaces(followerId: string, actors: readonly ActorLiveness[]): boolean {
    const follower = this.followers.get(followerId);
    if (!follower) return false;
    return follower.sweepWorkspaces(actors);
  }
  /**
   * The actor's whole capability set, as a set of bearer URLs.
   *
   * This is a reconciliation, not an accumulation: a spec still present keeps
   * its URL, and a spec that has left the snapshot loses its route here — while
   * the actor is still running. Revoking only at `exit` would leave a follower
   * that cached the old URL able to reach a capability the leader has already
   * taken away.
   */
  toolUrls(followerId: string, actorId: string, specs: McpServerSpec[]): McpServerSpec[] {
    const live = new Set<string>();
    const urls = specs.map((spec) => {
      const url = new URL(spec.url);
      if (url.hostname !== "127.0.0.1" || !url.pathname.startsWith("/mcp/")) {
        throw new Error("Only leader-owned loopback MCP endpoints may be forwarded");
      }
      let key = [...this.routes].find(
        ([, route]) => route.actorId === actorId && route.target === spec.url
      )?.[0];
      if (!key) {
        key = randomBytes(32).toString("hex");
        this.routes.set(key, { followerId, actorId, target: spec.url });
      }
      live.add(key);
      return { name: spec.name, url: `${this.origin}/mcp/${key}` };
    });
    // Only this actor's routes; a sibling's capabilities are not this snapshot's
    // business. A rejected spec threw above, so no partial set is reconciled.
    for (const [key, route] of this.routes)
      if (route.actorId === actorId && !live.has(key)) this.routes.delete(key);
    return urls;
  }
  async close(): Promise<void> {
    clearInterval(this.sweep);
    this.reconciler?.close();
    for (const follower of this.followers.values()) this.drop(follower);
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
  private drop(follower: RemoteInstance): void {
    this.followers.delete(follower.id);
    this.staleFollowerIds.delete(follower.id);
    this.eventTransfers.discard(follower.id);
    follower.close();
    this.log.info("follower_disconnected", {
      followerId: follower.id,
      platform: follower.platform,
      pid: follower.pid,
    });
  }

  private supersedeGeneration(follower: RemoteInstance): void {
    let generations = this.supersededGenerations.get(follower.id);
    if (!generations) {
      generations = new Set();
      this.supersededGenerations.set(follower.id, generations);
    }
    generations.add(follower.generation);
  }

  private getDedupeTracker(followerId: string): FollowerDedupeTracker {
    let tracker = this.dedupeTrackers.get(followerId);
    if (tracker) {
      this.dedupeTrackers.delete(followerId);
      this.dedupeTrackers.set(followerId, tracker);
      tracker.touch();
      return tracker;
    }
    if (this.dedupeTrackers.size >= FollowerHub.MAX_TRACKED_FOLLOWERS) {
      const oldestKey = this.dedupeTrackers.keys().next().value;
      if (oldestKey) this.dedupeTrackers.delete(oldestKey);
    }
    tracker = new FollowerDedupeTracker();
    this.dedupeTrackers.set(followerId, tracker);
    return tracker;
  }
  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (path.startsWith("/mcp/")) {
      const route = this.routes.get(path.slice(5));
      if (!route || !this.followers.get(route.followerId)?.hosts.has(route.actorId)) {
        reply(res, 404, { error: "Unknown actor tool" });
        return;
      }
      const target = new URL(route.target);
      const headers = { ...req.headers, host: target.host };
      delete headers.authorization;
      delete headers.origin;
      const upstream = proxyRequest(target, { method: req.method, headers }, (incoming) => {
        res.writeHead(incoming.statusCode ?? 502, incoming.headers);
        // writeHead only buffers the head until the first body write. An
        // event stream can flush its headers and then stay idle, so send them
        // now rather than holding the client until the first event (#1327).
        res.flushHeaders();
        incoming.pipe(res);
      });
      upstream.on("error", () => {
        if (!res.headersSent) reply(res, 502, { error: "Leader MCP unavailable" });
        else res.destroy();
      });
      res.on("close", () => upstream.destroy());
      req.pipe(upstream);
      return;
    }
    const auth = Buffer.from(req.headers.authorization ?? "");
    const expected = Buffer.from(`Bearer ${this.token}`);
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
      reply(res, 401, { error: "Unauthorized" });
      return;
    }
    if (req.method === "GET" && path === "/followers") {
      reply(res, 200, this.list());
      return;
    }
    if (req.method === "GET" && path === "/followers/reconciliation") {
      reply(res, 200, { ok: true, reconciliation: this.getReconciliationStatus() });
      return;
    }
    if (req.method === "GET" && path.startsWith("/followers/") && path.endsWith("/update")) {
      const followerId = path.slice("/followers/".length, -"/update".length);
      const status = this.getFollowerUpdateStatus(followerId);
      if (!status && !this.followers.has(followerId)) {
        reply(res, 404, { error: `Follower ${followerId} not found` });
        return;
      }
      reply(res, 200, { followerId, updateStatus: status ?? null });
      return;
    }
    if (req.method !== "POST") {
      reply(res, 404, {});
      return;
    }
    // Each transfer request buffers up to a whole body before the receiver
    // can apply its own limits, so bound how many are read at once.
    const transferRead = path === "/events/transfer";
    if (transferRead && this.transferReads >= this.eventTransfers.maxTransfers) {
      reply(res, 429, { status: "busy", reason: "capacity" });
      return;
    }
    if (transferRead) this.transferReads++;
    let body: Record<string, unknown>;
    try {
      body = (await readJson(req)) as Record<string, unknown>;
    } finally {
      if (transferRead) this.transferReads--;
    }
    if (path.startsWith("/followers/") && path.endsWith("/update")) {
      const followerId = path.slice("/followers/".length, -"/update".length);
      try {
        const status = this.updateFollower(followerId, {
          targetSha: typeof body.targetSha === "string" ? body.targetSha : undefined,
          branch: typeof body.branch === "string" ? body.branch : undefined,
        });
        reply(res, 200, { ok: true, followerId, update: status });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const statusCode = message.includes("not connected") ? 404 : 400;
        reply(res, statusCode, { error: message });
      }
      return;
    }
    if (path === "/followers/update-all") {
      const statuses = this.updateAllFollowers({
        targetSha: typeof body.targetSha === "string" ? body.targetSha : undefined,
        branch: typeof body.branch === "string" ? body.branch : undefined,
      });
      reply(res, 200, { ok: true, updates: statuses });
      return;
    }
    if (path === "/register") {
      // Every refusal past authentication and JSON parsing is logged: a follower
      // the hub never registers is otherwise invisible, and a stuck rollout looks
      // like silence. A 401 or unparseable body is not: it carries no identity the
      // hub can trust, and logging it would let any caller write to this log. The
      // follower's own registration-failure log covers those.
      const rejectRegistration = (reason: string, extra: Record<string, unknown> = {}): void => {
        this.log.warn("follower_register_rejected", {
          reason,
          followerId: body.id,
          protocolVersion: body.protocolVersion,
          commitSha: body.commitSha,
          ...extra,
        });
      };
      // The session speaks the follower's protocol, which the reply echoes: a
      // follower accepts only its own version back.
      const protocolVersion = body.protocolVersion;
      if (
        protocolVersion !== INSTANCE_PROTOCOL_VERSION &&
        protocolVersion !== OLDEST_FOLLOWER_PROTOCOL_VERSION
      ) {
        rejectRegistration("incompatible_protocol", {
          supportedProtocolVersions: [OLDEST_FOLLOWER_PROTOCOL_VERSION, INSTANCE_PROTOCOL_VERSION],
        });
        reply(res, 409, { error: "Incompatible instance protocol; rebuild leader and follower" });
        return;
      }
      if (
        typeof body.id !== "string" ||
        !/^[a-zA-Z0-9_-]{1,64}$/.test(body.id) ||
        typeof body.platform !== "string" ||
        typeof body.pid !== "number" ||
        typeof body.generation !== "string" ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(body.generation)
      ) {
        rejectRegistration("invalid_identity");
        throw new Error("Invalid follower identity");
      }
      if (this.allowedFollowerIds && !this.allowedFollowerIds.has(body.id)) {
        rejectRegistration("not_allowlisted");
        reply(res, 403, { error: "Follower instance ID is not in the leader's peers allowlist" });
        return;
      }
      const existing = this.followers.get(body.id);
      const superseded = this.supersededGenerations.get(body.id);
      if (superseded?.has(body.generation)) {
        // An older process must never reclaim this ID, even after its newer
        // replacement has stopped; its session and any queued work are stale.
        rejectRegistration("superseded_generation");
        reply(res, 409, { error: "Follower generation was superseded" });
        return;
      }
      if (existing) {
        if (existing.generation === body.generation) {
          existing.ownsExecution =
            !!this.opts?.instanceExecution &&
            (body.instanceExecution as { version?: unknown } | undefined)?.version ===
              INSTANCE_EXECUTION_CAPABILITY.version;
          existing.renewSession();
          this.staleFollowerIds.delete(existing.id);
          this.log.info("follower_reconnected", {
            followerId: existing.id,
            generation: existing.generation,
          });
          // The same process offers the same capabilities; update them before
          // registration listeners run so listeners see the current offer.
          // `commandAck` stays fixed for the RemoteInstance's stream lifetime so
          // `this.commands` never mixes unsequenced and sequenced entries.
          existing.boundedExecution = offersBoundedExecution(body);
          existing.workspaceSweep = offersWorkspaceSweep(body);
          existing.chatAttachmentUpload = offersChatAttachmentUpload(body);
          for (const listener of this.onRegisterListeners) {
            try {
              listener(existing);
            } catch (err) {
              this.log.warn("follower_register_listener_error", { followerId: existing.id, err });
            }
          }
          reply(res, 200, {
            session: existing.session,
            protocolVersion: existing.protocolVersion,
            leaderToken: this.leaderToken,
            eventTransfer: this.eventTransfers.capability,
            ...(existing.ownsExecution ? { instanceExecution: INSTANCE_EXECUTION_CAPABILITY } : {}),
            ...(existing.boundedExecution
              ? { boundedExecution: BOUNDED_EXECUTION_CAPABILITY }
              : {}),
            ...(existing.workspaceSweep ? { workspaceSweep: WORKSPACE_SWEEP_CAPABILITY } : {}),
            ...(existing.commandAck
              ? { commandAck: { version: 1, streamId: existing.commandStreamId } }
              : {}),
          });
          return;
        }
        // The enrollment secret authenticates both requests; generation proves
        // this is a new process and is the only transport event that ends old work.
        this.supersedeGeneration(existing);
        this.drop(existing);
      }
      const commitSha =
        typeof body.commitSha === "string" && isFullCommitSha(body.commitSha)
          ? body.commitSha
          : undefined;
      const tracker = this.getDedupeTracker(body.id);
      const follower = new RemoteInstance(
        body.id,
        body.platform,
        body.pid,
        tracker,
        commitSha,
        protocolVersion,
        body.generation,
        FollowerHub.STALE_AFTER_MS
      );
      follower.boundedExecution = offersBoundedExecution(body);
      follower.workspaceSweep = offersWorkspaceSweep(body);
      follower.chatAttachmentUpload = offersChatAttachmentUpload(body);
      follower.commandAck = offersCommandAck(body);
      follower.ownsExecution =
        !!this.opts?.instanceExecution &&
        (body.instanceExecution as { version?: unknown } | undefined)?.version ===
          INSTANCE_EXECUTION_CAPABILITY.version;
      this.followers.set(follower.id, follower);
      this.staleFollowerIds.delete(follower.id);
      this.log.info("follower_connected", {
        followerId: follower.id,
        platform: follower.platform,
        pid: follower.pid,
        commitSha: follower.commitSha,
        protocolVersion: follower.protocolVersion,
      });
      for (const listener of this.onRegisterListeners) {
        try {
          listener(follower);
        } catch (err) {
          this.log.warn("follower_register_listener_error", { followerId: follower.id, err });
        }
      }
      reply(res, 200, {
        session: follower.session,
        protocolVersion,
        leaderToken: this.leaderToken,
        eventTransfer: this.eventTransfers.capability,
        ...(follower.ownsExecution ? { instanceExecution: INSTANCE_EXECUTION_CAPABILITY } : {}),
        ...(follower.boundedExecution ? { boundedExecution: BOUNDED_EXECUTION_CAPABILITY } : {}),
        ...(follower.workspaceSweep ? { workspaceSweep: WORKSPACE_SWEEP_CAPABILITY } : {}),
        ...(follower.commandAck
          ? { commandAck: { version: 1, streamId: follower.commandStreamId } }
          : {}),
      });
      return;
    }
    const follower = typeof body.id === "string" ? this.followers.get(body.id) : undefined;
    if (!follower || body.session !== follower.session) {
      reply(res, 410, { error: "Session expired" });
      return;
    }
    follower.seen = Date.now();
    this.staleFollowerIds.delete(follower.id);
    if (path === "/unregister") {
      this.drop(follower);
      reply(res, 200, {});
      return;
    }
    if (path === "/entities/read") {
      const local = this.opts?.instanceExecution;
      const requesterId = String(body.actorId ?? "");
      if (!follower.ownsExecution || local?.host(requesterId) !== follower.id) {
        reply(res, 403, { error: "Requester is not installed on this instance" });
        return;
      }
      reply(res, 200, await this.readMessage(requesterId, body.ref as InstanceEntityRef));
      return;
    }
    if (path === "/poll") {
      if (follower.ownsExecution && Date.now() - follower.lastQuotaSentAt >= 20_000) {
        follower.lastQuotaSentAt = Date.now();
        follower.enqueueCommand({
          actorId: "$instance",
          message: {
            type: "quota",
            observations: this.opts?.instanceExecution?.quota(follower.id) ?? [],
          },
        });
      }
      // Like contact age, each authenticated poll refreshes the report, even one
      // refused below as a duplicate. A follower that omits it is left unreported.
      if ("parkedEvent" in body) follower.parkedEvent = parseParkedEvent(body.parkedEvent);
      if (follower.poll) {
        reply(res, 409, { error: "Poll already pending" });
        return;
      }
      follower.acknowledgeCommands(body.commandStreamId, body.ackSeq);
      follower.poll = res;
      res.on("close", () => {
        if (follower.poll === res) follower.poll = undefined;
      });
      follower.pollTimer = setTimeout(() => {
        if (follower.poll === res) {
          reply(res, 200, []);
          follower.poll = undefined;
        }
      }, 20_000);
      follower.flush();
      return;
    }
    if (path === "/events") {
      if (typeof body.batchId !== "string" || !body.batchId.trim()) {
        reply(res, 400, { error: "Missing or invalid batchId" });
        return;
      }
      const batchId = body.batchId.trim();
      if (follower.hasBatch(batchId)) {
        this.log.debug?.("follower_events_duplicate_batch_ignored", {
          followerId: follower.id,
          batchId,
        });
        reply(res, 200, {});
        return;
      }
      const events = body.events as FollowerEvent[];
      if (!Array.isArray(events) || events.length > 1000) {
        reply(res, 400, { error: "Invalid events" });
        return;
      }
      for (const event of events) {
        if (!isFollowerEvent(event)) {
          reply(res, 400, { error: "Invalid event shape or missing eventId" });
          return;
        }
        if (!this.acceptEvent(follower, event)) {
          reply(res, 409, {
            status: "refused",
            reason: "acceptance_failed",
            eventId: event.eventId,
          });
          return;
        }
      }
      follower.recordBatch(batchId);
      reply(res, 200, {});
      return;
    }
    if (path === "/events/transfer") {
      const step = this.eventTransfers.accept(follower.id, follower.generation, body, (eventId) =>
        follower.eventOutcome(eventId)
      );
      if (!("bytes" in step)) {
        this.logTransferStep(follower.id, body, step);
        reply(res, step.httpStatus, step.reply);
        return;
      }
      let event: unknown;
      try {
        event = JSON.parse(step.bytes.toString("utf8"));
      } catch {}
      if (!isFollowerEvent(event) || event.eventId !== step.eventId) {
        const refusal: EventTransferStep = {
          httpStatus: 422,
          reply: { status: "refused", reason: "invalid_event" },
        };
        this.logTransferStep(follower.id, body, refusal);
        reply(res, refusal.httpStatus, refusal.reply);
        return;
      }
      // The reassembled event takes the same acceptance path as an ordinary batch.
      if (!this.acceptEvent(follower, event)) {
        reply(res, 409, { status: "refused", reason: "acceptance_failed" });
        return;
      }
      this.log.info("follower_event_transfer_completed", {
        followerId: follower.id,
        eventId: event.eventId,
        eventType: event.message.type,
        totalBytes: step.bytes.length,
      });
      reply(res, 200, { status: "complete" });
      return;
    }
    reply(res, 404, {});
  }

  private acceptEvent(follower: RemoteInstance, event: FollowerEvent): boolean {
    const outcome = follower.eventOutcome(event.eventId);
    if (outcome) return outcome === "accepted";
    // Fence before invoking synchronous listeners: an earlier listener may
    // have performed a side effect before a later listener throws.
    follower.recordEvent(event.eventId, "failed");
    const statusEvent = event.actorId === "$instance" && event.message?.type === "update_status";
    const actorExitEvent = event.actorId !== "$instance" && event.message?.type === "exit";
    const heldBefore = statusEvent && this.isPlacementHeld(follower.id);
    try {
      if (event.message.type === "inboxEvent") {
        const local = this.opts?.instanceExecution;
        const { fromId, entry } = event.message;
        const sender = local?.actor(fromId);
        const entity = entry.payload.entity as InstanceEntityRef | undefined;
        if (
          !local ||
          !follower.ownsExecution ||
          fromId !== event.actorId ||
          local.host(fromId) !== follower.id ||
          !sender ||
          sender.status !== "active" ||
          (sender.parentId !== entry.actorId &&
            !sender.handles?.some((h) => h.id === entry.actorId)) ||
          local.actor(entry.actorId)?.status !== "active" ||
          entry.payload.type !== "mesh.message" ||
          entry.payload.fromId !== fromId ||
          entity?.instance !== follower.id ||
          entity.kind !== "message"
        ) {
          throw new Error("Unauthorized instance event");
        }
        // Reconstruct the small envelope; never accept an injected body/prompt.
        local.inbox.append([
          {
            // Keep the source's stable inbox identity. The destination inbox
            // deduplicates this exact id and can acknowledge a lost reply.
            id: entry.id,
            actorId: entry.actorId,
            source: `mesh:${fromId}`,
            deliveredAt: new Date(entry.deliveredAt),
            payload: {
              type: "mesh.message",
              fromId,
              messageId: entity.id,
              entity,
              deliveryRole: "owner",
              deliveryAckRequired: true,
              ...(entry.payload.priority === "responsive" ? { priority: "responsive" } : {}),
            },
          },
        ]);
      } else if (event.message.type === "inboxAcknowledged") {
        const local = this.opts?.instanceExecution;
        const received = local?.inbox.read(event.actorId, event.message.entryId);
        const entity = received?.payload.entity as InstanceEntityRef | undefined;
        const senderId = received?.payload.fromId;
        const origin = entity?.instance ? this.followers.get(entity.instance) : undefined;
        if (
          !local ||
          !follower.ownsExecution ||
          local.host(event.actorId) !== follower.id ||
          received?.payload.type !== "mesh.message" ||
          typeof senderId !== "string" ||
          !entity ||
          entity.kind !== "message" ||
          local.host(senderId) !== entity.instance ||
          !origin
        ) {
          throw new Error("Unauthorized instance delivery acknowledgement");
        }
        // The source's persistent outgoing row is the authority. Repeated ACKs
        // are harmless; an offline source replays the same event after restart.
        origin.enqueueCommand({
          actorId: senderId,
          message: { type: "inboxDeliveryAcknowledged", entryId: received.id },
        });
      } else follower.receive(event);
    } catch {
      this.log.warn("follower_event_acceptance_failed", {
        followerId: follower.id,
        eventId: event.eventId,
        eventType: event.message.type,
      });
      return false;
    }
    follower.recordEvent(event.eventId, "accepted");
    if (actorExitEvent) {
      for (const listener of this.onActorExitListeners) {
        try {
          listener(follower, event.actorId);
        } catch (err) {
          this.log.warn("follower_actor_exit_listener_error", {
            followerId: follower.id,
            actorId: event.actorId,
            err,
          });
        }
      }
    }
    if (statusEvent) {
      const status = follower.updateStatus;
      if (status) {
        for (const listener of this.onUpdateStatusListeners) {
          try {
            listener(follower.id, status);
          } catch (err) {
            this.log.warn("follower_update_status_listener_error", {
              followerId: follower.id,
              err,
            });
          }
        }
      }
      // The reconciler, a listener above, has recorded any terminal outcome:
      // a terminal status is what lifts this follower's hold.
      if (heldBefore) this.releaseIfLifted([follower.id]);
    }
    return true;
  }

  /** Content-free: identities, sizes and limits only, never fragment data. */
  private logTransferStep(
    followerId: string,
    body: Record<string, unknown>,
    step: Extract<EventTransferStep, { reply: unknown }>
  ): void {
    if (step.reply.status === "fragment" || step.reply.status === "complete") return;
    this.log.warn("follower_event_transfer_not_accepted", {
      followerId,
      transferId: typeof body.transferId === "string" ? body.transferId.slice(0, 128) : undefined,
      eventId: typeof body.eventId === "string" ? body.eventId.slice(0, 256) : undefined,
      totalBytes: typeof body.totalBytes === "number" ? body.totalBytes : undefined,
      index: typeof body.index === "number" ? body.index : undefined,
      ...step.reply,
      ...this.eventTransfers.usage,
    });
  }
}
