import type { LogEntry } from "../protocol/index.js";
import type { OutputEntry } from "../repl/output.js";
import type { EnvChanges, ScriptOutcome } from "../repl/session.js";
import type { KillReason } from "../repl/sandbox.js";
import type { ActLogEntry, CodeFinishedEvent, ScriptEntryView } from "../viewer/events.js";
import { renderLogEntry } from "./prompt.js";

// The game log of an act in the form the viewer shows it. The agent's act result and a script's act entries use it alike.
export function actLogEntries(log: readonly LogEntry[]): ActLogEntry[] {
  return log.map((entry) => ({ kind: entry.kind, text: renderLogEntry(entry) }));
}

// One output entry of a script as the viewer shows it: an act or a pick with its log, or a text row.
export function scriptEntryView(entry: OutputEntry): ScriptEntryView {
  switch (entry.kind) {
    case "act":
      return { kind: "act", seq: entry.seq, actionId: entry.actionId, label: entry.label, entries: actLogEntries(entry.log) };
    case "pick":
      return { kind: "pick", seq: entry.seq, index: entry.index, label: entry.label, entries: actLogEntries(entry.log) };
    case "console":
    case "speak":
    case "memory":
    case "env":
    case "notice":
      return { kind: "text", style: entry.kind, text: entry.text };
    case "error":
      return {
        kind: "text",
        style: "error",
        text: [`${entry.name}: ${entry.message}`, ...entry.stack.map((line) => `  ${line}`)].join("\n"),
      };
    case "compile_error":
      return {
        kind: "text",
        style: "error",
        text: `compile_error ${String(entry.line)}:${String(entry.column)}: ${entry.message}`,
      };
  }
}

// What a call's end carries: its outcome, output and entries, and its timings and env changes. A script's result and a
// record of a call that did not run both have it.
export interface FinishedCall {
  readonly outcome: ScriptOutcome | "not_run";
  readonly output: string;
  readonly entries: readonly OutputEntry[];
  readonly cpuMs: number;
  readonly wallMs: number;
  readonly killReason: KillReason | null;
  readonly env: EnvChanges;
}

// The code_finished event of a call that ended at decision seq.
export function codeFinishedEvent(seq: number, callId: string, call: FinishedCall): CodeFinishedEvent {
  return {
    type: "code_finished",
    seq,
    callId,
    outcome: call.outcome,
    output: call.output,
    entries: call.entries.map(scriptEntryView),
    cpuMs: call.cpuMs,
    wallMs: call.wallMs,
    killReason: call.killReason,
    env: {
      saved: call.env.saved.map((item) => ({ name: item.name, kind: item.kind })),
      forgot: [...call.env.forgot],
      notSaved: call.env.notSaved.map((item) => ({ name: item.name, reason: item.reason })),
    },
  };
}
