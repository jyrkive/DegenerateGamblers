import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ViewerEvent } from "./events.js";

const EVENT_TYPES: ReadonlySet<string> = new Set([
  "run_started",
  "observation",
  "request_started",
  "reply",
  "answer",
  "act_result",
  "summary",
  "notice",
  "run_finished",
]);

export interface RunEventLog {
  events: ViewerEvent[];
  // Lines that were not a known event: a partly written last line after a crash, or a file edited by hand.
  skipped: number;
}

// Reads events.jsonl from a run folder, one event per line. Unknown or malformed lines are counted and skipped.
export async function readRunEvents(runDir: string): Promise<RunEventLog> {
  const text = await readFile(join(runDir, "events.jsonl"), "utf8");
  const events: ViewerEvent[] = [];
  let skipped = 0;
  for (const line of text.split("\n")) {
    if (line.trim() === "") {
      continue;
    }
    const event = parseEventLine(line);
    if (event === null) {
      skipped += 1;
    } else {
      events.push(event);
    }
  }
  return { events, skipped };
}

// One line as an event, or null when it is not JSON with a known type and a time.
export function parseEventLine(line: string): ViewerEvent | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || !("type" in value) || !("t" in value)) {
    return null;
  }
  if (typeof value.type !== "string" || !EVENT_TYPES.has(value.type) || typeof value.t !== "number") {
    return null;
  }
  return value as ViewerEvent;
}
