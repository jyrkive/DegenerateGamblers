import { describe, expect, it } from "vitest";
import type { CardView, HitOdds, LogEntry, Observation, RelicView } from "../protocol/index.js";
import { cardView, encounterState, makeObservation, runState, sideState } from "./test-support.js";
import { type ActInput, parseRoundRecords, type RoundRecord, RoundStatsTracker, statsReport, summarizeRounds } from "./stats.js";

interface ObservationOptions {
  actions?: readonly string[];
  hand?: CardView[];
  relics?: readonly string[];
  chips?: number;
  encounterCount?: number;
  foe?: string;
  roomId?: string;
  deck?: CardView[];
}

// An encounter observation: the player has the given sleeve, relics and chips; the foe is "Beam" unless named.
function encounterObs(options: ObservationOptions = {}): Observation {
  const relics: RelicView[] = (options.relics ?? []).map((id) => ({ id, name: `relic ${id}`, text: "", clickable: true }));
  return makeObservation(1, options.actions ?? ["hit", "stand"], {
    run: runState("upward", options.encounterCount ?? 1, { deck: options.deck ?? [] }),
    encounter: encounterState({
      opponent: { name: options.foe ?? "Beam", roomId: options.roomId ?? "beam", standsAt: null, deck: [] },
      player: sideState({ hp: 20, maxHp: 20, score: 12, maxScore: 21, hand: options.hand ?? [], relics, chips: options.chips ?? 0 }),
      opponentSide: sideState({ hp: 20, maxHp: 20 }),
    }),
  });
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
    expect(summary.shrouded).toMatchObject({ hits: 1, busts: 0, stands: 0 });
    expect(summary.shrouded.expected).toBeCloseTo(0.9);
    expect(statsReport(tracker.rounds, { since: 0, digestRounds: 5, current: null })).toContain(
      "| bust chance | hits | expected | busts | stands | hit safe (hindsight, unseen by player) |",
    );
  });

  it("counts blackjack wins by each side and the damage the winner dealt", async () => {
    const tracker = new RoundStatsTracker();
    const before = encounterObs();
    await play(tracker, [
      actInput(before, "stand", [change("hp", "foe", 20, 12), roundEnd("you", { blackjack: true })]),
      actInput(before, "stand", [change("hp", "you", 20, 16), roundEnd("foe")]),
    ]);
    const summary = summarizeRounds(tracker.rounds);
    expect(summary.blackjacks).toEqual({ you: 1, foe: 0 });
    expect(summary.blackjackWins).toEqual({ count: 1, dealt: 8 });
    expect(summary.otherWins).toEqual({ count: 1, dealt: 4 });
    expect(summary.wins).toBe(1);
    expect(summary.losses).toBe(1);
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
});

describe("statsReport", () => {
  it("renders the whole run, the stretch since the last direction, the digest and the deck", async () => {
    const tracker = new RoundStatsTracker();
    const before = encounterObs();
    await play(tracker, [
      actInput(before, "stand", [change("hp", "you", 20, 16), roundEnd("foe")]),
      actInput(before, "stand", [change("hp", "foe", 20, 15), roundEnd("you", { blackjack: true })]),
      actInput(before, "stand", [roundEnd(null)]),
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
    expect(report).toContain("- #2 vs Beam, round 2: won (blackjack). Taken 0, dealt 5 (net).");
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
