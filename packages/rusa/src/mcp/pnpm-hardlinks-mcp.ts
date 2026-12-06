import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  checkPnpmHardlinks,
  ensurePnpmStoreDir,
  findPnpmProjects,
  isAbsent,
  relinkPnpmProject,
  resolvePnpmStoreDir,
} from "../pnpm/hardlinks.js";
import type { ActorRepository } from "../repositories/actor-repository.js";
import { toolError, toolOk } from "./result.js";
import { createMcpServer } from "./strict-server.js";

export const PNPM_HARDLINKS_MCP_NAME = "pnpm-hardlinks";

export interface PnpmHardlinksToolDeps {
  /**
   * Whether `actorId` currently holds `capability` as an active grant; the tool
   * runs only for a holder of {@link PNPM_HARDLINKS_MCP_NAME}.
   */
  hasCapability: (actorId: string, capability: string) => boolean;
  workersDir: string;
  actors: ActorRepository;
  /**
   * Whether the worker has a run queued, running, or past its final admission
   * (ActorMesh.hasRunUnderway). Synchronous.
   */
  hasRunUnderway: (workerId: string) => boolean;
  /**
   * Keep a worker from starting runs until the returned release is called
   * (ActorMesh.holdRuns). A write pass holds each worker for its whole pass, so
   * it stays idle through the last rename and the invariant check, even when
   * the MCP caller has already timed out.
   */
  holdRuns: (workerId: string) => () => void;
}

export interface WorkerRelinkSummary {
  workerId: string;
  skipped?: string;
  /**
   * Dry run only: counts for the project that was mid-pass when the worker got
   * a run (#1379). A dry run does not hold the worker, so it yields to arriving
   * work and stops reading its tree; this project's invariant sample is
   * unchecked.
   */
  interruptedProject?: {
    projectDir: string;
    scanned: number;
    relinked: number;
    alreadyLinked: number;
    missingStoreFile: number;
    failed: number;
  };
  projects: Array<{
    projectDir: string;
    scanned: number;
    relinked: number;
    alreadyLinked: number;
    missingStoreFile: number;
    failed: number;
    invariantProblems: number;
  }>;
}

export class PnpmRelinkInvariantError extends Error {
  constructor(readonly summaries: WorkerRelinkSummary[]) {
    const bad = summaries
      .flatMap((worker) =>
        worker.projects
          .filter((project) => project.failed > 0 || project.invariantProblems > 0)
          .map(
            (project) =>
              `${worker.workerId}:${project.projectDir} failed=${project.failed} missingStore=${project.missingStoreFile} invariantProblems=${project.invariantProblems}`
          )
      )
      .slice(0, 10)
      .join("\n");
    super(`pnpm hardlink relink did not converge\n${bad}`);
  }
}

async function workerIds(workersDir: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(workersDir);
  } catch (err) {
    // No workers dir means no workers; an unreadable one is an error, so an
    // operator never mistakes it for an empty host.
    if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") return [];
    throw err;
  }
  const ids: string[] = [];
  for (const entry of entries) {
    try {
      if ((await stat(join(workersDir, entry))).isDirectory()) ids.push(entry);
    } catch {
      /* vanished */
    }
  }
  return ids.sort();
}

/** A second scan was requested while one is still running. */
export class PnpmRelinkBusyError extends Error {
  constructor() {
    super(
      "a force_relink_workers scan is already running; retry after it finishes (a caller that timed out does not stop it)"
    );
  }
}

export interface ForceRelinkOptions {
  dryRun?: boolean;
  includeOrphans?: boolean;
  /** Limit the scan to this one worker directory. */
  workerId?: string;
  /**
   * Limit the scan to this one project of `workerId`: must equal a `projectDir`
   * that the scan itself discovers under that worker (as a previous summary
   * reports it), so no caller-chosen path outside the workers tree is touched.
   */
  projectDir?: string;
  /**
   * The caller's cancellation. Checked between workers only: a worker already
   * in its pass finishes it, but no further worker is started once the caller
   * has gone.
   */
  signal?: AbortSignal;
}

// One scan per process. Before #1379 a scan held the event loop, so scans could
// never overlap; now that it yields, overlapping scans would race on the same
// files and temporary link names.
let scanInFlight = false;

export async function runForceRelinkWorkers(
  deps: PnpmHardlinksToolDeps,
  opts?: ForceRelinkOptions
): Promise<WorkerRelinkSummary[]> {
  if (opts?.projectDir !== undefined && opts.workerId === undefined) {
    throw new Error("project_dir requires worker_id");
  }
  if (scanInFlight) throw new PnpmRelinkBusyError();
  scanInFlight = true;
  try {
    return await scanWorkers(deps, opts);
  } finally {
    scanInFlight = false;
  }
}

async function scanWorkers(
  deps: PnpmHardlinksToolDeps,
  opts: ForceRelinkOptions | undefined
): Promise<WorkerRelinkSummary[]> {
  const dryRun = opts?.dryRun ?? true;
  const activeIds = new Set(
    deps.actors
      .list()
      .filter((record) => record.status === "active")
      .map((record) => record.id)
  );
  const summaries: WorkerRelinkSummary[] = [];

  let ids = await workerIds(deps.workersDir);
  if (opts?.workerId !== undefined) {
    if (!ids.includes(opts.workerId)) {
      throw new Error(`no worker directory '${opts.workerId}' under the workers dir`);
    }
    ids = [opts.workerId];
  }

  for (const workerId of ids) {
    if (opts?.signal?.aborted) break;
    if (!activeIds.has(workerId) && opts?.includeOrphans !== true) {
      summaries.push({ workerId, skipped: "not active in registry", projects: [] });
      continue;
    }
    if (dryRun) {
      // A dry run changes nothing, so it takes no hold: arriving work runs at
      // once, and the scan stops reading that worker's tree.
      summaries.push(
        deps.hasRunUnderway(workerId)
          ? { workerId, skipped: "run in progress", projects: [] }
          : await dryRunWorker(deps, workerId, opts?.projectDir)
      );
      continue;
    }
    // Hold first, then look. Once held, every later admission is refused, and
    // hasRunUnderway counts a run admitted just before the hold, so an idle
    // answer here means the worker stays idle until release.
    const release = deps.holdRuns(workerId);
    try {
      summaries.push(
        deps.hasRunUnderway(workerId)
          ? { workerId, skipped: "run in progress", projects: [] }
          : await relinkWorker(deps, workerId, opts?.projectDir)
      );
    } finally {
      // Released before the next worker is taken.
      release();
    }
  }

  if (
    !dryRun &&
    summaries.some((worker) =>
      worker.projects.some((project) => project.failed > 0 || project.invariantProblems > 0)
    )
  ) {
    throw new PnpmRelinkInvariantError(summaries);
  }

  return summaries;
}

async function selectProjects(
  deps: PnpmHardlinksToolDeps,
  workerId: string,
  onlyProjectDir: string | undefined
): Promise<string[]> {
  const projectDirs = await findPnpmProjects(join(deps.workersDir, workerId));
  if (onlyProjectDir === undefined) return projectDirs;
  const wanted = resolve(onlyProjectDir);
  const match = projectDirs.find((dir) => resolve(dir) === wanted);
  if (match === undefined) {
    throw new Error(`no pnpm project '${onlyProjectDir}' found under worker '${workerId}'`);
  }
  return [match];
}

function invariantProblemCount(problems: Array<{ reason: string }>): number {
  // Missing-store files (content not in the shared CAS, so not linkable) are
  // benign, not failures: a clean reclaim must return success. Only real
  // problems (not-linked after relink, not-same-inode) count.
  return problems.filter((problem) => problem.reason !== "missing-store-file").length;
}

/** Write pass. The caller holds the worker's runs for the whole call. */
async function relinkWorker(
  deps: PnpmHardlinksToolDeps,
  workerId: string,
  onlyProjectDir: string | undefined
): Promise<WorkerRelinkSummary> {
  const summary: WorkerRelinkSummary = { workerId, projects: [] };
  for (const projectDir of await selectProjects(deps, workerId, onlyProjectDir)) {
    const storeDir = await resolvePnpmStoreDir(projectDir);
    await ensurePnpmStoreDir(storeDir);
    const relink = await relinkPnpmProject({ projectDir, storeDir, dryRun: false });
    const invariant = await checkPnpmHardlinks({ projectDir, storeDir, sampleLimit: 64 });
    summary.projects.push({
      projectDir,
      scanned: relink.scanned,
      relinked: relink.relinked,
      alreadyLinked: relink.alreadyLinked,
      missingStoreFile: relink.missingStoreFile,
      failed: relink.failed,
      invariantProblems: invariantProblemCount(invariant.problems),
    });
  }
  return summary;
}

/**
 * Dry run: read-only (it does not create a missing store) and unheld. It reads
 * liveness before each project, file and sampled file, and once more before a
 * project counts as complete, and stops when a read observes a run underway. A
 * run that starts and ends between two reads goes unseen; the result reports
 * observed overlap, not its absence. A path that vanished (ENOENT/ENOTDIR) while
 * a run is observed is reported as the interruption too, with the project and
 * its counts so far; any other error propagates.
 */
async function dryRunWorker(
  deps: PnpmHardlinksToolDeps,
  workerId: string,
  onlyProjectDir: string | undefined
): Promise<WorkerRelinkSummary> {
  const summary: WorkerRelinkSummary = { workerId, projects: [] };
  const shouldStop = () => deps.hasRunUnderway(workerId);
  let current: WorkerRelinkSummary["interruptedProject"];
  const interrupted = (): WorkerRelinkSummary => {
    summary.skipped = "run started during maintenance";
    if (current) summary.interruptedProject = current;
    return summary;
  };

  try {
    for (const projectDir of await selectProjects(deps, workerId, onlyProjectDir)) {
      if (shouldStop()) return interrupted();
      // Named before any read, so an interruption is attributed to its project.
      current = {
        projectDir,
        scanned: 0,
        relinked: 0,
        alreadyLinked: 0,
        missingStoreFile: 0,
        failed: 0,
      };
      const storeDir = await resolvePnpmStoreDir(projectDir);
      const relink = await relinkPnpmProject({ projectDir, storeDir, dryRun: true, shouldStop });
      current = {
        projectDir,
        scanned: relink.scanned,
        relinked: relink.relinked,
        alreadyLinked: relink.alreadyLinked,
        missingStoreFile: relink.missingStoreFile,
        failed: relink.failed,
      };
      if (relink.stopped) return interrupted();
      const invariant = await checkPnpmHardlinks({
        projectDir,
        storeDir,
        sampleLimit: 64,
        shouldStop,
      });
      // The last sample's reads may overlap a run that started after its gate.
      if (invariant.stopped || shouldStop()) return interrupted();
      summary.projects.push({
        ...current,
        invariantProblems: invariantProblemCount(invariant.problems),
      });
      current = undefined;
    }
  } catch (err) {
    if (isAbsent(err) && shouldStop()) return interrupted();
    throw err;
  }
  return summary;
}

export function createPnpmHardlinksMcpServer(
  deps: PnpmHardlinksToolDeps,
  selfId: string
): McpServer {
  const server = createMcpServer({ name: PNPM_HARDLINKS_MCP_NAME, version: "0.1.0" });

  // The description carries only what a caller needs to choose arguments. The
  // operator-facing mechanics (#1379):
  // - A dry run holds no runs and stops reading a worker that gets one.
  // - A write pass holds the worker's runs through its last rename and invariant
  //   sample, even after the caller times out; work arriving meanwhile runs after.
  // - Workers go one at a time, each released before the next. An MCP
  //   cancellation (notifications/cancelled, also sent by the SDK client on its
  //   own request timeout) stops the scan between workers; a caller that stops
  //   waiting without sending one does not.
  // - Every call lists the workers dir and stats each entry; worker_id limits
  //   project discovery, project_dir limits hashing, relinking and sampling.
  server.registerTool(
    "force_relink_workers",
    {
      title: "Relink idle worker pnpm package files",
      description:
        "Host maintenance (requires the 'pnpm-hardlinks' capability): relink idle workers' node_modules package files to the shared pnpm store. Defaults to dry-run, which only reads and reports a worker as interrupted when it observes a run underway. Skips workers with a run queued or in progress; a write pass delays a worker's new runs until that worker's pass ends. Every call lists the workers dir; worker_id limits project discovery to one worker, and project_dir (with worker_id) limits file work to one project. Cancellation applies between workers. A call made while a scan is running is refused. Counts are files, not bytes reclaimed.",
      inputSchema: {
        dry_run: z
          .boolean()
          .optional()
          .describe("Report what would be relinked without changing files. Defaults true."),
        include_orphans: z
          .boolean()
          .optional()
          .describe("Also inspect worker directories missing from the active registry."),
        worker_id: z.string().optional().describe("Limit the scan to this one worker directory."),
        project_dir: z
          .string()
          .optional()
          .describe(
            "With worker_id: limit the scan to this one project, given as the projectDir a previous summary reported."
          ),
      },
    },
    async ({ dry_run, include_orphans, worker_id, project_dir }, extra) => {
      try {
        if (!deps.hasCapability(selfId, PNPM_HARDLINKS_MCP_NAME)) {
          return toolError(
            `'${PNPM_HARDLINKS_MCP_NAME}' requires the '${PNPM_HARDLINKS_MCP_NAME}' capability — refusing to run it for '${selfId}'.`
          );
        }
        return toolOk(
          await runForceRelinkWorkers(deps, {
            dryRun: dry_run ?? true,
            includeOrphans: include_orphans ?? false,
            workerId: worker_id,
            projectDir: project_dir,
            signal: extra.signal,
          })
        );
      } catch (err) {
        return toolError(err);
      }
    }
  );

  return server;
}
