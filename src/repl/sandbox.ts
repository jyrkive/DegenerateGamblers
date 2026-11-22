import ivm from "isolated-vm";

// The only module that imports isolated-vm. A script runs in its own isolate, which lives across runs until a limit
// kills it. A kill disposes the isolate, and the next run builds a fresh one with the prelude installed again.
// Host calls cross the boundary as JSON. A host call never rejects: a failure comes back as an error envelope, and the
// guest throws it, so no host promise is left unhandled.

export type HostSyncHandler = (args: unknown[]) => unknown;
export type HostAsyncHandler = (args: unknown[]) => Promise<unknown>;

export interface HostApi {
  sync: Record<string, HostSyncHandler>;
  async: Record<string, HostAsyncHandler>;
}

// Runs one body in the fresh isolate. The body's failure ends the restore with the result, so the caller can report it.
export type GuestRestore = (body: string) => Promise<void>;

export interface SandboxOptions {
  memoryLimitMb: number;
  prelude: string;
  host: HostApi;
  // Called each time a new isolate is built with the prelude installed, the first one included, before the body runs.
  onRecreate?: (restore: GuestRestore) => Promise<void>;
  // Async handlers whose time does not count against the wall limit (an act waits on the game, not on the script). Every
  // other async handler counts, so a polling loop that sleeps or observes still reaches the limit.
  untimedAsync?: ReadonlySet<string>;
}

export interface RunLimits {
  cpuMs: number;
  wallMs: number;
}

export interface ScriptError {
  name: string;
  message: string;
  stack: string;
}

export type KillReason = "cpu" | "wall" | "memory";

export interface ScriptRunResult {
  outcome: "ok" | "error" | "killed";
  error?: ScriptError;
  killReason?: KillReason;
  cpuMs: number;
  wallMs: number;
  hostMs: number;
  unawaitedHostCalls: number;
  // True when the isolate was rebuilt because an earlier run was killed, so the guest state before this run is gone.
  recreated: boolean;
}

export type ProbeResult = { ok: true } | { ok: false; reason: string };

const SNAPSHOT_FLAG = "--no-node-snapshot";
const POLL_MS = 10;
const HOST_SYNC = "__hostSync";
const HOST_ASYNC = "__hostAsync";

// Runs before the prelude. It keeps the two host references in its own closure, removes their globals, and defines
// __host: a frozen, non-writable object with callSync and callAsync. Both take a call name and its arguments, which
// travel as JSON, and the host envelope { ok, value | error } is unwrapped here.
const BOOTSTRAP = `(() => {
  const syncRef = globalThis.__hostSync;
  const asyncRef = globalThis.__hostAsync;
  delete globalThis.__hostSync;
  delete globalThis.__hostAsync;
  // The name is set in the constructor, so the stack the host reads carries it.
  class HostError extends Error {
    constructor(name, message) {
      super(message);
      this.name = name;
    }
  }
  const unwrap = (raw) => {
    const envelope = JSON.parse(raw);
    if (envelope.ok) return envelope.value;
    throw new HostError(envelope.error.name, envelope.error.message);
  };
  const host = Object.freeze({
    callSync: (name, ...args) =>
      unwrap(syncRef.applySync(undefined, [name, JSON.stringify(args)], { arguments: { copy: true }, result: { copy: true } })),
    callAsync: (name, ...args) =>
      asyncRef
        .apply(undefined, [name, JSON.stringify(args)], { arguments: { copy: true }, result: { promise: true, copy: true } })
        .then(unwrap),
  });
  Object.defineProperty(globalThis, "__host", { value: host, writable: false, enumerable: false, configurable: false });
})();`;

interface LiveIsolate {
  isolate: ivm.Isolate;
  context: ivm.Context;
}

// Thrown by a restore whose body did not finish ok, so the run returns that body's result.
class RestoreFailed extends Error {
  readonly result: ScriptRunResult;

  constructor(result: ScriptRunResult) {
    super("the restore did not finish ok");
    this.result = result;
  }
}

// Accumulates the time during which at least one of a group of calls is running.
class BusyClock {
  private totalNs = 0n;
  private running = 0;
  private sinceNs = 0n;

  enter(): void {
    if (this.running === 0) {
      this.sinceNs = process.hrtime.bigint();
    }
    this.running += 1;
  }

  leave(): void {
    this.running -= 1;
    if (this.running === 0) {
      this.totalNs += process.hrtime.bigint() - this.sinceNs;
    }
  }

  // The time so far, the span of the calls still running included.
  elapsedNs(): bigint {
    return this.running === 0 ? this.totalNs : this.totalNs + (process.hrtime.bigint() - this.sinceNs);
  }
}

// The clock of one run: wall time, host time, the untimed async host calls (their time does not count against the wall
// limit) and the async host calls still pending.
class RunClock {
  private readonly startNs = process.hrtime.bigint();
  private syncNs = 0n;
  private readonly asyncBusy = new BusyClock();
  private readonly untimedBusy = new BusyClock();
  private nextId = 0;
  readonly pending = new Map<number, Promise<string>>();

  elapsedNs(): bigint {
    return process.hrtime.bigint() - this.startNs;
  }

  addSyncNs(ns: bigint): void {
    this.syncNs += ns;
  }

  // Time inside the untimed async host calls, the calls still running included.
  untimedNs(): bigint {
    return this.untimedBusy.elapsedNs();
  }

  hostNs(): bigint {
    return this.syncNs + this.asyncBusy.elapsedNs();
  }

  // Registers a call. The returned promise leaves pending when it settles, so pending is the set of unfinished calls.
  startAsync(work: Promise<string>, untimed: boolean): Promise<string> {
    const id = this.nextId;
    this.nextId += 1;
    this.asyncBusy.enter();
    if (untimed) {
      this.untimedBusy.enter();
    }
    const call = work.finally(() => {
      this.pending.delete(id);
      this.asyncBusy.leave();
      if (untimed) {
        this.untimedBusy.leave();
      }
    });
    this.pending.set(id, call);
    return call;
  }
}

export class Sandbox {
  private readonly options: SandboxOptions;
  private readonly syncHandlers: ReadonlyMap<string, HostSyncHandler>;
  private readonly asyncHandlers: ReadonlyMap<string, HostAsyncHandler>;
  private readonly untimedAsync: ReadonlySet<string>;
  private live: LiveIsolate | null = null;
  private activeRun: RunClock | null = null;
  private builds = 0;
  // Set when a kill discarded the isolate, until the next isolate is built.
  private stateLost = false;
  private disposed = false;
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(options: SandboxOptions) {
    this.options = options;
    this.syncHandlers = new Map(Object.entries(options.host.sync));
    this.asyncHandlers = new Map(Object.entries(options.host.async));
    this.untimedAsync = options.untimedAsync ?? new Set<string>();
  }

  static create(options: SandboxOptions): Sandbox {
    return new Sandbox(options);
  }

  // The number of isolates built so far.
  get generation(): number {
    return this.builds;
  }

  // Runs one body (the output of transformScript) in the run's isolate. Runs go one at a time, in call order.
  run(body: string, limits: RunLimits): Promise<ScriptRunResult> {
    return this.enqueue(() => this.runOnce(body, limits));
  }

  dispose(): Promise<void> {
    return this.enqueue(() => {
      this.disposed = true;
      this.discard(false);
      return Promise.resolve();
    });
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async runOnce(body: string, limits: RunLimits): Promise<ScriptRunResult> {
    if (this.disposed) {
      throw new Error("the sandbox is disposed");
    }
    const recreated = this.stateLost;
    if (this.live === null) {
      this.live = this.build();
      this.stateLost = false;
      if (this.options.onRecreate !== undefined) {
        try {
          await this.options.onRecreate((restoreBody) => this.restore(restoreBody, limits, recreated));
        } catch (error: unknown) {
          if (error instanceof RestoreFailed) {
            return error.result;
          }
          return failedResult(error, recreated);
        }
      }
    }
    return this.execute(body, limits, recreated);
  }

  private async restore(body: string, limits: RunLimits, recreated: boolean): Promise<void> {
    const result = await this.execute(body, limits, recreated);
    if (result.outcome !== "ok") {
      throw new RestoreFailed(result);
    }
  }

  private build(): LiveIsolate {
    const isolate = new ivm.Isolate({ memoryLimit: this.options.memoryLimitMb });
    try {
      const context = isolate.createContextSync();
      context.global.setSync(HOST_SYNC, new ivm.Reference((name: unknown, args: unknown) => this.syncCall(name, args)));
      context.global.setSync(HOST_ASYNC, new ivm.Reference((name: unknown, args: unknown) => this.asyncCall(name, args)));
      // The prelude reads the capabilities while it installs, so host calls are allowed during the build.
      this.activeRun = new RunClock();
      try {
        context.evalSync(BOOTSTRAP);
        context.evalSync(this.options.prelude);
      } finally {
        this.activeRun = null;
      }
      this.builds += 1;
      return { isolate, context };
    } catch (error: unknown) {
      isolate.dispose();
      throw error;
    }
  }

  // Disposes the live isolate. A lost isolate means the next run rebuilds it and reports recreated.
  private discard(lost: boolean): void {
    const live = this.live;
    this.live = null;
    if (lost) {
      this.stateLost = true;
    }
    if (live !== null && !live.isolate.isDisposed) {
      live.isolate.dispose();
    }
  }

  private syncCall(name: unknown, argsJson: unknown): string {
    const run = this.activeRun;
    if (run === null) {
      return errorEnvelope(new Error("no script is running"));
    }
    const started = process.hrtime.bigint();
    try {
      const handler = lookupHandler(this.syncHandlers, name);
      return encodeSync(() => handler(parseArgs(argsJson)));
    } finally {
      run.addSyncNs(process.hrtime.bigint() - started);
    }
  }

  private asyncCall(name: unknown, argsJson: unknown): Promise<string> {
    const run = this.activeRun;
    if (run === null) {
      return Promise.resolve(errorEnvelope(new Error("no script is running")));
    }
    const untimed = typeof name === "string" && this.untimedAsync.has(name);
    return run.startAsync(this.settleAsync(name, argsJson), untimed);
  }

  private async settleAsync(name: unknown, argsJson: unknown): Promise<string> {
    try {
      const handler = lookupHandler(this.asyncHandlers, name);
      return JSON.stringify({ ok: true, value: (await handler(parseArgs(argsJson))) ?? null });
    } catch (error: unknown) {
      return errorEnvelope(error);
    }
  }

  // Runs a body in the live isolate under the watchdog. The watchdog polls the isolate's CPU time, which does not
  // count time spent waiting for host calls, and its wall time minus the time inside untimed async host calls.
  private async execute(body: string, limits: RunLimits, recreated: boolean): Promise<ScriptRunResult> {
    const live = this.live;
    if (live === null) {
      throw new Error("no isolate is alive");
    }
    const { isolate, context } = live;
    const clock = new RunClock();
    const baseCpuNs = isolate.cpuTime;
    const cpuLimitNs = BigInt(Math.round(limits.cpuMs * 1_000_000));
    const wallLimitNs = BigInt(Math.round(limits.wallMs * 1_000_000));
    const state: { killReason: KillReason | null; cpuNs: bigint } = { killReason: null, cpuNs: 0n };
    const kill = (reason: KillReason): void => {
      state.killReason = reason;
      this.discard(true);
    };
    const watchdog = setInterval(() => {
      if (state.killReason !== null || isolate.isDisposed) {
        return;
      }
      state.cpuNs = isolate.cpuTime - baseCpuNs;
      if (state.cpuNs > cpuLimitNs) {
        kill("cpu");
      } else if (clock.elapsedNs() - clock.untimedNs() > wallLimitNs) {
        kill("wall");
      }
    }, POLL_MS);

    let failure: ScriptError | null = null;
    let unawaited = 0;
    this.activeRun = clock;
    try {
      await context.eval(body, { promise: true });
      // The script has settled. Calls it started and did not await are still pending: wait for them, then let the
      // isolate run the continuations they resolve.
      unawaited = clock.pending.size;
      if (unawaited > 0) {
        await Promise.allSettled([...clock.pending.values()]);
        await context.eval("0", { promise: true });
      }
    } catch (error: unknown) {
      failure = toScriptError(error);
    } finally {
      clearInterval(watchdog);
      this.activeRun = null;
    }
    if (state.killReason === null && isolate.isDisposed) {
      // Only a kill disposes the isolate, so a disposed one here ran out of memory.
      state.killReason = "memory";
      this.discard(true);
    }
    const cpuNs = isolate.isDisposed ? state.cpuNs : isolate.cpuTime - baseCpuNs;
    const killReason = state.killReason;
    const result: ScriptRunResult = {
      outcome: killReason !== null ? "killed" : failure !== null ? "error" : "ok",
      cpuMs: nsToMs(cpuNs),
      wallMs: nsToMs(clock.elapsedNs()),
      hostMs: nsToMs(clock.hostNs()),
      unawaitedHostCalls: unawaited,
      recreated,
    };
    if (killReason !== null) {
      result.killReason = killReason;
    } else if (failure !== null) {
      result.error = failure;
    }
    return result;
  }
}

// Checks that the process can create isolates: the flag must be on, and a tiny isolate must build.
export function probeSandbox(): ProbeResult {
  const flagged = process.execArgv.includes(SNAPSHOT_FLAG) || (process.env.NODE_OPTIONS ?? "").includes(SNAPSHOT_FLAG);
  if (!flagged) {
    return { ok: false, reason: `Node was started without ${SNAPSHOT_FLAG}; isolated-vm needs it` };
  }
  try {
    const isolate = new ivm.Isolate({ memoryLimit: 8 });
    try {
      isolate.createContextSync();
    } finally {
      isolate.dispose();
    }
    return { ok: true };
  } catch (error: unknown) {
    return { ok: false, reason: `isolated-vm could not create an isolate: ${errorText(error)}` };
  }
}

function lookupHandler<T>(handlers: ReadonlyMap<string, T>, name: unknown): T {
  const handler = typeof name === "string" ? handlers.get(name) : undefined;
  if (handler === undefined) {
    throw new Error(`unknown host call: ${String(name)}`);
  }
  return handler;
}

function parseArgs(argsJson: unknown): unknown[] {
  if (typeof argsJson !== "string") {
    return [];
  }
  const parsed: unknown = JSON.parse(argsJson);
  return Array.isArray(parsed) ? parsed : [];
}

function encodeSync(compute: () => unknown): string {
  try {
    return JSON.stringify({ ok: true, value: compute() ?? null });
  } catch (error: unknown) {
    return errorEnvelope(error);
  }
}

function errorEnvelope(error: unknown): string {
  const described = error instanceof Error ? { name: error.name, message: error.message } : { name: "Error", message: String(error) };
  return JSON.stringify({ ok: false, error: described });
}

function toScriptError(error: unknown): ScriptError {
  if (error instanceof Error) {
    return { name: error.name, message: error.message, stack: error.stack ?? "" };
  }
  return { name: "Error", message: String(error), stack: "" };
}

function failedResult(error: unknown, recreated: boolean): ScriptRunResult {
  return {
    outcome: "error",
    error: toScriptError(error),
    cpuMs: 0,
    wallMs: 0,
    hostMs: 0,
    unawaitedHostCalls: 0,
    recreated,
  };
}

function nsToMs(ns: bigint): number {
  return Number(ns / 1000n) / 1000;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
