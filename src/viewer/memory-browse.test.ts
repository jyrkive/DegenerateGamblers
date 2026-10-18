import { describe, expect, it } from "vitest";
import type { Memory } from "../memory/types.js";
import {
  ancestorsOf,
  childrenOf,
  conditionLabel,
  depthOf,
  matchesQuery,
  visibleMemories,
} from "./memory-browse.js";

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

describe("visibleMemories", () => {
  const all = [
    memory("a-b", { updatedAt: "2026-10-18T12:00:00.000Z" }),
    memory("a/b", { updatedAt: "2026-10-18T09:00:00.000Z" }),
    memory("a", { updatedAt: "2026-10-18T11:00:00.000Z" }),
  ];

  it("orders the tree with a parent before its children", () => {
    expect(visibleMemories(all, "", "tree").map((m) => m.path)).toEqual(["a", "a/b", "a-b"]);
  });

  it("orders by the newest update first", () => {
    expect(visibleMemories(all, "", "recent").map((m) => m.path)).toEqual(["a-b", "a", "a/b"]);
  });

  it("filters by the query without changing the input", () => {
    expect(visibleMemories(all, "a/b", "tree").map((m) => m.path)).toEqual(["a/b"]);
    expect(all.map((m) => m.path)).toEqual(["a-b", "a/b", "a"]);
  });
});
