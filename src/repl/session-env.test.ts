import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cardView, encounterState, makeObservation, sideState } from "../agent/test-support.js";
import { EnvStore } from "./env-store.js";
import { type ReplSession, ReplSession as Session } from "./session.js";
import { FakeHost, memoryEnvStore, TEST_LIMITS } from "./test-support.js";

const sessions: ReplSession[] = [];
const stores: EnvStore[] = [];
const dirs: string[] = [];

// A session on the given store. Each session has its own sandbox, so a run here is a new run on the same environment.
function sessionOn(store: EnvStore, host: FakeHost = new FakeHost(makeObservation(1, ["hit"]))): ReplSession {
  const session = new Session(host, TEST_LIMITS, { store, runId: "test-run" });
  sessions.push(session);
  return session;
}

// A player's turn with one card in hand, so the state globals hold game objects.
function handHost(): FakeHost {
  return new FakeHost(
    makeObservation(1, ["hit"], {
      encounter: encounterState({ player: sideState({ hand: [cardView("010")] }) }),
    }),
  );
}

afterEach(async () => {
  for (const session of sessions.splice(0)) {
    await session.dispose();
  }
  for (const store of stores.splice(0)) {
    store.close();
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("the persistent environment across runs", () => {
  it("restores data, functions, classes and instances in a later session on the same file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "repl-session-env-"));
    dirs.push(dir);
    const path = join(dir, "repl.sqlite");
    const first = EnvStore.open(path, { maxEntryBytes: 65536, maxTotalBytes: 1048576 });
    const second = EnvStore.open(path, { maxEntryBytes: 65536, maxTotalBytes: 1048576 });
    stores.push(first, second);

    const written = await sessionOn(first).runScript(
      [
        "const xs = [1, 2];",
        "var n = 3;",
        'let s = new Map([[1, "a"]]);',
        "function double(x) { return x * 2; }",
        "class Counter { constructor() { this.n = 0; } bump() { this.n += 1; return this.n; } }",
        "const c = new Counter();",
      ].join("\n"),
    );
    expect(written.outcome).toBe("ok");
    expect(first.list().map(item => item.name).sort()).toEqual(["Counter", "c", "double", "n", "s", "xs"]);

    const restored = await sessionOn(second).runScript(
      "console.log(xs, n, s.get(1), double(4), new Counter().bump(), c.bump(), c instanceof Counter);",
    );
    // c.bump() changes c, so the sync stores it again; nothing else in the restored environment changed.
    expect(restored.output).toBe("[1, 2] 3 a 8 1 1 true\nenv: saved c (data)");
  });

  it("keeps tagged values whole: NaN, infinities, negative zero, bigints, dates, maps, sets and a $t key", async () => {
    const store = memoryEnvStore();
    stores.push(store);
    await sessionOn(store).runScript(
      "const special = { n: NaN, inf: -Infinity, z: -0, big: 5n, d: new Date(0), m: new Map([[1, 2]]), s: new Set(['a']), u: undefined, dollar: { $t: 'x' } };",
    );
    const restored = await sessionOn(store).runScript(
      "console.log(special.n, special.inf, Object.is(special.z, -0), typeof special.big, special.d.getTime(), special.m.get(1), special.s.has('a'), special.u, special.dollar.$t);",
    );
    expect(restored.output).toBe("NaN -Infinity true bigint 0 2 true undefined x");
  });

  it("forgets a name a script deletes and reports it", async () => {
    const store = memoryEnvStore();
    stores.push(store);
    await sessionOn(store).runScript("const gone = 1; const kept = 2;");
    const deleted = await sessionOn(store).runScript("delete globalThis.gone; console.log(typeof gone);");
    expect(deleted.output).toBe("undefined\nenv: forgot gone");
    expect(store.get("gone")).toBeNull();
  });

  it("removes a name with env.forget, from the global and the store", async () => {
    const store = memoryEnvStore();
    stores.push(store);
    await sessionOn(store).runScript("const kept = 2;");
    const result = await sessionOn(store).runScript("console.log(env.forget('kept'), typeof kept);");
    expect(result.output).toBe("env: forgot kept\ntrue undefined");
    expect(result.env.forgot).toEqual(["kept"]);
    expect(store.list()).toEqual([]);
  });

  it("answers false for a name that is not there, and stores nothing", async () => {
    const store = memoryEnvStore();
    stores.push(store);
    const result = await sessionOn(store).runScript("console.log(env.forget('nothing_here'));");
    expect(result.output).toBe("false");
    expect(result.env.forgot).toEqual([]);
  });

  it("reports a forgotten name once: the next script in the same session does not report it again", async () => {
    const store = memoryEnvStore();
    stores.push(store);
    const session = sessionOn(store);
    await session.runScript("const kept = 2;");
    const forgot = await session.runScript("env.forget('kept');");
    expect(forgot.output).toBe("env: forgot kept");
    const next = await session.runScript("console.log('next', typeof kept);");
    expect(next.output).toBe("next undefined");
  });

  it("lists the stored names through env.list with snake_case keys", async () => {
    const store = memoryEnvStore();
    stores.push(store);
    await sessionOn(store).runScript("const a = 1;");
    const listed = await sessionOn(store).runScript("console.log(env.list().map(entry => entry.name).join(','), typeof env.list()[0].updated_at);");
    expect(listed.output).toBe("a string");
  });
});

describe("what the environment does not store", () => {
  it("refuses a value that reaches a game object, and stores a copy of its fields", async () => {
    const store = memoryEnvStore();
    stores.push(store);
    const session = sessionOn(store, handHost());
    const first = await session.runScript("const h = hand; const ids = hand.map(card => card.id); const copy = { ...hand[0] };");
    expect(first.output).toBe("env: saved ids (data), copy (data); not saved: h (reaches a game object)");
    const again = await session.runScript("console.log('again');");
    expect(again.output).toBe("again");
  });

  it("reports a built-in function, a cycle and a symbol key with their reasons", async () => {
    const store = memoryEnvStore();
    stores.push(store);
    const result = await sessionOn(store).runScript(
      "const f = Math.max; const loop = {}; loop.self = loop; const sym = { [Symbol('k')]: 1 };",
    );
    expect(result.output).toBe("env: not saved: f (a built-in function), loop (a cycle), sym (a symbol key)");
    expect(store.list()).toEqual([]);
  });

  it("refuses an entry over the entry cap and says so", async () => {
    const store = memoryEnvStore();
    stores.push(store);
    const result = await sessionOn(store).runScript("const big = 'x'.repeat(70000);");
    expect(result.output).toBe("env: not saved: big (over the entry cap of 65536 bytes)");
    expect(store.get("big")).toBeNull();
  });

  it("refuses a name the script may not declare", async () => {
    const result = await sessionOn(memoryEnvStore()).runScript("const __repl_env = 1;");
    expect(result.outcome).toBe("compile_error");
  });
});

describe("restore failures", () => {
  it("reports a stored entry that cannot be restored, marks it broken and keeps it", async () => {
    const store = memoryEnvStore();
    stores.push(store);
    store.commit([{ name: "broken_fn", kind: "function", source: "function (" }], [], "old-run");
    const result = await sessionOn(store).runScript("console.log('ok');");
    expect(result.output.split("\n")[0]).toMatch(/^env: restore failed: broken_fn \(/);
    expect(result.output).toContain("ok");
    expect(store.get("broken_fn")?.broken).toBe(true);
  });
});
