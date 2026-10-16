import { describe, expect, it } from "vitest";
import { parseAnswer } from "./answer.js";

const IDS = ["a", "b"];

describe("parseAnswer", () => {
  it("accepts a plain JSON object with an offered id", () => {
    expect(parseAnswer('{"actionId":"b"}', IDS)).toEqual({ ok: true, actionId: "b" });
  });

  it("skips a code fence and prose around the object", () => {
    const content = 'I pick this one.\n```json\n{"actionId": "a"}\n```\nGood luck.';
    expect(parseAnswer(content, IDS)).toEqual({ ok: true, actionId: "a" });
  });

  it("handles braces and escaped quotes inside string values", () => {
    const content = 'Thinking {not json} then {"actionId":"a"}';
    expect(parseAnswer(content, IDS)).toEqual({ ok: true, actionId: "a" });
    expect(parseAnswer('{"note":"a } brace \\" quote","actionId":"a"}', IDS)).toEqual({
      ok: false,
      error: 'the answer must be {"actionId": string} with no other keys.',
    });
  });

  it("rejects an extra key, including the old notes key", () => {
    expect(parseAnswer('{"actionId":"a","notes":null}', IDS)).toEqual({
      ok: false,
      error: 'the answer must be {"actionId": string} with no other keys.',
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
});
