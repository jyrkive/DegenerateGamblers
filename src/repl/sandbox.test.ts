import { afterEach, describe, expect, it } from "vitest";
import { transformScript } from "./transform.js";
import { probeSandbox, Sandbox, type HostApi, type RunLimits, type SandboxOptions } from "./sandbox.js";

const LIMITS: RunLimits = { cpuMs: 1000, wallMs: 10000 };

// Strict-mode bodies the way the session produces them. The transform itself is tested in transform.test.ts.
function bodyOf(code: string): string {
  const result = transformScript(code, new Set());
  if (!result.ok) {
    throw new Error(JSON.stringify(result.diagnostics));
  }
  return result.body;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

const open: Sandbox[] = [];

function create(host: HostApi, options: Partial<Pick<SandboxOptions, "prelude" | "memoryLimitMb" | "onRecreate" | "untimedAsync">> = {}): Sandbox {
  const sandbox = Sandbox.create({ memoryLimitMb: 64, prelude: "", host, ...options });
  open.push(sandbox);
  return sandbox;
}

afterEach(async () => {
  for (const sandbox of open.splice(0)) {
    await sandbox.dispose();
  }
});

describe("Sandbox", () => {
  it("round-trips a sync and an async host call as JSON", async () => {
    const sandbox = create({
      sync: { add: (args) => (args[0] as number) + (args[1] as number) },
      async: { echo: (args) => Promise.resolve({ got: args[0], again: args[1] }) },
    });
    const result = await sandbox.run(
      bodyOf("const sum = __host.callSync('add', 2, 3); globalThis.sum = sum; globalThis.echoed = await __host.callAsync('echo', { a: [1, null] }, 'x');"),
      LIMITS,
    );
    expect(result).toMatchObject({ outcome: "ok", recreated: false, unawaitedHostCalls: 0 });
    const check = await sandbox.run(bodyOf("if (globalThis.sum !== 5 || globalThis.echoed.got.a[1] !== null || globalThis.echoed.again !== 'x') throw new Error('bad round trip');"), LIMITS);
    expect(check.outcome).toBe("ok");
  });

  it("keeps the order of interleaved sync and awaited async calls as the guest made them", async () => {
    const seen: string[] = [];
    const sandbox = create({
      sync: { log: (args) => void seen.push(`log:${String(args[0])}`) },
      async: {
        act: async (args) => {
          await sleep(Number(args[0]) === 1 ? 30 : 0);
          seen.push(`act:${String(args[0])}`);
          return null;
        },
      },
    });
    const result = await sandbox.run(
      bodyOf(`
        __host.callSync("log", "a");
        await __host.callAsync("act", 1);
        __host.callSync("log", "b");
        await __host.callAsync("act", 2);
        __host.callSync("log", "c");
      `),
      LIMITS,
    );
    expect(result.outcome).toBe("ok");
    expect(seen).toEqual(["log:a", "act:1", "log:b", "act:2", "log:c"]);
  });

  it("kills a CPU loop and runs the next script in a fresh isolate with the prelude installed", async () => {
    const sandbox = create({ sync: {}, async: {} }, { prelude: "globalThis.prelude_marker = 'installed';" });
    const first = await sandbox.run(bodyOf("globalThis.before_kill = 1; while (true) {}"), { cpuMs: 300, wallMs: 10000 });
    expect(first).toMatchObject({ outcome: "killed", killReason: "cpu", recreated: false });
    expect(first.cpuMs).toBeGreaterThanOrEqual(300);
    const generationAfterKill = sandbox.generation;

    const next = await sandbox.run(
      bodyOf("if (globalThis.prelude_marker !== 'installed') throw new Error('no prelude'); if ('before_kill' in globalThis) throw new Error('state survived');"),
      LIMITS,
    );
    expect(next).toMatchObject({ outcome: "ok", recreated: true });
    expect(sandbox.generation).toBe(generationAfterKill + 1);
  });

  it("does not count the time a script waits for a host call against its CPU cap", async () => {
    const sandbox = create({ sync: {}, async: { wait: async (args) => { await sleep(Number(args[0])); return "waited"; } } }, { untimedAsync: new Set(["wait"]) });
    const result = await sandbox.run(bodyOf("globalThis.got = await __host.callAsync('wait', 2000);"), { cpuMs: 500, wallMs: 10000 });
    expect(result.outcome).toBe("ok");
    expect(result.wallMs).toBeGreaterThanOrEqual(1900);
    expect(result.hostMs).toBeGreaterThanOrEqual(1900);
    expect(result.cpuMs).toBeLessThan(500);
  });

  it("counts a timed host call against the wall limit, and an untimed one not", async () => {
    const sandbox = create({
      sync: {},
      async: {
        wait: async (args) => {
          await sleep(Number(args[0]));
          return "waited";
        },
        tick: async () => {
          await sleep(50);
          return null;
        },
      },
    }, { untimedAsync: new Set(["wait"]) });
    const untimed = await sandbox.run(bodyOf("await __host.callAsync('wait', 1500);"), { cpuMs: 500, wallMs: 300 });
    expect(untimed.outcome).toBe("ok");
    const timed = await sandbox.run(bodyOf("for (;;) await __host.callAsync('tick');"), { cpuMs: 5000, wallMs: 300 });
    expect(timed).toMatchObject({ outcome: "killed", killReason: "wall" });
  });

  it("kills a memory blow-up with killReason memory and recovers on the next run", async () => {
    const sandbox = create({ sync: {}, async: {} }, { memoryLimitMb: 8 });
    const first = await sandbox.run(bodyOf("const keep = []; for (;;) keep.push(new Array(100000).fill(1));"), LIMITS);
    expect(first).toMatchObject({ outcome: "killed", killReason: "memory" });
    const next = await sandbox.run(bodyOf("globalThis.alive = 1;"), LIMITS);
    expect(next).toMatchObject({ outcome: "ok", recreated: true });
  });

  it("rejects an assignment to a global that the prelude made non-writable", async () => {
    const sandbox = create({ sync: {}, async: {} }, {
      prelude: "Object.defineProperty(globalThis, 'frozen_global', { value: 1, writable: false, configurable: false });",
    });
    const result = await sandbox.run(bodyOf("frozen_global = 2;"), LIMITS);
    expect(result).toMatchObject({ outcome: "error", error: { name: "TypeError" } });
  });

  it("waits for an async host call the script did not await, and counts it", async () => {
    let finished = false;
    const sandbox = create({
      sync: {},
      async: {
        slow: async () => {
          await sleep(300);
          finished = true;
          return "done";
        },
      },
    });
    const result = await sandbox.run(bodyOf("__host.callAsync('slow').then(() => { globalThis.late_flag = true; });"), LIMITS);
    expect(result).toMatchObject({ outcome: "ok", unawaitedHostCalls: 1 });
    expect(finished).toBe(true);
    const check = await sandbox.run(bodyOf("if (globalThis.late_flag !== true) throw new Error('continuation did not run');"), LIMITS);
    expect(check.outcome).toBe("ok");
  });

  it("returns a guest exception as outcome error with its name, message and stack", async () => {
    const sandbox = create({ sync: {}, async: {} });
    const result = await sandbox.run(bodyOf("await Promise.resolve(); throw new RangeError('boom');"), LIMITS);
    expect(result.outcome).toBe("error");
    expect(result.error?.name).toBe("RangeError");
    expect(result.error?.message).toBe("boom");
    expect(result.error?.stack).toContain("RangeError");
    expect(result.killReason).toBeUndefined();
  });

  it("turns a host error into a guest error that keeps the host name", async () => {
    const sandbox = create({
      sync: { deny: () => { throw Object.assign(new Error("denied here"), { name: "HostDenied" }); } },
      async: {
        refuse: async () => {
          await sleep(0);
          throw Object.assign(new Error("refused here"), { name: "HostRefused" });
        },
      },
    });
    const sync = await sandbox.run(bodyOf("__host.callSync('deny');"), LIMITS);
    expect(sync).toMatchObject({ outcome: "error", error: { name: "HostDenied", message: "denied here" } });
    const async = await sandbox.run(bodyOf("await __host.callAsync('refuse');"), LIMITS);
    expect(async).toMatchObject({ outcome: "error", error: { name: "HostRefused", message: "refused here" } });
    const survived = await sandbox.run(bodyOf("globalThis.still = 1;"), LIMITS);
    expect(survived).toMatchObject({ outcome: "ok", recreated: false });
  });

  it("runs onRecreate before the body, in every new isolate, and after a kill the restored state is back", async () => {
    let restores = 0;
    const sandbox = create({ sync: {}, async: {} }, {
      onRecreate: async (restore) => {
        restores += 1;
        await restore(bodyOf("globalThis.restored = 7;"));
      },
    });
    expect(await sandbox.run(bodyOf("if (globalThis.restored !== 7) throw new Error('not restored');"), LIMITS)).toMatchObject({ outcome: "ok" });
    expect(restores).toBe(1);
    await sandbox.run(bodyOf("while (true) {}"), { cpuMs: 200, wallMs: 10000 });
    const after = await sandbox.run(bodyOf("if (globalThis.restored !== 7) throw new Error('not restored');"), LIMITS);
    expect(after).toMatchObject({ outcome: "ok", recreated: true });
    expect(restores).toBe(2);
  });

  it("kills a script that is still running after a host call it did not await", async () => {
    const sandbox = create({ sync: {}, async: { slow: async () => { await sleep(200); return null; } } });
    const result = await sandbox.run(bodyOf("__host.callAsync('slow'); while (true) {}"), { cpuMs: 200, wallMs: 10000 });
    expect(result).toMatchObject({ outcome: "killed", killReason: "cpu" });
    const next = await sandbox.run(bodyOf("globalThis.ok_after = 1;"), LIMITS);
    expect(next.outcome).toBe("ok");
  });
});

describe("probeSandbox", () => {
  it("passes under the test runner, which starts its workers with the flag", () => {
    expect(probeSandbox()).toEqual({ ok: true });
  });

  it("reports the missing flag without creating an isolate", () => {
    const saved = process.execArgv.splice(0);
    try {
      const probe = probeSandbox();
      expect(probe.ok).toBe(false);
      if (!probe.ok) {
        expect(probe.reason).toContain("--no-node-snapshot");
      }
    } finally {
      process.execArgv.push(...saved);
    }
  });
});
