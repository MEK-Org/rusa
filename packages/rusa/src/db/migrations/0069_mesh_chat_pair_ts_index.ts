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
 * Reader boundaries (verified by EXPLAIN QUERY PLAN during #1364):
 * - Served: `listForActor` with a peerId (both branches; a self-conversation
 *   collapses to one direction).
 * - Unchanged: `listForActor` without a peerId (`recipient_id` is not
 *   leftmost), `listReceivedForActor` (recipient-only), `listForSession`
 *   (session_id), and `getById` / the mesh_events body joins (primary-key
 *   lookups).
 * - Kept on its old plan on purpose: `listChatByActors` (dashboard chat
 *   history) reads `mesh_chat NOT INDEXED`. Before this index it walked
 *   `rowid DESC` and stopped at `limit + 1` matches with no sort; left to the
 *   planner it would seek this index, read each pair's whole history and add a
 *   temp b-tree sort. The hint keeps the reverse rowid walk, pinned by a plan
 *   test.
 *
 * Build cost on a synthetic 72,700-row `mesh_chat` (~61 MB bodies), warm page
 * cache: 158.8 ms (compact layout) and 209.9 ms (interleaved 2.6 GB layout).
 *
 * Landing note, measured on a copy of the production database (73,779
 * `mesh_chat` rows) at this migration's first head with the deployed SQLite
 * build: the pair query plans as an index SEARCH in both branches with no
 * table scan, temp b-trees only over the <= limit rows each branch returns;
 * the self query is a single index SEARCH; both return the same ids in the
 * same order as the previous OR form. Index build took 7,367 ms warm; the
 * index is 2,606 pages (10.7 MB), all taken from the freelist, so the file
 * did not grow. Cold build is unmeasured: expect roughly the ~10 s
 * scattered-read cost of one cold `mesh_chat` pass on top, paid once inside
 * the startup migration.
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
