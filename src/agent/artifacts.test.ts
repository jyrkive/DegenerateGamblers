import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LogStore } from "../logs/store.js";
import type { ViewerEvent } from "../viewer/events.js";
import { RunArtifacts, readGitCommit, runDirName } from "./artifacts.js";
import type { TurnRecord } from "./loop.js";
import { makeObservation } from "./test-support.js";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SECRET = "sk-or-test-secret-value";
const NOW = new Date("2026-10-16T08:30:03.123Z");
const RUN_ID = "20261016T083003Z-1";

let root = "";

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dndg-agent-artifacts-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function create(store: LogStore): RunArtifacts {
  return RunArtifacts.create({ store, outputRoot: root, now: NOW, runIndex: 1, model: "test-model" });
}

function turn(content: string | null, provider: string | null = null): TurnRecord {
  return {
    kind: "move",
    seq: 1,
    phase: "title",
    attempt: 1,
    model: "test-model",
    historyLength: 2,
    structuredOutput: true,
    appended: [],
    content,
    reasoning: null,
    finishReason: "stop",
    usage: null,
    latencyMs: null,
    provider,
    generationId: "gen-1",
    chosenActionId: null,
    parseError: null,
    modelError: null,
    act: { result: "not_attempted" },
    memoryOps: [],
    memoryLoaded: [],
  };
}

describe("runDirName", () => {
  it("names the folder by UTC timestamp and run index", () => {
    expect(runDirName(new Date("2026-10-16T08:30:03.123Z"), 2)).toBe("20261016T083003Z-2");
  });
});

describe("RunArtifacts", () => {
  it("creates the run row under the folder name and the frames folder", () => {
    const store = LogStore.open(":memory:", []);
    const artifacts = create(store);
    expect(artifacts.id).toBe(RUN_ID);
    expect(artifacts.dir).toBe(join(root, RUN_ID));
    expect(store.readRun(RUN_ID)).toMatchObject({
      kind: "agent",
      startedAt: NOW.toISOString(),
      model: "test-model",
      framesDir: join(root, RUN_ID, "frames"),
    });
    store.close();
  });

  it("never stores the secret in any record", async () => {
    const store = LogStore.open(":memory:", [SECRET]);
    const artifacts = create(store);
    await artifacts.writeConfig({ note: `key ${SECRET}` });
    await artifacts.appendTurn(turn(SECRET));
    await artifacts.appendEvent({ type: "notice", seq: 1, text: `key ${SECRET}`, t: 1 });
    await artifacts.writeSummary({ message: SECRET, endedAt: NOW.toISOString() });
    await artifacts.writeDebug({ message: SECRET });

    const run = store.readRun(RUN_ID);
    expect(JSON.stringify(run)).not.toContain(SECRET);
    expect(JSON.stringify(run)).toContain("[redacted]");
    expect(store.readTurnLines(RUN_ID)[0]).not.toContain(SECRET);
    expect(store.readEventLines(RUN_ID)[0]).not.toContain(SECRET);
    store.close();
  });

  it("writes the config only once per run", async () => {
    const store = LogStore.open(":memory:", []);
    const artifacts = create(store);
    await artifacts.writeConfig({ runIndex: 1 });
    await expect(artifacts.writeConfig({ runIndex: 1 })).rejects.toThrow(/already written/);
    store.close();
  });

  it("keeps the turns in order", async () => {
    const store = LogStore.open(":memory:", []);
    const artifacts = create(store);
    await artifacts.appendTurn(turn("first"));
    await artifacts.appendTurn(turn("second"));
    expect(store.readTurnLines(RUN_ID).map((line) => (JSON.parse(line) as TurnRecord).content)).toEqual([
      "first",
      "second",
    ]);
    store.close();
  });

  it("keeps the viewer events in order", async () => {
    const store = LogStore.open(":memory:", []);
    const artifacts = create(store);
    const notice = { type: "notice", seq: 1, text: "hello", t: 1 } as ViewerEvent;
    const observed = { type: "observation", seq: 2, observation: makeObservation(2, ["a1"]), t: 2 } as ViewerEvent;
    await artifacts.appendEvent(notice);
    await artifacts.appendEvent(observed);
    expect(store.readEventLines(RUN_ID)).toEqual([JSON.stringify(notice), JSON.stringify(observed)]);
    store.close();
  });

  it("saves a decision's game frame as frames/<seq>.png", async () => {
    const store = LogStore.open(":memory:", []);
    const artifacts = create(store);
    await artifacts.saveFrame(7, new Uint8Array([137, 80, 78, 71]));
    const saved = await readFile(join(artifacts.dir, "frames", "7.png"));
    expect([...saved]).toEqual([137, 80, 78, 71]);
    store.close();
  });

  it("stores the serving provider and generation id on each turn", async () => {
    const store = LogStore.open(":memory:", []);
    const artifacts = create(store);
    await artifacts.appendTurn(turn("reply", "Io Net"));
    expect(JSON.parse(store.readTurnLines(RUN_ID)[0] ?? "")).toMatchObject({ provider: "Io Net", generationId: "gen-1" });
    store.close();
  });

  it("rejects a write to a closed store instead of throwing synchronously", async () => {
    const store = LogStore.open(":memory:", []);
    const artifacts = create(store);
    store.close();
    await expect(artifacts.writeSummary({})).rejects.toThrow();
  });
});

describe("readGitCommit", () => {
  it("returns the HEAD commit of this repository", async () => {
    expect(await readGitCommit(REPO_ROOT)).toMatch(/^[0-9a-f]{40}$/);
  });

  it("returns null outside a repository", async () => {
    expect(await readGitCommit(root)).toBeNull();
  });
});
