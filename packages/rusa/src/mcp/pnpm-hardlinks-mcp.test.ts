import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pnpmStoreFileForContent } from "../pnpm/hardlinks.js";
import { InMemoryActorRepository } from "../repositories/in-memory-actor-repository.js";
import {
  createPnpmHardlinksMcpServer,
  PNPM_HARDLINKS_MCP_NAME,
  type PnpmHardlinksToolDeps,
  PnpmRelinkBusyError,
  runForceRelinkWorkers,
} from "./pnpm-hardlinks-mcp.js";

// A pass-through `link`, so a test can act right after a file was hashed and
// its store link is being staged. With no hook set it is the real call.
const linkHook = vi.hoisted(() => ({ current: null as null | (() => void) }));
vi.mock("node:fs/promises", async () => {
  // `importOriginal` yields an empty namespace for this builtin here; the same
  // functions are reachable as `node:fs`'s `promises`.
  const actual = (await vi.importActual<typeof import("node:fs")>("node:fs")).promises;
  const link = async (...args: Parameters<typeof actual.link>) => {
    linkHook.current?.();
    await actual.link(...args);
  };
  return { ...actual, default: { ...actual, link }, link };
});

async function connect(server: McpServer): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientTransport);
  return client;
}

function textOf(result: CallToolResult): string {
  const first = result.content[0];
  return first && first.type === "text" ? first.text : "";
}

describe("pnpm hardlinks MCP", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    linkHook.current = null;
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /** `running` lists the workers with a run underway, read live when a function. */
  async function fixture(running: string[] | (() => Iterable<string>) = []): Promise<
    PnpmHardlinksToolDeps & {
      projectDir: string;
      storeDir: string;
      /** Outstanding holds per worker. */
      held: Map<string, number>;
      /** Called inside each release, before the hold count drops. */
      onRelease: { current: (workerId: string) => void };
    }
  > {
    const root = mkdtempSync(join(tmpdir(), "mc-pnpm-hardlinks-mcp-"));
    tempDirs.push(root);
    const workersDir = join(root, "workers");
    const workerDir = join(workersDir, "worker-1");
    const projectDir = join(workerDir, "repo");
    const packageDir = join(
      projectDir,
      "node_modules",
      ".pnpm",
      "left-pad@1.3.0",
      "node_modules",
      "left-pad"
    );
    const storeDir = join(root, "store", "v10");
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(join(projectDir, "node_modules", ".modules.yaml"), `storeDir: ${storeDir}\n`);
    mkdirSync(join(storeDir, "files"), { recursive: true });
    const file = join(packageDir, "index.js");
    writeFileSync(file, "module.exports = leftPad;\n");
    const storeFile = await pnpmStoreFileForContent(file, storeDir);
    mkdirSync(dirname(storeFile), { recursive: true });
    writeFileSync(storeFile, "module.exports = leftPad;\n");
    const registry = new InMemoryActorRepository();
    registry.upsert({
      id: "worker-1",
      charter: "test",
      parentId: "root",
      status: "active",
      createdAt: "2026-06-30T00:00:00.000Z",
    });
    const held = new Map<string, number>();
    const onRelease = { current: (_workerId: string) => {} };
    return {
      // Only "root" holds the pnpm-hardlinks capability in this fixture.
      hasCapability: (actorId: string, capability: string) =>
        actorId === "root" && capability === PNPM_HARDLINKS_MCP_NAME,
      workersDir,
      actors: registry,
      hasRunUnderway: (workerId: string) =>
        new Set(typeof running === "function" ? running() : running).has(workerId),
      holdRuns: (workerId: string) => {
        held.set(workerId, (held.get(workerId) ?? 0) + 1);
        return () => {
          onRelease.current(workerId);
          held.set(workerId, (held.get(workerId) ?? 0) - 1);
        };
      },
      projectDir,
      storeDir,
      held,
      onRelease,
    };
  }

  /** Adds `count` copied package files (each with its store file) to the fixture project. */
  async function addCopiedFiles(
    deps: { projectDir: string; storeDir: string },
    count: number
  ): Promise<string[]> {
    const packageDir = join(
      deps.projectDir,
      "node_modules",
      ".pnpm",
      "bulk@1.0.0",
      "node_modules",
      "bulk"
    );
    mkdirSync(packageDir, { recursive: true });
    const files: string[] = [];
    for (let i = 0; i < count; i++) {
      const file = join(packageDir, `f${i}.js`);
      const content = `module.exports = ${i};\n`;
      writeFileSync(file, content);
      const storeFile = await pnpmStoreFileForContent(file, deps.storeDir);
      mkdirSync(dirname(storeFile), { recursive: true });
      writeFileSync(storeFile, content);
      files.push(file);
    }
    return files;
  }

  it("keeps timers and concurrent requests progressing during a dry-run scan (#1379)", async () => {
    // The incident's call was a dry run; this is its path, on a small tree.
    const deps = await fixture();
    const files = await addCopiedFiles(deps, 40);
    let ticks = 0;
    let ticking = true;
    const tick = () => {
      if (!ticking) return;
      ticks += 1;
      setImmediate(tick);
    };
    // A concurrent "health" request: answered on the next loop turn unless the
    // loop is held by the scan.
    let healthAnsweredDuringScan = false;
    let scanFinished = false;
    try {
      setImmediate(tick);
      setImmediate(() => {
        healthAnsweredDuringScan = !scanFinished;
      });
      const summary = await runForceRelinkWorkers(deps, { dryRun: true });
      expect(summary[0]?.projects[0]).toEqual(
        expect.objectContaining({ scanned: 41, relinked: 41, failed: 0 })
      );
    } finally {
      scanFinished = true;
      ticking = false;
    }

    expect(healthAnsweredDuringScan).toBe(true);
    // Not one lucky yield: the loop turned over throughout the per-file work.
    expect(ticks).toBeGreaterThanOrEqual(files.length);
  });

  it("skips workers with active runs", async () => {
    const deps = await fixture(["worker-1"]);
    const file = join(
      deps.projectDir,
      "node_modules",
      ".pnpm",
      "left-pad@1.3.0",
      "node_modules",
      "left-pad",
      "index.js"
    );
    const before = statSync(file);

    expect(await runForceRelinkWorkers(deps, { dryRun: false })).toEqual([
      { workerId: "worker-1", skipped: "run in progress", projects: [] },
    ]);
    const after = statSync(file);
    expect(after.dev).toBe(before.dev);
    expect(after.ino).toBe(before.ino);
    expect(after.nlink).toBe(1);
  });

  it("relinks idle worker package copies through the host plane", async () => {
    const deps = await fixture();

    const summary = await runForceRelinkWorkers(deps, { dryRun: false });

    expect(summary[0]?.projects[0]).toEqual(
      expect.objectContaining({
        projectDir: deps.projectDir,
        scanned: 1,
        relinked: 1,
        failed: 0,
        invariantProblems: 0,
      })
    );
  });

  it("refuses callers without the pnpm-hardlinks capability", async () => {
    const deps = await fixture();
    const client = await connect(createPnpmHardlinksMcpServer(deps, "worker-1"));

    const result = textOf(
      (await client.callTool({
        name: "force_relink_workers",
        arguments: { dry_run: true },
      })) as CallToolResult
    );

    expect(result).toBe(
      "'pnpm-hardlinks' requires the 'pnpm-hardlinks' capability — refusing to run it for 'worker-1'."
    );
  });

  it("reports already-linked files without rewriting them", async () => {
    const deps = await fixture();
    const file = join(
      deps.projectDir,
      "node_modules",
      ".pnpm",
      "left-pad@1.3.0",
      "node_modules",
      "left-pad",
      "index.js"
    );
    const storeFile = await pnpmStoreFileForContent(file, deps.storeDir);
    unlinkSync(file);
    linkSync(storeFile, file);

    const summary = await runForceRelinkWorkers(deps, { dryRun: false });

    expect(summary[0]?.projects[0]).toEqual(
      expect.objectContaining({
        relinked: 0,
        alreadyLinked: 1,
        invariantProblems: 0,
      })
    );
  });

  it("is idempotent after relinking copied files", async () => {
    const deps = await fixture();

    expect((await runForceRelinkWorkers(deps, { dryRun: false }))[0]?.projects[0]).toEqual(
      expect.objectContaining({
        relinked: 1,
        alreadyLinked: 0,
        invariantProblems: 0,
      })
    );
    expect((await runForceRelinkWorkers(deps, { dryRun: false }))[0]?.projects[0]).toEqual(
      expect.objectContaining({
        relinked: 0,
        alreadyLinked: 1,
        invariantProblems: 0,
      })
    );
  });

  it("treats missing-store files as benign — reclaim succeeds without throwing ", async () => {
    const deps = await fixture();
    const file = join(
      deps.projectDir,
      "node_modules",
      ".pnpm",
      "left-pad@1.3.0",
      "node_modules",
      "left-pad",
      "index.js"
    );
    // Content is no longer in the shared CAS → the file can't be hardlinked, but that's benign
    // (unlinkable, not a failure). A clean reclaim must return success, not throw.
    unlinkSync(await pnpmStoreFileForContent(file, deps.storeDir));

    const summary = await runForceRelinkWorkers(deps, { dryRun: false });
    expect(summary[0]?.projects[0]).toEqual(
      expect.objectContaining({ missingStoreFile: 1, failed: 0, invariantProblems: 0 })
    );
  });

  it("holds the worker through its last rename and invariant check, past a caller timeout (#1379)", async () => {
    const reads: Array<number | undefined> = [];
    let callerGivesUp!: () => void;
    const callerTimeout = new Promise<string>((resolve) => {
      callerGivesUp = () => resolve("caller-timeout");
    });
    let deps!: Awaited<ReturnType<typeof fixture>>;
    // The caller gives up at the idle check, before any file is touched.
    deps = await fixture(() => {
      reads.push(deps.held.get("worker-1"));
      callerGivesUp();
      return [];
    });
    const files = await addCopiedFiles(deps, 20);
    let linkedAtRelease: boolean[] = [];
    deps.onRelease.current = () => {
      linkedAtRelease = files.map((file) => statSync(file).nlink > 1);
    };

    const scan = runForceRelinkWorkers(deps, { dryRun: false });
    const callerSaw = await Promise.race([scan.then(() => "settled"), callerTimeout]);
    expect(callerSaw).toBe("caller-timeout");
    expect(deps.held.get("worker-1")).toBe(1);

    const summary = await scan;
    expect(summary[0]?.projects[0]).toEqual(
      expect.objectContaining({ relinked: 21, failed: 0, invariantProblems: 0 })
    );
    // A write pass reads liveness once, under the hold, and then relies on the
    // hold alone; the hold outlived every rename and the invariant sample.
    expect(reads).toEqual([1]);
    expect(linkedAtRelease).toEqual(files.map(() => true));
    expect(deps.held.get("worker-1")).toBe(0);
  });

  it("holds before the idle check and releases a worker it finds running (#1379)", async () => {
    let deps!: Awaited<ReturnType<typeof fixture>>;
    const heldAtCheck: Array<number | undefined> = [];
    deps = await fixture(() => {
      heldAtCheck.push(deps.held.get("worker-1"));
      return ["worker-1"];
    });
    expect(await runForceRelinkWorkers(deps, { dryRun: false })).toEqual([
      { workerId: "worker-1", skipped: "run in progress", projects: [] },
    ]);
    expect(heldAtCheck).toEqual([1]);
    expect(deps.held.get("worker-1")).toBe(0);
  });

  it("fails loudly on a genuine not-same-inode invariant problem", async () => {
    const deps = await fixture();
    const file = join(
      deps.projectDir,
      "node_modules",
      ".pnpm",
      "left-pad@1.3.0",
      "node_modules",
      "left-pad",
      "index.js"
    );
    // Give the copied file nlink>1 (so the relink fast-path skips it) while it still points at the
    // WRONG inode (its own copy, not the store) → a real not-same-inode corruption the gate must catch.
    linkSync(file, join(deps.projectDir, "decoy.js"));

    await expect(runForceRelinkWorkers(deps, { dryRun: false })).rejects.toThrow(
      /pnpm hardlink relink did not converge/
    );
    // The hold is released on the error path too.
    expect(deps.held.get("worker-1")).toBe(0);
  });

  it("a dry run takes no hold and creates no store (#1379)", async () => {
    const deps = await fixture();
    rmSync(deps.storeDir, { recursive: true, force: true });

    const summary = await runForceRelinkWorkers(deps, { dryRun: true });

    expect(summary[0]?.projects[0]).toEqual(
      expect.objectContaining({ scanned: 1, missingStoreFile: 1, failed: 0 })
    );
    expect(existsSync(deps.storeDir)).toBe(false);
    expect(deps.held.size).toBe(0);
  });

  it("a dry run stops reading a worker whose run starts, before its next project (#1379)", async () => {
    // Read 1 (the worker gate) sees the worker idle; the project gate sees its run.
    let reads = 0;
    const deps = await fixture(() => (reads++ === 0 ? [] : ["worker-1"]));

    expect(await runForceRelinkWorkers(deps, { dryRun: true })).toEqual([
      { workerId: "worker-1", skipped: "run started during maintenance", projects: [] },
    ]);
    expect(deps.held.size).toBe(0);
  });

  it("a dry run stops mid-project and reports partial counts when a run starts between files (#1379)", async () => {
    // Reads: worker gate (1), project gate (2), then one per file; the run
    // starts at read 6, after three files were counted.
    let reads = 0;
    const deps = await fixture(() => (++reads >= 6 ? ["worker-1"] : []));
    await addCopiedFiles(deps, 20);

    const [worker] = await runForceRelinkWorkers(deps, { dryRun: true });

    expect(worker?.skipped).toBe("run started during maintenance");
    expect(worker?.projects).toEqual([]);
    expect(worker?.interruptedProject).toEqual(
      expect.objectContaining({ projectDir: deps.projectDir, scanned: 3, failed: 0 })
    );
  });

  it("a dry run reports an interrupted invariant sample when a run starts during it (#1379)", async () => {
    // One file: reads 1-3 are the worker gate, project gate and the file; read
    // 4 is the first sampled file.
    let reads = 0;
    const deps = await fixture(() => (++reads >= 4 ? ["worker-1"] : []));

    expect(await runForceRelinkWorkers(deps, { dryRun: true })).toEqual([
      {
        workerId: "worker-1",
        skipped: "run started during maintenance",
        projects: [],
        interruptedProject: expect.objectContaining({ scanned: 1, relinked: 1, failed: 0 }),
      },
    ]);
  });

  it("a dry run does not report a project complete when a run starts during its last sampled file (#1379)", async () => {
    // One file: reads 1-3 are the worker gate, project gate and the file, read
    // 4 is the only sampled file's gate, and read 5, after that sample's
    // awaited reads, finds the run.
    let reads = 0;
    const deps = await fixture(() => (++reads >= 5 ? ["worker-1"] : []));

    expect(await runForceRelinkWorkers(deps, { dryRun: true })).toEqual([
      {
        workerId: "worker-1",
        skipped: "run started during maintenance",
        projects: [],
        interruptedProject: expect.objectContaining({ scanned: 1, relinked: 1, failed: 0 }),
      },
    ]);
  });

  it("reports a file vanishing under a dry run as the interruption when the worker's run is underway (#1379)", async () => {
    let reads = 0;
    const deps = await fixture();
    const file = join(
      deps.projectDir,
      "node_modules",
      ".pnpm",
      "left-pad@1.3.0",
      "node_modules",
      "left-pad",
      "index.js"
    );
    // Reads 1-2 are the worker and project gates. Read 3, the file's gate, is
    // still idle, but the worker's run removes the file before it is read
    // (ENOENT); read 4, after the error, finds the run underway.
    deps.hasRunUnderway = () => {
      reads += 1;
      if (reads === 3) unlinkSync(file);
      return reads >= 4;
    };

    expect(await runForceRelinkWorkers(deps, { dryRun: true })).toEqual([
      { workerId: "worker-1", skipped: "run started during maintenance", projects: [] },
    ]);
  });

  it("still surfaces a dry run's unrelated read error while the worker has a run (#1379)", async () => {
    // A directory where the manifest should be (EISDIR) is malformed whether or
    // not a run is underway, so concurrent liveness must not hide it.
    let reads = 0;
    const deps = await fixture(() => (++reads >= 3 ? ["worker-1"] : []));
    const manifest = join(deps.projectDir, "node_modules", ".modules.yaml");
    unlinkSync(manifest);
    mkdirSync(manifest);

    await expect(runForceRelinkWorkers(deps, { dryRun: true })).rejects.toThrow(/EISDIR/);
  });

  it("leaves a file alone when it changes between hashing and relinking (#1379)", async () => {
    const file = join(
      "node_modules",
      ".pnpm",
      "left-pad@1.3.0",
      "node_modules",
      "left-pad",
      "index.js"
    );
    const deps = await fixture();
    const path = join(deps.projectDir, file);
    // A writer outside the mesh changes the file after it was hashed, as its
    // store link is staged; the stat re-check before the rename must catch it.
    linkHook.current = () => {
      linkHook.current = null;
      writeFileSync(path, "module.exports = changedByAnotherWriter;\n");
    };

    await expect(runForceRelinkWorkers(deps, { dryRun: false })).rejects.toThrow(
      /did not converge[\s\S]*failed=1/
    );
    expect(readFileSync(path, "utf8")).toBe("module.exports = changedByAnotherWriter;\n");
    expect(statSync(path).nlink).toBe(1);
    expect(readdirSync(dirname(path)).filter((name) => name.includes("rusa-hardlink"))).toEqual([]);
  });

  it("releases each worker before the next, and starts no further worker once the caller cancels (#1379)", async () => {
    const deps = await fixture();
    mkdirSync(join(deps.workersDir, "worker-2"), { recursive: true });
    deps.actors.upsert({
      id: "worker-2",
      charter: "test",
      parentId: "root",
      status: "active",
      createdAt: "2026-06-30T00:00:00.000Z",
    });
    const caller = new AbortController();
    const heldAtRelease: Array<[string, number | undefined]> = [];
    deps.onRelease.current = (workerId) => {
      heldAtRelease.push([workerId, deps.held.get("worker-2")]);
      caller.abort(); // the caller gives up during worker-1's pass
    };

    const summary = await runForceRelinkWorkers(deps, { dryRun: false, signal: caller.signal });

    expect(summary.map((worker) => worker.workerId)).toEqual(["worker-1"]);
    expect(heldAtRelease).toEqual([["worker-1", undefined]]);
    expect(deps.held.get("worker-1")).toBe(0);
    expect(deps.held.has("worker-2")).toBe(false);
  });

  it("an MCP cancellation from the client reaches the handler, which starts no further worker (#1379)", async () => {
    const deps = await fixture();
    mkdirSync(join(deps.workersDir, "worker-2"), { recursive: true });
    deps.actors.upsert({
      id: "worker-2",
      charter: "test",
      parentId: "root",
      status: "active",
      createdAt: "2026-06-30T00:00:00.000Z",
    });
    const client = await connect(createPnpmHardlinksMcpServer(deps, "root"));
    const caller = new AbortController();
    // The client gives up during worker-1's pass. The SDK client sends
    // notifications/cancelled for the request (an abort and its own request
    // timeout share that path), and the server aborts the handler's signal.
    const liveness = deps.hasRunUnderway;
    deps.hasRunUnderway = (workerId) => {
      if (workerId === "worker-1") caller.abort();
      return liveness(workerId);
    };

    await expect(
      client.callTool({ name: "force_relink_workers", arguments: { dry_run: false } }, undefined, {
        signal: caller.signal,
      })
    ).rejects.toThrow();
    // Wait for the server-side scan to settle (the single-flight guard frees).
    await vi.waitFor(async () => {
      await expect(runForceRelinkWorkers(deps, { workerId: "none" })).rejects.toThrow(
        /no worker directory/
      );
    });

    expect(deps.held.get("worker-1")).toBe(0);
    expect(deps.held.has("worker-2")).toBe(false);
  });

  it("refuses a second scan while one is running (#1379)", async () => {
    const deps = await fixture();
    await addCopiedFiles(deps, 50);

    const first = runForceRelinkWorkers(deps, { dryRun: true });
    await expect(runForceRelinkWorkers(deps, { dryRun: true })).rejects.toBeInstanceOf(
      PnpmRelinkBusyError
    );
    expect((await first)[0]?.projects[0]).toEqual(
      expect.objectContaining({ scanned: 51, relinked: 51, failed: 0 })
    );
    // The guard releases once the scan settles.
    await expect(runForceRelinkWorkers(deps, { dryRun: true })).resolves.toHaveLength(1);
  });

  it("relinks only the named project, leaving a sibling project of the same worker untouched", async () => {
    const deps = await fixture();
    const siblingPackage = join(
      deps.workersDir,
      "worker-1",
      "other",
      "node_modules",
      ".pnpm",
      "left-pad@1.3.0",
      "node_modules",
      "left-pad"
    );
    mkdirSync(siblingPackage, { recursive: true });
    writeFileSync(
      join(deps.workersDir, "worker-1", "other", "node_modules", ".modules.yaml"),
      `storeDir: ${deps.storeDir}\n`
    );
    const siblingFile = join(siblingPackage, "index.js");
    writeFileSync(siblingFile, "module.exports = leftPad;\n");
    const siblingBefore = statSync(siblingFile);

    const summary = await runForceRelinkWorkers(deps, {
      dryRun: false,
      workerId: "worker-1",
      projectDir: deps.projectDir,
    });

    expect(summary).toEqual([
      {
        workerId: "worker-1",
        projects: [expect.objectContaining({ projectDir: deps.projectDir, relinked: 1 })],
      },
    ]);
    const siblingAfter = statSync(siblingFile);
    expect(siblingAfter.ino).toBe(siblingBefore.ino);
    expect(siblingAfter.nlink).toBe(1);
  });

  it("surfaces an unreadable workers dir or manifest instead of treating it as absent", async () => {
    const deps = await fixture();
    // Present but unreadable: a directory where the manifest file should be
    // (EISDIR), and a file where the workers dir should be (ENOTDIR). Only a
    // missing workers dir is an empty host.
    const manifest = join(deps.projectDir, "node_modules", ".modules.yaml");
    unlinkSync(manifest);
    mkdirSync(manifest);
    await expect(runForceRelinkWorkers(deps, { dryRun: true })).rejects.toThrow(/EISDIR/);

    rmSync(deps.workersDir, { recursive: true, force: true });
    await expect(runForceRelinkWorkers(deps, { dryRun: true })).resolves.toEqual([]);
    writeFileSync(deps.workersDir, "not a directory");
    await expect(runForceRelinkWorkers(deps, { dryRun: true })).rejects.toThrow(/ENOTDIR/);
  });

  it("limits a scan to one discovered project of one worker", async () => {
    const deps = await fixture();
    const otherWorker = join(deps.workersDir, "worker-2", "repo", "node_modules", ".pnpm");
    mkdirSync(otherWorker, { recursive: true });
    deps.actors.upsert({
      id: "worker-2",
      charter: "test",
      parentId: "root",
      status: "active",
      createdAt: "2026-06-30T00:00:00.000Z",
    });

    const summary = await runForceRelinkWorkers(deps, {
      dryRun: true,
      workerId: "worker-1",
      projectDir: deps.projectDir,
    });
    expect(summary).toEqual([
      {
        workerId: "worker-1",
        projects: [expect.objectContaining({ projectDir: deps.projectDir, relinked: 1 })],
      },
    ]);
    // The same project with a trailing separator is still that project.
    expect(
      await runForceRelinkWorkers(deps, {
        dryRun: true,
        workerId: "worker-1",
        projectDir: `${deps.projectDir}/`,
      })
    ).toEqual(summary);
    await expect(
      runForceRelinkWorkers(deps, { workerId: "worker-1", projectDir: deps.workersDir })
    ).rejects.toThrow(/no pnpm project/);
    await expect(runForceRelinkWorkers(deps, { workerId: "nope" })).rejects.toThrow(
      /no worker directory/
    );
    await expect(runForceRelinkWorkers(deps, { projectDir: deps.projectDir })).rejects.toThrow(
      /requires worker_id/
    );
  });
});
