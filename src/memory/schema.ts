import type { Migration } from "../db/database.js";

// The memory database's schema. It is a file of its own (data/memory.sqlite), so wiping the logs never touches it. A
// later change adds a migration with the next number.
export const MEMORY_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    statements: [
      `CREATE TABLE memories (
        path TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        text TEXT NOT NULL,
        conditions JSON NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        author_run_id TEXT,
        author_model TEXT
      )`,
    ],
  },
  {
    version: 2,
    // A link is a path that stands for another memory's path. Deleting the target removes its links.
    statements: [
      `CREATE TABLE memory_links (
        path TEXT PRIMARY KEY,
        target TEXT NOT NULL REFERENCES memories(path) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        author_run_id TEXT,
        author_model TEXT
      )`,
      "CREATE INDEX memory_links_target ON memory_links(target)",
    ],
  },
];
