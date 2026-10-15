import { describe, expect, it } from "vitest";
import type { Decision, EncounterState, Observation, SideState } from "../protocol/index.js";
import { choosePolicyAction } from "./smoke-policy.js";

function side(score: number | null): SideState {
  return {
    hp: 10,
    maxHp: 10,
    shield: 0,
    chips: 0,
    score,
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
  };
}

function encounter(score: number | null): EncounterState {
  return {
    opponent: { name: "Bartender", roomId: "tavern", standsAt: 17, deck: [] },
    player: side(score),
    opponentSide: side(null),
    playOrderReversed: false,
  };
}

function observation(decision: Decision | null, enc: EncounterState | null = null): Observation {
  return {
    seq: 1,
    settled: true,
    phase: decision?.phase ?? "busy",
    decision,
    run: null,
    encounter: enc,
    dialogue: null,
    realtime: null,
  };
}

function makeDecision(phase: Decision["phase"], actionIds: readonly string[]): Decision {
  return {
    phase,
    prompt: "",
    actions: actionIds.map((id) => ({ id, label: id })),
  };
}

describe("choosePolicyAction", () => {
  it("hits when the player's score is below the threshold", () => {
    const obs = observation(makeDecision("encounter", ["hit", "stand"]), encounter(12));
    expect(choosePolicyAction(obs)).toEqual({ kind: "act", actionId: "hit" });
  });

  it("hits when the score is unknown", () => {
    const obs = observation(makeDecision("encounter", ["hit", "stand"]), encounter(null));
    expect(choosePolicyAction(obs)).toEqual({ kind: "act", actionId: "hit" });
  });

  it("stands at the threshold and above", () => {
    expect(choosePolicyAction(observation(makeDecision("encounter", ["hit", "stand"]), encounter(17)))).toEqual({
      kind: "act",
      actionId: "stand",
    });
    expect(choosePolicyAction(observation(makeDecision("encounter", ["hit", "stand"]), encounter(20)))).toEqual({
      kind: "act",
      actionId: "stand",
    });
  });

  it("stands when hitting is not offered", () => {
    const obs = observation(makeDecision("encounter", ["stand"]), encounter(4));
    expect(choosePolicyAction(obs)).toEqual({ kind: "act", actionId: "stand" });
  });

  it("stops when the encounter offers neither hit nor stand", () => {
    const obs = observation(makeDecision("encounter", []), encounter(4));
    expect(choosePolicyAction(obs)).toMatchObject({ kind: "stop", reason: "no_action" });
  });

  it("prefers confirm_deck over selecting another deck", () => {
    const obs = observation(makeDecision("deck_selection", ["deck:0", "confirm_deck", "back"]));
    expect(choosePolicyAction(obs)).toEqual({ kind: "act", actionId: "confirm_deck" });
  });

  it("takes the first action that is not a skip, back or main menu", () => {
    const obs = observation(makeDecision("reward", ["skip_reward", "reward:1", "reward:0"]));
    expect(choosePolicyAction(obs)).toEqual({ kind: "act", actionId: "reward:1" });
  });

  it("stops when only skip-type actions are offered", () => {
    const obs = observation(makeDecision("event", ["skip", "back"]));
    expect(choosePolicyAction(obs)).toMatchObject({ kind: "stop", reason: "no_action" });
  });

  it("takes the first card in an encounter choice", () => {
    const obs = observation(makeDecision("encounter_choice", ["choose:1", "choose:0"]));
    expect(choosePolicyAction(obs)).toEqual({ kind: "act", actionId: "choose:0" });
  });

  it("takes the first card in an event choice", () => {
    const obs = observation(makeDecision("event_choice", ["choose:0", "choose:1", "back"]));
    expect(choosePolicyAction(obs)).toEqual({ kind: "act", actionId: "choose:0" });
  });

  it("stops when an event choice offers no card", () => {
    const obs = observation(makeDecision("event_choice", ["back"]));
    expect(choosePolicyAction(obs)).toMatchObject({ kind: "stop", reason: "no_action" });
  });

  it("takes the first room in a room choice", () => {
    const obs = observation(makeDecision("room_choice", ["room:1", "room:0"]));
    expect(choosePolicyAction(obs)).toEqual({ kind: "act", actionId: "room:0" });
  });

  it("stops when a room choice does not offer room:0", () => {
    const obs = observation(makeDecision("room_choice", ["room:1", "room:2"]));
    expect(choosePolicyAction(obs)).toMatchObject({ kind: "stop", reason: "no_action" });
  });

  it("stops on a run end", () => {
    expect(choosePolicyAction(observation(makeDecision("run_lost", ["main_menu"])))).toMatchObject({
      kind: "stop",
      reason: "run_end",
    });
    expect(choosePolicyAction(observation(makeDecision("run_won", ["main_menu"])))).toMatchObject({
      kind: "stop",
      reason: "run_end",
    });
  });

  it("stops when there is no decision", () => {
    expect(choosePolicyAction(observation(null))).toMatchObject({ kind: "stop", reason: "no_decision" });
  });
});
