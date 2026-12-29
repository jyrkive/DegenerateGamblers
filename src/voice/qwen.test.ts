import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { QwenWorker, type SpeechChunk, type VoiceWorkerOptions } from "./qwen.js";

// A fake worker process: the test writes its stdout lines and reads its stdin lines.
class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly audio = new PassThrough();
  readonly stdio = [this.stdin, this.stdout, this.stderr, this.audio];
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  readonly requests: unknown[] = [];

  constructor() {
    super();
    let buffered = "";
    this.stdin.on("data", (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      const lines = buffered.split("\n");
      buffered = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim() !== "") {
          this.requests.push(JSON.parse(line) as unknown);
        }
      }
    });
  }

  emitLine(line: string): void {
    this.stdout.write(`${line}\n`);
  }

  emitPacket(id: number, bytes: number[], final: boolean): void {
    const pcm = Buffer.from(bytes);
    const header = Buffer.from(
      JSON.stringify({ id, seq: 0, sampleRate: 24000, pcmBytes: pcm.length, final }),
      "utf8",
    );
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32LE(header.length, 0);
    this.audio.write(Buffer.concat([prefix, header, pcm]));
  }

  kill(): boolean {
    this.killed = true;
    this.exitCode = 0;
    queueMicrotask(() => {
      this.emit("exit", 0, null);
    });
    return true;
  }

  crash(code: number | null = 1): void {
    this.exitCode = code;
    this.emit("exit", code, null);
  }
}

const MODEL = "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice";

function workerWith(child: FakeChild, options: Partial<VoiceWorkerOptions> = {}): QwenWorker {
  return new QwenWorker({
    python: "python",
    model: MODEL,
    device: null,
    workerScript: "src/voice/qwen_worker.py",
    startupTimeoutMs: 1000,
    generationTimeoutMs: 1000,
    spawnProcess: () => child as unknown as ChildProcessWithoutNullStreams,
    ...options,
  });
}

async function startedWorker(options: Partial<VoiceWorkerOptions> = {}): Promise<{ child: FakeChild; worker: QwenWorker }> {
  const child = new FakeChild();
  const worker = workerWith(child, options);
  const starting = worker.start();
  child.emitLine(JSON.stringify({ type: "ready" }));
  await expect(starting).resolves.toBe(`qwen-tts: ${MODEL} ready`);
  return { child, worker };
}

function collect(gen: AsyncIterable<SpeechChunk>): Promise<SpeechChunk[]> {
  return (async (): Promise<SpeechChunk[]> => {
    const chunks: SpeechChunk[] = [];
    for await (const chunk of gen) {
      chunks.push(chunk);
    }
    return chunks;
  })();
}

let open: QwenWorker | null = null;

afterEach(async () => {
  await open?.close();
  open = null;
});

describe("QwenWorker", () => {
  it("spawns the worker with the model and device and resolves the log line on ready", async () => {
    const argsSeen: string[][] = [];
    const child = new FakeChild();
    const worker = new QwenWorker({
      python: "venv/python",
      model: "local/model",
      device: "cuda:0",
      workerScript: "worker.py",
      startupTimeoutMs: 1000,
      generationTimeoutMs: 1000,
      spawnProcess: (command, args) => {
        expect(command).toBe("venv/python");
        argsSeen.push([...args]);
        return child as unknown as ChildProcessWithoutNullStreams;
      },
    });
    open = worker;
    const starting = worker.start();
    child.emitLine(JSON.stringify({ type: "ready" }));
    await expect(starting).resolves.toBe("qwen-tts: local/model ready");
    expect(argsSeen).toEqual([["worker.py", "--model", "local/model", "--device", "cuda:0"]]);
  });

  it("writes a request line and streams each chunk packet until done", async () => {
    const { child, worker } = await startedWorker();
    open = worker;
    const streamed = collect(worker.speak("Hello there", "run/speech/1.wav", "Ryan", "English", "cheerful"));
    await new Promise((resolve) => setImmediate(resolve));
    expect(child.requests).toEqual([
      { id: 1, text: "Hello there", speaker: "Ryan", language: "English", instruct: "cheerful", out: "run/speech/1.wav" },
    ]);
    child.emitPacket(1, [1, 2, 3], false);
    child.emitPacket(1, [4, 5], true);
    child.emitLine(JSON.stringify({ id: 1, type: "done" }));
    await expect(streamed).resolves.toEqual([
      { pcm: Buffer.from([1, 2, 3]), sampleRate: 24000 },
      { pcm: Buffer.from([4, 5]), sampleRate: 24000 },
    ]);
  });

  it("completes when done arrives before the final audio frame, and fails on a malformed frame", async () => {
    const { child, worker } = await startedWorker();
    open = worker;
    const streamed = collect(worker.speak("Hello there", "run/speech/1.wav", "Ryan", "English", "cheerful"));
    await new Promise((resolve) => setImmediate(resolve));
    child.emitLine(JSON.stringify({ id: 1, type: "done" }));
    child.emitPacket(1, [9], true);
    await expect(streamed).resolves.toEqual([{ pcm: Buffer.from([9]), sampleRate: 24000 }]);

    const bad = new FakeChild();
    const badWorker = workerWith(bad);
    open = badWorker;
    const badStart = badWorker.start();
    bad.emitLine(JSON.stringify({ type: "ready" }));
    await badStart;
    const doomed = collect(badWorker.speak("Hello there", "1.wav", "Ryan", "English", "cheerful"));
    await new Promise((resolve) => setImmediate(resolve));
    bad.audio.write(Buffer.from([255, 255, 255, 255]));
    await expect(doomed).rejects.toThrow("malformed audio frame");
  });

  it("queues requests serially, writing the next only after the previous done", async () => {
    const { child, worker } = await startedWorker();
    open = worker;
    const first = collect(worker.speak("one", "1.wav", "Ryan", "English", "x"));
    const second = collect(worker.speak("two", "2.wav", "Ryan", "English", "x"));
    await new Promise((resolve) => setImmediate(resolve));
    expect(child.requests).toHaveLength(1);
    child.emitPacket(1, [1], true);
    child.emitLine(JSON.stringify({ id: 1, type: "done" }));
    await expect(first).resolves.toHaveLength(1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(child.requests).toHaveLength(2);
    child.emitPacket(2, [], true);
    child.emitLine(JSON.stringify({ id: 2, type: "done" }));
    await expect(second).resolves.toEqual([]);
  });

  it("fails the pending, queued and future streams with the error when a reply is an error", async () => {
    const { child, worker } = await startedWorker();
    open = worker;
    const first = collect(worker.speak("one", "1.wav", "Ryan", "English", "x"));
    const queued = collect(worker.speak("two", "2.wav", "Ryan", "English", "x"));
    await new Promise((resolve) => setImmediate(resolve));
    child.emitLine(JSON.stringify({ id: 1, type: "error", error: "RuntimeError: out of memory" }));
    await expect(first).rejects.toThrow("Qwen3-TTS worker failed: RuntimeError: out of memory");
    await expect(queued).rejects.toThrow("Qwen3-TTS worker failed: RuntimeError: out of memory");
    await expect(collect(worker.speak("three", "3.wav", "Ryan", "English", "x"))).rejects.toThrow(
      "Qwen3-TTS worker failed: RuntimeError: out of memory",
    );
    expect(child.requests).toHaveLength(1);
  });

  it("fails a stream that times out and marks the worker dead", async () => {
    const child = new FakeChild();
    const worker = workerWith(child, { generationTimeoutMs: 30 });
    open = worker;
    const starting = worker.start();
    child.emitLine(JSON.stringify({ type: "ready" }));
    await starting;
    await expect(collect(worker.speak("slow", "1.wav", "Ryan", "English", "x"))).rejects.toThrow(
      "Qwen3-TTS worker timed out after 30 ms",
    );
    expect(child.killed).toBe(true);
    await expect(collect(worker.speak("again", "2.wav", "Ryan", "English", "x"))).rejects.toThrow(
      "Qwen3-TTS worker timed out after 30 ms",
    );
  });

  it("fails a pending stream when the worker exits", async () => {
    const { child, worker } = await startedWorker();
    open = worker;
    const pending = collect(worker.speak("hello", "1.wav", "Ryan", "English", "x"));
    await new Promise((resolve) => setImmediate(resolve));
    child.crash(1);
    await expect(pending).rejects.toThrow("Qwen3-TTS worker is not running");
    await expect(collect(worker.speak("again", "2.wav", "Ryan", "English", "x"))).rejects.toThrow(
      "Qwen3-TTS worker is not running",
    );
  });

  it("fails startup with the load error and names speech.python", async () => {
    const child = new FakeChild();
    const worker = workerWith(child, { startupTimeoutMs: 1000 });
    open = worker;
    const starting = worker.start();
    child.emitLine(JSON.stringify({ type: "error", error: "ModuleNotFoundError: No module named 'qwen_tts'" }));
    await expect(starting).rejects.toThrow(
      "Qwen3-TTS worker failed to start: ModuleNotFoundError: No module named 'qwen_tts' (check speech.python and that Qwen3-TTS is installed in it: pip install qwen-tts)",
    );
    expect(child.killed).toBe(true);
  });

  it("fails startup when the worker exits before ready, including its stderr", async () => {
    const child = new FakeChild();
    const worker = workerWith(child, { startupTimeoutMs: 1000 });
    open = worker;
    const starting = worker.start();
    child.stderr.write("bad python\n");
    child.crash(1);
    await expect(starting).rejects.toThrow(
      "Qwen3-TTS worker failed to start: exit code 1: bad python (check speech.python and that Qwen3-TTS is installed in it: pip install qwen-tts)",
    );
  });

  it("fails startup when the worker does not answer in time", async () => {
    const child = new FakeChild();
    const worker = workerWith(child, { startupTimeoutMs: 20 });
    open = worker;
    await expect(worker.start()).rejects.toThrow(
      "Qwen3-TTS worker failed to start: timed out after 20 ms (check speech.python and that Qwen3-TTS is installed in it: pip install qwen-tts)",
    );
    expect(child.killed).toBe(true);
  });

  it("fails startup when the python command cannot be spawned", async () => {
    const worker = new QwenWorker({
      python: "no-such-python",
      model: MODEL,
      device: null,
      workerScript: "worker.py",
      startupTimeoutMs: 1000,
      generationTimeoutMs: 1000,
      spawnProcess: () => {
        throw new Error("spawn ENOENT");
      },
    });
    await expect(worker.start()).rejects.toThrow(
      "Qwen3-TTS worker failed to start: spawn ENOENT (check speech.python and that Qwen3-TTS is installed in it: pip install qwen-tts)",
    );
  });
});
