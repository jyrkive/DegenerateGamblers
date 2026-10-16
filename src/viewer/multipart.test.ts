import { describe, expect, it } from "vitest";
import { MultipartFrameParser, STREAM_BOUNDARY } from "./multipart.js";

const encoder = new TextEncoder();

function bytes(text: string): Uint8Array {
  return encoder.encode(text);
}

function join(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

// The bytes of one part as the server writes it.
function streamPart(png: Uint8Array, header = `Content-Type: image/png\r\nContent-Length: ${String(png.length)}`): Uint8Array {
  return join(bytes(`--${STREAM_BOUNDARY}\r\n${header}\r\n\r\n`), png, bytes("\r\n"));
}

function pngBody(text: string): Uint8Array {
  return bytes(`PNG:${text}`);
}

function parseAll(chunks: Uint8Array[]): Uint8Array[] {
  const parser = new MultipartFrameParser(STREAM_BOUNDARY);
  return chunks.flatMap((chunk) => parser.push(chunk));
}

function expectFrames(actual: Uint8Array[], expected: Uint8Array[]): void {
  expect(actual.map((frame) => Array.from(frame))).toEqual(expected.map((frame) => Array.from(frame)));
}

describe("MultipartFrameParser", () => {
  it("returns the body of one part", () => {
    expectFrames(parseAll([streamPart(pngBody("one"))]), [pngBody("one")]);
  });

  it("returns every part in a chunk, in order", () => {
    const stream = join(streamPart(pngBody("one")), streamPart(pngBody("two")), streamPart(pngBody("three")));
    expectFrames(parseAll([stream]), [pngBody("one"), pngBody("two"), pngBody("three")]);
  });

  it("returns the same frames for every split point of a two-part stream", () => {
    const stream = join(streamPart(pngBody("first frame")), streamPart(pngBody("second")));
    for (let split = 0; split <= stream.length; split++) {
      const parser = new MultipartFrameParser(STREAM_BOUNDARY);
      const frames = [...parser.push(stream.slice(0, split)), ...parser.push(stream.slice(split))];
      expect(frames.map((frame) => Array.from(frame)), `split at ${String(split)}`).toEqual([
        Array.from(pngBody("first frame")),
        Array.from(pngBody("second")),
      ]);
    }
  });

  it("returns the frames when the stream arrives one byte at a time", () => {
    const stream = join(streamPart(pngBody("one")), streamPart(pngBody("two")));
    const chunks = Array.from(stream, (byte) => Uint8Array.of(byte));
    expectFrames(parseAll(chunks), [pngBody("one"), pngBody("two")]);
  });

  it("skips garbage before a boundary", () => {
    const stream = join(bytes("garbage\r\n\r\nmore garbage"), streamPart(pngBody("after")));
    expectFrames(parseAll([stream]), [pngBody("after")]);
  });

  it("skips a part without a Content-Length, then reads the next part", () => {
    const withoutLength = join(bytes(`--${STREAM_BOUNDARY}\r\nContent-Type: image/png\r\n\r\n`), pngBody("lost"), bytes("\r\n"));
    const stream = join(withoutLength, streamPart(pngBody("kept")));
    expectFrames(parseAll([stream]), [pngBody("kept")]);
  });

  it("skips a part whose Content-Length is not a number", () => {
    const bad = streamPart(pngBody("lost"), "Content-Type: image/png\r\nContent-Length: twelve");
    expectFrames(parseAll([join(bad, streamPart(pngBody("kept")))]), [pngBody("kept")]);
  });

  it("reads the Content-Length header whatever the case of its name", () => {
    const lower = pngBody("lower");
    expectFrames(parseAll([streamPart(lower, `content-length: ${String(lower.length)}`)]), [lower]);
  });

  it("keeps a boundary text that appears inside the PNG bytes", () => {
    const tricky = bytes(`x--${STREAM_BOUNDARY}y\r\n\r\nz`);
    expectFrames(parseAll([join(streamPart(tricky), streamPart(pngBody("next")))]), [tricky, pngBody("next")]);
  });

  it("finds the next part after a header block that never ends", () => {
    const endless = join(bytes(`--${STREAM_BOUNDARY}\r\n`), new Uint8Array(5000).fill(0x78));
    expectFrames(parseAll([join(endless, streamPart(pngBody("after")))]), [pngBody("after")]);
  });

  it("returns nothing while a part is incomplete", () => {
    const parser = new MultipartFrameParser(STREAM_BOUNDARY);
    expect(parser.push(streamPart(pngBody("unfinished")).slice(0, -4))).toEqual([]);
    expectFrames(parser.push(streamPart(pngBody("unfinished")).slice(-4)), [pngBody("unfinished")]);
  });
});
