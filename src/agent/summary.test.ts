import { describe, expect, it } from "vitest";
import { parseSummaryReply } from "./summary.js";

const DELETE_X = '```memory\n[{"op":"delete","path":"x"}]\n```';

describe("parseSummaryReply", () => {
  it("parses the memory block, strips it from the summary, and keeps the text around it", () => {
    const parsed = parseSummaryReply(`Notes first.\r\n${DELETE_X}\r\nThe summary.\r\n`, true);
    expect(parsed).toEqual({
      text: "Notes first.\r\n\r\nThe summary.",
      memory: [{ ok: true, op: { op: "delete", path: "x" } }],
    });
  });

  it("returns the trimmed reply and no ops when there is no block", () => {
    expect(parseSummaryReply("  The summary.\n", true)).toEqual({ text: "The summary.", memory: [] });
  });

  it("checks the block's ops as an answer's ops are, so a bad op is an error entry", () => {
    const parsed = parseSummaryReply('```memory\n[{"op":"nope","path":"x"}]\n```\nS', true);
    expect(parsed.text).toBe("S");
    expect(parsed.memory).toEqual([
      { ok: false, op: "nope", path: "x", error: 'unknown op "nope"; use save, edit, conditions, delete, load or list' },
    ]);
  });

  it("treats a malformed block as one error entry and still strips it", () => {
    const parsed = parseSummaryReply('```memory\n[{"op":\n```\nThe summary.', true);
    expect(parsed.text).toBe("The summary.");
    expect(parsed.memory).toHaveLength(1);
    expect(parsed.memory[0]).toMatchObject({ ok: false, op: "", path: "" });
    expect(parsed.memory[0]?.ok === false ? parsed.memory[0].error : "").toMatch(/^memory block: not valid JSON: \S/);
  });

  it("treats a block that is not a list as one error entry", () => {
    const parsed = parseSummaryReply('```memory\n{"op":"delete","path":"x"}\n```\nS', true);
    expect(parsed).toEqual({
      text: "S",
      memory: [{ ok: false, op: "", path: "", error: "memory block: it must be a JSON list of ops" }],
    });
  });

  it("parses a conditions op in the block as an answer's op is parsed", () => {
    const parsed = parseSummaryReply(
      '```memory\n[{"op":"conditions","path":"x","add":[{"kind":"card_offered","id":"166"}],"remove":null}]\n```\nS',
      true,
    );
    expect(parsed).toEqual({
      text: "S",
      memory: [{ ok: true, op: { op: "conditions", path: "x", add: [{ kind: "card_offered", id: "166" }], remove: [] } }],
    });
  });

  it("runs a block with no closing fence to the end of the reply", () => {
    const parsed = parseSummaryReply('Before.\n```memory\n[{"op":"delete","path":"x"}]', true);
    expect(parsed.text).toBe("Before.");
    expect(parsed.memory).toEqual([{ ok: true, op: { op: "delete", path: "x" } }]);
  });

  it("parses only the first block and leaves any later one in the summary", () => {
    const parsed = parseSummaryReply(`${DELETE_X}\nFirst.\n${DELETE_X}\nSecond.`, true);
    expect(parsed.memory).toEqual([{ ok: true, op: { op: "delete", path: "x" } }]);
    expect(parsed.text).toBe(`First.\n${DELETE_X}\nSecond.`);
  });

  it("gives an empty summary when the block is all there is", () => {
    expect(parseSummaryReply(`${DELETE_X}\n`, true)).toEqual({
      text: "",
      memory: [{ ok: true, op: { op: "delete", path: "x" } }],
    });
  });

  it("does not take a fence that only starts with the word memory", () => {
    expect(parseSummaryReply("```memories\n[]\n```\nS", true)).toEqual({ text: "```memories\n[]\n```\nS", memory: [] });
  });

  it("leaves the block in the summary, unparsed, when memory is off", () => {
    expect(parseSummaryReply(`${DELETE_X}\nS`, false)).toEqual({ text: `${DELETE_X}\nS`, memory: [] });
  });
});
