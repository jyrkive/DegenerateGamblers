import type { LogStore } from "../logs/store.js";
import type { ViewerEvent } from "./events.js";

const EVENT_TYPES: ReadonlySet<string> = new Set([
  "run_started",
  "observation",
  "request_started",
  "reply",
  "answer",
  "act_result",
  "summary",
  "direction",
  "direction_waiting",
  "notice",
  "memory",
  "setup",
  "code_started",
  "code_finished",
  "speech",
  "run_finished",
]);

export interface RunEventLog {
  events: ViewerEvent[];
  // Stored rows that were not a known event: a damaged row, or one written by hand.
  skipped: number;
}

// Reads a run's events from the log database, in order. Rows that are not known events are counted and skipped.
export function readRunEvents(store: LogStore, runId: string): RunEventLog {
  const events: ViewerEvent[] = [];
  let skipped = 0;
  for (const line of store.readEventLines(runId)) {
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
