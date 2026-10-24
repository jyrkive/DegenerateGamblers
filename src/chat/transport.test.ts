import { describe, expect, it } from "vitest";
import { ndjsonLines, parseRetryAfter } from "./transport.js";

describe("parseRetryAfter", () => {
  it("reads seconds and HTTP dates, and ignores absent or unusable values", () => {
    expect(parseRetryAfter("3")).toBe(3000);
    expect(parseRetryAfter("0")).toBe(0);
    expect(parseRetryAfter("Wed, 21 Oct 2015 07:28:00 GMT", Date.parse("Wed, 21 Oct 2015 07:27:00 GMT"))).toBe(60_000);
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter("  ")).toBeUndefined();
    expect(parseRetryAfter("soon, maybe")).toBeUndefined();
  });
});

// A newline-delimited body whose bytes arrive in pieces of chunkSize bytes, so a piece can split a line or a character.
function ndjsonBody(text: string, chunkSize = Number.MAX_SAFE_INTEGER): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(offset, offset + chunkSize));
      offset += chunkSize;
    },
  });
}

async function linesOf(body: ReadableStream<Uint8Array> | null): Promise<string[]> {
  const lines: string[] = [];
  for await (const line of ndjsonLines(body)) {
    lines.push(line);
  }
  return lines;
}

describe("ndjsonLines", () => {
  it("yields each line whole when the bytes are split at any point, a multibyte character included", async () => {
    const text = '{"message":{"content":"a\u{1F642}b"}}\n{"message":{"content":"c"}}\n';
    for (const chunkSize of [1, 2, 3, 7, 64]) {
      expect(await linesOf(ndjsonBody(text, chunkSize))).toEqual([
        '{"message":{"content":"a\u{1F642}b"}}',
        '{"message":{"content":"c"}}',
      ]);
    }
  });

  it("drops a trailing carriage return and skips blank and whitespace-only lines", async () => {
    expect(await linesOf(ndjsonBody("first\r\n\r\n   \n\t\nsecond\n"))).toEqual(["first", "second"]);
  });

  it("yields an unterminated last line when the body ends", async () => {
    expect(await linesOf(ndjsonBody("a\nb"))).toEqual(["a", "b"]);
    expect(await linesOf(ndjsonBody("only"))).toEqual(["only"]);
  });

  it("yields nothing for a null body", async () => {
    expect(await linesOf(null)).toEqual([]);
  });
});
