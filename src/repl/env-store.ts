import type { DatabaseSync } from "node:sqlite";
import { type Migration, openDatabase, withTransaction } from "../db/database.js";

// The persistent environment (architecture.md section 5.17): the top-level names a script leaves behind, kept as source
// text in data/repl.sqlite. The caps are the defaults; the caller passes the configured ones.
export const DEFAULT_ENV_MAX_ENTRY_BYTES = 65536;
export const DEFAULT_ENV_MAX_TOTAL_BYTES = 1048576;

export type EnvKind = "data" | "function" | "class";

export interface EnvStoreOptions {
  readonly maxEntryBytes: number;
  readonly maxTotalBytes: number;
  // Timestamp source; tests pass a fixed clock.
  readonly now?: () => string;
}

// One name the guest sends to be stored, with its kind and its source text.
export interface EnvWrite {
  readonly name: string;
  readonly kind: EnvKind;
  readonly source: string;
}

export interface EnvRefusal {
  readonly name: string;
  readonly reason: string;
}

export interface EnvCommitResult {
  readonly saved: readonly { readonly name: string; readonly kind: EnvKind }[];
  readonly rejected: readonly EnvRefusal[];
  readonly deleted: readonly string[];
}

// A stored name without its source, as env.list() and the CLI show it.
export interface EnvSummary {
  readonly name: string;
  readonly kind: EnvKind;
  readonly bytes: number;
  readonly broken: boolean;
  readonly runId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface EnvRecord extends EnvSummary {
  readonly source: string;
}

// A stored name with its source, as the guest restores it at the start of an isolate.
export interface EnvEntry {
  readonly name: string;
  readonly kind: EnvKind;
  readonly source: string;
  readonly broken: boolean;
}

export const ENV_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    statements: [
      `CREATE TABLE repl_env (
        name TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('data', 'function', 'class')),
        source TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        broken INTEGER NOT NULL DEFAULT 0,
        run_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
    ],
  },
];

// The columns of a summary row, with the snake_case names aliased to the camelCase fields of SummaryRow. Source is left out
// so a listing reads no source text.
const SUMMARY_COLUMNS = "name, kind, bytes, broken, run_id AS runId, created_at AS createdAt, updated_at AS updatedAt";

interface SummaryRow {
  name: string;
  kind: EnvKind;
  bytes: number;
  broken: number;
  runId: string | null;
  createdAt: string;
  updatedAt: string;
}

// The environment store (data/repl.sqlite by default). Writes go through commit, which applies the caps and answers each
// name; a refused name keeps its old entry.
export class EnvStore {
  private readonly db: DatabaseSync;
  private readonly maxEntryBytes: number;
  private readonly maxTotalBytes: number;
  private readonly now: () => string;

  private constructor(db: DatabaseSync, options: EnvStoreOptions) {
    this.db = db;
    this.maxEntryBytes = options.maxEntryBytes;
    this.maxTotalBytes = options.maxTotalBytes;
    this.now = options.now ?? ((): string => new Date().toISOString());
  }

  static open(path: string, options: EnvStoreOptions): EnvStore {
    return new EnvStore(openDatabase(path, ENV_MIGRATIONS), options);
  }

  close(): void {
    this.db.close();
  }

  // Every stored name, sorted by name.
  list(): EnvSummary[] {
    const rows = this.db.prepare(`SELECT ${SUMMARY_COLUMNS} FROM repl_env ORDER BY name`).all() as unknown as SummaryRow[];
    return rows.map(toSummary);
  }

  get(name: string): EnvRecord | null {
    const row = this.db.prepare(`SELECT ${SUMMARY_COLUMNS}, source FROM repl_env WHERE name = ?`).get(name) as
      | (SummaryRow & { source: string })
      | undefined;
    return row === undefined ? null : { ...toSummary(row), source: row.source };
  }

  // Every stored name with its source, sorted by name, for the restore.
  entries(): EnvEntry[] {
    const rows = this.db.prepare("SELECT name, kind, source, broken FROM repl_env ORDER BY name").all() as unknown as {
      name: string;
      kind: EnvKind;
      source: string;
      broken: number;
    }[];
    return rows.map(row => ({ name: row.name, kind: row.kind, source: row.source, broken: row.broken === 1 }));
  }

  // Stores the writes that pass the caps and deletes the named rows, in one transaction. Each write is checked against the
  // store as the earlier writes left it.
  commit(writes: readonly EnvWrite[], deletes: readonly string[], runId: string): EnvCommitResult {
    const timestamp = this.now();
    return withTransaction(this.db, (): EnvCommitResult => {
      const saved: { name: string; kind: EnvKind }[] = [];
      const rejected: EnvRefusal[] = [];
      for (const write of writes) {
        const bytes = Buffer.byteLength(write.source, "utf8");
        const reason = this.refusalFor(write.name, bytes);
        if (reason !== null) {
          rejected.push({ name: write.name, reason });
          continue;
        }
        this.upsert(write, bytes, runId, timestamp);
        saved.push({ name: write.name, kind: write.kind });
      }
      const deleted: string[] = [];
      for (const name of deletes) {
        if (this.removeRow(name)) {
          deleted.push(name);
        }
      }
      return { saved, rejected, deleted };
    });
  }

  // Deletes one stored name; true when there was one.
  forget(name: string): boolean {
    return this.removeRow(name);
  }

  setBroken(name: string, broken: boolean): void {
    this.db.prepare("UPDATE repl_env SET broken = ? WHERE name = ?").run(broken ? 1 : 0, name);
  }

  // Deletes every stored name and returns how many went.
  clear(): number {
    return withTransaction(this.db, () => {
      const result = this.db.prepare("DELETE FROM repl_env").run();
      return Number(result.changes);
    });
  }

  // The reason a write of this size is refused, or null when it may be stored.
  private refusalFor(name: string, bytes: number): string | null {
    if (bytes > this.maxEntryBytes) {
      return `over the entry cap of ${String(this.maxEntryBytes)} bytes`;
    }
    const row = this.db.prepare("SELECT COALESCE(SUM(bytes), 0) AS total FROM repl_env WHERE name <> ?").get(name) as {
      total: number;
    };
    if (row.total + bytes > this.maxTotalBytes) {
      return `over the store cap of ${String(this.maxTotalBytes)} bytes`;
    }
    return null;
  }

  private upsert(write: EnvWrite, bytes: number, runId: string, timestamp: string): void {
    this.db
      .prepare(
        `INSERT INTO repl_env (name, kind, source, bytes, broken, run_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, 0, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET kind = excluded.kind, source = excluded.source, bytes = excluded.bytes,
          broken = 0, run_id = excluded.run_id, updated_at = excluded.updated_at`,
      )
      .run(write.name, write.kind, write.source, bytes, runId, timestamp, timestamp);
  }

  private removeRow(name: string): boolean {
    const result = this.db.prepare("DELETE FROM repl_env WHERE name = ?").run(name);
    return Number(result.changes) > 0;
  }
}

function toSummary(row: SummaryRow): EnvSummary {
  return {
    name: row.name,
    kind: row.kind,
    bytes: row.bytes,
    broken: row.broken === 1,
    runId: row.runId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
