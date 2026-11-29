import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ComputerUseLock } from "../actor/computer-use-lock.js";
import { type ActorLiveness, sweepOrphanedWorkspaces } from "../actor/workspace-sweep.js";
import type { FollowerRepositories } from "../db/repositories/index.js";
import { createActorRuntime, type RunMaterialOptions } from "./actor-runtime.js";
import { createProvider } from "./configured-provider.js";
import type { ExecutionInstance } from "./execution-instance.js";
import type { FollowerActorCommand, FollowerEvent } from "./follower-hub.js";
import type {
  FollowerFileOperation,
  FollowerFileOperationResult,
  LeaderCommand,
  MaterialReadReply,
  ProviderFactory,
} from "./protocol.js";

/** Runs one leader-authorized provider file operation inside an actor's working directory (#1013, #795). */
export type FollowerFileOps = (
  workDir: string,
  operation: FollowerFileOperation
) => Promise<FollowerFileOperationResult>;

export interface FollowerInstanceOptions {
  execution?: ExecutionInstance;
  executionEnabled?: () => boolean;
  requireReconciliation?: boolean;
  repositories?: FollowerRepositories;
  /** Provider executable/settings belong to this host, never the leader Bootstrap. */
  providerOptions?: Record<string, unknown>;
  /** Without it, this follower refuses every `fileOp`. */
  fileOps?: FollowerFileOps;
  /** Without it, runs are never bound here and every `materialRead` is refused (#1020). */
  material?: RunMaterialOptions;
  /** Provider CLI scratch area on this host; omitted when scratch sweep is not configured. */
  scratchDir?: string;
  /** Diagnostic sink for workspace sweep removal errors. */
  log?: (message: string) => void;
}

/** Execution half of an instance: many ordinary Actors, one Node process. */
export class FollowerInstance {
  private actors = new Map<string, ReturnType<typeof createActorRuntime>>();
  private stopped = false;
  private draining = false;
  private reconciled: boolean;
  private readonly repositories?: FollowerRepositories;
  private readonly providerOptions?: Record<string, unknown>;
  private readonly computerUseLock = new ComputerUseLock();
  private readonly fileOps?: FollowerFileOps;
  private readonly material?: RunMaterialOptions;
  private readonly scratchDir?: string;
  private readonly log?: (message: string) => void;
  private readonly execution?: ExecutionInstance;
  private readonly executionEnabled: () => boolean;

  constructor(
    private readonly home: string,
    private readonly sandbox: boolean,
    private readonly emit: (event: FollowerEvent) => void,
    private readonly providerFactory: ProviderFactory = createProvider,
    options?: FollowerInstanceOptions
  ) {
    mkdirSync(home, { recursive: true });
    this.reconciled = options?.requireReconciliation !== true;
    this.repositories = options?.repositories;
    this.providerOptions = options?.providerOptions;
    this.fileOps = options?.fileOps;
    this.material = options?.material;
    this.scratchDir = options?.scratchDir;
    this.log = options?.log;
    this.execution = options?.execution;
    this.executionEnabled = options?.executionEnabled ?? (() => true);
  }

  get isReconciled(): boolean {
    return this.reconciled;
  }

  markReconciled(): void {
    this.reconciled = true;
  }

  get actorIds(): string[] {
    return [...this.actors.keys(), ...(this.execution?.activeActorIds ?? [])];
  }

  dispatch({ actorId, message }: FollowerActorCommand): void {
    if (this.stopped) return;
    // Commands, `fileOp` included, only arrive through `/poll`: `rusa start`
    // reconciles before its first poll and standalone follower.js never needs to.
    if (!this.reconciled) {
      throw new Error("Follower instance is not reconciled with leader; dispatch refused");
    }
    if (actorId !== "$instance" && !/^[a-zA-Z0-9_-]{1,128}$/.test(actorId))
      throw new Error("Invalid actor ID");
    if (actorId === "$instance" && message.type !== "quota")
      throw new Error("Invalid instance command");
    if (this.execution && this.executionEnabled()) {
      switch (message.type) {
        case "install":
          this.execution.install(message.record, message.pointers);
          return;
        case "inbox":
          for (const entry of message.entries) this.execution.receive(entry);
          return;
        case "inboxDeliveryAcknowledged":
          this.execution.acknowledgeDelivery(message.entryId);
          return;
        case "quota":
          for (const observation of message.observations) this.execution.observeQuota(observation);
          return;
        case "executionRead":
          this.emit({
            eventId: randomUUID(),
            actorId,
            message: { type: "executionSnapshot", ...this.execution.snapshot(actorId) },
          });
          return;
        case "entityRead": {
          let value: unknown;
          let error: string | undefined;
          try {
            value = this.execution.serveMessage(message.requesterId, message.ref);
          } catch (err) {
            error = err instanceof Error ? err.message : String(err);
          }
          this.emit({
            eventId: randomUUID(),
            actorId,
            message: { type: "entityReadResult", requestId: message.requestId, value, error },
          });
          return;
        }
      }
      const actor = this.execution.mesh.get(actorId);
      if (actor) {
        switch (message.type) {
          case "wake":
            this.execution.wake(actorId);
            return;
          case "modelConfig":
            actor.setModelConfig?.(
              message.modelConfig as import("../providers/model-config.js").ProviderModelConfig[]
            );
            return;
          case "interrupt":
            actor.interrupt?.(message.by);
            return;
          case "cancelQueued":
            actor.cancelQueuedRun?.({ retain: message.retain });
            return;
          case "resumeCancelled":
            actor.resumeCancelledRun?.();
            return;
          case "stop":
            this.execution.repositories.actors.patch(actorId, { status: "retired" });
            actor.close();
            return;
          case "unkillable":
            actor.markUnkillable();
            return;
          // Preemption is decided by the local durable inbox, not a remote guess.
          case "preempt":
            return;
        }
      }
    }
    if (message.type === "fileOp") {
      void this.runFileOp(actorId, message.requestId, message.operation);
      return;
    }
    if (message.type === "materialRead") {
      this.readMaterial(actorId, message);
      return;
    }
    if (message.type !== "init") {
      this.actors.get(actorId)?.dispatch(message);
      return;
    }
    // Existing actors may finish normally during an update, but no new actor
    // is admitted once the follower has begun its bounded quiescence window.
    if (this.draining) return;
    const cwd = join(this.home, "workers", actorId);
    mkdirSync(cwd, { recursive: true });
    let actor = this.actors.get(actorId);
    if (actor) {
      if (!message.bootstrap.reconnect) {
        throw new Error("Actor already exists on follower");
      }
    } else {
      actor = createActorRuntime(
        this.providerFactory,
        (event) => this.emit({ eventId: randomUUID(), actorId, message: event }),
        () => {
          this.actors.delete(actorId);
          this.emit({
            eventId: randomUUID(),
            actorId,
            message: { type: "exit", code: 0, signal: null },
          });
        },
        this.computerUseLock,
        this.repositories,
        this.material
      );
      this.actors.set(actorId, actor);
    }
    actor.dispatch({
      type: "init",
      bootstrap: {
        ...message.bootstrap,
        id: actorId,
        cwd,
        providerOptions:
          this.providerOptions !== undefined || message.bootstrap.providerOptions !== undefined
            ? { ...message.bootstrap.providerOptions, ...this.providerOptions }
            : undefined,
        actorOptions: { ...message.bootstrap.actorOptions, addDirs: [], sandbox: this.sandbox },
      },
    });
  }

  private async runFileOp(
    actorId: string,
    requestId: string,
    operation: FollowerFileOperation
  ): Promise<void> {
    let outcome: { result: FollowerFileOperationResult } | { error: string };
    try {
      // Only an actor this process hosts has a working directory here to write into.
      if (!this.actors.has(actorId) && !this.execution?.mesh.get(actorId)) {
        throw new Error(`this follower does not host actor ${actorId}`);
      }
      if (!this.fileOps) throw new Error("this follower cannot run file operations");
      outcome = { result: await this.fileOps(join(this.home, "workers", actorId), operation) };
    } catch (err) {
      outcome = { error: err instanceof Error ? err.message : String(err) };
    }
    if (this.stopped) return;
    this.emit({
      eventId: randomUUID(),
      actorId,
      message: { type: "fileOpResult", requestId, ...outcome },
    });
  }

  /**
   * Answer a leader's read of one retained original (#1020). The actor need
   * not be hosted now: material outlives the runtime that wrote it.
   */
  private readMaterial(
    actorId: string,
    { requestId, runId, kind, attempt }: Extract<LeaderCommand, { type: "materialRead" }>
  ): void {
    let result: MaterialReadReply;
    try {
      if (!this.material) throw new Error("this follower does not retain run material");
      const read = this.material.store.read(actorId, runId, kind, attempt);
      result =
        read.status === "ok"
          ? {
              status: "ok",
              ...(read.attempt === undefined ? {} : { attempt: read.attempt }),
              bytes: read.bytes,
              sha256: read.sha256,
              content: read.content.toString("base64"),
            }
          : read;
    } catch (err) {
      result = { status: "error", error: err instanceof Error ? err.message : String(err) };
    }
    if (this.stopped) return;
    this.emit({
      eventId: randomUUID(),
      actorId,
      message: { type: "materialReadResult", requestId, result },
    });
  }

  /**
   * Sweep retired actors' working and scratch directories on this follower (#1338).
   * An actor with a live runtime in `this.actors` is never swept even when the
   * incoming list marks it retired; the leader re-sends the sweep after the
   * follower emits `{ type: "exit" }`.
   */
  sweepWorkspaces(actors: readonly ActorLiveness[]): string[] {
    if (this.stopped) return [];
    if (!this.reconciled) {
      this.log?.(
        "[follower] workspace sweep skipped: follower instance is not reconciled with leader"
      );
      return [];
    }
    if (!Array.isArray(actors) || actors.length === 0) return [];
    const valid = actors.every(
      (entry) =>
        entry &&
        typeof entry === "object" &&
        typeof entry.id === "string" &&
        entry.id.length > 0 &&
        typeof entry.retired === "boolean"
    );
    if (!valid) {
      this.log?.("[follower] workspace sweep refused: malformed actor liveness entry");
      return [];
    }
    return this.runWorkspaceSweep(actors);
  }

  private runWorkspaceSweep(actors: readonly ActorLiveness[]): string[] {
    const liveIds = new Set(this.actors.keys());
    const effective: ActorLiveness[] = actors.map((entry) =>
      liveIds.has(entry.id) ? { id: entry.id, retired: false } : entry
    );
    for (const id of liveIds) {
      if (!effective.some((entry) => entry.id === id)) {
        effective.push({ id, retired: false });
      }
    }
    return sweepOrphanedWorkspaces({
      workersDir: join(this.home, "workers"),
      scratchDir: this.scratchDir,
      actors: effective,
      log: this.log,
    });
  }

  beginDrain(): void {
    this.draining = true;
    this.execution?.beginDrain();
  }

  async waitForQuiescence(timeoutMs: number): Promise<{ quiesced: boolean; waitedMs: number }> {
    const startedAt = Date.now();
    while (this.actorIds.length && Date.now() - startedAt < timeoutMs) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return { quiesced: this.actorIds.length === 0, waitedMs: Date.now() - startedAt };
  }

  close(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.computerUseLock.close();
    this.execution?.close();
    for (const actor of [...this.actors.values()]) actor.close();
  }
}
