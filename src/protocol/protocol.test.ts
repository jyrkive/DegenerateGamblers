import { describe, expect, it } from "vitest";
import {
  decisionSchema,
  encounterStateSchema,
  observationSchema,
  optionViewSchema,
  phaseSchema,
  responseSchema,
  sideStateSchema,
} from "./index.js";

const card = {
  id: "040",
  name: "Hearts",
  suit: "Hearts",
  value: 4,
  x: null,
  foil: false,
  text: "Hearts heal you.",
  flags: [],
};

const side = {
  hp: 10,
  maxHp: 10,
  shield: 0,
  chips: 5,
  score: null,
  maxScore: 21,
  advantage: 1,
  hand: [card],
  playPile: [{ hidden: true }, card],
  discardPile: [card],
  drawPile: null,
  drawCount: 3,
  nextDraw: null,
  luckyCharms: [{ id: 1, name: "Lucky Penny", x: null, text: "", clickable: false }],
  lastTurnResult: "",
};

const encounter = {
  opponent: { name: "Bartender", roomId: "tavern", standsAt: 17, deck: [card] },
  player: side,
  opponentSide: side,
  playOrderReversed: false,
};

describe("protocol schemas", () => {
  it("accepts an observation with null decision, run, encounter, dialogue and realtime", () => {
    const parsed = observationSchema.safeParse({
      seq: 0,
      settled: false,
      phase: "busy",
      decision: null,
      run: null,
      encounter: null,
      dialogue: null,
      realtime: null,
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects an observation that omits the dialogue field", () => {
    const parsed = observationSchema.safeParse({
      seq: 0,
      settled: false,
      phase: "busy",
      decision: null,
      run: null,
      encounter: null,
      realtime: null,
    });
    expect(parsed.success).toBe(false);
  });

  it("accepts realtime values with optional history", () => {
    const parsed = observationSchema.safeParse({
      seq: 2,
      settled: true,
      phase: "event",
      decision: null,
      run: null,
      encounter: null,
      dialogue: "Welcome back!",
      realtime: { elapsedMs: 1200, values: { currentValue: 3.5, sold: false, label: "up" }, history: [1, 2, 3] },
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects a phase outside the protocol", () => {
    expect(phaseSchema.safeParse("in_menu").success).toBe(false);
  });

  it("accepts the event_choice phase", () => {
    expect(phaseSchema.safeParse("event_choice").success).toBe(true);
  });

  it("parses a failed response with details", () => {
    const parsed = responseSchema.safeParse({
      id: 3,
      ok: false,
      error: { code: "action_rejected", message: "nothing happened", details: "text" },
    });
    expect(parsed.success).toBe(true);
  });

  it("accepts hidden, card, room and text options", () => {
    expect(optionViewSchema.safeParse({ hidden: true }).success).toBe(true);
    expect(optionViewSchema.safeParse(card).success).toBe(true);
    expect(optionViewSchema.safeParse({ id: "tavern", name: "Tavern", type: "tavern" }).success).toBe(true);
    expect(optionViewSchema.safeParse({ name: "Lucky Penny", text: "Gain chips." }).success).toBe(true);
  });

  it("rejects an option that matches none of the shapes", () => {
    expect(optionViewSchema.safeParse({ name: "Missing text" }).success).toBe(false);
  });

  it("accepts a decision with options", () => {
    const parsed = decisionSchema.safeParse({
      phase: "reward",
      prompt: "Choose a reward.",
      actions: [{ id: "reward:0", label: "Take Hearts" }],
      options: [card, { hidden: true }],
    });
    expect(parsed.success).toBe(true);
  });

  it("allows a null score and null draw pile on a moon-shrouded side", () => {
    expect(sideStateSchema.safeParse(side).success).toBe(true);
    expect(sideStateSchema.safeParse({ ...side, score: 14 }).success).toBe(true);
  });

  it("requires the next draw card to be a card or null", () => {
    expect(sideStateSchema.safeParse({ ...side, nextDraw: { hidden: true } }).success).toBe(false);
  });

  it("parses an encounter with the opponent's standing point and deck", () => {
    expect(encounterStateSchema.safeParse(encounter).success).toBe(true);
    const withoutStandsAt = {
      ...encounter,
      opponent: { ...encounter.opponent, standsAt: undefined },
    };
    expect(encounterStateSchema.safeParse(withoutStandsAt).success).toBe(false);
  });
});
