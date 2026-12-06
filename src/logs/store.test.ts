import { describe, expect, it } from "vitest";
import type { TurnRecord } from "../agent/loop.js";
import { makeObservation } from "../agent/test-support.js";
import { decompressText } from "../db/compress.js";
import type { ViewerEvent } from "../viewer/events.js";
import { LogStore } from "./store.js";

const SECRET = "sk-or-test-secret-value";
const START = new Date("2026-10-01T10:00:00Z");

function openStore(secrets: readonly string[] = []): LogStore {
  return LogStore.open(":memory:", secrets);
}

function turn(seq: number, content: string): TurnRecord {
  return {
    kind: "move",
    seq,
    phase: "title",
    attempt: 1,
    model: "test-model",
    historyLength: 2,
    appended: [],
    content,
    reasoning: null,
    finishReason: "stop",
    usage: { promptTokens: 10, completionTokens: 5, reasoningTokens: 0, cachedTokens: 4, costUsd: 0.001 },
    latencyMs: 120,
    provider: "test",
    generationId: "gen-1",
    chosenActionId: "a1",
    parseError: null,
    modelError: null,
    act: { result: "ok", log: [] },
    memoryOps: [],
    memoryLoaded: [],
  };
}

function observation(seq: number, t: number): ViewerEvent {
  return { type: "observation", seq, observation: makeObservation(seq, ["a1"]), t };
}

describe("LogStore runs", () => {
  it("round-trips a run's config, summary and debug as the JSON it was given", () => {
    const store = openStore();
    store.createRun({ id: "r1", kind: "agent", startedAt: START, model: "m", framesDir: null });
    const config = { model: "m", nested: { list: [1, "two", null] } };
    store.writeConfig("r1", config);
    store.writeSummary("r1", { outcome: "run_lost", endedAt: "2026-10-01T10:05:00.000Z", requests: 3 });
    store.writeDebug("r1", { reason: "bridge_gone" });

    expect(store.readRun("r1")).toEqual({
      id: "r1",
      kind: "agent",
      startedAt: "2026-10-01T10:00:00.000Z",
      endedAt: "2026-10-01T10:05:00.000Z",
      model: "m",
      outcome: "run_lost",
      framesDir: null,
      continues: null,
      config,
      summary: { outcome: "run_lost", endedAt: "2026-10-01T10:05:00.000Z", requests: 3 },
      debug: { reason: "bridge_gone" },
    });
    expect(store.readRun("missing")).toBeNull();
    store.close();
  });

  it("keeps the summary's outcome when a later end has none", () => {
    const store = openStore();
    store.createRun({ id: "r1", kind: "agent", startedAt: START, model: null, framesDir: null });
    store.writeSummary("r1", { outcome: "run_won" });
    store.endRun("r1", new Date("2026-10-01T10:09:00Z"), null);

    const run = store.readRun("r1");
    expect(run?.outcome).toBe("run_won");
    expect(run?.endedAt).toBe("2026-10-01T10:09:00.000Z");
    store.close();
  });

  it("counts the decks taken by setup events of agent runs only, on top of the manual picks", () => {
    const store = openStore();
    store.createRun({ id: "agent-1", kind: "agent", startedAt: START, model: "m", framesDir: null });
    store.createRun({ id: "agent-2", kind: "agent", startedAt: START, model: "m", framesDir: null });
    store.createRun({ id: "smoke-1", kind: "smoke", startedAt: START, model: null, framesDir: null });
    const setup = (actionId: string): ViewerEvent => ({ type: "setup", seq: 1, actionId, label: actionId, reason: "r", t: 1 });
    store.appendEvent("agent-1", setup("deck:hearts"));
    store.appendEvent("agent-1", setup("difficulty:0"));
    store.appendEvent("agent-2", setup("deck:hearts"));
    store.appendEvent("agent-2", setup("deck:clubs"));
    store.appendEvent("smoke-1", setup("deck:clubs"));
    expect(store.readDeckCounts()).toEqual(
      new Map([
        ["hearts", 25],
        ["hearts_signature", 9],
        ["clubs", 1],
      ]),
    );
    store.close();
  });

  it("keeps turn, event and record lines in append order, exactly as written", () => {
    const store = openStore();
    store.createRun({ id: "agent-1", kind: "agent", startedAt: START, model: "m", framesDir: null });
    store.appendTurn("agent-1", turn(1, "one"));
    store.appendTurn("agent-1", turn(2, "two"));
    const first = observation(1, 100);
    const second = observation(2, 200);
    store.appendEvent("agent-1", first);
    store.appendEvent("agent-1", second);

    expect(store.readTurnLines("agent-1").map((line) => (JSON.parse(line) as TurnRecord).content)).toEqual([
      "one",
      "two",
    ]);
    expect(store.readEventLines("agent-1")).toEqual([JSON.stringify(first), JSON.stringify(second)]);
    expect(store.readRecordLines("agent-1")).toEqual([]);
    store.close();
  });

  it("stores a script turn with its run_code call and script record, and reads the turn back as written", () => {
    const store = openStore();
    store.createRun({ id: "agent-2", kind: "agent", startedAt: START, model: "m", framesDir: null });
    const scripted: TurnRecord = {
      ...turn(3, "scripted"),
      kind: "script",
      toolCalls: [{ name: "run_code", arguments: JSON.stringify({ code: "await act('a1');" }) }],
      scripts: [
        {
          callId: "call-1",
          code: "await act('a1');",
          outcome: "not_run",
          output: "the only tool is run_code",
          entries: [],
          acts: [],
          memoryOps: [],
          cpuMs: 0,
          wallMs: 0,
          hostMs: 0,
          killReason: null,
          env: { saved: [], forgot: [], notSaved: [] },
        },
      ],
    };
    store.appendTurn("agent-2", scripted);
    const [line] = store.readTurnLines("agent-2");
    expect(JSON.parse(line ?? "")).toEqual(scripted);
    store.close();
  });

  it("stores smoke records under their kind and keeps their order", () => {
    const store = openStore();
    store.createRun({ id: "smoke-1", kind: "smoke", startedAt: START, model: null, framesDir: null });
    store.appendRecord("smoke-1", { kind: "start", seed: 7 });
    store.appendRecord("smoke-1", { kind: "action", actionId: "a1" });
    store.appendRecord("smoke-1", { no: "kind" });

    expect(store.readRecordLines("smoke-1").map((line) => JSON.parse(line) as unknown)).toEqual([
      { kind: "start", seed: 7 },
      { kind: "action", actionId: "a1" },
      { no: "kind" },
    ]);
    const kinds = store.db.prepare("SELECT kind FROM records WHERE run_id = ? ORDER BY n").all("smoke-1");
    expect(kinds).toEqual([{ kind: "start" }, { kind: "action" }, { kind: "unknown" }]);
    store.close();
  });

  it("lists runs newest first with their decision counts", () => {
    const store = openStore();
    store.createRun({ id: "agent-old", kind: "agent", startedAt: new Date("2026-10-01T00:00:00Z"), model: null, framesDir: null });
    store.createRun({ id: "agent-new", kind: "agent", startedAt: new Date("2026-10-02T00:00:00Z"), model: "m", framesDir: null });
    store.createRun({ id: "smoke-x", kind: "smoke", startedAt: new Date("2026-10-03T00:00:00Z"), model: null, framesDir: null });
    store.appendEvent("agent-new", observation(1, 1));
    store.appendEvent("agent-new", observation(2, 2));
    store.appendRecord("smoke-x", { kind: "action", actionId: "a1" });
    store.appendRecord("smoke-x", { kind: "start" });

    expect(store.listRuns()).toEqual([
      { id: "smoke-x", kind: "smoke", startedAt: "2026-10-03T00:00:00.000Z", outcome: null, model: null, continues: null, decisions: 1 },
      { id: "agent-new", kind: "agent", startedAt: "2026-10-02T00:00:00.000Z", outcome: null, model: "m", continues: null, decisions: 2 },
      { id: "agent-old", kind: "agent", startedAt: "2026-10-01T00:00:00.000Z", outcome: null, model: null, continues: null, decisions: 0 },
    ]);
    store.close();
  });

  it("rolls back a transaction that throws", () => {
    const store = openStore();
    expect(() =>
      store.transaction(() => {
        store.createRun({ id: "lost", kind: "agent", startedAt: START, model: null, framesDir: null });
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(store.hasRun("lost")).toBe(false);
    store.close();
  });

  it("never stores a configured secret, in payloads or in game log text", () => {
    const store = openStore([SECRET]);
    store.createRun({ id: "r1", kind: "smoke", startedAt: START, model: null, framesDir: null });
    store.writeConfig("r1", { apiKey: SECRET, note: `key=${SECRET}` });
    store.appendRecord("r1", { kind: "start", key: SECRET });
    const writer = store.openGameLog("r1", START);
    writer.append("stderr", `error with ${SECRET}\n`);
    writer.finish(0);

    const raw = store.db.prepare("SELECT config FROM runs WHERE id = ?").get("r1") as unknown as { config: Uint8Array };
    expect(decompressText(raw.config)).toBe('{"apiKey":"[redacted]","note":"key=[redacted]"}');
    expect(store.readRecordLines("r1")[0]).not.toContain(SECRET);
    const chunk = store.db.prepare("SELECT text FROM game_log_chunks").get() as unknown as { text: string };
    expect(chunk.text).toBe("error with [redacted]\n");
    expect(store.readGameLogText(writer.id)).toBe("error with [redacted]\n");
    store.close();
  });
});

describe("LogStore continuations", () => {
  const handoff = { kind: "split", summary: "the summary", direction: null, lastScriptOutput: null, summaries: 1 };

  // An agent run that stopped at a split, with its handoff record.
  function splitRun(store: LogStore, id: string, startedAt: Date): void {
    store.createRun({ id, kind: "agent", startedAt, model: "m", framesDir: null });
    store.appendRecord(id, handoff);
    store.endRun(id, startedAt, "split");
  }

  it("migrates to version 3 and stores the run that a continuation carries on from", () => {
    const store = openStore();
    expect(Object.values(store.db.prepare("PRAGMA user_version").get() ?? {})).toEqual([3]);
    store.createRun({ id: "first", kind: "agent", startedAt: START, model: null, framesDir: null });
    store.createRun({ id: "second", kind: "agent", startedAt: START, model: null, framesDir: null, continues: "first" });

    expect(store.readRun("second")?.continues).toBe("first");
    expect(store.readRun("first")?.continues).toBeNull();
    expect(store.hasContinuation("first")).toBe(true);
    expect(store.hasContinuation("second")).toBe(false);
    store.close();
  });

  it("lists the agent runs without the continuations, which are the same game as the run they continue", () => {
    const store = openStore();
    store.createRun({ id: "first", kind: "agent", startedAt: START, model: null, framesDir: null });
    store.createRun({ id: "second", kind: "agent", startedAt: START, model: null, framesDir: null, continues: "first" });
    store.createRun({ id: "smoke-1", kind: "smoke", startedAt: START, model: null, framesDir: null });

    expect(store.listAgentRuns()).toEqual([{ id: "first" }]);
    expect(store.listRuns().find((run) => run.id === "second")?.continues).toBe("first");
    store.close();
  });

  it("finds the newest split run that no run has continued yet, following a chain of continuations", () => {
    const store = openStore();
    splitRun(store, "old", new Date("2026-10-01T00:00:00Z"));
    splitRun(store, "new", new Date("2026-10-02T00:00:00Z"));
    store.createRun({ id: "finished", kind: "agent", startedAt: new Date("2026-10-03T00:00:00Z"), model: null, framesDir: null });
    store.endRun("finished", new Date("2026-10-03T00:00:00Z"), "run_won");
    expect(store.latestOpenSplitRun()).toEqual({ id: "new" });

    store.createRun({ id: "carry", kind: "agent", startedAt: new Date("2026-10-04T00:00:00Z"), model: null, framesDir: null, continues: "new" });
    store.endRun("carry", new Date("2026-10-04T00:00:00Z"), "split");
    expect(store.latestOpenSplitRun()).toEqual({ id: "carry" });

    store.createRun({ id: "carry-old", kind: "agent", startedAt: new Date("2026-10-05T00:00:00Z"), model: null, framesDir: null, continues: "carry" });
    expect(store.latestOpenSplitRun()).toEqual({ id: "old" });

    store.createRun({ id: "old-carry", kind: "agent", startedAt: new Date("2026-10-06T00:00:00Z"), model: null, framesDir: null, continues: "old" });
    expect(store.latestOpenSplitRun()).toBeNull();
    store.close();
  });

  it("reads the last split record of a run, and null when the run wrote none", () => {
    const store = openStore();
    store.createRun({ id: "r1", kind: "agent", startedAt: START, model: null, framesDir: null });
    expect(store.readSplitRecord("r1")).toBeNull();

    store.appendRecord("r1", { ...handoff, summary: "first" });
    store.appendRecord("r1", { kind: "action", actionId: "a1" });
    store.appendRecord("r1", { ...handoff, summary: "second", summaries: 2 });
    expect(store.readSplitRecord("r1")).toEqual({ ...handoff, summary: "second", summaries: 2 });
    store.close();
  });
});

describe("LogStore game logs", () => {
  it("stores a game log's chunks in order with its exit code", () => {
    const store = openStore();
    const writer = store.openGameLog(null, START);
    expect(writer.id).toBe("game-2026-10-01T10-00-00.000Z");
    writer.append("stdout", "hello ");
    writer.append("stderr", "world");
    writer.finish(3);

    expect(store.readGameLog(writer.id)).toEqual({
      id: "game-2026-10-01T10-00-00.000Z",
      runId: null,
      startedAt: "2026-10-01T10:00:00.000Z",
      exitCode: 3,
    });
    expect(store.readGameLogText(writer.id)).toBe("hello world");
    expect(store.hasGameLog(writer.id)).toBe(true);
    expect(store.readGameLog("game-missing")).toBeNull();
    store.close();
  });

  it("lists the game logs of one run, oldest first, and no others", () => {
    const store = openStore();
    store.createRun({ id: "r1", kind: "agent", startedAt: START, model: null, framesDir: null });
    store.createRun({ id: "r2", kind: "agent", startedAt: START, model: null, framesDir: null });
    const later = store.openGameLog("r1", new Date("2026-10-01T11:00:00Z"));
    const earlier = store.openGameLog("r1", new Date("2026-10-01T10:30:00Z"));
    store.openGameLog("r2", new Date("2026-10-01T10:45:00Z"));
    store.openGameLog(null, new Date("2026-10-01T10:50:00Z"));
    expect(store.gameLogIds("r1")).toEqual([earlier.id, later.id]);
    expect(store.gameLogIds("missing")).toEqual([]);
    store.close();
  });

  it("ignores writes that arrive after the store is closed", () => {
    const store = openStore();
    const writer = store.openGameLog(null, START);
    store.close();
    expect(() => {
      writer.append("stdout", "late");
      writer.finish(0);
    }).not.toThrow();
  });

  it("imports a legacy game log as one merged chunk", () => {
    const store = openStore();
    store.importGameLog({
      id: "game-2026-09-01T09-00-00.000Z",
      startedAt: new Date("2026-09-01T09:00:00Z"),
      text: "line one\nline two\n",
      at: 1000,
    });
    expect(store.readGameLogText("game-2026-09-01T09-00-00.000Z")).toBe("line one\nline two\n");
    expect(store.db.prepare("SELECT stream FROM game_log_chunks").all()).toEqual([{ stream: "merged" }]);
    expect(store.readGameLog("game-2026-09-01T09-00-00.000Z")?.exitCode).toBeNull();
    store.close();
  });
});
