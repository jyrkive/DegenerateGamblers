import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

// One schema change. Migrations are numbered 1, 2, ... and applied in order; the database's PRAGMA user_version records
// the last one applied.
export interface Migration {
  version: number;
  statements: readonly string[];
}

const BUSY_TIMEOUT_MS = 5000;

// Opens (or creates) a SQLite database file and applies the migrations it has not seen yet. The file's folder is
// created when missing. WAL mode lets a reader (view, import-logs) run beside a writer (an agent run). Use ":memory:"
// for tests, which skips the folder and WAL.
export function openDatabase(path: string, migrations: readonly Migration[] = []): DatabaseSync {
  checkMigrations(migrations);
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA busy_timeout = ${String(BUSY_TIMEOUT_MS)}`);
    db.exec("PRAGMA foreign_keys = ON");
    if (path !== ":memory:") {
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA synchronous = NORMAL");
    }
    migrate(db, migrations);
    return db;
  } catch (error: unknown) {
    db.close();
    throw error;
  }
}

// Runs the action in one transaction: committed when it returns, rolled back when it throws.
export function withTransaction<T>(db: DatabaseSync, action: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = action();
    db.exec("COMMIT");
    return result;
  } catch (error: unknown) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function migrate(db: DatabaseSync, migrations: readonly Migration[]): void {
  const current = userVersion(db);
  const latest = migrations.length;
  if (current > latest) {
    throw new Error(`the database is at schema version ${String(current)}, newer than this program (${String(latest)})`);
  }
  for (const migration of migrations) {
    if (migration.version <= current) {
      continue;
    }
    withTransaction(db, () => {
      for (const statement of migration.statements) {
        db.exec(statement);
      }
      // PRAGMA cannot take a bound parameter; the version is a checked integer.
      db.exec(`PRAGMA user_version = ${String(migration.version)}`);
    });
  }
}

function userVersion(db: DatabaseSync): number {
  const row = db.prepare("SELECT user_version AS userVersion FROM pragma_user_version").get() as
    | { userVersion: number }
    | undefined;
  return row?.userVersion ?? 0;
}

function checkMigrations(migrations: readonly Migration[]): void {
  migrations.forEach((migration, index) => {
    if (migration.version !== index + 1) {
      throw new Error(`migration ${String(index + 1)} is numbered ${String(migration.version)}; numbers must run 1, 2, ...`);
    }
  });
}
