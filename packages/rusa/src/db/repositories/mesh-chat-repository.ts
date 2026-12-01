import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";

export interface MeshChat {
  id: string;
  ts: string;
  senderId: string;
  recipientId: string;
  body: string;
  sessionId: string | null;
  /** NULL is a pre-#1104 row whose delivery predates the durable stamp. */
  responsive: boolean | null;
  /** Optional send-time diagnostic; absent on historic and ordinary rows. */
  responsiveReason?: string | null;
}

export interface MeshChatListOptions {
  peerId?: string;
  limit?: number;
}

export interface MeshChatReceivedListOptions {
  limit?: number;
}

export interface MeshChatSessionListOptions {
  /** The newest rows to retain before returning them in chronological order. */
  limit: number;
}

interface MeshChatRow {
  id: string;
  ts: string;
  sender_id: string;
  recipient_id: string;
  body: string;
  session_id: string | null;
  responsive: number | null;
  responsive_reason?: string | null;
}

/**
 * Pairwise conversation read, one branch per direction, merged in
 * `(ts DESC, id DESC)` order (#1364). With `idx_mesh_chat_sender_recipient_ts_id`
 * each branch seeks `(sender_id, recipient_id)` and already walks the
 * conversation in sort order, so SQLite reads at most `limit` rows per
 * direction instead of scanning `mesh_chat` and sorting all of it.
 *
 * Per-branch `LIMIT ?` is lossless: a row in the merged top-N ranks no worse
 * than N within its own direction, so each branch only needs its own top-N
 * before the outer merge re-sorts both. Module-level so the plan-pinning test
 * explains exactly the statement production runs.
 */
export const MESH_CHAT_PAIR_CONVERSATION_QUERY = `
  SELECT * FROM (
    SELECT * FROM mesh_chat
    WHERE sender_id = ? AND recipient_id = ?
    ORDER BY ts DESC, id DESC
    LIMIT ?
  )
  UNION ALL
  SELECT * FROM (
    SELECT * FROM mesh_chat
    WHERE sender_id = ? AND recipient_id = ?
    ORDER BY ts DESC, id DESC
    LIMIT ?
  )
  ORDER BY ts DESC, id DESC
  LIMIT ?`;

/**
 * Self-conversation read (`actorId === peerId`): both UNION ALL branches
 * above would describe the same row set and duplicate every self-message, so
 * the pair query collapses to one direction.
 */
export const MESH_CHAT_SELF_CONVERSATION_QUERY = `
  SELECT * FROM mesh_chat
  WHERE sender_id = ? AND recipient_id = ?
  ORDER BY ts DESC, id DESC
  LIMIT ?`;

/**
 * The dashboard chat-history page (`listChatByActors`): messages among a set
 * of actors, newest first by `rowid`, `before` paging backward.
 *
 * `NOT INDEXED` keeps this reader on its rowid walk: a reverse scan, or a
 * `rowid < ?` seek with `before`, that stops at `limit + 1` matches. Without
 * it SQLite picks `idx_mesh_chat_sender_recipient_ts_id` (#1364), fetches
 * every row of each `(sender, recipient)` combination and sorts them all in a
 * temp b-tree, so a busy pair's whole history would be read on the leader
 * thread for each page. That index was built for `listForActor`'s pairwise
 * read only. Exported so the plan-pinning test explains the exact statement.
 */
export function meshChatByActorsQuery(actorCount: number, withBefore: boolean): string {
  const placeholders = Array.from({ length: actorCount }, () => "?").join(", ");
  return `
    SELECT rowid, *
    FROM mesh_chat NOT INDEXED
    WHERE sender_id IN (${placeholders}) AND recipient_id IN (${placeholders})
      AND sender_id != recipient_id${withBefore ? "\n      AND rowid < ?" : ""}
    ORDER BY rowid DESC LIMIT ?`;
}

/** Append-only data access for the `mesh_chat` table. */
export class MeshChatRepository {
  constructor(private readonly db: Database.Database) {}

  /** Append a single message and return its generated id. */
  record(opts: {
    id?: string;
    ts?: string;
    senderId: string;
    recipientId: string;
    body: string;
    sessionId?: string | null;
    responsive?: boolean;
    responsiveReason?: string;
  }): string {
    const id = opts.id ?? randomUUID();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO mesh_chat
           (id, ts, sender_id, recipient_id, body, session_id, responsive, responsive_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        opts.ts ?? new Date().toISOString(),
        opts.senderId,
        opts.recipientId,
        opts.body,
        opts.sessionId ?? null,
        opts.responsive === undefined ? null : Number(opts.responsive),
        opts.responsiveReason ?? null
      );
    return id;
  }

  /** Fetch a single message by id (PK lookup), or `null` if absent. */
  getById(id: string): MeshChat | null {
    const row = this.db.prepare(`SELECT * FROM mesh_chat WHERE id = ?`).get(id) as
      | MeshChatRow
      | undefined;
    return row ? toMeshChat(row) : null;
  }

  /** List recent messages visible to one actor, optionally with one peer only. */
  listForActor(actorId: string, opts: MeshChatListOptions = {}): MeshChat[] {
    const limit = opts.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error("mesh chat limit must be between 1 and 100");
    }
    let rows: MeshChatRow[];
    if (opts.peerId) {
      const peerId = opts.peerId;
      rows = (
        actorId === peerId
          ? this.db.prepare(MESH_CHAT_SELF_CONVERSATION_QUERY).all(actorId, peerId, limit)
          : this.db
              .prepare(MESH_CHAT_PAIR_CONVERSATION_QUERY)
              .all(actorId, peerId, limit, peerId, actorId, limit, limit)
      ) as MeshChatRow[];
    } else {
      rows = this.db
        .prepare(
          `SELECT * FROM mesh_chat
           WHERE (sender_id = ? OR recipient_id = ?)
           ORDER BY ts DESC, id DESC
           LIMIT ?`
        )
        .all(actorId, actorId, limit) as MeshChatRow[];
    }
    return rows.map(toMeshChat);
  }

  /** Recent inbound messages for one actor, newest first. */
  listReceivedForActor(actorId: string, opts: MeshChatReceivedListOptions = {}): MeshChat[] {
    const limit = opts.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error("mesh chat limit must be between 1 and 100");
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM mesh_chat
         WHERE recipient_id = ?
         ORDER BY ts DESC, id DESC
         LIMIT ?`
      )
      .all(actorId, limit) as MeshChatRow[];
    return rows.map(toMeshChat);
  }

  /**
   * Return a bounded, chronological projection of existing durable chat rows
   * for one walkie session. It is intentionally a read of `mesh_chat`, not a
   * second transcript store: voice handoff context is a mechanical rendering of
   * the same messages the mesh already recorded.
   */
  listForSession(sessionId: string, opts: MeshChatSessionListOptions): MeshChat[] {
    const { limit } = opts;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error("mesh chat session limit must be between 1 and 100");
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM mesh_chat
         WHERE session_id = ?
         ORDER BY ts DESC, id DESC
         LIMIT ?`
      )
      .all(sessionId, limit) as MeshChatRow[];
    return rows.reverse().map(toMeshChat);
  }

  /**
   * A newest-first page of chat messages between the given actors.
   * Pass the previous page's `nextCursor` as `before` to page backward in time.
   */
  listChatByActors(
    actorIds: string[],
    opts: { limit: number; before?: number | null } = { limit: 50 }
  ): ChatPage {
    const { limit } = opts;
    if (actorIds.length === 0 || limit <= 0) return { chat: [], nextCursor: null };

    const params: (string | number)[] = [...actorIds, ...actorIds];
    if (opts.before != null) params.push(opts.before);
    params.push(limit + 1);
    const sql = meshChatByActorsQuery(actorIds.length, opts.before != null);

    const rows = this.db.prepare(sql).all(...params) as (MeshChatRow & { rowid: number })[];
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore ? page[page.length - 1].rowid : null;
    return { chat: page.map(toMeshChat), nextCursor };
  }
}

export interface ChatPage {
  chat: MeshChat[];
  nextCursor: number | null;
}

function toMeshChat(row: MeshChatRow): MeshChat {
  return {
    id: row.id,
    ts: row.ts,
    senderId: row.sender_id,
    recipientId: row.recipient_id,
    body: row.body,
    sessionId: row.session_id,
    responsive: row.responsive === null ? null : row.responsive === 1,
    responsiveReason: row.responsive_reason ?? null,
  };
}
