import { describe, expect, it } from "vitest";
import type { JsonRecord } from "../protocol/index.js";
import { HIDDEN_PILES, modelObservation, pileView } from "./model-view.js";
import { cardView, encounterState, makeObservation, runState, sideState } from "./test-support.js";

const SHOW_ALL = { decks: true, piles: true, sleeve: true };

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
    const hidden = modelObservation(observation, HIDDEN_PILES);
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
    const hidden = modelObservation(observation, HIDDEN_PILES);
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
    const hidden = modelObservation(observation, HIDDEN_PILES);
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
    const sameView = modelObservation(same, HIDDEN_PILES);
    expect(sameView.run).not.toHaveProperty("relics");
    expect(sameView.run).not.toHaveProperty("luckyCharms");

    const differing = makeObservation(6, [], {
      run: runState("Floor 1", 1, { relics: [relic("r1"), relic("r2")] }),
      encounter: encounterState({ player: sideState({ relics: [relic("r1")] }) }),
    });
    expect(modelObservation(differing, HIDDEN_PILES).run).toMatchObject({ relics: [{ id: "r1" }, { id: "r2" }] });

    const outside = makeObservation(7, [], { run: runState("Floor 1", 1, { relics: [relic("r1")] }) });
    expect(modelObservation(outside, HIDDEN_PILES).run).toMatchObject({ relics: [{ id: "r1" }] });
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
    modelObservation(observation, HIDDEN_PILES);
    expect(JSON.stringify(observation)).toBe(before);
  });
});

describe("pileView", () => {
  it("shows the deck with its count and no sorting note", () => {
    const observation = makeObservation(9, [], {
      run: runState("Floor 1", 1, { deck: [cardView("c1"), cardView("c2")] }),
    });
    const view = pileView(observation, "deck");
    expect(view).toEqual({
      ok: true,
      count: 2,
      text: [
        "## Deck (2 cards)",
        "```json",
        JSON.stringify([
          { id: "c1", name: "card c1", suit: "hearts", value: 5, x: 1 },
          { id: "c2", name: "card c2", suit: "hearts", value: 5, x: 1 },
        ]),
        "```",
      ].join("\n"),
    });
  });

  it("notes that a draw pile is sorted and not in draw order, with the count", () => {
    const observation = makeObservation(10, [], {
      encounter: encounterState({ player: sideState({ drawPile: [cardView("p1")] }) }),
    });
    const view = pileView(observation, "draw_pile");
    expect(view).toMatchObject({ ok: true, count: 1 });
    expect(view.ok && view.text.split("\n")[0]).toBe("## Draw pile (1 card, sorted, not in draw order)");
  });

  it("names the opponent's draw pile, and sends an empty one with the shuffle sentence", () => {
    const observation = makeObservation(11, [], {
      encounter: encounterState({ opponentSide: sideState({ drawPile: [] }) }),
    });
    const view = pileView(observation, "opponent_draw_pile");
    expect(view).toEqual({
      ok: true,
      count: 0,
      text: [
        "## Opponent draw pile (0 cards, sorted, not in draw order)",
        "```json",
        "[]",
        "```",
        "A hit shuffles the discard pile into the draw pile.",
      ].join("\n"),
    });
  });

  it("shows the sleeve in the hand's order, with no sorting note or shuffle line", () => {
    const observation = makeObservation(17, [], {
      encounter: encounterState({
        player: sideState({ hand: [cardView("h2"), cardView("h1")] }),
      }),
    });
    expect(pileView(observation, "sleeve")).toEqual({
      ok: true,
      count: 2,
      text: [
        "## Sleeve (2 cards)",
        "```json",
        JSON.stringify([
          { id: "h2", name: "card h2", suit: "hearts", value: 5, x: 1 },
          { id: "h1", name: "card h1", suit: "hearts", value: 5, x: 1 },
        ]),
        "```",
      ].join("\n"),
    });
  });

  it("shows both discard piles in reverse of the order the bridge sends", () => {
    const observation = makeObservation(16, [], {
      encounter: encounterState({
        player: sideState({ discardPile: [cardView("d1"), cardView("d2")] }),
        opponentSide: sideState({ discardPile: [cardView("o1"), cardView("o2")] }),
      }),
    });
    const ids = (pile: "discard_pile" | "opponent_discard_pile"): string[] => {
      const result = pileView(observation, pile);
      if (!result.ok) {
        throw new Error(result.error);
      }
      return [...result.text.matchAll(/"id":"(\w+)"/g)].map((match) => match[1] ?? "");
    };
    expect(ids("discard_pile")).toEqual(["d2", "d1"]);
    expect(ids("opponent_discard_pile")).toEqual(["o2", "o1"]);
    const shown = modelObservation(observation, { decks: false, piles: true, sleeve: false });
    expect(shown.encounter).toMatchObject({
      player: { discardPile: [{ id: "d2" }, { id: "d1" }] },
      opponentSide: { discardPile: [{ id: "o2" }, { id: "o1" }] },
    });
    expect(observation.encounter?.player.discardPile.map((card) => (card as { id: string }).id)).toEqual(["d1", "d2"]);
  });

  it("shows a discard pile with its count and neither the sorting note nor the shuffle line, even when empty", () => {
    const observation = makeObservation(16, [], {
      encounter: encounterState({
        player: sideState({ discardPile: [cardView("d1"), cardView("d2")] }),
        opponentSide: sideState({ discardPile: [] }),
      }),
    });
    expect(pileView(observation, "discard_pile")).toEqual({
      ok: true,
      count: 2,
      text: [
        "## Discard pile (2 cards)",
        "```json",
        JSON.stringify([
          { id: "d2", name: "card d2", suit: "hearts", value: 5, x: 1 },
          { id: "d1", name: "card d1", suit: "hearts", value: 5, x: 1 },
        ]),
        "```",
      ].join("\n"),
    });
    expect(pileView(observation, "opponent_discard_pile")).toEqual({
      ok: true,
      count: 0,
      text: ["## Opponent discard pile (0 cards)", "```json", "[]", "```"].join("\n"),
    });
  });

  it("shows the opponent's deck with hidden cards and no sorting note", () => {
    const observation = makeObservation(12, [], {
      encounter: encounterState({
        opponent: { name: "Foe", roomId: "foe", standsAt: null, deck: [{ hidden: true }] },
      }),
    });
    const view = pileView(observation, "opponent_deck");
    expect(view).toEqual({
      ok: true,
      count: 1,
      text: ["## Opponent deck (1 card)", "```json", '[{"hidden":true}]', "```"].join("\n"),
    });
  });

  it("refuses the deck when no run is in progress", () => {
    expect(pileView(makeObservation(13, []), "deck")).toEqual({
      ok: false,
      error: "the deck is not shown: no run is in progress.",
    });
  });

  it("refuses the draw piles, the discard piles and the opponent's deck outside an encounter", () => {
    const observation = makeObservation(14, []);
    expect(pileView(observation, "draw_pile")).toEqual({
      ok: false,
      error: "the draw pile is shown only during an encounter.",
    });
    expect(pileView(observation, "sleeve")).toEqual({
      ok: false,
      error: "the sleeve is shown only during an encounter.",
    });
    expect(pileView(observation, "discard_pile")).toEqual({
      ok: false,
      error: "the discard pile is shown only during an encounter.",
    });
    expect(pileView(observation, "opponent_discard_pile")).toEqual({
      ok: false,
      error: "the opponent discard pile is shown only during an encounter.",
    });
    expect(pileView(observation, "opponent_deck")).toEqual({
      ok: false,
      error: "the opponent deck is shown only during an encounter.",
    });
  });

  it("refuses a draw pile that is hidden right now, as the Moon's is", () => {
    const observation = makeObservation(15, [], {
      encounter: encounterState({ player: sideState({ drawPile: null }) }),
    });
    expect(pileView(observation, "draw_pile")).toEqual({
      ok: false,
      error: "the draw pile is hidden right now, so it cannot be viewed.",
    });
  });
});
