import { describe, expect, it } from "vitest";
import { LogStore } from "../logs/store.js";
import { countPick, historyFromRows, picksOfRun, scanChoiceHistory } from "./history.js";
import type { ViewerEvent } from "../viewer/events.js";
import { makeObservation } from "../agent/test-support.js";
import type { Observation } from "../protocol/observation.js";

const START = new Date("2026-10-01T10:00:00Z");

function openStore(): LogStore {
  return LogStore.open(":memory:", []);
}

// A run with the given events, stored as the agent loop would store them.
function storeRun(store: LogStore, id: string, events: readonly ViewerEvent[]): void {
  store.createRun({ id, kind: "agent", startedAt: START, model: "m", framesDir: null });
  for (const event of events) {
    store.appendEvent(id, event);
  }
}

// An observation on a charm reward screen, offering the given charms.
function charmScreen(seq: number, charms: readonly { id: string; name: string }[]): Observation {
  return makeObservation(seq, charms.map((charm, index) => `charm:${String(index)}`), {
    phase: "event",
    decision: {
      phase: "event",
      prompt: "Choose a lucky charm.",
      actions: charms.map((charm, index) => ({ id: `charm:${String(index)}`, label: `Take ${charm.name}` })),
      options: charms.map((charm) => ({ name: charm.name, text: "" })),
      offers: charms.map((charm) => ({ kind: "charm", id: charm.id, name: charm.name })),
    },
  });
}

function observationEvent(seq: number, observation: Observation): ViewerEvent {
  return { type: "observation", seq, observation, t: 1 };
}

function answerEvent(seq: number, actionId: string): ViewerEvent {
  return { type: "answer", seq, actionId, label: actionId, invalid: null, t: 1 };
}

function actEvent(seq: number, accepted: boolean): ViewerEvent {
  return { type: "act_result", seq, accepted, refusal: null, text: null, lines: [], entries: [], t: 1 };
}

describe("scanChoiceHistory", () => {
  it("counts the choices a run offered and the one it took", () => {
    const store = openStore();
    storeRun(store, "r1", [
      observationEvent(1, charmScreen(1, [{ id: "4", name: "Dream Catcher" }, { id: "41", name: "Shooting Star" }])),
      answerEvent(1, "charm:1"),
      actEvent(1, true),
    ]);
    const scan = scanChoiceHistory(store);
    expect(scan.runIds).toEqual(["r1"]);
    expect(scan.picks).toEqual([
      { runId: "r1", kind: "charm", name: "Dream Catcher", id: "4", offered: true, taken: false },
      { runId: "r1", kind: "charm", name: "Shooting Star", id: "41", offered: true, taken: true },
    ]);
    store.close();
  });

  it("does not count a choice whose action was refused, because nothing was taken", () => {
    const store = openStore();
    storeRun(store, "r1", [
      observationEvent(1, charmScreen(1, [{ id: "4", name: "Dream Catcher" }])),
      answerEvent(1, "charm:0"),
      actEvent(1, false),
    ]);
    expect(scanChoiceHistory(store).picks).toEqual([
      { runId: "r1", kind: "charm", name: "Dream Catcher", id: "4", offered: true, taken: false },
    ]);
    store.close();
  });

  it("counts a run once, even when it is scanned again", () => {
    const store = openStore();
    storeRun(store, "r1", [
      observationEvent(1, charmScreen(1, [{ id: "4", name: "Dream Catcher" }])),
      answerEvent(1, "charm:0"),
      actEvent(1, true),
    ]);
    const first = scanChoiceHistory(store);
    store.writeChoicePicks(first.runIds, first.picks);
    const second = scanChoiceHistory(store);
    expect(second.runIds).toEqual([]);
    expect(second.picks).toEqual([]);
    expect(store.readChoicePicks()).toHaveLength(1);
    store.close();
  });

  it("ignores the runs that are not agent runs", () => {
    const store = openStore();
    store.createRun({ id: "s1", kind: "smoke", startedAt: START, model: null, framesDir: null });
    expect(scanChoiceHistory(store).runIds).toEqual([]);
    store.close();
  });
});

describe("picksOfRun", () => {
  it("counts the same choice again when the screen comes up a second time", () => {
    const store = openStore();
    storeRun(store, "r1", [
      observationEvent(1, charmScreen(1, [{ id: "4", name: "Dream Catcher" }])),
      answerEvent(1, "charm:0"),
      actEvent(1, true),
      observationEvent(2, charmScreen(2, [{ id: "4", name: "Dream Catcher" }])),
      answerEvent(2, "charm:0"),
      actEvent(2, true),
    ]);
    expect(picksOfRun(store, "r1")).toHaveLength(2);
    store.close();
  });
});

describe("historyFromRows", () => {
  it("adds the rows of the runs up into the totals of each choice", () => {
    const history = historyFromRows(
      [
        { kind: "charm", name: "Dream Catcher", id: "4", offered: 3, taken: 2 },
        { kind: "charm", name: "Dream Catcher", id: "4", offered: 1, taken: 1 },
        { kind: "charm", name: "Shooting Star", id: "41", offered: 2, taken: 0 },
      ],
      4,
    );
    expect(history.runs).toBe(4);
    expect(history.stats.get("charm")?.get("Dream Catcher")).toMatchObject({ offered: 4, taken: 3, id: "4" });
    expect(history.stats.get("charm")?.get("Shooting Star")).toMatchObject({ offered: 2, taken: 0 });
  });

  it("leaves out a kind the harness does not track", () => {
    const history = historyFromRows([{ kind: "card", name: "x", id: "", offered: 1, taken: 1 }], 1);
    expect(history.stats.size).toBe(0);
  });
});

describe("countPick", () => {
  it("counts a pick of the run now playing, so the agent sees its own counts", () => {
    const history = historyFromRows([], 3);
    countPick(history, { runId: "r1", kind: "charm", name: "Dream Catcher", id: "4", offered: true, taken: true });
    expect(history.stats.get("charm")?.get("Dream Catcher")).toMatchObject({ offered: 1, taken: 1 });
  });
});
