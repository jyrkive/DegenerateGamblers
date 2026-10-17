import { describe, expect, it } from "vitest";
import { checkPath, MemoryStore, parentPath, type MemoryAuthor } from "./store.js";
import type { MemoryOp } from "./types.js";

const AUTHOR: MemoryAuthor = { runId: "run-1", model: "test/model" };
const LATER: MemoryAuthor = { runId: "run-2", model: "other/model" };
const FIRST_TIME = "2026-01-01T00:00:00.000Z";
const SECOND_TIME = "2026-01-02T00:00:00.000Z";

let clock = FIRST_TIME;

function openStore(maxTextChars = 200): MemoryStore {
  clock = FIRST_TIME;
  return MemoryStore.open(":memory:", { maxTextChars, now: () => clock });
}

function save(path: string, overrides: Partial<Extract<MemoryOp, { op: "save" }>> = {}): MemoryOp {
  return { op: "save", path, title: `Title of ${path}`, text: `Text of ${path}`, conditions: [], ...overrides };
}

describe("checkPath and parentPath", () => {
  it("accepts up to six segments of lowercase letters, digits, underscores and hyphens", () => {
    expect(checkPath("a")).toBeNull();
    expect(checkPath("floor/tavern_2/rules-1")).toBeNull();
    expect(checkPath("a/b/c/d/e/f")).toBeNull();
  });

  it("rejects a path with a bad segment, an empty segment, too many segments or too many characters", () => {
    expect(checkPath("Floor")).toContain("bad path");
    expect(checkPath("_hidden")).toContain("bad path");
    expect(checkPath("a//b")).toContain("bad path");
    expect(checkPath("a/")).toContain("bad path");
    expect(checkPath("a/b/c/d/e/f/g")).toContain("7 segments deep");
    expect(checkPath("x".repeat(121))).toContain("121 characters");
  });

  it("gives the parent as the prefix before the last slash, or null at the top", () => {
    expect(parentPath("a/b/c")).toBe("a/b");
    expect(parentPath("a")).toBeNull();
  });
});

describe("save", () => {
  it("adds a top-level memory and reads it back with its author and times", () => {
    const store = openStore();
    expect(store.apply(save("rules", { conditions: [{ kind: "always", id: null }] }), AUTHOR)).toEqual({
      ok: true,
      op: "save",
      path: "rules",
    });
    expect(store.count()).toBe(1);
    expect(store.get("rules")).toEqual({
      path: "rules",
      title: "Title of rules",
      text: "Text of rules",
      conditions: [{ kind: "always", id: null }],
      createdAt: FIRST_TIME,
      updatedAt: FIRST_TIME,
      authorRunId: "run-1",
      authorModel: "test/model",
    });
  });

  it("needs its parent to exist first", () => {
    const store = openStore();
    expect(store.apply(save("floor/tavern"), AUTHOR)).toEqual({
      ok: false,
      op: "save",
      path: "floor/tavern",
      error: 'parent "floor" does not exist; save it first',
    });
    store.apply(save("floor"), AUTHOR);
    expect(store.apply(save("floor/tavern"), AUTHOR)).toMatchObject({ ok: true });
  });

  it("overwrites a memory at the same path, keeping its first creation time and taking the latest author", () => {
    const store = openStore();
    store.apply(save("rules"), AUTHOR);
    clock = SECOND_TIME;
    expect(store.apply(save("rules", { title: "New", text: "New text" }), LATER)).toMatchObject({ ok: true });
    expect(store.count()).toBe(1);
    expect(store.get("rules")).toMatchObject({
      title: "New",
      text: "New text",
      createdAt: FIRST_TIME,
      updatedAt: SECOND_TIME,
      authorRunId: "run-2",
      authorModel: "other/model",
    });
  });

  it("rejects a bad title, empty text, text over the limit and an unknown condition", () => {
    const store = openStore(20);
    expect(store.apply(save("a", { title: "" }), AUTHOR)).toEqual({
      ok: false,
      op: "save",
      path: "a",
      error: "title must be 1 to 100 characters; it is 0",
    });
    expect(store.apply(save("a", { title: "t".repeat(101) }), AUTHOR)).toMatchObject({ ok: false });
    expect(store.apply(save("a", { text: "" }), AUTHOR)).toMatchObject({ ok: false, error: "text is empty" });
    expect(store.apply(save("a", { text: "x".repeat(21) }), AUTHOR)).toMatchObject({
      ok: false,
      error: "text is 21 characters; the limit is 20",
    });
    expect(store.apply(save("a", { conditions: [{ kind: "boss_owned", id: "1" }] }), AUTHOR)).toMatchObject({
      ok: false,
      error: 'condition 1: unknown condition kind "boss_owned"',
    });
    expect(store.count()).toBe(0);
  });

  it("checks the path before anything else", () => {
    const store = openStore();
    expect(store.apply(save("Bad Path"), AUTHOR)).toMatchObject({ ok: false, op: "save", path: "Bad Path" });
  });
});

describe("delete", () => {
  it("removes a memory with no children", () => {
    const store = openStore();
    store.apply(save("floor"), AUTHOR);
    expect(store.apply({ op: "delete", path: "floor" }, AUTHOR)).toEqual({ ok: true, op: "delete", path: "floor" });
    expect(store.get("floor")).toBeNull();
  });

  it("refuses while child memories exist, and names them", () => {
    const store = openStore();
    store.apply(save("floor"), AUTHOR);
    store.apply(save("floor/tavern"), AUTHOR);
    store.apply(save("floor/tavern/rules"), AUTHOR);
    expect(store.apply({ op: "delete", path: "floor" }, AUTHOR)).toEqual({
      ok: false,
      op: "delete",
      path: "floor",
      error: '"floor" has child memories (floor/tavern, floor/tavern/rules); delete them first',
    });
    expect(store.count()).toBe(3);
  });

  it("does not count a sibling whose name starts the same way as a child", () => {
    const store = openStore();
    store.apply(save("floor"), AUTHOR);
    store.apply(save("floor2"), AUTHOR);
    expect(store.apply({ op: "delete", path: "floor" }, AUTHOR)).toMatchObject({ ok: true });
  });

  it("fails for a memory that does not exist", () => {
    const store = openStore();
    expect(store.apply({ op: "delete", path: "nope" }, AUTHOR)).toEqual({
      ok: false,
      op: "delete",
      path: "nope",
      error: 'no memory at "nope"',
    });
  });
});

describe("edit", () => {
  function withText(text: string): MemoryStore {
    const store = openStore();
    store.apply(save("rules", { text }), AUTHOR);
    return store;
  }

  it("replaces the one occurrence of old and stamps the edit", () => {
    const store = withText("Pay the fee, then wait.");
    clock = SECOND_TIME;
    expect(store.apply({ op: "edit", path: "rules", old: "wait", new: "leave" }, LATER)).toEqual({
      ok: true,
      op: "edit",
      path: "rules",
    });
    expect(store.get("rules")).toMatchObject({ text: "Pay the fee, then leave.", updatedAt: SECOND_TIME, authorRunId: "run-2" });
  });

  it("keeps a dollar sign in the new text literal", () => {
    const store = withText("Costs ten");
    store.apply({ op: "edit", path: "rules", old: "ten", new: "$& $1" }, AUTHOR);
    expect(store.get("rules")?.text).toBe("Costs $& $1");
  });

  it("fails when the memory is missing, old is empty, old is not found, or old occurs more than once", () => {
    const store = withText("ab ab");
    expect(store.apply({ op: "edit", path: "nope", old: "a", new: "b" }, AUTHOR)).toMatchObject({
      ok: false,
      error: 'no memory at "nope"',
    });
    expect(store.apply({ op: "edit", path: "rules", old: "", new: "b" }, AUTHOR)).toMatchObject({
      ok: false,
      error: "old is empty",
    });
    expect(store.apply({ op: "edit", path: "rules", old: "zz", new: "b" }, AUTHOR)).toMatchObject({
      ok: false,
      error: "old not found in the text",
    });
    expect(store.apply({ op: "edit", path: "rules", old: "ab", new: "b" }, AUTHOR)).toMatchObject({
      ok: false,
      error: "old occurs 2 times; give more context so it occurs once",
    });
    expect(store.get("rules")?.text).toBe("ab ab");
  });

  it("fails and changes nothing when the result would be over the text limit", () => {
    const store = openStore(10);
    store.apply(save("rules", { text: "short" }), AUTHOR);
    expect(store.apply({ op: "edit", path: "rules", old: "short", new: "x".repeat(11) }, AUTHOR)).toMatchObject({
      ok: false,
      error: "text is 11 characters; the limit is 10",
    });
    expect(store.get("rules")?.text).toBe("short");
  });
});

describe("load and clear", () => {
  it("returns the title and text of a memory, and fails for a missing one", () => {
    const store = openStore();
    store.apply(save("rules", { text: "Be kind." }), AUTHOR);
    expect(store.apply({ op: "load", path: "rules" }, AUTHOR)).toEqual({
      ok: true,
      op: "load",
      path: "rules",
      title: "Title of rules",
      text: "Be kind.",
    });
    expect(store.apply({ op: "load", path: "nope" }, AUTHOR)).toEqual({
      ok: false,
      op: "load",
      path: "nope",
      error: 'no memory at "nope"',
    });
  });

  it("lists memories by path, so a parent sorts before its children", () => {
    const store = openStore();
    store.apply(save("zeta"), AUTHOR);
    store.apply(save("alpha"), AUTHOR);
    store.apply(save("alpha/one"), AUTHOR);
    expect(store.list().map((memory) => memory.path)).toEqual(["alpha", "alpha/one", "zeta"]);
  });

  it("clears every memory and reports how many went", () => {
    const store = openStore();
    store.apply(save("a"), AUTHOR);
    store.apply(save("b"), AUTHOR);
    expect(store.clear()).toBe(2);
    expect(store.count()).toBe(0);
  });
});
