import { describe, expect, it } from "vitest";
import type { ActResult, CardStatEvent, CardView, Observation } from "../protocol/index.js";
import { CardStatsTracker, type CardPlayRecord, cardStatsReport, parseCardPlayRecords } from "./card-stats.js";
import type { ActInput } from "./stats.js";
import { cardView, encounterState, makeObservation, runState, sideState } from "./test-support.js";

type BlackjackCard = Extract<CardStatEvent, { type: "blackjack" }>["cards"][number];

// An encounter observation with the given deck.
function encounterObs(deck: CardView[] = []): Observation {
  return makeObservation(1, ["hit", "stand"], {
    run: runState("upward", 1, { deck }),
    encounter: encounterState({
      opponent: { name: "Beam", roomId: "beam", standsAt: null, deck: [] },
      player: sideState({ hp: 20, maxHp: 20, score: 12, maxScore: 21 }),
      opponentSide: sideState({ hp: 20, maxHp: 20 }),
    }),
  });
}

// An observation outside any encounter.
const NO_ENCOUNTER: Observation = makeObservation(2, []);

// One act: the observation it was taken on, its card events, and the observation after it (the same state by default).
function act(before: Observation, cardStats: CardStatEvent[], after: Observation = before): ActInput {
  const result: ActResult = { observation: after, log: [], cardStats };
  return { observation: before, actionId: "hit", result };
}

function play(instance: number, cardId: string, from: "hand" | "draw pile" | "play pile" | "created" = "hand", handy = false): CardStatEvent {
  return { type: "play", instance, cardId, from, handy };
}

function benefit(instance: number, cardId: string): CardStatEvent {
  return { type: "benefit", instance, cardId, kind: "chips" };
}

function create(instance: number, cardId: string, created: number): CardStatEvent {
  return { type: "create", instance, cardId, created };
}

function blackjackCard(instance: number, cardId: string, suit: string, value: number, vaultTriggered = false): BlackjackCard {
  return { instance, cardId, suit, value, ...(vaultTriggered ? { vaultTriggered: true } : {}) };
}

function blackjack(...cards: BlackjackCard[]): CardStatEvent {
  return { type: "blackjack", cards };
}

describe("CardStatsTracker plays and benefits", () => {
  it("counts a handy card only when it was played from the sleeve", async () => {
    const tracker = new CardStatsTracker();
    const obs = encounterObs();
    await tracker.recordAct(act(obs, [play(1, "152", "draw pile", true), benefit(1, "152")]));
    expect(tracker.counts.get("152")).toBeUndefined();
    await tracker.recordAct(act(obs, [play(2, "152", "hand", true), benefit(2, "152")]));
    expect(tracker.counts.get("152")).toEqual({ plays: 1, benefits: 1 });
  });

  it("credits every benefit event, so the rate can pass 100%", async () => {
    const tracker = new CardStatsTracker();
    const deck = [cardView("152", { name: "Bag" })];
    await tracker.recordAct(act(encounterObs(deck), [play(1, "152"), benefit(1, "152"), benefit(1, "152")]));
    expect(tracker.counts.get("152")).toEqual({ plays: 1, benefits: 2 });
    expect(tracker.report(encounterObs(deck))).toContain("| Bag | 1 | 2 | 200.0% |");
  });

  it("drops a benefit whose instance has no counted play", async () => {
    const tracker = new CardStatsTracker();
    await tracker.recordAct(act(encounterObs(), [benefit(7, "002")]));
    expect(tracker.counts.get("002")).toBeUndefined();
  });

  it("counts a foe_stand benefit of the card that forced the foe to stand", async () => {
    const tracker = new CardStatsTracker();
    await tracker.recordAct(act(encounterObs(), [play(1, "129"), { type: "benefit", instance: 1, cardId: "129", kind: "foe_stand" }]));
    expect(tracker.counts.get("129")).toEqual({ plays: 1, benefits: 1 });
  });
});

describe("CardStatsTracker blackjack", () => {
  it("pays 4 for Everything, 1 for a suit, 0 for Nothing and nothing for a card of value 0 or below", async () => {
    const tracker = new CardStatsTracker();
    const obs = encounterObs();
    await tracker.recordAct(act(obs, [play(1, "002"), play(2, "003"), play(3, "004"), play(4, "005")]));
    await tracker.recordAct(
      act(obs, [
        blackjack(
          blackjackCard(1, "002", "all_suits_at_once", 5),
          blackjackCard(2, "003", "special", 5),
          blackjackCard(3, "004", "spades", -3),
          blackjackCard(4, "005", "hearts", 5),
        ),
      ]),
    );
    expect(tracker.counts.get("002")?.benefits).toBe(4);
    expect(tracker.counts.get("003")?.benefits).toBe(0);
    expect(tracker.counts.get("004")?.benefits).toBe(0);
    expect(tracker.counts.get("005")?.benefits).toBe(1);
  });

  it("pays an enabler 1 on top of its suit, whatever its value", async () => {
    const tracker = new CardStatsTracker();
    const obs = encounterObs();
    await tracker.recordAct(act(obs, [play(5, "074"), play(6, "214"), play(7, "161", "hand", true)]));
    await tracker.recordAct(act(obs, [blackjack(blackjackCard(5, "074", "special", 0), blackjackCard(6, "214", "spades", 5), blackjackCard(7, "161", "special", 0))]));
    expect(tracker.counts.get("074")?.benefits).toBe(1);
    expect(tracker.counts.get("214")?.benefits).toBe(2);
    expect(tracker.counts.get("161")?.benefits).toBe(1);
  });

  it("credits the Treasure Vault's trigger 3 on top of its diamonds only when its latest play counted", async () => {
    const tracker = new CardStatsTracker();
    const obs = encounterObs();
    await tracker.recordAct(act(obs, [play(7, "323", "hand")]));
    await tracker.recordAct(act(obs, [blackjack(blackjackCard(7, "323", "diamonds", 5, true))]));
    expect(tracker.counts.get("323")).toEqual({ plays: 1, benefits: 4 });

    const untriggered = new CardStatsTracker();
    await untriggered.recordAct(act(obs, [play(8, "323", "hand")]));
    await untriggered.recordAct(act(obs, [blackjack(blackjackCard(8, "323", "diamonds", 5))]));
    expect(untriggered.counts.get("323")).toEqual({ plays: 1, benefits: 1 });

    const unplayed = new CardStatsTracker();
    await unplayed.recordAct(act(obs, [blackjack(blackjackCard(9, "323", "diamonds", 5, true))]));
    expect(unplayed.counts.get("323")).toBeUndefined();
  });
});

describe("CardStatsTracker creators", () => {
  it("does not count the creation itself as a benefit of the creator", async () => {
    const tracker = new CardStatsTracker();
    await tracker.recordAct(act(encounterObs(), [play(1, "222"), create(1, "222", 2)]));
    expect(tracker.counts.get("222")).toEqual({ plays: 1, benefits: 0 });
  });

  it("credits a created card's benefit to the card's own play and to the play that created it", async () => {
    const tracker = new CardStatsTracker();
    await tracker.recordAct(act(encounterObs(), [play(1, "222"), create(1, "222", 2), play(2, "002", "created"), benefit(2, "002")]));
    expect(tracker.counts.get("002")).toEqual({ plays: 1, benefits: 1 });
    expect(tracker.counts.get("222")).toEqual({ plays: 1, benefits: 1 });
  });

  it("credits a blackjack payout of a created card up to its creator", async () => {
    const tracker = new CardStatsTracker();
    const obs = encounterObs();
    await tracker.recordAct(act(obs, [play(1, "222"), create(1, "222", 2), play(2, "002", "created")]));
    await tracker.recordAct(act(obs, [blackjack(blackjackCard(2, "002", "all_suits_at_once", 5))]));
    expect(tracker.counts.get("002")).toEqual({ plays: 1, benefits: 4 });
    expect(tracker.counts.get("222")).toEqual({ plays: 1, benefits: 4 });
  });

  it("credits a benefit up the whole chain of creators", async () => {
    const tracker = new CardStatsTracker();
    await tracker.recordAct(
      act(encounterObs(), [
        play(1, "002"),
        create(1, "002", 2),
        play(2, "003", "created"),
        create(2, "003", 3),
        play(3, "004", "created"),
        benefit(3, "004"),
      ]),
    );
    expect(tracker.counts.get("004")).toEqual({ plays: 1, benefits: 1 });
    expect(tracker.counts.get("003")).toEqual({ plays: 1, benefits: 1 });
    expect(tracker.counts.get("002")).toEqual({ plays: 1, benefits: 1 });
  });

  it("credits a benefit of a card taken from the foe to the card that took it", async () => {
    const tracker = new CardStatsTracker();
    await tracker.recordAct(act(encounterObs(), [play(1, "174"), create(1, "174", 2), play(2, "002", "play pile"), benefit(2, "002")]));
    expect(tracker.counts.get("002")).toEqual({ plays: 1, benefits: 1 });
    expect(tracker.counts.get("174")).toEqual({ plays: 1, benefits: 1 });
  });

  it("credits a blackjack payout of a card taken from the foe up to the card that took it", async () => {
    const tracker = new CardStatsTracker();
    const obs = encounterObs();
    await tracker.recordAct(act(obs, [play(1, "174"), create(1, "174", 2), play(2, "002", "play pile")]));
    await tracker.recordAct(act(obs, [blackjack(blackjackCard(2, "002", "all_suits_at_once", 5))]));
    expect(tracker.counts.get("002")).toEqual({ plays: 1, benefits: 4 });
    expect(tracker.counts.get("174")).toEqual({ plays: 1, benefits: 4 });
  });

  it("drops a benefit of a created card whose latest play was not counted, with no credit up the chain", async () => {
    const tracker = new CardStatsTracker();
    const obs = encounterObs();
    await tracker.recordAct(act(obs, [play(1, "002"), create(1, "002", 2), play(2, "152", "draw pile", true), benefit(2, "152")]));
    await tracker.recordAct(act(obs, [create(1, "002", 3), benefit(3, "003")]));
    expect(tracker.counts.get("152")).toBeUndefined();
    expect(tracker.counts.get("003")).toBeUndefined();
    expect(tracker.counts.get("002")).toEqual({ plays: 1, benefits: 0 });
  });

  it("links nothing when the creator has no counted play", async () => {
    const tracker = new CardStatsTracker();
    const obs = encounterObs();
    await tracker.recordAct(act(obs, [create(9, "002", 2), play(2, "003", "created"), benefit(2, "003")]));
    expect(tracker.counts.get("003")).toEqual({ plays: 1, benefits: 1 });
    expect(tracker.counts.get("002")).toBeUndefined();

    await tracker.recordAct(act(obs, [play(4, "152", "draw pile", true), create(4, "152", 5), play(5, "004", "created"), benefit(5, "004")]));
    expect(tracker.counts.get("004")).toEqual({ plays: 1, benefits: 1 });
    expect(tracker.counts.get("152")).toBeUndefined();
  });

  it("stops at a cycle of creators, crediting each play once", async () => {
    const tracker = new CardStatsTracker();
    await tracker.recordAct(
      act(encounterObs(), [play(1, "002"), play(2, "003"), create(2, "003", 1), create(1, "002", 2), benefit(1, "002")]),
    );
    expect(tracker.counts.get("002")).toEqual({ plays: 1, benefits: 1 });
    expect(tracker.counts.get("003")).toEqual({ plays: 1, benefits: 1 });
  });

  it("persists the creator's play with the benefits its created cards earned", async () => {
    const saved: CardPlayRecord[] = [];
    const tracker = new CardStatsTracker({
      persist: (record) => {
        saved.push(record);
        return Promise.resolve();
      },
    });
    const obs = encounterObs();
    await tracker.recordAct(act(obs, [play(1, "002"), create(1, "002", 2), play(2, "003", "created"), benefit(2, "003")]));
    await tracker.recordAct(act(obs, [], NO_ENCOUNTER));
    expect(saved).toEqual([
      { kind: "card_play", cardId: "002", benefits: 1 },
      { kind: "card_play", cardId: "003", benefits: 1 },
    ]);
  });

  it("forgets the links when the encounter ends, so a reused instance does not credit the old creator", async () => {
    const tracker = new CardStatsTracker();
    const obs = encounterObs();
    await tracker.recordAct(act(obs, [play(1, "002"), create(1, "002", 2)]));
    await tracker.recordAct(act(obs, [], NO_ENCOUNTER));
    await tracker.recordAct(act(obs, [play(2, "003", "created"), benefit(2, "003")]));
    expect(tracker.counts.get("003")).toEqual({ plays: 1, benefits: 1 });
    expect(tracker.counts.get("002")).toEqual({ plays: 1, benefits: 0 });
  });
});

describe("cardStatsReport", () => {
  it("sorts the deck's cards by rate, then the unplayed ones, merges the regular cards into a last row, and says when a card was not played", async () => {
    const tracker = new CardStatsTracker();
    const deck = [
      cardView("002", { name: "Two of spades" }),
      cardView("015", { name: "Two of clubs" }),
      cardView("152", { name: "Bag" }),
      cardView("310", { name: "Pocket" }),
      cardView("153", { name: "Zap" }),
      cardView("154", { name: "Axe" }),
      cardView("197", { name: "Two of nothing" }),
      cardView("271", { name: "King of nothing" }),
    ];
    const obs = encounterObs(deck);
    await tracker.recordAct(
      act(obs, [play(1, "002"), benefit(1, "002"), play(2, "015"), play(3, "152", "hand", true), play(6, "153"), benefit(6, "153"), benefit(6, "153"), play(4, "197"), play(5, "271")]),
    );
    const lines = tracker.report(obs).split("\n");
    expect(lines).toEqual([
      "### Card effect rates",
      "Whole run. Includes blackjack effects. The effects of cards created by another card are attributed to the source card, recursively.",
      "| card | plays | beneficial effects | rate |",
      "| --- | ---: | ---: | ---: |",
      "| Zap | 1 | 2 | 200.0% |",
      "| Bag | 1 | 0 | 0.0% |",
      "| Axe | 0 | 0 | not played |",
      "| Pocket | 0 | 0 | not played |",
      "| Regular cards | 4 | 1 | 25.0% |",
    ]);
  });

  it("says so when the deck has no cards", () => {
    expect(cardStatsReport(new Map(), [])).toBe(
      [
        "### Card effect rates",
        "Whole run. Includes blackjack effects. The effects of cards created by another card are attributed to the source card, recursively.",
        "No cards in the deck.",
      ].join("\n"),
    );
  });
});

describe("CardStatsTracker persistence", () => {
  it("persists each counted play with its benefits when its encounter ends, and rebuilds the totals from the stored lines", async () => {
    const saved: CardPlayRecord[] = [];
    const tracker = new CardStatsTracker({
      persist: (record) => {
        saved.push(record);
        return Promise.resolve();
      },
    });
    const obs = encounterObs();
    await tracker.recordAct(act(obs, [play(1, "002"), benefit(1, "002"), play(2, "152", "draw pile", true)]));
    expect(saved).toEqual([]);
    await tracker.recordAct(act(obs, [], NO_ENCOUNTER));
    expect(saved).toEqual([{ kind: "card_play", cardId: "002", benefits: 1 }]);

    const resumed = new CardStatsTracker({ records: parseCardPlayRecords(saved.map((record) => JSON.stringify(record))) });
    expect(resumed.counts.get("002")).toEqual({ plays: 1, benefits: 1 });
    expect(resumed.counts.get("152")).toBeUndefined();
  });

  it("skips a stored line that does not match", () => {
    expect(parseCardPlayRecords(["not json", JSON.stringify({ kind: "round" })])).toEqual([]);
  });
});
