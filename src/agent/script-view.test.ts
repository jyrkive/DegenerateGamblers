import { describe, expect, it } from "vitest";
import type { LogEntry } from "../protocol/index.js";
import type { OutputEntry } from "../repl/output.js";
import { renderLogEntry } from "./prompt.js";
import { actLogEntries, codeFinishedEvent, scriptEntryView } from "./script-view.js";

const NOTE: LogEntry = { kind: "note", text: "A note." };

describe("scriptEntryView", () => {
  it("gives an act its seq, action, label and game log", () => {
    const entry: OutputEntry = { kind: "act", seq: 4, actionId: "hit", label: "Hit", log: [NOTE] };
    expect(scriptEntryView(entry)).toEqual({
      kind: "act",
      seq: 4,
      actionId: "hit",
      label: "Hit",
      entries: [{ kind: "note", text: renderLogEntry(NOTE) }],
    });
  });

  it("gives a pick its seq, index, label and game log", () => {
    const entry: OutputEntry = { kind: "pick", seq: 5, index: 1, label: "Keep B", log: [] };
    expect(scriptEntryView(entry)).toEqual({ kind: "pick", seq: 5, index: 1, label: "Keep B", entries: [] });
  });

  it("gives console, memory, env and notice entries as text rows in their own style", () => {
    expect(scriptEntryView({ kind: "console", text: "hello" })).toEqual({ kind: "text", style: "console", text: "hello" });
    expect(scriptEntryView({ kind: "memory", text: "memory: saved foes/bard" })).toEqual({
      kind: "text",
      style: "memory",
      text: "memory: saved foes/bard",
    });
    expect(scriptEntryView({ kind: "env", text: "env: saved f (function)" })).toEqual({
      kind: "text",
      style: "env",
      text: "env: saved f (function)",
    });
    expect(scriptEntryView({ kind: "notice", text: "run over: won" })).toEqual({ kind: "text", style: "notice", text: "run over: won" });
    expect(scriptEntryView({ kind: "speak", text: "speak (weary): hi" })).toEqual({ kind: "text", style: "speak", text: "speak (weary): hi" });
  });

  it("gives an error its name, message and guest stack lines as one error row", () => {
    const entry: OutputEntry = { kind: "error", name: "ActionUnavailable", message: "not offered now", stack: ["at foo (1:2)", "at bar (3:4)"] };
    expect(scriptEntryView(entry)).toEqual({
      kind: "text",
      style: "error",
      text: "ActionUnavailable: not offered now\n  at foo (1:2)\n  at bar (3:4)",
    });
  });

  it("gives a compile error its position as one error row", () => {
    const entry: OutputEntry = { kind: "compile_error", line: 3, column: 7, message: "import is not allowed" };
    expect(scriptEntryView(entry)).toEqual({ kind: "text", style: "error", text: "compile_error 3:7: import is not allowed" });
  });
});

describe("actLogEntries", () => {
  it("gives each log entry its kind and the text the agent is shown", () => {
    expect(actLogEntries([NOTE])).toEqual([{ kind: "note", text: renderLogEntry(NOTE) }]);
  });
});

describe("codeFinishedEvent", () => {
  it("carries the end of a call as plain JSON, with its entries and env changes converted", () => {
    const event = codeFinishedEvent(7, "call-9", {
      outcome: "killed",
      output: "script killed: CPU limit 2000 ms; its changes were lost",
      entries: [{ kind: "notice", text: "script killed: CPU limit 2000 ms; its changes were lost" }],
      cpuMs: 2001,
      wallMs: 2100,
      killReason: "cpu",
      env: {
        saved: [{ name: "f", kind: "function" }],
        forgot: ["g"],
        notSaved: [{ name: "h", reason: "too big" }],
      },
    });
    expect(event).toEqual({
      type: "code_finished",
      seq: 7,
      callId: "call-9",
      outcome: "killed",
      output: "script killed: CPU limit 2000 ms; its changes were lost",
      entries: [{ kind: "text", style: "notice", text: "script killed: CPU limit 2000 ms; its changes were lost" }],
      cpuMs: 2001,
      wallMs: 2100,
      killReason: "cpu",
      env: {
        saved: [{ name: "f", kind: "function" }],
        forgot: ["g"],
        notSaved: [{ name: "h", reason: "too big" }],
      },
    });
  });
});
