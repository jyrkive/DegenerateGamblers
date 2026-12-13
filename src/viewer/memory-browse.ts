import type { Memory, MemoryCondition, MemoryLink } from "../memory/types.js";

// The memory browser's list logic: pure functions, so the page stays plain DOM code and this can be tested. The page
// imports it, so nothing here may depend on node modules.

export type MemorySort = "tree" | "recent";

// A row of the list: a memory, or a link shown at its own path with its target's title. `time` is a memory's update time
// and a link's creation time, which the recent sort orders by.
export type BrowseRow =
  | { kind: "memory"; path: string; title: string; time: string; memory: Memory }
  | { kind: "link"; path: string; title: string; time: string; link: MemoryLink };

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

// The direct children of a path, in path order. Works on memories and on links alike: anything with a path.
export function childrenOf<T extends { path: string }>(items: readonly T[], path: string): T[] {
  const prefix = `${path}/`;
  return items.filter((item) => item.path.startsWith(prefix) && !item.path.slice(prefix.length).includes("/"));
}

// The links that point at a path, in tree order.
export function linksTo(links: readonly MemoryLink[], path: string): MemoryLink[] {
  return links.filter((link) => link.target === path).sort((a, b) => comparePaths(a.path, b.path));
}

// The direct children of a path, memories and links together, in tree order.
export function childRows(memories: readonly Memory[], links: readonly MemoryLink[], path: string): BrowseRow[] {
  const rows: BrowseRow[] = [
    ...childrenOf(memories, path).map(memoryRow),
    ...childrenOf(links, path).map(linkRow),
  ];
  return rows.sort((a, b) => comparePaths(a.path, b.path));
}

// Whether a memory matches a search: every word of the query must appear in its path, title, text, author or conditions.
export function matchesQuery(memory: Memory, query: string): boolean {
  return matchesWords(query, [
    memory.path,
    memory.title,
    memory.text,
    memory.authorModel ?? "",
    memory.authorRunId ?? "",
    ...memory.conditions.map(conditionLabel),
  ]);
}

// Whether a link matches a search: every word of the query must appear in its path, its target or its title.
export function matchesLinkQuery(link: MemoryLink, query: string): boolean {
  return matchesWords(query, [link.path, link.target, link.title]);
}

// The rows to list: the memories and the links matching the query, as the tree (path order, a parent before its children)
// or newest first.
export function visibleRows(
  memories: readonly Memory[],
  links: readonly MemoryLink[],
  query: string,
  sort: MemorySort,
): BrowseRow[] {
  const rows: BrowseRow[] = [
    ...memories.filter((memory) => matchesQuery(memory, query)).map(memoryRow),
    ...links.filter((link) => matchesLinkQuery(link, query)).map(linkRow),
  ];
  if (sort === "tree") {
    return rows.sort((a, b) => comparePaths(a.path, b.path));
  }
  return rows.sort((a, b) => b.time.localeCompare(a.time) || comparePaths(a.path, b.path));
}

function memoryRow(memory: Memory): BrowseRow {
  return { kind: "memory", path: memory.path, title: memory.title, time: memory.updatedAt, memory };
}

function linkRow(link: MemoryLink): BrowseRow {
  return { kind: "link", path: link.path, title: link.title, time: link.createdAt, link };
}

// True when every word of the query appears in one of the fields, ignoring case. An empty query matches everything.
function matchesWords(query: string, fields: readonly string[]): boolean {
  const words = query.toLowerCase().split(/\s+/).filter((word) => word !== "");
  if (words.length === 0) {
    return true;
  }
  const haystack = fields.join("\n").toLowerCase();
  return words.every((word) => haystack.includes(word));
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
