import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { importLogs, type ImportSources } from "./import.js";
import { LogStore } from "./store.js";

const SECRET = "sk-or-test-secret-value";
const AGENT_ID = "20261016T083003Z-1";
const SMOKE_ID = "smoke-2026-10-16T08-30-03.123Z";
const GAME_ID = "game-2026-10-16T08-30-04.000Z";

// A turn and an event as the runs wrote them. The turn file ends with a partly written line, as a crash leaves it.
const TURN_LINE = JSON.stringify({
  kind: "move",
  seq: 1,
  phase: "title",
  attempt: 1,
  chosenActionId: "a1",
  usage: { promptTokens: 10, completionTokens: 5, cachedTokens: 0, costUsd: 0.01 },
  latencyMs: 50,
});
const NOTICE_LINE = JSON.stringify({ type: "notice", seq: 1, text: "hello", t: 1 });
const ACTION_LINE = JSON.stringify({ kind: "action", actionId: "a1" });

function writeTree(root: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
}

describe("importLogs", () => {
  let folder: string;
  let sources: ImportSources;

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "dndg-import-"));
    sources = {
      agentRunsDir: join(folder, "agent-runs"),
      runsDir: join(folder, "runs"),
      logsDir: join(folder, "logs"),
    };
    writeTree(folder, {
      [`agent-runs/${AGENT_ID}/config.json`]: JSON.stringify({
        startedAt: "2026-10-16T08:30:03.000Z",
        config: { model: "model-a" },
      }),
      [`agent-runs/${AGENT_ID}/turns.jsonl`]: `${TURN_LINE}\n{"kind":"move","se`,
      [`agent-runs/${AGENT_ID}/events.jsonl`]: `${NOTICE_LINE}\n`,
      [`agent-runs/${AGENT_ID}/summary.json`]: JSON.stringify({ outcome: "lost", endedAt: "2026-10-16T08:40:00.000Z" }),
      [`agent-runs/${AGENT_ID}/frames/1.png`]: "",
      [`runs/${SMOKE_ID}.jsonl`]: `${ACTION_LINE}\nnot json\n`,
      [`runs/notes.txt`]: "not a run",
      [`logs/${GAME_ID}.log`]: "game text\n",
      [`logs/readme.md`]: "not a game log",
    });
  });

  afterEach(() => {
    rmSync(folder, { recursive: true, force: true });
  });

  it("imports the agent run, the labelled run and the game log, and reports what it did", async () => {
    const store = LogStore.open(":memory:", []);
    const report = await importLogs(store, sources);
    expect(report).toEqual({
      agentRuns: 1,
      labelledRuns: 1,
      gameLogs: 1,
      alreadyStored: 0,
      invalidLines: 2,
      notes: ["notes.txt: not a smoke or event-test record; left out"],
    });

    expect(store.readRun(AGENT_ID)).toMatchObject({
      kind: "agent",
      startedAt: "2026-10-16T08:30:03.000Z",
      endedAt: "2026-10-16T08:40:00.000Z",
      model: "model-a",
      outcome: "lost",
      framesDir: join(sources.agentRunsDir, AGENT_ID, "frames"),
    });
    expect(store.readTurnLines(AGENT_ID)).toHaveLength(1);
    expect(store.readEventLines(AGENT_ID)).toHaveLength(1);

    expect(store.readRun(SMOKE_ID)).toMatchObject({
      kind: "smoke",
      startedAt: "2026-10-16T08:30:03.123Z",
      model: null,
      framesDir: null,
    });
    expect(store.readRecordLines(SMOKE_ID)).toHaveLength(1);

    expect(store.readGameLog(GAME_ID)).toMatchObject({ runId: null, exitCode: null });
    expect(store.readGameLogText(GAME_ID)).toBe("game text\n");
    store.close();
  });

  it("imports only what the database does not have when run again", async () => {
    const store = LogStore.open(":memory:", []);
    await importLogs(store, sources);
    const second = await importLogs(store, sources);
    expect(second).toEqual({
      agentRuns: 0,
      labelledRuns: 0,
      gameLogs: 0,
      alreadyStored: 3,
      invalidLines: 0,
      notes: ["notes.txt: not a smoke or event-test record; left out"],
    });
    expect(store.readTurnLines(AGENT_ID)).toHaveLength(1);
    expect(store.readGameLogText(GAME_ID)).toBe("game text\n");
    store.close();
  });

  it("scrubs the configured secrets from the imported config and game log", async () => {
    writeTree(folder, {
      [`agent-runs/${AGENT_ID}/config.json`]: JSON.stringify({ config: { model: "model-a", note: SECRET } }),
      [`logs/${GAME_ID}.log`]: `key ${SECRET}\n`,
    });
    const store = LogStore.open(":memory:", [SECRET]);
    await importLogs(store, sources);
    expect(JSON.stringify(store.readRun(AGENT_ID))).not.toContain(SECRET);
    expect(JSON.stringify(store.readRun(AGENT_ID))).toContain("[redacted]");
    expect(store.readGameLogText(GAME_ID)).toBe("key [redacted]\n");
    store.close();
  });

  it("keeps a run whose config is not JSON, and notes the file", async () => {
    const configPath = join(sources.agentRunsDir, AGENT_ID, "config.json");
    writeFileSync(configPath, "{oops");
    const store = LogStore.open(":memory:", []);
    const report = await importLogs(store, sources);
    expect(report.agentRuns).toBe(1);
    expect(report.notes).toContain(`${configPath}: not JSON; left out of the run`);
    expect(store.readRun(AGENT_ID)).toMatchObject({ config: null, model: null, outcome: "lost" });
    store.close();
  });

  it("imports nothing and reports nothing from folders that do not exist", async () => {
    const store = LogStore.open(":memory:", []);
    const report = await importLogs(store, {
      agentRunsDir: join(folder, "missing-a"),
      runsDir: join(folder, "missing-b"),
      logsDir: join(folder, "missing-c"),
    });
    expect(report).toEqual({
      agentRuns: 0,
      labelledRuns: 0,
      gameLogs: 0,
      alreadyStored: 0,
      invalidLines: 0,
      notes: [],
    });
    expect(store.listRuns()).toEqual([]);
    store.close();
  });
});
