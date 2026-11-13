// The memory system's shared types (architecture.md section 5.7). Plain data: the viewer page imports these types, so
// nothing here may depend on the store or on node modules.

// The kinds a memory condition can name. `always` takes no id; the others take the id the agent sees in observations.
export const CONDITION_KINDS = [
  "always",
  "floor_offered",
  "foe_offered",
  "foe_playing",
  "card_offered",
  "card_owned",
  "card_in_foe_deck",
  "chip_offered",
  "chip_owned",
  "charm_offered",
  "charm_owned",
  "charm_foe_owned",
] as const;

export type ConditionKind = (typeof CONDITION_KINDS)[number];

export interface MemoryCondition {
  kind: ConditionKind;
  id: string | null;
}

// A condition as the agent wrote it. The kind is not checked yet, so it is a plain string until the store checks it.
export interface RawCondition {
  kind: string;
  id: string | null;
}

// A memory without its text: what the index lists.
export interface MemoryEntry {
  path: string;
  title: string;
  conditions: MemoryCondition[];
}

export interface Memory extends MemoryEntry {
  text: string;
  createdAt: string;
  updatedAt: string;
  authorRunId: string | null;
  authorModel: string | null;
}

export const MEMORY_OP_NAMES = ["save", "edit", "conditions", "delete", "load", "list"] as const;
export type MemoryOpName = (typeof MEMORY_OP_NAMES)[number];

// A memory operation whose shape has been checked. The store checks the rules (paths, limits, ids). A conditions op
// has at least one condition in add or remove; the lists are empty, not absent, when the agent left them out. A list op
// takes "" as its path (the top level); its pattern is null for every child.
export type MemoryOp =
  | { op: "save"; path: string; title: string; text: string; conditions: RawCondition[] }
  | { op: "edit"; path: string; old: string; new: string }
  | { op: "conditions"; path: string; add: RawCondition[]; remove: RawCondition[] }
  | { op: "delete"; path: string }
  | { op: "load"; path: string }
  | { op: "list"; path: string; pattern: string | null };

// One entry of an answer's memory list: a well-formed op, or the reason it is malformed. `op` and `path` are what the
// agent wrote ("" when missing), so the failure can still be named.
export type MemoryOpParse = { ok: true; op: MemoryOp } | { ok: false; op: string; path: string; error: string };

// What one op did. A load carries the memory's title and text, which the next Result shows. A save that auto-created
// missing parents carries their paths (top-down) in `created`; the key is absent when none were created. A conditions op
// carries the conditions it added and removed (either may be empty; an add of a condition already held is not listed).
// A list carries the direct children it found, sorted by path, and the pattern when one was given (the key is absent
// for all children). A list reads only, so it changes nothing.
export type MemoryOpOutcome =
  | {
      ok: true;
      op: MemoryOpName;
      path: string;
      title?: string;
      text?: string;
      created?: string[];
      added?: MemoryCondition[];
      removed?: MemoryCondition[];
      entries?: MemoryEntry[];
      pattern?: string;
    }
  | { ok: false; op: string; path: string; error: string };

// An op as the viewer and the turn record keep it.
export interface MemoryOpLog {
  op: string;
  path: string;
  ok: boolean;
  error?: string;
  created?: string[];
}

// A memory named by its path and title only.
export interface MemoryRef {
  path: string;
  title: string;
}
