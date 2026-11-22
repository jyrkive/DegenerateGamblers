import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { makeObservation } from "../agent/test-support.js";
import { guestFunctionNames } from "./actions.js";
import { OTHER_GLOBALS, STATE_GLOBALS } from "./names.js";
import { ReplSession } from "./session.js";
import { FakeHost, memoryEnvStore, TEST_LIMITS } from "./test-support.js";

// The model-facing declarations. They are read as text, so the reference is checked against the sandbox it describes.
const REFERENCE = readFileSync(new URL("../../prompts/repl-api.md", import.meta.url), "utf8");

function fence(): string {
  const match = /```ts\r?\n([\s\S]*?)```/.exec(REFERENCE);
  if (match?.[1] === undefined) {
    throw new Error("the API reference has no ts fence");
  }
  return match[1];
}

// The names a declaration in the reference introduces: variables, functions and classes.
function declaredNames(code: string): Set<string> {
  const source = ts.createSourceFile("repl-api.ts", code, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const names = new Set<string>();
  for (const statement of source.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) {
          names.add(declaration.name.text);
        }
      }
    } else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name !== undefined) {
      names.add(statement.name.text);
    }
  }
  return names;
}

describe("the API reference", () => {
  it("parses as TypeScript", () => {
    const result = ts.transpileModule(fence(), { reportDiagnostics: true, compilerOptions: { target: ts.ScriptTarget.ES2022 } });
    const messages = (result.diagnostics ?? []).map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
    expect(messages).toEqual([]);
  });

  it("declares every state global, every API global and every action function", () => {
    const declared = declaredNames(fence());
    const required = [...STATE_GLOBALS, ...OTHER_GLOBALS, ...guestFunctionNames()];
    expect(required.filter(name => !declared.has(name))).toEqual([]);
  });

  it("names only globals the live sandbox defines", async () => {
    const names = [...declaredNames(fence())];
    const store = memoryEnvStore();
    const session = new ReplSession(new FakeHost(makeObservation(1, ["hit"])), TEST_LIMITS, { store, runId: "test-run" });
    try {
      // Wrapped in an arrow so its variables are not left behind as stored globals.
      const result = await session.runScript(
        "(() => { const missing = []; for (const name of " + JSON.stringify(names) + ") { if (typeof globalThis[name] === 'undefined') missing.push(name); } console.log('missing ' + JSON.stringify(missing)); })();",
      );
      expect(result.output).toBe("missing []");
    } finally {
      await session.dispose();
      store.close();
    }
  });
});
