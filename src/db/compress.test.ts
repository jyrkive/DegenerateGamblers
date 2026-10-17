import { describe, expect, it } from "vitest";
import { compressText, decompressJson, decompressText, stringifyJson } from "./compress.js";

describe("compress", () => {
  it("round-trips text, including non-ASCII, and compresses it", () => {
    const text = "Ünïcödé ✓ ".repeat(200);
    const blob = compressText(text);
    expect(decompressText(blob)).toBe(text);
    expect(blob.length).toBeLessThan(Buffer.byteLength(text, "utf8"));
  });

  it("stores undefined as null", () => {
    expect(stringifyJson(undefined)).toBe("null");
    expect(decompressJson(compressText(stringifyJson(undefined)))).toBeNull();
  });

  it("round-trips JSON values", () => {
    const value = { a: [1, "two", null], b: { c: true } };
    expect(decompressJson(compressText(stringifyJson(value)))).toEqual(value);
  });
});
