import type { Migration } from "../db/database.js";

// The log database's schema. A later change adds a migration with the next number; existing rows are kept.
// Payloads (config, summary, debug, turn records, event and record bodies, game log text) are stored compressed with
// zstd, except game_log_chunks.text, which is plain text. "merged" is a chunk of a game log file imported from before
// the database, where stdout and stderr were written to one file.
export const LOG_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    statements: [
      `CREATE TABLE runs (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('agent', 'smoke', 'event-test')),
        started_at TEXT NOT NULL,
        ended_at TEXT,
        model TEXT,
        outcome TEXT,
        config BLOB,
        summary BLOB,
        debug BLOB,
        frames_dir TEXT
      )`,
      `CREATE TABLE turns (
        run_id TEXT NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
        n INTEGER NOT NULL,
        kind TEXT NOT NULL,
        seq INTEGER NOT NULL,
        phase TEXT,
        attempt INTEGER,
        chosen_action_id TEXT,
        prompt_tokens INTEGER,
        cached_tokens INTEGER,
        completion_tokens INTEGER,
        cost_usd REAL,
        latency_ms REAL,
        record BLOB NOT NULL,
        PRIMARY KEY (run_id, n)
      )`,
      `CREATE TABLE events (
        run_id TEXT NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
        n INTEGER NOT NULL,
        t INTEGER NOT NULL,
        type TEXT NOT NULL,
        seq INTEGER,
        body BLOB NOT NULL,
        PRIMARY KEY (run_id, n)
      )`,
      `CREATE INDEX events_by_type ON events (run_id, type)`,
      `CREATE TABLE records (
        run_id TEXT NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
        n INTEGER NOT NULL,
        kind TEXT NOT NULL,
        body BLOB NOT NULL,
        PRIMARY KEY (run_id, n)
      )`,
      `CREATE TABLE game_logs (
        id TEXT PRIMARY KEY,
        run_id TEXT REFERENCES runs (id) ON DELETE SET NULL,
        started_at TEXT NOT NULL,
        exit_code INTEGER
      )`,
      `CREATE TABLE game_log_chunks (
        log_id TEXT NOT NULL REFERENCES game_logs (id) ON DELETE CASCADE,
        n INTEGER NOT NULL,
        t INTEGER NOT NULL,
        stream TEXT NOT NULL CHECK (stream IN ('stdout', 'stderr', 'merged')),
        text TEXT NOT NULL,
        PRIMARY KEY (log_id, n)
      )`,
    ],
  },
  {
    version: 2,
    statements: [
      // How often each offered choice was taken, per run (architecture.md section 5.10). The name is the identity,
      // because it is the one thing every run records; the id is the bridge's stable id, when the run had offers.
      `CREATE TABLE choice_picks (
        run_id TEXT NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        id TEXT NOT NULL DEFAULT '',
        offered INTEGER NOT NULL DEFAULT 0,
        taken INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (run_id, kind, name)
      )`,
      // The runs whose choices are already counted, so they are not counted twice.
      `CREATE TABLE choice_scans (
        run_id TEXT PRIMARY KEY REFERENCES runs (id) ON DELETE CASCADE
      )`,
    ],
  },
  {
    version: 3,
    statements: [
      // The run a continuation (agent --continue) carries on from. Null for every other run.
      `ALTER TABLE runs ADD COLUMN continues TEXT`,
    ],
  },
];
