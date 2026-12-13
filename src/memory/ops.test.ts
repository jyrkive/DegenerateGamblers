import { describe, expect, it } from "vitest";
import { parseMemoryOps } from "./ops.js";

describe("parseMemoryOps", () => {
  it("gives no ops for a missing or null list", () => {
    expect(parseMemoryOps(undefined)).toEqual([]);
    expect(parseMemoryOps(null)).toEqual([]);
    expect(parseMemoryOps([])).toEqual([]);
  });

  it("rejects a list that is not an array, as one error with no op", () => {
    expect(parseMemoryOps("save")).toEqual([{ ok: false, op: "", path: "", error: '"memory" must be a list of ops' }]);
  });

  it("parses each op kind, ignoring unknown keys", () => {
    expect(
      parseMemoryOps([
        { op: "save", path: "a", title: "A", text: "t", conditions: [{ kind: "always", id: null }], extra: 1 },
        { op: "edit", path: "a", old: "t", new: "u" },
        { op: "delete", path: "a/b" },
        { op: "load", path: "a" },
      ]),
    ).toEqual([
      {
        ok: true,
        op: { op: "save", path: "a", title: "A", text: "t", conditions: [{ kind: "always", id: null }] },
      },
      { ok: true, op: { op: "edit", path: "a", old: "t", new: "u" } },
      { ok: true, op: { op: "delete", path: "a/b" } },
      { ok: true, op: { op: "load", path: "a" } },
    ]);
  });

  it("parses a list op: the top level is the empty path, and the pattern is null or a non-empty string", () => {
    expect(
      parseMemoryOps([
        { op: "list", path: "", pattern: null },
        { op: "list", path: "cards" },
        { op: "list", path: "cards", pattern: "*knife*" },
      ]),
    ).toEqual([
      { ok: true, op: { op: "list", path: "", pattern: null } },
      { ok: true, op: { op: "list", path: "cards", pattern: null } },
      { ok: true, op: { op: "list", path: "cards", pattern: "*knife*" } },
    ]);
  });

  it("rejects a list op with a pattern that is not a non-empty string, and an empty path for any other op", () => {
    expect(
      parseMemoryOps([
        { op: "list", path: "cards", pattern: 3 },
        { op: "list", path: "cards", pattern: "" },
        { op: "delete", path: "" },
      ]),
    ).toEqual([
      {
        ok: false,
        op: "list",
        path: "cards",
        error: 'list needs "pattern" to be a non-empty string, or null for all children',
      },
      {
        ok: false,
        op: "list",
        path: "cards",
        error: 'list needs "pattern" to be a non-empty string, or null for all children',
      },
      { ok: false, op: "delete", path: "", error: "delete needs a path" },
    ]);
  });

  it("parses a conditions op, with a missing or null list as empty and an integer id kept as a string", () => {
    expect(
      parseMemoryOps([
        { op: "conditions", path: "a", add: [{ kind: "charm_owned", id: 7 }, { kind: "always" }], remove: [] },
        { op: "conditions", path: "a", add: null, remove: [{ kind: "card_owned", id: "166" }] },
        { op: "conditions", path: "a", remove: [{ kind: "foe_playing", id: "tavern" }] },
      ]),
    ).toEqual([
      {
        ok: true,
        op: {
          op: "conditions",
          path: "a",
          add: [
            { kind: "charm_owned", id: "7" },
            { kind: "always", id: null },
          ],
          remove: [],
        },
      },
      { ok: true, op: { op: "conditions", path: "a", add: [], remove: [{ kind: "card_owned", id: "166" }] } },
      { ok: true, op: { op: "conditions", path: "a", add: [], remove: [{ kind: "foe_playing", id: "tavern" }] } },
    ]);
  });

  it("rejects a conditions op with neither list holding a condition, or with a list of the wrong shape", () => {
    expect(
      parseMemoryOps([
        { op: "conditions", path: "a" },
        { op: "conditions", path: "a", add: [], remove: null },
        { op: "conditions", path: "a", add: "card_offered", remove: [] },
        { op: "conditions", path: "a", add: [{ id: "166" }], remove: [] },
        { op: "conditions", path: "a", add: [], remove: [{ kind: "card_owned", id: 1.5 }] },
      ]),
    ).toEqual([
      {
        ok: false,
        op: "conditions",
        path: "a",
        error: 'conditions needs at least one condition in "add" or "remove"',
      },
      {
        ok: false,
        op: "conditions",
        path: "a",
        error: 'conditions needs at least one condition in "add" or "remove"',
      },
      {
        ok: false,
        op: "conditions",
        path: "a",
        error: 'conditions needs "add" and "remove" to be lists of {kind, id}, or null',
      },
      {
        ok: false,
        op: "conditions",
        path: "a",
        error: 'conditions needs "add" and "remove" to be lists of {kind, id}, or null',
      },
      {
        ok: false,
        op: "conditions",
        path: "a",
        error: 'conditions needs "add" and "remove" to be lists of {kind, id}, or null',
      },
    ]);
  });

  it("keeps a charm id written as an integer as a string", () => {
    const [entry] = parseMemoryOps([
      {
        op: "save",
        path: "a",
        title: "A",
        text: "t",
        conditions: [
          { kind: "charm_owned", id: 7 },
          { kind: "foe_playing", id: "tavern" },
          { kind: "always" },
        ],
      },
    ]);
    expect(entry).toEqual({
      ok: true,
      op: {
        op: "save",
        path: "a",
        title: "A",
        text: "t",
        conditions: [
          { kind: "charm_owned", id: "7" },
          { kind: "foe_playing", id: "tavern" },
          { kind: "always", id: null },
        ],
      },
    });
  });

  it("turns each malformed op into its own error entry, and keeps the rest", () => {
    const parsed = parseMemoryOps([
      "not an object",
      { op: "rename", path: "a" },
      { op: "load" },
      { op: "save", path: "a", title: 3, text: "t", conditions: [] },
      { op: "save", path: "a", title: "A", text: "t" },
      { op: "save", path: "a", title: "A", text: "t", conditions: [{ kind: "card_owned", id: 1.5 }] },
      { op: "edit", path: "a", old: "t" },
      { op: "load", path: "ok" },
    ]);
    expect(parsed).toEqual([
      { ok: false, op: "", path: "", error: "a memory op must be an object" },
      {
        ok: false,
        op: "rename",
        path: "a",
        error: 'unknown op "rename"; use save, edit, conditions, delete, load, list or link',
      },
      { ok: false, op: "load", path: "", error: "load needs a path" },
      { ok: false, op: "save", path: "a", error: "save needs a title string" },
      {
        ok: false,
        op: "save",
        path: "a",
        error: "save needs a conditions list of {kind, id}; use [] for a memory loaded by hand",
      },
      {
        ok: false,
        op: "save",
        path: "a",
        error: "save needs a conditions list of {kind, id}; use [] for a memory loaded by hand",
      },
      { ok: false, op: "edit", path: "a", error: 'edit needs "old" and "new" strings' },
      { ok: true, op: { op: "load", path: "ok" } },
    ]);
  });

  it("parses a link with its path and target, and refuses one without a target", () => {
    expect(parseMemoryOps([{ op: "link", path: "shops/a", target: "events/a" }])).toEqual([
      { ok: true, op: { op: "link", path: "shops/a", target: "events/a" } },
    ]);
    expect(parseMemoryOps([{ op: "link", path: "shops/a" }, { op: "link", path: "shops/a", target: "" }])).toEqual([
      { ok: false, op: "link", path: "shops/a", error: "link needs a target path" },
      { ok: false, op: "link", path: "shops/a", error: "link needs a target path" },
    ]);
    expect(parseMemoryOps([{ op: "link", target: "events/a" }])).toEqual([
      { ok: false, op: "link", path: "", error: "link needs a path" },
    ]);
  });
});
