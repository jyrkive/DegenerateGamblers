import { MEMORY_OP_NAMES, type MemoryOpName, type MemoryOpParse, type RawCondition } from "./types.js";

// The fields an op or a condition may carry. Each is unknown until it is checked; unused ones are simply absent.
interface RawFields {
  op?: unknown;
  path?: unknown;
  title?: unknown;
  text?: unknown;
  conditions?: unknown;
  add?: unknown;
  remove?: unknown;
  old?: unknown;
  new?: unknown;
  pattern?: unknown;
  target?: unknown;
  kind?: unknown;
  id?: unknown;
}

// Parses the `memory` list of an answer (architecture.md section 5.7). Each entry is checked on its own: a malformed op
// becomes an error entry, and the rest of the answer still counts. Unknown keys are ignored. Condition ids may be
// written as integers (charm ids are numbers in the observation); they are kept as strings.
export function parseMemoryOps(raw: unknown): MemoryOpParse[] {
  if (raw === undefined || raw === null) {
    return [];
  }
  if (!Array.isArray(raw)) {
    return [{ ok: false, op: "", path: "", error: '"memory" must be a list of ops' }];
  }
  return raw.map((entry: unknown) => parseOp(entry));
}

function parseOp(entry: unknown): MemoryOpParse {
  if (!isRecord(entry)) {
    return { ok: false, op: "", path: "", error: "a memory op must be an object" };
  }
  const name = typeof entry.op === "string" ? entry.op : "";
  const path = typeof entry.path === "string" ? entry.path : "";
  const fail = (error: string): MemoryOpParse => ({ ok: false, op: name, path, error });
  if (!isOpName(name)) {
    return fail(`unknown op "${name}"; use save, edit, conditions, delete, load, list or link`);
  }
  // A list may name the top level with "", every other op needs a path.
  if (path === "" && name !== "list") {
    return fail(`${name} needs a path`);
  }
  switch (name) {
    case "save":
      return parseSave(entry, path, fail);
    case "edit":
      return parseEdit(entry, path, fail);
    case "conditions":
      return parseConditionsOp(entry, path, fail);
    case "list":
      return parseList(entry, path, fail);
    case "link":
      return parseLink(entry, path, fail);
    case "delete":
    case "load":
      return { ok: true, op: { op: name, path } };
  }
}

// The pattern is null (or absent) for every child, or a non-empty string the store matches against each child's last
// path segment.
function parseList(entry: RawFields, path: string, fail: (error: string) => MemoryOpParse): MemoryOpParse {
  const pattern = entry.pattern;
  if (pattern === undefined || pattern === null) {
    return { ok: true, op: { op: "list", path, pattern: null } };
  }
  if (typeof pattern !== "string" || pattern === "") {
    return fail('list needs "pattern" to be a non-empty string, or null for all children');
  }
  return { ok: true, op: { op: "list", path, pattern } };
}

// The target is the path the link stands for. It is checked for presence here and resolved by the store.
function parseLink(entry: RawFields, path: string, fail: (error: string) => MemoryOpParse): MemoryOpParse {
  const target = typeof entry.target === "string" ? entry.target : "";
  if (target === "") {
    return fail("link needs a target path");
  }
  return { ok: true, op: { op: "link", path, target } };
}

function parseSave(entry: RawFields, path: string, fail: (error: string) => MemoryOpParse): MemoryOpParse {
  const title = entry.title;
  const text = entry.text;
  if (typeof title !== "string") {
    return fail("save needs a title string");
  }
  if (typeof text !== "string") {
    return fail("save needs a text string");
  }
  const conditions = parseConditions(entry.conditions);
  if (conditions === null) {
    return fail("save needs a conditions list of {kind, id}; use [] for a memory loaded by hand");
  }
  return { ok: true, op: { op: "save", path, title, text, conditions } };
}

function parseEdit(entry: RawFields, path: string, fail: (error: string) => MemoryOpParse): MemoryOpParse {
  const old = entry.old;
  const replacement = entry.new;
  if (typeof old !== "string" || typeof replacement !== "string") {
    return fail('edit needs "old" and "new" strings');
  }
  return { ok: true, op: { op: "edit", path, old, new: replacement } };
}

// "add" and "remove" are optional lists; a missing or null one is empty. At least one of them must hold a condition.
function parseConditionsOp(entry: RawFields, path: string, fail: (error: string) => MemoryOpParse): MemoryOpParse {
  const add = entry.add === undefined || entry.add === null ? [] : parseConditions(entry.add);
  const remove = entry.remove === undefined || entry.remove === null ? [] : parseConditions(entry.remove);
  if (add === null || remove === null) {
    return fail('conditions needs "add" and "remove" to be lists of {kind, id}, or null');
  }
  if (add.length === 0 && remove.length === 0) {
    return fail('conditions needs at least one condition in "add" or "remove"');
  }
  return { ok: true, op: { op: "conditions", path, add, remove } };
}

// The conditions list, or null when the shape is wrong. A null id means the condition takes no id (always).
function parseConditions(raw: unknown): RawCondition[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }
  const conditions: RawCondition[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.kind !== "string") {
      return null;
    }
    const kind = item.kind;
    const id = item.id;
    if (id === null || id === undefined) {
      conditions.push({ kind, id: null });
    } else if (typeof id === "string") {
      conditions.push({ kind, id });
    } else if (typeof id === "number" && Number.isInteger(id)) {
      conditions.push({ kind, id: String(id) });
    } else {
      return null;
    }
  }
  return conditions;
}

function isOpName(name: string): name is MemoryOpName {
  return (MEMORY_OP_NAMES as readonly string[]).includes(name);
}

function isRecord(value: unknown): value is RawFields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
