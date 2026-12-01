import type { Database } from "better-sqlite3";
import type { Migration } from "./types.js";

/**
 * Index pairwise mesh chat conversations by sender, recipient, and time (#1364).
 *
 * `MeshChatRepository.listForActor(actorId, { peerId })` is the read behind
 * the inbox `chatContext` mesh conversation. It previously filtered
 * `(sender_id = ? OR recipient_id = ?)` with no usable index, so SQLite scanned
 * all of `mesh_chat` and sorted it in a temporary b-tree — seconds of event
 * loop hold on a cold, interleaved production database (public issue #1364).
 * The repository now reads the conversation as two single-direction branches
 * (`MESH_CHAT_PAIR_CONVERSATION_QUERY`), each of which this index serves
 * directly in `(ts DESC, id DESC)` order.
 *
 * Reader boundaries (verified by EXPLAIN QUERY PLAN on a synthetic
 * interleaved database during #1364):
 * - Served: `listForActor` with a peerId (both branches, self-conversation
 *   collapses to one direction).
 * - Unchanged: `listForActor` without a peerId (`recipient_id` is not
 *   leftmost), `listReceivedForActor` (recipient-only), `listForSession`
 *   (session_id), and `getById` / the mesh_events body joins (primary-key
 *   lookups).
 * - Plan changes, semantics unchanged: `listChatByActors` seeks
 *   `(sender_id, recipient_id)` through this index instead of scanning
 *   `mesh_chat` (its `rowid DESC` order still sorts in a temp b-tree).
 *
 * Build cost measured at 158.8 ms (compact layout) and 209.9 ms (interleaved
 * 2.6 GB layout) on a synthetic 72,700-row `mesh_chat` (~61 MB bodies);
 * production build time scales with the live row count.
 */
export const meshChatPairTsIndex: Migration = {
  id: "0069_mesh_chat_pair_ts_index",
  up: (db: Database) => {
    db.exec(`
      CREATE INDEX idx_mesh_chat_sender_recipient_ts_id
        ON mesh_chat(sender_id, recipient_id, ts DESC, id DESC);
    `);
  },
};
