import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase, withTransaction, type Migration } from "./database.js";

const FIRST: Migration = { version: 1, statements: ["CREATE TABLE items (name TEXT NOT NULL)"] };
const SECOND: Migration = { version: 2, statements: ["ALTER TABLE items ADD COLUMN size INTEGER"] };

// Reads the version without migrating, so the check does not depend on the code under test.
function userVersion(path: string): number {
  const db = new DatabaseSync(path);
  try {
    return (db.prepare("SELECT user_version AS v FROM pragma_user_version").get() as { v: number }).v;
  } finally {
    db.close();
  }
}

describe("openDatabase", () => {
  let folder: string;

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "dndg-db-"));
  });

  afterEach(() => {
    rmSync(folder, { recursive: true, force: true });
  });

  it("creates the folder, applies the migrations once and records the version", () => {
    const path = join(folder, "nested", "logs.sqlite");
    openDatabase(path, [FIRST, SECOND]).close();
    expect(userVersion(path)).toBe(2);

    // Reopening must skip both migrations: the first would fail with "table items already exists".
    openDatabase(path, [FIRST, SECOND]).close();
    expect(userVersion(path)).toBe(2);
  });

  it("applies only the migrations a database has not seen", () => {
    const path = join(folder, "logs.sqlite");
    openDatabase(path, [FIRST]).close();
    const db = openDatabase(path, [FIRST, SECOND]);
    expect(db.prepare("PRAGMA table_info(items)").all().map((row) => row.name)).toEqual(["name", "size"]);
    db.close();
  });

  it("refuses a database written by a newer schema", () => {
    const path = join(folder, "logs.sqlite");
    openDatabase(path, [FIRST, SECOND]).close();
    expect(() => openDatabase(path, [FIRST])).toThrow(/newer than this program/);
  });

  it("rejects migrations that are not numbered 1, 2, ...", () => {
    expect(() => openDatabase(":memory:", [SECOND])).toThrow(/numbers must run 1, 2/);
  });

  it("opens an in-memory database with the migrations applied", () => {
    const db = openDatabase(":memory:", [FIRST]);
    db.prepare("INSERT INTO items (name) VALUES (?)").run("a");
    expect(db.prepare("SELECT COUNT(*) AS n FROM items").get()).toEqual({ n: 1 });
    db.close();
  });
});

describe("withTransaction", () => {
  it("commits what the action wrote when it returns", () => {
    const db = openDatabase(":memory:", [FIRST]);
    const result = withTransaction(db, () => {
      db.prepare("INSERT INTO items (name) VALUES (?)").run("kept");
      return "done";
    });
    expect(result).toBe("done");
    expect(db.prepare("SELECT name FROM items").all()).toEqual([{ name: "kept" }]);
    db.close();
  });

  it("rolls back what the action wrote when it throws", () => {
    const db = openDatabase(":memory:", [FIRST]);
    expect(() =>
      withTransaction(db, () => {
        db.prepare("INSERT INTO items (name) VALUES (?)").run("dropped");
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(db.prepare("SELECT COUNT(*) AS n FROM items").get()).toEqual({ n: 0 });
    db.close();
  });
});
