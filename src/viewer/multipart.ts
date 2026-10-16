// The parts of the live frame stream (/stream, multipart/x-mixed-replace). Pure: no DOM and no Node API, so the page and
// the tests share it. The server writes each part as "--<boundary>", the headers (Content-Length among them), a blank
// line, the PNG bytes and a CRLF.

export const STREAM_BOUNDARY = "dndgframe";

// A header block longer than this with no blank line is not a part header; the parser looks for the next boundary.
const MAX_HEADER_BYTES = 4096;
// A part declaring more than this is garbage, not a frame.
const MAX_BODY_BYTES = 32 * 1024 * 1024;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const BLANK_LINE = encoder.encode("\r\n\r\n");

type State = "seek" | "head" | "body";

// Splits a byte stream into PNG bodies. Chunks may split the stream anywhere. Bytes before a boundary are skipped, and so
// is any part whose headers have no usable Content-Length.
export class MultipartFrameParser {
  private readonly marker: Uint8Array;
  private buffer: Uint8Array = new Uint8Array(0);
  private state: State = "seek";
  private bodyLength = 0;

  constructor(boundary: string) {
    this.marker = encoder.encode(`--${boundary}`);
  }

  // The PNG bodies this chunk completes, in stream order.
  push(bytes: Uint8Array): Uint8Array[] {
    this.buffer = concatBytes(this.buffer, bytes);
    const frames: Uint8Array[] = [];
    while (this.advance(frames)) {
      // Each step consumes bytes or reports that it needs more.
    }
    return frames;
  }

  private advance(frames: Uint8Array[]): boolean {
    switch (this.state) {
      case "seek":
        return this.seekBoundary();
      case "head":
        return this.readHead();
      case "body":
        return this.readBody(frames);
    }
  }

  // Drops everything up to the next boundary. Keeps a tail that could be the start of a boundary split across chunks.
  private seekBoundary(): boolean {
    const at = indexOf(this.buffer, this.marker, 0);
    if (at === -1) {
      this.buffer = this.buffer.slice(Math.max(0, this.buffer.length - (this.marker.length - 1)));
      return false;
    }
    this.buffer = this.buffer.slice(at + this.marker.length);
    this.state = "head";
    return true;
  }

  private readHead(): boolean {
    const end = indexOf(this.buffer, BLANK_LINE, 0);
    if (end === -1) {
      if (this.buffer.length > MAX_HEADER_BYTES) {
        this.state = "seek";
        return true;
      }
      return false;
    }
    const length = contentLength(decoder.decode(this.buffer.subarray(0, end)));
    this.buffer = this.buffer.slice(end + BLANK_LINE.length);
    if (length === null || length > MAX_BODY_BYTES) {
      this.state = "seek";
      return true;
    }
    this.bodyLength = length;
    this.state = "body";
    return true;
  }

  private readBody(frames: Uint8Array[]): boolean {
    if (this.buffer.length < this.bodyLength) {
      return false;
    }
    frames.push(this.buffer.slice(0, this.bodyLength));
    this.buffer = this.buffer.slice(this.bodyLength);
    this.state = "seek";
    return true;
  }
}

// The value of the Content-Length header, or null when there is none or it is not a plain number. The name is matched
// without regard to case.
function contentLength(head: string): number | null {
  for (const line of head.split("\r\n")) {
    const colon = line.indexOf(":");
    if (colon === -1 || line.slice(0, colon).trim().toLowerCase() !== "content-length") {
      continue;
    }
    const value = line.slice(colon + 1).trim();
    return /^\d+$/.test(value) ? Number(value) : null;
  }
  return null;
}

function indexOf(haystack: Uint8Array, needle: Uint8Array, from: number): number {
  const last = haystack.length - needle.length;
  for (let i = from; i <= last; i++) {
    let matched = true;
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      return i;
    }
  }
  return -1;
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) {
    return b.slice();
  }
  const joined = new Uint8Array(a.length + b.length);
  joined.set(a, 0);
  joined.set(b, a.length);
  return joined;
}
