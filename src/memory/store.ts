import type { DatabaseSync } from "node:sqlite";
import { openDatabase, withTransaction } from "../db/database.js";
import { checkCondition, describeCondition } from "./conditions.js";
import { MEMORY_MIGRATIONS } from "./schema.js";
import type { Memory, MemoryCondition, MemoryEntry, MemoryOp, MemoryOpOutcome, RawCondition } from "./types.js";

// Limits from architecture.md section 5.7. The text limit comes from config (memory.maxTextChars) and is passed to open.
const MAX_PATH_LENGTH = 120;
const MAX_PATH_DEPTH = 6;
const MAX_TITLE_LENGTH = 100;
const SEGMENT_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

export interface MemoryStoreOptions {
  maxTextChars: number;
  // Timestamp source; tests pass a fixed clock.
  now?: () => string;
}

// Who wrote a memory: the run and model that made the op. Both are null for a write made outside a run (the CLI).
export interface MemoryAuthor {
  runId: string | null;
  model: string | null;
}

// The columns of a memory row, with the snake_case names aliased to the camelCase fields of MemoryRow.
const MEMORY_COLUMNS = `path, title, text, conditions, created_at AS createdAt, updated_at AS updatedAt,
  author_run_id AS authorRunId, author_model AS authorModel`;

interface MemoryRow {
  path: string;
  title: string;
  text: string;
  conditions: string;
  createdAt: string;
  updatedAt: string;
  authorRunId: string | null;
  authorModel: string | null;
}

// The memory store (data/memory.sqlite). `apply` checks an op against the rules and reports the outcome; it never throws
// for a rule failure, so a bad op only costs its own result line.
export class MemoryStore {
  private readonly db: DatabaseSync;
  private readonly maxTextChars: number;
  private readonly now: () => string;

  private constructor(db: DatabaseSync, options: MemoryStoreOptions) {
    this.db = db;
    this.maxTextChars = options.maxTextChars;
    this.now = options.now ?? ((): string => new Date().toISOString());
  }

  static open(path: string, options: MemoryStoreOptions): MemoryStore {
    return new MemoryStore(openDatabase(path, MEMORY_MIGRATIONS), options);
  }

  close(): void {
    this.db.close();
  }

  count(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number };
    return row.n;
  }

  // Every memory, sorted by path. The path is the tree: a parent sorts before its children.
  list(): Memory[] {
    const rows = this.db.prepare(`SELECT ${MEMORY_COLUMNS} FROM memories ORDER BY path`).all() as unknown as MemoryRow[];
    return rows.map(toMemory);
  }

  get(path: string): Memory | null {
    const row = this.db.prepare(`SELECT ${MEMORY_COLUMNS} FROM memories WHERE path = ?`).get(path) as MemoryRow | undefined;
    return row === undefined ? null : toMemory(row);
  }

  // Every memory under path/, at any depth, sorted by path. The memory at path itself is not included. An empty path
  // gives every memory.
  descendants(path: string): Memory[] {
    if (path === "") {
      return this.list();
    }
    return this.childrenOf(path).flatMap((child): Memory[] => {
      const memory = this.get(child);
      return memory === null ? [] : [memory];
    });
  }

  // Deletes every memory and returns how many went.
  clear(): number {
    return withTransaction(this.db, () => {
      const result = this.db.prepare("DELETE FROM memories").run();
      return Number(result.changes);
    });
  }

  // Applies one checked op. The outcome says what happened; a rule failure comes back as { ok: false }.
  apply(op: MemoryOp, author: MemoryAuthor): MemoryOpOutcome {
    switch (op.op) {
      case "save":
        return this.save(op, author);
      case "edit":
        return this.edit(op, author);
      case "conditions":
        return this.conditions(op);
      case "delete":
        return this.delete(op.path);
      case "load":
        return this.load(op.path);
      case "list":
        return this.listChildren(op);
    }
  }

  private save(op: Extract<MemoryOp, { op: "save" }>, author: MemoryAuthor): MemoryOpOutcome {
    const fail = (error: string): MemoryOpOutcome => ({ ok: false, op: "save", path: op.path, error });
    const pathError = checkPath(op.path);
    if (pathError !== null) {
      return fail(pathError);
    }
    if (op.title.length === 0 || op.title.length > MAX_TITLE_LENGTH) {
      return fail(`title must be 1 to ${String(MAX_TITLE_LENGTH)} characters; it is ${String(op.title.length)}`);
    }
    const textError = this.checkText(op.text);
    if (textError !== null) {
      return fail(textError);
    }
    const conditions = checkConditions(op.conditions);
    if (!conditions.ok) {
      return fail(conditions.error);
    }
    // Every check has passed, so the parents and the memory are written together or not at all.
    const timestamp = this.now();
    const conditionsJson = JSON.stringify(conditions.conditions);
    return withTransaction(this.db, (): MemoryOpOutcome => {
      const created = this.createMissingAncestors(op.path, author, timestamp);
      if (this.get(op.path) === null) {
        this.insert(op.path, op.title, op.text, conditionsJson, author, timestamp);
      } else {
        this.db
          .prepare(
            `UPDATE memories SET title = ?, text = ?, conditions = ?, updated_at = ?, author_run_id = ?, author_model = ?
             WHERE path = ?`,
          )
          .run(op.title, op.text, conditionsJson, timestamp, author.runId, author.model, op.path);
      }
      return created.length === 0
        ? { ok: true, op: "save", path: op.path }
        : { ok: true, op: "save", path: op.path, created };
    });
  }

  // Creates each ancestor of the path that does not exist, top-down, as an empty note with no conditions. An existing
  // ancestor is left alone. Returns the paths it created.
  private createMissingAncestors(path: string, author: MemoryAuthor, timestamp: string): string[] {
    const created: string[] = [];
    for (const ancestor of ancestorPaths(path)) {
      if (this.get(ancestor) === null) {
        this.insert(ancestor, autoTitle(ancestor), "", "[]", author, timestamp);
        created.push(ancestor);
      }
    }
    return created;
  }

  private insert(
    path: string,
    title: string,
    text: string,
    conditionsJson: string,
    author: MemoryAuthor,
    timestamp: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO memories (path, title, text, conditions, created_at, updated_at, author_run_id, author_model)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(path, title, text, conditionsJson, timestamp, timestamp, author.runId, author.model);
  }

  private edit(op: Extract<MemoryOp, { op: "edit" }>, author: MemoryAuthor): MemoryOpOutcome {
    const fail = (error: string): MemoryOpOutcome => ({ ok: false, op: "edit", path: op.path, error });
    const memory = this.get(op.path);
    if (memory === null) {
      return fail(`no memory at "${op.path}"`);
    }
    if (op.old.length === 0) {
      return fail("old is empty");
    }
    const occurrences = memory.text.split(op.old).length - 1;
    if (occurrences === 0) {
      return fail("old not found in the text");
    }
    if (occurrences > 1) {
      return fail(`old occurs ${String(occurrences)} times; give more context so it occurs once`);
    }
    // A replacer function keeps "$" in the new text literal.
    const text = memory.text.replace(op.old, () => op.new);
    const textError = this.checkText(text);
    if (textError !== null) {
      return fail(textError);
    }
    this.db
      .prepare("UPDATE memories SET text = ?, updated_at = ?, author_run_id = ?, author_model = ? WHERE path = ?")
      .run(text, this.now(), author.runId, author.model, op.path);
    return { ok: true, op: "edit", path: op.path };
  }

  // Removes the conditions in `remove` (each must be held), then adds those in `add` that are not held yet. Nothing is
  // written unless every check passes. Title, text and author stay as they are; updated_at is stamped.
  private conditions(op: Extract<MemoryOp, { op: "conditions" }>): MemoryOpOutcome {
    const fail = (error: string): MemoryOpOutcome => ({ ok: false, op: "conditions", path: op.path, error });
    const memory = this.get(op.path);
    if (memory === null) {
      return fail(`no memory at "${op.path}"`);
    }
    if (op.add.length === 0 && op.remove.length === 0) {
      return fail('conditions needs at least one condition in "add" or "remove"');
    }
    const remove = checkConditions(op.remove, "remove condition");
    if (!remove.ok) {
      return fail(remove.error);
    }
    const add = checkConditions(op.add, "add condition");
    if (!add.ok) {
      return fail(add.error);
    }
    const conditions = [...memory.conditions];
    const removed: MemoryCondition[] = [];
    for (const condition of remove.conditions) {
      const index = conditions.findIndex((held) => sameCondition(held, condition));
      if (index === -1) {
        return fail(`cannot remove ${describeCondition(condition)}: it is not a condition of "${op.path}"`);
      }
      conditions.splice(index, 1);
      removed.push(condition);
    }
    const added: MemoryCondition[] = [];
    for (const condition of add.conditions) {
      if (!conditions.some((held) => sameCondition(held, condition))) {
        conditions.push(condition);
        added.push(condition);
      }
    }
    this.db
      .prepare("UPDATE memories SET conditions = ?, updated_at = ? WHERE path = ?")
      .run(JSON.stringify(conditions), this.now(), op.path);
    return { ok: true, op: "conditions", path: op.path, added, removed };
  }

  private delete(path: string): MemoryOpOutcome {
    const fail = (error: string): MemoryOpOutcome => ({ ok: false, op: "delete", path, error });
    if (this.get(path) === null) {
      return fail(`no memory at "${path}"`);
    }
    const children = this.childrenOf(path);
    if (children.length > 0) {
      return fail(`"${path}" has child memories (${children.join(", ")}); delete them first`);
    }
    this.db.prepare("DELETE FROM memories WHERE path = ?").run(path);
    return { ok: true, op: "delete", path };
  }

  private load(path: string): MemoryOpOutcome {
    const memory = this.get(path);
    if (memory === null) {
      return { ok: false, op: "load", path, error: `no memory at "${path}"` };
    }
    return { ok: true, op: "load", path, title: memory.title, text: memory.text };
  }

  // The direct children of a path, or the top level for "", sorted by path. Deeper memories are left out.
  private listChildren(op: Extract<MemoryOp, { op: "list" }>): MemoryOpOutcome {
    const fail = (error: string): MemoryOpOutcome => ({ ok: false, op: "list", path: op.path, error });
    if (op.path !== "") {
      const pathError = checkPath(op.path);
      if (pathError !== null) {
        return fail(pathError);
      }
      if (this.get(op.path) === null) {
        return fail(`no memory at "${op.path}"`);
      }
    }
    const matches = (memory: Memory): boolean =>
      op.pattern === null || globMatch(op.pattern, lastSegment(memory.path));
    const entries: MemoryEntry[] = this.directChildren(op.path)
      .filter(matches)
      .map((memory) => ({ path: memory.path, title: memory.title, conditions: memory.conditions }));
    return op.pattern === null
      ? { ok: true, op: "list", path: op.path, entries }
      : { ok: true, op: "list", path: op.path, entries, pattern: op.pattern };
  }

  // The memories one level under a path, or at the top level for "", sorted by path.
  private directChildren(path: string): Memory[] {
    const prefix = path === "" ? "" : `${path}/`;
    const rows = this.db
      .prepare(
        `SELECT ${MEMORY_COLUMNS} FROM memories
         WHERE substr(path, 1, ?) = ? AND instr(substr(path, ?), '/') = 0 ORDER BY path`,
      )
      .all(prefix.length, prefix, prefix.length + 1) as unknown as MemoryRow[];
    return rows.map(toMemory);
  }

  private childrenOf(path: string): string[] {
    const prefix = `${path}/`;
    const rows = this.db
      .prepare("SELECT path FROM memories WHERE substr(path, 1, ?) = ? ORDER BY path")
      .all(prefix.length, prefix) as { path: string }[];
    return rows.map((row) => row.path);
  }

  private checkText(text: string): string | null {
    if (text.length === 0) {
      return "text is empty";
    }
    if (text.length > this.maxTextChars) {
      return `text is ${String(text.length)} characters; the limit is ${String(this.maxTextChars)}`;
    }
    return null;
  }
}

// The error for a memory path, or null when it is valid: 1 to 6 segments of [a-z0-9][a-z0-9_-]*, joined by "/", at most
// 120 characters.
export function checkPath(path: string): string | null {
  if (path.length > MAX_PATH_LENGTH) {
    return `path is ${String(path.length)} characters; the limit is ${String(MAX_PATH_LENGTH)}`;
  }
  const segments = path.split("/");
  if (segments.length > MAX_PATH_DEPTH) {
    return `path is ${String(segments.length)} segments deep; the limit is ${String(MAX_PATH_DEPTH)}`;
  }
  if (!segments.every((segment) => SEGMENT_PATTERN.test(segment))) {
    return `bad path "${path}": segments are lowercase letters, digits, "_" or "-", starting with a letter or digit`;
  }
  return null;
}

// The parent of a path (its prefix before the last "/"), or null for a top-level path.
export function parentPath(path: string): string | null {
  const index = path.lastIndexOf("/");
  return index === -1 ? null : path.slice(0, index);
}

// The last segment of a path: "a/b/c" gives "c".
function lastSegment(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

// Whether text matches a shell-style pattern: "*" is any run of characters (none too), "?" exactly one character, and
// everything else is literal and case-sensitive. Two cursors and a backtrack to the last "*" do the work, with no
// regular expression built from the pattern.
function globMatch(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let starP = -1;
  let starT = 0;
  while (t < text.length) {
    if (p < pattern.length && (pattern[p] === "?" || pattern[p] === text[t])) {
      p += 1;
      t += 1;
    } else if (p < pattern.length && pattern[p] === "*") {
      starP = p;
      starT = t;
      p += 1;
    } else if (starP !== -1) {
      p = starP + 1;
      starT += 1;
      t = starT;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === "*") {
    p += 1;
  }
  return p === pattern.length;
}

// The ancestors of a path, top-down: "a/b/c" gives "a" and "a/b".
function ancestorPaths(path: string): string[] {
  const segments = path.split("/");
  const ancestors: string[] = [];
  for (let depth = 1; depth < segments.length; depth++) {
    ancestors.push(segments.slice(0, depth).join("/"));
  }
  return ancestors;
}

// The title of an auto-created parent: its last segment with "_" and "-" read as spaces and the first letter capitalised
// ("opponent_tricks" gives "Opponent tricks"). A segment can be longer than a title, so it is cut to the title limit.
function autoTitle(path: string): string {
  const segment = path.slice(path.lastIndexOf("/") + 1);
  const words = segment.replace(/[_-]/g, " ");
  return (words.charAt(0).toUpperCase() + words.slice(1)).slice(0, MAX_TITLE_LENGTH);
}

type ConditionsCheck = { ok: true; conditions: MemoryCondition[] } | { ok: false; error: string };

// Checks each condition's kind and id. The error names the condition by its position, after `label` ("condition" by
// default, so a save's error reads "condition 2: ...").
function checkConditions(raw: readonly RawCondition[], label = "condition"): ConditionsCheck {
  const conditions: MemoryCondition[] = [];
  for (const [index, condition] of raw.entries()) {
    const checked = checkCondition(condition.kind, condition.id);
    if (!checked.ok) {
      return { ok: false, error: `${label} ${String(index + 1)}: ${checked.error}` };
    }
    conditions.push(checked.condition);
  }
  return { ok: true, conditions };
}

function sameCondition(a: MemoryCondition, b: MemoryCondition): boolean {
  return a.kind === b.kind && a.id === b.id;
}

function toMemory(row: MemoryRow): Memory {
  return {
    path: row.path,
    title: row.title,
    text: row.text,
    conditions: JSON.parse(row.conditions) as MemoryCondition[],
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    authorRunId: row.authorRunId,
    authorModel: row.authorModel,
  };
}
