import { describe, expect, it } from "vitest";
import type { EnvEntry, EnvKind } from "../repl/env-store.js";
import { functionsUsed } from "./script-functions.js";

function entry(name: string, source: string, kind: EnvKind = "function", broken = false): EnvEntry {
  return { name, kind, source, broken };
}

describe("functionsUsed", () => {
  it("returns the stored function the script calls, with its source", () => {
    const stored = [entry("BR3_loop", "function BR3_loop(n) { return n * 2; }")];
    expect(functionsUsed("await BR3_loop(50);", stored)).toEqual([
      { name: "BR3_loop", source: "function BR3_loop(n) { return n * 2; }" },
    ]);
  });

  it("follows the functions a used function refers to, breadth first, and keeps each once", () => {
    const stored = [
      entry("BR3_loop", "async function BR3_loop(n) { await BR3_step(n); return BR3_done(); }"),
      entry("BR3_step", "function BR3_step(n) { return BR3_loop(n - 1) + BR3_helper(); }"),
      entry("BR3_done", "function BR3_done() { return 0; }"),
      entry("BR3_helper", "function BR3_helper() { return 1; }"),
    ];
    expect(functionsUsed("await BR3_loop(3);", stored).map((used) => used.name)).toEqual([
      "BR3_loop",
      "BR3_step",
      "BR3_done",
      "BR3_helper",
    ]);
  });

  it("ends a cycle of functions that refer to each other", () => {
    const stored = [
      entry("ping", "function ping(n) { return n ? pong(n - 1) : 0; }"),
      entry("pong", "function pong(n) { return n ? ping(n - 1) : 1; }"),
    ];
    expect(functionsUsed("ping(4);", stored).map((used) => used.name)).toEqual(["ping", "pong"]);
  });

  it("leaves out a name the script declares at its own top level", () => {
    const stored = [entry("helper", "function helper() { return 1; }"), entry("other", "function other() { return 2; }")];
    const code = "const helper = () => 5;\nawait helper();\nawait other();";
    expect(functionsUsed(code, stored).map((used) => used.name)).toEqual(["other"]);
  });

  it("leaves out a stored function the script redeclares, even when a stored function uses it", () => {
    const stored = [entry("BR3_loop", "function BR3_loop() { return BR3_step(); }"), entry("BR3_step", "function BR3_step() { return 1; }")];
    const code = "function BR3_step() { return 2; }\nawait BR3_loop();";
    expect(functionsUsed(code, stored).map((used) => used.name)).toEqual(["BR3_loop"]);
  });

  it("does not count a property name as a reference", () => {
    const stored = [entry("area", "function area() { return 1; }"), entry("size", "function size() { return 2; }")];
    const code = "const box = { area: 3, size(): number { return 4; } };\nconsole.log(box.area, box.size(), other.size);";
    expect(functionsUsed(code, stored)).toEqual([]);
  });

  it("counts a shorthand property and a globalThis member as references", () => {
    const stored = [entry("alpha", "function alpha() { return 1; }"), entry("beta", "function beta() { return 2; }")];
    const code = "const picked = { alpha };\nglobalThis.beta();";
    expect(functionsUsed(code, stored).map((used) => used.name)).toEqual(["alpha", "beta"]);
  });

  it("does not count a name in a string or a comment", () => {
    const stored = [entry("BR3_loop", "function BR3_loop() { return 1; }")];
    expect(functionsUsed("// BR3_loop\nconsole.log('BR3_loop');", stored)).toEqual([]);
  });

  it("ignores data entries and broken entries", () => {
    const stored = [
      entry("BR3_loop", "[1, 2]", "data"),
      entry("BR3_step", "function BR3_step() { return 1; }", "function", true),
      entry("BR3_done", "function BR3_done() { return 0; }"),
    ];
    expect(functionsUsed("await BR3_loop(); await BR3_step(); await BR3_done();", stored).map((used) => used.name)).toEqual([
      "BR3_done",
    ]);
  });

  it("takes a stored class as a function", () => {
    const stored = [entry("Deck", "class Deck { draw() { return 1; } }", "class")];
    expect(functionsUsed("const deck = new Deck();", stored)).toEqual([{ name: "Deck", source: "class Deck { draw() { return 1; } }" }]);
  });

  it("returns nothing for code that uses no stored name, and does not throw on code that does not parse", () => {
    const stored = [entry("BR3_loop", "function BR3_loop() { return 1; }")];
    expect(functionsUsed("await stand();", stored)).toEqual([]);
    expect(() => functionsUsed("await BR3_loop(;", stored)).not.toThrow();
    expect(functionsUsed("await BR3_loop(;", stored).map((used) => used.name)).toEqual(["BR3_loop"]);
  });
});
