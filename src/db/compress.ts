import { zstdCompressSync, zstdDecompressSync } from "node:zlib";

// Payloads are stored as zstd-compressed UTF-8 text (zlib.zstdCompressSync, Node 22.15 and later).

export function compressText(text: string): Buffer {
  return zstdCompressSync(Buffer.from(text, "utf8"));
}

export function decompressText(blob: Uint8Array): string {
  return zstdDecompressSync(blob).toString("utf8");
}

// JSON text of a value. undefined has no JSON form, so it is stored as null.
export function stringifyJson(value: unknown): string {
  return value === undefined ? "null" : JSON.stringify(value);
}

export function decompressJson(blob: Uint8Array): unknown {
  return JSON.parse(decompressText(blob)) as unknown;
}
