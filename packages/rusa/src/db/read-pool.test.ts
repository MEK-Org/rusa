// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import Database from "better-sqlite3";
import { build } from "tsup";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type DashboardDataDeps, handleMeshApiRequest } from "../dashboard/api.js";
import {
  attachDashboardPhaseClock,
  DashboardPhaseClock,
  runDashboardRequestScope,
} from "../dashboard/timing-phases.js";
import { createInboxMcpServer } from "../mcp/inbox-mcp.js";
import type { LogFields, Logger } from "../observability/logger.js";
import { closeDb, getDb, getMeshWriter, getRepositories, initDb, meshDbPath } from "./index.js";
import type { ReadTiming } from "./read-operations.js";
import {
  bundledReadWorker,
  DbReadPool,
  DbReadPoolClosedError,
  DbReadQueueFullError,
  DbReadUnavailableError,
  DbReadWorkerExitedError,
} from "./read-pool.js";

// These tests run the real pool, worker runtime, read-only connections and
// repositories against a real migrated database file (#1289). The worker is
// the production entry's runtime with two test operations added: `hold`, a
// database statement that occupies its connection for a given time, standing
// in for a long query; and `exit`, a worker that dies mid-request.

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, "..", "..");

const TEST_WORKER_SOURCE = (src: string) => `
import { parentPort, workerData } from "node:worker_threads";
import { READ_OPERATIONS } from ${JSON.stringify(join(src, "db/read-operations.ts"))};
import { openReadConnection, serveReads } from ${JSON.stringify(join(src, "db/read-worker-runtime.ts"))};

const db = openReadConnection(workerData.dbPath);
const pause = new Int32Array(new SharedArrayBuffer(4));
db.function("hold_ms", (ms) => {
  Atomics.wait(pause, 0, 0, Number(ms));
  return Number(ms);
});
const countObligations = () => db.prepare("SELECT COUNT(*) AS n FROM obligations").get().n;
if (!parentPort) throw new Error("not a worker");
serveReads(parentPort, db, {
  ...READ_OPERATIONS,
  hold: (_repos, input) => db.prepare("SELECT hold_ms(?) AS ms").get(input.ms).ms,
  countAcrossHold: (_repos, input) => {
    const before = countObligations();
    db.prepare("SELECT hold_ms(?)").get(input.ms);
    return { before, after: countObligations() };
  },
  exit: () => process.exit(7),
}, null);
`;

// A worker that speaks only the pool's protocol, for the pool's own lifecycle.
// It takes `dbPath` as a control directory: it records each start in `spawns`;
// `mode` makes it start normally, die before `ready` (`fail`), or wait for a
// `gate` file, report ready and exit soon after (`gated`) or keep serving
// (`held`); `build`, read as it starts, is the build it reports. `hold`
// answers after `ms`; `exit` dies mid-request.
const PROTOCOL_WORKER_SOURCE = `
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";

const dir = workerData.dbPath;
const control = (name) =>
  existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : null;
appendFileSync(join(dir, "spawns"), "x");
const mode = control("mode") ?? "ok";
const build = control("build");
if (mode === "fail") process.exit(1);
const serve = () => {
  parentPort.on("message", (request) => {
    if (request.op === "exit") process.exit(7);
    const answer = { type: "result", id: request.id, value: request.input.ms };
    setTimeout(() => parentPort.postMessage(answer), request.input.ms);
  });
  parentPort.postMessage({ type: "ready", build });
};
if (mode === "gated" || mode === "held") {
  const timer = setInterval(() => {
    if (!existsSync(join(dir, "gate"))) return;
    clearInterval(timer);
    serve();
    if (mode === "held") return;
    setTimeout(() => {
      appendFileSync(join(dir, "gated-exited"), "x");
      process.exit(3);
    }, 50);
  }, 10);
} else serve();
`;

/** The test worker's extra operations, which the production table does not name. */
interface TestReads {
  read(op: "hold", input: { ms: number }, onTiming?: (timing: ReadTiming) => void): Promise<number>;
  read(op: "countAcrossHold", input: { ms: number }): Promise<{ before: number; after: number }>;
  read(op: "exit", input: Record<string, never>): Promise<never>;
}
const testReads = (pool: DbReadPool) => pool as unknown as TestReads;

let home: string;
let buildDir: string;
/** Obligation owners: two user principals in the test database. */
let ownerA: string;
let ownerB: string;
let workerUrl: URL;
let protocolWorker: string;
const serviceActor = "service-context-actor";
const servicePeer = "service-context-peer";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A control directory for the protocol worker, removed after the test. */
function controlDir(): { dir: string; spawns: () => number; remove: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "rusa-read-pool-control-"));
  return {
    dir,
    spawns: () => readFileSync(join(dir, "spawns"), "utf8").length,
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** Largest gap between 5 ms ticks while `work` runs: how long the event loop was held. */
async function maxLoopGap<T>(work: () => Promise<T>): Promise<{ gap: number; value: T }> {
  let last = performance.now();
  let gap = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    gap = Math.max(gap, now - last);
    last = now;
  }, 5);
  try {
    const value = await work();
    gap = Math.max(gap, performance.now() - last);
    return { gap, value };
  } finally {
    clearInterval(timer);
  }
}

async function connectInbox(pool: DbReadPool) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createInboxMcpServer(
    { inbox: getRepositories().inbox, writer: getMeshWriter() },
    serviceActor,
    {
      select: (entryIds, obligationId) => ({
        entries: entryIds.map((id) => {
          const entry = getRepositories().inbox.read(serviceActor, id);
          if (!entry) throw new Error(`missing test entry ${id}`);
          return entry;
        }),
        focus: {
          primaryObligationId: obligationId ?? null,
          resolution: "explicit" as const,
          related: true,
          diagnostics: [],
          context: null,
        },
      }),
      selected: () => ["context-entry"],
      chatContext: {
        meshChat: {
          listForActor: (actorId, options) => pool.read("meshChatForActor", { actorId, options }),
        },
      },
      openQuestions: {
        resolveSenderPrincipal: (entry) =>
          entry.payload.type === "mesh.message" && entry.payload.fromId === servicePeer
            ? servicePeer
            : undefined,
        listOpenQuestions: () => ({
          obligations: [
            { id: "context-question", title: "Confirm the synthetic boundary" } as never,
          ],
          total: 1,
          hasMore: false,
        }),
        listArtifacts: () => [],
      },
    }
  );
  await server.connect(serverTransport);
  const client = new Client({ name: "read-pool-service-test", version: "0.0.0" });
  await client.connect(clientTransport);
  return { client, server };
}

function dataOf(result: CallToolResult): unknown {
  const first = result.content[0];
  return JSON.parse(first?.type === "text" ? first.text : "{}");
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "rusa-read-pool-"));
  initDb(home);
  const repos = getRepositories();
  const createdAt = new Date().toISOString();
  ownerA = repos.principals.createUser({ email: "a@example.test", createdAt }).id;
  ownerB = repos.principals.createUser({ email: "b@example.test", createdAt }).id;
  repos.obligations.create({ id: "root-a", title: "Root A", ownerId: ownerA });
  repos.obligations.create({
    id: "child-a",
    parentId: "root-a",
    title: "Child A",
    ownerId: ownerA,
  });

  // Bundled beside the package's node_modules so better-sqlite3 resolves.
  buildDir = join(packageRoot, "node_modules", ".cache", `read-pool-test-${process.pid}`);
  mkdirSync(buildDir, { recursive: true });
  const entry = join(buildDir, "test-read-worker.ts");
  writeFileSync(entry, TEST_WORKER_SOURCE(join(packageRoot, "src")));
  await build({
    entry: { "test-read-worker": entry },
    outDir: buildDir,
    format: ["esm"],
    target: "node20",
    external: ["better-sqlite3"],
    silent: true,
    clean: false,
  });
  workerUrl = pathToFileURL(join(buildDir, "test-read-worker.js"));
  protocolWorker = join(buildDir, "protocol-worker.mjs");
  writeFileSync(protocolWorker, PROTOCOL_WORKER_SOURCE);
}, 60_000);

afterAll(() => {
  closeDb();
  if (home) rmSync(home, { recursive: true, force: true });
  if (buildDir) rmSync(buildDir, { recursive: true, force: true });
});

const openPool = (
  options: { size?: number; maxQueued?: number; dbPath?: string; logger?: Logger } = {}
) => DbReadPool.open({ dbPath: meshDbPath(home), worker: workerUrl, ...options });

describe("DbReadPool", () => {
  it("control: the same long statement on the main thread holds the event loop", async () => {
    // Without this arm, the responsiveness test below could pass for a reason
    // other than the work having left the main thread.
    const db = new Database(meshDbPath(home), { readonly: true });
    const pause = new Int32Array(new SharedArrayBuffer(4));
    db.function("hold_ms", (ms) => {
      Atomics.wait(pause, 0, 0, Number(ms));
      return Number(ms);
    });
    try {
      const { gap } = await maxLoopGap(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        db.prepare("SELECT hold_ms(?)").get(800);
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(gap).toBeGreaterThanOrEqual(750);
    } finally {
      db.close();
    }
  });

  it("returns mesh conversation context after a busy reader without holding the loop (#1364)", async () => {
    const pool = await openPool({ size: 1 });
    const repos = getRepositories();
    repos.meshChat.record({
      id: "worker-context-inbound",
      ts: "2026-11-30T14:00:00.000Z",
      senderId: "context-peer",
      recipientId: "context-actor",
      body: "inbound",
    });
    repos.meshChat.record({
      id: "worker-context-outbound",
      ts: "2026-11-30T14:01:00.000Z",
      senderId: "context-actor",
      recipientId: "context-peer",
      body: "outbound",
    });
    try {
      const { gap, value } = await maxLoopGap(async () => {
        const blocked = testReads(pool).read("hold", { ms: 300 });
        await sleep(20);
        const context = pool.read("meshChatForActor", {
          actorId: "context-actor",
          options: { peerId: "context-peer", limit: 10 },
        });
        return { context: await context, held: await blocked };
      });

      expect(value.held).toBe(300);
      expect(value.context.map((row) => row.id)).toEqual([
        "worker-context-outbound",
        "worker-context-inbound",
      ]);
      expect(gap).toBeLessThan(200);
    } finally {
      await pool.close();
    }
  });

  it("keeps a large synthetic inbox selection responsive while its mesh context queues (#1364)", async () => {
    const pool = await openPool({ size: 1 });
    const repos = getRepositories();
    const db = getDb();
    // This exercises the real selection result against durable synthetic history,
    // but the separate worker hold is contention coverage, not a claim that the
    // observed production database delay has been reproduced.
    const syntheticHistoryRows = 30_000;
    const insert = db.prepare(
      `INSERT INTO mesh_chat
         (id, ts, sender_id, recipient_id, body, session_id, responsive, responsive_reason)
       VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL)`
    );
    db.transaction(() => {
      for (let i = 0; i < syntheticHistoryRows; i++) {
        insert.run(
          `synthetic-context-${i}`,
          `2026-11-01T00:${String(i % 60).padStart(2, "0")}.${String(i % 1000).padStart(3, "0")}Z`,
          `synthetic-sender-${i % 97}`,
          `synthetic-recipient-${i % 113}`,
          "synthetic durable mesh history"
        );
      }
    })();
    repos.meshChat.record({
      id: "context-window-inbound",
      ts: "2026-11-30T14:00:00.000Z",
      senderId: servicePeer,
      recipientId: serviceActor,
      body: "inbound context",
    });
    repos.meshChat.record({
      id: "context-window-outbound",
      ts: "2026-11-30T14:01:00.000Z",
      senderId: serviceActor,
      recipientId: servicePeer,
      body: "outbound context",
    });
    repos.inbox.append([
      {
        id: "context-entry",
        actorId: serviceActor,
        source: `mesh:${servicePeer}`,
        payload: {
          type: "mesh.message",
          messageId: "context-window-inbound",
          fromId: servicePeer,
        },
      },
      {
        id: "context-ordinary-entry",
        actorId: serviceActor,
        source: "system:test",
        payload: { type: "generic.event" },
      },
    ]);
    const { client } = await connectInbox(pool);
    try {
      const { gap, value } = await maxLoopGap(async () => {
        const blocked = testReads(pool).read("hold", { ms: 300 });
        await sleep(20);
        const selected = (await client.callTool({
          name: "select",
          arguments: {
            entry_ids: ["context-entry", "context-ordinary-entry"],
            obligation_id: "context-root",
          },
        })) as CallToolResult;
        return { selected, held: await blocked };
      });

      expect(value.held).toBe(300);
      expect(value.selected.isError).not.toBe(true);
      expect(gap).toBeLessThan(200);
      expect(dataOf(value.selected)).toMatchObject({
        entries: [
          {
            id: "context-entry",
            chatContext: {
              source: "mesh",
              scope: "conversation",
              messages: [
                { messageId: "context-window-inbound", selected: true },
                { messageId: "context-window-outbound" },
              ],
            },
            openQuestions: {
              principalId: servicePeer,
              questions: [{ id: "context-question", title: "Confirm the synthetic boundary" }],
            },
          },
          { id: "context-ordinary-entry" },
        ],
        focus: { primaryObligationId: "context-root", resolution: "explicit", related: true },
      });
    } finally {
      await client.close();
      await pool.close();
      db.prepare(
        "DELETE FROM mesh_chat WHERE id LIKE 'synthetic-context-%' OR id IN ('context-window-inbound', 'context-window-outbound')"
      ).run();
      db.prepare(
        "DELETE FROM actor_inbox_entries WHERE id IN ('context-entry', 'context-ordinary-entry')"
      ).run();
    }
  });

  it("serves an unrelated request and a short read on the other worker while a long read runs", async () => {
    const pool = await openPool({ size: 2 });
    const deps = {
      reads: pool,
      obligations: getRepositories().obligations,
    } as unknown as DashboardDataDeps;
    const server: Server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === "/ping") {
        res.end("pong");
        return;
      }
      void handleMeshApiRequest(req, res, url, deps);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const { gap, value } = await maxLoopGap(async () => {
        let longDone = false;
        const long = testReads(pool)
          .read("hold", { ms: 1500 })
          .then((ms) => {
            longDone = true;
            return ms;
          });
        await new Promise((resolve) => setTimeout(resolve, 50));

        const pingStart = performance.now();
        const ping = await (await fetch(`${base}/ping`)).text();
        const pingMs = performance.now() - pingStart;

        const pageStart = performance.now();
        const page = (await (
          await fetch(`${base}/api/mesh/obligations?rootsOnly=true`)
        ).json()) as {
          obligations: Array<{ id: string }>;
        };
        const pageMs = performance.now() - pageStart;
        const shortFinishedFirst = !longDone;

        return { ping, pingMs, page, pageMs, shortFinishedFirst, held: await long };
      });

      expect(value.ping).toBe("pong");
      expect(value.page.obligations.map((row) => row.id)).toEqual(["root-a"]);
      expect(value.shortFinishedFirst).toBe(true);
      expect(value.held).toBe(1500);
      // Generous bounds for shared CI runners; the control above shows the
      // same statement on the main thread holds the loop for its full length.
      expect(value.pingMs).toBeLessThan(500);
      expect(value.pageMs).toBeLessThan(500);
      expect(gap).toBeLessThan(500);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await pool.close();
    }
  });

  it("sees every write the main connection committed before the read was dispatched", async () => {
    const pool = await openPool();
    const repos = getRepositories();
    try {
      for (let round = 0; round < 6; round++) {
        repos.obligations.setCheckpoint("child-a", `round ${round}`, ownerA);
        const detail = await pool.read("obligationDetail", {
          id: "child-a",
          limit: 10,
          offset: 0,
          completionsOffset: 0,
          blockedByOffset: 0,
          blocksOffset: 0,
          historyLimit: 10,
        });
        expect(detail?.obligation.checkpoint).toBe(`round ${round}`);
        expect(detail?.ancestors.map((row) => row.id)).toEqual(["root-a"]);
      }
      repos.obligations.create({ id: "root-b", title: "Root B", ownerId: ownerB });
      const page = await pool.read("obligationPage", {
        ownerId: ownerB,
        limit: 10,
        offset: 0,
        ancestors: false,
      });
      expect(page.obligations.map((row) => row.id)).toEqual(["root-b"]);
    } finally {
      await pool.close();
    }
  });

  it("answers one operation from one snapshot even if a write commits mid-operation", async () => {
    const pool = await openPool();
    try {
      const pending = testReads(pool).read("countAcrossHold", { ms: 300 });
      await new Promise((resolve) => setTimeout(resolve, 100));
      getRepositories().obligations.create({
        id: "mid-read",
        title: "Committed mid-read",
        ownerId: ownerA,
      });
      const { before, after } = await pending;
      expect(after).toBe(before);
      // The next operation takes a fresh snapshot that includes it.
      const next = await testReads(pool).read("countAcrossHold", { ms: 0 });
      expect(next.before).toBe(before + 1);
    } finally {
      await pool.close();
    }
  });

  it("carries an operation's error back with its message and keeps serving", async () => {
    const pool = await openPool({ size: 1 });
    try {
      await expect(
        pool.read("inboxPage", { actorId: "actor-a", options: { limit: 500 } })
      ).rejects.toThrow("inbox list limit must be an integer from 1 to 100");
      await expect(
        (pool as unknown as { read(op: string, input: unknown): Promise<unknown> }).read(
          "noSuchRead",
          {}
        )
      ).rejects.toThrow("unknown read operation: noSuchRead");
      const page = await pool.read("inboxPage", { actorId: "actor-a", options: {} });
      expect(page.entries).toEqual([]);
    } finally {
      await pool.close();
    }
  });

  it("rejects the read a dying worker held, replaces the worker and serves the next read", async () => {
    const pool = await openPool({ size: 1 });
    try {
      await expect(testReads(pool).read("exit", {})).rejects.toBeInstanceOf(
        DbReadWorkerExitedError
      );
      const tree = await pool.read("obligationTree", { id: "root-a" });
      expect(tree?.children.map((child) => child.obligation.id)).toEqual(["child-a"]);
    } finally {
      await pool.close();
    }
  });

  it("keeps a queued read for a ready worker instead of handing it to a cold replacement", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rusa-read-pool-cold-"));
    const dbPath = join(dir, "cold.db");
    new Database(dbPath).close();
    const pool = await openPool({ size: 2, dbPath });
    try {
      // Replacements can no longer open the database, so none ever becomes ready.
      rmSync(dbPath);
      const running = testReads(pool).read("hold", { ms: 3000 });
      const dying = testReads(pool).read("exit", {});
      const queued = testReads(pool).read("hold", { ms: 0 });
      await expect(dying).rejects.toBeInstanceOf(DbReadWorkerExitedError);
      // A read arriving while the replacement is still starting.
      const late = testReads(pool).read("hold", { ms: 0 });
      // Bound to a replacement, either read would die with it; held for a ready
      // worker, each is refused only once the pool gives up on starting one.
      for (const read of [queued, late]) {
        const failure = await read.then(
          () => undefined,
          (err: unknown) => err
        );
        expect(failure).not.toBeInstanceOf(DbReadWorkerExitedError);
        expect(failure).toBeInstanceOf(DbReadUnavailableError);
        expect(String(failure)).toMatch(/read workers failed to start 3 times/);
      }
      await expect(running).resolves.toBe(3000);
    } finally {
      await pool.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses reads beyond its queue bound instead of buffering without limit", async () => {
    const pool = await openPool({ size: 1, maxQueued: 1 });
    try {
      const running = testReads(pool).read("hold", { ms: 200 });
      const queued = pool.read("obligationTree", { id: "missing" });
      await expect(pool.read("obligationTree", { id: "missing" })).rejects.toBeInstanceOf(
        DbReadQueueFullError
      );
      await expect(running).resolves.toBe(200);
      await expect(queued).resolves.toBeNull();
    } finally {
      await pool.close();
    }
  });

  it("splits a read's time into queue wait, execution and round trip, for one queued behind a long read", async () => {
    // One worker, so the second read has to wait for the first (#1323).
    const records: Array<{ event: string; fields?: LogFields }> = [];
    const logger: Logger = {
      debug: () => {},
      info: (event, fields) => records.push({ event, fields }),
      warn: () => {},
      error: () => {},
      child: () => logger,
    };
    const pool = await openPool({ size: 1, logger });
    try {
      // Once its workers are ready, the pool logs its size and queue bound.
      expect(records.filter((record) => record.event === "db_read_pool_ready")).toEqual([
        { event: "db_read_pool_ready", fields: { size: 1, maxQueued: 256 } },
      ]);
      const timings: Record<string, ReadTiming> = {};
      const longStarted = performance.now();
      const long = testReads(pool).read("hold", { ms: 600 }, (t) => {
        timings.long = t;
      });
      await sleep(50);
      const shortStarted = performance.now();
      const short = testReads(pool).read("hold", { ms: 40 }, (t) => {
        timings.short = t;
      });
      await short;
      const shortWall = performance.now() - shortStarted;
      await long;
      const longWall = performance.now() - longStarted;

      const { long: l, short: q } = timings as {
        long: Required<ReadTiming>;
        short: Required<ReadTiming>;
      };
      // The long read had a free worker: its time is its own execution.
      expect(l.queuedMs).toBeLessThan(100);
      expect(l.executionMs).toBeGreaterThanOrEqual(590);
      // The short read spent most of its life queued behind the long one,
      // and its execution is only its own statement.
      expect(q.queuedMs).toBeGreaterThanOrEqual(450);
      expect(q.executionMs).toBeGreaterThanOrEqual(35);
      expect(q.executionMs).toBeLessThan(300);
      for (const [timing, wall] of [
        [l, longWall],
        [q, shortWall],
      ] as const) {
        expect(timing.transferMs).toBeGreaterThanOrEqual(0);
        expect(timing.transferMs).toBeLessThan(200);
        // The three parts add up to the read's own time from admission to answer.
        const sum = timing.queuedMs + timing.executionMs + timing.transferMs;
        expect(sum).toBeLessThanOrEqual(wall + 1);
        expect(sum).toBeGreaterThan(wall - 100);
      }
    } finally {
      await pool.close();
    }
  });

  it("records a route's read queue wait, execution and round trip on the request's timing row", async () => {
    const pool = await openPool({ size: 1 });
    const deps = {
      reads: pool,
      obligations: getRepositories().obligations,
    } as unknown as DashboardDataDeps;
    const server: Server = createServer((req, res) => {
      const clock = new DashboardPhaseClock();
      clocks.push(clock);
      void runDashboardRequestScope(async () => {
        attachDashboardPhaseClock(clock);
        await handleMeshApiRequest(req, res, new URL(req.url ?? "/", "http://localhost"), deps);
      });
    });
    const clocks: DashboardPhaseClock[] = [];
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const running = testReads(pool).read("hold", { ms: 500 });
      await sleep(50);
      const response = await fetch(`${base}/api/mesh/obligations/root-a`);
      expect(response.status).toBe(200);
      await running;
      expect(clocks).toHaveLength(1);
      const substages = clocks[0].substages();
      expect(substages.readQueueMs).toBeGreaterThanOrEqual(350);
      expect(substages.readExecMs).toBeGreaterThanOrEqual(0);
      expect(substages.readExecMs).toBeLessThan(300);
      expect(substages.readTransferMs).toBeGreaterThanOrEqual(0);
      expect(substages.readTransferMs).toBeLessThan(200);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await pool.close();
    }
  });

  it("drains accepted reads on close and refuses new ones", async () => {
    const pool = await openPool({ size: 1 });
    const running = testReads(pool).read("hold", { ms: 200 });
    const queued = pool.read("obligationTree", { id: "root-a" });
    const closing = pool.close();
    await expect(pool.read("obligationTree", { id: "root-a" })).rejects.toBeInstanceOf(
      DbReadPoolClosedError
    );
    await expect(running).resolves.toBe(200);
    await expect(queued).resolves.toMatchObject({ obligation: { id: "root-a" } });
    await closing;
  });

  it("keeps reads in-process only from source; a built run missing its worker fails startup", async () => {
    expect(bundledReadWorker(pathToFileURL(join(here, "read-pool.ts")).href)).toBeNull();
    const dir = mkdtempSync(join(tmpdir(), "rusa-read-pool-dist-"));
    try {
      const worker = bundledReadWorker(pathToFileURL(join(dir, "chunk-abc123.js")).href);
      expect(worker).toBe(join(dir, "db-read-worker.js"));
      await expect(
        DbReadPool.open({ dbPath: meshDbPath(home), worker: worker as string })
      ).rejects.toThrow(/Cannot find module/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("answers 503 when the pool cannot serve a route's read, including the tree route", async () => {
    const pool = await openPool({ size: 1, maxQueued: 0 });
    const deps = {
      reads: pool,
      obligations: getRepositories().obligations,
    } as unknown as DashboardDataDeps;
    const server: Server = createServer((req, res) => {
      void handleMeshApiRequest(req, res, new URL(req.url ?? "/", "http://localhost"), deps);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const running = testReads(pool).read("hold", { ms: 1000 });
      await new Promise((resolve) => setTimeout(resolve, 50));
      for (const path of ["/api/mesh/obligations", "/api/mesh/obligations/root-a/tree"]) {
        const response = await fetch(`${base}${path}`);
        expect({ path, status: response.status }).toEqual({ path, status: 503 });
        expect(((await response.json()) as { error: string }).error).toMatch(/queue is full/);
      }
      await running;
      const tree = await fetch(`${base}/api/mesh/obligations/root-a/tree`);
      expect(tree.status).toBe(200);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await pool.close();
    }
  });

  it("fails startup when its workers cannot open the database", async () => {
    await expect(openPool({ dbPath: join(home, "data", "absent.db") })).rejects.toThrow();
  });

  it("stops replacing workers that keep failing to start and refuses reads with the cause", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rusa-read-pool-gone-"));
    const dbPath = join(dir, "gone.db");
    const db = new Database(dbPath);
    db.exec("CREATE TABLE obligations (id TEXT)");
    db.close();
    const pool = await openPool({ size: 1, dbPath });
    try {
      rmSync(dbPath);
      await expect(testReads(pool).read("exit", {})).rejects.toBeInstanceOf(
        DbReadWorkerExitedError
      );
      let failure: unknown;
      for (let attempt = 0; attempt < 100 && failure === undefined; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        failure = await pool.read("obligationTree", { id: "x" }).then(
          () => undefined,
          (err: unknown) => (err instanceof DbReadWorkerExitedError ? undefined : err)
        );
      }
      expect(failure).toBeInstanceOf(DbReadUnavailableError);
      expect(String(failure)).toMatch(/read workers failed to start 3 times/);
    } finally {
      await pool.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stays failed: a replacement already starting when the pool fails is not replaced", async () => {
    const control = controlDir();
    const pool = await DbReadPool.open({ dbPath: control.dir, worker: protocolWorker, size: 2 });
    try {
      // The second worker's replacement waits at its gate.
      writeFileSync(join(control.dir, "mode"), "gated");
      const held = testReads(pool).read("hold", { ms: 100 });
      await expect(testReads(pool).read("exit", {})).rejects.toBeInstanceOf(
        DbReadWorkerExitedError
      );
      await expect(held).resolves.toBe(100);
      // The first worker's replacements cannot start, so the pool fails.
      writeFileSync(join(control.dir, "mode"), "fail");
      await expect(testReads(pool).read("exit", {})).rejects.toBeInstanceOf(
        DbReadWorkerExitedError
      );
      await expect(testReads(pool).read("hold", { ms: 0 })).rejects.toThrow(
        /read workers failed to start 3 times/
      );
      expect(control.spawns()).toBe(6);
      // The gated replacement now reports ready late, then exits.
      writeFileSync(join(control.dir, "gate"), "");
      for (let i = 0; i < 200 && !existsSync(join(control.dir, "gated-exited")); i++) {
        await sleep(10);
      }
      expect(existsSync(join(control.dir, "gated-exited"))).toBe(true);
      await sleep(500);
      expect(control.spawns()).toBe(6);
      await expect(testReads(pool).read("hold", { ms: 0 })).rejects.toThrow(
        /read workers failed to start 3 times/
      );
      // Only a refused build is restorable; workers that cannot start stay failed.
      pool.restore();
      await sleep(200);
      expect(control.spawns()).toBe(6);
      await expect(testReads(pool).read("hold", { ms: 0 })).rejects.toThrow(
        /read workers failed to start 3 times/
      );
    } finally {
      await pool.close();
      control.remove();
    }
  });

  it("takes a built worker's build from its code, not from the dist it was loaded from", async () => {
    // The production entry, built as tsup.config.ts builds it but with a known
    // id; the sentinel beside it names another build, as after a rollback
    // restores an older dist under a worker that has already loaded a newer one.
    const dir = mkdtempSync(join(buildDir, "built-worker-"));
    await build({
      config: false,
      entry: { "db-read-worker": join(packageRoot, "src", "db", "read-worker.ts") },
      outDir: dir,
      format: ["esm"],
      target: "node20",
      external: ["better-sqlite3"],
      define: { __RUSA_BUILD_ID__: JSON.stringify("compiled-build") },
      silent: true,
      clean: false,
    });
    writeFileSync(join(dir, ".build-ok"), "dist-build\n");
    await expect(
      DbReadPool.open({ dbPath: meshDbPath(home), worker: join(dir, "db-read-worker.js"), size: 1 })
    ).rejects.toThrow(/read worker runs build compiled-build, but this process runs \(none\)/);
  });

  it("refuses a worker that loaded another build, at startup and as a replacement", async () => {
    const control = controlDir();
    const pool = await DbReadPool.open({ dbPath: control.dir, worker: protocolWorker, size: 1 });
    try {
      // An update swaps in a new dist; the replacement loads it.
      writeFileSync(join(control.dir, "build"), "next-build");
      await expect(testReads(pool).read("exit", {})).rejects.toBeInstanceOf(
        DbReadWorkerExitedError
      );
      const refused = await testReads(pool)
        .read("hold", { ms: 0 })
        .then(
          () => undefined,
          (err: unknown) => err
        );
      expect(refused).toBeInstanceOf(DbReadUnavailableError);
      expect(String(refused)).toMatch(/runs build next-build, but this process runs \(none\)/);
      await sleep(200);
      expect(control.spawns()).toBe(2);
      await expect(
        DbReadPool.open({ dbPath: control.dir, worker: protocolWorker, size: 1 })
      ).rejects.toThrow(/runs build next-build/);
    } finally {
      await pool.close();
      control.remove();
    }
  });

  it("re-admits only its own build once an update rollback restores the dist", async () => {
    const control = controlDir();
    const pool = await DbReadPool.open({ dbPath: control.dir, worker: protocolWorker, size: 1 });
    try {
      // The swap window: the only worker exits and its replacement loads the
      // new build, so the pool has no worker left and refuses reads.
      writeFileSync(join(control.dir, "build"), "next-build");
      await expect(testReads(pool).read("exit", {})).rejects.toBeInstanceOf(
        DbReadWorkerExitedError
      );
      await sleep(100);
      await expect(testReads(pool).read("hold", { ms: 0 })).rejects.toThrow(
        /runs build next-build/
      );
      expect(control.spawns()).toBe(2);
      // Restoring while dist still holds the other build starts one worker, and
      // refuses it as well; a read waiting for it never reaches it.
      pool.restore();
      await expect(testReads(pool).read("hold", { ms: 0 })).rejects.toThrow(
        /runs build next-build/
      );
      await sleep(200);
      expect(control.spawns()).toBe(3);
      // The rollback has put this process's build back: the next worker serves.
      rmSync(join(control.dir, "build"));
      pool.restore();
      await expect(testReads(pool).read("hold", { ms: 5 })).resolves.toBe(5);
      expect(control.spawns()).toBe(4);
      pool.restore();
      await expect(testReads(pool).read("hold", { ms: 0 })).resolves.toBe(0);
      expect(control.spawns()).toBe(4);
    } finally {
      await pool.close();
      control.remove();
    }
  });

  it("restores in place of a worker that loaded the other build but has not reported yet", async () => {
    const control = controlDir();
    const pool = await DbReadPool.open({ dbPath: control.dir, worker: protocolWorker, size: 1 });
    try {
      // A replacement starts during the swap window and loads the new build;
      // the rollback and restore land before it reports.
      writeFileSync(join(control.dir, "build"), "next-build");
      writeFileSync(join(control.dir, "mode"), "held");
      await expect(testReads(pool).read("exit", {})).rejects.toBeInstanceOf(
        DbReadWorkerExitedError
      );
      await sleep(100);
      expect(control.spawns()).toBe(2);
      rmSync(join(control.dir, "build"));
      rmSync(join(control.dir, "mode"));
      pool.restore();
      // Were it still running, the starting worker would now report its build.
      writeFileSync(join(control.dir, "gate"), "");
      await sleep(200);
      await expect(testReads(pool).read("hold", { ms: 5 })).resolves.toBe(5);
      expect(control.spawns()).toBe(3);
    } finally {
      await pool.close();
      control.remove();
    }
  });
});
