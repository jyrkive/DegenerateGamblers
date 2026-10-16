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
    lastTurnResult: "",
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
      { side: "you", name: "You", hp: 12, maxHp: 20, hpText: "12/20", shield: "–", advantage: "–", score: "–", chips: "5" },
    ]);
    expect(table.showShield).toBe(false);
    expect(table.showAdvantage).toBe(false);
  });

  it("gives the place as the floor alone when the run has no room", () => {
    const table = statusTable(makeObservation(1, ["a"], { run: run({ room: null }) }));
    expect(table.place).toBe("Floor 2");
  });

  it("in an encounter shows the player's and the foe's rows, with the foe's stands-at", () => {
    const table = statusTable(
      makeObservation(1, ["a"], {
        run: run(),
        encounter: encounter({ opponent: { name: "Mr. Vance", roomId: "room-1", standsAt: 4, deck: [] } }),
      }),
    );
    expect(table.rows).toEqual([
      { side: "you", name: "You", hp: 15, maxHp: 20, hpText: "15/20", shield: "–", advantage: "–", score: "3/21", chips: "8" },
      {
        side: "foe",
        name: "Mr. Vance",
        hp: 9,
        maxHp: 18,
        hpText: "9/18",
        shield: "–",
        advantage: "–",
        score: "10/21 · stands at 4",
        chips: "2",
      },
    ]);
    expect(table.showShield).toBe(false);
    expect(table.showAdvantage).toBe(false);
  });

  it("leaves the foe's stands-at out when the opponent does not stand", () => {
    const table = statusTable(makeObservation(1, ["a"], { run: run(), encounter: encounter() }));
    expect(table.rows[1]?.score).toBe("10/21");
  });

  it("shows a shrouded score as a question mark, with the stands-at still appended", () => {
    const table = statusTable(
      makeObservation(1, ["a"], {
        run: run(),
        encounter: encounter({
          player: side({ score: null }),
          opponent: { name: "Mr. Vance", roomId: "room-1", standsAt: 2, deck: [] },
          opponentSide: side({ score: null }),
        }),
      }),
    );
    expect(table.rows.map((row) => row.score)).toEqual(["?", "? · stands at 2"]);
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
    const table = statusTable(makeObservation(1, ["a"], { run: run({ chips: 12345 }) }));
    expect(table.rows[0]?.chips).toBe("12,345");
  });
});
