import type { Database } from "better-sqlite3";
import type { Migration } from "./types.js";

/**
 * Draft #1199: each instance keeps the full record of the actors it hosts.
 * An actor hosted elsewhere is a pointer row: its id plus the instance that
 * holds it. NULL `instance` is a full local record. A pointer keeps the
 * placeholders the existing NOT NULL columns require (`charter` is empty,
 * `created_at` is when the pointer was written) and nothing else, so parent and
 * handle foreign keys can name it without inventing a local copy.
 *
 * Provisional: this concrete shape is pending operator approval before staging.
 */
export const instanceActorPointers: Migration = {
  id: "0070_instance_actor_pointers",
  up: (db: Database) => {
    db.exec(`
      ALTER TABLE actors ADD COLUMN instance TEXT;
      CREATE INDEX actors_instance ON actors(instance) WHERE instance IS NOT NULL;
    `);
  },
};
