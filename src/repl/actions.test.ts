import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { OTHER_GLOBALS, STATE_GLOBALS } from "./names.js";
import {
  ACTION_FAMILIES,
  ActionUnavailable,
  familyOf,
  guestFunctionNames,
  resolveActionId,
} from "./actions.js";

const HANDLERS_DIR = fileURLToPath(new URL("../../bridge/handlers/", import.meta.url));

const RESERVED_WORDS = new Set([
  "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do", "else",
  "enum", "export", "extends", "false", "finally", "for", "function", "if", "implements", "import", "in", "instanceof",
  "interface", "let", "new", "null", "package", "private", "protected", "public", "return", "static", "super", "switch",
  "this", "throw", "true", "try", "typeof", "var", "void", "while", "with", "yield",
]);

// The action-id families the bridge's handlers emit: the literal ids in `"id": "family"` (or `"family:"`), and the
// string constants that `"id": NAME` uses (`const NAME := "family:"`).
export function emittedFamilies(sources: readonly string[]): Set<string> {
  const found = new Set<string>();
  const constants = new Map<string, string>();
  for (const source of sources) {
    for (const match of source.matchAll(/const\s+([A-Z][A-Z0-9_]*)\s*:?=\s*"([a-z][a-z0-9_]*)/g)) {
      const [, name, family] = match;
      if (name !== undefined && family !== undefined) {
        constants.set(name, family);
      }
    }
  }
  for (const source of sources) {
    for (const match of source.matchAll(/"id":\s*"([a-z][a-z0-9_]*)/g)) {
      if (match[1] !== undefined) {
        found.add(match[1]);
      }
    }
    for (const match of source.matchAll(/"id":\s*([A-Z][A-Z0-9_]*)\b/g)) {
      const family = match[1] === undefined ? undefined : constants.get(match[1]);
      if (family !== undefined) {
        found.add(family);
      }
    }
  }
  return found;
}

async function handlerSources(): Promise<string[]> {
  const files = (await readdir(HANDLERS_DIR, { recursive: true })).filter(file => file.endsWith(".gd"));
  return Promise.all(files.map(file => readFile(join(HANDLERS_DIR, file), "utf8")));
}

describe("the action table", () => {
  it("has one row per family", () => {
    const families = ACTION_FAMILIES.map(row => row.family);
    expect(new Set(families).size).toBe(families.length);
  });

  it("gives every global function a unique name", () => {
    const names = guestFunctionNames();
    expect(new Set(names).size).toBe(names.length);
    expect(names).toContain("continue_run");
    expect(names).toContain("switch_pick");
    expect(names).toContain("choose_package");
    expect(names).toContain("choose_deck");
    expect(names).toContain("rejoice");
    expect(names).not.toContain("play");
    expect(names).not.toContain("activate_relic");
  });

  it("names only identifiers that are not reserved words", () => {
    for (const name of guestFunctionNames()) {
      expect(name).toMatch(/^[a-z][a-z0-9_]*$/);
      expect(RESERVED_WORDS.has(name)).toBe(false);
    }
  });

  it("collides with no state global and no API global", () => {
    const taken = new Set([...STATE_GLOBALS, ...OTHER_GLOBALS]);
    for (const name of guestFunctionNames()) {
      expect(taken.has(name)).toBe(false);
    }
  });

  it("covers every action-id family the bridge emits", async () => {
    const emitted = emittedFamilies(await handlerSources());
    const known = new Set(ACTION_FAMILIES.map(row => row.family));
    expect(emitted.size).toBeGreaterThan(40);
    expect([...emitted].filter(family => !known.has(family))).toEqual([]);
  });

  it("finds every non-synthetic family quoted somewhere in the bridge", async () => {
    const sources = await handlerSources();
    const missing = ACTION_FAMILIES.filter(row => !row.synthetic).filter(row =>
      !sources.some(source => source.includes(`"${row.family}"`) || source.includes(`"${row.family}:`)),
    ).map(row => row.family);
    expect(missing).toEqual([]);
  });
});

describe("resolveActionId", () => {
  it("returns the bare id for a family with no argument", () => {
    expect(resolveActionId("hit")).toBe("hit");
    expect(resolveActionId("continue")).toBe("continue");
    expect(resolveActionId("switch")).toBe("switch");
  });

  it("takes an optional index for buy and flip", () => {
    expect(resolveActionId("buy")).toBe("buy");
    expect(resolveActionId("buy", 2)).toBe("buy:2");
    expect(resolveActionId("flip", 0)).toBe("flip:0");
  });

  it("adds the base to a position", () => {
    expect(resolveActionId("ask", 1)).toBe("ask:1");
    expect(resolveActionId("event", 0)).toBe("event:1");
    expect(resolveActionId("event", 2)).toBe("event:3");
    expect(resolveActionId("play_hand", 0)).toBe("play_hand:0");
    expect(resolveActionId("activate_play", 3)).toBe("activate_play:3");
  });

  it("passes a value as the id has it", () => {
    expect(resolveActionId("select", "hearts")).toBe("select:hearts");
    expect(resolveActionId("experiment", 3)).toBe("experiment:3");
    expect(resolveActionId("deck", "ND")).toBe("deck:ND");
  });

  it("throws for an argument the family does not take, or one it needs and does not get", () => {
    expect(() => resolveActionId("hit", 0)).toThrow(TypeError);
    expect(() => resolveActionId("ask")).toThrow(TypeError);
    expect(() => resolveActionId("select")).toThrow(TypeError);
  });

  it("throws for a position that is not a whole number of 0 or more", () => {
    expect(() => resolveActionId("ask", -1)).toThrow(RangeError);
    expect(() => resolveActionId("ask", 1.5)).toThrow(RangeError);
    expect(() => resolveActionId("ask", "1")).toThrow(RangeError);
    expect(() => resolveActionId("select", "")).toThrow(RangeError);
  });

  it("throws for an unknown family", () => {
    expect(() => resolveActionId("nope")).toThrow(RangeError);
  });
});

describe("resolveActionId with optionActions", () => {
  it("resolves a position to the id the handler gave for that option", () => {
    expect(resolveActionId("reward", 1, [null, "reward:2", "reward:3"])).toBe("reward:2");
    expect(resolveActionId("package", 0, ["package:1"])).toBe("package:1");
    expect(resolveActionId("ask", 2, ["ask:0", null, "ask:4"])).toBe("ask:4");
    expect(resolveActionId("buy", 1, [null, "buy:2"])).toBe("buy:2");
  });

  it("adds no base to an event's or an experiment's id, which the handler gave", () => {
    expect(resolveActionId("event", 0, ["event:3"])).toBe("event:3");
    expect(resolveActionId("experiment", 1, ["setup", "experiment:2"])).toBe("experiment:2");
  });

  it("throws ActionUnavailable for an option that no offered action picks", () => {
    expect(() => resolveActionId("reward", 0, [null])).toThrow(ActionUnavailable);
    expect(() => resolveActionId("reward", 0, [null])).toThrow("the option at position 0 cannot be picked now");
    expect(new ActionUnavailable("x").name).toBe("ActionUnavailable");
  });

  it("names the function that picks an option whose entry is another family", () => {
    expect(() => resolveActionId("ask", 0, ["reward:1"])).toThrow(ActionUnavailable);
    expect(() => resolveActionId("ask", 0, ["reward:1"])).toThrow("this option is picked with reward()");
    expect(() => resolveActionId("reward", 0, ["package:1"])).toThrow("this option is picked with choose_package()");
    expect(() => resolveActionId("experiment", 0, ["setup"])).toThrow("this option is picked with setup()");
  });

  it("throws RangeError for a position past the options, or one that is not a whole number", () => {
    expect(() => resolveActionId("reward", 2, ["reward:1"])).toThrow(RangeError);
    expect(() => resolveActionId("reward", 2, ["reward:1"])).toThrow("reward has no option at position 2 (there are 1 options, counted from 0)");
    expect(() => resolveActionId("reward", -1, ["reward:1"])).toThrow(RangeError);
    expect(() => resolveActionId("ask", 1.5, ["ask:0"])).toThrow(RangeError);
  });

  it("keeps the base rule without optionActions", () => {
    expect(resolveActionId("reward", 1)).toBe("reward:1");
    expect(resolveActionId("event", 0)).toBe("event:1");
    expect(resolveActionId("experiment", 3)).toBe("experiment:3");
    expect(resolveActionId("ask", 1, undefined)).toBe("ask:1");
  });

  it("ignores optionActions for a family whose index is not an option, and passes a value as given", () => {
    expect(resolveActionId("play_hand", 0, ["reward:1"])).toBe("play_hand:0");
    expect(resolveActionId("select", "hearts", [null])).toBe("select:hearts");
  });
});

describe("familyOf", () => {
  it("finds the row from the id prefix", () => {
    expect(familyOf("deck:ND")?.fn).toBe("choose_deck");
    expect(familyOf("hit")?.family).toBe("hit");
    expect(familyOf("activate_opponent_play:2")?.mixin).toBe("exploit");
  });

  it("returns undefined for an id the table does not have", () => {
    expect(familyOf("nope:1")).toBeUndefined();
  });
});
