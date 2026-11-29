import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { defaultGchatConfigDir } from "../chat/gchat-oauth.js";
import { instanceIdentityOf, leaderPeerOf, resolveHome } from "../config/loader.js";
import type { RusaConfig } from "../config/types.js";
import { closeDb, getRepositories, initDb } from "../db/index.js";
import type { FollowerRepositories } from "../db/repositories/index.js";
import { McpHttpServer } from "../mcp/http-server.js";
import type { Logger } from "../observability/logger.js";
import { createLogger } from "../observability/logger.js";
import { antigravityScratchDir } from "../providers/antigravity.js";
import { setProviderModelCatalog } from "../providers/model-catalog.js";
import { refreshProviderModelCatalog } from "../providers/model-scrape.js";
import { providerCapabilityName } from "../providers/provider-selection.js";
import { assertBwrapAvailable, setSandboxLogger } from "../providers/sandbox.js";
import { createProvider } from "../remote-instances/configured-provider.js";
import { ExecutionInstance } from "../remote-instances/execution-instance.js";
import {
  FollowerEventAcceptanceFailedError,
  type FollowerEventBatch,
  FollowerEventParkedError,
  FollowerEventQueue,
  type FollowerEventTransferSender,
  httpEventTransferSender,
} from "../remote-instances/follower-event-queue.js";
import { createFollowerFileOps } from "../remote-instances/follower-file-ops.js";
import type { FollowerCommand, FollowerEvent } from "../remote-instances/follower-hub.js";
import { FollowerInstance } from "../remote-instances/follower-instance.js";
import { isFullCommitSha } from "../remote-instances/follower-update-validation.js";
import {
  executeFollowerUpdate,
  type FollowerBuildSeam,
  type FollowerGitSeam,
} from "../remote-instances/follower-updater.js";
import {
  type BoundedExecutionCapability,
  CHAT_ATTACHMENT_UPLOAD_CAPABILITY,
  COMMAND_ACK_CAPABILITY,
  type CommandAckNegotiated,
  type EventTransferCapability,
  type FollowerUpdateCommand,
  INSTANCE_EXECUTION_CAPABILITY,
  INSTANCE_PROTOCOL_VERSION,
  WORKSPACE_SWEEP_CAPABILITY,
  type WorkspaceSweepCapability,
} from "../remote-instances/protocol.js";
import { FollowerCommandAckTracker } from "../remote-instances/remote-instance.js";
import { FollowerRunMaterial } from "../remote-instances/run-material.js";
import type { ResourceScope } from "../runtime/resource-scope.js";
import { readBuildSentinel } from "../update/build-sentinel.js";
import {
  BuildRunner,
  GitRunner,
  UPDATE_BUILD_TIMEOUT_MS,
  UPDATE_INSTALL_TIMEOUT_MS,
} from "../update/runner.js";
import { resolveRepoRoot } from "./service-instance.js";
import type { RunStartOptions } from "./start.js";
import {
  consumeSupportedStartFollowerLauncherContract,
  START_FOLLOWER_UPDATE_LAUNCHER_ENV,
  START_FOLLOWER_UPDATE_LAUNCHER_VERSION,
} from "./start-follower-launcher-contract.js";

export class FollowerHttpError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = "FollowerHttpError";
  }
}

/** The checkout and build a start-mode follower promotes for a leader update. */
export interface StartFollowerUpdateSource {
  git: FollowerGitSeam;
  build: FollowerBuildSeam;
  /** Bound on waiting for hosted actors before restart; the updater's default otherwise. */
  drainTimeoutMs?: number;
}

export interface StartFollowerRelease {
  /** Build-sentinel SHA of the dist this process booted from; absent when unproven. */
  runningSha?: string;
  /** Where updates come from, or why this launch cannot update itself. */
  update: StartFollowerUpdateSource | { unavailable: string };
}

const MODEL_CATALOG_PROBE_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * Restore this host's recorded Antigravity catalog, then probe it at startup
 * and daily, as the leader does for its own catalogs.
 *
 * Only Antigravity is restored and probed. Its adapter resolves an explicit
 * model and effort against the process-local catalog at launch and refuses
 * when that catalog is empty (#878). Other providers' catalogs stay absent, as
 * before: provider construction validates a pin against any installed catalog,
 * so a stale scrape that nothing here refreshes (say, from an earlier leader
 * run on this home) would refuse models released since, and with no catalog
 * their CLIs remain the authority. Probing Codex could also start its
 * interactive fallback.
 *
 * Returns the startup probe, which never rejects. The caller registers with
 * the leader only after it settles, so the first run the leader dispatches
 * already sees the catalog. A failed or timed-out probe settles too: the
 * follower still registers, and an explicit selection then gets the adapter's
 * empty-catalog refusal. The wait is the probe's own timeout.
 *
 * Shutdown stops the interval and aborts and joins an in-flight probe, so no
 * probe writes to the store after the database disposer, which was acquired
 * first and so is released after this.
 */
function startFollowerModelCatalogs(
  config: RusaConfig,
  mcHome: string,
  scrapeStore: FollowerRepositories["modelScrapes"],
  resources: ResourceScope,
  log: Logger
): Promise<void> {
  const runsAgy = Object.keys(config.providers ?? {}).some(
    (name) => providerCapabilityName(name, config) === "agy"
  );
  if (!runsAgy) return Promise.resolve();
  try {
    const restored = scrapeStore.getLatestParsedForProvider("agy")?.parsedModels;
    if (Array.isArray(restored)) setProviderModelCatalog("agy", restored);
  } catch (err) {
    log.warn("model_catalog_restore_failed", { err });
  }

  const abort = new AbortController();
  let inFlight: Promise<void> = Promise.resolve();
  const probe = () => {
    // The agy probe records and logs its own failures; the catch is for the
    // unexpected, so a rejection never escapes the interval or the startup wait.
    inFlight = refreshProviderModelCatalog({
      provider: "agy",
      workersDir: join(mcHome, "workers"),
      scrapeStore,
      signal: abort.signal,
    }).then(
      () => undefined,
      (err) => log.warn("model_catalog_probe_failed", { err })
    );
  };
  const interval = setInterval(probe, MODEL_CATALOG_PROBE_INTERVAL_MS);
  interval.unref?.();
  resources.acquire("modelCatalogProbe", async () => {
    clearInterval(interval);
    abort.abort();
    await inFlight;
  });
  probe();
  return inFlight;
}

// `restarting` is the last status the old process can truthfully emit. Bound its
// delivery so a dead leader connection cannot delay the restart indefinitely.
const RESTART_FLUSH_TIMEOUT_MS = 1500;

/**
 * Resolve the running release from the launched entry point. Self-update is
 * supported only when a supported launcher has explicitly asserted that a
 * clean exit restarts onto the same entry point, preserving home/config, and
 * `rusa start` runs from `packages/rusa/dist` of a git checkout.
 */
export function resolveStartFollowerRelease(log: Logger): StartFollowerRelease {
  const launcherContract = consumeSupportedStartFollowerLauncherContract();
  let distDir: string;
  try {
    distDir = dirname(realpathSync(resolve(process.argv[1] ?? "")));
  } catch {
    return { update: { unavailable: "Cannot resolve the rusa start entry point" } };
  }
  const sentinel = readBuildSentinel(distDir);
  const runningSha = sentinel && isFullCommitSha(sentinel) ? sentinel : undefined;
  const unsupported = (reason: string): StartFollowerRelease => ({
    runningSha,
    update: { unavailable: `Follower self-update is unsupported for this launch: ${reason}` },
  });
  if (!launcherContract) {
    return unsupported(
      `supported launcher contract is absent or unrecognized (expected ${START_FOLLOWER_UPDATE_LAUNCHER_ENV}=${START_FOLLOWER_UPDATE_LAUNCHER_VERSION})`
    );
  }
  if (basename(distDir) !== "dist") {
    return unsupported("rusa start is not running from a built dist directory");
  }
  const packageDir = dirname(distDir);
  let repoRoot: string;
  try {
    repoRoot = resolveRepoRoot(packageDir);
  } catch {
    return unsupported("the running build is not inside a git checkout");
  }
  try {
    const packageJson = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as {
      name?: unknown;
    };
    if (
      packageJson.name !== "rusa" ||
      realpathSync(join(repoRoot, "packages", "rusa")) !== realpathSync(packageDir)
    ) {
      return unsupported("the running build is not packages/rusa of a rusa checkout");
    }
  } catch {
    return unsupported("the running build is not packages/rusa of a rusa checkout");
  }
  const buildLog = log.child({ component: "follower-update" });
  return {
    runningSha,
    update: {
      git: new GitRunner(repoRoot),
      build: new BuildRunner(
        packageDir,
        { installMs: UPDATE_INSTALL_TIMEOUT_MS, buildMs: UPDATE_BUILD_TIMEOUT_MS },
        (message) => buildLog.info("follower_update_build_progress", { message })
      ),
    },
  };
}

function resolveFollowerToken(config: RusaConfig): string {
  const leader = leaderPeerOf(config);
  if (leader?.token?.trim()) {
    return leader.token.trim();
  }
  if (leader?.tokenFile?.trim()) {
    const file = leader.tokenFile.trim();
    if (!existsSync(file)) {
      throw new Error(`Follower peer token file not found at: ${file}`);
    }
    const content = readFileSync(file, "utf8").trim();
    if (!content) {
      throw new Error(`Follower peer token file at ${file} is empty`);
    }
    return content;
  }
  throw new Error("A follower's leader peer entry requires token or tokenFile");
}

export async function composeFollowerStart(
  config: RusaConfig,
  opts: RunStartOptions | undefined,
  resources: ResourceScope,
  _bootLog: Logger
): Promise<void> {
  const mcHome = resolveHome();
  const token = resolveFollowerToken(config);
  const rawLeaderUrl = leaderPeerOf(config)?.url;
  if (!rawLeaderUrl) {
    throw new Error("config.yaml: a follower's leader peer entry requires url");
  }
  const leaderUrl = new URL(rawLeaderUrl);

  const log = createLogger({
    level: config.observability?.logging?.level,
    format: config.observability?.logging?.format,
    secrets: () => [token],
    context: { component: "follower" },
  });
  // As on the leader: sandbox-layer records carry this logger's scrubbing, and
  // a host that cannot sandbox actors fails before mesh.db opens.
  setSandboxLogger(log.child({ component: "sandbox" }));
  if (config.sandbox !== "container-boundary") {
    try {
      assertBwrapAvailable();
    } catch (err) {
      log.error("sandbox_unavailable", { sandbox: config.sandbox ?? "bwrap", err });
      process.exit(1);
      return;
    }
  }

  // 1. Open the local database; identity comes from config alone (#1019)
  initDb(mcHome);
  resources.acquire("database", () => closeDb());
  log.info("database_ready", { home: mcHome });

  const identity = instanceIdentityOf(config);
  if (identity.role !== "follower") throw new Error("Follower start requires a leader peer");
  const repos = getRepositories("follower");
  log.info("instance_identity_ready", { instanceId: identity.instanceId, role: identity.role });
  const startupCatalogs = startFollowerModelCatalogs(
    config,
    mcHome,
    repos.modelScrapes,
    resources,
    log
  );

  // An e2e composition must never reset and rebuild the checkout running it.
  const release: StartFollowerRelease = opts?.e2e
    ? (opts.e2e.followerRelease ?? {
        update: { unavailable: "Follower update has no isolated source in this e2e composition" },
      })
    : resolveStartFollowerRelease(log);
  log.info("follower_release_resolved", {
    runningSha: release.runningSha,
    updateUnavailable: "unavailable" in release.update ? release.update.unavailable : undefined,
  });

  // 2. Setup FollowerInstance with requireReconciliation = true
  const eventQueue = new FollowerEventQueue();
  let sendTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let leaderToken: string | undefined;
  let session = "";
  /** Event transfer as advertised by the current registration; absent from older leaders. */
  let eventTransfer: FollowerEventTransferSender | undefined;
  const commandAck = new FollowerCommandAckTracker();
  const generation = randomUUID();
  // Shutdown cancels the pending poll and any backoff, then joins the loop.
  const stopPolling = new AbortController();
  let polling: Promise<void> | undefined;

  function pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        stopPolling.signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      stopPolling.signal.addEventListener("abort", done, { once: true });
    });
  }

  function request(
    path: string,
    body: object | string,
    signal: AbortSignal = AbortSignal.timeout(25_000)
  ): Promise<Response> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };
    if (leaderToken) {
      headers["x-leader-token"] = leaderToken;
    }
    return fetch(new URL(path, leaderUrl), {
      method: "POST",
      headers,
      body:
        typeof body === "string"
          ? body
          : JSON.stringify({ id: identity.instanceId, session, ...body }),
      signal,
    });
  }

  async function post<T>(path: string, body: object, signal?: AbortSignal): Promise<T> {
    const response = await request(path, body, signal);
    if (!response.ok) {
      throw new FollowerHttpError(`Leader ${path}: HTTP ${response.status}`, response.status);
    }
    return (await response.json()) as T;
  }

  async function postEvents(batch: FollowerEventBatch): Promise<void> {
    const response = await request("/events", batch.body);
    if (response.ok) return;
    if (response.status === 409) {
      const refusal = (await response.json().catch(() => undefined)) as
        | { reason?: unknown; eventId?: unknown }
        | undefined;
      if (refusal?.reason === "acceptance_failed" && typeof refusal.eventId === "string") {
        throw new FollowerEventAcceptanceFailedError(refusal.eventId);
      }
    }
    throw new FollowerHttpError(`Leader /events: HTTP ${response.status}`, response.status);
  }

  async function flush(): Promise<void> {
    // A 410 clears the registration before the poll loop can obtain its next
    // session. Keep queued bytes local during that gap; an empty session is
    // neither an authentication retry nor an incarnation fence.
    if (stopped || !session) return;
    try {
      await eventQueue.flush(postEvents, { id: identity.instanceId, session }, eventTransfer);
    } catch (err) {
      if (err instanceof FollowerEventParkedError) {
        // Retrying cannot change the outcome; a new registration or capability
        // does, and the next poll flushes. Later events wait behind this one.
        if (!err.repeated) {
          log.warn("follower_event_parked", {
            reason: err.reason,
            eventId: err.eventId,
            eventType: err.eventType,
            eventBytes: err.eventBytes,
            limitBytes: err.limitBytes,
            eventTransfer: eventTransfer?.capability,
          });
        }
        return;
      }
      log.warn("follower_event_flush_failed", { err });
      if (err instanceof FollowerHttpError && err.status === 410) {
        session = "";
      }
    }
  }

  function emit(actorId: string, message: FollowerEvent["message"], eventId?: string): void {
    if (stopped) return;
    eventQueue.enqueue({ eventId: eventId ?? randomUUID(), actorId, message });
    if (!eventQueue.isFlushing && !sendTimer) {
      sendTimer = setTimeout(() => {
        sendTimer = undefined;
        void flush();
      }, 5);
    }
  }

  // Prompts and output of runs executed here stay here once the leader
  // negotiates bounded execution (#1020).
  const runMaterial = new FollowerRunMaterial(mcHome);
  const stopMaterialSweep = runMaterial.startSweeping((err) =>
    log.warn("run_material_sweep_failed", { err })
  );
  resources.acquire("runMaterialSweep", stopMaterialSweep);
  let executionEnabled = true;
  if (!repos.execution) throw new Error("Local execution repositories are unavailable");
  const localMcp = new McpHttpServer({ servers: {}, logger: log });
  await localMcp.start();
  resources.acquire("executionMcp", () => localMcp.close());
  const execution = new ExecutionInstance(identity.instanceId, repos.execution, {
    home: mcHome,
    sandbox: config.sandbox === "bwrap",
    logger: log,
    mcp: localMcp,
    maxConcurrent: config.mesh?.maxConcurrent,
    gitIdentity: config.gitIdentity,
    provider: (_actorId, selected) =>
      (opts?.e2e?.followerProviderFactory ?? createProvider)(
        {
          sendMessage: async () => {
            throw new Error("Use local mesh MCP");
          },
        },
        { providers: config.providers },
        selected
      ),
    publish: (fromId, entry) => emit(fromId, { type: "inboxEvent", fromId, entry }),
    acknowledgeDelivery: (actorId, entryId) =>
      emit(actorId, { type: "inboxAcknowledged", entryId }),
    fetchMessage: (actorId, ref) => post("/entities/read", { actorId, ref }),
  });
  // Installed work survives transport/session replacement and leader downtime.
  repos.actorRuns.abandonOpen("execution instance restarted");
  execution.resume();
  const instance = new FollowerInstance(
    mcHome,
    config.sandbox === "bwrap",
    (event) => emit(event.actorId, event.message, event.eventId),
    opts?.e2e?.followerProviderFactory,
    {
      requireReconciliation: true,
      execution,
      executionEnabled: () => executionEnabled,
      repositories: repos,
      // Provider executable settings are host-local. The leader still owns
      // the admitted provider/model tuple carried in each actor Bootstrap.
      providerOptions: { providers: config.providers },
      // This follower's own Google credentials, never the leader's (#1013).
      fileOps: createFollowerFileOps({
        credentialDir: config.chat?.gchatConfigDir ?? defaultGchatConfigDir(),
      }),
      material: runMaterial.options,
      scratchDir: antigravityScratchDir(),
      log: (message) => log.warn("follower_workspace_sweep_failed", { message }),
    }
  );
  resources.acquire("followerInstance", async () => {
    stopped = true;
    if (sendTimer) clearTimeout(sendTimer);
    instance.close();
    // `actorIds` now stays populated until a started run has finished its
    // terminal local accounting. A provider that ignores interruption cannot
    // keep an open local row past the database disposer.
    const drain = await instance.waitForQuiescence(5000);
    const abandonReason = drain.quiesced
      ? "follower shutdown accounting reconciliation"
      : "follower shutdown drain timed out";
    try {
      // A terminal write can fail after a provider has unwound and removed its
      // Actor from the instance. Reconcile open local rows even after a
      // quiescent drain; the transport is already stopped, so the durable row
      // and local log are the shutdown receipt.
      const markedInterrupted = repos.actorRuns.abandonOpen(abandonReason);
      if (!drain.quiesced) {
        log.warn("follower_shutdown_drain_timed_out", {
          ...drain,
          markedInterrupted,
        });
      } else if (markedInterrupted > 0) {
        log.error("follower_shutdown_accounting_reconciled", {
          ...drain,
          markedInterrupted,
        });
      }
    } catch (err) {
      // The database disposer will run after this resource regardless. This
      // is the only observable receipt when the reconciliation itself cannot
      // persist because event transport has already stopped.
      log.error("follower_shutdown_accounting_reconciliation_failed", {
        ...drain,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // 3. Register with leader and reconcile peer state
  const registerWithLeader = async (): Promise<boolean> => {
    try {
      const reg = await post<{
        session: string;
        protocolVersion: number;
        leaderToken?: string;
        eventTransfer?: EventTransferCapability;
        boundedExecution?: BoundedExecutionCapability;
        workspaceSweep?: WorkspaceSweepCapability;
        commandAck?: CommandAckNegotiated;
        instanceExecution?: { version: number };
      }>("/register", {
        platform: process.platform,
        pid: process.pid,
        generation,
        protocolVersion: INSTANCE_PROTOCOL_VERSION,
        // The leader's update reconciliation compares this with its target.
        ...(release.runningSha ? { commitSha: release.runningSha } : {}),
        boundedExecution: runMaterial.offer,
        workspaceSweep: WORKSPACE_SWEEP_CAPABILITY,
        // The active `rusa start` follower supports the negotiated upload
        // file operation; the leader dispatches it only after this offer.
        chatAttachmentUpload: CHAT_ATTACHMENT_UPLOAD_CAPABILITY,
        commandAck: COMMAND_ACK_CAPABILITY,
        instanceExecution: INSTANCE_EXECUTION_CAPABILITY,
      });
      if (reg.protocolVersion !== INSTANCE_PROTOCOL_VERSION) {
        log.warn("follower_protocol_mismatch", {
          expected: INSTANCE_PROTOCOL_VERSION,
          received: reg.protocolVersion,
        });
        return false;
      }
      if (leaderToken && reg.leaderToken && reg.leaderToken !== leaderToken) {
        // A different leader incarnation must never receive events queued for
        // the old one. `session` alone is not an incarnation fence.
        eventQueue.clear();
        log.info("follower_leader_restarted_fencing_pending_events", {
          oldLeaderToken: leaderToken,
          newLeaderToken: reg.leaderToken,
        });
      }
      session = reg.session;
      if (reg.leaderToken) leaderToken = reg.leaderToken;
      commandAck.onRegister(reg.commandAck);
      runMaterial.accept(reg.boundedExecution);
      executionEnabled = reg.instanceExecution?.version === INSTANCE_EXECUTION_CAPABILITY.version;
      eventTransfer = httpEventTransferSender(
        reg.eventTransfer,
        (fragment) => request("/events/transfer", fragment),
        (message, status) => new FollowerHttpError(message, status)
      );
      // A registration answered after shutdown began still holds a leader
      // session. Keep it for the peer disposer to unregister; start nothing.
      if (stopped) return false;
      instance.markReconciled();
      log.info("follower_registered_and_reconciled", {
        leader: leaderUrl.origin,
        session,
        instanceId: identity.instanceId,
      });
      return true;
    } catch (err) {
      log.warn("follower_registration_failed", {
        err: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  };

  resources.acquire("followerPeer", async () => {
    stopped = true;
    // Join the loop before unregistering: no poll answered after this point
    // dispatches, and a registration still in flight has recorded its session.
    stopPolling.abort();
    await polling;
    if (session) {
      await post("/unregister", {}).catch(() => {});
    }
  });

  const onSignal = async () => {
    await resources.close();
    process.exit(0);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  resources.acquire("signalListeners", () => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  });

  const restart = async (code: number): Promise<void> => {
    if (sendTimer) clearTimeout(sendTimer);
    sendTimer = undefined;
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      flush(),
      new Promise<void>((resolveTimeout) => {
        flushTimer = setTimeout(resolveTimeout, RESTART_FLUSH_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(flushTimer);
    log.info("follower_update_restarting", { code });
    await resources.close();
    process.exit(code);
  };

  const handleUpdate = async (command: FollowerUpdateCommand): Promise<void> => {
    log.info("follower_update_received", {
      updateId: command.updateId,
      targetSha: command.targetSha,
      branch: command.branch,
    });
    const source = release.update;
    if ("unavailable" in source) {
      // Never silently drop an authenticated update command.
      log.warn("follower_update_unavailable", {
        updateId: command.updateId,
        error: source.unavailable,
      });
      emit("$instance", {
        type: "update_status",
        updateId: command.updateId,
        status: "failed",
        error: source.unavailable,
      });
      return;
    }
    const updateLog = log.child({ component: "follower-update" });
    await executeFollowerUpdate(
      {
        updateId: command.updateId,
        targetSha: command.targetSha,
        branch: command.branch,
        drainTimeoutMs: source.drainTimeoutMs,
        // The checkout can reach the target without this process running it.
        runningSha: release.runningSha ?? null,
      },
      {
        git: source.git,
        build: source.build,
        drain: {
          drain: async (timeoutMs) => {
            instance.beginDrain();
            const outcome = await instance.waitForQuiescence(timeoutMs);
            log.info("follower_update_drain_complete", outcome);
            return outcome;
          },
        },
        emitter: { emitStatus: (statusEvent) => emit("$instance", statusEvent) },
        exit: restart,
        log: (message) => updateLog.info("follower_update_progress", { message }),
      }
    );
    await flush();
  };

  // Register only once the startup probe has settled. Shutdown releases this
  // peer before the probe resource, so stop waiting when polling stops; callers
  // check `stopped` before registering.
  const startupCatalogsOrStop = () =>
    Promise.race([
      startupCatalogs,
      new Promise<void>((resolve) => {
        if (stopPolling.signal.aborted) resolve();
        else stopPolling.signal.addEventListener("abort", () => resolve(), { once: true });
      }),
    ]);

  const startPolling = () => {
    polling = (async () => {
      await startupCatalogsOrStop();
      let backoffMs = 500;
      while (!stopped) {
        if (!session) {
          const ok = await registerWithLeader();
          if (stopped) break;
          if (!ok) {
            await pause(backoffMs);
            backoffMs = Math.min(backoffMs * 2, 10_000);
            continue;
          }
          backoffMs = 500;
        }
        try {
          if (eventQueue.hasPending && !eventQueue.isFlushing) void flush();
          const commands = await post<FollowerCommand[]>(
            "/poll",
            { parkedEvent: eventQueue.parkedHead ?? null, ...commandAck.pollBody() },
            AbortSignal.any([AbortSignal.timeout(25_000), stopPolling.signal])
          );
          if (stopped) break;
          commandAck.processBatch(commands, (command) => {
            if ("actorId" in command) {
              instance.dispatch(command);
            } else if (command.type === "workspaceSweep") {
              instance.sweepWorkspaces(command.actors);
            } else if (command.type === "update") {
              void handleUpdate(command);
            }
          });
          backoffMs = 500;
        } catch (err) {
          if (stopped) break;
          if (err instanceof FollowerHttpError && err.status === 410) {
            log.info("follower_session_expired", { leader: leaderUrl.origin });
            session = "";
          } else {
            // As in the retained follower entry point: back off exponentially
            // while the leader keeps failing polls, and reset on the next success.
            log.warn("follower_poll_error", { err, retryInMs: backoffMs });
            await pause(backoffMs);
            backoffMs = Math.min(backoffMs * 2, 10_000);
          }
        }
      }
    })();
  };

  if (opts?.e2e?.onFollowerReady) {
    if (opts.e2e.connectPeer !== false) {
      await startupCatalogsOrStop();
      if (stopped) {
        // A signal closed the scope during the startup probe. The peer
        // disposer has already run, so a session registered now would leak.
        log.info("follower_stopped_before_registration", { leader: leaderUrl.origin });
        return;
      }
      const ok = await registerWithLeader();
      if (!ok) {
        throw new Error(`Follower e2e registration with leader ${leaderUrl.origin} failed`);
      }
    }
    opts.e2e.onFollowerReady({
      instance,
      instanceIdentity: identity,
      shutdown: async () => {
        await resources.close();
      },
    });
    if (opts.e2e.followerPolling) startPolling();
    return;
  }

  // Normal daemon mode: register with leader and start poll loop
  startPolling();
}
