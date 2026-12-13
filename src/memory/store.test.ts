import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../db/database.js";
import { checkPath, MemoryStore, parentPath, type MemoryAuthor } from "./store.js";
import { MEMORY_MIGRATIONS } from "./schema.js";
import type { MemoryCondition, MemoryOp } from "./types.js";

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

  it("creates a missing parent as an empty note with no conditions, and says so", () => {
    const store = openStore();
    expect(store.apply(save("floor/tavern"), AUTHOR)).toEqual({
      ok: true,
      op: "save",
      path: "floor/tavern",
      created: ["floor"],
    });
    expect(store.get("floor")).toEqual({
      path: "floor",
      title: "Floor",
      text: "",
      conditions: [],
      createdAt: FIRST_TIME,
      updatedAt: FIRST_TIME,
      authorRunId: "run-1",
      authorModel: "test/model",
    });
    expect(store.get("floor/tavern")).toMatchObject({ title: "Title of floor/tavern", text: "Text of floor/tavern" });
    expect(store.count()).toBe(2);
  });

  it("creates every missing ancestor top-down in one save, and the save itself keeps its own text", () => {
    const store = openStore();
    expect(store.apply(save("floor/tavern/rules/no_dice"), AUTHOR)).toEqual({
      ok: true,
      op: "save",
      path: "floor/tavern/rules/no_dice",
      created: ["floor", "floor/tavern", "floor/tavern/rules"],
    });
    expect(store.list().map((memory) => memory.path)).toEqual([
      "floor",
      "floor/tavern",
      "floor/tavern/rules",
      "floor/tavern/rules/no_dice",
    ]);
    expect(store.get("floor/tavern/rules")).toMatchObject({ title: "Rules", text: "" });
    expect(store.get("floor/tavern/rules/no_dice")).toMatchObject({ title: "Title of floor/tavern/rules/no_dice" });
  });

  it("leaves an existing ancestor untouched and creates only the missing ones", () => {
    const store = openStore();
    store.apply(save("floor", { title: "My floor", text: "Keep me", conditions: [{ kind: "always", id: null }] }), AUTHOR);
    const before = store.get("floor");
    clock = SECOND_TIME;
    expect(store.apply(save("floor/tavern/rules"), LATER)).toEqual({
      ok: true,
      op: "save",
      path: "floor/tavern/rules",
      created: ["floor/tavern"],
    });
    expect(store.get("floor")).toEqual(before);
    expect(store.get("floor/tavern")).toMatchObject({ title: "Tavern", updatedAt: SECOND_TIME, authorRunId: "run-2" });
  });

  it("does not report created parents when every ancestor already exists", () => {
    const store = openStore();
    store.apply(save("floor"), AUTHOR);
    expect(store.apply(save("floor/tavern"), AUTHOR)).toStrictEqual({ ok: true, op: "save", path: "floor/tavern" });
  });

  it("creates nothing when the save itself fails a check", () => {
    const store = openStore(20);
    expect(store.apply(save("cards/glitched_card", { title: "" }), AUTHOR)).toMatchObject({ ok: false });
    expect(store.apply(save("cards/glitched_card", { text: "" }), AUTHOR)).toMatchObject({
      ok: false,
      error: "text is empty",
    });
    expect(store.apply(save("cards/glitched_card", { text: "x".repeat(21) }), AUTHOR)).toMatchObject({ ok: false });
    expect(store.apply(save("cards/glitched_card", { conditions: [{ kind: "boss_owned", id: "1" }] }), AUTHOR)).toMatchObject({
      ok: false,
    });
    expect(store.apply(save("a/b/c/d/e/f/g"), AUTHOR)).toMatchObject({ ok: false });
    expect(store.apply(save("Cards/glitched"), AUTHOR)).toMatchObject({ ok: false });
    expect(store.count()).toBe(0);
  });

  it("titles an auto-created parent from its last segment: underscores and hyphens become spaces, first letter capitalised", () => {
    const store = openStore();
    store.apply(save("opponent_tricks/2nd-wave/x"), AUTHOR);
    expect(store.get("opponent_tricks")?.title).toBe("Opponent tricks");
    expect(store.get("opponent_tricks/2nd-wave")?.title).toBe("2nd wave");
    expect(store.get("cards")).toBeNull();
    store.apply(save("cards/glitched_card"), AUTHOR);
    expect(store.get("cards")?.title).toBe("Cards");
  });

  it("cuts an auto-created title to the 100-character title limit", () => {
    const store = openStore();
    const segment = `a${"b".repeat(109)}`;
    expect(store.apply(save(`${segment}/child`, { title: "Child" }), AUTHOR)).toMatchObject({ ok: true, created: [segment] });
    expect(store.get(segment)?.title).toBe(`A${"b".repeat(99)}`);
  });

  it("lets a batch of siblings share one new parent: the first save creates it, the rest find it", () => {
    const store = openStore();
    expect(store.apply(save("cards/glitched_card"), AUTHOR)).toMatchObject({ ok: true, created: ["cards"] });
    expect(store.apply(save("cards/bard"), AUTHOR)).toStrictEqual({ ok: true, op: "save", path: "cards/bard" });
    expect(store.apply(save("cards/blood_donor"), AUTHOR)).toStrictEqual({ ok: true, op: "save", path: "cards/blood_donor" });
    expect(store.list().map((memory) => memory.path)).toEqual([
      "cards",
      "cards/bard",
      "cards/blood_donor",
      "cards/glitched_card",
    ]);
  });

  it("lets an auto-created parent be deleted once its children are deleted", () => {
    const store = openStore();
    store.apply(save("cards/glitched_card"), AUTHOR);
    expect(store.apply({ op: "delete", path: "cards" }, AUTHOR)).toEqual({
      ok: false,
      op: "delete",
      path: "cards",
      error: '"cards" has child memories (cards/glitched_card); delete them first',
    });
    expect(store.apply({ op: "delete", path: "cards/glitched_card" }, AUTHOR)).toMatchObject({ ok: true });
    expect(store.apply({ op: "delete", path: "cards" }, AUTHOR)).toEqual({ ok: true, op: "delete", path: "cards" });
    expect(store.count()).toBe(0);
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

describe("conditions", () => {
  const PATH = "cards/glitched_card";
  const OWNED: MemoryCondition = { kind: "card_owned", id: "166" };
  const OFFERED: MemoryCondition = { kind: "card_offered", id: "166" };

  function withConditions(conditions: MemoryCondition[]): MemoryStore {
    const store = openStore();
    store.apply(save(PATH, { conditions }), AUTHOR);
    return store;
  }

  it("adds a condition, keeps the title, text and author, and stamps the change", () => {
    const store = withConditions([OWNED]);
    clock = SECOND_TIME;
    expect(store.apply({ op: "conditions", path: PATH, add: [OFFERED], remove: [] }, LATER)).toEqual({
      ok: true,
      op: "conditions",
      path: PATH,
      added: [OFFERED],
      removed: [],
    });
    expect(store.get(PATH)).toEqual({
      path: PATH,
      title: `Title of ${PATH}`,
      text: `Text of ${PATH}`,
      conditions: [OWNED, OFFERED],
      createdAt: FIRST_TIME,
      updatedAt: SECOND_TIME,
      authorRunId: "run-1",
      authorModel: "test/model",
    });
  });

  it("removes a condition and keeps the others", () => {
    const store = withConditions([OWNED, OFFERED]);
    expect(store.apply({ op: "conditions", path: PATH, add: [], remove: [OWNED] }, AUTHOR)).toEqual({
      ok: true,
      op: "conditions",
      path: PATH,
      added: [],
      removed: [OWNED],
    });
    expect(store.get(PATH)?.conditions).toEqual([OFFERED]);
  });

  it("applies remove before add, so a condition named in both is held afterwards", () => {
    const store = withConditions([OWNED]);
    expect(store.apply({ op: "conditions", path: PATH, add: [OWNED], remove: [OWNED] }, AUTHOR)).toEqual({
      ok: true,
      op: "conditions",
      path: PATH,
      added: [OWNED],
      removed: [OWNED],
    });
    expect(store.get(PATH)?.conditions).toEqual([OWNED]);
  });

  it("does nothing for an add of a condition already held, and says so with empty lists", () => {
    const store = withConditions([OFFERED]);
    expect(store.apply({ op: "conditions", path: PATH, add: [OFFERED], remove: [] }, AUTHOR)).toEqual({
      ok: true,
      op: "conditions",
      path: PATH,
      added: [],
      removed: [],
    });
    expect(store.get(PATH)?.conditions).toEqual([OFFERED]);
  });

  it("adds each condition once when the add list repeats it", () => {
    const store = withConditions([]);
    expect(store.apply({ op: "conditions", path: PATH, add: [OFFERED, OFFERED], remove: [] }, AUTHOR)).toMatchObject({
      ok: true,
      added: [OFFERED],
    });
    expect(store.get(PATH)?.conditions).toEqual([OFFERED]);
  });

  it("fails and changes nothing when a removed condition is not held, and names it", () => {
    const store = withConditions([OWNED]);
    clock = SECOND_TIME;
    expect(
      store.apply(
        { op: "conditions", path: PATH, add: [OFFERED], remove: [{ kind: "card_owned", id: "999" }] },
        LATER,
      ),
    ).toEqual({
      ok: false,
      op: "conditions",
      path: PATH,
      error: `cannot remove card_owned 999: it is not a condition of "${PATH}"`,
    });
    expect(store.get(PATH)).toMatchObject({ conditions: [OWNED], updatedAt: FIRST_TIME, authorRunId: "run-1" });
  });

  it("fails for a memory that does not exist", () => {
    const store = openStore();
    expect(store.apply({ op: "conditions", path: "nope", add: [OFFERED], remove: [] }, AUTHOR)).toEqual({
      ok: false,
      op: "conditions",
      path: "nope",
      error: 'no memory at "nope"',
    });
  });

  it("fails when both lists are empty", () => {
    const store = withConditions([OWNED]);
    expect(store.apply({ op: "conditions", path: PATH, add: [], remove: [] }, AUTHOR)).toMatchObject({
      ok: false,
      error: 'conditions needs at least one condition in "add" or "remove"',
    });
    expect(store.get(PATH)?.conditions).toEqual([OWNED]);
  });

  it("checks the ids of each list, naming the list and the position", () => {
    const store = withConditions([]);
    expect(store.apply({ op: "conditions", path: PATH, add: [{ kind: "card_offered", id: "12" }], remove: [] }, AUTHOR))
      .toMatchObject({
        ok: false,
        error: 'add condition 1: condition "card_offered" needs an id: three digits, like 185; got "12"',
      });
    expect(store.apply({ op: "conditions", path: PATH, add: [], remove: [{ kind: "always", id: "1" }] }, AUTHOR))
      .toMatchObject({ ok: false, error: 'remove condition 1: condition "always" takes no id' });
    expect(store.apply({ op: "conditions", path: PATH, add: [], remove: [{ kind: "boss_owned", id: "1" }] }, AUTHOR))
      .toMatchObject({ ok: false, error: 'remove condition 1: unknown condition kind "boss_owned"' });
    expect(store.get(PATH)?.conditions).toEqual([]);
  });

  it("adds and removes the always kind, which takes no id", () => {
    const store = withConditions([]);
    const always: MemoryCondition = { kind: "always", id: null };
    expect(store.apply({ op: "conditions", path: PATH, add: [always], remove: [] }, AUTHOR)).toMatchObject({
      ok: true,
      added: [always],
    });
    expect(store.apply({ op: "conditions", path: PATH, add: [], remove: [always] }, AUTHOR)).toMatchObject({
      ok: true,
      removed: [always],
    });
    expect(store.get(PATH)?.conditions).toEqual([]);
  });

  it("can leave a memory with no conditions, which then loads only by hand", () => {
    const store = withConditions([OWNED]);
    expect(store.apply({ op: "conditions", path: PATH, add: [], remove: [OWNED] }, AUTHOR)).toEqual({
      ok: true,
      op: "conditions",
      path: PATH,
      added: [],
      removed: [OWNED],
    });
    expect(store.get(PATH)).toMatchObject({ text: `Text of ${PATH}`, conditions: [] });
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

describe("descendants", () => {
  it("gives every memory under the path at any depth, and not the path itself or a sibling that starts the same way", () => {
    const store = openStore();
    store.apply(save("cards"), AUTHOR);
    store.apply(save("cards/blood_donor"), AUTHOR);
    store.apply(save("cards/blood_donor/hearts"), AUTHOR);
    store.apply(save("cards_extra"), AUTHOR);
    store.apply(save("chips"), AUTHOR);
    expect(store.descendants("cards").map((memory) => memory.path)).toEqual([
      "cards/blood_donor",
      "cards/blood_donor/hearts",
    ]);
    expect(store.descendants("cards/blood_donor").map((memory) => memory.path)).toEqual(["cards/blood_donor/hearts"]);
  });

  it("gives the full memory, with its text, conditions and author", () => {
    const store = openStore();
    store.apply(save("cards"), AUTHOR);
    store.apply(save("cards/one", { text: "Keep it.", conditions: [{ kind: "card_owned", id: "185" }] }), LATER);
    expect(store.descendants("cards")).toEqual([store.get("cards/one")]);
    expect(store.descendants("cards")[0]).toMatchObject({
      text: "Keep it.",
      conditions: [{ kind: "card_owned", id: "185" }],
      authorRunId: "run-2",
    });
  });

  it("gives every memory for the empty path, and nothing for a path with no children", () => {
    const store = openStore();
    store.apply(save("cards/one"), AUTHOR);
    store.apply(save("rules"), AUTHOR);
    expect(store.descendants("").map((memory) => memory.path)).toEqual(["cards", "cards/one", "rules"]);
    expect(store.descendants("rules")).toEqual([]);
    expect(store.descendants("missing")).toEqual([]);
  });
});

describe("list", () => {
  // The paths a list gives, in the order the store sorts them.
  function listed(store: MemoryStore, path: string, pattern: string | null = null): string[] {
    const outcome = store.apply({ op: "list", path, pattern }, AUTHOR);
    if (!outcome.ok || outcome.entries === undefined) {
      throw new Error(`list of "${path}" failed: ${JSON.stringify(outcome)}`);
    }
    return outcome.entries.map((entry) => entry.path);
  }

  // The top level has cards and rules; cards has bard (with a child), bardic, bird and knife; rules has one child.
  function cardsStore(): MemoryStore {
    const store = openStore();
    for (const path of [
      "cards",
      "cards/bard",
      "cards/bard/hearts",
      "cards/bardic",
      "cards/bird",
      "cards/knife",
      "rules",
      "rules/one",
    ]) {
      store.apply(save(path), AUTHOR);
    }
    store.apply(
      { op: "conditions", path: "cards/bird", add: [{ kind: "card_owned", id: "185" }], remove: [] },
      AUTHOR,
    );
    return store;
  }

  it("gives the direct children of a path, sorted, with title and conditions but not text, and not the grandchildren", () => {
    const store = cardsStore();
    expect(store.apply({ op: "list", path: "cards", pattern: null }, AUTHOR)).toEqual({
      ok: true,
      op: "list",
      path: "cards",
      entries: [
        { path: "cards/bard", title: "Title of cards/bard", conditions: [] },
        { path: "cards/bardic", title: "Title of cards/bardic", conditions: [] },
        { path: "cards/bird", title: "Title of cards/bird", conditions: [{ kind: "card_owned", id: "185" }] },
        { path: "cards/knife", title: "Title of cards/knife", conditions: [] },
      ],
    });
    expect(listed(store, "cards")).not.toContain("cards/bard/hearts");
  });

  it("gives the top level for the empty path, one level only", () => {
    const store = cardsStore();
    expect(listed(store, "")).toEqual(["cards", "rules"]);
    expect(listed(store, "rules")).toEqual(["rules/one"]);
  });

  it("reports the pattern with the entries when the op had one", () => {
    const store = cardsStore();
    expect(store.apply({ op: "list", path: "cards", pattern: "bard*" }, AUTHOR)).toEqual({
      ok: true,
      op: "list",
      path: "cards",
      pattern: "bard*",
      entries: [
        { path: "cards/bard", title: "Title of cards/bard", conditions: [] },
        { path: "cards/bardic", title: "Title of cards/bardic", conditions: [] },
      ],
    });
  });

  it("matches * against any run of characters in the last segment, including none", () => {
    const store = cardsStore();
    expect(listed(store, "cards", "*")).toEqual(["cards/bard", "cards/bardic", "cards/bird", "cards/knife"]);
    expect(listed(store, "cards", "bard*")).toEqual(["cards/bard", "cards/bardic"]);
    expect(listed(store, "cards", "*ard")).toEqual(["cards/bard"]);
    expect(listed(store, "cards", "*ard*")).toEqual(["cards/bard", "cards/bardic"]);
    expect(listed(store, "", "*")).toEqual(["cards", "rules"]);
  });

  it("matches ? against exactly one character", () => {
    const store = cardsStore();
    expect(listed(store, "cards", "ba?d")).toEqual(["cards/bard"]);
    expect(listed(store, "cards", "b??d")).toEqual(["cards/bard", "cards/bird"]);
    expect(listed(store, "cards", "ba?")).toEqual([]);
    expect(listed(store, "cards", "knife?")).toEqual([]);
  });

  it("matches everything else literally and case-sensitively, with regular-expression characters as plain text", () => {
    const store = cardsStore();
    expect(listed(store, "cards", "knife")).toEqual(["cards/knife"]);
    expect(listed(store, "cards", "KNIFE")).toEqual([]);
    expect(listed(store, "cards", "*KNIFE*")).toEqual([]);
    expect(listed(store, "cards", "kn.fe")).toEqual([]);
    expect(listed(store, "cards", "k(n)ife")).toEqual([]);
    expect(listed(store, "cards", "kn+ife")).toEqual([]);
    expect(listed(store, "cards", "k[n]ife")).toEqual([]);
  });

  it("matches the last segment only, so a pattern with a slash or a parent's name matches nothing", () => {
    const store = cardsStore();
    expect(listed(store, "cards", "cards*")).toEqual([]);
    expect(listed(store, "cards", "cards/*")).toEqual([]);
  });

  it("succeeds with no entries when nothing matches", () => {
    const store = cardsStore();
    expect(store.apply({ op: "list", path: "cards", pattern: "zz*" }, AUTHOR)).toEqual({
      ok: true,
      op: "list",
      path: "cards",
      pattern: "zz*",
      entries: [],
    });
  });

  it("fails for a path with no memory, and for a malformed path", () => {
    const store = cardsStore();
    expect(store.apply({ op: "list", path: "missing", pattern: null }, AUTHOR)).toEqual({
      ok: false,
      op: "list",
      path: "missing",
      error: 'no memory at "missing"',
    });
    const malformed = store.apply({ op: "list", path: "Bad/Path", pattern: null }, AUTHOR);
    expect(malformed).toMatchObject({ ok: false, op: "list", path: "Bad/Path" });
    expect(malformed).toHaveProperty("error", expect.stringContaining("bad path"));
  });

  it("changes nothing in the store", () => {
    const store = cardsStore();
    const before = store.list();
    const count = store.count();
    store.apply({ op: "list", path: "cards", pattern: "*" }, LATER);
    store.apply({ op: "list", path: "", pattern: null }, LATER);
    store.apply({ op: "list", path: "missing", pattern: null }, LATER);
    expect(store.list()).toEqual(before);
    expect(store.count()).toBe(count);
  });
});

function link(path: string, target: string): MemoryOp {
  return { op: "link", path, target };
}

// events/slot_machine with a child, and shops/slot_machine linked to it (shops is created as a parent).
function linkedStore(): MemoryStore {
  const store = openStore();
  store.apply(
    save("events/slot_machine", {
      title: "Slot machine",
      text: "Spin the reels.",
      conditions: [{ kind: "floor_offered", id: "tavern" }],
    }),
    AUTHOR,
  );
  store.apply(save("events/slot_machine/odds", { title: "Odds", text: "Long odds." }), AUTHOR);
  store.apply(link("shops/slot_machine", "events/slot_machine"), AUTHOR);
  return store;
}

describe("links: reads and writes go to the target", () => {
  it("gives the target's memory from get, and load, edit and conditions act on it", () => {
    const store = linkedStore();
    expect(store.get("shops/slot_machine")).toMatchObject({
      path: "events/slot_machine",
      title: "Slot machine",
      conditions: [{ kind: "floor_offered", id: "tavern" }],
    });
    expect(store.apply({ op: "load", path: "shops/slot_machine" }, AUTHOR)).toEqual({
      ok: true,
      op: "load",
      path: "events/slot_machine",
      title: "Slot machine",
      text: "Spin the reels.",
    });
    expect(store.apply({ op: "edit", path: "shops/slot_machine", old: "reels", new: "drums" }, LATER)).toEqual({
      ok: true,
      op: "edit",
      path: "events/slot_machine",
    });
    expect(store.get("events/slot_machine")?.text).toBe("Spin the drums.");
    expect(
      store.apply({ op: "conditions", path: "shops/slot_machine", add: [{ kind: "always", id: null }], remove: [] }, LATER),
    ).toEqual({
      ok: true,
      op: "conditions",
      path: "events/slot_machine",
      added: [{ kind: "always", id: null }],
      removed: [],
    });
    expect(store.get("events/slot_machine")?.conditions).toHaveLength(2);
    expect(store.get("shops/slot_machine")?.authorRunId).toBe("run-2");
  });

  it("saves through a link by replacing the target's title, text and conditions", () => {
    const store = linkedStore();
    expect(
      store.apply(
        save("shops/slot_machine", { title: "Slots", text: "New text.", conditions: [] }),
        LATER,
      ),
    ).toEqual({ ok: true, op: "save", path: "events/slot_machine" });
    expect(store.get("events/slot_machine")).toMatchObject({ title: "Slots", text: "New text.", conditions: [] });
    expect(store.count()).toBe(4);
  });

  it("creates a save below a link under the target", () => {
    const store = linkedStore();
    expect(store.apply(save("shops/slot_machine/tips", { title: "Tips", text: "Bet small." }), AUTHOR)).toEqual({
      ok: true,
      op: "save",
      path: "events/slot_machine/tips",
    });
    expect(store.get("events/slot_machine/tips")?.title).toBe("Tips");
    expect(store.get("shops/slot_machine/tips")?.path).toBe("events/slot_machine/tips");
    expect(store.list().map((memory) => memory.path)).not.toContain("shops/slot_machine/tips");
  });

  it("checks the resolved path against the limits, after the path as written", () => {
    const store = openStore();
    store.apply(save("a/b/c/d/e/f", { title: "Deep", text: "Deep." }), AUTHOR);
    store.apply(link("x", "a/b/c/d/e/f"), AUTHOR);
    expect(store.apply(save("x/g", { title: "Seventh", text: "Too deep." }), AUTHOR)).toEqual({
      ok: false,
      op: "save",
      path: "x/g",
      error: 'path is 7 segments deep; the limit is 6 (it resolves to "a/b/c/d/e/f/g")',
    });
    expect(store.get("a/b/c/d/e/f/g")).toBeNull();
    expect(store.apply(save("x/g"), AUTHOR)).toMatchObject({ ok: false, op: "save", path: "x/g" });
  });

  it("fails for a link's path with no target, naming the path as written", () => {
    const store = linkedStore();
    expect(store.apply({ op: "edit", path: "shops/missing", old: "a", new: "b" }, AUTHOR)).toEqual({
      ok: false,
      op: "edit",
      path: "shops/missing",
      error: 'no memory at "shops/missing"',
    });
  });
});

describe("links: listing", () => {
  it("lists a link among its parent's children, with the target's title and conditions and the target", () => {
    const store = linkedStore();
    expect(store.apply({ op: "list", path: "shops", pattern: null }, AUTHOR)).toEqual({
      ok: true,
      op: "list",
      path: "shops",
      entries: [
        {
          path: "shops/slot_machine",
          title: "Slot machine",
          conditions: [{ kind: "floor_offered", id: "tavern" }],
          link: "events/slot_machine",
        },
      ],
    });
  });

  it("lists the children of a link's target when the link's path is listed", () => {
    const store = linkedStore();
    expect(store.apply({ op: "list", path: "shops/slot_machine", pattern: null }, AUTHOR)).toEqual({
      ok: true,
      op: "list",
      path: "events/slot_machine",
      entries: [{ path: "events/slot_machine/odds", title: "Odds", conditions: [] }],
    });
  });

  it("matches a pattern against the link's own last segment", () => {
    const store = linkedStore();
    const matched = store.apply({ op: "list", path: "shops", pattern: "slot*" }, AUTHOR);
    expect(matched).toMatchObject({ ok: true, entries: [{ path: "shops/slot_machine" }] });
    expect(store.apply({ op: "list", path: "shops", pattern: "events*" }, AUTHOR)).toMatchObject({ ok: true, entries: [] });
  });

  it("lists top-level links at the top level, and keeps list and count to memories", () => {
    const store = linkedStore();
    store.apply(link("top", "events/slot_machine"), AUTHOR);
    const top = store.apply({ op: "list", path: "", pattern: null }, AUTHOR);
    expect(top).toMatchObject({ ok: true, entries: [{ path: "events" }, { path: "shops" }, { path: "top", link: "events/slot_machine" }] });
    expect(store.count()).toBe(4);
    expect(store.list().map((memory) => memory.path)).toEqual(["events", "events/slot_machine", "events/slot_machine/odds", "shops"]);
  });

  it("lists links in path order, each with its target", () => {
    const store = linkedStore();
    expect(store.links()).toEqual([
      {
        path: "shops/slot_machine",
        target: "events/slot_machine",
        title: "Slot machine",
        conditions: [{ kind: "floor_offered", id: "tavern" }],
        createdAt: FIRST_TIME,
      },
    ]);
  });
});

describe("links: descendants", () => {
  it("gives the memories under a link's target, reached through the link", () => {
    const store = linkedStore();
    expect(store.descendants("shops").map((memory) => memory.path)).toEqual([
      "events/slot_machine",
      "events/slot_machine/odds",
    ]);
  });

  it("gives a target that is already in the subtree once", () => {
    const store = openStore();
    store.apply(save("shops/a", { title: "A", text: "A." }), AUTHOR);
    store.apply(save("events/b", { title: "B", text: "B." }), AUTHOR);
    store.apply(link("shops/b", "shops/a"), AUTHOR);
    store.apply(link("shops/c", "events/b"), AUTHOR);
    store.apply(link("shops/d", "events/b"), AUTHOR);
    expect(store.descendants("shops").map((memory) => memory.path)).toEqual(["events/b", "shops/a"]);
  });

  it("ends a loop of links, and never includes the root it started from", () => {
    const store = openStore();
    store.apply(save("a", { title: "A", text: "A." }), AUTHOR);
    store.apply(link("a/b", "a"), AUTHOR);
    expect(store.descendants("a")).toEqual([]);
    expect(store.descendants("a/b")).toEqual([]);
  });

  it("follows a loop between two notes once each", () => {
    const store = openStore();
    store.apply(save("x", { title: "X", text: "X." }), AUTHOR);
    store.apply(save("y", { title: "Y", text: "Y." }), AUTHOR);
    store.apply(link("x/l", "y"), AUTHOR);
    store.apply(link("y/m", "x"), AUTHOR);
    expect(store.descendants("x").map((memory) => memory.path)).toEqual(["y"]);
  });
});

describe("links: delete", () => {
  it("removes only the link, and the target stays", () => {
    const store = linkedStore();
    expect(store.apply({ op: "delete", path: "shops/slot_machine" }, AUTHOR)).toEqual({
      ok: true,
      op: "delete",
      path: "shops/slot_machine",
    });
    expect(store.links()).toEqual([]);
    expect(store.get("events/slot_machine")?.title).toBe("Slot machine");
    expect(store.apply({ op: "list", path: "shops", pattern: null }, AUTHOR)).toMatchObject({ entries: [] });
  });

  it("removes a link reached through another link's path", () => {
    const store = linkedStore();
    store.apply(link("alt", "shops"), AUTHOR);
    expect(store.apply({ op: "delete", path: "alt/slot_machine" }, AUTHOR)).toEqual({
      ok: true,
      op: "delete",
      path: "shops/slot_machine",
    });
    expect(store.links().map((entry) => entry.path)).toEqual(["alt"]);
    expect(store.get("alt")).toMatchObject({ path: "shops" });
  });

  it("removes the links to a deleted target and names them, sorted", () => {
    const store = linkedStore();
    store.apply(link("shops/another", "events/slot_machine"), AUTHOR);
    store.apply(link("alt", "events/slot_machine"), AUTHOR);
    expect(store.apply({ op: "delete", path: "events/slot_machine" }, AUTHOR)).toEqual({
      ok: false,
      op: "delete",
      path: "events/slot_machine",
      error: '"events/slot_machine" has child memories (events/slot_machine/odds); delete them first',
    });
    store.apply({ op: "delete", path: "events/slot_machine/odds" }, AUTHOR);
    expect(store.apply({ op: "delete", path: "events/slot_machine" }, AUTHOR)).toEqual({
      ok: true,
      op: "delete",
      path: "events/slot_machine",
      unlinked: ["alt", "shops/another", "shops/slot_machine"],
    });
    expect(store.links()).toEqual([]);
  });

  it("leaves out unlinked when no link pointed at the deleted memory", () => {
    const store = openStore();
    store.apply(save("lonely", { title: "Lonely", text: "Alone." }), AUTHOR);
    expect(store.apply({ op: "delete", path: "lonely" }, AUTHOR)).toEqual({ ok: true, op: "delete", path: "lonely" });
  });

  it("refuses a parent whose only child is a link, and names the link", () => {
    const store = openStore();
    store.apply(save("events/slot_machine", { title: "Slot machine", text: "Spin." }), AUTHOR);
    store.apply(link("shops/slot", "events/slot_machine"), AUTHOR);
    expect(store.apply({ op: "delete", path: "shops" }, AUTHOR)).toEqual({
      ok: false,
      op: "delete",
      path: "shops",
      error: '"shops" has child memories (shops/slot); delete them first',
    });
    expect(store.links()).toHaveLength(1);
  });
});

describe("links: refusals", () => {
  it("refuses a path that is already a memory", () => {
    const store = linkedStore();
    expect(store.apply(link("events/slot_machine/odds", "events/slot_machine"), AUTHOR)).toEqual({
      ok: false,
      op: "link",
      path: "events/slot_machine/odds",
      error: '"events/slot_machine/odds" is already a memory',
    });
  });

  it("refuses a path that is already a link, and names its target", () => {
    const store = linkedStore();
    expect(store.apply(link("shops/slot_machine", "events/slot_machine/odds"), AUTHOR)).toEqual({
      ok: false,
      op: "link",
      path: "shops/slot_machine",
      error: '"shops/slot_machine" is already a link to "events/slot_machine"',
    });
  });

  it("refuses a missing target, naming it as written", () => {
    const store = linkedStore();
    expect(store.apply(link("other", "nowhere/at_all"), AUTHOR)).toEqual({
      ok: false,
      op: "link",
      path: "other",
      error: 'no memory at "nowhere/at_all"',
    });
  });

  it("refuses a path that links to itself, even through another link", () => {
    const store = linkedStore();
    store.apply(link("alias", "events/slot_machine"), AUTHOR);
    expect(store.apply(link("events/slot_machine", "alias"), AUTHOR)).toEqual({
      ok: false,
      op: "link",
      path: "events/slot_machine",
      error: '"events/slot_machine" cannot link to itself',
    });
  });

  it("refuses a bad path, and a bad path to the resolved parent", () => {
    const store = linkedStore();
    const refused = store.apply(link("Bad", "events/slot_machine"), AUTHOR);
    expect(refused).toMatchObject({ ok: false, op: "link", path: "Bad" });
    expect(refused).toHaveProperty("error", expect.stringContaining("bad path"));
    expect(store.links()).toHaveLength(1);
  });

  it("links through a link to a link, stored resolved", () => {
    const store = linkedStore();
    expect(store.apply(link("again", "shops/slot_machine"), AUTHOR)).toEqual({
      ok: true,
      op: "link",
      path: "again",
      target: "events/slot_machine",
    });
    expect(store.links().map((entry) => [entry.path, entry.target])).toEqual([
      ["again", "events/slot_machine"],
      ["shops/slot_machine", "events/slot_machine"],
    ]);
  });

  it("creates the missing parents of a new link, top-down, and reports them", () => {
    const store = linkedStore();
    expect(store.apply(link("deep/er/x", "events/slot_machine"), AUTHOR)).toEqual({
      ok: true,
      op: "link",
      path: "deep/er/x",
      target: "events/slot_machine",
      created: ["deep", "deep/er"],
    });
    expect(store.get("deep/er")).toMatchObject({ path: "deep/er", text: "", conditions: [] });
  });

  it("allows a link to an ancestor of its own path", () => {
    const store = openStore();
    store.apply(save("a/b", { title: "B", text: "B." }), AUTHOR);
    expect(store.apply(link("a/b/up", "a"), AUTHOR)).toEqual({ ok: true, op: "link", path: "a/b/up", target: "a" });
    // The link under a/b leads to a, which is not the root, so a is found.
    expect(store.descendants("a/b").map((memory) => memory.path)).toEqual(["a"]);
  });
});

describe("links: clear and the version 1 database", () => {
  it("clears the links with the memories and counts only the memories", () => {
    const store = linkedStore();
    expect(store.clear()).toBe(4);
    expect(store.links()).toEqual([]);
    expect(store.count()).toBe(0);
  });

  it("opens a version 1 file with its notes intact and takes links after the upgrade", () => {
    const dir = mkdtempSync(join(tmpdir(), "dndg-memory-v1-"));
    const file = join(dir, "memory.sqlite");
    try {
      const old = openDatabase(file, MEMORY_MIGRATIONS.slice(0, 1));
      old
        .prepare(
          "INSERT INTO memories (path, title, text, conditions, created_at, updated_at, author_run_id, author_model) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run("events", "Events", "Old text.", "[]", FIRST_TIME, FIRST_TIME, "run-0", "old/model");
      old.close();
      const store = MemoryStore.open(file, { maxTextChars: 200, now: () => SECOND_TIME });
      try {
        expect(store.get("events")).toMatchObject({ title: "Events", text: "Old text.", authorModel: "old/model" });
        expect(store.apply(link("shops", "events"), AUTHOR)).toEqual({ ok: true, op: "link", path: "shops", target: "events" });
        expect(store.links().map((entry) => entry.path)).toEqual(["shops"]);
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

