import { describe, expect, it } from "vitest";
import type { ActResult, CardStatEvent, CardView, LogEntry, Observation } from "../protocol/index.js";
import { CardStatsTracker, type CardRecord, cardStatsReport, parseCardRecords } from "./card-stats.js";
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

// One act that closes a round: its log holds the round entry, as the bridge writes it.
function closeRound(before: Observation, cardStats: CardStatEvent[] = [], after: Observation = before): ActInput {
  const log: LogEntry[] = [{ kind: "game", event: "round", text: "round", data: { winner: "you", damage: 0, blackjack: false } }];
  return { observation: before, actionId: "stand", result: { observation: after, log, cardStats } };
}

function play(instance: number, cardId: string, from: "hand" | "draw pile" | "play pile" | "created" = "hand", handy = false): CardStatEvent {
  return { type: "play", instance, cardId, from, handy };
}

// A play of a foil copy, as the bridge reports it: the same as play, with foil true.
function foilPlay(instance: number, cardId: string, from: "hand" | "draw pile" | "play pile" | "created" = "hand", handy = false): CardStatEvent {
  return { type: "play", instance, cardId, from, handy, foil: true };
}

function benefit(instance: number, cardId: string, exploitedBy?: number): CardStatEvent {
  return { type: "benefit", instance, cardId, kind: "chips", ...(exploitedBy === undefined ? {} : { exploitedBy }) };
}

function create(instance: number, cardId: string, created: number, exploitedBy?: number): CardStatEvent {
  return { type: "create", instance, cardId, created, ...(exploitedBy === undefined ? {} : { exploitedBy }) };
}

// A transform: the card `instance` (the transformer) turned the card `transformed` into a new id in place.
function transform(instance: number, cardId: string, transformed: number, exploitedBy?: number): CardStatEvent {
  return { type: "transform", instance, cardId, transformed, ...(exploitedBy === undefined ? {} : { exploitedBy }) };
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
    expect(tracker.counts.get("152")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
  });

  it("credits every benefit event, so the rate can pass 100%", async () => {
    const tracker = new CardStatsTracker();
    const deck = [cardView("152", { name: "Bag" })];
    await tracker.recordAct(act(encounterObs(deck), [play(1, "152"), benefit(1, "152"), benefit(1, "152")]));
    expect(tracker.counts.get("152")).toEqual({ plays: 1, benefits: 2, rounds: 0 });
    expect(tracker.report(encounterObs(deck))).toContain("| Bag | 0 | 1 | 2 | 200.0% |");
  });

  it("drops a benefit whose instance has no counted play", async () => {
    const tracker = new CardStatsTracker();
    await tracker.recordAct(act(encounterObs(), [benefit(7, "002")]));
    expect(tracker.counts.get("002")).toBeUndefined();
  });

  it("counts a foe_stand benefit of the card that forced the foe to stand", async () => {
    const tracker = new CardStatsTracker();
    await tracker.recordAct(act(encounterObs(), [play(1, "129"), { type: "benefit", instance: 1, cardId: "129", kind: "foe_stand" }]));
    expect(tracker.counts.get("129")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
  });

  it("counts a flex benefit of the negative ace that lowered itself, to that ace's play", async () => {
    const tracker = new CardStatsTracker();
    await tracker.recordAct(act(encounterObs(), [play(1, "090"), { type: "benefit", instance: 1, cardId: "090", kind: "flex" }]));
    expect(tracker.counts.get("090")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
  });

  it("counts a lock benefit of the Key Card that locked a card, to that card's play, one per lock", async () => {
    const tracker = new CardStatsTracker();
    await tracker.recordAct(
      act(encounterObs(), [play(1, "165"), { type: "benefit", instance: 1, cardId: "165", kind: "lock" }, { type: "benefit", instance: 1, cardId: "165", kind: "lock" }]),
    );
    expect(tracker.counts.get("165")).toEqual({ plays: 1, benefits: 2, rounds: 0 });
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
    expect(tracker.counts.get("323")).toEqual({ plays: 1, benefits: 4, rounds: 0 });

    const untriggered = new CardStatsTracker();
    await untriggered.recordAct(act(obs, [play(8, "323", "hand")]));
    await untriggered.recordAct(act(obs, [blackjack(blackjackCard(8, "323", "diamonds", 5))]));
    expect(untriggered.counts.get("323")).toEqual({ plays: 1, benefits: 1, rounds: 0 });

    const unplayed = new CardStatsTracker();
    await unplayed.recordAct(act(obs, [blackjack(blackjackCard(9, "323", "diamonds", 5, true))]));
    expect(unplayed.counts.get("323")).toBeUndefined();
  });
});

describe("CardStatsTracker creators", () => {
  it("does not count the creation itself as a benefit of the creator", async () => {
    const tracker = new CardStatsTracker();
    await tracker.recordAct(act(encounterObs(), [play(1, "222"), create(1, "222", 2)]));
    expect(tracker.counts.get("222")).toEqual({ plays: 1, benefits: 0, rounds: 0 });
  });

  it("credits a created card's benefit to the card's own play and to the play that created it", async () => {
    const tracker = new CardStatsTracker();
    await tracker.recordAct(act(encounterObs(), [play(1, "222"), create(1, "222", 2), play(2, "002", "created"), benefit(2, "002")]));
    expect(tracker.counts.get("002")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("222")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
  });

  it("credits a blackjack payout of a created card up to its creator", async () => {
    const tracker = new CardStatsTracker();
    const obs = encounterObs();
    await tracker.recordAct(act(obs, [play(1, "222"), create(1, "222", 2), play(2, "002", "created")]));
    await tracker.recordAct(act(obs, [blackjack(blackjackCard(2, "002", "all_suits_at_once", 5))]));
    expect(tracker.counts.get("002")).toEqual({ plays: 1, benefits: 4, rounds: 0 });
    expect(tracker.counts.get("222")).toEqual({ plays: 1, benefits: 4, rounds: 0 });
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
    expect(tracker.counts.get("004")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("003")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("002")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
  });

  it("credits a benefit of a card taken from the foe to the card that took it", async () => {
    const tracker = new CardStatsTracker();
    await tracker.recordAct(act(encounterObs(), [play(1, "174"), create(1, "174", 2), play(2, "002", "play pile"), benefit(2, "002")]));
    expect(tracker.counts.get("002")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("174")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
  });

  it("credits a blackjack payout of a card taken from the foe up to the card that took it", async () => {
    const tracker = new CardStatsTracker();
    const obs = encounterObs();
    await tracker.recordAct(act(obs, [play(1, "174"), create(1, "174", 2), play(2, "002", "play pile")]));
    await tracker.recordAct(act(obs, [blackjack(blackjackCard(2, "002", "all_suits_at_once", 5))]));
    expect(tracker.counts.get("002")).toEqual({ plays: 1, benefits: 4, rounds: 0 });
    expect(tracker.counts.get("174")).toEqual({ plays: 1, benefits: 4, rounds: 0 });
  });

  it("drops a benefit of a created card whose latest play was not counted, with no credit up the chain", async () => {
    const tracker = new CardStatsTracker();
    const obs = encounterObs();
    await tracker.recordAct(act(obs, [play(1, "002"), create(1, "002", 2), play(2, "152", "draw pile", true), benefit(2, "152")]));
    await tracker.recordAct(act(obs, [create(1, "002", 3), benefit(3, "003")]));
    expect(tracker.counts.get("152")).toBeUndefined();
    expect(tracker.counts.get("003")).toBeUndefined();
    expect(tracker.counts.get("002")).toEqual({ plays: 1, benefits: 0, rounds: 0 });
  });

  it("links nothing when the creator has no counted play", async () => {
    const tracker = new CardStatsTracker();
    const obs = encounterObs();
    await tracker.recordAct(act(obs, [create(9, "002", 2), play(2, "003", "created"), benefit(2, "003")]));
    expect(tracker.counts.get("003")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("002")).toBeUndefined();

    await tracker.recordAct(act(obs, [play(4, "152", "draw pile", true), create(4, "152", 5), play(5, "004", "created"), benefit(5, "004")]));
    expect(tracker.counts.get("004")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("152")).toBeUndefined();
  });

  it("stops at a cycle of creators, crediting each play once", async () => {
    const tracker = new CardStatsTracker();
    await tracker.recordAct(
      act(encounterObs(), [play(1, "002"), play(2, "003"), create(2, "003", 1), create(1, "002", 2), benefit(1, "002")]),
    );
    expect(tracker.counts.get("002")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("003")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
  });

  it("persists the creator's play with the benefits its created cards earned", async () => {
    const saved: CardRecord[] = [];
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
    expect(tracker.counts.get("003")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("002")).toEqual({ plays: 1, benefits: 0, rounds: 0 });
  });
});

describe("CardStatsTracker transformed cards", () => {
  // Kingmaker (239) is instance 2, and the regular card it turns into a king (226) is instance 1.
  it("keeps a benefit made before the transform on the card, and credits the later benefits and blackjack payout to the transformer", async () => {
    const tracker = new CardStatsTracker();
    const obs = encounterObs();
    await tracker.recordAct(act(obs, [play(1, "002"), benefit(1, "002")]));
    await tracker.recordAct(act(obs, [play(2, "239"), transform(2, "239", 1), benefit(1, "226")]));
    await tracker.recordAct(act(obs, [blackjack(blackjackCard(1, "226", "all_suits_at_once", 5))]));
    expect(tracker.counts.get("002")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("239")).toEqual({ plays: 1, benefits: 5, rounds: 0 });
  });

  it("drops the later benefits of a transformed card whose transformer had no counted play", async () => {
    const tracker = new CardStatsTracker();
    const obs = encounterObs();
    await tracker.recordAct(act(obs, [play(1, "002"), play(2, "239", "draw pile", true), transform(2, "239", 1), benefit(1, "226")]));
    await tracker.recordAct(act(obs, [blackjack(blackjackCard(1, "226", "spades", 11))]));
    expect(tracker.counts.get("239")).toBeUndefined();
    expect(tracker.counts.get("002")).toEqual({ plays: 1, benefits: 0, rounds: 0 });
  });

  it("credits a transformed card's benefit up the creator chain of a transformer that was itself created", async () => {
    const tracker = new CardStatsTracker();
    const obs = encounterObs();
    await tracker.recordAct(act(obs, [play(1, "002"), create(1, "002", 2), play(2, "239", "created"), play(3, "013")]));
    await tracker.recordAct(act(obs, [transform(2, "239", 3), benefit(3, "226")]));
    expect(tracker.counts.get("239")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("002")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("013")).toEqual({ plays: 1, benefits: 0, rounds: 0 });
  });

  it("drops the old creator links of a transformed card, which belong to the card it was before", async () => {
    const tracker = new CardStatsTracker();
    const obs = encounterObs();
    await tracker.recordAct(act(obs, [play(5, "174"), create(5, "174", 1), play(2, "239"), play(1, "002", "created")]));
    await tracker.recordAct(act(obs, [transform(2, "239", 1), benefit(1, "226")]));
    expect(tracker.counts.get("239")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("174")).toEqual({ plays: 1, benefits: 0, rounds: 0 });
    expect(tracker.counts.get("002")).toEqual({ plays: 1, benefits: 0, rounds: 0 });
  });

  it("also credits the Fingerprint Card that exploited the transform, and does not count its play again", async () => {
    const tracker = new CardStatsTracker();
    const obs = encounterObs([cardView("272", { name: "Fingerprint" })]);
    await tracker.recordAct(act(obs, [play(4, "272"), play(2, "239"), play(1, "002"), transform(2, "239", 1, 4), benefit(1, "226")]));
    expect(tracker.counts.get("239")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("272")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("002")).toEqual({ plays: 1, benefits: 0, rounds: 0 });
  });

  it("credits the transformer alone when the Fingerprint Card that exploited the transform had no counted play", async () => {
    const tracker = new CardStatsTracker();
    await tracker.recordAct(act(encounterObs(), [play(4, "272", "draw pile", true), play(2, "239"), play(1, "002"), transform(2, "239", 1, 4), benefit(1, "226")]));
    expect(tracker.counts.get("239")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("272")).toBeUndefined();
  });

  it("counts a later play of the transformed instance as an ordinary play of its new id, with no transform links", async () => {
    const tracker = new CardStatsTracker();
    const obs = encounterObs();
    await tracker.recordAct(act(obs, [play(2, "239"), play(1, "002"), transform(2, "239", 1, 4), benefit(1, "226")]));
    expect(tracker.counts.get("239")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    await tracker.recordAct(act(obs, [play(1, "226", "play pile"), benefit(1, "226")]));
    expect(tracker.counts.get("226")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("239")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
  });
});

describe("CardStatsTracker exploits", () => {
  // The Fingerprint Card (272) is instance 1, and Dark Flower (154) is instance 2, the card it exploits.
  const deck = [cardView("272", { name: "Fingerprint" }), cardView("154", { name: "Dark Flower" })];

  it("credits an exploit-caused benefit to the exploited card and to the Fingerprint Card, without counting the Fingerprint's play again", async () => {
    const tracker = new CardStatsTracker();
    await tracker.recordAct(act(encounterObs(deck), [play(1, "272"), play(2, "154"), benefit(2, "154", 1)]));
    expect(tracker.counts.get("154")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("272")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
  });

  it("credits a benefit with no exploitedBy to the card only (regression)", async () => {
    const tracker = new CardStatsTracker();
    await tracker.recordAct(act(encounterObs(deck), [play(1, "272"), play(2, "154"), benefit(2, "154")]));
    expect(tracker.counts.get("154")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("272")).toEqual({ plays: 1, benefits: 0, rounds: 0 });
  });

  it("does not credit a later benefit of the exploited card that the exploit did not cause", async () => {
    const tracker = new CardStatsTracker();
    const obs = encounterObs(deck);
    await tracker.recordAct(act(obs, [play(1, "272"), play(2, "154"), benefit(2, "154", 1)]));
    await tracker.recordAct(act(obs, [benefit(2, "154")]));
    expect(tracker.counts.get("154")).toEqual({ plays: 1, benefits: 2, rounds: 0 });
    expect(tracker.counts.get("272")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
  });

  it("credits an exploit-caused benefit to the exploited card only when the Fingerprint Card's play was not counted", async () => {
    const tracker = new CardStatsTracker();
    await tracker.recordAct(act(encounterObs(deck), [play(1, "272", "draw pile", true), play(2, "154"), benefit(2, "154", 1)]));
    expect(tracker.counts.get("154")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("272")).toBeUndefined();
  });

  it("credits a card created during an exploit, and its later benefit, to the created card, the exploited creator and the Fingerprint Card", async () => {
    const tracker = new CardStatsTracker();
    const obs = encounterObs([...deck, cardView("002", { name: "Two of spades" })]);
    await tracker.recordAct(act(obs, [play(1, "272"), play(2, "154"), create(2, "154", 3, 1), play(3, "002", "created"), benefit(3, "002")]));
    expect(tracker.counts.get("002")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("154")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("272")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
  });

  it("credits a benefit of a card created by the created card, without an exploit, to the Fingerprint Card too", async () => {
    const tracker = new CardStatsTracker();
    const obs = encounterObs([...deck, cardView("002", { name: "Two of spades" }), cardView("003", { name: "Three of spades" })]);
    await tracker.recordAct(
      act(obs, [
        play(1, "272"),
        play(2, "154"),
        create(2, "154", 3, 1),
        play(3, "002", "created"),
        create(3, "002", 4),
        play(4, "003", "created"),
        benefit(4, "003"),
      ]),
    );
    expect(tracker.counts.get("003")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("002")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("154")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("272")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
  });

  it("passes an exploit's benefits up to the card that created the Fingerprint Card", async () => {
    const tracker = new CardStatsTracker();
    const obs = encounterObs([...deck, cardView("222", { name: "Creator" })]);
    await tracker.recordAct(act(obs, [play(5, "222"), create(5, "222", 1), play(1, "272", "created"), play(2, "154"), benefit(2, "154", 1)]));
    expect(tracker.counts.get("222")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("272")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("154")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
  });

  it("credits each play once when the links loop back, and each instance is walked once", async () => {
    const tracker = new CardStatsTracker();
    const obs = encounterObs(deck);
    await tracker.recordAct(
      act(obs, [play(1, "272"), play(2, "154"), create(1, "272", 2), create(2, "154", 1, 1), benefit(2, "154", 1)]),
    );
    expect(tracker.counts.get("154")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("272")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
  });

  it("drops an exploit-caused benefit of a card whose latest play was not counted, with no credit to the Fingerprint Card", async () => {
    const tracker = new CardStatsTracker();
    await tracker.recordAct(act(encounterObs(deck), [play(1, "272"), play(2, "154", "draw pile", true), benefit(2, "154", 1)]));
    expect(tracker.counts.get("154")).toBeUndefined();
    expect(tracker.counts.get("272")).toEqual({ plays: 1, benefits: 0, rounds: 0 });
  });

  it("persists the Fingerprint Card's play with the exploit benefits it earned", async () => {
    const saved: CardRecord[] = [];
    const tracker = new CardStatsTracker({
      persist: (record) => {
        saved.push(record);
        return Promise.resolve();
      },
    });
    const obs = encounterObs(deck);
    await tracker.recordAct(act(obs, [play(1, "272"), play(2, "154"), benefit(2, "154", 1)]));
    await tracker.recordAct(act(obs, [], NO_ENCOUNTER));
    expect(saved).toEqual([
      { kind: "card_play", cardId: "272", benefits: 1 },
      { kind: "card_play", cardId: "154", benefits: 1 },
    ]);
  });
});

describe("CardStatsTracker foil copies", () => {
  it("tracks a foil copy apart from the non-foil copy of its id", async () => {
    const tracker = new CardStatsTracker();
    const obs = encounterObs();
    await tracker.recordAct(act(obs, [play(1, "002"), benefit(1, "002"), foilPlay(2, "002"), benefit(2, "002"), benefit(2, "002")]));
    await tracker.recordAct(act(obs, [blackjack(blackjackCard(2, "002", "hearts", 5))]));
    expect(tracker.counts.get("002")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("002:foil")).toEqual({ plays: 1, benefits: 3, rounds: 0 });
  });

  it("credits a benefit up the creator chain to each play's own key, whether the creator or the created card is foil", async () => {
    const tracker = new CardStatsTracker();
    const obs = encounterObs();
    await tracker.recordAct(act(obs, [foilPlay(1, "222"), create(1, "222", 2), play(2, "002", "created"), benefit(2, "002")]));
    await tracker.recordAct(act(obs, [play(3, "003"), create(3, "003", 4), foilPlay(4, "004", "created"), benefit(4, "004")]));
    expect(tracker.counts.get("222:foil")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("222")).toBeUndefined();
    expect(tracker.counts.get("002")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("003")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("004:foil")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("004")).toBeUndefined();
  });

  it("credits an exploit by a foil Fingerprint Card to its own foil key", async () => {
    const tracker = new CardStatsTracker();
    await tracker.recordAct(act(encounterObs(), [foilPlay(1, "272"), play(2, "154"), benefit(2, "154", 1)]));
    expect(tracker.counts.get("272:foil")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(tracker.counts.get("272")).toBeUndefined();
    expect(tracker.counts.get("154")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
  });

  it("owns a round with a card and its foil copy both, and a foil regular card under regular:foil only", async () => {
    const tracker = new CardStatsTracker();
    const obs = encounterObs([
      cardView("152", { name: "Bag" }),
      cardView("152", { name: "Bag", foil: true }),
      cardView("002", { name: "Two of spades" }),
      cardView("003", { name: "Three of spades", foil: true }),
    ]);
    await tracker.recordAct(closeRound(obs));
    expect(tracker.counts.get("152")?.rounds).toBe(1);
    expect(tracker.counts.get("152:foil")?.rounds).toBe(1);
    expect(tracker.counts.get("regular")?.rounds).toBe(1);
    expect(tracker.counts.get("regular:foil")?.rounds).toBe(1);
    expect(tracker.counts.get("003")).toBeUndefined();
    expect(tracker.counts.get("003:foil")).toBeUndefined();
  });

  it("writes foil: true only on a foil record, and rebuilds the foil keys of both kinds from the stored lines", async () => {
    const saved: CardRecord[] = [];
    const tracker = new CardStatsTracker({
      persist: (record) => {
        saved.push(record);
        return Promise.resolve();
      },
    });
    const obs = encounterObs([
      cardView("152", { name: "Bag" }),
      cardView("152", { name: "Bag", foil: true }),
      cardView("003", { name: "Three of spades", foil: true }),
    ]);
    await tracker.recordAct(closeRound(obs, [play(1, "152"), benefit(1, "152"), foilPlay(2, "152"), benefit(2, "152")]));
    await tracker.recordAct(act(obs, [], NO_ENCOUNTER));
    expect(saved).toStrictEqual([
      { kind: "card_play", cardId: "152", benefits: 1 },
      { kind: "card_play", cardId: "152", benefits: 1, foil: true },
      { kind: "card_owned", cardId: "152", rounds: 1 },
      { kind: "card_owned", cardId: "152", rounds: 1, foil: true },
      { kind: "card_owned", cardId: "regular", rounds: 1, foil: true },
    ]);

    const resumed = new CardStatsTracker({ records: parseCardRecords(saved.map((record) => JSON.stringify(record))) });
    expect(resumed.counts.get("152")).toEqual({ plays: 1, benefits: 1, rounds: 1 });
    expect(resumed.counts.get("152:foil")).toEqual({ plays: 1, benefits: 1, rounds: 1 });
    expect(resumed.counts.get("regular:foil")).toEqual({ plays: 0, benefits: 0, rounds: 1 });
    expect(resumed.counts.get("regular")).toBeUndefined();
    expect(resumed.report(obs)).toBe(tracker.report(obs));
  });

  it("shows a foil copy as its own row named with (foil), and the foil regular cards as a row above the regular cards, last", async () => {
    const tracker = new CardStatsTracker();
    const obs = encounterObs([
      cardView("152", { name: "Bag" }),
      cardView("152", { name: "Bag", foil: true }),
      cardView("002", { name: "Two of spades" }),
      cardView("003", { name: "Three of spades", foil: true }),
    ]);
    await tracker.recordAct(
      act(obs, [play(1, "152"), foilPlay(2, "152"), benefit(2, "152"), play(3, "002"), benefit(3, "002"), foilPlay(4, "003")]),
    );
    await tracker.recordAct(closeRound(obs));
    expect(tracker.report(obs).split("\n").slice(2)).toEqual([
      "| card | rounds owned | plays | beneficial effects | rate |",
      "| --- | ---: | ---: | ---: | ---: |",
      "| Bag (foil) | 1 | 1 | 1 | 100.0% |",
      "| Bag | 1 | 1 | 0 | 0.0% |",
      "| Regular cards (foil) | 1 | 1 | 0 | 0.0% |",
      "| Regular cards | 1 | 1 | 1 | 100.0% |",
    ]);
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
    await tracker.recordAct(closeRound(obs));
    const lines = tracker.report(obs).split("\n");
    expect(lines).toEqual([
      "### Card effect rates",
      "Whole run. Includes blackjack effects. The effects of cards created by another card are attributed to the source card, recursively.",
      "| card | rounds owned | plays | beneficial effects | rate |",
      "| --- | ---: | ---: | ---: | ---: |",
      "| Zap | 1 | 1 | 2 | 200.0% |",
      "| Bag | 1 | 1 | 0 | 0.0% |",
      "| Axe | 1 | 0 | 0 | not played |",
      "| Pocket | 1 | 0 | 0 | not played |",
      "| Regular cards | 1 | 4 | 1 | 25.0% |",
    ]);
  });

  it("writes the five-column header and a row in the same format", () => {
    const totals = new Map([["152", { plays: 2, benefits: 3, rounds: 4 }]]);
    expect(cardStatsReport(totals, [cardView("152", { name: "Bag" })])).toBe(
      [
        "### Card effect rates",
        "Whole run. Includes blackjack effects. The effects of cards created by another card are attributed to the source card, recursively.",
        "| card | rounds owned | plays | beneficial effects | rate |",
        "| --- | ---: | ---: | ---: | ---: |",
        "| Bag | 4 | 2 | 3 | 150.0% |",
      ].join("\n"),
    );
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

describe("CardStatsTracker rounds owned", () => {
  it("counts a closed round once for each distinct id in the deck", async () => {
    const tracker = new CardStatsTracker();
    await tracker.recordAct(closeRound(encounterObs([cardView("152"), cardView("152"), cardView("310")])));
    expect(tracker.counts.get("152")?.rounds).toBe(1);
    expect(tracker.counts.get("310")?.rounds).toBe(1);
  });

  it("takes the deck from the closing act's observation, so a card added after or removed before the round is not credited", async () => {
    const tracker = new CardStatsTracker();
    await tracker.recordAct(act(encounterObs([cardView("152"), cardView("310")]), []));
    await tracker.recordAct(closeRound(encounterObs([cardView("152")]), [], encounterObs([cardView("152"), cardView("153")])));
    expect(tracker.counts.get("152")?.rounds).toBe(1);
    expect(tracker.counts.get("310")?.rounds).toBeUndefined();
    expect(tracker.counts.get("153")?.rounds).toBeUndefined();
  });

  it("counts nothing for an act taken outside an encounter", async () => {
    const tracker = new CardStatsTracker();
    const outside = makeObservation(3, [], { run: runState("upward", 1, { deck: [cardView("152")] }) });
    await tracker.recordAct(closeRound(outside));
    expect(tracker.counts.get("152")).toBeUndefined();
  });

  it("counts the regular cards once per round, not once for each regular card", async () => {
    const tracker = new CardStatsTracker();
    const obs = encounterObs([cardView("002", { name: "Two of spades" }), cardView("003", { name: "Three of spades" }), cardView("152", { name: "Bag" })]);
    await tracker.recordAct(closeRound(obs));
    expect(tracker.counts.get("regular")?.rounds).toBe(1);
    expect(tracker.report(obs)).toContain("| Regular cards | 1 | 0 | 0 | not played |");
  });

  it("shows a card that was owned but never played with its rounds owned", async () => {
    const tracker = new CardStatsTracker();
    const obs = encounterObs([cardView("310", { name: "Pocket" })]);
    await tracker.recordAct(closeRound(obs));
    expect(tracker.report(obs)).toContain("| Pocket | 1 | 0 | 0 | not played |");
  });

  it("persists the rounds owned at encounter end, and rebuilds them from the stored lines, skipping invalid ones", async () => {
    const saved: CardRecord[] = [];
    const tracker = new CardStatsTracker({
      persist: (record) => {
        saved.push(record);
        return Promise.resolve();
      },
    });
    const obs = encounterObs([cardView("152"), cardView("002")]);
    await tracker.recordAct(closeRound(obs, [play(1, "152"), benefit(1, "152")]));
    await tracker.recordAct(closeRound(obs));
    await tracker.recordAct(act(obs, [], NO_ENCOUNTER));
    expect(saved).toEqual([
      { kind: "card_play", cardId: "152", benefits: 1 },
      { kind: "card_owned", cardId: "152", rounds: 2 },
      { kind: "card_owned", cardId: "regular", rounds: 2 },
    ]);

    const lines = [
      "not json",
      JSON.stringify({ kind: "card_owned", cardId: "002", rounds: 0 }),
      JSON.stringify({ kind: "card_owned", cardId: "002" }),
      ...saved.map((record) => JSON.stringify(record)),
    ];
    const resumed = new CardStatsTracker({ records: parseCardRecords(lines) });
    expect(resumed.counts.get("regular")?.rounds).toBe(2);
    expect(resumed.counts.get("152")).toEqual({ plays: 1, benefits: 1, rounds: 2 });
    expect(resumed.report(obs)).toBe(tracker.report(obs));
  });
});

describe("CardStatsTracker persistence", () => {
  it("persists each counted play with its benefits when its encounter ends, and rebuilds the totals from the stored lines", async () => {
    const saved: CardRecord[] = [];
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

    const resumed = new CardStatsTracker({ records: parseCardRecords(saved.map((record) => JSON.stringify(record))) });
    expect(resumed.counts.get("002")).toEqual({ plays: 1, benefits: 1, rounds: 0 });
    expect(resumed.counts.get("152")).toBeUndefined();
  });

  it("skips a stored line that does not match", () => {
    expect(parseCardRecords(["not json", JSON.stringify({ kind: "round" })])).toEqual([]);
  });
});
