import { describe, expect, it } from "vitest";
import type { Memory, MemoryLink } from "../memory/types.js";
import {
  ancestorsOf,
  childRows,
  childrenOf,
  conditionLabel,
  depthOf,
  linksTo,
  matchesLinkQuery,
  matchesQuery,
  visibleRows,
} from "./memory-browse.js";

function link(path: string, target: string, overrides: Partial<MemoryLink> = {}): MemoryLink {
  return {
    path,
    target,
    title: `Title of ${target}`,
    conditions: [],
    createdAt: "2026-10-18T10:00:00.000Z",
    ...overrides,
  };
}

function memory(path: string, overrides: Partial<Memory> = {}): Memory {
  return {
    path,
    title: `Title of ${path}`,
    text: "some text",
    conditions: [],
    createdAt: "2026-10-18T10:00:00.000Z",
    updatedAt: "2026-10-18T10:00:00.000Z",
    authorRunId: null,
    authorModel: null,
    ...overrides,
  };
}

describe("conditionLabel", () => {
  it("names a condition with and without an id", () => {
    expect(conditionLabel({ kind: "always", id: null })).toBe("always");
    expect(conditionLabel({ kind: "card_owned", id: "166" })).toBe("card_owned 166");
  });
});

describe("paths", () => {
  it("measures depth and lists ancestors top-down", () => {
    expect(depthOf("a")).toBe(0);
    expect(depthOf("a/b/c")).toBe(2);
    expect(ancestorsOf("a")).toEqual([]);
    expect(ancestorsOf("a/b/c")).toEqual(["a", "a/b"]);
  });

  it("finds direct children only", () => {
    const all = [memory("a"), memory("a/b"), memory("a/b/c"), memory("a-b"), memory("a/d")];
    expect(childrenOf(all, "a").map((m) => m.path)).toEqual(["a/b", "a/d"]);
  });
});

describe("matchesQuery", () => {
  const entry = memory("foes/bard", {
    text: "Plays the Ace early",
    conditions: [{ kind: "foe_offered", id: "bard" }],
    authorModel: "deepseek-v4",
  });

  it("matches everything for an empty query", () => {
    expect(matchesQuery(entry, "  ")).toBe(true);
  });

  it("needs every word, in any field, ignoring case", () => {
    expect(matchesQuery(entry, "ACE foes")).toBe(true);
    expect(matchesQuery(entry, "foe_offered bard")).toBe(true);
    expect(matchesQuery(entry, "deepseek")).toBe(true);
    expect(matchesQuery(entry, "ace dragon")).toBe(false);
  });
});

describe("visibleRows", () => {
  const all = [
    memory("a-b", { updatedAt: "2026-10-18T12:00:00.000Z" }),
    memory("a/b", { updatedAt: "2026-10-18T09:00:00.000Z" }),
    memory("a", { updatedAt: "2026-10-18T11:00:00.000Z" }),
  ];

  it("orders the tree with a parent before its children", () => {
    expect(visibleRows(all, [], "", "tree").map((row) => row.path)).toEqual(["a", "a/b", "a-b"]);
  });

  it("orders by the newest update first", () => {
    expect(visibleRows(all, [], "", "recent").map((row) => row.path)).toEqual(["a-b", "a", "a/b"]);
  });

  it("filters by the query without changing the input", () => {
    expect(visibleRows(all, [], "a/b", "tree").map((row) => row.path)).toEqual(["a/b"]);
    expect(all.map((m) => m.path)).toEqual(["a-b", "a/b", "a"]);
  });

  it("lists links at their own path in tree order, with the target's title", () => {
    const rows = visibleRows(all, [link("a/c", "a-b")], "", "tree");
    expect(rows.map((row) => `${row.kind} ${row.path}`)).toEqual(["memory a", "memory a/b", "link a/c", "memory a-b"]);
    const linked = rows[2];
    expect(linked?.kind === "link" ? linked.link.target : null).toBe("a-b");
  });

  it("orders links by their creation time in the recent sort", () => {
    const links = [link("x", "a", { createdAt: "2026-10-18T11:30:00.000Z" })];
    expect(visibleRows(all, links, "", "recent").map((row) => row.path)).toEqual(["a-b", "x", "a", "a/b"]);
  });

  it("filters links by the query and keeps the ones that match", () => {
    const links = [link("shops/slot", "events/slot"), link("shops/bard", "events/bard")];
    expect(visibleRows([], links, "slot", "tree").map((row) => row.path)).toEqual(["shops/slot"]);
  });
});

describe("matchesLinkQuery", () => {
  const entry = link("shops/slot_machine", "events/slot_machine", { title: "Slot machine" });

  it("needs every word in the path, the target or the title", () => {
    expect(matchesLinkQuery(entry, "shops events")).toBe(true);
    expect(matchesLinkQuery(entry, "SLOT machine")).toBe(true);
    expect(matchesLinkQuery(entry, "shops dragon")).toBe(false);
  });
});

describe("linksTo and childRows", () => {
  const memories = [memory("a"), memory("a/b"), memory("a/z")];
  const links = [link("c", "a"), link("a/l", "a/b"), link("a/m", "c")];

  it("finds the links that point at a path, in tree order", () => {
    expect(linksTo(links, "a").map((entry) => entry.path)).toEqual(["c"]);
    expect(linksTo(links, "a/b").map((entry) => entry.path)).toEqual(["a/l"]);
    expect(linksTo(links, "nothing")).toEqual([]);
  });

  it("lists the children of a path, memories and links together", () => {
    expect(childRows(memories, links, "a").map((row) => `${row.kind} ${row.path}`)).toEqual([
      "memory a/b",
      "link a/l",
      "link a/m",
      "memory a/z",
    ]);
  });
});
