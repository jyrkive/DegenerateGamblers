import { readFileSync } from "node:fs";
import ts from "typescript";

// The guest prelude as the isolate runs it: guest/prelude.ts compiled to a script, read and compiled once per process.
// The sourceURL names the prelude's frames in an error stack, so the session can leave them out.
export const PRELUDE_SOURCE_URL = "dnd-prelude.js";

let compiled: string | null = null;

export function loadPrelude(): string {
  if (compiled === null) {
    const source = readFileSync(new URL("./guest/prelude.ts", import.meta.url), "utf8");
    const output = ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText;
    compiled = output + "\n//# sourceURL=" + PRELUDE_SOURCE_URL + "\n";
  }
  return compiled;
}
