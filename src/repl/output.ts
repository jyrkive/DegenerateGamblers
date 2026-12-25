import { renderLogEntry } from "../agent/prompt.js";
import type { LogEntry } from "../protocol/index.js";

// One thing a script produced, in the order it happened. The tool result of a script is these, rendered.
// An act or a pick carries the seq of the decision it was performed on.
export type OutputEntry =
  | { kind: "act"; seq: number; actionId: string; label: string; log: readonly LogEntry[] }
  | { kind: "pick"; seq: number; index: number; label: string; log: readonly LogEntry[] }
  | { kind: "console"; text: string }
  | { kind: "speak"; text: string }
  | { kind: "memory"; text: string }
  | { kind: "env"; text: string }
  | { kind: "error"; name: string; message: string; stack: readonly string[] }
  | { kind: "notice"; text: string }
  | { kind: "compile_error"; line: number; column: number; message: string };

export interface OutputLimits {
  readonly maxOutputChars: number;
  readonly maxConsoleEntries: number;
}

const EMPTY_OUTPUT = "(no output)";

// The script's output as text. Console entries past maxConsoleEntries are dropped, with one count line where the first
// of them was. The whole text is capped at maxOutputChars, keeping its head and its tail around a marker.
export function renderOutput(entries: readonly OutputEntry[], limits: OutputLimits): string {
  const lines: string[] = [];
  const consoleTotal = entries.filter(entry => entry.kind === "console").length;
  let consoleSeen = 0;
  let countNoted = false;
  for (const entry of entries) {
    if (entry.kind === "console") {
      consoleSeen += 1;
      if (consoleSeen > limits.maxConsoleEntries) {
        if (!countNoted) {
          lines.push(`(${String(consoleTotal - limits.maxConsoleEntries)} more console entries not shown)`);
          countNoted = true;
        }
        continue;
      }
    }
    lines.push(...renderEntry(entry));
  }
  if (lines.length === 0) {
    return EMPTY_OUTPUT;
  }
  return capText(lines.join("\n"), limits.maxOutputChars);
}

function renderEntry(entry: OutputEntry): string[] {
  switch (entry.kind) {
    case "act":
      return [`> ${entry.actionId}: ${entry.label}`, ...entry.log.map(line => `  - ${renderLogEntry(line)}`)];
    case "pick":
      return [`> choose:${String(entry.index)} (on_choice): ${entry.label}`, ...entry.log.map(line => `  - ${renderLogEntry(line)}`)];
    case "console":
    case "speak":
    case "memory":
    case "env":
    case "notice":
      return [entry.text];
    case "error":
      return [`${entry.name}: ${entry.message}`, ...entry.stack.map(line => `  ${line}`)];
    case "compile_error":
      return [`compile_error ${String(entry.line)}:${String(entry.column)}: ${entry.message}`];
  }
}

// Keeps the head and the tail of a text longer than max. The marker says how many characters were cut, and its own
// length counts against max, so the cut is settled by repeating until the marker stops changing.
function capText(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  let marker = cutMarker(0);
  for (let pass = 0; pass < 4; pass += 1) {
    marker = cutMarker(text.length - Math.max(0, max - marker.length));
  }
  const budget = Math.max(0, max - marker.length);
  const head = Math.floor(budget / 2);
  const tail = budget - head;
  return text.slice(0, head) + marker + text.slice(text.length - tail);
}

function cutMarker(cut: number): string {
  return `\n[... ${String(cut)} characters cut ...]\n`;
}
