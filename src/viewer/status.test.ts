import { describe, expect, it } from "vitest";
import { makeObservation } from "../agent/test-support.js";
import type { EncounterState, RunState, SideState } from "../protocol/observation.js";
import { statusTable } from "./status.js";

function side(overrides: Partial<SideState> = {}): SideState {
  return {
    hp: 20,
    maxHp: 20,
    shield: 0,
    chips: 0,
    score: 0,
    maxScore: 21,
    advantage: 0,
    hand: [],
    playPile: [],
    discardPile: [],
    drawPile: null,
    drawCount: 0,
    nextDraw: null,
    luckyCharms: [],
    relics: [],
    stood: false,
    busted: false,
    ...overrides,
  };
}

function run(overrides: Partial<RunState> = {}): RunState {
  return {
    seed: "seed",
    floor: "Floor 2",
    encounterCount: 3,
    hp: 12,
    maxHp: 20,
    chips: 5,
    deck: [],
    relics: [],
    luckyCharms: [],
    room: { id: "room-1", name: "Back Alley", type: "encounter" },
    ...overrides,
  };
}

function encounter(overrides: Partial<EncounterState> = {}): EncounterState {
  return {
    opponent: { name: "Mr. Vance", roomId: "room-1", standsAt: null, deck: [] },
    player: side({ hp: 15, chips: 8, score: 3 }),
    opponentSide: side({ hp: 9, maxHp: 18, chips: 2, score: 10 }),
    playOrderReversed: false,
    ...overrides,
  };
}

describe("statusTable", () => {
  it("has no place and no rows without an observation", () => {
    expect(statusTable(null)).toEqual({ place: null, rows: [], showShield: false, showAdvantage: false });
  });

  it("outside an encounter shows only the player's row, from the run, with no score", () => {
    const table = statusTable(makeObservation(1, ["a"], { run: run() }));
    expect(table.place).toBe("Floor 2 · Back Alley");
    expect(table.rows).toEqual([
      {
        side: "you",
        name: "You",
        hp: 12,
        maxHp: 20,
        hpText: "12",
        maxHpText: "20",
        shield: "–",
        advantage: "–",
        score: "–",
        maxScore: null,
        chips: "5",
      },
    ]);
    expect(table.showShield).toBe(false);
    expect(table.showAdvantage).toBe(false);
  });

  it("outside an encounter shows the run's carried advantage", () => {
    const table = statusTable(makeObservation(1, ["a"], { run: run({ advantage: 2 }) }));
    expect(table.rows[0]?.advantage).toBe("2");
    expect(table.showAdvantage).toBe(true);
  });

  it("gives the place as the floor alone when the run has no room", () => {
    const table = statusTable(makeObservation(1, ["a"], { run: run({ room: null }) }));
    expect(table.place).toBe("Floor 2");
  });

  it("in an encounter shows the player's and the foe's rows, with HP and score each split into parts", () => {
    const table = statusTable(makeObservation(1, ["a"], { run: run(), encounter: encounter() }));
    expect(table.rows).toEqual([
      {
        side: "you",
        name: "You",
        hp: 15,
        maxHp: 20,
        hpText: "15",
        maxHpText: "20",
        shield: "–",
        advantage: "–",
        score: "3",
        maxScore: "21",
        chips: "8",
      },
      {
        side: "foe",
        name: "Mr. Vance",
        hp: 9,
        maxHp: 18,
        hpText: "9",
        maxHpText: "18",
        shield: "–",
        advantage: "–",
        score: "10",
        maxScore: "21",
        chips: "2",
      },
    ]);
    expect(table.showShield).toBe(false);
    expect(table.showAdvantage).toBe(false);
  });

  it("shows a shrouded score as a question mark alone, with no maximum", () => {
    const table = statusTable(
      makeObservation(1, ["a"], {
        run: run(),
        encounter: encounter({ player: side({ score: null }), opponentSide: side({ score: null }) }),
      }),
    );
    expect(table.rows.map((row) => [row.score, row.maxScore])).toEqual([
      ["?", null],
      ["?", null],
    ]);
  });

  it("does not show the foe's stands-at in the score", () => {
    const table = statusTable(
      makeObservation(1, ["a"], {
        run: run(),
        encounter: encounter({ opponent: { name: "Mr. Vance", roomId: "room-1", standsAt: 4, deck: [] } }),
      }),
    );
    expect(table.rows[1]?.score).toBe("10");
    expect(table.rows[1]?.maxScore).toBe("21");
  });

  it("shows the Shield column when a side has a shield, with a zero side as a dash", () => {
    const table = statusTable(
      makeObservation(1, ["a"], {
        run: run(),
        encounter: encounter({ opponentSide: side({ shield: 4, score: 10 }) }),
      }),
    );
    expect(table.showShield).toBe(true);
    expect(table.showAdvantage).toBe(false);
    expect(table.rows.map((row) => row.shield)).toEqual(["–", "4"]);
  });

  it("shows the Advantage column when a side has an advantage, with a zero side as a dash", () => {
    const table = statusTable(
      makeObservation(1, ["a"], {
        run: run(),
        encounter: encounter({ player: side({ hp: 15, chips: 8, score: 3, advantage: -2 }) }),
      }),
    );
    expect(table.showAdvantage).toBe(true);
    expect(table.showShield).toBe(false);
    expect(table.rows.map((row) => row.advantage)).toEqual(["-2", "–"]);
  });

  it("formats large counts with separators", () => {
    const table = statusTable(makeObservation(1, ["a"], { run: run({ chips: 12345, maxHp: 12345, hp: 12000 }) }));
    expect(table.rows[0]?.chips).toBe("12,345");
    expect(table.rows[0]?.hpText).toBe("12,000");
    expect(table.rows[0]?.maxHpText).toBe("12,345");
  });
});
