import { describe, expect, it } from "vitest";
import type { CardView, HitOdds, LogEntry, Observation, RelicView } from "../protocol/index.js";
import { cardView, encounterState, makeObservation, runState, sideState } from "./test-support.js";
import {
  type ActInput,
  advantageBudget,
  parseRoundRecords,
  type RoundRecord,
  RoundStatsTracker,
  statsReport,
  summarizeRounds,
} from "./stats.js";

interface ObservationOptions {
  actions?: readonly string[];
  hand?: CardView[];
  relics?: readonly string[];
  chips?: number;
  advantage?: number;
  floor?: string;
  encounterCount?: number;
  foe?: string;
  roomId?: string;
  deck?: CardView[];
  // The decision number of the observation (Observation.seq). Defaults to 1.
  seq?: number;
  // The player's score (null when hidden). Defaults to 12.
  score?: number | null;
}

// An encounter observation: the player has the given sleeve, relics, chips and Advantage; the foe is "Beam" unless
// named, on the "upward" floor unless named.
function encounterObs(options: ObservationOptions = {}): Observation {
  const relics: RelicView[] = (options.relics ?? []).map((id) => ({ id, name: `relic ${id}`, text: "", clickable: true }));
  return makeObservation(options.seq ?? 1, options.actions ?? ["hit", "stand"], {
    run: runState(options.floor ?? "upward", options.encounterCount ?? 1, { deck: options.deck ?? [] }),
    encounter: encounterState({
      opponent: { name: options.foe ?? "Beam", roomId: options.roomId ?? "beam", standsAt: null, deck: [] },
      player: sideState({
        hp: 20,
        maxHp: 20,
        score: options.score === undefined ? 12 : options.score,
        maxScore: 21,
        hand: options.hand ?? [],
        relics,
        chips: options.chips ?? 0,
        advantage: options.advantage ?? 0,
      }),
      opponentSide: sideState({ hp: 20, maxHp: 20 }),
    }),
  });
}

// The observation after an act that ends the encounter: the run goes on, with no encounter.
function encounterEnded(): Observation {
  return makeObservation(2, ["continue"], { run: runState("upward", 1), phase: "title" });
}

// A round record built by hand: the given fields over an empty round of the Beam encounter (floor "upward", count 1).
function roundOf(overrides: Partial<RoundRecord> = {}): RoundRecord {
  return {
    kind: "round",
    seq: 1,
    floor: "upward",
    foe: "Beam",
    foeId: "beam",
    encounter: 1,
    round: 1,
    maxHp: { you: 20, foe: 20 },
    hits: [],
    stands: [],
    advantage: { plays: 0, foilPlays: 0, exploits: 0, bargaining: 0, chipotle: 0, chipsSpent: 0, hpSpent: 0 },
    budget: null,
    decisions: [],
    sleevePlays: [],
    result: null,
    damage: {
      you: { gross: 0, recovery: 0, net: 0 },
      foe: { gross: 0, recovery: 0, net: 0 },
    },
    ...overrides,
  };
}

// Damage for a round record: the gross taken by you and dealt to the foe (no recovery).
function damageOf(gross: { you?: number; foe?: number }): RoundRecord["damage"] {
  const side = (value: number | undefined): { gross: number; recovery: number; net: number } => ({
    gross: value ?? 0,
    recovery: 0,
    net: value ?? 0,
  });
  return { you: side(gross.you), foe: side(gross.foe) };
}

function odds(overrides: Partial<HitOdds> = {}): HitOdds {
  return {
    score: 12,
    maxScore: 21,
    shrouded: false,
    drawCount: 10,
    bustCount: 3,
    next: null,
    ...overrides,
  };
}

function change(event: "hp" | "shield", side: "you" | "foe", from: number, to: number, stat?: string): LogEntry {
  return {
    kind: "game",
    event,
    text: `${side} ${event} ${String(from)} to ${String(to)}`,
    data: { side, from, to, ...(stat === undefined ? {} : { stat }) },
  };
}

function bust(side: "you" | "foe"): LogEntry {
  return { kind: "game", event: "bust", text: `${side} busted`, data: { side } };
}

function roundEnd(winner: "you" | "foe" | null, extra: { blackjack?: boolean; youBusted?: boolean; foeBusted?: boolean } = {}): LogEntry {
  return {
    kind: "game",
    event: "round",
    text: "round",
    data: {
      winner,
      damage: 4,
      blackjack: extra.blackjack ?? false,
      spades: 0,
      diamonds: 0,
      hearts: 0,
      everything: 0,
      additional: 0,
      multiplier: 1,
      youScore: 19,
      foeScore: 14,
      youBusted: extra.youBusted ?? false,
      foeBusted: extra.foeBusted ?? false,
    },
  };
}

// One act: the observation it was taken on, the action, and the result (the observation after it is `after`, which
// defaults to the same state).
function actInput(
  before: Observation,
  actionId: string,
  log: LogEntry[] = [],
  extra: { after?: Observation; odds?: HitOdds; hiddenBusts?: ("you" | "foe")[] } = {},
): ActInput {
  return {
    observation: before,
    actionId,
    result: {
      observation: extra.after ?? before,
      log,
      ...(extra.odds === undefined ? {} : { odds: extra.odds }),
      ...(extra.hiddenBusts === undefined ? {} : { hiddenBusts: extra.hiddenBusts }),
    },
  };
}

async function play(tracker: RoundStatsTracker, acts: ActInput[]): Promise<void> {
  for (const act of acts) {
    await tracker.recordAct(act);
  }
}

describe("RoundStatsTracker damage", () => {
  it("nets heals and shields against damage, and leaves max-HP entries out", async () => {
    const tracker = new RoundStatsTracker();
    const before = encounterObs();
    await play(tracker, [
      actInput(before, "hit", [], { odds: odds() }),
      actInput(before, "stand", [
        change("hp", "you", 20, 15),
        change("shield", "you", 4, 0),
        change("hp", "you", 15, 18),
        change("hp", "you", 18, 25, "maxHp"),
        change("shield", "foe", 0, 3),
        roundEnd("foe"),
      ]),
    ]);
    const [round] = tracker.rounds;
    expect(round?.damage.you).toEqual({ gross: 9, recovery: 3, net: 6 });
    expect(round?.damage.foe).toEqual({ gross: 0, recovery: 3, net: -3 });
    expect(round?.result).toMatchObject({ winner: "foe", damage: 4 });
  });

  it("keeps a Chipotle Pepper's HP cost apart from the damage taken", async () => {
    const tracker = new RoundStatsTracker();
    const before = encounterObs({ relics: ["001", "002"], actions: ["activate_relic:1", "stand"] });
    await play(tracker, [
      actInput(before, "activate_relic:1", [change("hp", "you", 20, 16)]),
      actInput(before, "stand", [change("hp", "foe", 20, 17), roundEnd("you")]),
    ]);
    const [round] = tracker.rounds;
    expect(round?.advantage).toMatchObject({ chipotle: 1, hpSpent: 4 });
    expect(round?.damage.you).toEqual({ gross: 0, recovery: 0, net: 0 });
    expect(round?.damage.foe).toEqual({ gross: 3, recovery: 0, net: 3 });
  });

  it("closes a round at its round entry and keeps the damage that follows it", async () => {
    const tracker = new RoundStatsTracker();
    const before = encounterObs();
    await play(tracker, [
      actInput(before, "stand", [roundEnd("foe"), change("hp", "you", 20, 17)]),
    ]);
    expect(tracker.rounds).toHaveLength(1);
    expect(tracker.rounds[0]?.damage.you.gross).toBe(3);
  });
});

describe("RoundStatsTracker advantage", () => {
  it("counts sleeve plays (foil free), exploits and the chip relic's cost", async () => {
    const hand = [cardView("1", { foil: true }), cardView("2")];
    const tracker = new RoundStatsTracker();
    const before = encounterObs({ hand, relics: ["001"], chips: 10, actions: ["play_hand:0", "play_hand:1", "stand"] });
    const after = encounterObs({ hand, relics: ["001"], chips: 0 });
    await play(tracker, [
      actInput(before, "play_hand:0"),
      actInput(before, "play_hand:1"),
      actInput(before, "activate_play:0"),
      actInput(before, "activate_opponent_play:1"),
      actInput(before, "activate_relic:0", [], { after }),
      actInput(before, "stand", [roundEnd("foe")]),
    ]);
    expect(tracker.rounds[0]?.advantage).toEqual({
      plays: 2,
      foilPlays: 1,
      exploits: 2,
      bargaining: 1,
      chipotle: 0,
      chipsSpent: 10,
      hpSpent: 0,
    });
  });

  it.each([
    ["playable", ["play_hand:0", "stand"], ["cards"], "playable"],
    ["buyable with a chip", ["activate_relic:0", "stand"], ["cards"], "buyable"],
    ["locked out", ["stand"], ["cards"], "locked"],
    ["none with an empty sleeve", ["activate_relic:0", "stand"], [], "none"],
  ] as const)("classifies a stand with sleeve cards that is %s", async (label, actions, sleeveCards, expected) => {
    const hand = sleeveCards.length === 0 ? [] : [cardView("1")];
    const tracker = new RoundStatsTracker();
    const before = encounterObs({ actions, hand, relics: ["001"] });
    await play(tracker, [actInput(before, "stand", [roundEnd("you")])]);
    expect(tracker.rounds[0]?.stands[0]?.sleeveAccess).toBe(expected);
  });
});

describe("RoundStatsTracker hits and stands", () => {
  it("records hit bust chances, actual busts, and a stand's odds and hindsight", async () => {
    const tracker = new RoundStatsTracker();
    const before = encounterObs();
    await play(tracker, [
      actInput(before, "hit", [bust("you"), roundEnd("foe", { youBusted: true })], { odds: odds({ bustCount: 3, drawCount: 10 }) }),
      actInput(encounterObs(), "hit", [], { odds: odds({ bustCount: 1, drawCount: 20, shrouded: true }) }),
      actInput(before, "stand", [roundEnd("you")], {
        odds: odds({ score: 14, bustCount: 1, drawCount: 20, next: { id: "7", value: 7, flexible: false, busts: false } }),
      }),
    ]);
    const [first, second] = tracker.rounds;
    expect(first?.hits).toEqual([{ bustChance: 0.3, busted: true, shrouded: false }]);
    expect(first?.result?.youBusted).toBe(true);
    expect(second?.hits).toEqual([{ bustChance: 0.05, busted: false, shrouded: true }]);
    expect(second?.stands).toEqual([
      {
        score: 14,
        maxScore: 21,
        bustChance: 0.05,
        hitWouldBust: false,
        shrouded: false,
        sleeve: 0,
        sleeveAccess: "none",
      },
    ]);
  });
});

describe("RoundStatsTracker hidden busts", () => {
  it("counts a bust the game hid under a moon shroud as the player's bust, and a hidden foe bust as no bust of the player's", async () => {
    const tracker = new RoundStatsTracker();
    const before = encounterObs();
    await play(tracker, [
      actInput(before, "hit", [roundEnd("foe")], { odds: odds({ bustCount: 3, drawCount: 10 }), hiddenBusts: ["you"] }),
      actInput(before, "hit", [roundEnd("you")], { odds: odds({ bustCount: 3, drawCount: 10 }), hiddenBusts: ["foe"] }),
    ]);
    const [first, second] = tracker.rounds;
    expect(first?.hits).toEqual([{ bustChance: 0.3, busted: true, shrouded: false }]);
    expect(first?.result?.youBusted).toBe(false);
    expect(second?.hits).toEqual([{ bustChance: 0.3, busted: false, shrouded: false }]);
  });
});

describe("summarizeRounds", () => {
  it("buckets calibration by bust chance and keeps shrouded decisions apart", async () => {
    const tracker = new RoundStatsTracker();
    const before = encounterObs();
    await play(tracker, [
      actInput(before, "hit", [bust("you"), roundEnd("foe", { youBusted: true })], { odds: odds({ bustCount: 3, drawCount: 10 }) }),
      actInput(before, "hit", [roundEnd("you")], { odds: odds({ bustCount: 9, drawCount: 10, shrouded: true }) }),
      actInput(before, "stand", [roundEnd("you")], {
        odds: odds({ bustCount: 1, drawCount: 20, next: { id: "7", value: 7, flexible: false, busts: false } }),
      }),
    ]);
    const summary = summarizeRounds(tracker.rounds);
    expect(summary.calibration[3]).toMatchObject({ hits: 1, busts: 1, stands: 0, hitSafe: 0 });
    expect(summary.calibration[3]?.expected).toBeCloseTo(0.3);
    expect(summary.calibration[0]).toMatchObject({ hits: 0, stands: 1, hitSafe: 1 });
    expect(summary.calibration[0]?.standExpected).toBeCloseTo(0.05);
    expect(summary.calibration[3]?.standExpected).toBeCloseTo(0);
    expect(summary.shrouded).toMatchObject({ hits: 1, busts: 0, stands: 0 });
    expect(summary.shrouded.expected).toBeCloseTo(0.9);
    expect(summary.shrouded.standExpected).toBeCloseTo(0);
    const report = statsReport(tracker.rounds, { since: 0, digestRounds: 5, current: null });
    expect(report).toContain(
      "| bust chance | hits | expected | busts | stands | stand expected | hit safe (hindsight, unseen by player) |",
    );
    expect(report).toContain("| 0-9% | 0 | 0.0 | 0 | 1 | 0.1 | 1 |");
    expect(report).toContain("stood 12/21, hit bust chance 5%, with sleeve 0 (none)");
  });

  it("counts blackjack wins by each side and the net damage to you and to the foe in them", async () => {
    const tracker = new RoundStatsTracker();
    const before = encounterObs();
    await play(tracker, [
      actInput(before, "stand", [change("hp", "foe", 20, 12), roundEnd("you", { blackjack: true })]),
      actInput(before, "stand", [change("hp", "you", 20, 16), roundEnd("foe")]),
    ]);
    const summary = summarizeRounds(tracker.rounds);
    expect(summary.blackjacks).toEqual({ you: 1, foe: 0 });
    expect(summary.blackjackWins).toEqual({
      you: { count: 1, taken: 0, dealt: 8 },
      foe: { count: 0, taken: 0, dealt: 0 },
    });
    expect(summary.otherWins).toEqual({
      you: { count: 0, taken: 0, dealt: 0 },
      foe: { count: 1, taken: 4, dealt: 0 },
    });
    expect(summary.wins).toBe(1);
    expect(summary.losses).toBe(1);
  });
});

describe("sleeve plays and net wins in the statistics", () => {
  it("bands each sleeve play by the score before it, and averages the score after it", async () => {
    const tracker = new RoundStatsTracker();
    await play(tracker, [
      actInput(encounterObs({ score: 7 }), "play_hand:0", [], { after: encounterObs({ score: 10 }) }),
      actInput(encounterObs({ score: 9 }), "play_hand:0", [], { after: encounterObs({ score: 14 }) }),
      actInput(encounterObs({ score: 25 }), "play_hand:0", [], { after: encounterObs({ score: 22 }) }),
      actInput(encounterObs({ score: -2 }), "play_hand:0", [], { after: encounterObs({ score: 3 }) }),
      actInput(encounterObs(), "stand", [roundEnd("you")]),
    ]);
    expect(summarizeRounds(tracker.rounds).sleevePlays).toEqual([
      { label: "below 0", plays: 1, after: { sum: 3, count: 1 } },
      { label: "0-4", plays: 0, after: { sum: 0, count: 0 } },
      { label: "5-9", plays: 2, after: { sum: 24, count: 2 } },
      { label: "10-14", plays: 0, after: { sum: 0, count: 0 } },
      { label: "15-19", plays: 0, after: { sum: 0, count: 0 } },
      { label: "20 or more", plays: 1, after: { sum: 22, count: 1 } },
    ]);
  });

  it("takes the score after a play that prompts a choice from the choice act that resolves it, not from the play act", async () => {
    // Official Trump Card: play_hand settles in encounter_choice with the score unchanged; the chosen value, its
    // chip cost and the new score land on the following choose act.
    const choice = encounterObs({ score: 21 });
    choice.phase = "encounter_choice";
    const tracker = new RoundStatsTracker();
    await play(tracker, [
      actInput(encounterObs({ score: 21 }), "play_hand:0", [], { after: choice }),
      actInput(choice, "choose:5", [], { after: encounterObs({ score: 17 }) }),
      actInput(encounterObs(), "stand", [roundEnd("you")]),
    ]);
    expect(tracker.rounds[0]?.sleevePlays).toEqual([{ before: 21, after: 17 }]);

    // A choice act that closes the round leaves the score after out, as a play act that closes it does.
    const closing = new RoundStatsTracker();
    await play(closing, [
      actInput(encounterObs({ score: 21 }), "play_hand:0", [], { after: choice }),
      actInput(choice, "choose:5", [roundEnd("you")], { after: encounterObs({ score: 17 }) }),
    ]);
    expect(closing.rounds[0]?.sleevePlays).toEqual([{ before: 21, after: null }]);
  });

  it("leaves the score after a play out when the act closed the round or the encounter changed, and counts a hidden score apart", async () => {
    const tracker = new RoundStatsTracker();
    await play(tracker, [
      actInput(encounterObs({ score: 12 }), "play_hand:0", [roundEnd("you")], { after: encounterObs({ score: 15 }) }),
      actInput(encounterObs({ score: null }), "play_hand:0", [], { after: encounterObs({ score: 4 }) }),
      actInput(encounterObs({ score: 8 }), "play_hand:0", [], { after: encounterEnded() }),
      actInput(encounterObs(), "stand", [roundEnd("foe")]),
    ]);
    const summary = summarizeRounds(tracker.rounds);
    expect(summary.sleevePlaysHidden).toBe(1);
    expect(summary.sleevePlays.filter((band) => band.plays > 0)).toEqual([
      { label: "5-9", plays: 1, after: { sum: 0, count: 0 } },
      { label: "10-14", plays: 1, after: { sum: 0, count: 0 } },
    ]);
  });

  it("keeps the sleeve plays of a round record, and reads an old record without them as none", () => {
    const records = parseRoundRecords([
      JSON.stringify(roundOf({ sleevePlays: [{ before: 12, after: 15 }] })),
      JSON.stringify({ ...roundOf(), sleevePlays: undefined }),
    ]);
    expect(records.map((record) => record.sleevePlays)).toEqual([[{ before: 12, after: 15 }], []]);
  });

  it("prints the sleeve play table and the hidden count after the Stands line", () => {
    const report = statsReport([roundOf({ sleevePlays: [{ before: 7, after: 10 }, { before: null, after: 4 }] })], {
      since: 0,
      digestRounds: 0,
      current: null,
    });
    const lines = report.split("\n");
    const stands = lines.findIndex((line) => line.startsWith("Stands holding sleeve cards:"));
    const table = lines.findIndex((line) => line === "Sleeve plays by the score before them:");
    expect(table).toBeGreaterThan(stands);
    expect(lines.slice(table, table + 4)).toEqual([
      "Sleeve plays by the score before them:",
      "| score before | plays | average score after |",
      "|---|---|---|",
      "| 5-9 | 1 | 10.0 |",
    ]);
    expect(lines[table + 4]).toBe("Sleeve plays with the score hidden: 1.");
  });

  it("prints no sleeve play table when there are no sleeve plays", () => {
    const report = statsReport([roundOf()], { since: 0, digestRounds: 0, current: null });
    expect(report).not.toContain("Sleeve plays");
  });

  it("lists the net damage of the kinds of win that have rounds, per round, taken and dealt", async () => {
    const tracker = new RoundStatsTracker();
    await play(tracker, [
      actInput(encounterObs(), "stand", [change("hp", "foe", 20, 12), roundEnd("you", { blackjack: true })]),
      actInput(encounterObs(), "stand", [change("hp", "you", 20, 16), roundEnd("foe")]),
    ]);
    const report = tracker.report(encounterObs(), { since: 0, digestRounds: 0 });
    expect(report).toContain("Net damage by kind of win, per round (taken / dealt):");
    expect(report).toContain("- your blackjack wins (1 round): 0.0 / 8.0");
    expect(report).toContain("- foe's other wins (1 round): 4.0 / 0.0");
    expect(report).not.toContain("your other wins");
  });

  it("nets a heal into the damage of the win, so the taken or dealt of a win can be negative", async () => {
    const tracker = new RoundStatsTracker();
    await play(tracker, [
      actInput(encounterObs(), "stand", [change("hp", "you", 10, 14), roundEnd("you")]),
      actInput(encounterObs(), "stand", [change("hp", "foe", 10, 13), roundEnd("foe")]),
    ]);
    const report = tracker.report(encounterObs(), { since: 0, digestRounds: 0 });
    expect(report).toContain("- your other wins (1 round): -4.0 / 0.0");
    expect(report).toContain("- foe's other wins (1 round): 0.0 / -3.0");
  });

  it("prints no net damage heading when no round has a win", () => {
    const report = statsReport([roundOf()], { since: 0, digestRounds: 0, current: null });
    expect(report).not.toContain("Net damage by kind of win");
  });
});

describe("RoundStatsTracker persistence and resume", () => {
  it("passes each completed round to persist, in order, with its round number in the encounter", async () => {
    const persisted: RoundRecord[] = [];
    const tracker = new RoundStatsTracker({
      persist: (record) => {
        persisted.push(record);
        return Promise.resolve();
      },
    });
    const first = encounterObs();
    const next = encounterObs({ encounterCount: 2 });
    await play(tracker, [
      actInput(first, "stand", [roundEnd("you")]),
      actInput(first, "stand", [roundEnd("foe")]),
      actInput(next, "stand", [roundEnd("you")]),
    ]);
    expect(persisted).toEqual([...tracker.rounds]);
    expect(persisted.map((record) => [record.kind, record.seq, record.encounter, record.round])).toEqual([
      ["round", 1, 1, 1],
      ["round", 2, 1, 2],
      ["round", 3, 2, 1],
    ]);
    expect(persisted[0]).toMatchObject({ floor: "upward", foe: "Beam", foeId: "beam", maxHp: { you: 20, foe: 20 } });
  });

  it("rebuilds from stored lines and carries on the sequence", async () => {
    const first = new RoundStatsTracker();
    await play(first, [actInput(encounterObs(), "stand", [roundEnd("you")])]);
    const lines = [JSON.stringify(first.rounds[0]), '{"kind":"action"}', "not json"];
    const parsed = parseRoundRecords(lines);
    expect(parsed).toEqual([...first.rounds]);

    const resumed = new RoundStatsTracker({ rounds: parsed });
    await play(resumed, [actInput(encounterObs(), "stand", [roundEnd("foe")])]);
    expect(resumed.rounds.map((record) => [record.seq, record.round])).toEqual([
      [1, 1],
      [2, 2],
    ]);
  });

  it("ignores acts outside an encounter", async () => {
    const tracker = new RoundStatsTracker();
    await tracker.recordAct(actInput(makeObservation(1, ["continue"], { phase: "title" }), "continue", [roundEnd("you")]));
    expect(tracker.rounds).toEqual([]);
  });

  it("closes a round with no result when its round entry does not parse, and skips bad hp data", async () => {
    const tracker = new RoundStatsTracker();
    const before = encounterObs();
    const badHp: LogEntry = { kind: "game", event: "hp", text: "no data" };
    const badRound: LogEntry = { kind: "game", event: "round", text: "round", data: { winner: "nobody" } };
    await play(tracker, [actInput(before, "stand", [badHp, change("hp", "you", 20, 18), badRound])]);
    expect(tracker.rounds).toHaveLength(1);
    expect(tracker.rounds[0]?.result).toBeNull();
    expect(tracker.rounds[0]?.damage.you.gross).toBe(2);
    expect(summarizeRounds(tracker.rounds).unknown).toBe(1);
  });

  it("closes the open round when the encounter ends without a round entry", async () => {
    const tracker = new RoundStatsTracker();
    const first = encounterObs({ seq: 10, advantage: 0, actions: ["activate_play:0", "stand"] });
    const next = encounterObs({ seq: 11, encounterCount: 2, roomId: "next", foe: "Other", advantage: 0 });
    await play(tracker, [
      actInput(first, "activate_play:0", [change("hp", "foe", 5, -4)], { after: encounterEnded() }),
      actInput(next, "stand", [change("hp", "foe", 20, 15), roundEnd("you")]),
    ]);
    expect(tracker.rounds).toHaveLength(2);
    expect(tracker.rounds[0]).toMatchObject({
      seq: 1,
      foe: "Beam",
      encounter: 1,
      round: 1,
      decisions: [10],
      result: null,
      budget: { held: 0, gained: 0, lost: 0, spent: 1 },
    });
    expect(tracker.rounds[0]?.damage.foe.gross).toBe(9);
    expect(tracker.rounds[1]).toMatchObject({ seq: 2, foe: "Other", encounter: 2, round: 1, decisions: [11] });
    expect(tracker.rounds[1]?.budget).toEqual({ held: 0, gained: 0, lost: 0, spent: 0 });
  });
});

describe("statsReport", () => {
  it("renders the whole run, the stretch since the last direction, the digest and the deck", async () => {
    const tracker = new RoundStatsTracker();
    await play(tracker, [
      actInput(encounterObs({ seq: 5 }), "stand", [change("hp", "you", 20, 16), roundEnd("foe")]),
      actInput(encounterObs({ seq: 6 }), "stand", [change("hp", "foe", 20, 15), roundEnd("you", { blackjack: true })]),
      actInput(encounterObs({ seq: 7 }), "stand", [roundEnd(null)]),
    ]);
    const current = encounterObs({
      deck: [cardView("1", { value: 5, suit: "hearts" }), cardView("2", { value: 10, suit: "spades" })],
    });
    const report = tracker.report(current, { since: 1, digestRounds: 2 });
    expect(report).toContain("## Round statistics");
    expect(report).toContain("### Whole run (3 rounds)");
    expect(report).toContain("Results: won 1, lost 1, tied 1.");
    expect(report).toContain("### Since the last direction (2 rounds)");
    expect(report).toContain("### Latest 2 rounds");
    expect(report).toContain("- vs Beam, round 2 (decision #6): won (blackjack). Taken 0, dealt 5 (net).");
    expect(report).toContain("Blackjacks: yours 1 (33%)");
    expect(report).toContain("Hit calibration: no hits or stands with odds.");
    expect(report).toContain("### Deck");
    expect(report).toContain("Cards: 2. Suits: hearts 1, spades 1. Values: 5x1 10x1. Average value: 7.5.");
  });

  it("says so when there is no run or no rounds yet", () => {
    const report = statsReport([], { since: 0, digestRounds: 5, current: null });
    expect(report).toContain("### Whole run\nNo rounds.");
    expect(report).toContain("### Latest rounds\nNone.");
    expect(report).toContain("### Deck\nNo run in progress.");
  });
});

describe("RoundStatsTracker advantage budget", () => {
  it("counts a paid sleeve play as a spend and a foil play as free", async () => {
    const tracker = new RoundStatsTracker();
    const hand = [cardView("1"), cardView("2", { foil: true })];
    const plain = encounterObs({ hand, advantage: 2, actions: ["play_hand:0", "stand"] });
    const afterPlain = encounterObs({ hand, advantage: 1 });
    await play(tracker, [
      actInput(plain, "play_hand:0", [], { after: afterPlain }),
      actInput(afterPlain, "stand", [roundEnd("you")]),
      actInput(afterPlain, "play_hand:1"),
      actInput(afterPlain, "stand", [roundEnd("foe")]),
    ]);
    expect(tracker.rounds[0]?.budget).toEqual({ held: 2, gained: 0, lost: 0, spent: 1 });
    expect(tracker.rounds[1]?.budget).toEqual({ held: 1, gained: 0, lost: 0, spent: 0 });
  });

  it("counts an exploit as a spend", async () => {
    const tracker = new RoundStatsTracker();
    const before = encounterObs({ advantage: 1, actions: ["activate_play:0", "stand"] });
    const after = encounterObs({ advantage: 0 });
    await play(tracker, [actInput(before, "activate_play:0", [], { after }), actInput(after, "stand", [roundEnd("you")])]);
    expect(tracker.rounds[0]?.budget).toEqual({ held: 1, gained: 0, lost: 0, spent: 1 });
  });

  it("counts a gain with no spend, such as a Bargaining Chip activation", async () => {
    const tracker = new RoundStatsTracker();
    const before = encounterObs({ relics: ["001"], chips: 10, advantage: 0, actions: ["activate_relic:0", "stand"] });
    const after = encounterObs({ relics: ["001"], chips: 0, advantage: 1 });
    await play(tracker, [
      actInput(before, "activate_relic:0", [], { after }),
      actInput(after, "stand", [roundEnd("you")]),
    ]);
    expect(tracker.rounds[0]?.budget).toEqual({ held: 0, gained: 1, lost: 0, spent: 0 });
  });

  it("counts a loss with no spend, including a counter that goes negative", async () => {
    const tracker = new RoundStatsTracker();
    const one = encounterObs({ advantage: 1 });
    const zero = encounterObs({ advantage: 0 });
    const minusOne = encounterObs({ advantage: -1 });
    await play(tracker, [
      actInput(one, "hit", [roundEnd("foe")], { after: zero }),
      actInput(zero, "hit", [roundEnd("foe")], { after: minusOne }),
    ]);
    expect(tracker.rounds[0]?.budget).toEqual({ held: 1, gained: 0, lost: 1, spent: 0 });
    expect(tracker.rounds[1]?.budget).toEqual({ held: 0, gained: 0, lost: 1, spent: 0 });
  });

  it("counts a paid sleeve play of a card that grants 10 as a spend of 1 and a gain of 10", async () => {
    const tracker = new RoundStatsTracker();
    const hand = [cardView("1")];
    const before = encounterObs({ hand, advantage: 2, actions: ["play_hand:0", "stand"] });
    const after = encounterObs({ hand, advantage: 11 });
    await play(tracker, [
      actInput(before, "play_hand:0", [], { after }),
      actInput(after, "stand", [roundEnd("you")]),
    ]);
    expect(tracker.rounds[0]?.budget).toEqual({ held: 2, gained: 10, lost: 0, spent: 1 });
  });

  it("counts the spend of the act that ends the encounter, but not its change", async () => {
    const tracker = new RoundStatsTracker();
    const hand = [cardView("1")];
    const before = encounterObs({ hand, advantage: 2, actions: ["play_hand:0", "stand"] });
    await play(tracker, [actInput(before, "play_hand:0", [roundEnd("you")], { after: encounterEnded() })]);
    expect(tracker.rounds[0]?.budget).toEqual({ held: 2, gained: 0, lost: 0, spent: 1 });
  });

  it("counts no change when the act's after observation is in another encounter", async () => {
    const tracker = new RoundStatsTracker();
    const before = encounterObs({ advantage: 2 });
    const nextEncounter = encounterObs({ encounterCount: 2, advantage: 5 });
    await play(tracker, [actInput(before, "hit", [roundEnd("foe")], { after: nextEncounter })]);
    expect(tracker.rounds[0]?.budget).toEqual({ held: 2, gained: 0, lost: 0, spent: 0 });
  });

  it("takes held from the round's first act, and gives a round-closing act's change to the round it closes", async () => {
    const tracker = new RoundStatsTracker();
    await play(tracker, [
      actInput(encounterObs({ advantage: 3 }), "hit", [], { after: encounterObs({ advantage: 2 }) }),
      actInput(encounterObs({ advantage: 2 }), "hit", [roundEnd("foe")], { after: encounterObs({ advantage: 4 }) }),
      actInput(encounterObs({ advantage: 4 }), "stand", [roundEnd("you")]),
    ]);
    expect(tracker.rounds[0]?.budget).toEqual({ held: 3, gained: 2, lost: 1, spent: 0 });
    expect(tracker.rounds[1]?.budget).toEqual({ held: 4, gained: 0, lost: 0, spent: 0 });
  });
});

describe("advantageBudget", () => {
  it("averages the finished encounters and reads the one in progress", () => {
    const rounds = [
      roundOf({ seq: 1, encounter: 1, budget: { held: 4, gained: 1, lost: 0, spent: 1 } }),
      roundOf({ seq: 2, encounter: 1, budget: { held: 3, gained: 0, lost: 2, spent: 0 } }),
      roundOf({ seq: 3, encounter: 2, budget: { held: 6, gained: 0, lost: 0, spent: 2 } }),
      roundOf({ seq: 4, encounter: 3, budget: { held: 5, gained: 3, lost: 0, spent: 1 } }),
    ];
    expect(advantageBudget(rounds, encounterObs({ encounterCount: 3 }))).toEqual({
      finished: { count: 2, held: 5, gained: 0.5, lost: 1, spent: 1.5, end: 3 },
      inProgress: { held: 5, gained: 3, lost: 0, spent: 1 },
    });
  });

  it("keeps an encounter whole when the stretch since the last direction starts inside it", () => {
    const rounds = [
      roundOf({ seq: 1, encounter: 1, budget: { held: 0, gained: 1, lost: 0, spent: 0 } }),
      roundOf({ seq: 2, encounter: 1, round: 2, budget: { held: 1, gained: 1, lost: 0, spent: 1 } }),
      roundOf({ seq: 3, encounter: 2, budget: { held: 0, gained: 2, lost: 0, spent: 1 } }),
    ];
    expect(advantageBudget(rounds, null, 1)).toEqual({
      finished: { count: 2, held: 0, gained: 2, lost: 0, spent: 1, end: 1 },
      inProgress: null,
    });
  });

  it("treats the same encounter count and foe on two floors as two encounters", () => {
    const rounds = [
      roundOf({ seq: 1, floor: "upward", budget: { held: 4, gained: 0, lost: 0, spent: 1 } }),
      roundOf({ seq: 2, floor: "downward", budget: { held: 2, gained: 0, lost: 0, spent: 0 } }),
    ];
    expect(advantageBudget(rounds, null)).toEqual({
      finished: { count: 2, held: 3, gained: 0, lost: 0, spent: 0.5, end: 2.5 },
      inProgress: null,
    });
  });

  it("skips rounds whose budget is null", () => {
    const rounds = [
      roundOf({ seq: 1, encounter: 1, budget: { held: 4, gained: 0, lost: 0, spent: 1 } }),
      roundOf({ seq: 2, encounter: 2, budget: null }),
      roundOf({ seq: 3, encounter: 2, budget: { held: 9, gained: 0, lost: 0, spent: 1 } }),
    ];
    expect(advantageBudget(rounds, null)).toEqual({
      finished: { count: 2, held: 6.5, gained: 0, lost: 0, spent: 1, end: 5.5 },
      inProgress: null,
    });
  });

  it("has no encounter in progress when the current observation is missing or in another encounter", () => {
    const rounds = [roundOf({ seq: 1, encounter: 1, budget: { held: 4, gained: 0, lost: 0, spent: 1 } })];
    const zero = { held: 0, gained: 0, lost: 0, spent: 0, end: 0 };
    expect(advantageBudget(rounds, null)).toEqual({ finished: { count: 1, ...zero, held: 4, spent: 1, end: 3 }, inProgress: null });
    expect(advantageBudget(rounds, encounterObs({ encounterCount: 2 }))).toEqual({
      finished: { count: 1, ...zero, held: 4, spent: 1, end: 3 },
      inProgress: null,
    });
    expect(advantageBudget(rounds, makeObservation(1, [], { phase: "title" }))).toEqual({
      finished: { count: 1, ...zero, held: 4, spent: 1, end: 3 },
      inProgress: null,
    });
  });

  it("reports zero averages when no encounter is finished", () => {
    const rounds = [roundOf({ seq: 1, encounter: 1, budget: { held: 4, gained: 0, lost: 0, spent: 1 } })];
    expect(advantageBudget(rounds, encounterObs({ encounterCount: 1 }))).toEqual({
      finished: { count: 0, held: 0, gained: 0, lost: 0, spent: 0, end: 0 },
      inProgress: { held: 4, gained: 0, lost: 0, spent: 1 },
    });
    expect(advantageBudget([], null)).toEqual({
      finished: { count: 0, held: 0, gained: 0, lost: 0, spent: 0, end: 0 },
      inProgress: null,
    });
  });
});

describe("statsReport advantage budget", () => {
  it("places the budget table after the per-round Advantage line", () => {
    const rounds = [
      roundOf({ seq: 1, encounter: 1, budget: { held: 4, gained: 1, lost: 0, spent: 1 } }),
      roundOf({ seq: 2, encounter: 2, budget: { held: 3, gained: 0, lost: 1, spent: 0 } }),
      roundOf({ seq: 3, encounter: 3, budget: { held: 5, gained: 2, lost: 0, spent: 1 } }),
    ];
    const report = statsReport(rounds, { since: 0, digestRounds: 0, current: encounterObs({ encounterCount: 3 }) });
    const lines = report.split("\n");
    const at = lines.findIndex((line) => line.startsWith("Advantage per round:"));
    expect(lines.slice(at + 1, at + 6)).toEqual([
      "Advantage budget per encounter:",
      "| encounters | held at the start | gained | lost to effects | spent | held at the end |",
      "|---|---|---|---|---|---|",
      "| average of 2 finished | 3.5 | 0.5 | 0.5 | 0.5 | 3.0 |",
      "| ongoing encounter | 5 | 2 | 0 | 1 | N/A |",
    ]);
    expect(lines[at + 6]).toMatch(/^Stands holding sleeve cards:/);
  });

  it("shows only the in-progress row when no encounter is finished", () => {
    const rounds = [roundOf({ seq: 1, encounter: 1, budget: { held: 2, gained: 0, lost: 0, spent: 1 } })];
    const report = statsReport(rounds, { since: 0, digestRounds: 0, current: encounterObs({ encounterCount: 1 }) });
    expect(report).toContain("| ongoing encounter | 2 | 0 | 0 | 1 | N/A |");
    expect(report).not.toContain("average of");
    expect(report).not.toContain("none finished yet");
  });

  it("has no budget table when no round has a budget", () => {
    const report = statsReport([roundOf({ seq: 1, budget: null })], { since: 0, digestRounds: 0, current: encounterObs() });
    expect(report).toContain("Advantage per round:");
    expect(report).not.toContain("Advantage budget per encounter");
    expect(report).not.toContain("| ongoing encounter |");
  });

  it("uses whole encounter budgets for the stretch since the last direction", () => {
    const rounds = [
      roundOf({ seq: 1, encounter: 1, budget: { held: 0, gained: 1, lost: 0, spent: 0 } }),
      roundOf({ seq: 2, encounter: 1, round: 2, budget: { held: 1, gained: 1, lost: 0, spent: 1 } }),
      roundOf({ seq: 3, encounter: 2, budget: { held: 0, gained: 2, lost: 0, spent: 1 } }),
    ];
    const report = statsReport(rounds, { since: 1, digestRounds: 0, current: null });
    const since = report.slice(report.indexOf("### Since the last direction"));
    expect(since).toContain("| average of 2 finished | 0.0 | 2.0 | 0.0 | 1.0 | 1.0 |");
  });
});

describe("parseRoundRecords budget", () => {
  it("parses a stored line without a budget as budget null", () => {
    const stored: Partial<RoundRecord> = { ...roundOf() };
    delete stored.budget;
    const [parsed] = parseRoundRecords([JSON.stringify(stored)]);
    expect(parsed?.budget).toBeNull();
    expect(parsed?.foe).toBe("Beam");
  });
});

describe("RoundStatsTracker decisions", () => {
  it("records each act's decision number in its round, in order", async () => {
    const tracker = new RoundStatsTracker();
    const hand = [cardView("1")];
    const outside = makeObservation(13, ["continue"], { phase: "title" });
    await play(tracker, [
      actInput(encounterObs({ seq: 10, hand, actions: ["play_hand:0", "hit", "stand"] }), "play_hand:0"),
      actInput(encounterObs({ seq: 11 }), "activate_play:0"),
      actInput(encounterObs({ seq: 12 }), "hit", [roundEnd("foe")]),
      actInput(outside, "continue", [roundEnd("you")]),
      actInput(encounterObs({ seq: 14 }), "stand", [roundEnd("you")]),
    ]);
    expect(tracker.rounds.map((round) => round.decisions)).toEqual([[10, 11, 12], [14]]);
  });
});

describe("decision numbers in the report", () => {
  it("writes the decisions of a round as ranges and a lone decision as one number", () => {
    const rounds = [
      roundOf({ seq: 1, round: 1, decisions: [41, 42, 43, 44, 46] }),
      roundOf({ seq: 2, round: 2, decisions: [7] }),
      roundOf({ seq: 3, round: 3, decisions: [51, 52, 60, 61, 62, 70] }),
    ];
    const report = statsReport(rounds, { since: 0, digestRounds: 5, current: null });
    expect(report).toContain("- vs Beam, round 1 (decisions #41-#44, #46): result unknown.");
    expect(report).toContain("- vs Beam, round 2 (decision #7): result unknown.");
    expect(report).toContain("- vs Beam, round 3 (decisions #51-#52, #60-#62, #70): result unknown.");
  });

  it("shows the decisions of the biggest round, not its round counter", () => {
    const rounds = [
      roundOf({ seq: 1, round: 1, decisions: [30, 31], damage: damageOf({ you: 4 }) }),
      roundOf({ seq: 2, round: 2, foe: "Dwarf", decisions: [50, 51, 52], damage: damageOf({ you: 9 }) }),
      roundOf({ seq: 3, round: 3, decisions: [70], damage: damageOf({ foe: 6 }) }),
    ];
    const report = statsReport(rounds, { since: 0, digestRounds: 0, current: null });
    expect(report).toContain("Biggest round, gross: taken 9 (vs Dwarf, decisions #50-#52); dealt 6 (vs Beam, decision #70).");
    expect(report).not.toContain("#2)");
    expect(report).not.toContain("#3)");
  });

  it("parses a stored round without decisions as an empty list, with no label in the digest or the biggest round", () => {
    const stored: Partial<RoundRecord> = { ...roundOf({ damage: damageOf({ you: 5 }) }) };
    delete stored.decisions;
    const parsed = parseRoundRecords([JSON.stringify(stored)]);
    expect(parsed[0]?.decisions).toEqual([]);
    const report = statsReport(parsed, { since: 0, digestRounds: 5, current: null });
    expect(report).toContain("- vs Beam, round 1: result unknown. Taken 5, dealt 0 (net).");
    expect(report).toContain("Biggest round, gross: taken 5 (vs Beam); dealt none.");
  });

  it("keeps the round counter for the since filter, apart from the decision numbers", async () => {
    const tracker = new RoundStatsTracker();
    await play(tracker, [
      actInput(encounterObs({ seq: 40 }), "stand", [roundEnd("you")]),
      actInput(encounterObs({ seq: 41 }), "stand", [roundEnd("foe")]),
      actInput(encounterObs({ seq: 42 }), "stand", [roundEnd("you")]),
    ]);
    expect(tracker.rounds.map((round) => round.seq)).toEqual([1, 2, 3]);
    expect(tracker.rounds.map((round) => round.decisions)).toEqual([[40], [41], [42]]);
    const report = statsReport(tracker.rounds, { since: 1, digestRounds: 0, current: null });
    expect(report).toContain("### Since the last direction (2 rounds)");
  });
});
