import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";

// The speech worker: a Python process that loads Qwen3-TTS once and streams one line per request. Stdout
// carries NDJSON control only (ready, then per request done or error); the audio itself travels as raw
// int16 LE PCM frames on fd 3, an anonymous pipe spawned beside stdout: a 4-byte little-endian header
// length, a JSON header (id, sampleRate, pcmBytes, final), then the PCM bytes. No base64 on this hop.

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

// One streamed audio packet: int16 little-endian PCM samples at sampleRate.
export interface SpeechChunk {
  pcm: Buffer;
  sampleRate: number;
}

interface ReadyMessage {
  type: "ready";
  samplingRate?: number;
}

interface StartupErrorMessage {
  type: "error";
  error: string;
}

interface DoneMessage { id: number; type: "done" }
interface FailedMessage { id: number; type: "error"; error: string }

type WorkerMessage = ReadyMessage | StartupErrorMessage | DoneMessage | FailedMessage;

interface AudioFrameHeader {
  id: number;
  sampleRate: number;
  pcmBytes: number;
  final: boolean;
}

// A request in flight: packets delivered to the generator, woken on each arrival.
interface PendingRequest {
  chunks: SpeechChunk[];
  wake: (() => void) | null;
  finished: boolean;
  doneSeen: boolean;
  audioFinal: boolean;
  failure: Error | null;
  timer: NodeJS.Timeout;
}

const STARTUP_HINT = "(check speech.python and that Qwen3-TTS is installed in it: pip install qwen-tts)";
const STDERR_LIMIT = 2000;
const NOT_RUNNING = "Qwen3-TTS worker is not running";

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
  if (record.type === "ready") {
    return typeof record.samplingRate === "number"
      ? { type: "ready", samplingRate: record.samplingRate }
      : { type: "ready" };
  }
  const kind: unknown = record.type;
  if (typeof record.id !== "number") {
    return kind === "error" && typeof record.error === "string" ? { type: "error", error: record.error } : null;
  }
  if (record.type === "done") {
    return { id: record.id, type: "done" };
  }
  if (record.type === "error" && typeof record.error === "string") {
    return { id: record.id, type: "error", error: record.error };
  }
  return null;
}

function parseAudioFrameHeader(raw: Buffer): AudioFrameHeader | null {
  let value: unknown;
  try {
    value = JSON.parse(raw.toString("utf8"));
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const id: unknown = Reflect.get(value, "id");
  const sampleRate: unknown = Reflect.get(value, "sampleRate");
  const pcmBytes: unknown = Reflect.get(value, "pcmBytes");
  const final: unknown = Reflect.get(value, "final");
  if (
    typeof id !== "number" ||
    typeof sampleRate !== "number" ||
    typeof pcmBytes !== "number" ||
    typeof final !== "boolean"
  ) {
    return null;
  }
  return { id, sampleRate, pcmBytes, final };
}

const MAX_FRAME_HEADER_BYTES = 65536;
export class QwenWorker {
  private readonly options: VoiceWorkerOptions;
  private child: ChildProcessWithoutNullStreams | null = null;
  private ready: Promise<string> | null = null;
  private deadError: string | null = null;
  private closing = false;
  private audioBuffer: Buffer = Buffer.alloc(0);
  private nextId = 0;
  // Requests run one at a time: each generator awaits the previous one's release before sending.
  private tail: Promise<void> = Promise.resolve();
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

  // Streams one line's audio packets as the worker generates them, writing the replay WAV at outPath in the worker.
  // Requests run one at a time. A failure, timeout or exit ends the stream with that error, marks the worker dead,
  // and every later call throws the same message.
  async *speak(
    text: string,
    outPath: string,
    speaker: string,
    language: string,
    instruct: string,
  ): AsyncGenerator<SpeechChunk> {
    const previous = this.tail;
    let release: () => void = () => undefined;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      yield* this.stream(text, outPath, speaker, language, instruct);
    } finally {
      release();
    }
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
    const audioPipe = (child.stdio as unknown[])[3] as
      | { on(event: string, listener: (data: Buffer) => void): void }
      | undefined;
    if (audioPipe !== undefined) {
      audioPipe.on("data", (data: Buffer) => {
        this.onAudioData(data);
      });
    }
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
          if (message.type === "error") {
            settle({ ok: false, reason: message.error });
          } else if (message.type === "ready") {
            const hz = message.samplingRate === undefined ? "" : ` (${String(message.samplingRate)} Hz)`;
            settle({ ok: true, line: `qwen-tts: ${this.options.model} ready${hz}` });
          }
          return;
        }
        this.dispatch(message);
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
    return `Qwen3-TTS worker failed to start: ${reason} ${STARTUP_HINT}`;
  }

  private async *stream(
    text: string,
    outPath: string,
    speaker: string,
    language: string,
    instruct: string,
  ): AsyncGenerator<SpeechChunk> {
    if (this.deadError !== null) {
      throw new Error(this.deadError);
    }
    const child = this.child;
    if (child?.exitCode !== null || child.signalCode !== null) {
      throw new Error(NOT_RUNNING);
    }
    this.nextId += 1;
    const id = this.nextId;
    const request: PendingRequest = {
      chunks: [],
      wake: null,
      finished: false,
      doneSeen: false,
      audioFinal: false,
      failure: null,
      timer: setTimeout(() => {
        const message = `Qwen3-TTS worker timed out after ${String(this.options.generationTimeoutMs)} ms`;
        this.pending.delete(id);
        request.failure = new Error(message);
        request.wake?.();
        this.markDead(message);
        const live = this.child;
        if (live !== null && live.exitCode === null && live.signalCode === null) {
          live.kill();
        }
      }, this.options.generationTimeoutMs),
    };
    this.pending.set(id, request);
    child.stdin.write(`${JSON.stringify({ id, text, speaker, language, instruct, out: outPath })}\n`);
    try {
      for (;;) {
        while (request.chunks.length > 0) {
          const chunk = request.chunks.shift();
          if (chunk !== undefined) {
            yield chunk;
          }
        }
        if (request.failure !== null) {
          throw request.failure;
        }
        if (request.finished) {
          return;
        }
        await new Promise<void>((resolve) => {
          request.wake = resolve;
        });
        request.wake = null;
      }
    } finally {
      clearTimeout(request.timer);
      this.pending.delete(id);
    }
  }

  private dispatch(message: WorkerMessage): void {
    if (message.type === "ready" || (message.type === "error" && !("id" in message))) {
      return;
    }
    const request = this.pending.get(message.id);
    if (request === undefined) {
      return;
    }
    if (message.type === "done") {
      request.doneSeen = true;
      if (request.audioFinal && !request.finished) {
        request.finished = true;
        clearTimeout(request.timer);
      }
      request.wake?.();
      return;
    }
    const text = `Qwen3-TTS worker failed: ${message.error}`;
    request.failure = new Error(text);
    request.wake?.();
    this.markDead(text);
  }

  private onAudioData(data: Buffer): void {
    this.audioBuffer = this.audioBuffer.length === 0 ? data : Buffer.concat([this.audioBuffer, data]);
    for (;;) {
      if (this.audioBuffer.length >= 4) {
        const headerLen = this.audioBuffer.readUInt32LE(0);
        if (headerLen > MAX_FRAME_HEADER_BYTES) {
          this.audioBuffer = Buffer.alloc(0);
          this.markDead("Qwen3-TTS worker sent a malformed audio frame (header too large)");
          return;
        }
        const headerEnd = 4 + headerLen;
        if (this.audioBuffer.length >= headerEnd) {
          const header = parseAudioFrameHeader(this.audioBuffer.subarray(4, headerEnd));
          if (header === null) {
            this.audioBuffer = Buffer.alloc(0);
            this.markDead("Qwen3-TTS worker sent a malformed audio frame (bad header)");
            return;
          }
          const frameEnd = headerEnd + header.pcmBytes;
          if (this.audioBuffer.length >= frameEnd) {
            const pcm = Buffer.from(this.audioBuffer.subarray(headerEnd, frameEnd));
            this.audioBuffer = this.audioBuffer.subarray(frameEnd);
            const request = this.pending.get(header.id);
            if (request !== undefined) {
              if (pcm.length > 0) {
                request.chunks.push({ pcm, sampleRate: header.sampleRate });
              }
              if (header.final) {
                request.audioFinal = true;
              }
              if (request.doneSeen && header.final && !request.finished) {
                request.finished = true;
                clearTimeout(request.timer);
              }
              request.wake?.();
            }
            continue;
          }
        }
      }
      return;
    }
  }

  // Marks the worker dead with the message and fails every stream in flight and to come.
  private markDead(message: string): void {
    this.deadError ??= message;
    const requests = [...this.pending.values()];
    this.pending.clear();
    for (const request of requests) {
      clearTimeout(request.timer);
      request.failure ??= new Error(message);
      request.wake?.();
    }
  }
}

function defaultSpawn(command: string, args: readonly string[]): ChildProcessWithoutNullStreams {
  return spawn(command, [...args], { stdio: ["pipe", "pipe", "pipe", "pipe"], windowsHide: true });
}
