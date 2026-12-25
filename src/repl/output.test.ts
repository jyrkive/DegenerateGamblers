import { describe, expect, it } from "vitest";
import { renderLogEntry } from "../agent/prompt.js";
import { renderOutput, type OutputEntry, type OutputLimits } from "./output.js";

const LIMITS: OutputLimits = { maxOutputChars: 12000, maxConsoleEntries: 200 };

describe("renderOutput", () => {
  it("says there is no output for no entries", () => {
    expect(renderOutput([], LIMITS)).toBe("(no output)");
  });

  it("renders an act with its log lines", () => {
    const entry: OutputEntry = {
      kind: "act",
      seq: 4,
      actionId: "hit",
      label: "Hit: draw a card",
      log: [{ kind: "note", text: "A note." }],
    };
    expect(renderOutput([entry], LIMITS)).toBe(`> hit: Hit: draw a card\n  - ${renderLogEntry({ kind: "note", text: "A note." })}`);
  });

  it("renders a picker's pick", () => {
    const entry: OutputEntry = { kind: "pick", seq: 4, index: 2, label: "Keep it", log: [] };
    expect(renderOutput([entry], LIMITS)).toBe("> choose:2 (on_choice): Keep it");
  });

  it("renders console, memory, env and notice entries as their text", () => {
    const entries: OutputEntry[] = [
      { kind: "console", text: "hello" },
      { kind: "memory", text: "memory: saved foes/bard" },
      { kind: "env", text: "env: saved f (function)" },
      { kind: "notice", text: "run over: won" },
    ];
    expect(renderOutput(entries, LIMITS)).toBe("hello\nmemory: saved foes/bard\nenv: saved f (function)\nrun over: won");
  });

  it("renders a speak entry as its text line", () => {
    expect(renderOutput([{ kind: "speak", text: "speak (weary): [sigh] tough break" }], LIMITS)).toBe(
      "speak (weary): [sigh] tough break",
    );
  });

  it("renders an error with its guest stack lines", () => {
    const entry: OutputEntry = { kind: "error", name: "ActionUnavailable", message: "not offered now", stack: ["at foo (1:2)"] };
    expect(renderOutput([entry], LIMITS)).toBe("ActionUnavailable: not offered now\n  at foo (1:2)");
  });

  it("renders a compile error with its position", () => {
    const entry: OutputEntry = { kind: "compile_error", line: 3, column: 7, message: "import is not allowed" };
    expect(renderOutput([entry], LIMITS)).toBe("compile_error 3:7: import is not allowed");
  });

  it("keeps the first console entries and counts the rest once", () => {
    const entries: OutputEntry[] = ["a", "b", "c", "d"].map(text => ({ kind: "console", text }));
    expect(renderOutput(entries, { maxOutputChars: 12000, maxConsoleEntries: 2 })).toBe("a\nb\n(2 more console entries not shown)");
  });

  it("caps the whole text, keeping its head and tail around a marker", () => {
    const text = "0123456789".repeat(20);
    const out = renderOutput([{ kind: "console", text }], { maxOutputChars: 80, maxConsoleEntries: 200 });
    expect(out.length).toBeLessThanOrEqual(80);
    expect(out.startsWith("01234567")).toBe(true);
    expect(out.endsWith("89")).toBe(true);
    expect(out).toContain("characters cut");
  });

  it("leaves a text within the cap alone", () => {
    expect(renderOutput([{ kind: "console", text: "short" }], { maxOutputChars: 5, maxConsoleEntries: 1 })).toBe("short");
  });
});
