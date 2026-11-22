import { describe, expect, it } from "vitest";
import type { JsonRecord } from "../protocol/index.js";
import { modelObservation } from "./model-view.js";
import { cardView, encounterState, makeObservation, runState, sideState } from "./test-support.js";

const SHOW_ALL = { decks: true, piles: true, sleeve: true };
const HIDDEN = { decks: false, piles: false, sleeve: false };

// The record at a path of keys in a model view. The path must lead to records.
function recordAt(view: JsonRecord, ...path: string[]): JsonRecord {
  let current = view;
  for (const key of path) {
    const next = current[key];
    if (typeof next !== "object" || next === null || Array.isArray(next)) {
      throw new Error(`no record at ${path.join(".")}`);
    }
    current = next;
  }
  return current;
}

function relic(id: string): { id: string; name: string; text: string; clickable: boolean } {
  return { id, name: `relic ${id}`, text: "", clickable: false };
}

describe("modelObservation", () => {
  it("keeps a card's id, name, suit, value and x, and drops the values a plain card shows", () => {
    const observation = makeObservation(1, [], { run: runState("Floor 1", 1, { deck: [cardView("c1")] }) });
    const view = modelObservation(observation, SHOW_ALL);
    expect(view.run).toMatchObject({ deck: [{ id: "c1", name: "card c1", suit: "hearts", value: 5, x: 1 }] });
    expect(JSON.stringify(view)).not.toContain("foil");
    expect(JSON.stringify(view)).not.toContain("flags");
  });

  it("keeps the values a card shows when they are not the defaults", () => {
    const card = cardView("c2", { foil: true, text: "Bold", flags: ["locked"] });
    const observation = makeObservation(2, [], { run: runState("Floor 1", 1, { deck: [card] }) });
    expect(modelObservation(observation, SHOW_ALL).run).toMatchObject({
      deck: [{ id: "c2", name: "card c2", suit: "hearts", value: 5, x: 1, foil: true, text: "Bold", flags: ["locked"] }],
    });
  });

  it("removes the decks unless the options show them, with nothing in their place", () => {
    const observation = makeObservation(3, [], {
      run: runState("Floor 1", 1, { deck: [cardView("c1")] }),
      encounter: encounterState({
        opponent: { name: "Foe", roomId: "foe", standsAt: null, deck: [cardView("o1")] },
      }),
    });
    const hidden = modelObservation(observation, HIDDEN);
    expect(hidden.run).not.toHaveProperty("deck");
    expect(recordAt(hidden, "encounter", "opponent")).toMatchObject({ name: "Foe", roomId: "foe" });
    expect(recordAt(hidden, "encounter", "opponent")).not.toHaveProperty("deck");
    expect(JSON.stringify(hidden)).not.toContain('"deck"');

    const shown = modelObservation(observation, { decks: true, piles: false, sleeve: false });
    expect(shown.run).toMatchObject({ deck: [{ id: "c1" }] });
    expect(shown.encounter).toMatchObject({ opponent: { deck: [{ id: "o1", name: "card o1" }] } });
  });

  it("removes both draw piles and both discard piles unless shown, never shows drawCount, and keeps nextDraw", () => {
    const next = cardView("n1");
    const observation = makeObservation(4, [], {
      encounter: encounterState({
        player: sideState({
          drawPile: [cardView("p1")],
          discardPile: [cardView("p2")],
          drawCount: 1,
          nextDraw: next,
        }),
        opponentSide: sideState({
          drawPile: [cardView("q1"), cardView("q2")],
          discardPile: [cardView("q3")],
          drawCount: 2,
          nextDraw: null,
        }),
      }),
    });
    const hidden = modelObservation(observation, HIDDEN);
    expect(hidden.encounter).toMatchObject({
      player: { nextDraw: { id: "n1" } },
      opponentSide: { nextDraw: null },
    });
    for (const side of ["player", "opponentSide"]) {
      expect(recordAt(hidden, "encounter", side)).not.toHaveProperty("drawPile");
      expect(recordAt(hidden, "encounter", side)).not.toHaveProperty("discardPile");
      expect(recordAt(hidden, "encounter", side)).not.toHaveProperty("drawCount");
    }

    const shown = modelObservation(observation, { decks: false, piles: true, sleeve: true });
    expect(shown.encounter).toMatchObject({
      player: { drawPile: [{ id: "p1" }], discardPile: [{ id: "p2" }], nextDraw: { id: "n1" } },
      opponentSide: { drawPile: [{ id: "q1" }, { id: "q2" }], discardPile: [{ id: "q3" }] },
    });
    expect(JSON.stringify(shown)).not.toContain("drawCount");
  });

  it("removes the player's sleeve unless shown, and never the foe's hand", () => {
    const observation = makeObservation(3, [], {
      encounter: encounterState({
        player: sideState({ hand: [cardView("h1")] }),
        opponentSide: sideState({ hand: [cardView("o1")] }),
      }),
    });
    const hidden = modelObservation(observation, HIDDEN);
    expect(recordAt(hidden, "encounter", "player")).not.toHaveProperty("hand");
    expect(recordAt(hidden, "encounter", "opponentSide")).toMatchObject({ hand: [{ id: "o1" }] });

    const shown = modelObservation(observation, { decks: false, piles: false, sleeve: true });
    expect(shown.encounter).toMatchObject({
      player: { hand: [{ id: "h1" }] },
      opponentSide: { hand: [{ id: "o1" }] },
    });
  });

  it("lists a relic or charm once: the run's copy goes when the encounter's player side lists the same ids", () => {
    const charm = { id: 3, name: "charm 3", x: 1, text: "" };
    const same = makeObservation(5, [], {
      run: runState("Floor 1", 1, { relics: [relic("r1")], luckyCharms: [charm] }),
      encounter: encounterState({ player: sideState({ relics: [relic("r1")], luckyCharms: [{ ...charm, clickable: false }] }) }),
    });
    const sameView = modelObservation(same, HIDDEN);
    expect(sameView.run).not.toHaveProperty("relics");
    expect(sameView.run).not.toHaveProperty("luckyCharms");

    const differing = makeObservation(6, [], {
      run: runState("Floor 1", 1, { relics: [relic("r1"), relic("r2")] }),
      encounter: encounterState({ player: sideState({ relics: [relic("r1")] }) }),
    });
    expect(modelObservation(differing, HIDDEN).run).toMatchObject({ relics: [{ id: "r1" }, { id: "r2" }] });

    const outside = makeObservation(7, [], { run: runState("Floor 1", 1, { relics: [relic("r1")] }) });
    expect(modelObservation(outside, HIDDEN).run).toMatchObject({ relics: [{ id: "r1" }] });
  });

  it("drops the floor's rooms and events, which only the director reads", () => {
    const observation = makeObservation(9, [], {
      run: runState("Lounge", 1, {
        floorRooms: [{ id: "event_stay", name: "Stay a Night", type: "event" }, null],
        floorEvents: [{ id: "event_drink", name: "Have a Drink", type: "event" }],
      }),
    });
    const view = modelObservation(observation, SHOW_ALL);
    expect(view.run).not.toHaveProperty("floorRooms");
    expect(view.run).not.toHaveProperty("floorEvents");
    expect(JSON.stringify(view)).not.toContain("floorRooms");
    expect(JSON.stringify(view)).not.toContain("floorEvents");
    expect(observation.run?.floorRooms).toHaveLength(2);
    expect(observation.run?.floorEvents).toHaveLength(1);
  });

  it("does not change the observation it is given", () => {
    const observation = makeObservation(8, [], {
      run: runState("Floor 1", 1, { deck: [cardView("c1", { foil: false, text: "", flags: [] })] }),
      encounter: encounterState({ player: sideState({ drawPile: [cardView("p1")], drawCount: 1 }) }),
    });
    const before = JSON.stringify(observation);
    modelObservation(observation, HIDDEN);
    expect(JSON.stringify(observation)).toBe(before);
  });
});

describe("modelObservation and optionActions", () => {
  it("strips the decision's optionActions, which only the REPL host reads", () => {
    const observation = makeObservation(1, ["reward:0"], {
      decision: {
        phase: "reward",
        prompt: "Pick one",
        actions: [{ id: "reward:0", label: "Take it" }],
        options: [{ name: "Pick", text: "Keep it" }],
        optionActions: ["reward:0"],
      },
    });
    const decision = recordAt(modelObservation(observation, HIDDEN), "decision");
    expect(decision).not.toHaveProperty("optionActions");
    expect(decision.options).toBeDefined();
  });
});
