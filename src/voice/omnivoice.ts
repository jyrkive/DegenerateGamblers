import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";

// The speech worker: a Python process that loads OmniVoice once and answers one generation request per stdin line.
// It prints NDJSON on stdout: {"type":"ready","samplingRate":<n>} when loaded, {"type":"error","error":<msg>} when the
// model failed to load, then {"id":<n>,"ok":true} or {"id":<n>,"ok":false,"error":<msg>} per request.

export interface VoiceWorkerOptions {
  python: string;
  model: string;
  device: string | null;
  workerScript: string;
  startupTimeoutMs: number;
  generationTimeoutMs: number;
  // For tests: replaces child_process.spawn.
  spawnProcess?: (command: string, args: readonly string[]) => ChildProcessWithoutNullStreams;
}

interface ReadyMessage {
  type: "ready";
  samplingRate: number;
}

interface ErrorMessage {
  type: "error";
  error: string;
}

interface ReplyMessage {
  id: number;
  ok: boolean;
  error?: string;
}

type WorkerMessage = ReadyMessage | ErrorMessage | ReplyMessage;

interface PendingRequest {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const STARTUP_HINT = "(check speech.python and that OmniVoice is installed in it: pip install omnivoice)";
const STDERR_LIMIT = 2000;
const NOT_RUNNING = "OmniVoice worker is not running";

function parseLine(line: string): WorkerMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (record.type === "ready" && typeof record.samplingRate === "number") {
    return { type: "ready", samplingRate: record.samplingRate };
  }
  if (record.type === "error" && typeof record.error === "string") {
    return { type: "error", error: record.error };
  }
  if (typeof record.id === "number" && typeof record.ok === "boolean") {
    return {
      id: record.id,
      ok: record.ok,
      ...(typeof record.error === "string" ? { error: record.error } : {}),
    };
  }
  return null;
}

export class OmniVoiceWorker {
  private readonly options: VoiceWorkerOptions;
  private child: ChildProcessWithoutNullStreams | null = null;
  private ready: Promise<string> | null = null;
  private deadError: string | null = null;
  private closing = false;
  private nextId = 0;
  private queue: Promise<void> = Promise.resolve();
  private readonly pending = new Map<number, PendingRequest>();

  constructor(options: VoiceWorkerOptions) {
    this.options = options;
  }

  // Spawns the worker and waits for it to load the model. Resolves with the line to log; rejects with the reason when
  // it cannot start, killing the process.
  start(): Promise<string> {
    this.ready ??= this.spawnAndWait();
    return this.ready;
  }

  // Generates one line's WAV at outPath. Requests run one at a time. A failure, timeout or exit marks the worker dead:
  // the pending call and every queued or later call reject with the same message.
  speak(text: string, outPath: string, instruct: string): Promise<void> {
    const run = this.queue.then(() => this.generate(text, outPath, instruct));
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  // Stops the worker. Never rejects: closing is best effort.
  async close(): Promise<void> {
    this.closing = true;
    const child = this.child;
    this.child = null;
    if (child === null) {
      return;
    }
    try {
      child.stdin.end();
    } catch {
      // The pipe is already closed.
    }
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
  }

  private spawnAndWait(): Promise<string> {
    const args = ["--model", this.options.model];
    if (this.options.device !== null) {
      args.push("--device", this.options.device);
    }
    const spawnProcess = this.options.spawnProcess ?? defaultSpawn;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawnProcess(this.options.python, [this.options.workerScript, ...args]);
    } catch (error: unknown) {
      const message = this.startupFailure(error instanceof Error ? error.message : String(error));
      this.deadError = message;
      return Promise.reject(new Error(message));
    }
    this.child = child;
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-STDERR_LIMIT);
    });
    const lines = createInterface({ input: child.stdout });
    return new Promise<string>((resolve, reject) => {
      let settled = false;
      const settle = (outcome: { ok: true; line: string } | { ok: false; reason: string }): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (outcome.ok) {
          resolve(outcome.line);
          return;
        }
        const message = this.startupFailure(outcome.reason);
        this.deadError = message;
        if (child.exitCode === null && child.signalCode === null) {
          child.kill();
        }
        reject(new Error(message));
      };
      const timer = setTimeout(() => {
        const note = stderr.trim() === "" ? "" : `: ${stderr.trim()}`;
        settle({ ok: false, reason: `timed out after ${String(this.options.startupTimeoutMs)} ms${note}` });
      }, this.options.startupTimeoutMs);
      lines.on("line", (line: string) => {
        const message = parseLine(line);
        if (message === null) {
          return;
        }
        if (!settled) {
          if ("type" in message) {
            if (message.type === "error") {
              settle({ ok: false, reason: message.error });
            } else {
              settle({ ok: true, line: `omnivoice: ${this.options.model} ready (${String(message.samplingRate)} Hz)` });
            }
          }
          return;
        }
        if (!("type" in message)) {
          this.dispatch(message);
        }
      });
      child.on("error", (error: Error) => {
        settle({ ok: false, reason: error.message });
      });
      child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
        const detail = stderr.trim();
        const how = signal === null ? `exit code ${String(code)}` : `signal ${signal}`;
        if (!settled) {
          settle({ ok: false, reason: detail === "" ? `the worker exited with ${how}` : `${how}: ${detail}` });
          return;
        }
        if (!this.closing) {
          this.markDead(NOT_RUNNING);
        }
      });
    });
  }

  private startupFailure(reason: string): string {
    return `OmniVoice worker failed to start: ${reason} ${STARTUP_HINT}`;
  }

  private generate(text: string, outPath: string, instruct: string): Promise<void> {
    if (this.deadError !== null) {
      return Promise.reject(new Error(this.deadError));
    }
    const child = this.child;
    if (child?.exitCode !== null || child.signalCode !== null) {
      return Promise.reject(new Error(NOT_RUNNING));
    }
    this.nextId += 1;
    const id = this.nextId;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const message = `OmniVoice worker timed out after ${String(this.options.generationTimeoutMs)} ms`;
        reject(new Error(message));
        this.markDead(message);
        const live = this.child;
        if (live !== null && live.exitCode === null && live.signalCode === null) {
          live.kill();
        }
      }, this.options.generationTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ id, text, instruct, out: outPath })}\n`);
    });
  }

  private dispatch(message: ReplyMessage): void {
    const request = this.pending.get(message.id);
    if (request === undefined) {
      return;
    }
    this.pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.ok) {
      request.resolve();
      return;
    }
    const reason = message.error ?? "unknown error";
    const text = `OmniVoice worker failed: ${reason}`;
    request.reject(new Error(text));
    this.markDead(text);
  }

  // Marks the worker dead with the message and rejects every pending request with it.
  private markDead(message: string): void {
    this.deadError ??= message;
    const requests = [...this.pending.values()];
    this.pending.clear();
    for (const request of requests) {
      clearTimeout(request.timer);
      request.reject(new Error(message));
    }
  }
}

function defaultSpawn(command: string, args: readonly string[]): ChildProcessWithoutNullStreams {
  return spawn(command, [...args], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
}
