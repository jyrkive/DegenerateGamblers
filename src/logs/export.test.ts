import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TurnRecord } from "../agent/loop.js";
import { exportRun } from "./export.js";
import { importLogs } from "./import.js";
import { LogStore } from "./store.js";

const AGENT_ID = "20261016T083003Z-1";
const SMOKE_ID = "smoke-2026-10-16T08-30-03.123Z";

function turn(): TurnRecord {
  return {
    kind: "move",
    seq: 1,
    phase: "title",
    attempt: 1,
    model: "model-a",
    historyLength: 2,
    structuredOutput: true,
    appended: [],
    content: "{}",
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

// An agent run with every part the store keeps for one.
function storeAgentRun(store: LogStore): void {
  store.createRun({ id: AGENT_ID, kind: "agent", startedAt: new Date("2026-10-16T08:30:03Z"), model: "model-a", framesDir: null });
  store.writeConfig(AGENT_ID, { startedAt: "2026-10-16T08:30:03.000Z", config: { model: "model-a" } });
  store.appendTurn(AGENT_ID, turn());
  store.appendEvent(AGENT_ID, { type: "notice", seq: 1, text: "hello", t: 1 });
  store.writeSummary(AGENT_ID, { outcome: "lost", endedAt: "2026-10-16T08:40:00.000Z" });
}

describe("exportRun", () => {
  let folder: string;

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "dndg-export-"));
  });

  afterEach(() => {
    rmSync(folder, { recursive: true, force: true });
  });

  it("writes the parts a run has, in the layout of the files before the database", async () => {
    const store = LogStore.open(":memory:", []);
    storeAgentRun(store);
    const written = await exportRun(store, AGENT_ID, folder);
    expect(written).toEqual(["config.json", "turns.jsonl", "events.jsonl", "summary.json"]);
    expect(readdirSync(folder).sort()).toEqual(["config.json", "events.jsonl", "summary.json", "turns.jsonl"]);

    expect(JSON.parse(readFileSync(join(folder, "config.json"), "utf8"))).toEqual({
      startedAt: "2026-10-16T08:30:03.000Z",
      config: { model: "model-a" },
    });
    const turnLines = readFileSync(join(folder, "turns.jsonl"), "utf8").split("\n").filter((line) => line !== "");
    expect(turnLines).toHaveLength(1);
    expect(JSON.parse(turnLines[0] ?? "")).toMatchObject({ chosenActionId: "a1" });
    store.close();
  });

  it("writes only the records of a smoke run", async () => {
    const store = LogStore.open(":memory:", []);
    store.createRun({ id: SMOKE_ID, kind: "smoke", startedAt: new Date("2026-10-16T08:30:03Z"), model: null, framesDir: null });
    store.appendRecord(SMOKE_ID, { kind: "action", actionId: "a1" });
    expect(await exportRun(store, SMOKE_ID, folder)).toEqual(["records.jsonl"]);
    expect(readdirSync(folder)).toEqual(["records.jsonl"]);
    store.close();
  });

  it("writes an exported run that imports back into another database unchanged", async () => {
    const store = LogStore.open(":memory:", []);
    storeAgentRun(store);
    // The import reads the run from a folder named by its id, so the export goes to <root>/<id>.
    const root = join(folder, "agent-runs");
    await exportRun(store, AGENT_ID, join(root, AGENT_ID));

    const other = LogStore.open(":memory:", []);
    const missing = join(folder, "missing");
    await importLogs(other, { agentRunsDir: root, runsDir: missing, logsDir: missing });
    expect(other.readTurnLines(AGENT_ID)).toEqual(store.readTurnLines(AGENT_ID));
    expect(other.readEventLines(AGENT_ID)).toEqual(store.readEventLines(AGENT_ID));
    expect(other.readRun(AGENT_ID)).toMatchObject({
      config: store.readRun(AGENT_ID)?.config,
      summary: store.readRun(AGENT_ID)?.summary,
      outcome: "lost",
    });
    other.close();
    store.close();
  });

  it("refuses a run the database does not have", async () => {
    const store = LogStore.open(":memory:", []);
    await expect(exportRun(store, "no-such-run", folder)).rejects.toThrow(/no run no-such-run/);
    store.close();
  });
});
