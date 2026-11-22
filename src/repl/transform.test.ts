import { describe, expect, it } from "vitest";
import { transformScript, type TransformResult } from "./transform.js";

// Runs a body in this realm. Strict mode comes from the body's own "use strict" directive, so the globals it creates
// are the ones the tests read back. Names are prefixed to keep them apart.
function evaluate(body: string): Promise<unknown> {
  return globalThis.eval(body) as Promise<unknown>;
}

function globalValue(name: string): unknown {
  return Reflect.get(globalThis, name);
}

function expectOk(result: TransformResult): string {
  if (!result.ok) {
    throw new Error(JSON.stringify(result.diagnostics));
  }
  return result.body;
}

async function run(code: string, reserved: ReadonlySet<string> = new Set()): Promise<void> {
  await evaluate(expectOk(transformScript(code, reserved)));
}

describe("transformScript", () => {
  it("wraps the body in strict mode and an async function that is called at once", () => {
    const body = expectOk(transformScript("const a = 1;", new Set()));
    expect(body.startsWith('"use strict";')).toBe(true);
    expect(body.trimEnd().endsWith("})()")).toBe(true);
  });

  it("turns const, let and var with values into globalThis properties", async () => {
    await run("const t_a = 1; let t_b = 'two'; var t_c = [3];");
    expect(globalValue("t_a")).toBe(1);
    expect(globalValue("t_b")).toBe("two");
    expect(globalValue("t_c")).toEqual([3]);
  });

  it("gives declarations without a value the value undefined", async () => {
    await run("let t_d; const t_e = undefined; var t_f;");
    expect("t_d" in globalThis).toBe(true);
    expect(globalValue("t_d")).toBeUndefined();
    expect("t_f" in globalThis).toBe(true);
  });

  it("keeps the value of an earlier run for var without a value", async () => {
    await run("var t_keep = 5;");
    await run("var t_keep;");
    expect(globalValue("t_keep")).toBe(5);
  });

  it("destructures object and array patterns, with nesting, defaults and rest", async () => {
    await run(`
      const { t_p, t_q: [t_r, , t_s = 9], ...t_others } = { t_p: 1, t_q: [2, 3], x: 4, y: 5 };
      const [t_head, ...t_tail] = [7, 8, 9];
      const { t_deep: { t_inner = "dflt" } = {} } = {};
      let { t_left = 10 } = {};
    `);
    expect(globalValue("t_p")).toBe(1);
    expect(globalValue("t_r")).toBe(2);
    expect(globalValue("t_s")).toBe(9);
    expect(globalValue("t_others")).toEqual({ x: 4, y: 5 });
    expect(globalValue("t_head")).toBe(7);
    expect(globalValue("t_tail")).toEqual([8, 9]);
    expect(globalValue("t_inner")).toBe("dflt");
    expect(globalValue("t_left")).toBe(10);
  });

  it("evaluates the initializer of a destructuring declaration once", async () => {
    await run(`
      globalThis.t_calls = 0;
      const { t_x1, t_y1 } = (globalThis.t_calls += 1, { t_x1: 1, t_y1: 2 });
    `);
    expect(globalValue("t_calls")).toBe(1);
    expect(globalValue("t_y1")).toBe(2);
  });

  it("hoists function declarations, so a call before the definition works", async () => {
    await run(`
      const t_called = t_triple(2);
      function t_triple(n) { return n * 3; }
      async function t_later() { return 4; }
      function* t_gen() { yield 5; }
      const t_genValue = t_gen().next().value;
    `);
    expect(globalValue("t_called")).toBe(6);
    expect(globalValue("t_genValue")).toBe(5);
    expect(typeof globalValue("t_later")).toBe("function");
  });

  it("turns a top-level class into a globalThis property in place", async () => {
    await run("class T_Box { constructor(v) { this.v = v; } } const t_box = new T_Box(4);");
    expect(typeof globalValue("T_Box")).toBe("function");
    expect(globalValue("t_box")).toMatchObject({ v: 4 });
  });

  it("runs top-level await", async () => {
    await run("const t_awaited = await Promise.resolve(42);");
    expect(globalValue("t_awaited")).toBe(42);
  });

  it("leaves nested declarations alone", async () => {
    await run(`
      function t_outer() { const t_nested = 1; var t_v = 2; return t_nested + t_v; }
      { const t_blockOnly = 1; }
      for (let t_i = 0; t_i < 2; t_i += 1) { const t_loop = t_i; }
      const t_r = t_outer();
    `);
    expect(globalValue("t_r")).toBe(3);
    expect("t_nested" in globalThis).toBe(false);
    expect("t_blockOnly" in globalThis).toBe(false);
    expect("t_loop" in globalThis).toBe(false);
  });

  it("accepts TypeScript syntax and does not type check", async () => {
    await run("const t_typed: number = 'not checked' as unknown as number;");
    expect(globalValue("t_typed")).toBe("not checked");
  });

  it("reports import and export with their lines", () => {
    const result = transformScript("import fs from 'node:fs';\nexport const x = 1;", new Set());
    expect(result).toEqual({
      ok: false,
      diagnostics: [
        { line: 1, column: 1, message: "import and export are not available" },
        { line: 2, column: 1, message: "import and export are not available" },
      ],
    });
  });

  it("reports a top-level declaration that reuses a game global", () => {
    const result = transformScript("const hand = 1;\nfunction draw() {}", new Set(["hand", "draw"]));
    expect(result).toEqual({
      ok: false,
      diagnostics: [
        { line: 1, column: 7, message: "hand is a game global" },
        { line: 2, column: 10, message: "draw is a game global" },
      ],
    });
  });

  it("allows a reserved name as a nested declaration", () => {
    expect(transformScript("function f() { const hand = 1; return hand; }", new Set(["hand"])).ok).toBe(true);
  });

  it("reports declarations of built-in globals", () => {
    const result = transformScript("let undefined = 1;", new Set());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.diagnostics[0]?.message).toBe("undefined is a built-in global");
    }
  });

  it("reports a syntax error with its line and column", () => {
    const result = transformScript("const a = 1;\nconst b = ;", new Set());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.diagnostics[0]).toMatchObject({ line: 2, column: 11 });
    }
  });

  it("reports 'using' declarations", () => {
    const result = transformScript("using t_handle = null;", new Set());
    expect(result).toMatchObject({ ok: false, diagnostics: [{ message: "using declarations are not available" }] });
  });
});
