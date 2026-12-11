import { describe, expect, it } from "vitest";
import type { RoundRecord } from "../agent/stats.js";
import { renderLogEntry } from "../agent/prompt.js";
import type { LogEntry } from "../protocol/index.js";
import { publicMove, publicMoves, publicRound, ROUND_FIELD_CLASS } from "./history.js";
import { snakeKey } from "./snake.js";

function roundFixture(overrides: Partial<RoundRecord> = {}): RoundRecord {
  return {
    kind: "round",
    seq: 4,
    floor: "f1",
    foe: "Bard",
    foeId: "bard",
    encounter: 1,
    round: 2,
    maxHp: { you: 20, foe: 15 },
    hits: [{ bustChance: 0.25, busted: false, shrouded: false }],
    stands: [
      { score: 18, maxScore: 21, bustChance: 0.4, hitWouldBust: true, shrouded: false, sleeve: 0, sleeveAccess: "none" },
      { score: 19, maxScore: 21, bustChance: null, hitWouldBust: null, shrouded: true, sleeve: 1, sleeveAccess: "playable" },
    ],
    advantage: { plays: 1, foilPlays: 0, exploits: 0, bargaining: 0, chipotle: 0, chipsSpent: 0, hpSpent: 0 },
    budget: null,
    decisions: [4, 5],
    sleevePlays: [],
    result: null,
    damage: { you: { gross: 3, recovery: 0, net: 3 }, foe: { gross: 0, recovery: 0, net: 0 } },
    ...overrides,
  };
}

function pairs(entries: [string, unknown][]): Record<string, unknown> {
  return Object.fromEntries(entries);
}

describe("publicRound", () => {
  it("drops the odds and the would-bust flag, and keeps the other fields", () => {
    const out = publicRound(roundFixture());
    expect(out.hits).toEqual([pairs([["busted", false], ["shrouded", false]])]);
    expect(out.stands).toEqual([
      pairs([["score", 18], ["max_score", 21], ["shrouded", false], ["sleeve", 0], ["sleeve_access", "none"]]),
      pairs([["score", null], ["max_score", 21], ["shrouded", true], ["sleeve", 1], ["sleeve_access", "playable"]]),
    ]);
    expect(out.foe_id).toBe("bard");
    expect(out.decisions).toEqual([4, 5]);
  });

  it("nulls the score of a shrouded stand and keeps the score of a visible one", () => {
    const out = publicRound(roundFixture({
      stands: [{ score: 12, maxScore: 21, bustChance: null, hitWouldBust: null, shrouded: true, sleeve: 0, sleeveAccess: "none" }],
    }));
    expect(out.stands).toEqual([
      pairs([["score", null], ["max_score", 21], ["shrouded", true], ["sleeve", 0], ["sleeve_access", "none"]]),
    ]);
  });

  it("has every field classified and present in the output, except the withheld ones", () => {
    const out = publicRound(roundFixture());
    const shown = Object.entries(ROUND_FIELD_CLASS).filter(([, fieldClass]) => fieldClass !== "withheld").map(([key]) => snakeKey(key));
    expect(Object.keys(out).sort()).toEqual(shown.sort());
  });

  it("leaves the sleeve plays out, since the player must not see the score before and after them", () => {
    const out = publicRound(roundFixture({ sleevePlays: [{ before: 4, after: 9 }] }));
    expect(Object.keys(out)).not.toContain("sleeve_plays");
  });
});

describe("publicMove", () => {
  it("renders the log as the act entries do", () => {
    const log: LogEntry[] = [{ kind: "note", text: "The bard took the hit." }];
    const out = publicMove({ seq: 3, phase: "encounter", actionId: "hit", label: "Hit", log });
    expect(out).toEqual(pairs([
      ["seq", 3],
      ["phase", "encounter"],
      ["action_id", "hit"],
      ["label", "Hit"],
      ["log", log.map(entry => renderLogEntry(entry))],
    ]));
  });

  it("keeps the order of the moves", () => {
    const moves = publicMoves([
      { seq: 1, phase: "encounter", actionId: "hit", label: "Hit", log: [] },
      { seq: 2, phase: "encounter", actionId: "stand", label: "Stand", log: [] },
    ]);
    expect(moves.map(move => move.action_id)).toEqual(["hit", "stand"]);
  });
});
