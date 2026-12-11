import ts from "typescript";
import type { EnvEntry } from "../repl/env-store.js";
import { declaredNames } from "../repl/transform.js";

// A stored function or class that a script uses, with its source text as the environment store keeps it.
export interface StoredFunction {
  readonly name: string;
  readonly source: string;
}

const FILE_NAME = "stored.ts";

// The stored functions and classes a script uses, for the director's read_reasoning: the stored entries whose names the
// script's code refers to, then the ones those functions' sources refer to, and so on, each once, in order of first reach
// (breadth first). A name the script declares at its own top level is left out, since the script's code shows it. Data
// entries and broken entries are not functions.
export function functionsUsed(code: string, stored: readonly EnvEntry[]): StoredFunction[] {
  const callable = new Map<string, EnvEntry>();
  for (const entry of stored) {
    if (!entry.broken && (entry.kind === "function" || entry.kind === "class")) {
      callable.set(entry.name, entry);
    }
  }
  // Names already reached, or declared by the script. Each stored function is taken once, so a cycle ends.
  const reached = declaredNames(code);
  const queue = referencedNames(code);
  const used: StoredFunction[] = [];
  // for...of over an array sees the names pushed while it runs, which makes this the breadth-first walk.
  for (const name of queue) {
    const entry = callable.get(name);
    if (entry === undefined || reached.has(name)) {
      continue;
    }
    reached.add(name);
    used.push({ name, source: entry.source });
    queue.push(...referencedNames(`(${entry.source})`));
  }
  return used;
}

// The names a piece of code refers to, in order of first appearance, each once. Strings and comments do not count.
function referencedNames(code: string): string[] {
  const source = ts.createSourceFile(FILE_NAME, code, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && isReference(node)) {
      names.add(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...names];
}

// Whether an identifier refers to a name rather than naming a property: a member's name, an object key, a method or an
// accessor's name, or the source name of a destructuring element are not references. `globalThis.X` refers to X.
function isReference(identifier: ts.Identifier): boolean {
  const parent = identifier.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === identifier) {
    return ts.isIdentifier(parent.expression) && parent.expression.text === "globalThis";
  }
  if (ts.isBindingElement(parent)) {
    return parent.propertyName !== identifier;
  }
  if (
    (ts.isPropertyAssignment(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent)) &&
    parent.name === identifier
  ) {
    return false;
  }
  return true;
}
