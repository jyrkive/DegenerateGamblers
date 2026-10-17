import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { LogStore } from "./store.js";

// Writes one run's stored parts to a folder, in the layout of the files the runs wrote before the database: config.json,
// turns.jsonl, events.jsonl, records.jsonl, summary.json and debug.json. A part the run does not have is not written.
// The game frames are not copied; they stay in the run's frames folder. Returns the names of the files written.
export async function exportRun(store: LogStore, runId: string, folder: string): Promise<string[]> {
  const run = store.readRun(runId);
  if (run === null) {
    throw new Error(`no run ${runId} in the log database`);
  }
  const parts: [string, string | null][] = [
    ["config.json", run.config === null ? null : pretty(run.config)],
    ["turns.jsonl", lines(store.readTurnLines(runId))],
    ["events.jsonl", lines(store.readEventLines(runId))],
    ["records.jsonl", lines(store.readRecordLines(runId))],
    ["summary.json", run.summary === null ? null : pretty(run.summary)],
    ["debug.json", run.debug === null ? null : pretty(run.debug)],
  ];
  const present = parts.filter((part): part is [string, string] => part[1] !== null);
  await mkdir(folder, { recursive: true });
  await Promise.all(present.map(([name, text]) => writeFile(join(folder, name), text)));
  return present.map(([name]) => name);
}

// One JSON value per line, or null when there are no lines.
function lines(values: readonly string[]): string | null {
  return values.length === 0 ? null : values.map((value) => `${value}\n`).join("");
}

function pretty(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
