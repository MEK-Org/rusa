import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  checkPnpmHardlinks,
  ensurePnpmStoreDir,
  findPnpmProjects,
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
  runningThreadIds: () => Iterable<string>;
}

export interface WorkerRelinkSummary {
  workerId: string;
  skipped?: string;
  /**
   * Counts for the project that was mid-pass when the worker's run started
   * (#1379). Its invariant was deliberately not sampled: the worker is no
   * longer idle, so the scan stops touching it.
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
          .concat(
            worker.interruptedProject && worker.interruptedProject.failed > 0
              ? [{ ...worker.interruptedProject, invariantProblems: 0 }]
              : []
          )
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
  } catch {
    return [];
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
  // Read live, not once: the scan yields between files, so a worker can start a
  // run after the scan began. It is re-checked before each project and before
  // each file is counted or changed.
  const isRunning = (workerId: string) => new Set(deps.runningThreadIds()).has(workerId);
  const summaries: WorkerRelinkSummary[] = [];

  let ids = await workerIds(deps.workersDir);
  if (opts?.workerId !== undefined) {
    if (!ids.includes(opts.workerId)) {
      throw new Error(`no worker directory '${opts.workerId}' under the workers dir`);
    }
    ids = [opts.workerId];
  }

  for (const workerId of ids) {
    const workerDir = join(deps.workersDir, workerId);
    if (isRunning(workerId)) {
      summaries.push({ workerId, skipped: "run in progress", projects: [] });
      continue;
    }
    if (!activeIds.has(workerId) && opts?.includeOrphans !== true) {
      summaries.push({ workerId, skipped: "not active in registry", projects: [] });
      continue;
    }

    let projectDirs = await findPnpmProjects(workerDir);
    if (opts?.projectDir !== undefined) {
      if (!projectDirs.includes(opts.projectDir)) {
        throw new Error(`no pnpm project '${opts.projectDir}' found under worker '${workerId}'`);
      }
      projectDirs = [opts.projectDir];
    }

    const summary: WorkerRelinkSummary = { workerId, projects: [] };
    for (const projectDir of projectDirs) {
      if (isRunning(workerId)) {
        summary.skipped = "run started during maintenance";
        break;
      }
      const storeDir = await resolvePnpmStoreDir(projectDir);
      await ensurePnpmStoreDir(storeDir);
      const relink = await relinkPnpmProject({
        projectDir,
        storeDir,
        dryRun,
        shouldStop: () => isRunning(workerId),
      });
      if (relink.stopped || isRunning(workerId)) {
        summary.skipped = "run started during maintenance";
        summary.interruptedProject = {
          projectDir,
          scanned: relink.scanned,
          relinked: relink.relinked,
          alreadyLinked: relink.alreadyLinked,
          missingStoreFile: relink.missingStoreFile,
          failed: relink.failed,
        };
        break;
      }
      const invariant = await checkPnpmHardlinks({ projectDir, storeDir, sampleLimit: 64 });
      summary.projects.push({
        projectDir,
        scanned: relink.scanned,
        relinked: relink.relinked,
        alreadyLinked: relink.alreadyLinked,
        missingStoreFile: relink.missingStoreFile,
        failed: relink.failed,
        // ISSUE_NUM: missing-store files (content not in the shared CAS → unlinkable) are benign,
        // not failures — exclude them from the convergence signal so a clean reclaim returns
        // success. Only real problems (not-linked after relink / not-same-inode) count here.
        invariantProblems: invariant.problems.filter((p) => p.reason !== "missing-store-file")
          .length,
      });
    }
    summaries.push(summary);
  }

  if (
    !dryRun &&
    summaries.some(
      (worker) =>
        (worker.interruptedProject?.failed ?? 0) > 0 ||
        worker.projects.some((project) => project.failed > 0 || project.invariantProblems > 0)
    )
  ) {
    throw new PnpmRelinkInvariantError(summaries);
  }

  return summaries;
}

export function createPnpmHardlinksMcpServer(
  deps: PnpmHardlinksToolDeps,
  selfId: string
): McpServer {
  const server = createMcpServer({ name: PNPM_HARDLINKS_MCP_NAME, version: "0.1.0" });

  server.registerTool(
    "force_relink_workers",
    {
      title: "Relink idle worker pnpm package files",
      description:
        "Host maintenance (requires the 'pnpm-hardlinks' capability): host-side relink of idle worker node_modules package files to the shared pnpm store. Skips workers with active runs and stops touching a worker whose run starts mid-scan; defaults to dry-run. One scan runs at a time; a call made while one is running is refused. Counts are files, not bytes reclaimed.",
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
    async ({ dry_run, include_orphans, worker_id, project_dir }) => {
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
          })
        );
      } catch (err) {
        return toolError(err);
      }
    }
  );

  return server;
}
