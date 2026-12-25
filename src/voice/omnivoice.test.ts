import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { OmniVoiceWorker, type VoiceWorkerOptions } from "./omnivoice.js";

// A fake worker process: the test writes its stdout lines and reads its stdin lines.
class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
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

function workerWith(child: FakeChild, options: Partial<VoiceWorkerOptions> = {}): OmniVoiceWorker {
  return new OmniVoiceWorker({
    python: "python",
    model: "k2-fsa/OmniVoice",
    device: null,
    workerScript: "src/voice/omnivoice_worker.py",
    startupTimeoutMs: 1000,
    generationTimeoutMs: 1000,
    spawnProcess: () => child as unknown as ChildProcessWithoutNullStreams,
    ...options,
  });
}

async function startedWorker(options: Partial<VoiceWorkerOptions> = {}): Promise<{ child: FakeChild; worker: OmniVoiceWorker }> {
  const child = new FakeChild();
  const worker = workerWith(child, options);
  const starting = worker.start();
  child.emitLine(JSON.stringify({ type: "ready", samplingRate: 24000 }));
  await expect(starting).resolves.toBe("omnivoice: k2-fsa/OmniVoice ready (24000 Hz)");
  return { child, worker };
}

let open: OmniVoiceWorker | null = null;

afterEach(async () => {
  await open?.close();
  open = null;
});

describe("OmniVoiceWorker", () => {
  it("spawns the worker with the model and device and resolves the log line on ready", async () => {
    const argsSeen: string[][] = [];
    const child = new FakeChild();
    const worker = new OmniVoiceWorker({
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
    child.emitLine(JSON.stringify({ type: "ready", samplingRate: 24000 }));
    await expect(starting).resolves.toBe("omnivoice: local/model ready (24000 Hz)");
    expect(argsSeen).toEqual([["worker.py", "--model", "local/model", "--device", "cuda:0"]]);
  });

  it("writes a request line to stdin and resolves when the reply says ok", async () => {
    const { child, worker } = await startedWorker();
    open = worker;
    const pending = worker.speak("Hello [sigh]", "run/speech/1.wav", "british accent");
    await new Promise((resolve) => setImmediate(resolve));
    expect(child.requests).toEqual([{ id: 1, text: "Hello [sigh]", instruct: "british accent", out: "run/speech/1.wav" }]);
    child.emitLine(JSON.stringify({ id: 1, ok: true }));
    await expect(pending).resolves.toBeUndefined();
  });

  it("queues requests serially, writing the next only after the previous reply", async () => {
    const { child, worker } = await startedWorker();
    open = worker;
    const first = worker.speak("one", "1.wav", "x");
    const second = worker.speak("two", "2.wav", "x");
    await new Promise((resolve) => setImmediate(resolve));
    expect(child.requests).toHaveLength(1);
    child.emitLine(JSON.stringify({ id: 1, ok: true }));
    await first;
    await new Promise((resolve) => setImmediate(resolve));
    expect(child.requests).toHaveLength(2);
    child.emitLine(JSON.stringify({ id: 2, ok: true }));
    await expect(second).resolves.toBeUndefined();
  });

  it("rejects the pending, queued and future calls with the error when a reply is ok:false", async () => {
    const { child, worker } = await startedWorker();
    open = worker;
    const first = worker.speak("one", "1.wav", "x");
    const queued = worker.speak("two", "2.wav", "x");
    await new Promise((resolve) => setImmediate(resolve));
    child.emitLine(JSON.stringify({ id: 1, ok: false, error: "RuntimeError: out of memory" }));
    await expect(first).rejects.toThrow("OmniVoice worker failed: RuntimeError: out of memory");
    await expect(queued).rejects.toThrow("OmniVoice worker failed: RuntimeError: out of memory");
    await expect(worker.speak("three", "3.wav", "x")).rejects.toThrow("OmniVoice worker failed: RuntimeError: out of memory");
    expect(child.requests).toHaveLength(1);
  });

  it("rejects a call that times out and marks the worker dead", async () => {
    const child = new FakeChild();
    const worker = workerWith(child, { generationTimeoutMs: 30 });
    open = worker;
    const starting = worker.start();
    child.emitLine(JSON.stringify({ type: "ready", samplingRate: 24000 }));
    await starting;
    await expect(worker.speak("slow", "1.wav", "x")).rejects.toThrow("OmniVoice worker timed out after 30 ms");
    expect(child.killed).toBe(true);
    await expect(worker.speak("again", "2.wav", "x")).rejects.toThrow("OmniVoice worker timed out after 30 ms");
  });

  it("rejects a pending call when the worker exits", async () => {
    const { child, worker } = await startedWorker();
    open = worker;
    const pending = worker.speak("hello", "1.wav", "x");
    await new Promise((resolve) => setImmediate(resolve));
    child.crash(1);
    await expect(pending).rejects.toThrow("OmniVoice worker is not running");
    await expect(worker.speak("again", "2.wav", "x")).rejects.toThrow("OmniVoice worker is not running");
  });

  it("fails startup with the load error and names speech.python", async () => {
    const child = new FakeChild();
    const worker = workerWith(child, { startupTimeoutMs: 1000 });
    open = worker;
    const starting = worker.start();
    child.emitLine(JSON.stringify({ type: "error", error: "ModuleNotFoundError: No module named 'omnivoice'" }));
    await expect(starting).rejects.toThrow(
      "OmniVoice worker failed to start: ModuleNotFoundError: No module named 'omnivoice' (check speech.python and that OmniVoice is installed in it: pip install omnivoice)",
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
      "OmniVoice worker failed to start: exit code 1: bad python (check speech.python and that OmniVoice is installed in it: pip install omnivoice)",
    );
  });

  it("fails startup when the worker does not answer in time", async () => {
    const child = new FakeChild();
    const worker = workerWith(child, { startupTimeoutMs: 20 });
    open = worker;
    await expect(worker.start()).rejects.toThrow(
      "OmniVoice worker failed to start: timed out after 20 ms (check speech.python and that OmniVoice is installed in it: pip install omnivoice)",
    );
    expect(child.killed).toBe(true);
  });

  it("fails startup when the python command cannot be spawned", async () => {
    const worker = new OmniVoiceWorker({
      python: "no-such-python",
      model: "k2-fsa/OmniVoice",
      device: null,
      workerScript: "worker.py",
      startupTimeoutMs: 1000,
      generationTimeoutMs: 1000,
      spawnProcess: () => {
        throw new Error("spawn ENOENT");
      },
    });
    await expect(worker.start()).rejects.toThrow(
      "OmniVoice worker failed to start: spawn ENOENT (check speech.python and that OmniVoice is installed in it: pip install omnivoice)",
    );
  });
});
