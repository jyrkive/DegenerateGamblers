import type { Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { TurnRecord } from "../agent/loop.js";
import type { ViewerEvent } from "../viewer/events.js";
import { parseEventLine } from "../viewer/replay.js";
import type { LogStore } from "./store.js";

// The folders and files the runs and game logs were written to before the log database. Nothing is deleted from them.
export interface ImportSources {
  // output/agent-runs: one folder per agent run.
  agentRunsDir: string;
  // output/runs: one jsonl file per smoke or event-test run.
  runsDir: string;
  // output/logs: one text file per game process.
  logsDir: string;
}

export interface ImportReport {
  agentRuns: number;
  labelledRuns: number;
  gameLogs: number;
  // Runs and game logs the database already had; they are left as they are.
  alreadyStored: number;
  // Lines that were not valid JSON records or events (a partly written last line, for one).
  invalidLines: number;
  notes: string[];
}

type CountKey = "agentRuns" | "labelledRuns" | "gameLogs" | "alreadyStored" | "invalidLines";

const AGENT_ID_PATTERN = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-\d+$/;
const LABELLED_PREFIXES: readonly { prefix: string; kind: "smoke" | "event-test" }[] = [
  { prefix: "smoke-", kind: "smoke" },
  { prefix: "event-test-", kind: "event-test" },
];
const GAME_PREFIX = "game-";

// Imports every run and game log in the sources that the database does not have. A run is imported in one transaction,
// so an interrupted import leaves no half-imported run, and running the import again imports only what is still missing.
export async function importLogs(store: LogStore, sources: ImportSources): Promise<ImportReport> {
  const tally = new Tally();
  await importAgentRuns(store, sources.agentRunsDir, tally);
  await importLabelledRuns(store, sources.runsDir, tally);
  await importGameLogs(store, sources.logsDir, tally);
  return tally.report();
}

// The counts and notes of one import, read out as the report at the end.
class Tally {
  private readonly counts: Record<CountKey, number> = {
    agentRuns: 0,
    labelledRuns: 0,
    gameLogs: 0,
    alreadyStored: 0,
    invalidLines: 0,
  };
  private readonly notes: string[] = [];

  count(key: CountKey): void {
    this.counts[key] += 1;
  }

  note(text: string): void {
    this.notes.push(text);
  }

  report(): ImportReport {
    return { ...this.counts, notes: [...this.notes] };
  }
}

async function importAgentRuns(store: LogStore, root: string, tally: Tally): Promise<void> {
  for (const entry of await listDirectory(root)) {
    if (!entry.isDirectory()) {
      continue;
    }
    const id = entry.name;
    if (store.hasRun(id)) {
      tally.count("alreadyStored");
      continue;
    }
    const dir = join(root, id);
    const config = await readJsonFile(join(dir, "config.json"), tally);
    const summary = await readJsonFile(join(dir, "summary.json"), tally);
    const debug = await readJsonFile(join(dir, "debug.json"), tally);
    const turns = parseLines(await readLines(join(dir, "turns.jsonl")), isObject, tally);
    const events = parseEventLines(await readLines(join(dir, "events.jsonl")), tally);
    const framesDir = (await exists(join(dir, "frames"))) ? join(dir, "frames") : null;
    const startedAt = agentStartedAt(id) ?? startedAtOf(config) ?? (await modifiedTime(dir));

    store.transaction(() => {
      store.createRun({ id, kind: "agent", startedAt, model: modelOf(config), framesDir });
      if (config !== undefined) {
        store.writeConfig(id, config);
      }
      if (summary !== undefined) {
        store.writeSummary(id, summary);
      }
      if (debug !== undefined) {
        store.writeDebug(id, debug);
      }
      for (const turn of turns) {
        store.appendTurn(id, turn as TurnRecord);
      }
      for (const event of events) {
        store.appendEvent(id, event);
      }
    });
    tally.count("agentRuns");
  }
}

async function importLabelledRuns(store: LogStore, root: string, tally: Tally): Promise<void> {
  for (const entry of await listDirectory(root)) {
    if (!entry.isFile()) {
      continue;
    }
    const id = entry.name.endsWith(".jsonl") ? entry.name.slice(0, -".jsonl".length) : null;
    const labelled = id === null ? undefined : LABELLED_PREFIXES.find((candidate) => id.startsWith(candidate.prefix));
    if (id === null || labelled === undefined) {
      tally.note(`${entry.name}: not a smoke or event-test record; left out`);
      continue;
    }
    if (store.hasRun(id)) {
      tally.count("alreadyStored");
      continue;
    }
    const path = join(root, entry.name);
    const records = parseLines(await readLines(path), isObject, tally);
    const startedAt = dateFromStamp(id.slice(labelled.prefix.length)) ?? (await modifiedTime(path));

    store.transaction(() => {
      store.createRun({ id, kind: labelled.kind, startedAt, model: null, framesDir: null });
      for (const record of records) {
        store.appendRecord(id, record);
      }
    });
    tally.count("labelledRuns");
  }
}

async function importGameLogs(store: LogStore, root: string, tally: Tally): Promise<void> {
  for (const entry of await listDirectory(root)) {
    if (!entry.isFile() || !entry.name.startsWith(GAME_PREFIX) || !entry.name.endsWith(".log")) {
      continue;
    }
    const id = entry.name.slice(0, -".log".length);
    if (store.hasGameLog(id)) {
      tally.count("alreadyStored");
      continue;
    }
    const path = join(root, entry.name);
    const modified = await stat(path);
    const startedAt = dateFromStamp(id.slice(GAME_PREFIX.length)) ?? modified.mtime;
    const text = await readTextIfExists(path);
    store.importGameLog({ id, startedAt, text: text ?? "", at: modified.mtimeMs });
    tally.count("gameLogs");
  }
}

// The agent run folder name is the UTC start time, yyyymmddThhmmssZ, then the run index.
function agentStartedAt(id: string): Date | null {
  if (!AGENT_ID_PATTERN.test(id)) {
    return null;
  }
  return validDate(id.replace(AGENT_ID_PATTERN, "$1-$2-$3T$4:$5:$6Z"));
}

// A stamp as the logs wrote it: UTC time with the colons replaced by "-", such as 2026-10-16T08-30-03.123Z.
function dateFromStamp(stamp: string): Date | null {
  return validDate(stamp.replace(/^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-/, "$1:$2:"));
}

function validDate(text: string): Date | null {
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
}

function startedAtOf(config: unknown): Date | null {
  if (!isObject(config) || typeof config.startedAt !== "string") {
    return null;
  }
  return validDate(config.startedAt);
}

function modelOf(config: unknown): string | null {
  if (!isObject(config) || !isObject(config.config) || typeof config.config.model !== "string") {
    return null;
  }
  return config.config.model;
}

function parseEventLines(lines: readonly string[] | null, tally: Tally): ViewerEvent[] {
  const events: ViewerEvent[] = [];
  for (const line of lines ?? []) {
    const event = parseEventLine(line);
    if (event === null) {
      tally.count("invalidLines");
    } else {
      events.push(event);
    }
  }
  return events;
}

function parseLines(lines: readonly string[] | null, accept: (value: unknown) => boolean, tally: Tally): unknown[] {
  const values: unknown[] = [];
  for (const line of lines ?? []) {
    const value = parseJson(line);
    if (value === undefined || !accept(value)) {
      tally.count("invalidLines");
    } else {
      values.push(value);
    }
  }
  return values;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The file's parsed JSON, or undefined when it is absent or not JSON (the latter is noted).
async function readJsonFile(path: string, tally: Tally): Promise<unknown> {
  const text = await readTextIfExists(path);
  if (text === null) {
    return undefined;
  }
  const value = parseJson(text);
  if (value === undefined) {
    tally.note(`${path}: not JSON; left out of the run`);
  }
  return value;
}

// The non-empty lines of a file, or null when it is absent.
async function readLines(path: string): Promise<string[] | null> {
  const text = await readTextIfExists(path);
  return text === null ? null : text.split("\n").filter((line) => line.trim() !== "");
}

async function readTextIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error: unknown) {
    if (isNotFound(error)) {
      return null;
    }
    throw error;
  }
}

async function listDirectory(root: string): Promise<Dirent[]> {
  try {
    return await readdir(root, { withFileTypes: true });
  } catch (error: unknown) {
    if (isNotFound(error)) {
      return [];
    }
    throw error;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error: unknown) {
    if (isNotFound(error)) {
      return false;
    }
    throw error;
  }
}

async function modifiedTime(path: string): Promise<Date> {
  return (await stat(path)).mtime;
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
