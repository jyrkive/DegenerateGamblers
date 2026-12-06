import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { LogStore } from "../logs/store.js";
import { decisionFrameName, type ViewerEvent } from "../viewer/events.js";
import type { RunEventStore } from "../viewer/run-viewer.js";
import type { RunRecorder, TurnRecord } from "./loop.js";

export interface PromptFileHash {
  path: string;
  sha256: string;
}

export interface CreateArtifactsOptions {
  store: LogStore;
  // Directory that holds one folder per run (output/agent-runs). Only the game frames are written there.
  outputRoot: string;
  now: Date;
  // 1-based index of the run within this invocation.
  runIndex: number;
  model: string;
  // The split run this run continues (agent --continue). Absent for a new game.
  continues?: string;
}

// The run folder name, which is also the run's id in the log database: UTC timestamp as yyyymmddThhmmssZ, then the
// run index.
export function runDirName(now: Date, runIndex: number): string {
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  return `${stamp}-${String(runIndex)}`;
}

// One agent run's writer. Its config, turns, events and summary go to the log database under the run's id; the store
// scrubs secrets. The game frames saved with the decisions are the only files, under <run folder>/frames.
export class RunArtifacts implements RunRecorder, RunEventStore {
  readonly id: string;
  readonly dir: string;
  private readonly store: LogStore;
  private configWritten = false;

  private constructor(store: LogStore, id: string, dir: string) {
    this.store = store;
    this.id = id;
    this.dir = dir;
  }

  static create(options: CreateArtifactsOptions): RunArtifacts {
    const id = runDirName(options.now, options.runIndex);
    const dir = join(options.outputRoot, id);
    options.store.createRun({
      id,
      kind: "agent",
      startedAt: options.now,
      model: options.model,
      framesDir: join(dir, "frames"),
      continues: options.continues ?? null,
    });
    return new RunArtifacts(options.store, id, dir);
  }

  writeConfig(data: unknown): Promise<void> {
    return settle(() => {
      if (this.configWritten) {
        throw new Error("config.json was already written for this run");
      }
      this.configWritten = true;
      this.store.writeConfig(this.id, data);
    });
  }

  appendTurn(record: TurnRecord): Promise<void> {
    return settle(() => {
      this.store.appendTurn(this.id, record);
    });
  }

  // One entry of the run's records; its kind is the entry's kind field (the records table).
  appendRecord(entry: unknown): Promise<void> {
    return settle(() => {
      this.store.appendRecord(this.id, entry);
    });
  }

  writeSummary(data: unknown): Promise<void> {
    return settle(() => {
      this.store.writeSummary(this.id, data);
    });
  }

  // The debug dump of an abnormal stop. It is kept with the run and never shown to the agent.
  writeDebug(data: unknown): Promise<void> {
    return settle(() => {
      this.store.writeDebug(this.id, data);
    });
  }

  // One viewer event, in the order the run emitted it.
  appendEvent(event: ViewerEvent): Promise<void> {
    return settle(() => {
      this.store.appendEvent(this.id, event);
    });
  }

  // The game frame saved with a decision, as frames/<seq>.png.
  async saveFrame(seq: number, png: Uint8Array): Promise<void> {
    const framesDir = join(this.dir, "frames");
    await mkdir(framesDir, { recursive: true });
    await writeFile(join(framesDir, decisionFrameName(seq)), png);
  }
}

// Runs a synchronous write and reports its failure as a rejection, the way the callers await the writes.
function settle(write: () => void): Promise<void> {
  try {
    write();
    return Promise.resolve();
  } catch (error: unknown) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
}

export interface PromptFiles {
  texts: string[];
  hashes: PromptFileHash[];
}

// Reads the prompt files (names relative to baseDir) once, returning their text and sha256. Names are kept as written
// in the config, so artifacts do not record machine-specific paths.
export async function readPromptFiles(names: readonly string[], baseDir: string): Promise<PromptFiles> {
  const texts: string[] = [];
  const hashes: PromptFileHash[] = [];
  for (const name of names) {
    const bytes = await readFile(join(baseDir, name));
    texts.push(bytes.toString("utf8"));
    hashes.push({ path: name, sha256: createHash("sha256").update(bytes).digest("hex") });
  }
  return { texts, hashes };
}

// The HEAD commit of the repository at cwd, or null when git is unavailable or the folder is not a repository.
export function readGitCommit(cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", ["rev-parse", "HEAD"], { cwd, windowsHide: true }, (error, stdout) => {
      const commit = error === null ? stdout.trim() : "";
      resolve(commit === "" ? null : commit);
    });
  });
}
