import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { decisionFrameName } from "../viewer/events.js";

const REDACTED = "[redacted]";

export interface PromptFileHash {
  path: string;
  sha256: string;
}

export interface CreateArtifactsOptions {
  // Directory that holds one folder per run (output/agent-runs).
  outputRoot: string;
  now: Date;
  // 1-based index of the run within this invocation.
  runIndex: number;
  // Values that must never reach a file (the API key). Every occurrence is replaced in every written line.
  secrets: readonly string[];
}

// The run folder name: UTC timestamp as yyyymmddThhmmssZ, then the run index.
export function runDirName(now: Date, runIndex: number): string {
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  return `${stamp}-${String(runIndex)}`;
}

// Writes one run's files under output/agent-runs/<run folder>. Each file is scrubbed of secrets before it is written.
export class RunArtifacts {
  readonly dir: string;
  private readonly secrets: readonly string[];
  private configWritten = false;

  private constructor(dir: string, secrets: readonly string[]) {
    this.dir = dir;
    this.secrets = secrets.filter((secret) => secret !== "");
  }

  static async create(options: CreateArtifactsOptions): Promise<RunArtifacts> {
    const dir = join(options.outputRoot, runDirName(options.now, options.runIndex));
    await mkdir(dir, { recursive: true });
    return new RunArtifacts(dir, options.secrets);
  }

  async writeConfig(data: unknown): Promise<void> {
    if (this.configWritten) {
      throw new Error("config.json was already written for this run");
    }
    this.configWritten = true;
    await writeFile(join(this.dir, "config.json"), this.scrub(pretty(data)));
  }

  async appendTurn(record: unknown): Promise<void> {
    await appendFile(join(this.dir, "turns.jsonl"), this.scrub(JSON.stringify(record)) + "\n");
  }

  async writeSummary(data: unknown): Promise<void> {
    await writeFile(join(this.dir, "summary.json"), this.scrub(pretty(data)));
  }

  // The debug dump of an abnormal stop. It is kept in the artifacts and never shown to the agent.
  async writeDebug(data: unknown): Promise<void> {
    await writeFile(join(this.dir, "debug.json"), this.scrub(pretty(data)));
  }

  // One line of events.jsonl: a viewer event, in the order the run emitted it.
  async appendEvent(event: unknown): Promise<void> {
    await appendFile(join(this.dir, "events.jsonl"), this.scrub(JSON.stringify(event)) + "\n");
  }

  // The game frame saved with a decision, as frames/<seq>.png.
  async saveFrame(seq: number, png: Uint8Array): Promise<void> {
    const framesDir = join(this.dir, "frames");
    await mkdir(framesDir, { recursive: true });
    await writeFile(join(framesDir, decisionFrameName(seq)), png);
  }

  scrub(text: string): string {
    let result = text;
    for (const secret of this.secrets) {
      result = result.split(secret).join(REDACTED);
    }
    return result;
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

function pretty(data: unknown): string {
  return JSON.stringify(data, null, 2) + "\n";
}
