import type { Memory, MemoryCondition } from "../memory/types.js";

// The memory browser's list logic: pure functions, so the page stays plain DOM code and this can be tested. The page
// imports it, so nothing here may depend on node modules.

export type MemorySort = "tree" | "recent";

// A condition as the page shows it: "always", or "<kind> <id>" such as "card_owned 166".
export function conditionLabel(condition: MemoryCondition): string {
  return condition.id === null ? condition.kind : `${condition.kind} ${condition.id}`;
}

// How deep a path sits: 0 for a top-level path.
export function depthOf(path: string): number {
  return path.split("/").length - 1;
}

// The ancestors of a path, top-down: "a/b/c" gives "a" and "a/b".
export function ancestorsOf(path: string): string[] {
  const segments = path.split("/");
  const ancestors: string[] = [];
  for (let depth = 1; depth < segments.length; depth += 1) {
    ancestors.push(segments.slice(0, depth).join("/"));
  }
  return ancestors;
}

// The direct children of a path, in path order.
export function childrenOf(memories: readonly Memory[], path: string): Memory[] {
  const prefix = `${path}/`;
  return memories.filter((memory) => memory.path.startsWith(prefix) && !memory.path.slice(prefix.length).includes("/"));
}

// Whether a memory matches a search: every word of the query must appear in its path, title, text, author or conditions.
export function matchesQuery(memory: Memory, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter((word) => word !== "");
  if (words.length === 0) {
    return true;
  }
  const haystack = [
    memory.path,
    memory.title,
    memory.text,
    memory.authorModel ?? "",
    memory.authorRunId ?? "",
    ...memory.conditions.map(conditionLabel),
  ]
    .join("\n")
    .toLowerCase();
  return words.every((word) => haystack.includes(word));
}

// The memories to list: those matching the query, as the tree (path order, a parent before its children) or newest
// update first.
export function visibleMemories(memories: readonly Memory[], query: string, sort: MemorySort): Memory[] {
  const matching = memories.filter((memory) => matchesQuery(memory, query));
  if (sort === "tree") {
    return matching.sort((a, b) => comparePaths(a.path, b.path));
  }
  return matching.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || comparePaths(a.path, b.path));
}

// Segment by segment, so "a/b" comes before "a-b" even though "-" sorts before "/" as a character.
function comparePaths(a: string, b: string): number {
  const left = a.split("/");
  const right = b.split("/");
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    const order = (left[index] ?? "").localeCompare(right[index] ?? "");
    if (order !== 0) {
      return order;
    }
  }
  return left.length - right.length;
}
