export interface SplitResult {
  lines: string[];
  rest: string;
}

export function splitNdjson(buffer: string): SplitResult {
  const parts = buffer.split("\n");
  const rest = parts.pop() ?? "";
  const lines = parts
    .map((line) => line.replace(/\r$/, ""))
    .filter((line) => line.length > 0);
  return { lines, rest };
}
