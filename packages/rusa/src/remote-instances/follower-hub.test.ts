import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MCP_HEADERS_TIMEOUT_MS, MCP_KEEP_ALIVE_TIMEOUT_MS } from "../mcp/http-server.js";
import type { Logger } from "../observability/logger.js";
import { createProvider } from "./fixture-provider.js";
import { FollowerEventQueue } from "./follower-event-queue.js";
import { type FollowerCommand, type FollowerEvent, FollowerHub } from "./follower-hub.js";
import { FollowerInstance } from "./follower-instance.js";
import { FollowerUpdateTriggerStore } from "./follower-update-trigger-store.js";
import { waitUntil } from "./harness.js";
import {
  COMMAND_ACK_CAPABILITY,
  type CommandAckNegotiated,
  FOLLOWER_HTTP_BODY_LIMIT_BYTES,
  INSTANCE_PROTOCOL_VERSION,
} from "./protocol.js";
import {
  FILE_OP_TIMEOUT_MS,
  FollowerCommandAckTracker,
  MaterialReadUnavailableError,
  RemoteInstance,
} from "./remote-instance.js";
import { MATERIAL_READ_TIMEOUT_MS, MATERIAL_READS_PER_HOST } from "./run-material.js";

const hubs: FollowerHub[] = [];
afterEach(async () => {
  await Promise.all(hubs.splice(0).map((hub) => hub.close()));
});
function captureLogger(
  records: Array<{ event: string; fields?: Record<string, unknown> }>
): Logger {
  let logger!: Logger;
  const write = (event: string, fields?: Record<string, unknown>) =>
    records.push({ event, fields });
  logger = {
    debug: write,
    info: write,
    warn: write,
    error: write,
    child: () => logger,
  };
  return logger;
}

async function setup(options?: {
  logger?: Logger;
  triggerStore?: FollowerUpdateTriggerStore;
  allowedFollowerIds?: string[];
}) {
  const token = randomBytes(32).toString("hex");
  const hub = new FollowerHub(token, options);
  hubs.push(hub);
  const origin = await hub.listen("127.0.0.1", 0);
  const post = (path: string, body: object | string) =>
    fetch(`${origin}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  const get = (path: string) =>
    fetch(`${origin}${path}`, {
      headers: { authorization: `Bearer ${token}` },
    });
  const register = async (id: string, generation = `${id}-process-one`) => {
    const response = await post("/register", {
      id,
      platform: "darwin",
      pid: 123,
      generation,
      protocolVersion: INSTANCE_PROTOCOL_VERSION,
    });
    expect(response.status).toBe(200);
    return {
      id,
      generation,
      ...((await response.json()) as { session: string; leaderToken: string }),
    };
  };
  return { hub, origin, token, post, get, register };
}

describe("leader follower gateway", () => {
  it("delivers complete escaped receipts and the following terminal event within the HTTP limit", async () => {
    const h = await setup();
    const identity = await h.register("mac");
    const host = h.hub.createHost("mac", "actor-1");
    // Two individually fitting events are the smallest batch that can cross the bound.
    // Each control character takes six bytes in JSON; envelope overhead crosses it.
    const eventCount = 2;
    const chunk = `${"\u0001".repeat(Math.floor(FOLLOWER_HTTP_BODY_LIMIT_BYTES / 12))}synthetic tail ✓`;
    const received: string[] = [];
    let terminal = false;
    host.on("message", (message) => {
      if (message.type === "log") received.push(message.chunk);
    });
    host.on("exit", () => {
      terminal = true;
    });
    const queue = new FollowerEventQueue();
    const events: FollowerEvent[] = [];
    for (let index = 0; index < eventCount; index++) {
      const event: FollowerEvent = {
        eventId: `log-${index}`,
        actorId: "actor-1",
        message: { type: "log", chunk },
      };
      events.push(event);
      queue.enqueue(event);
    }
    const envelope = { ...identity, batchId: "00000000-0000-0000-0000-000000000000" };
    const aggregateBytes = Buffer.byteLength(JSON.stringify({ ...envelope, events }));
    expect(aggregateBytes).toBeGreaterThan(FOLLOWER_HTTP_BODY_LIMIT_BYTES);
    expect(aggregateBytes - FOLLOWER_HTTP_BODY_LIMIT_BYTES).toBeLessThan(4096);
    for (const event of events) {
      expect(Buffer.byteLength(JSON.stringify({ ...envelope, events: [event] }))).toBeLessThan(
        FOLLOWER_HTTP_BODY_LIMIT_BYTES
      );
    }
    queue.enqueue({
      eventId: "terminal",
      actorId: "actor-1",
      message: { type: "exit", code: 0, signal: null },
    });
    const requestBytes: number[] = [];
    let loseAcknowledgement = true;
    const batchIds: string[] = [];
    const deliver = async (batch: { batchId: string; body: string }) => {
      batchIds.push(batch.batchId);
      requestBytes.push(Buffer.byteLength(batch.body));
      const response = await h.post("/events", batch.body);
      expect(response.status).toBe(200);
      await response.json();
      if (loseAcknowledgement) {
        loseAcknowledgement = false;
        throw new Error("synthetic lost acknowledgement");
      }
    };
    await expect(queue.flush(deliver, identity)).rejects.toThrow("synthetic lost acknowledgement");
    expect(queue.hasPending).toBe(true);
    await queue.flush(deliver, identity);
    expect(batchIds[0]).toBe(batchIds[1]);
    expect(requestBytes).toHaveLength(3);
    expect(requestBytes[0]).toBe(requestBytes[1]);
    expect(Math.max(...requestBytes)).toBeLessThanOrEqual(FOLLOWER_HTTP_BODY_LIMIT_BYTES);
    expect(received).toEqual(Array(eventCount).fill(chunk));
    expect(terminal).toBe(true);
    expect(queue.hasPending).toBe(false);
  });
  it("rolls a same-process registration forward without dropping its actor channel", async () => {
    const h = await setup();
    const registrations: string[] = [];
    h.hub.onRegister((follower) => registrations.push(follower.session));
    const first = await h.register("mac", "mac-process-a");
    const oldHost = h.hub.createHost("mac", "actor-1");
    const oldPoll = h.post("/poll", first);

    const renewed = await h.register("mac", "mac-process-a");

    expect(renewed.session).not.toBe(first.session);
    expect((await oldPoll).status).toBe(410);
    expect(
      (
        await h.post("/events", {
          ...first,
          batchId: "stale-session",
          events: [],
        })
      ).status
    ).toBe(410);
    expect(h.hub.list().find((follower) => follower.id === "mac")?.actors).toEqual(["actor-1"]);
    expect(registrations).toEqual([first.session, renewed.session]);

    const replacement = h.hub.rebindHost("mac", "actor-1");
    expect(replacement).not.toBe(oldHost);
  });

  it("keeps lapsed contact advisory while leaving an existing actor's commands queued", async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      const h = await setup();
      const identity = await h.register("mac");
      let host = h.hub.createHost("mac", "existing-actor");

      clock.mockReturnValue(start + 46_000);
      (h.hub as unknown as { sweepFollowers(): void }).sweepFollowers();
      expect(h.hub.list()).toHaveLength(1);
      expect(() => h.hub.createHost("mac", "stale-actor")).toThrow("no recent contact");
      const rebound = h.hub.rebindHost("mac", "existing-actor");
      expect(rebound).not.toBe(host);
      host = rebound;
      // Contact gates only new placement. Existing actor commands stay queued so
      // their callback cannot tear down an in-flight handle while contact lapses.
      expect(host.send({ type: "wake" }, (error) => expect(error).toBeNull())).toBe(true);
      expect(host.send({ type: "stop" }, (error) => expect(error).toBeNull())).toBe(true);

      const poll = h.post("/poll", identity);
      await vi.waitFor(() =>
        expect(h.hub.list().find((follower) => follower.id === "mac")?.lastSeen).toBe(
          new Date(start + 46_000).toISOString()
        )
      );
      expect(host.send({ type: "wake" }, (error) => expect(error).toBeNull())).toBe(true);
      expect(await (await poll).json()).toEqual([
        { actorId: "existing-actor", message: { type: "wake" } },
        { actorId: "existing-actor", message: { type: "stop" } },
      ]);
    } finally {
      clock.mockRestore();
    }
  });

  it("warns once per lapsed-contact interval and clears the warning on a poll", async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const records: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    try {
      const h = await setup({ logger: captureLogger(records) });
      const identity = await h.register("mac");
      h.hub.createHost("mac", "actor-1");

      clock.mockReturnValue(start + 46_000);
      (h.hub as unknown as { sweepFollowers(): void }).sweepFollowers();
      (h.hub as unknown as { sweepFollowers(): void }).sweepFollowers();
      expect(records.filter((record) => record.event === "follower_contact_stale")).toEqual([
        {
          event: "follower_contact_stale",
          fields: { followerId: "mac", lastSeen: new Date(start).toISOString() },
        },
      ]);

      const poll = h.post("/poll", identity);
      await vi.waitFor(() =>
        expect(h.hub.list().find((follower) => follower.id === "mac")?.lastSeen).toBe(
          new Date(start + 46_000).toISOString()
        )
      );
      h.hub.stopActor("mac", "actor-1");
      await (await poll).json();

      clock.mockReturnValue(start + 92_000);
      (h.hub as unknown as { sweepFollowers(): void }).sweepFollowers();
      expect(records.filter((record) => record.event === "follower_contact_stale")).toHaveLength(2);
    } finally {
      clock.mockRestore();
    }
  });

  it("enforces safe bind and refuses wildcard or public addresses", async () => {
    const token = randomBytes(32).toString("hex");
    const hub = new FollowerHub(token);
    try {
      await expect(hub.listen("0.0.0.0", 0)).rejects.toThrow(
        "Bind the follower gateway to loopback or a Tailscale IPv4 address"
      );
      await expect(hub.listen("8.8.8.8", 0)).rejects.toThrow(
        "Bind the follower gateway to loopback or a Tailscale IPv4 address"
      );
      const origin = await hub.listen("127.0.0.1", 0);
      expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    } finally {
      await hub.close();
    }
  });

  it("configures keep-alive and headers timeouts matching the MCP HTTP server (#1194)", async () => {
    const token = randomBytes(32).toString("hex");
    const hub = new FollowerHub(token);
    try {
      await hub.listen("127.0.0.1", 0);
      const server = (hub as unknown as { server: import("node:http").Server }).server;
      expect(server.keepAliveTimeout).toBe(MCP_KEEP_ALIVE_TIMEOUT_MS);
      expect(server.headersTimeout).toBe(MCP_HEADERS_TIMEOUT_MS);
    } finally {
      await hub.close();
    }
  });

  it("authenticates registration, fences superseded generations for the leader lifetime, and rejects stale sessions", async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      const h = await setup();
      expect((await fetch(`${h.origin}/followers`)).status).toBe(401);
      const identity = await h.register("mac");
      const oldHost = h.hub.createHost("mac", "actor-1");
      const exited = once(oldHost, "exit");
      const replacement = await h.post("/register", {
        id: "mac",
        platform: "darwin",
        pid: 124,
        generation: "mac-process-two",
        protocolVersion: INSTANCE_PROTOCOL_VERSION,
      });
      expect(replacement.status).toBe(200);
      const replacementIdentity = {
        id: "mac",
        ...((await replacement.json()) as { session: string }),
      };
      await exited;
      expect((await h.post("/events", { ...identity, batchId: "old", events: [] })).status).toBe(
        410
      );
      expect(
        (
          await h.post("/register", {
            id: "mac",
            platform: "darwin",
            pid: 123,
            generation: "mac-process-one",
            protocolVersion: INSTANCE_PROTOCOL_VERSION,
          })
        ).status
      ).toBe(409);
      expect((await h.post("/poll", { id: "mac", session: "wrong" })).status).toBe(410);
      expect((await h.post("/register", { id: "old", platform: "darwin", pid: 124 })).status).toBe(
        409
      );
      expect(() => h.hub.createHost("unknown", "actor")).toThrow("not connected");
      await h.post("/unregister", replacementIdentity);

      // Dedupe state may expire, but an older process must remain fenced for
      // this leader lifetime rather than reclaiming its former follower ID.
      clock.mockReturnValue(start + 3601_000);
      (h.hub as unknown as { sweepFollowers(): void }).sweepFollowers();
      expect(
        (
          await h.post("/register", {
            id: "mac",
            platform: "darwin",
            pid: 123,
            generation: "mac-process-one",
            protocolVersion: INSTANCE_PROTOCOL_VERSION,
          })
        ).status
      ).toBe(409);
      expect(h.hub.list()).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });

  it("routes multiple actors on one follower and keeps the follower after retirement", async () => {
    const h = await setup();
    const identity = await h.register("mac");
    const other = await h.register("other");
    const a = h.hub.createHost("mac", "a");
    const received: unknown[] = [];
    a.on("message", (event) => received.push(event));
    h.hub.createHost("mac", "b");
    a.send({ type: "wake" }, (error) => expect(error).toBeNull());
    const response = await h.post("/poll", identity);
    expect(await response.json()).toEqual([{ actorId: "a", message: { type: "wake" } }]);
    await h.post("/events", {
      ...other,
      batchId: "other-batch",
      events: [{ eventId: "ev-other", actorId: "a", message: { type: "ready", pid: 999 } }],
    });
    expect(received).toEqual([]);
    expect(a.pid).toBe(123);
    await h.post("/events", {
      ...identity,
      batchId: "mac-batch-1",
      events: [{ eventId: "ev-ready-123", actorId: "a", message: { type: "ready", pid: 123 } }],
    });
    expect(received).toEqual([{ type: "ready", pid: 123 }]);
    const exited = once(a, "exit");
    await h.post("/events", {
      ...identity,
      batchId: "mac-batch-2",
      events: [
        { eventId: "ev-exit-a", actorId: "a", message: { type: "exit", code: 0, signal: null } },
      ],
    });
    await exited;
    expect(h.hub.list().find((f) => f.id === "mac")?.actors).toEqual(["b"]);
  });

  it("proxies only assigned MCP endpoints and revokes them when the actor exits", async () => {
    const h = await setup();
    const identity = await h.register("mac");
    h.hub.createHost("mac", "a");
    const server = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ path: req.url, session: req.headers["mcp-session-id"] }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No address");
    try {
      const [tool] = h.hub.toolUrls("mac", "a", [
        { name: "mesh", url: `http://127.0.0.1:${address.port}/mcp/secret` },
      ]);
      const response = await fetch(tool.url, { headers: { "mcp-session-id": "session" } });
      expect(await response.json()).toEqual({ path: "/mcp/secret", session: "session" });
      expect(() =>
        h.hub.toolUrls("mac", "a", [{ name: "bad", url: "https://example.com" }])
      ).toThrow("Only leader-owned");
      await h.post("/events", {
        ...identity,
        batchId: "mcp-exit-batch",
        events: [
          {
            eventId: "ev-mcp-exit",
            actorId: "a",
            message: { type: "exit", code: 0, signal: null },
          },
        ],
      });
      expect((await fetch(tool.url)).status).toBe(404);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  it("delivers an idle upstream stream's status and headers before any body (#1327)", async () => {
    const h = await setup();
    await h.register("mac");
    h.hub.createHost("mac", "a");
    let upstreamClosed!: Promise<unknown>;
    const server = createServer((_req, res) => {
      upstreamClosed = once(res, "close");
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.flushHeaders();
      // Idle: no event, no end, until the downstream client goes away.
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No address");
    const controller = new AbortController();
    try {
      const [tool] = h.hub.toolUrls("mac", "a", [
        { name: "mesh", url: `http://127.0.0.1:${address.port}/mcp/stream` },
      ]);
      let timer: NodeJS.Timeout | undefined;
      const response = await Promise.race([
        fetch(tool.url, { headers: { accept: "text/event-stream" }, signal: controller.signal }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("proxied headers not delivered")), 2_000);
        }),
      ]).finally(() => clearTimeout(timer));
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("text/event-stream");
      // Cancelling the downstream stream still tears down the upstream request.
      controller.abort();
      await upstreamClosed;
    } finally {
      controller.abort();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  it("revokes a capability the moment it leaves the actor's snapshot, not at exit", async () => {
    const h = await setup();
    await h.register("mac");
    h.hub.createHost("mac", "a");
    const server = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ path: req.url }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No address");
    const leader = `http://127.0.0.1:${address.port}`;
    try {
      const [mesh, revoked] = h.hub.toolUrls("mac", "a", [
        { name: "mesh", url: `${leader}/mcp/mesh` },
        { name: "scratch", url: `${leader}/mcp/scratch` },
      ]);
      expect((await fetch(mesh.url)).status).toBe(200);
      expect((await fetch(revoked.url)).status).toBe(200);

      // The next snapshot drops `scratch`. The actor is still alive and still
      // holds the old bearer URL, so revocation has to happen on this refresh.
      const [meshAgain] = h.hub.toolUrls("mac", "a", [{ name: "mesh", url: `${leader}/mcp/mesh` }]);
      expect(meshAgain.url).toBe(mesh.url);
      expect(h.hub.list().find((f) => f.id === "mac")?.actors).toEqual(["a"]);
      expect((await fetch(revoked.url)).status).toBe(404);
      expect((await fetch(mesh.url)).status).toBe(200);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("reconciles only the refreshed actor's routes", async () => {
    const h = await setup();
    await h.register("mac");
    h.hub.createHost("mac", "a");
    h.hub.createHost("mac", "b");
    const [forB] = h.hub.toolUrls("mac", "b", [{ name: "mesh", url: "http://127.0.0.1:1/mcp/b" }]);
    h.hub.toolUrls("mac", "a", [{ name: "mesh", url: "http://127.0.0.1:1/mcp/a" }]);
    h.hub.toolUrls("mac", "a", []);
    // Sibling capabilities survive another actor's refresh: 502 is the proxy
    // failing to reach the (unbound) leader port, i.e. the route still resolves.
    expect((await fetch(forB.url)).status).toBe(502);
  });

  it("stops actor on follower and dispatches stop command", async () => {
    const h = await setup();
    const identity = await h.register("mac");
    h.hub.createHost("mac", "retired-actor");
    h.hub.stopActor("mac", "retired-actor");
    const response = await h.post("/poll", identity);
    expect(await response.json()).toEqual([
      { actorId: "retired-actor", message: { type: "stop" } },
    ]);
    expect(h.hub.list().find((f) => f.id === "mac")?.actors).toEqual([]);
  });

  it("deduplicates /events by batchId and eventId to prevent duplicate delivery to actor host", async () => {
    const h = await setup();
    const identity = await h.register("mac");
    const host = h.hub.createHost("mac", "actor-1");
    const received: unknown[] = [];
    host.on("message", (msg) => received.push(msg));

    // First delivery of batch-1 with event-1 (runStart)
    const res1 = await h.post("/events", {
      ...identity,
      batchId: "batch-1",
      events: [
        {
          eventId: "ev-1",
          actorId: "actor-1",
          message: {
            type: "runStart",
            responsive: false,
            selected: { provider: "fake", model: "model-a" },
          },
        },
      ],
    });
    expect(res1.status).toBe(200);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ type: "runStart" });

    // Retry of batch-1 (simulating lost response / replay): must be deduplicated by batchId
    const res2 = await h.post("/events", {
      ...identity,
      batchId: "batch-1",
      events: [
        {
          eventId: "ev-1",
          actorId: "actor-1",
          message: {
            type: "runStart",
            responsive: false,
            selected: { provider: "fake", model: "model-a" },
          },
        },
      ],
    });
    expect(res2.status).toBe(200);
    expect(received).toHaveLength(1); // No duplicate delivery!

    // Delivery of same eventId in a new batch: must be deduplicated by eventId
    const res3 = await h.post("/events", {
      ...identity,
      batchId: "batch-2",
      events: [
        {
          eventId: "ev-1",
          actorId: "actor-1",
          message: {
            type: "runStart",
            responsive: false,
            selected: { provider: "fake", model: "model-a" },
          },
        },
      ],
    });
    expect(res3.status).toBe(200);
    expect(received).toHaveLength(1); // Still no duplicate delivery!

    // Delivery of a new event in batch-3
    const res4 = await h.post("/events", {
      ...identity,
      batchId: "batch-3",
      events: [
        {
          eventId: "ev-2",
          actorId: "actor-1",
          message: { type: "ready", pid: 456 },
        },
      ],
    });
    expect(res4.status).toBe(200);
    expect(received).toHaveLength(2);
    expect(received[1]).toEqual({ type: "ready", pid: 456 });

    // Replay of batch-3: must be deduplicated
    const res5 = await h.post("/events", {
      ...identity,
      batchId: "batch-3",
      events: [
        {
          eventId: "ev-2",
          actorId: "actor-1",
          message: { type: "ready", pid: 456 },
        },
      ],
    });
    expect(res5.status).toBe(200);
    expect(received).toHaveLength(2);
  });

  it("rejects incompatible wire protocol versions on /register and requires validated batchId/eventId on /events", async () => {
    const h = await setup();
    // Prior protocol versions (v2, v1) rejected
    const priorV2 = await h.post("/register", {
      id: "peer-v2",
      platform: "darwin",
      pid: 100,
      protocolVersion: 2,
    });
    expect(priorV2.status).toBe(409);
    expect(await priorV2.json()).toEqual({
      error: "Incompatible instance protocol; rebuild leader and follower",
    });

    const identity = await h.register("valid-peer");
    expect(identity.session).toBeTruthy();
    expect(identity.leaderToken).toBeTruthy();

    // /events missing batchId rejected
    const missingBatch = await h.post("/events", {
      ...identity,
      events: [{ eventId: "ev-1", actorId: "a", message: { type: "ready", pid: 1 } }],
    });
    expect(missingBatch.status).toBe(400);

    // /events missing eventId rejected
    const missingEventId = await h.post("/events", {
      ...identity,
      batchId: "b-1",
      events: [{ actorId: "a", message: { type: "ready", pid: 1 } }],
    });
    expect(missingEventId.status).toBe(400);
  });

  it("preserves deduplication fence across same-leader RemoteInstance replacement (registration replacement after process before ack)", async () => {
    const h = await setup();
    const identity1 = await h.register("mac");
    expect(identity1.leaderToken).toBeTruthy();

    const host1 = h.hub.createHost("mac", "actor-1");
    const received: unknown[] = [];
    host1.on("message", (msg) => received.push(msg));

    // Process batch-1 under generation 1
    const res1 = await h.post("/events", {
      ...identity1,
      batchId: "batch-1",
      events: [
        {
          eventId: "ev-1",
          actorId: "actor-1",
          message: {
            type: "runStart",
            responsive: false,
            selected: { provider: "fake", model: "model-a" },
          },
        },
      ],
    });
    expect(res1.status).toBe(200);
    expect(received).toHaveLength(1);

    // Follower disconnects / re-registers (e.g. response was lost, socket reset, session expired)
    await h.post("/unregister", identity1);
    const identity2 = await h.register("mac", "mac-process-two");
    expect(identity2.session).not.toBe(identity1.session);
    // Same leader retains the exact same leaderToken
    expect(identity2.leaderToken).toBe(identity1.leaderToken);

    // Rebind actor host on the new RemoteInstance
    const host2 = h.hub.createHost("mac", "actor-1");
    host2.on("message", (msg) => received.push(msg));

    // Follower retries batch-1 under identity2 (new session / generation)
    const res2 = await h.post("/events", {
      ...identity2,
      batchId: "batch-1",
      events: [
        {
          eventId: "ev-1",
          actorId: "actor-1",
          message: {
            type: "runStart",
            responsive: false,
            selected: { provider: "fake", model: "model-a" },
          },
        },
      ],
    });
    expect(res2.status).toBe(200);
    // Deduplication fence held across RemoteInstance replacement: NO duplicate dispatch!
    expect(received).toHaveLength(1);

    // New batch under identity2 is dispatched normally
    const res3 = await h.post("/events", {
      ...identity2,
      batchId: "batch-2",
      events: [
        {
          eventId: "ev-2",
          actorId: "actor-1",
          message: { type: "ready", pid: 789 },
        },
      ],
    });
    expect(res3.status).toBe(200);
    expect(received).toHaveLength(2);
    expect(received[1]).toEqual({ type: "ready", pid: 789 });
  });

  it("keeps a long-lived follower's replay fence through advisory staleness and replacement", async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      const h = await setup();
      const identity1 = await h.register("mac");
      const firstHost = h.hub.createHost("mac", "actor-1");
      const received: unknown[] = [];
      firstHost.on("message", (message) => received.push(message));

      // This follower has been connected for over an hour. It now processes a
      // batch whose acknowledgement is assumed lost, so it may replay after
      // the expiry-driven generation replacement below.
      clock.mockReturnValue(start + 3601_000);
      const first = await h.post("/events", {
        ...identity1,
        batchId: "long-lived-batch",
        events: [
          {
            eventId: "long-lived-event",
            actorId: "actor-1",
            message: { type: "ready", pid: 456 },
          },
        ],
      });
      expect(first.status).toBe(200);
      expect(received).toEqual([{ type: "ready", pid: 456 }]);

      // Lapsed contact is advisory. The sweep preserves the process and its
      // replay tracker; a different authenticated process replaces it.
      clock.mockReturnValue(start + 3601_000 + 46_000);
      (h.hub as unknown as { sweepFollowers(): void }).sweepFollowers();
      expect(h.hub.list()).toHaveLength(1);

      const identity2 = await h.register("mac", "mac-process-two");
      const replacementHost = h.hub.createHost("mac", "actor-1");
      replacementHost.on("message", (message) => received.push(message));
      const replay = await h.post("/events", {
        ...identity2,
        batchId: "long-lived-batch",
        events: [
          {
            eventId: "long-lived-event",
            actorId: "actor-1",
            message: { type: "ready", pid: 456 },
          },
        ],
      });
      expect(replay.status).toBe(200);
      expect(received).toEqual([{ type: "ready", pid: 456 }]);
    } finally {
      clock.mockRestore();
    }
  });

  describe("follower update mechanism", () => {
    it("registers follower with commitSha and includes update metadata in list()", async () => {
      const h = await setup();
      const response = await h.post("/register", {
        id: "worker-sha",
        platform: "linux",
        pid: 321,
        generation: "worker-sha-process-one",
        protocolVersion: INSTANCE_PROTOCOL_VERSION,
        commitSha: "1234567890abcdef1234567890abcdef12345678",
      });
      expect(response.status).toBe(200);

      const followers = h.hub.list();
      expect(followers).toHaveLength(1);
      expect(followers[0].id).toBe("worker-sha");
      expect(followers[0].commitSha).toBe("1234567890abcdef1234567890abcdef12345678");
      expect(followers[0].protocolVersion).toBe(INSTANCE_PROTOCOL_VERSION);
      expect(followers[0].updateStatus).toBeUndefined();
    });

    it("fences update against disconnected followers and unsafe revisions", async () => {
      const h = await setup();
      await h.register("worker-fence");

      expect(() =>
        h.hub.updateFollower("unknown", { targetSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" })
      ).toThrow("Follower unknown is not connected");

      expect(() => h.hub.updateFollower("worker-fence", { targetSha: "abcdef0" })).toThrow(
        "Invalid target SHA"
      );
      expect(() => h.hub.updateFollower("worker-fence", { branch: "--upload-pack=bad" })).toThrow(
        "Invalid update branch"
      );
    });

    it("triggers authenticated update via HTTP and delivers update command via /poll", async () => {
      const h = await setup();
      const identity = await h.register("worker-update");

      // Unauthenticated request fails
      const unauth = await fetch(`${h.origin}/followers/worker-update/update`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ targetSha: "1111111111111111111111111111111111111111" }),
      });
      expect(unauth.status).toBe(401);

      // Authenticated POST triggers update
      const updateRes = await h.post("/followers/worker-update/update", {
        targetSha: "1111111111111111111111111111111111111111",
        branch: "staging",
      });
      expect(updateRes.status).toBe(200);
      const updateJson = (await updateRes.json()) as {
        ok: boolean;
        update: { updateId: string; status: string };
      };
      expect(updateJson.ok).toBe(true);
      expect(updateJson.update.status).toBe("pending");

      // GET update status
      const getRes = await h.get("/followers/worker-update/update");
      expect(getRes.status).toBe(200);
      const getJson = (await getRes.json()) as {
        followerId: string;
        updateStatus: { updateId: string };
      };
      expect(getJson.followerId).toBe("worker-update");
      expect(getJson.updateStatus.updateId).toBe(updateJson.update.updateId);
      // Poll delivers the update command
      const pollRes = await h.post("/poll", identity);
      expect(pollRes.status).toBe(200);
      const commands = (await pollRes.json()) as Array<{
        type: string;
        updateId: string;
        targetSha?: string;
      }>;
      expect(commands).toHaveLength(1);
      expect(commands[0].type).toBe("update");
      expect(commands[0].updateId).toBe(updateJson.update.updateId);
      expect(commands[0].targetSha).toBe("1111111111111111111111111111111111111111");

      // Follower posts $instance status event back
      await h.post("/events", {
        ...identity,
        batchId: "status-batch",
        events: [
          {
            eventId: "status-event-1",
            actorId: "$instance",
            message: {
              type: "update_status",
              updateId: updateJson.update.updateId,
              status: "building",
              step: "build",
              oldSha: "0000000000000000000000000000000000000000",
              newSha: "1111111111111111111111111111111111111111",
            },
          },
        ],
      });

      const updatedInfo = h.hub.list().find((f) => f.id === "worker-update");
      expect(updatedInfo?.updateStatus?.status).toBe("building");
      expect(updatedInfo?.updateStatus?.step).toBe("build");
    });

    it("keeps the authenticated manual endpoint usable after an automatic failure", async () => {
      const root = mkdtempSync(join(tmpdir(), "follower-manual-override-"));
      try {
        const targetSha = "a".repeat(40);
        const store = new FollowerUpdateTriggerStore(root);
        store.createTrigger({ targetSha, branch: "staging" });
        const h = await setup({ triggerStore: store });
        h.hub.armReconciliation();
        const identity = await h.register("worker-retry");

        const automatic = h.hub.getFollowerUpdateStatus("worker-retry");
        expect(automatic?.status).toBe("pending");

        await h.post("/events", {
          ...identity,
          batchId: "automatic-failure",
          events: [
            {
              eventId: "automatic-failure-event",
              actorId: "$instance",
              message: {
                type: "update_status",
                updateId: automatic?.updateId,
                status: "failed",
                error: "build failed",
                newSha: targetSha,
              },
            },
          ],
        });
        expect(store.hasFailed("worker-retry", targetSha)).toBe(true);

        const retry = await h.post("/followers/worker-retry/update", {
          targetSha,
          branch: "staging",
        });
        expect(retry.status).toBe(200);
        expect((await retry.json()) as { ok: boolean }).toMatchObject({ ok: true });

        const updatedStatus = h.hub.getFollowerUpdateStatus("worker-retry");
        expect(updatedStatus?.status).toBe("pending");
        expect(updatedStatus?.updateId).toBeDefined();
        expect(updatedStatus?.updateId).not.toBe(automatic?.updateId);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("ignores a stale status while an update is active", async () => {
      const h = await setup();
      const identity = await h.register("worker-acceptance");
      const pending = h.hub.updateFollower("worker-acceptance", {
        targetSha: "1111111111111111111111111111111111111111",
      });
      const commands = (await (await h.post("/poll", identity)).json()) as Array<{
        updateId: string;
      }>;
      expect(commands).toHaveLength(1);
      expect(commands[0].updateId).toBe(pending.updateId);
      const updateId = pending.updateId;

      await h.post("/events", {
        ...identity,
        batchId: "acceptance-status",
        events: [
          {
            eventId: "acceptance-status-event",
            actorId: "$instance",
            message: { type: "update_status", updateId, status: "fetching", step: "pull" },
          },
        ],
      });
      await h.post("/events", {
        ...identity,
        batchId: "stale-status",
        events: [
          {
            eventId: "stale-status-event",
            actorId: "$instance",
            message: {
              type: "update_status",
              updateId: "older-update",
              status: "failed",
              error: "late event",
            },
          },
        ],
      });
      expect(h.hub.getFollowerUpdateStatus("worker-acceptance")).toMatchObject({
        updateId,
        status: "fetching",
      });
    });
  });
});

describe("follower protocol window (#719)", () => {
  // The leader speaks N and keeps N−1 fully working; anything older is refused.
  const N = INSTANCE_PROTOCOL_VERSION;
  const targetSha = "b".repeat(40);
  const oldSha = "c".repeat(40);
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  const identity = (id: string, protocolVersion: number, extra: Record<string, unknown> = {}) => ({
    id,
    platform: "linux",
    pid: 321,
    generation: `${id}-process-one`,
    protocolVersion,
    commitSha: oldSha,
    ...extra,
  });

  it("fully admits a deployed v8 follower, holds its runs for the pending update and records it reconciled", async () => {
    // The client is the deployed v8 follower.ts, reduced to its wire handling: it
    // sends its own constant, stops unless the reply carries exactly that constant,
    // and takes an update as a command without actorId whose type is "update",
    // reading targetSha and branch. The literal is the release this leader must
    // still serve; when a bump moves it out of the window, move it to the new N−1.
    const V8 = 8;
    const root = mkdtempSync(join(tmpdir(), "follower-protocol-window-"));
    roots.push(root);
    const store = new FollowerUpdateTriggerStore(root);
    store.createTrigger({ targetSha, branch: "staging" });
    const h = await setup({ triggerStore: store });
    const registered: string[] = [];
    h.hub.onRegister((follower) => registered.push(follower.generation));
    h.hub.armReconciliation();

    const registerV8 = async () => {
      const response = await h.post("/register", identity("lagging", V8));
      expect(response.status).toBe(200);
      const registration = (await response.json()) as { session: string; protocolVersion: number };
      if (registration.protocolVersion !== V8) {
        throw new Error("Incompatible instance protocol; rebuild leader and follower");
      }
      return registration.session;
    };

    await registerV8();
    // A dropped session (410) re-registers the same generation, the reconnect path.
    const session = await registerV8();
    expect(registered).toEqual(["lagging-process-one", "lagging-process-one"]);
    expect(h.hub.list()).toEqual([
      expect.objectContaining({ id: "lagging", protocolVersion: V8, commitSha: oldSha }),
    ]);
    // Full admission: it takes actor placement like any current follower.
    expect(() => h.hub.createHost("lagging", "actor-1")).not.toThrow();
    // Its own update is pending, so new runs on it wait for that update (#1272).
    expect(h.hub.isPlacementHeld("lagging")).toBe(true);

    const commands = (await (await h.post("/poll", { id: "lagging", session })).json()) as Array<
      Record<string, unknown>
    >;
    const updates = commands
      .filter((command) => !("actorId" in command) && command.type === "update")
      .map((command) => ({ targetSha: command.targetSha, branch: command.branch }));
    expect(updates).toEqual([{ targetSha, branch: "staging" }]);
    expect(store.getActiveTrigger()?.attempts.lagging?.status).toBe("pending");

    // The updated process returns as a new generation on the leader's protocol and build.
    const updated = await h.post(
      "/register",
      identity("lagging", N, { generation: "lagging-process-two", commitSha: targetSha })
    );
    expect(updated.status).toBe(200);
    expect(((await updated.json()) as { protocolVersion: number }).protocolVersion).toBe(N);
    expect(store.getActiveTrigger()?.attempts.lagging).toMatchObject({
      status: "success",
      targetSha,
    });
    expect(h.hub.list()).toEqual([
      expect.objectContaining({ id: "lagging", protocolVersion: N, commitSha: targetSha }),
    ]);
    // On the target revision its runs are no longer held.
    expect(h.hub.isPlacementHeld("lagging")).toBe(false);
  });

  it("registers a current-protocol follower normally", async () => {
    const h = await setup();
    const response = await h.post("/register", identity("current", N));
    expect(response.status).toBe(200);
    expect(((await response.json()) as { protocolVersion: number }).protocolVersion).toBe(N);
    expect(h.hub.list()).toEqual([expect.objectContaining({ id: "current", protocolVersion: N })]);
  });

  it.each([
    ["older than N−1", N - 2],
    ["newer than the leader", N + 1],
  ])("rejects a follower %s with 409 and logs its id, protocol version and commitSha", async (_side, protocolVersion) => {
    const records: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    const h = await setup({ logger: captureLogger(records) });
    const response = await h.post("/register", identity("outside", protocolVersion));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "Incompatible instance protocol; rebuild leader and follower",
    });
    expect(h.hub.list()).toEqual([]);
    expect(records.filter((record) => record.event === "follower_register_rejected")).toEqual([
      {
        event: "follower_register_rejected",
        fields: {
          reason: "incompatible_protocol",
          followerId: "outside",
          protocolVersion,
          commitSha: oldSha,
          supportedProtocolVersions: [N - 1, N],
        },
      },
    ]);
  });

  it("refuses a validly authenticated follower whose instance ID is not allowlisted", async () => {
    const records: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    const h = await setup({ logger: captureLogger(records), allowedFollowerIds: ["listed"] });
    const refused = await h.post("/register", identity("unlisted", N));
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({
      error: "Follower instance ID is not in the leader's peers allowlist",
    });
    expect(h.hub.list()).toEqual([]);
    // Without a session, every other control request is refused too.
    expect((await h.post("/poll", { id: "unlisted", session: "" })).status).toBe(410);
    expect(records.filter((r) => r.event === "follower_register_rejected")).toEqual([
      {
        event: "follower_register_rejected",
        fields: {
          reason: "not_allowlisted",
          followerId: "unlisted",
          protocolVersion: N,
          commitSha: oldSha,
        },
      },
    ]);
    const listed = await h.post("/register", identity("listed", N));
    expect(listed.status).toBe(200);
    expect(h.hub.list()).toEqual([expect.objectContaining({ id: "listed" })]);
  });

  it("logs every other register rejection with the same identifying fields", async () => {
    const records: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    const h = await setup({ logger: captureLogger(records) });
    const invalid = await h.post("/register", identity("bad id!", N));
    expect(invalid.status).toBe(400);
    await h.register("fenced", "fenced-old");
    await h.register("fenced", "fenced-new");
    const superseded = await h.post(
      "/register",
      identity("fenced", N, { generation: "fenced-old", commitSha: undefined })
    );
    expect(superseded.status).toBe(409);
    expect(
      records
        .filter((record) => record.event === "follower_register_rejected")
        .map((record) => record.fields)
    ).toEqual([
      {
        reason: "invalid_identity",
        followerId: "bad id!",
        protocolVersion: N,
        commitSha: oldSha,
      },
      {
        reason: "superseded_generation",
        followerId: "fenced",
        protocolVersion: N,
        commitSha: undefined,
      },
    ]);
  });
});

describe("follower file operations (#1013)", () => {
  const operation = {
    kind: "driveFileDownload" as const,
    fileId: "file-1",
    destinationPath: "out.bin",
  };
  const result = { path: "/follower/workers/actor-1/out.bin", bytes: 3, sha256: "a".repeat(64) };
  const upload = {
    kind: "chatAttachmentUpload" as const,
    spaceName: "spaces/A",
    filePath: "report.txt",
    filename: "report.txt",
    mimeType: "text/plain",
    maxBytes: 1234,
  };

  it("sends a v9 follower a download fileOp command and settles on its fileOpResult event", async () => {
    const h = await setup();
    const identity = await h.register("mac");
    h.hub.createHost("mac", "actor-1");

    const pending = h.hub.fileOp("mac", "actor-1", operation);
    expect(pending).toBeDefined();
    const commands = (await (await h.post("/poll", identity)).json()) as Array<{
      actorId: string;
      message: { type: string; requestId: string; operation: unknown };
    }>;
    const command = commands.find((c) => c.message.type === "fileOp");
    expect(command).toMatchObject({ actorId: "actor-1", message: { operation } });

    // An answer for a different actor does not settle this request.
    await h.post("/events", {
      ...identity,
      batchId: "wrong-actor",
      events: [
        {
          eventId: "wrong-actor-result",
          actorId: "actor-2",
          message: { type: "fileOpResult", requestId: command?.message.requestId, error: "no" },
        },
      ],
    });
    await h.post("/events", {
      ...identity,
      batchId: "result",
      events: [
        {
          eventId: "result-event",
          actorId: "actor-1",
          message: {
            type: "fileOpResult",
            requestId: command?.message.requestId,
            result: { ...result, extra: "dropped" },
          },
        },
      ],
    });
    await expect(pending).resolves.toEqual(result);
  });

  it("rejects with the follower's refusal and on a malformed result", async () => {
    const h = await setup();
    const identity = await h.register("mac");
    const refused = expect(h.hub.fileOp("mac", "actor-1", operation)).rejects.toThrow(
      "this follower has no Google Drive credentials: missing drive-token.json"
    );
    const malformed = expect(h.hub.fileOp("mac", "actor-1", operation)).rejects.toThrow(
      "Follower mac returned a malformed file result"
    );
    const commands = (await (await h.post("/poll", identity)).json()) as Array<{
      message: { requestId: string };
    }>;
    const [first, second] = commands.map((c) => c.message.requestId);
    await h.post("/events", {
      ...identity,
      batchId: "answers",
      events: [
        {
          eventId: "refusal",
          actorId: "actor-1",
          message: {
            type: "fileOpResult",
            requestId: first,
            error: "this follower has no Google Drive credentials: missing drive-token.json",
          },
        },
        {
          eventId: "malformed",
          actorId: "actor-1",
          message: { type: "fileOpResult", requestId: second, result: { path: "x", bytes: -1 } },
        },
      ],
    });
    await refused;
    await malformed;
  });

  it("keeps v9 downloads working but refuses a Chat upload without its capability offer", async () => {
    const h = await setup();
    const response = await h.post("/register", {
      id: "lagging",
      platform: "linux",
      pid: 321,
      generation: "lagging-process-one",
      protocolVersion: 9,
    });
    expect(response.status).toBe(200);
    const identity = { id: "lagging", ...((await response.json()) as { session: string }) };
    const pending = h.hub.fileOp("lagging", "actor-1", operation);
    expect(pending).toBeDefined();
    expect(h.hub.fileOp("lagging", "actor-1", upload)).toBeUndefined();
    const commands = (await (await h.post("/poll", identity)).json()) as Array<{
      message: { type: string; requestId: string; operation: unknown };
    }>;
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ message: { type: "fileOp", operation } });
    await h.post("/events", {
      ...identity,
      batchId: "v9-download-result",
      events: [
        {
          eventId: "v9-download-result-event",
          actorId: "actor-1",
          message: { type: "fileOpResult", requestId: commands[0]?.message.requestId, result },
        },
      ],
    });
    await expect(pending).resolves.toEqual(result);
  });

  it("returns undefined for a v8 follower, so its actors keep the file-operation refusal", async () => {
    const h = await setup();
    const response = await h.post("/register", {
      id: "lagging",
      platform: "linux",
      pid: 321,
      generation: "lagging-process-one",
      protocolVersion: 8,
      chatAttachmentUpload: { version: 1 },
    });
    expect(response.status).toBe(200);
    expect(h.hub.fileOp("lagging", "actor-1", operation)).toBeUndefined();
    expect(h.hub.fileOp("lagging", "actor-1", upload)).toBeUndefined();
  });

  it("dispatches an offered Chat upload and rejects a result for the wrong pending operation", async () => {
    const h = await setup();
    const response = await h.post("/register", {
      id: "mac",
      platform: "darwin",
      pid: 123,
      generation: "mac-process-one",
      protocolVersion: INSTANCE_PROTOCOL_VERSION,
      chatAttachmentUpload: { version: 1 },
    });
    expect(response.status).toBe(200);
    const identity = {
      id: "mac",
      generation: "mac-process-one",
      ...((await response.json()) as { session: string; leaderToken: string }),
    };
    const tokenResult = expect(h.hub.fileOp("mac", "actor-1", upload)).resolves.toEqual({
      attachmentDataRef: { attachmentUploadToken: "opaque-upload-token" },
    });
    const wrongShape = expect(h.hub.fileOp("mac", "actor-1", upload)).rejects.toThrow(
      "Follower mac returned a malformed file result"
    );
    const commands = (await (await h.post("/poll", identity)).json()) as Array<{
      message: { requestId: string };
    }>;
    await h.post("/events", {
      ...identity,
      batchId: "upload-results",
      events: [
        {
          eventId: "token-result",
          actorId: "actor-1",
          message: {
            type: "fileOpResult",
            requestId: commands[0]?.message.requestId,
            result: { attachmentDataRef: { attachmentUploadToken: "opaque-upload-token" } },
          },
        },
        {
          eventId: "wrong-upload-result",
          actorId: "actor-1",
          message: {
            type: "fileOpResult",
            requestId: commands[1]?.message.requestId,
            result,
          },
        },
      ],
    });
    await tokenResult;
    await wrongShape;
  });

  it("rejects for a follower that is not connected", async () => {
    const h = await setup();
    await expect(h.hub.fileOp("absent", "actor-1", operation)).rejects.toThrow(
      "Follower absent is not connected"
    );
  });

  it("rejects a pending operation when its follower generation is replaced", async () => {
    const h = await setup();
    await h.register("mac", "mac-process-a");
    const pending = expect(h.hub.fileOp("mac", "actor-1", operation)).rejects.toThrow(
      "Follower mac disconnected during a file operation"
    );
    await h.register("mac", "mac-process-b");
    await pending;
  });

  it("rejects a file operation the follower never answers, and ignores a late answer", async () => {
    vi.useFakeTimers();
    try {
      const remote = new RemoteInstance("mac", "darwin", 1);
      const pending = remote.fileOp("mac-actor", operation);
      const timedOut = expect(pending).rejects.toThrow(
        "Follower mac did not finish the file operation within 30 minutes; the file may still appear at the destination"
      );
      const command = remote.commands.find((c) => "actorId" in c && c.message.type === "fileOp");
      await vi.advanceTimersByTimeAsync(FILE_OP_TIMEOUT_MS);
      await timedOut;
      // A result after the deadline settles nothing and does not throw.
      remote.receive({
        actorId: "mac-actor",
        message: {
          type: "fileOpResult",
          requestId: (command as { message: { requestId: string } }).message.requestId,
          result,
        },
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("bounded execution and material reads (#1020)", () => {
  const RUN = "0f7e3c1a-1111-4222-8333-444455556666";
  const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

  async function registerWith(h: Awaited<ReturnType<typeof setup>>, id: string, offer?: object) {
    const response = await h.post("/register", {
      id,
      platform: "linux",
      pid: 7,
      generation: `${id}-process-one`,
      protocolVersion: INSTANCE_PROTOCOL_VERSION,
      ...(offer ? { boundedExecution: offer } : {}),
    });
    expect(response.status).toBe(200);
    const reply = (await response.json()) as Record<string, unknown> & {
      session: string;
      leaderToken: string;
    };
    return { reply, identity: { id, generation: `${id}-process-one`, ...reply } };
  }

  it("echoes the capability only to a follower that offers it, on registration and reconnect", async () => {
    const h = await setup();
    const offered = await registerWith(h, "new", { version: 1 });
    expect(offered.reply.boundedExecution).toEqual({ version: 1 });
    // An N−1 follower sends nothing and hears nothing back.
    const legacy = await registerWith(h, "old");
    expect(legacy.reply).not.toHaveProperty("boundedExecution");
    // An unknown version is not an offer.
    const future = await registerWith(h, "future", { version: 2 });
    expect(future.reply).not.toHaveProperty("boundedExecution");
    // A same-process reconnect that stops offering it loses it.
    const again = await registerWith(h, "new");
    expect(again.reply).not.toHaveProperty("boundedExecution");
    await expect(
      h.hub.materialRead("new", "actor-1", { runId: RUN, kind: "output" })
    ).rejects.toMatchObject({
      reason: "unsupported",
    });
  });

  it("reads one original through /poll and /events and verifies it byte for byte", async () => {
    const h = await setup();
    const { identity } = await registerWith(h, "mac", { version: 1 });
    const content = Buffer.from("the whole prompt ✓", "utf8");
    const pending = h.hub.materialRead("mac", "actor-1", { runId: RUN, kind: "prompt" });
    const commands = (await (await h.post("/poll", identity)).json()) as Array<{
      actorId: string;
      message: { type: string; requestId: string; runId: string; kind: string };
    }>;
    const command = commands.find((c) => c.message.type === "materialRead");
    expect(command).toMatchObject({ actorId: "actor-1", message: { runId: RUN, kind: "prompt" } });
    const answer = (eventId: string, actorId: string, result: object) =>
      h.post("/events", {
        ...identity,
        batchId: eventId,
        events: [
          {
            eventId,
            actorId,
            message: { type: "materialReadResult", requestId: command?.message.requestId, result },
          },
        ],
      });
    const ok = {
      status: "ok",
      attempt: 2,
      bytes: content.length,
      sha256: sha(content),
      content: content.toString("base64"),
    };
    // Another actor's answer settles nothing.
    await answer("wrong-actor", "actor-2", ok);
    await answer("right-actor", "actor-1", ok);
    const read = await pending;
    expect(read).toMatchObject({ status: "ok", attempt: 2, bytes: content.length });
    expect(read.status === "ok" && read.content.equals(content)).toBe(true);
  });

  it("rejects for an absent follower", async () => {
    const h = await setup();
    await expect(
      h.hub.materialRead("absent", "actor-1", { runId: RUN, kind: "output" })
    ).rejects.toMatchObject({ reason: "offline" });
  });

  it("refuses an unsupported host, bounds reads in flight, times out and rejects on close", async () => {
    vi.useFakeTimers();
    try {
      const legacy = new RemoteInstance("old", "linux", 1);
      await expect(legacy.materialRead("a", { runId: RUN, kind: "output" })).rejects.toBeInstanceOf(
        MaterialReadUnavailableError
      );
      expect(legacy.commands).toHaveLength(0);

      const remote = new RemoteInstance("mac", "darwin", 1);
      remote.boundedExecution = true;
      const inFlight = Array.from({ length: MATERIAL_READS_PER_HOST }, () =>
        remote.materialRead("a", { runId: RUN, kind: "output" })
      );
      const outcomes = inFlight.map((p) =>
        p.catch((err: MaterialReadUnavailableError) => err.reason)
      );
      await expect(remote.materialRead("a", { runId: RUN, kind: "output" })).rejects.toMatchObject({
        reason: "busy",
      });
      await vi.advanceTimersByTimeAsync(MATERIAL_READ_TIMEOUT_MS);
      expect(await Promise.all(outcomes)).toEqual(Array(MATERIAL_READS_PER_HOST).fill("timeout"));

      const open = remote.materialRead("a", { runId: RUN, kind: "output" });
      const closed = expect(open).rejects.toMatchObject({ reason: "disconnected" });
      remote.close();
      await closed;
    } finally {
      vi.useRealTimers();
    }
  });

  it("turns a corrupt, mismatched or malformed answer into integrity or error, never content", async () => {
    const remote = new RemoteInstance("mac", "darwin", 1);
    remote.boundedExecution = true;
    const content = Buffer.from("original");
    const reply = (request: { kind: "prompt" | "output"; attempt?: number }, result: object) => {
      const pending = remote.materialRead("a", { runId: RUN, ...request });
      const command = remote.commands.at(-1) as { message: { requestId: string } };
      remote.receive({
        actorId: "a",
        message: { type: "materialReadResult", requestId: command.message.requestId, result },
      } as Parameters<RemoteInstance["receive"]>[0]);
      return pending;
    };
    const good = {
      status: "ok",
      bytes: content.length,
      sha256: sha(content),
      content: content.toString("base64"),
    };
    expect(await reply({ kind: "output" }, { ...good, content: "dGFtcGVyZWQ=" })).toEqual({
      status: "integrity",
    });
    expect(await reply({ kind: "output" }, { ...good, bytes: -1 })).toEqual({
      status: "error",
      error: "malformed material read reply",
    });
    // A prompt answer for a different attempt than the one asked for is refused.
    expect(await reply({ kind: "prompt", attempt: 3 }, { ...good, attempt: 2 })).toEqual({
      status: "error",
      error: "malformed material read reply",
    });
    expect(await reply({ kind: "prompt", attempt: 3 }, { ...good, attempt: 3 })).toMatchObject({
      status: "ok",
      attempt: 3,
    });
    expect(await reply({ kind: "output" }, { status: "missing" })).toEqual({ status: "missing" });
  });
});

describe("workspace sweep capability (#1338)", () => {
  async function registerWith(h: Awaited<ReturnType<typeof setup>>, id: string, offer?: object) {
    const response = await h.post("/register", {
      id,
      platform: "linux",
      pid: 7,
      generation: `${id}-process-one`,
      protocolVersion: INSTANCE_PROTOCOL_VERSION,
      ...(offer ? { workspaceSweep: offer } : {}),
    });
    expect(response.status).toBe(200);
    const reply = (await response.json()) as Record<string, unknown> & {
      session: string;
      leaderToken: string;
    };
    return { reply, identity: { id, generation: `${id}-process-one`, ...reply } };
  }

  it("echoes the capability only to a follower that offers it, on registration and reconnect", async () => {
    const h = await setup();
    const offered = await registerWith(h, "new", { version: 1 });
    expect(offered.reply.workspaceSweep).toEqual({ version: 1 });
    const legacy = await registerWith(h, "old");
    expect(legacy.reply).not.toHaveProperty("workspaceSweep");
    const future = await registerWith(h, "future", { version: 2 });
    expect(future.reply).not.toHaveProperty("workspaceSweep");
    // Same-process reconnect that stops offering it loses it before onRegister runs.
    let seenCapOnReconnect: boolean | undefined;
    h.hub.onRegister((follower) => {
      seenCapOnReconnect = follower.workspaceSweep;
    });
    const again = await registerWith(h, "new");
    expect(again.reply).not.toHaveProperty("workspaceSweep");
    expect(seenCapOnReconnect).toBe(false);
  });

  it("sends {id, retired} only to a negotiated follower and sends nothing when empty or un-negotiated", async () => {
    const h = await setup();
    const capable = await registerWith(h, "capable", { version: 1 });
    const legacy = await registerWith(h, "legacy");

    // Empty registry sends nothing.
    expect(h.hub.sweepWorkspaces("capable", [])).toBe(false);
    // Un-negotiated follower receives nothing.
    expect(h.hub.sweepWorkspaces("legacy", [{ id: "a", retired: true }])).toBe(false);

    const extraFields = [{ id: "a", retired: true, extra: "drop-me" }] as unknown as Array<{
      id: string;
      retired: boolean;
    }>;
    expect(h.hub.sweepWorkspaces("capable", extraFields)).toBe(true);

    const capableCommands = (await (await h.post("/poll", capable.identity)).json()) as Array<{
      type: string;
      actors?: unknown;
    }>;
    expect(capableCommands).toEqual([
      { type: "workspaceSweep", actors: [{ id: "a", retired: true }] },
    ]);

    // Legacy follower's poll completes with nothing queued (abort immediately rather than waiting 20s).
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 50);
    await fetch(`${h.origin}/poll`, {
      method: "POST",
      headers: { authorization: `Bearer ${h.token}`, "content-type": "application/json" },
      body: JSON.stringify(legacy.identity),
      signal: controller.signal,
    }).catch(() => {});
    clearTimeout(timer);
    expect(h.hub.list().find((f) => f.id === "legacy")).toBeTruthy();
  });

  it("tracks host existence and fires onActorExit once per accepted exit event", async () => {
    const h = await setup();
    const capable = await registerWith(h, "capable", { version: 1 });
    h.hub.createHost("capable", "actor-1");
    expect(h.hub.hasActorHost("capable", "actor-1")).toBe(true);
    expect(h.hub.hasActorHost("capable", "missing")).toBe(false);

    const exits: Array<{ followerId: string; actorId: string; hostAliveDuringCallback: boolean }> =
      [];
    h.hub.onActorExit((follower, actorId) => {
      exits.push({
        followerId: follower.id,
        actorId,
        hostAliveDuringCallback: h.hub.hasActorHost(follower.id, actorId),
      });
    });

    const exitBatch = {
      ...capable.identity,
      batchId: "b-exit",
      events: [
        {
          eventId: "ev-exit-1",
          actorId: "actor-1",
          message: { type: "exit", code: 0, signal: null },
        },
      ],
    };
    await h.post("/events", exitBatch);
    // Replayed eventId does not re-fire onActorExit.
    await h.post("/events", { ...exitBatch, batchId: "b-exit-retry" });

    expect(exits).toEqual([
      { followerId: "capable", actorId: "actor-1", hostAliveDuringCallback: false },
    ]);
  });
});

describe("lost follower command redelivery (#1371)", () => {
  it("starts an admitted run exactly once when the poll response carrying its admission is dropped (#1371)", async () => {
    const h = await setup();
    const regRes = await h.post("/register", {
      id: "mac",
      platform: "darwin",
      pid: 123,
      generation: "mac-process-one",
      protocolVersion: INSTANCE_PROTOCOL_VERSION,
      commandAck: COMMAND_ACK_CAPABILITY,
    });
    expect(regRes.status).toBe(200);
    const registration = (await regRes.json()) as {
      session: string;
      leaderToken: string;
      commandAck?: CommandAckNegotiated;
    };
    expect(registration.commandAck?.version).toBe(1);
    expect(typeof registration.commandAck?.streamId).toBe("string");
    const identity = { id: "mac", session: registration.session };
    const commandAck = new FollowerCommandAckTracker();
    commandAck.onRegister(registration.commandAck);
    const cwd = mkdtempSync(join(tmpdir(), "rusa-hub-1371-"));
    let eventBatchSeq = 0;
    let stopPolling = false;
    let pollController: AbortController | undefined;
    let admitRequestId: number | undefined;
    let droppedAdmissionResponses = 0;
    let runStarts = 0;
    let completions = 0;

    const sendCommand = (
      host: ReturnType<FollowerHub["createHost"]>,
      command: Parameters<ReturnType<FollowerHub["createHost"]>["send"]>[0]
    ) => {
      host.send(command, (error) => {
        if (error) throw error;
      });
    };

    const follower = new FollowerInstance(
      cwd,
      false,
      (event) => {
        const batchId = `batch-${++eventBatchSeq}`;
        void h.post("/events", { ...identity, batchId, events: [event] }).catch(() => {});
      },
      createProvider
    );

    const pollLoop = (async () => {
      while (!stopPolling) {
        pollController = new AbortController();
        let response: Response;
        try {
          response = await fetch(`${h.origin}/poll`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${h.token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ ...identity, ...commandAck.pollBody() }),
            signal: pollController.signal,
          });
        } catch {
          if (stopPolling) break;
          continue;
        }
        if (!response.ok) break;
        const commands = (await response.json()) as FollowerCommand[];
        const carriesAdmission = commands.some(
          (cmd) =>
            "actorId" in cmd &&
            cmd.message.type === "reply" &&
            admitRequestId !== undefined &&
            cmd.message.requestId === admitRequestId
        );
        if (carriesAdmission && droppedAdmissionResponses === 0) {
          // Simulate the follower never reading this poll response (e.g. client timeout)
          // while keeping the same session alive on subsequent polls.
          droppedAdmissionResponses++;
          continue;
        }
        commandAck.processBatch(commands, (cmd) => {
          if ("actorId" in cmd) follower.dispatch(cmd);
        });
      }
    })();

    try {
      const host = h.hub.createHost("mac", "actor-1");
      const ready = once(host, "message");
      host.on("message", (msg) => {
        if (msg.type === "runStart") {
          runStarts++;
          return;
        }
        if (msg.type !== "request") return;
        if (msg.request.op === "beforeRun") {
          sendCommand(host, {
            type: "reply",
            requestId: msg.requestId,
            value: { allowed: true },
          });
        } else if (msg.request.op === "prepareMount") {
          sendCommand(host, { type: "reply", requestId: msg.requestId, value: undefined });
        } else if (msg.request.op === "admit") {
          admitRequestId = msg.requestId;
          sendCommand(host, {
            type: "reply",
            requestId: msg.requestId,
            value: {
              record: {
                id: "actor-1",
                parentId: null,
                handle: "test-actor",
                charter: "test",
                status: "active",
                model: "fake",
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              },
              prompt: JSON.stringify({ parentId: "parent", charter: "test", messages: [] }),
              selected: { provider: "instance-fixture", model: "fake" },
              responsive: true,
            },
          });
        } else if (msg.request.op === "providerAttempt" || msg.request.op === "sendMessage") {
          sendCommand(host, { type: "reply", requestId: msg.requestId, value: undefined });
        } else if (msg.request.op === "complete") {
          completions++;
          sendCommand(host, { type: "reply", requestId: msg.requestId, value: undefined });
        }
      });

      sendCommand(host, {
        type: "init",
        bootstrap: {
          id: "actor-1",
          cwd,
          modelConfig: [{ provider: "instance-fixture", model: "fake" }],
          providerOptions: { delayMs: 5 },
          actorOptions: { debounceMs: 0 },
        },
      });
      expect((await ready)[0]).toMatchObject({ type: "ready" });

      sendCommand(host, { type: "wake", nudge: { priority: "responsive" } });

      await waitUntil(() => droppedAdmissionResponses === 1, 2_000);
      await waitUntil(() => completions === 1, 2_000);
      expect(runStarts).toBe(1);
    } finally {
      stopPolling = true;
      pollController?.abort();
      await pollLoop;
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("resets command sequence on a fresh stream after leader restart so new commands execute once (#1371)", async () => {
    const commandAck = new FollowerCommandAckTracker();

    // First leader instance: advance the follower's processed sequence to 3.
    const h1 = await setup();
    const reg1Res = await h1.post("/register", {
      id: "mac",
      platform: "darwin",
      pid: 123,
      generation: "mac-process-one",
      protocolVersion: INSTANCE_PROTOCOL_VERSION,
      commandAck: COMMAND_ACK_CAPABILITY,
    });
    expect(reg1Res.status).toBe(200);
    const reg1 = (await reg1Res.json()) as {
      session: string;
      commandAck?: CommandAckNegotiated;
    };
    expect(reg1.commandAck?.version).toBe(1);
    const firstStreamId = reg1.commandAck?.streamId;
    expect(typeof firstStreamId).toBe("string");
    commandAck.onRegister(reg1.commandAck);

    const host1 = h1.hub.createHost("mac", "actor-1");
    for (let i = 0; i < 3; i++) {
      host1.send({ type: "wake" }, (error) => {
        if (error) throw error;
      });
    }
    const poll1 = await h1.post("/poll", {
      id: "mac",
      session: reg1.session,
      ...commandAck.pollBody(),
    });
    expect(poll1.status).toBe(200);
    const batch1 = (await poll1.json()) as FollowerCommand[];
    expect(batch1.map((c) => c.seq)).toEqual([1, 2, 3]);
    let applied1 = 0;
    commandAck.processBatch(batch1, () => {
      applied1++;
    });
    expect(applied1).toBe(3);
    expect(commandAck.pollBody()).toEqual({ commandStreamId: firstStreamId, ackSeq: 3 });

    // Leader restarts: fresh hub and RemoteInstance with a new streamId and seq starting at 1.
    await h1.hub.close();
    const h2 = await setup();
    const reg2Res = await h2.post("/register", {
      id: "mac",
      platform: "darwin",
      pid: 123,
      generation: "mac-process-one",
      protocolVersion: INSTANCE_PROTOCOL_VERSION,
      commandAck: COMMAND_ACK_CAPABILITY,
    });
    expect(reg2Res.status).toBe(200);
    const reg2 = (await reg2Res.json()) as {
      session: string;
      commandAck?: CommandAckNegotiated;
    };
    expect(reg2.commandAck?.version).toBe(1);
    expect(reg2.commandAck?.streamId).not.toBe(firstStreamId);
    commandAck.onRegister(reg2.commandAck);
    expect(commandAck.pollBody()).toEqual({
      commandStreamId: reg2.commandAck?.streamId,
      ackSeq: 0,
    });

    const host2 = h2.hub.createHost("mac", "actor-1");
    host2.send({ type: "wake" }, (error) => {
      if (error) throw error;
    });

    // A stale streamId ack must be ignored by the new leader.
    const stalePoll = await h2.post("/poll", {
      id: "mac",
      session: reg2.session,
      commandStreamId: firstStreamId,
      ackSeq: 3,
    });
    expect(stalePoll.status).toBe(200);
    const staleBatch = (await stalePoll.json()) as FollowerCommand[];
    expect(staleBatch).toHaveLength(1);
    expect(staleBatch[0]?.seq).toBe(1);

    // The follower's reset tracker executes seq 1 once, and ignores a redelivery of seq 1.
    let applied2 = 0;
    commandAck.processBatch(staleBatch, () => {
      applied2++;
    });
    expect(applied2).toBe(1);
    expect(commandAck.pollBody()).toEqual({
      commandStreamId: reg2.commandAck?.streamId,
      ackSeq: 1,
    });
    commandAck.processBatch(staleBatch, () => {
      applied2++;
    });
    expect(applied2).toBe(1);
  });

  it("preserves streamId, unacked commands, and lastProcessedSeq across same-generation re-register (#1371)", async () => {
    const h = await setup();
    const reg1Res = await h.post("/register", {
      id: "mac",
      platform: "darwin",
      pid: 123,
      generation: "mac-gen-same",
      protocolVersion: INSTANCE_PROTOCOL_VERSION,
      commandAck: COMMAND_ACK_CAPABILITY,
    });
    expect(reg1Res.status).toBe(200);
    const reg1 = (await reg1Res.json()) as {
      session: string;
      commandAck?: CommandAckNegotiated;
    };
    const streamId = reg1.commandAck?.streamId;
    expect(typeof streamId).toBe("string");

    const commandAck = new FollowerCommandAckTracker();
    commandAck.onRegister(reg1.commandAck);

    const host = h.hub.createHost("mac", "actor-1");
    host.send({ type: "wake" }, () => {});
    const poll1 = await h.post("/poll", {
      id: "mac",
      session: reg1.session,
      ...commandAck.pollBody(),
    });
    expect(poll1.status).toBe(200);
    const batch1 = (await poll1.json()) as FollowerCommand[];
    expect(batch1.map((c) => c.seq)).toEqual([1]);

    // Process seq 1, then enqueue seq 2 and simulate a dropped poll + same-generation re-register.
    const appliedSeqs: number[] = [];
    commandAck.processBatch(batch1, (cmd) => {
      if (cmd.seq !== undefined) appliedSeqs.push(cmd.seq);
    });
    expect(appliedSeqs).toEqual([1]);

    host.send({ type: "wake" }, () => {});
    const reg2Res = await h.post("/register", {
      id: "mac",
      platform: "darwin",
      pid: 123,
      generation: "mac-gen-same",
      protocolVersion: INSTANCE_PROTOCOL_VERSION,
      commandAck: COMMAND_ACK_CAPABILITY,
    });
    expect(reg2Res.status).toBe(200);
    const reg2 = (await reg2Res.json()) as {
      session: string;
      commandAck?: CommandAckNegotiated;
    };
    expect(reg2.commandAck?.streamId).toBe(streamId);

    // onRegister with the same streamId preserves lastProcessedSeq = 1.
    commandAck.onRegister(reg2.commandAck);
    expect(commandAck.pollBody()).toEqual({ commandStreamId: streamId, ackSeq: 1 });

    // Polling with the new session acknowledges seq 1 and delivers only unacked seq 2.
    const poll2 = await h.post("/poll", {
      id: "mac",
      session: reg2.session,
      ...commandAck.pollBody(),
    });
    expect(poll2.status).toBe(200);
    const batch2 = (await poll2.json()) as FollowerCommand[];
    expect(batch2.map((c) => c.seq)).toEqual([2]);
    commandAck.processBatch(batch2, (cmd) => {
      if (cmd.seq !== undefined) appliedSeqs.push(cmd.seq);
    });
    expect(appliedSeqs).toEqual([1, 2]);
  });

  it("acks a throwing command once, redelivers the next command once, and drains the leader queue (#1371)", async () => {
    const h = await setup();
    const regRes = await h.post("/register", {
      id: "mac",
      platform: "darwin",
      pid: 123,
      generation: "mac-gen-throw",
      protocolVersion: INSTANCE_PROTOCOL_VERSION,
      commandAck: COMMAND_ACK_CAPABILITY,
    });
    expect(regRes.status).toBe(200);
    const reg = (await regRes.json()) as {
      session: string;
      commandAck?: CommandAckNegotiated;
    };
    const streamId = reg.commandAck?.streamId;
    expect(typeof streamId).toBe("string");

    const commandAck = new FollowerCommandAckTracker();
    commandAck.onRegister(reg.commandAck);

    const host = h.hub.createHost("mac", "actor-1");
    host.send({ type: "wake" }, () => {});
    host.send({ type: "wake" }, () => {});

    // First poll delivers [seq 1, seq 2].
    const poll1 = await h.post("/poll", {
      id: "mac",
      session: reg.session,
      ...commandAck.pollBody(),
    });
    expect(poll1.status).toBe(200);
    const batch1 = (await poll1.json()) as FollowerCommand[];
    expect(batch1.map((c) => c.seq)).toEqual([1, 2]);

    // seq 1 throws synchronously inside apply(); seq 2 is not reached in this batch.
    const appliedSeqs: number[] = [];
    expect(() =>
      commandAck.processBatch(batch1, (cmd) => {
        if (cmd.seq !== undefined) appliedSeqs.push(cmd.seq);
        if (cmd.seq === 1) throw new Error("deterministic dispatch rejection");
      })
    ).toThrow("deterministic dispatch rejection");
    expect(appliedSeqs).toEqual([1]);
    expect(commandAck.pollBody()).toEqual({ commandStreamId: streamId, ackSeq: 1 });

    // Following poll acks seq 1 and redelivers only seq 2.
    const poll2 = await h.post("/poll", {
      id: "mac",
      session: reg.session,
      ...commandAck.pollBody(),
    });
    expect(poll2.status).toBe(200);
    const batch2 = (await poll2.json()) as FollowerCommand[];
    expect(batch2.map((c) => c.seq)).toEqual([2]);

    commandAck.processBatch(batch2, (cmd) => {
      if (cmd.seq !== undefined) appliedSeqs.push(cmd.seq);
    });
    expect(appliedSeqs).toEqual([1, 2]);
    expect(commandAck.pollBody()).toEqual({ commandStreamId: streamId, ackSeq: 2 });

    // Third poll with ackSeq 2 drains the leader's retained queue; enqueueing a
    // third command proves seq 1 and seq 2 are gone and only seq 3 is delivered.
    host.send({ type: "wake" }, () => {});
    const poll3 = await h.post("/poll", {
      id: "mac",
      session: reg.session,
      ...commandAck.pollBody(),
    });
    expect(poll3.status).toBe(200);
    const batch3 = (await poll3.json()) as FollowerCommand[];
    expect(batch3.map((c) => c.seq)).toEqual([3]);
  });
});
