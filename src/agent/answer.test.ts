import { describe, expect, it } from "vitest";
import type { ToolCall } from "../chat/types.js";
import { parseAnswer, parseToolAnswer } from "./answer.js";
import { CHOOSE_ACTION } from "./tool.js";

const IDS = ["a", "b"];
const SHAPE_ERROR = 'the answer must be {"actionId": string, "memory"?: [ops]} with no other keys.';

function call(actionId: unknown, name = CHOOSE_ACTION, id = "call-1"): ToolCall {
  return { id, name, arguments: JSON.stringify({ actionId }) };
}

describe("parseAnswer", () => {
  it("accepts a plain JSON object with an offered id, and no memory ops", () => {
    expect(parseAnswer('{"actionId":"b"}', IDS)).toEqual({ ok: true, actionId: "b", memory: [] });
  });

  it("skips a code fence and prose around the object", () => {
    const content = 'I pick this one.\n```json\n{"actionId": "a"}\n```\nGood luck.';
    expect(parseAnswer(content, IDS)).toEqual({ ok: true, actionId: "a", memory: [] });
  });

  it("handles braces and escaped quotes inside string values", () => {
    const content = 'Thinking {not json} then {"actionId":"a"}';
    expect(parseAnswer(content, IDS)).toEqual({ ok: true, actionId: "a", memory: [] });
    expect(parseAnswer('{"note":"a } brace \\" quote","actionId":"a"}', IDS)).toEqual({
      ok: false,
      error: SHAPE_ERROR,
    });
  });

  it("rejects an extra key, including the old notes key", () => {
    expect(parseAnswer('{"actionId":"a","notes":null}', IDS)).toEqual({
      ok: false,
      error: SHAPE_ERROR,
    });
  });

  it("rejects an id that is not offered", () => {
    expect(parseAnswer('{"actionId":"zzz"}', IDS)).toEqual({
      ok: false,
      error: 'actionId "zzz" is not offered.',
    });
  });

  it("rejects an answer with no JSON object", () => {
    expect(parseAnswer("I choose a", IDS)).toEqual({ ok: false, error: "the answer contained no JSON object." });
  });

  it("rejects an empty or null answer", () => {
    expect(parseAnswer(null, IDS)).toEqual({ ok: false, error: "the answer was empty." });
    expect(parseAnswer("  \n", IDS)).toEqual({ ok: false, error: "the answer was empty." });
  });

  it("rejects a JSON array", () => {
    expect(parseAnswer('["a"]', IDS)).toEqual({ ok: false, error: "the answer contained no JSON object." });
  });

  it("reads the memory list, and keeps a malformed op as its own error entry", () => {
    const content = '{"actionId":"a","memory":[{"op":"load","path":"x/y"},{"op":"nope","path":"z"}]}';
    expect(parseAnswer(content, IDS)).toEqual({
      ok: true,
      actionId: "a",
      memory: [
        { ok: true, op: { op: "load", path: "x/y" } },
        { ok: false, op: "nope", path: "z", error: 'unknown op "nope"; use save, edit, conditions, delete or load' },
      ],
    });
  });

  it("takes a null memory as no ops", () => {
    expect(parseAnswer('{"actionId":"a","memory":null}', IDS)).toEqual({ ok: true, actionId: "a", memory: [] });
  });

  it("keeps the action when the memory is not a list, as one error entry", () => {
    expect(parseAnswer('{"actionId":"a","memory":"save"}', IDS)).toEqual({
      ok: true,
      actionId: "a",
      memory: [{ ok: false, op: "", path: "", error: '"memory" must be a list of ops' }],
    });
  });
});

describe("parseToolAnswer", () => {
  it("accepts exactly one choose_action call whose arguments name an offered id", () => {
    const parsed = parseToolAnswer([call("b")], IDS);
    expect(parsed).toEqual({ ok: true, call: call("b"), actionId: "b", memory: [] });
  });

  it("parses the memory ops of the call as a JSON answer does", () => {
    const content = JSON.stringify({
      actionId: "a",
      memory: [{ op: "load", path: "x/y" }, { op: "nope", path: "z" }],
    });
    const parsed = parseToolAnswer([{ id: "c", name: CHOOSE_ACTION, arguments: content }], IDS);
    expect(parsed).toEqual({
      ok: true,
      call: { id: "c", name: CHOOSE_ACTION, arguments: content },
      actionId: "a",
      memory: [
        { ok: true, op: { op: "load", path: "x/y" } },
        { ok: false, op: "nope", path: "z", error: 'unknown op "nope"; use save, edit, conditions, delete or load' },
      ],
    });
  });

  it("rejects a reply with no call", () => {
    expect(parseToolAnswer([], IDS)).toEqual({ ok: false, error: "the answer contained no tool call." });
  });

  it("rejects more than one call, naming the count", () => {
    expect(parseToolAnswer([call("a"), call("b")], IDS)).toEqual({
      ok: false,
      error: "the answer contained 2 tool calls; call choose_action exactly once.",
    });
  });

  it("rejects a call to another tool, naming it", () => {
    expect(parseToolAnswer([call("a", "pick_card")], IDS)).toEqual({
      ok: false,
      error: 'the answer called "pick_card"; call choose_action.',
    });
  });

  it("rejects arguments that are not valid JSON", () => {
    expect(parseToolAnswer([{ id: "c", name: CHOOSE_ACTION, arguments: "not json" }], IDS)).toEqual({
      ok: false,
      error: "the choose_action arguments were not valid JSON.",
    });
  });

  it("rejects arguments that are JSON but not an object", () => {
    for (const args of ["42", '"a"', "[]", "null"]) {
      expect(parseToolAnswer([{ id: "c", name: CHOOSE_ACTION, arguments: args }], IDS)).toEqual({
        ok: false,
        error: "the choose_action arguments were not a JSON object.",
      });
    }
  });

  it("passes the JSON answer checks through unchanged", () => {
    expect(parseToolAnswer([call("zzz")], IDS)).toEqual({ ok: false, error: 'actionId "zzz" is not offered.' });
    expect(
      parseToolAnswer([{ id: "c", name: CHOOSE_ACTION, arguments: '{"actionId":"a","notes":1}' }], IDS),
    ).toEqual({ ok: false, error: SHAPE_ERROR });
  });
});
