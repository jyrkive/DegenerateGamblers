import { describe, expect, it } from "vitest";
import { chooseDeck, chooseDifficulty, chooseWeightedDeck, difficultyLevelOf, type LegalAction } from "./setup.js";

function actions(...ids: string[]): LegalAction[] {
  return ids.map((id) => ({ id, label: `label ${id}` }));
}

describe("chooseDeck", () => {
  it("takes the first offered id of the priority list, in priority order", () => {
    const choice = chooseDeck(actions("deck:hearts", "deck:glitched", "deck:wizard", "random_deck"), [
      "wizard",
      "glitched",
      "hearts",
    ]);
    expect(choice).toEqual({ action: { id: "deck:wizard", label: "label deck:wizard" }, reason: "first offered priority deck" });
  });

  it("skips priority ids that are not offered (locked decks are never offered)", () => {
    const choice = chooseDeck(actions("deck:hearts", "back"), ["glitched", "hearts"]);
    expect(choice?.action.id).toBe("deck:hearts");
  });

  it("falls back to random_deck when no priority deck is offered", () => {
    const choice = chooseDeck(actions("deck:hearts", "random_deck", "back"), ["glitched"]);
    expect(choice).toEqual({ action: { id: "random_deck", label: "label random_deck" }, reason: "no priority deck offered: random deck" });
  });

  it("falls back to the first deck offered when there is no priority deck and no random_deck", () => {
    const choice = chooseDeck(actions("back", "deck:clubs", "deck:hearts"), ["glitched"]);
    expect(choice).toEqual({ action: { id: "deck:clubs", label: "label deck:clubs" }, reason: "no priority deck offered: first deck" });
  });

  it("never takes back, and returns null when no deck is offered", () => {
    expect(chooseDeck(actions("back"), ["back", "glitched"])).toBeNull();
    expect(chooseDeck([], ["glitched"])).toBeNull();
  });
});

describe("chooseWeightedDeck", () => {
  const offered = actions("deck:hearts", "deck:clubs", "random_deck", "back");

  it("weights each deck 1 / (1 + times taken), walking the offered decks in order", () => {
    const counts = new Map([["hearts", 3]]);
    // weights: hearts 0.25, clubs 1; total 1.25. 0.19 * 1.25 = 0.2375 falls in hearts; 0.21 * 1.25 = 0.2625 in clubs.
    expect(chooseWeightedDeck(offered, counts, () => 0.19)?.action.id).toBe("deck:hearts");
    expect(chooseWeightedDeck(offered, counts, () => 0.21)?.action.id).toBe("deck:clubs");
    expect(chooseWeightedDeck(offered, counts, () => 0.999999)?.action.id).toBe("deck:clubs");
  });

  it("treats a deck with no count as never taken, and ignores non-deck actions", () => {
    const choice = chooseWeightedDeck(offered, new Map(), () => 0.5);
    expect(choice?.action.id).toBe("deck:clubs");
    expect(choice?.reason).toBe("weighted random deck (taken 0 times before, 2 decks offered)");
  });

  it("returns null when no deck is offered", () => {
    expect(chooseWeightedDeck(actions("random_deck", "back"), new Map(), () => 0)).toBeNull();
    expect(chooseWeightedDeck([], new Map(), () => 0)).toBeNull();
  });
});

describe("chooseDifficulty", () => {
  it("takes the configured difficulty when it is offered", () => {
    const pick = chooseDifficulty(actions("difficulty:0", "difficulty:2", "difficulty:4"), 2);
    expect(pick).toEqual({
      kind: "chosen",
      choice: { action: { id: "difficulty:2", label: "label difficulty:2" }, reason: "configured difficulty" },
    });
  });

  it("reports not_offered with the offered chips when the configured one is not offered", () => {
    const pick = chooseDifficulty(actions("difficulty:3", "difficulty:1"), 0);
    expect(pick).toEqual({ kind: "not_offered", configured: 0, offered: ["difficulty:3", "difficulty:1"] });
  });

  it("takes the lowest offered difficulty when none is configured", () => {
    const pick = chooseDifficulty(actions("difficulty:4", "difficulty:2"), null);
    expect(pick).toEqual({
      kind: "chosen",
      choice: { action: { id: "difficulty:2", label: "label difficulty:2" }, reason: "no difficulty configured: lowest offered" },
    });
  });

  it("confirms the deck when no difficulty chips are offered and the configured difficulty is 0", () => {
    const pick = chooseDifficulty(actions("confirm_deck", "back"), 0);
    expect(pick).toEqual({
      kind: "chosen",
      choice: { action: { id: "confirm_deck", label: "label confirm_deck" }, reason: "no difficulty chips: confirm the deck" },
    });
  });

  it("confirms the deck when no difficulty chips are offered and none is configured", () => {
    const pick = chooseDifficulty(actions("confirm_deck", "back"), null);
    expect(pick).toEqual({
      kind: "chosen",
      choice: { action: { id: "confirm_deck", label: "label confirm_deck" }, reason: "no difficulty chips: confirm the deck" },
    });
  });

  it("reports not_offered with no chips when the configured difficulty is 1 or more and only confirm_deck is offered", () => {
    expect(chooseDifficulty(actions("confirm_deck", "back"), 2)).toEqual({ kind: "not_offered", configured: 2, offered: [] });
  });

  it("returns none when neither a difficulty nor confirm_deck is offered", () => {
    expect(chooseDifficulty(actions("deck:hearts", "back"), 0)).toEqual({ kind: "none" });
    expect(chooseDifficulty(actions("deck:hearts", "back"), 3)).toEqual({ kind: "none" });
  });
});

describe("difficultyLevelOf", () => {
  it("reads the level of a difficulty action id and returns null for other ids", () => {
    expect(difficultyLevelOf("difficulty:3")).toBe(3);
    expect(difficultyLevelOf("difficulty:x")).toBeNull();
    expect(difficultyLevelOf("deck:difficulty:3")).toBeNull();
    expect(difficultyLevelOf("confirm_deck")).toBeNull();
  });
});
