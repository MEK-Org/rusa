import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import Database from "better-sqlite3";
import { runMigrations } from "../../src/db/migrations/runner.js";
import { SqliteActorRepository } from "../../src/db/repositories/sqlite-actor-repository.js";

export async function listen(server: Server, port = 0) {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Missing listener");
  return `http://127.0.0.1:${address.port}`;
}

async function home(name: string, handles: string[], guestIds: string[]) {
  const db = new Database(":memory:");
  runMigrations(db);
  const actors = new SqliteActorRepository(db);
  for (const [index, displayHandle] of handles.entries()) {
    actors.upsert({
      id: String(index),
      displayHandle,
      charter: "Private demo charter",
      context: { type: "native" },
      parentId: null,
      status: "active",
      createdAt: new Date().toISOString(),
    });
  }
  const grants = new Map<string, string[]>([
    [randomUUID(), ["0", "1", "2"]],
    [randomUUID(), guestIds],
  ]);
  const [member, guest] = grants.keys();
  const server = createServer((req, res) => {
    const allowed = grants.get(req.headers.authorization ?? "");
    if (!allowed || req.method !== "GET" || req.url !== "/directory") {
      res.writeHead(403).end();
      return;
    }
    const rows = actors
      .list()
      .filter((actor) => allowed.includes(actor.id))
      .map((actor) => ({ id: actor.id, handle: actor.displayHandle }));
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(rows));
  });
  const url = await listen(server);
  console.log(name, url);
  async function read(guestView: boolean) {
    const response = await fetch(`${url}/directory`, {
      headers: { Authorization: guestView ? guest : member },
      signal: AbortSignal.timeout(1200),
      redirect: "error",
    });
    if (!response.ok) throw Error("Directory unavailable");
    return response.text();
  }
  return { server, read, url };
}

export const north = await home(
  "North",
  ["swift-fox", "grey-heron", "blue-jay", "hidden-north"],
  ["0"]
);
export const south = await home(
  "South",
  ["swift-fox", "gold-finch", "sea-otter", "hidden-south"],
  ["0", "2"]
);
const page = readFileSync(new URL("../../scripts/peers/index.html", import.meta.url));
export const gateway = createServer(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; connect-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'"
  );
  if (req.method !== "GET") return res.writeHead(405).end();
  const [pathname, query] = (req.url ?? "/").split("?");
  const searchParams = new URLSearchParams(query);
  if (pathname === "/")
    return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(page);
  const read = pathname === "/north" ? north.read : pathname === "/south" ? south.read : null;
  if (!read) return res.writeHead(404).end();
  try {
    const data = await read(searchParams.get("view") !== "member");
    res.writeHead(200, { "Content-Type": "application/json" }).end(data);
  } catch {
    res.writeHead(503).end();
  }
});
export const base = await listen(gateway, Number(process.argv[2] ?? 4173));
console.log("Dashboard", base);
