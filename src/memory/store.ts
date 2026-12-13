import type { DatabaseSync } from "node:sqlite";
import { openDatabase, withTransaction } from "../db/database.js";
import { checkCondition, describeCondition } from "./conditions.js";
import { MEMORY_MIGRATIONS } from "./schema.js";
import type {
  Memory,
  MemoryCondition,
  MemoryEntry,
  MemoryLink,
  MemoryOp,
  MemoryOpOutcome,
  RawCondition,
} from "./types.js";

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

// The columns of a link row: the link's own path and time, with the target's title and conditions.
const LINK_COLUMNS = `l.path AS path, l.target AS target, m.title AS title, m.conditions AS conditions,
  l.created_at AS createdAt`;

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

interface LinkRow {
  path: string;
  target: string;
  title: string;
  conditions: string;
  createdAt: string;
}

// The memory store (data/memory.sqlite). `apply` checks an op against the rules and reports the outcome; it never throws
// for a rule failure, so a bad op only costs its own result line. A link is a path that stands for another memory's path:
// every read and write resolves the path first, so only the resolved path is ever stored as a memory.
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

  // Every memory, sorted by path. The path is the tree: a parent sorts before its children. Links are not included.
  list(): Memory[] {
    return this.selectMemories("", []);
  }

  // Every link, sorted by path, with its target's title and conditions.
  links(): MemoryLink[] {
    return this.selectLinks("", []);
  }

  // The memory at a path, following links; null when there is none.
  get(path: string): Memory | null {
    return this.memoryAt(this.resolve(path));
  }

  // Every memory under the resolved path/, at any depth, sorted by path. A link under it leads to its target and to
  // everything under the target, followed the same way. The memory at the resolved path itself is never included, even
  // when a link points back at it. An empty path gives every memory.
  descendants(path: string): Memory[] {
    const root = this.resolve(path);
    if (root === "") {
      return this.list();
    }
    const found = new Map<string, Memory>();
    // A subtree is visited once, so a loop of links ends.
    const visited = new Set<string>();
    const visit = (subtree: string): void => {
      if (visited.has(subtree)) {
        return;
      }
      visited.add(subtree);
      for (const memory of this.selectMemories("WHERE substr(path, 1, ?) = ?", prefixParams(subtree))) {
        if (memory.path !== root) {
          found.set(memory.path, memory);
        }
      }
      for (const link of this.selectLinks("WHERE substr(l.path, 1, ?) = ?", prefixParams(subtree))) {
        const target = this.memoryAt(link.target);
        if (target !== null && target.path !== root) {
          found.set(target.path, target);
        }
        visit(link.target);
      }
    };
    visit(root);
    return [...found.values()].sort(byPath);
  }

  // Deletes every memory (and so every link) and returns how many memories went.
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
      case "link":
        return this.link(op, author);
    }
  }

  // The path a memory path names once the links on the way are followed. Each segment is joined to the path so far, and a
  // link at that path stands for its target. Targets are stored resolved, so one substitution per segment is enough.
  resolve(path: string): string {
    if (path === "") {
      return "";
    }
    let current = "";
    for (const [index, segment] of path.split("/").entries()) {
      current = index === 0 ? segment : `${current}/${segment}`;
      current = this.linkTarget(current) ?? current;
    }
    return current;
  }

  private save(op: Extract<MemoryOp, { op: "save" }>, author: MemoryAuthor): MemoryOpOutcome {
    const fail = (error: string): MemoryOpOutcome => ({ ok: false, op: "save", path: op.path, error });
    const pathError = checkPath(op.path);
    if (pathError !== null) {
      return fail(pathError);
    }
    const at = this.resolve(op.path);
    // A short link to a deep target can make the resolved path too long or too deep.
    const resolvedError = checkPath(at);
    if (resolvedError !== null) {
      return fail(`${resolvedError} (it resolves to "${at}")`);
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
      const created = this.createMissingAncestors(at, author, timestamp);
      if (this.memoryAt(at) === null) {
        this.insert(at, op.title, op.text, conditionsJson, author, timestamp);
      } else {
        this.db
          .prepare(
            `UPDATE memories SET title = ?, text = ?, conditions = ?, updated_at = ?, author_run_id = ?, author_model = ?
             WHERE path = ?`,
          )
          .run(op.title, op.text, conditionsJson, timestamp, author.runId, author.model, at);
      }
      return created.length === 0
        ? { ok: true, op: "save", path: at }
        : { ok: true, op: "save", path: at, created };
    });
  }

  // Creates each ancestor of the path that does not exist, top-down, as an empty note with no conditions. An existing
  // ancestor is left alone. Returns the paths it created.
  private createMissingAncestors(path: string, author: MemoryAuthor, timestamp: string): string[] {
    const created: string[] = [];
    for (const ancestor of ancestorPaths(path)) {
      if (this.memoryAt(ancestor) === null) {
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
    const at = this.resolve(op.path);
    const memory = this.memoryAt(at);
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
      .run(text, this.now(), author.runId, author.model, at);
    return { ok: true, op: "edit", path: at };
  }

  // Removes the conditions in `remove` (each must be held), then adds those in `add` that are not held yet. Nothing is
  // written unless every check passes. Title, text and author stay as they are; updated_at is stamped.
  private conditions(op: Extract<MemoryOp, { op: "conditions" }>): MemoryOpOutcome {
    const fail = (error: string): MemoryOpOutcome => ({ ok: false, op: "conditions", path: op.path, error });
    const at = this.resolve(op.path);
    const memory = this.memoryAt(at);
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
      .run(JSON.stringify(conditions), this.now(), at);
    return { ok: true, op: "conditions", path: at, added, removed };
  }

  // Deletes a link, or a memory with no children. The parent part of the path is resolved, so a link reached through
  // another link is found. Deleting a link leaves its target alone; deleting a memory removes the links that point at it.
  private delete(path: string): MemoryOpOutcome {
    const fail = (error: string): MemoryOpOutcome => ({ ok: false, op: "delete", path, error });
    const at = this.resolveParent(path);
    if (this.linkTarget(at) !== null) {
      this.db.prepare("DELETE FROM memory_links WHERE path = ?").run(at);
      return { ok: true, op: "delete", path: at };
    }
    if (this.memoryAt(at) === null) {
      return fail(`no memory at "${path}"`);
    }
    const below = [...this.pathsUnder("memories", at), ...this.pathsUnder("memory_links", at)].sort();
    if (below.length > 0) {
      return fail(`"${path}" has child memories (${below.join(", ")}); delete them first`);
    }
    return withTransaction(this.db, (): MemoryOpOutcome => {
      const unlinked = this.linksTo(at).map((link) => link.path);
      this.db.prepare("DELETE FROM memories WHERE path = ?").run(at);
      return unlinked.length === 0 ? { ok: true, op: "delete", path: at } : { ok: true, op: "delete", path: at, unlinked };
    });
  }

  private load(path: string): MemoryOpOutcome {
    const at = this.resolve(path);
    const memory = this.memoryAt(at);
    if (memory === null) {
      return { ok: false, op: "load", path, error: `no memory at "${path}"` };
    }
    return { ok: true, op: "load", path: at, title: memory.title, text: memory.text };
  }

  // Makes a link: a path that stands for an existing memory. The new path's parent is resolved and its ancestors are
  // created if missing, as a save does.
  private link(op: Extract<MemoryOp, { op: "link" }>, author: MemoryAuthor): MemoryOpOutcome {
    const fail = (error: string): MemoryOpOutcome => ({ ok: false, op: "link", path: op.path, error });
    const pathError = checkPath(op.path);
    if (pathError !== null) {
      return fail(pathError);
    }
    const at = this.resolveParent(op.path);
    const atError = checkPath(at);
    if (atError !== null) {
      return fail(`${atError} (it resolves to "${at}")`);
    }
    const target = this.resolve(op.target);
    if (this.memoryAt(target) === null) {
      return fail(`no memory at "${op.target}"`);
    }
    if (at === target) {
      return fail(`"${op.path}" cannot link to itself`);
    }
    if (this.memoryAt(at) !== null) {
      return fail(`"${op.path}" is already a memory`);
    }
    const existing = this.linkTarget(at);
    if (existing !== null) {
      return fail(`"${op.path}" is already a link to "${existing}"`);
    }
    const timestamp = this.now();
    return withTransaction(this.db, (): MemoryOpOutcome => {
      const created = this.createMissingAncestors(at, author, timestamp);
      this.db
        .prepare(
          "INSERT INTO memory_links (path, target, created_at, author_run_id, author_model) VALUES (?, ?, ?, ?, ?)",
        )
        .run(at, target, timestamp, author.runId, author.model);
      return created.length === 0
        ? { ok: true, op: "link", path: at, target }
        : { ok: true, op: "link", path: at, target, created };
    });
  }

  // The direct children of a path, or the top level for "", sorted by path. Deeper memories are left out. A link is a
  // child like a memory: its entry carries its target's title and conditions, and `link` names the target.
  private listChildren(op: Extract<MemoryOp, { op: "list" }>): MemoryOpOutcome {
    const fail = (error: string): MemoryOpOutcome => ({ ok: false, op: "list", path: op.path, error });
    const at = this.resolve(op.path);
    if (op.path !== "") {
      const pathError = checkPath(op.path);
      if (pathError !== null) {
        return fail(pathError);
      }
      if (this.memoryAt(at) === null) {
        return fail(`no memory at "${op.path}"`);
      }
    }
    const matches = (entry: MemoryEntry): boolean =>
      op.pattern === null || globMatch(op.pattern, lastSegment(entry.path));
    const prefix = at === "" ? "" : `${at}/`;
    const directParams = [prefix.length, prefix, prefix.length + 1];
    const memories = this.selectMemories(
      "WHERE substr(path, 1, ?) = ? AND instr(substr(path, ?), '/') = 0",
      directParams,
    ).map((memory): MemoryEntry => ({ path: memory.path, title: memory.title, conditions: memory.conditions }));
    const links = this.selectLinks(
      "WHERE substr(l.path, 1, ?) = ? AND instr(substr(l.path, ?), '/') = 0",
      directParams,
    ).map((link): MemoryEntry => ({
      path: link.path,
      title: link.title,
      conditions: link.conditions,
      link: link.target,
    }));
    const entries = [...memories, ...links].sort(byPath).filter(matches);
    return op.pattern === null
      ? { ok: true, op: "list", path: at, entries }
      : { ok: true, op: "list", path: at, entries, pattern: op.pattern };
  }

  // Memories of one table and its links are read with the same prefix tests: the rows under a path at any depth.
  private selectMemories(filter: string, params: readonly (number | string)[]): Memory[] {
    const rows = this.db
      .prepare(`SELECT ${MEMORY_COLUMNS} FROM memories ${filter} ORDER BY path`)
      .all(...params) as unknown as MemoryRow[];
    return rows.map(toMemory);
  }

  private selectLinks(filter: string, params: readonly (number | string)[]): MemoryLink[] {
    const rows = this.db
      .prepare(`SELECT ${LINK_COLUMNS} FROM memory_links l JOIN memories m ON m.path = l.target ${filter} ORDER BY l.path`)
      .all(...params) as unknown as LinkRow[];
    return rows.map(toLink);
  }

  // The memory stored at exactly this path, without resolving links.
  private memoryAt(path: string): Memory | null {
    const row = this.db.prepare(`SELECT ${MEMORY_COLUMNS} FROM memories WHERE path = ?`).get(path) as
      | MemoryRow
      | undefined;
    return row === undefined ? null : toMemory(row);
  }

  // The target of the link stored at exactly this path, or null when there is no link there.
  private linkTarget(path: string): string | null {
    const row = this.db.prepare("SELECT target FROM memory_links WHERE path = ?").get(path) as
      | { target: string }
      | undefined;
    return row === undefined ? null : row.target;
  }

  // The links whose target is this path, sorted by path.
  private linksTo(path: string): MemoryLink[] {
    return this.selectLinks("WHERE l.target = ?", [path]);
  }

  // The paths under a path at any depth, from one table, in path order.
  private pathsUnder(table: "memories" | "memory_links", path: string): string[] {
    const prefix = `${path}/`;
    const rows = this.db
      .prepare(`SELECT path FROM ${table} WHERE substr(path, 1, ?) = ? ORDER BY path`)
      .all(prefix.length, prefix) as { path: string }[];
    return rows.map((row) => row.path);
  }

  // The path with its parent resolved and its last segment kept as written: where a new memory or link at the path goes.
  private resolveParent(path: string): string {
    const parent = parentPath(path);
    return parent === null ? path : `${this.resolve(parent)}/${lastSegment(path)}`;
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

// The parameters of a prefix test: the length and text of "path/", which every path under `path` starts with.
function prefixParams(path: string): [number, string] {
  const prefix = `${path}/`;
  return [prefix.length, prefix];
}

// Sorts by path with a plain comparison, the order SQLite's binary collation gives.
function byPath<T extends { path: string }>(a: T, b: T): number {
  if (a.path === b.path) {
    return 0;
  }
  return a.path < b.path ? -1 : 1;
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

function toLink(row: LinkRow): MemoryLink {
  return {
    path: row.path,
    target: row.target,
    title: row.title,
    conditions: JSON.parse(row.conditions) as MemoryCondition[],
    createdAt: row.createdAt,
  };
}
