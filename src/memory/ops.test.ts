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
      { ok: false, op: "rename", path: "a", error: 'unknown op "rename"; use save, edit, delete or load' },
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
});
