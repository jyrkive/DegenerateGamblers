import { describe, expect, it } from "vitest";
import { cardView, encounterState, makeObservation, sideState } from "../agent/test-support.js";
import type { Observation, SideState } from "../protocol/index.js";
import { type AbilityRequest, ACTIVATABLE_CHARM_IDS, ACTIVATABLE_RELIC_IDS, EXPLOITABLE_CARD_IDS, unavailableReason } from "./abilities.js";

const OFFERED = ["hit", "stand"];
const SUFFIX = "; offered: hit, stand";

// An encounter with the given sides. The player has 1 Advantage unless a test says otherwise.
function encounterWith(player: Partial<SideState> = {}, opponent: Partial<SideState> = {}): Observation {
  return makeObservation(1, OFFERED, {
    encounter: encounterState({
      player: sideState({ advantage: 1, ...player }),
      opponentSide: sideState(opponent),
    }),
  });
}

function reasonFor(request: AbilityRequest, observation: Observation): string {
  return unavailableReason(request, observation, OFFERED);
}

describe("the static sets", () => {
  it("has the 39 exploitable cards, and the relic and charm ids", () => {
    expect(EXPLOITABLE_CARD_IDS).toHaveLength(39);
    expect(new Set(EXPLOITABLE_CARD_IDS).size).toBe(39);
    expect(EXPLOITABLE_CARD_IDS).toContain("319");
    expect(ACTIVATABLE_RELIC_IDS).toEqual(["001", "002"]);
    expect(ACTIVATABLE_CHARM_IDS).toEqual([48]);
  });
});

describe("unavailableReason", () => {
  it("names the phase when the action belongs to another phase", () => {
    const observation = makeObservation(1, OFFERED, { phase: "room_choice" });
    expect(reasonFor({ kind: "play", index: 0 }, observation)).toBe("the action belongs to another phase (now room_choice)" + SUFFIX);
  });

  it("says none when nothing is offered", () => {
    const observation = encounterWith({ hand: [cardView("001", { foil: true })] });
    expect(unavailableReason({ kind: "play", index: 0 }, observation, [])).toBe("not offered now; offered: none");
  });

  it("falls back to the generic message when no reason shows", () => {
    const observation = encounterWith({ hand: [cardView("001", { foil: true })] });
    expect(reasonFor({ kind: "play", index: 0 }, observation)).toBe("not offered now" + SUFFIX);
  });

  it("names a card that is not in the hand", () => {
    expect(reasonFor({ kind: "play", index: 3 }, encounterWith())).toBe("that card is not in your hand" + SUFFIX);
  });

  it("names Jimbo's block once the play pile holds 5 cards", () => {
    const pile = [cardView("300"), cardView("001"), cardView("002"), cardView("003"), cardView("004")];
    const observation = encounterWith({ hand: [cardView("010")], playPile: pile });
    expect(reasonFor({ kind: "play", index: 0 }, observation)).toBe(
      "Jimbo (300) blocks sleeve play while your play pile holds 5 or more cards" + SUFFIX,
    );
  });

  it("names the Advantage a non-foil sleeve card costs", () => {
    const observation = encounterWith({ hand: [cardView("010")], advantage: 0 });
    expect(reasonFor({ kind: "play", index: 0 }, observation)).toBe("a non-foil sleeve card costs 1 Advantage and you have none" + SUFFIX);
  });

  it("asks no Advantage of a foil sleeve card", () => {
    const observation = encounterWith({ hand: [cardView("010", { foil: true })], advantage: 0 });
    expect(reasonFor({ kind: "play", index: 0 }, observation)).toBe("not offered now" + SUFFIX);
  });

  it("names Dark Mage's value condition, and leaves it open when a card is hidden", () => {
    const low = encounterWith({ hand: [cardView("152")], playPile: [cardView("a", { value: 3 })] });
    expect(reasonFor({ kind: "play", index: 0 }, low)).toBe("Dark Mage needs a card of value 7 or more in your play pile" + SUFFIX);
    const met = encounterWith({ hand: [cardView("152")], playPile: [cardView("a", { value: 8 })] });
    expect(reasonFor({ kind: "play", index: 0 }, met)).toBe("not offered now" + SUFFIX);
    const hidden = encounterWith({ hand: [cardView("152")], playPile: [{ hidden: true }] });
    expect(reasonFor({ kind: "play", index: 0 }, hidden)).toBe("not offered now" + SUFFIX);
  });

  it("names Official Trump Card's 5 chips", () => {
    expect(reasonFor({ kind: "play", index: 0 }, encounterWith({ hand: [cardView("162")], chips: 4 }))).toBe(
      "Official Trump Card needs 5 chips" + SUFFIX,
    );
    expect(reasonFor({ kind: "play", index: 0 }, encounterWith({ hand: [cardView("162")], chips: 5 }))).toBe("not offered now" + SUFFIX);
  });

  it("names King of Space and Time's Jack", () => {
    const none = encounterWith({ hand: [cardView("238")], playPile: [cardView("002")] });
    expect(reasonFor({ kind: "play", index: 0 }, none)).toBe("King of Space and Time needs a Jack in your play pile" + SUFFIX);
    const jack = encounterWith({ hand: [cardView("238")], playPile: [cardView("011")] });
    expect(reasonFor({ kind: "play", index: 0 }, jack)).toBe("not offered now" + SUFFIX);
  });

  it("names Ace in the Hole's score condition only when the score is shown", () => {
    const off = encounterWith({ hand: [cardView("251")], score: 15, maxScore: 21 });
    expect(reasonFor({ kind: "play", index: 0 }, off)).toBe(
      "Ace in the Hole needs your score one below or one above the maximum" + SUFFIX,
    );
    const near = encounterWith({ hand: [cardView("251")], score: 20, maxScore: 21 });
    expect(reasonFor({ kind: "play", index: 0 }, near)).toBe("not offered now" + SUFFIX);
    const hiddenScore = encounterWith({ hand: [cardView("251")], score: null, maxScore: 21 });
    expect(reasonFor({ kind: "play", index: 0 }, hiddenScore)).toBe("not offered now" + SUFFIX);
  });

  it("names the Advantage an exploit costs", () => {
    const observation = encounterWith({ advantage: 0 }, { playPile: [cardView("073")] });
    expect(reasonFor({ kind: "exploit", zone: "foe_play_pile", index: 0 }, observation)).toBe(
      "exploit costs 1 Advantage and you have none" + SUFFIX,
    );
  });

  it("names Time Card's 9 or 5, looked for in the owner's pile", () => {
    const low = encounterWith({}, { playPile: [cardView("172", { value: 3 })] });
    expect(reasonFor({ kind: "exploit", zone: "foe_play_pile", index: 0 }, low)).toBe(
      "Time Card needs a 9 or a 5 in its owner's play pile" + SUFFIX,
    );
    const met = encounterWith({ playPile: [cardView("172"), cardView("x", { value: 9 })] });
    expect(reasonFor({ kind: "exploit", zone: "play_pile", index: 0 }, met)).toBe("not offered now" + SUFFIX);
  });

  it("names Lockpicking's locked card, looked for in both piles", () => {
    const none = encounterWith({ playPile: [cardView("216")] }, { playPile: [cardView("z")] });
    expect(reasonFor({ kind: "exploit", zone: "play_pile", index: 0 }, none)).toBe(
      "Lockpicking needs a locked card in either play pile" + SUFFIX,
    );
    const locked = encounterWith({ playPile: [cardView("216")] }, { playPile: [cardView("z", { flags: ["locked"] })] });
    expect(reasonFor({ kind: "exploit", zone: "play_pile", index: 0 }, locked)).toBe("not offered now" + SUFFIX);
  });

  it("names Fake ID's 21 chips, in the owner's side", () => {
    const low = encounterWith({ chips: 30 }, { playPile: [cardView("319")], chips: 20 });
    expect(reasonFor({ kind: "exploit", zone: "foe_play_pile", index: 0 }, low)).toBe("Fake ID needs 21 chips" + SUFFIX);
    const enough = encounterWith({ chips: 0 }, { playPile: [cardView("319")], chips: 21 });
    expect(reasonFor({ kind: "exploit", zone: "foe_play_pile", index: 0 }, enough)).toBe("not offered now" + SUFFIX);
  });

  it("is generic for a hidden exploit target, and names a missing one", () => {
    const hidden = encounterWith({}, { playPile: [{ hidden: true }] });
    expect(reasonFor({ kind: "exploit", zone: "foe_play_pile", index: 0 }, hidden)).toBe("not offered now" + SUFFIX);
    const missing = encounterWith({}, { playPile: [] });
    expect(reasonFor({ kind: "exploit", zone: "foe_play_pile", index: 0 }, missing)).toBe(
      "that card is not in that play pile" + SUFFIX,
    );
  });

  it("names Bargaining Chip's 10 chips", () => {
    const relic = { id: "001", name: "Bargaining Chip", text: "", clickable: true };
    const low = encounterWith({ chips: 9, relics: [relic] });
    expect(reasonFor({ kind: "activate_relic", index: 0 }, low)).toBe("Bargaining Chip needs 10 chips" + SUFFIX);
    const enough = encounterWith({ chips: 10, relics: [relic] });
    expect(reasonFor({ kind: "activate_relic", index: 0 }, enough)).toBe("not offered now" + SUFFIX);
  });

  it("names the Genie Lamp's wishes and its draw pile", () => {
    const lamp = { id: 48, name: "Genie Lamp", x: 0, text: "", clickable: true };
    const noWishes = encounterWith({ luckyCharms: [lamp], drawPile: [cardView("a")] });
    expect(reasonFor({ kind: "activate_charm", index: 0 }, noWishes)).toBe("Genie Lamp has no wishes left" + SUFFIX);
    const empty = encounterWith({ luckyCharms: [{ ...lamp, x: 2 }], drawPile: [] });
    expect(reasonFor({ kind: "activate_charm", index: 0 }, empty)).toBe("Genie Lamp needs a card in your draw pile" + SUFFIX);
    const moon = encounterWith({ luckyCharms: [{ ...lamp, x: 2 }], drawPile: null });
    expect(reasonFor({ kind: "activate_charm", index: 0 }, moon)).toBe("not offered now" + SUFFIX);
  });
});

describe("unavailableReason with no request", () => {
  it("gives the generic reason and the offered ids for a global action", () => {
    expect(unavailableReason(null, makeObservation(1, OFFERED), OFFERED)).toBe("not offered now" + SUFFIX);
  });
});
