import {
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
import { afterEach, describe, expect, it } from "vitest";
import { pnpmStoreFileForContent } from "../pnpm/hardlinks.js";
import { InMemoryActorRepository } from "../repositories/in-memory-actor-repository.js";
import {
  createPnpmHardlinksMcpServer,
  PNPM_HARDLINKS_MCP_NAME,
  type PnpmHardlinksToolDeps,
  PnpmRelinkBusyError,
  runForceRelinkWorkers,
} from "./pnpm-hardlinks-mcp.js";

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
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  async function fixture(runningThreadIds: string[] | (() => Iterable<string>) = []): Promise<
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
      runningThreadIds:
        typeof runningThreadIds === "function" ? runningThreadIds : () => runningThreadIds,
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
    deps = await fixture(() => {
      reads.push(deps.held.get("worker-1"));
      if (reads.length === 5) callerGivesUp();
      return [];
    });
    const files = await addCopiedFiles(deps, 20);
    let linkedAtRelease: boolean[] = [];
    deps.onRelease.current = () => {
      linkedAtRelease = files.map((file) => statSync(file).nlink > 1);
    };

    const scan = runForceRelinkWorkers(deps, { dryRun: false });
    // The caller gives up while the scan is mid-pass; the worker stays held.
    const callerSaw = await Promise.race([scan.then(() => "settled"), callerTimeout]);
    expect(callerSaw).toBe("caller-timeout");
    expect(deps.held.get("worker-1")).toBe(1);

    const summary = await scan;
    expect(summary[0]?.projects[0]).toEqual(
      expect.objectContaining({ relinked: 21, failed: 0, invariantProblems: 0 })
    );
    // Every liveness read, from the first idle check to the last pre-rename
    // check, happened under the hold, and the hold outlived every rename.
    expect(reads.length).toBeGreaterThan(20);
    expect(reads.every((count) => count === 1)).toBe(true);
    expect(linkedAtRelease).toEqual(files.map(() => true));
    expect(deps.held.get("worker-1")).toBe(0);
  });

  it("releases the hold when a relink fails its invariant (#1379)", async () => {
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
    linkSync(file, join(deps.projectDir, "decoy.js"));
    await expect(runForceRelinkWorkers(deps, { dryRun: false })).rejects.toThrow(
      /did not converge/
    );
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
  });

  it("stops touching a worker whose run starts after the scan began (#1379)", async () => {
    // The first liveness read (the per-worker gate) sees the worker idle; every
    // later read sees its run, as if it started while the scan was suspended.
    let reads = 0;
    const deps = await fixture(() => (reads++ === 0 ? [] : ["worker-1"]));
    const files = await addCopiedFiles(deps, 5);

    const summary = await runForceRelinkWorkers(deps, { dryRun: false });

    expect(summary).toEqual([
      { workerId: "worker-1", skipped: "run started during maintenance", projects: [] },
    ]);
    for (const file of files) expect(statSync(file).nlink).toBe(1);
  });

  it("stops mid-project and reports partial counts when a run starts between files (#1379)", async () => {
    let files: string[] = [];
    // The worker's run starts as soon as the first relink has landed.
    const deps = await fixture(() =>
      files.some((file) => statSync(file).nlink > 1) ? ["worker-1"] : []
    );
    files = [
      join(
        deps.projectDir,
        "node_modules",
        ".pnpm",
        "left-pad@1.3.0",
        "node_modules",
        "left-pad",
        "index.js"
      ),
      ...(await addCopiedFiles(deps, 20)),
    ];

    const summary = await runForceRelinkWorkers(deps, { dryRun: false });

    const worker = summary[0];
    expect(worker?.skipped).toBe("run started during maintenance");
    expect(worker?.projects).toEqual([]);
    const partial = worker?.interruptedProject;
    expect(partial?.failed).toBe(0);
    expect(partial?.relinked).toBe(1);
    expect(partial?.scanned).toBeLessThan(21);
    // Every relink the summary claims happened, and nothing after the stop did.
    const linked = files.filter((file) => statSync(file).nlink > 1).length;
    expect(linked).toBe(partial?.relinked);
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
    let projectDir = "";
    let reads = 0;
    // Reads: worker gate, project gate, before the file, then after hashing it
    // (before the store link is staged). Simulate an outside writer there; the
    // stat re-check just before the rename must catch it.
    const deps = await fixture(() => {
      reads += 1;
      if (reads === 4)
        writeFileSync(join(projectDir, file), "module.exports = changedByAnotherWriter;\n");
      return [];
    });
    projectDir = deps.projectDir;

    await expect(runForceRelinkWorkers(deps, { dryRun: false })).rejects.toThrow(
      /did not converge[\s\S]*failed=1/
    );
    expect(readFileSync(join(projectDir, file), "utf8")).toBe(
      "module.exports = changedByAnotherWriter;\n"
    );
    expect(statSync(join(projectDir, file)).nlink).toBe(1);
  });

  // Liveness reads per file: worker gate (1), project gate (2), before the file
  // (3), after hashing and before the store link is staged at a temporary name
  // (4), and after the staged link and final stat, synchronously before the
  // rename is issued (5). These are the backstop behind the run hold, which the
  // fixture's stub records but does not enforce.
  it.each([
    { startsAtRead: 4, during: "hashing, before the store link is staged" },
    { startsAtRead: 5, during: "staging and the final stat, just before the rename" },
  ])("leaves the file untouched when a run starts during $during (#1379)", async ({
    startsAtRead,
  }) => {
    const file = join(
      "node_modules",
      ".pnpm",
      "left-pad@1.3.0",
      "node_modules",
      "left-pad",
      "index.js"
    );
    let reads = 0;
    const deps = await fixture(() => (++reads >= startsAtRead ? ["worker-1"] : []));
    const path = join(deps.projectDir, file);
    const inode = statSync(path).ino;

    const summary = await runForceRelinkWorkers(deps, { dryRun: false });

    expect(summary).toEqual([
      {
        workerId: "worker-1",
        skipped: "run started during maintenance",
        projects: [],
        interruptedProject: expect.objectContaining({ scanned: 0, relinked: 0, failed: 0 }),
      },
    ]);
    expect(statSync(path).ino).toBe(inode);
    expect(statSync(path).nlink).toBe(1);
    expect(readFileSync(path, "utf8")).toBe("module.exports = leftPad;\n");
    expect(readdirSync(dirname(path)).filter((name) => name.includes("rusa-hardlink"))).toEqual([]);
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
