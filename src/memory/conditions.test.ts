import { describe, expect, it } from "vitest";
import type { CardView, EncounterState, HiddenCard, LuckyCharmView, RelicView, RunState, SideState } from "../protocol/observation.js";
import { makeObservation } from "../agent/test-support.js";
import { activeConditions, checkCondition, conditionsHold, isAlwaysMemory } from "./conditions.js";
import type { MemoryCondition } from "./types.js";

function card(id: string): CardView {
  return { id, name: `Card ${id}`, suit: null, value: null, x: null, foil: false, text: "", flags: [] };
}

function relic(id: string): RelicView {
  return { id, name: `Chip ${id}`, text: "", clickable: false };
}

function charm(id: number): LuckyCharmView {
  return { id, name: `Charm ${String(id)}`, x: null, text: "" };
}

function side(overrides: Partial<SideState> = {}): SideState {
  return {
    hp: 10,
    maxHp: 10,
    shield: 0,
    chips: 0,
    score: null,
    maxScore: 0,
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

const RUN: RunState = {
  seed: "seed",
  floor: "floor_1",
  encounterCount: 2,
  hp: 10,
  maxHp: 10,
  chips: 0,
  deck: [card("101")],
  relics: [relic("185")],
  luckyCharms: [charm(3)],
  room: null,
};

const ENCOUNTER: EncounterState = {
  opponent: { name: "Foe", roomId: "tavern", standsAt: null, deck: [card("205"), { hidden: true } satisfies HiddenCard] },
  player: side({ relics: [relic("186")] }),
  opponentSide: side({ luckyCharms: [{ ...charm(7), clickable: false }] }),
  playOrderReversed: false,
};

describe("activeConditions", () => {
  it("holds only always when nothing is offered, and no run or encounter is shown", () => {
    expect([...activeConditions(makeObservation(1, []))]).toEqual(["always"]);
  });

  it("holds the offers of the decision by kind and id", () => {
    const observation = makeObservation(1, [], {
      decision: {
        phase: "encounter",
        prompt: "",
        actions: [],
        offers: [
          { kind: "card", id: "101", name: "Card 101" },
          { kind: "chip", id: "185", name: "Chip 185" },
          { kind: "charm", id: "3", name: "Charm 3" },
          { kind: "floor", id: "tavern", name: "Tavern" },
          { kind: "foe", id: "dealer", name: "Dealer" },
        ],
      },
    });
    const active = activeConditions(observation);
    expect(active).toEqual(
      new Set([
        "always",
        "card_offered:101",
        "chip_offered:185",
        "charm_offered:3",
        "floor_offered:tavern",
        "foe_offered:dealer",
      ]),
    );
  });

  it("holds the run's deck, relics and lucky charms as owned", () => {
    const active = activeConditions(makeObservation(1, [], { run: RUN }));
    expect(active.has("card_owned:101")).toBe(true);
    expect(active.has("chip_owned:185")).toBe(true);
    expect(active.has("charm_owned:3")).toBe(true);
    expect(active.has("card_offered:101")).toBe(false);
  });

  it("holds the encounter's foe, its visible deck, the player's live relics and the foe's charms", () => {
    const active = activeConditions(makeObservation(1, [], { encounter: ENCOUNTER }));
    expect(active.has("foe_playing:tavern")).toBe(true);
    expect(active.has("card_in_foe_deck:205")).toBe(true);
    expect(active.has("chip_owned:186")).toBe(true);
    expect(active.has("charm_foe_owned:7")).toBe(true);
  });

  it("does not hold a hidden card of the foe's deck", () => {
    const active = activeConditions(makeObservation(1, [], { encounter: ENCOUNTER }));
    expect([...active].filter((key) => key.startsWith("card_in_foe_deck:"))).toEqual(["card_in_foe_deck:205"]);
  });

  it("counts a chip in the player's live relic list during an encounter, as Chip off the Old Block copies do", () => {
    const encounter: EncounterState = { ...ENCOUNTER, player: side({ relics: [relic("999")] }) };
    const active = activeConditions(makeObservation(1, [], { encounter }));
    expect(active.has("chip_owned:999")).toBe(true);
  });
});

describe("checkCondition", () => {
  it("accepts a known kind with an id of its format", () => {
    expect(checkCondition("card_owned", "185")).toEqual({ ok: true, condition: { kind: "card_owned", id: "185" } });
    expect(checkCondition("charm_owned", "7")).toEqual({ ok: true, condition: { kind: "charm_owned", id: "7" } });
    expect(checkCondition("floor_offered", "tavern")).toEqual({
      ok: true,
      condition: { kind: "floor_offered", id: "tavern" },
    });
  });

  it("accepts always with no id", () => {
    expect(checkCondition("always", null)).toEqual({ ok: true, condition: { kind: "always", id: null } });
  });

  it("rejects an unknown kind", () => {
    expect(checkCondition("boss_owned", "1")).toEqual({ ok: false, error: 'unknown condition kind "boss_owned"' });
  });

  it("rejects an id on always", () => {
    expect(checkCondition("always", "1")).toEqual({ ok: false, error: 'condition "always" takes no id' });
  });

  it("rejects a missing id, or one of the wrong format", () => {
    expect(checkCondition("card_owned", null).ok).toBe(false);
    expect(checkCondition("card_owned", "18").ok).toBe(false);
    expect(checkCondition("charm_owned", "x").ok).toBe(false);
    expect(checkCondition("foe_playing", "Tavern").ok).toBe(false);
  });
});

describe("conditionsHold", () => {
  const active = new Set(["always", "card_owned:101"]);

  it("holds when any one condition is active", () => {
    const conditions: MemoryCondition[] = [
      { kind: "chip_owned", id: "185" },
      { kind: "card_owned", id: "101" },
    ];
    expect(conditionsHold(conditions, active)).toBe(true);
  });

  it("does not hold when none is active, and never for an empty list", () => {
    expect(conditionsHold([{ kind: "card_owned", id: "102" }], active)).toBe(false);
    expect(conditionsHold([], active)).toBe(false);
  });

  it("marks a memory with an always condition as always, and no other", () => {
    expect(isAlwaysMemory([{ kind: "always", id: null }])).toBe(true);
    expect(isAlwaysMemory([{ kind: "card_owned", id: "101" }])).toBe(false);
    expect(isAlwaysMemory([])).toBe(false);
  });
});
