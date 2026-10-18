import { describe, expect, it } from "vitest";
import { isJsonCode, tokenizeJson, type JsonToken } from "./json-highlight.js";

// The non-space tokens of a text, as [kind, text] pairs, to keep the expectations short.
function significant(text: string): [string, string][] {
  return tokenizeJson(text)
    .filter((token) => token.kind !== "space")
    .map((token): [string, string] => [token.kind, token.text]);
}

// Every token list must join back to the input exactly. The highlighter depends on this for the page's text.
function expectRoundTrip(text: string): JsonToken[] {
  const tokens = tokenizeJson(text);
  expect(tokens.map((token) => token.text).join("")).toBe(text);
  return tokens;
}

// A small seeded generator (mulberry32), so the random cases are the same on every run.
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

describe("tokenizeJson", () => {
  it("splits valid JSON into keys, strings, numbers, literals and punctuation", () => {
    expect(significant('{"name": "x", "n": -1.5e3, "ok": true, "none": null, "list": [1, 2]}')).toEqual([
      ["punct", "{"],
      ["key", '"name"'],
      ["punct", ":"],
      ["string", '"x"'],
      ["punct", ","],
      ["key", '"n"'],
      ["punct", ":"],
      ["number", "-1.5e3"],
      ["punct", ","],
      ["key", '"ok"'],
      ["punct", ":"],
      ["literal", "true"],
      ["punct", ","],
      ["key", '"none"'],
      ["punct", ":"],
      ["literal", "null"],
      ["punct", ","],
      ["key", '"list"'],
      ["punct", ":"],
      ["punct", "["],
      ["number", "1"],
      ["punct", ","],
      ["number", "2"],
      ["punct", "]"],
      ["punct", "}"],
    ]);
  });

  it("tells a key from a string value with the same text", () => {
    expect(significant('{"a": "a"}')).toEqual([
      ["punct", "{"],
      ["key", '"a"'],
      ["punct", ":"],
      ["string", '"a"'],
      ["punct", "}"],
    ]);
  });

  it("keeps a key followed by a colon on another line a key", () => {
    expect(significant('{"a"\n  : 1}')).toEqual([
      ["punct", "{"],
      ["key", '"a"'],
      ["punct", ":"],
      ["number", "1"],
      ["punct", "}"],
    ]);
  });

  it("does not treat an array of strings as keys", () => {
    expect(significant('["a", "b"]')).toEqual([
      ["punct", "["],
      ["string", '"a"'],
      ["punct", ","],
      ["string", '"b"'],
      ["punct", "]"],
    ]);
  });

  it("joins a text cut off in the middle of a string, and keeps the string a string", () => {
    const tokens = expectRoundTrip('{"name": "val');
    expect(tokens.at(-1)).toEqual({ kind: "string", text: '"val' });
    expect(significant('{"na')).toEqual([
      ["punct", "{"],
      ["string", '"na'],
    ]);
  });

  it("ends an unterminated string at the line break", () => {
    expect(significant('"abc\n1')).toEqual([
      ["string", '"abc'],
      ["number", "1"],
    ]);
  });

  it("reads a number cut off in the middle as the part that arrived", () => {
    expect(significant('{"n": 12')).toEqual([
      ["punct", "{"],
      ["key", '"n"'],
      ["punct", ":"],
      ["number", "12"],
    ]);
    expectRoundTrip('{"n": -');
    expectRoundTrip('{"n": 1.');
    expectRoundTrip('{"n": 1e');
  });

  it("reads // and /* */ comments as other text", () => {
    const text = '{\n// note\n"a": 1 /* block */}';
    expect(significant(text)).toEqual([
      ["punct", "{"],
      ["other", "// note"],
      ["key", '"a"'],
      ["punct", ":"],
      ["number", "1"],
      ["other", "/* block */"],
      ["punct", "}"],
    ]);
  });

  it("runs an unclosed block comment to the end of the text", () => {
    expect(significant("1 /* open")).toEqual([
      ["number", "1"],
      ["other", "/* open"],
    ]);
  });

  it("keeps trailing commas and ellipses as tokens of their own", () => {
    const text = "[\n  1,\n  2,\n  ...\n]";
    expectRoundTrip(text);
    expect(significant(text)).toEqual([
      ["punct", "["],
      ["number", "1"],
      ["punct", ","],
      ["number", "2"],
      ["punct", ","],
      ["other", "..."],
      ["punct", "]"],
    ]);
  });

  it("merges a run of unknown text into one token", () => {
    expect(significant("@@@ trueish")).toEqual([["other", "@@@"], ["other", "trueish"]]);
  });

  it("handles escaped quotes inside strings and keys", () => {
    expect(significant('{"a\\"b": "c\\\\"}')).toEqual([
      ["punct", "{"],
      ["key", '"a\\"b"'],
      ["punct", ":"],
      ["string", '"c\\\\"'],
      ["punct", "}"],
    ]);
  });

  it("keeps the text of a string with unicode whole", () => {
    expect(significant('{"é": "🙂 漢"}')).toEqual([
      ["punct", "{"],
      ["key", '"é"'],
      ["punct", ":"],
      ["string", '"🙂 漢"'],
      ["punct", "}"],
    ]);
  });

  it("returns no tokens for an empty text", () => {
    expect(tokenizeJson("")).toEqual([]);
  });

  it("joins back to the input for valid, truncated and commented JSON", () => {
    const samples = [
      '{"a": [1, 2.5, -3e-2, true, false, null], "b": {"c": "d\\n"}}',
      '{"a": "cut mid',
      '{"a": 12',
      '[{"id": 1}, {"id": ',
      '{\n  // comment\n  "x": /* inline */ 1,\n}',
      '{"a": 1} trailing words',
      "",
      " \t\r\n ",
    ];
    for (const sample of samples) {
      expectRoundTrip(sample);
    }
  });

  it("joins back to the input for random garbage, including unicode", () => {
    const random = seeded(7_001);
    const alphabet = '{}[],:"\\/*-+.0123456789eEtruefalsnul \n\t\r abcXYZ_$é漢🙂\u0000�';
    for (let i = 0; i < 300; i += 1) {
      const length = Math.floor(random() * 120);
      let text = "";
      for (let j = 0; j < length; j += 1) {
        text += alphabet.charAt(Math.floor(random() * alphabet.length));
      }
      expectRoundTrip(text);
    }
  });
});

describe("isJsonCode", () => {
  it("is true for the JSON language names, whatever the text", () => {
    for (const lang of ["json", "JSON", "jsonc", "json5", "jsonl", "ndjson"]) {
      expect(isJsonCode(lang, "not json at all")).toBe(true);
    }
  });

  it("is true for a block with no language that opens with a brace or a bracket", () => {
    expect(isJsonCode(null, '  {"a": 1}')).toBe(true);
    expect(isJsonCode(null, "[1]")).toBe(true);
    expect(isJsonCode("", "{}")).toBe(true);
  });

  it("is false for a block with no language that does not open with a brace or a bracket", () => {
    expect(isJsonCode(null, "hello")).toBe(false);
    expect(isJsonCode("", "")).toBe(false);
  });

  it("is false for other languages, even when the text looks like JSON", () => {
    expect(isJsonCode("python", "{}")).toBe(false);
    expect(isJsonCode("js", "[1]")).toBe(false);
  });
});
