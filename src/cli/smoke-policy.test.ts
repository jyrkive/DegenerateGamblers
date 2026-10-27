import { describe, expect, it } from "vitest";
import type { Decision, EncounterState, Observation, SideState } from "../protocol/index.js";
import { mulberry32 } from "./prng.js";
import { choosePolicyAction, nextActedInEvent, realtimeDelayMs, REALTIME_DELAY_MAX_MS } from "./smoke-policy.js";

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
    relics: [],
    stood: false,
    busted: false,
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
    eventState: null,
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

  it("takes the first relic in a relic reward and never rerolls", () => {
    const obs = observation(makeDecision("event", ["relic:0", "relic:1", "relic:2", "reroll"]));
    expect(choosePolicyAction(obs)).toEqual({ kind: "act", actionId: "relic:0" });
  });

  it("flips the first face-down tarot before picking in a fortune teller", () => {
    const flipping = observation(makeDecision("event", ["flip:0", "flip:1", "flip:2"]));
    expect(choosePolicyAction(flipping)).toEqual({ kind: "act", actionId: "flip:0" });
    const flippedOne = observation(makeDecision("event", ["flip:1", "flip:2"]));
    expect(choosePolicyAction(flippedOne)).toEqual({ kind: "act", actionId: "flip:1" });
  });

  it("picks the first tarot once all three are flipped", () => {
    const obs = observation(makeDecision("event", ["pick:0", "pick:1", "pick:2"]));
    expect(choosePolicyAction(obs)).toEqual({ kind: "act", actionId: "pick:0" });
  });

  it("leaves a shop rather than buying or spinning", () => {
    const standard = observation(makeDecision("event", ["buy:0", "buy:1", "leave"]));
    expect(choosePolicyAction(standard)).toEqual({ kind: "act", actionId: "leave" });
    const rerollable = observation(makeDecision("event", ["spin", "buy_all", "leave"]));
    expect(choosePolicyAction(rerollable)).toEqual({ kind: "act", actionId: "leave" });
  });

  it("leaves the card removal shop when no tier is affordable", () => {
    const obs = observation(makeDecision("event", ["leave"]));
    expect(choosePolicyAction(obs)).toEqual({ kind: "act", actionId: "leave" });
  });

  it("falls through to the first choosable action in other simple events", () => {
    const obs = observation(makeDecision("event", ["event:1", "event:2"]));
    expect(choosePolicyAction(obs)).toEqual({ kind: "act", actionId: "event:1" });
  });

  it("opens a simple event with its first choice even when leave is offered", () => {
    const obs = observation(makeDecision("event", ["event:1", "event:2", "leave"]));
    expect(choosePolicyAction(obs, { actedInEvent: false })).toEqual({ kind: "act", actionId: "event:1" });
  });

  it("leaves a simple event once it has already acted in the same visit", () => {
    const repeated = observation(makeDecision("event", ["event:1", "event:2", "leave"]));
    expect(choosePolicyAction(repeated, { actedInEvent: true })).toEqual({ kind: "act", actionId: "leave" });
  });

  it("does not leave after acting in a visit when no leave is offered", () => {
    const obs = observation(makeDecision("event", ["event:1", "event:2"]));
    expect(choosePolicyAction(obs, { actedInEvent: true })).toEqual({ kind: "act", actionId: "event:1" });
  });

  it("still takes the relic before leaving on a fresh visit", () => {
    const obs = observation(makeDecision("event", ["relic:0", "leave"]));
    expect(choosePolicyAction(obs, { actedInEvent: false })).toEqual({ kind: "act", actionId: "relic:0" });
  });

  it("keeps the visit open through the event's own card pickers", () => {
    expect(nextActedInEvent(false, "event")).toBe(true);
    expect(nextActedInEvent(true, "event_choice")).toBe(true);
    expect(nextActedInEvent(false, "event_choice")).toBe(false);
  });

  it("ends the visit at any other phase", () => {
    expect(nextActedInEvent(true, "room_choice")).toBe(false);
    expect(nextActedInEvent(true, "encounter")).toBe(false);
    expect(nextActedInEvent(true, undefined)).toBe(false);
  });

  it("takes the first land in a land card choice", () => {
    const obs = observation(makeDecision("land_card_choice", ["land:1", "land:0"]));
    expect(choosePolicyAction(obs)).toEqual({ kind: "act", actionId: "land:0" });
  });

  it("stops when a land card choice does not offer land:0", () => {
    const obs = observation(makeDecision("land_card_choice", ["land:1"]));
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

describe("choosePolicyAction with the random policy", () => {
  const actions = ["hit", "stand", "play_hand:0", "activate_relic:1"];

  it("picks the draw's slot among the offered actions", () => {
    const obs = observation(makeDecision("encounter", actions), encounter(12));
    expect(choosePolicyAction(obs, { random: () => 0 })).toEqual({ kind: "act", actionId: "hit" });
    expect(choosePolicyAction(obs, { random: () => 0.6 })).toEqual({ kind: "act", actionId: "play_hand:0" });
    expect(choosePolicyAction(obs, { random: () => 0.999999 })).toEqual({ kind: "act", actionId: "activate_relic:1" });
  });

  it("never picks main_menu or try_again", () => {
    const obs = observation(makeDecision("title", ["main_menu", "try_again", "hit"]));
    expect(choosePolicyAction(obs, { random: () => 0.99 })).toEqual({ kind: "act", actionId: "hit" });
  });

  it("stops when only leaving the game is offered", () => {
    const obs = observation(makeDecision("title", ["main_menu", "try_again"]));
    expect(choosePolicyAction(obs, { random: () => 0 })).toMatchObject({ kind: "stop", reason: "no_action" });
  });

  it("still stops on a run end and on no decision", () => {
    const random = (): number => 0;
    expect(choosePolicyAction(observation(makeDecision("run_lost", ["main_menu"])), { random })).toMatchObject({
      kind: "stop",
      reason: "run_end",
    });
    expect(choosePolicyAction(observation(null), { random })).toMatchObject({ kind: "stop", reason: "no_decision" });
  });

  it("makes the same choices for the same seeded draws", () => {
    const obs = observation(makeDecision("encounter", actions), encounter(12));
    const choose = (seed: number): string[] => {
      const random = mulberry32(seed);
      return Array.from({ length: 50 }, () => {
        const choice = choosePolicyAction(obs, { random });
        return choice.kind === "act" ? choice.actionId : choice.reason;
      });
    };
    expect(choose(7)).toEqual(choose(7));
    expect(new Set(choose(7)).size).toBeGreaterThan(1);
  });
});

describe("choosePolicyAction with the explore policy", () => {
  const actions = ["hit", "stand", "play_hand:0", "activate_relic:1"];
  const encounterObs = observation(makeDecision("encounter", actions), encounter(12));

  it("takes the action kind used least so far, whatever the draw", () => {
    const counts = new Map([
      ["hit", 3],
      ["stand", 1],
      ["activate_relic", 2],
    ]);
    expect(choosePolicyAction(encounterObs, { explore: { counts, random: () => 0.99 } })).toEqual({
      kind: "act",
      actionId: "play_hand:0",
    });
  });

  it("breaks ties between least-used kinds with the draw", () => {
    const counts = new Map<string, number>();
    expect(choosePolicyAction(encounterObs, { explore: { counts, random: () => 0 } })).toEqual({
      kind: "act",
      actionId: "hit",
    });
    expect(choosePolicyAction(encounterObs, { explore: { counts, random: () => 0.6 } })).toEqual({
      kind: "act",
      actionId: "play_hand:0",
    });
  });

  it("counts every id with the same kind together", () => {
    const obs = observation(makeDecision("event", ["pick:0", "pick:1", "hit"]));
    const counts = new Map([["hit", 1]]);
    expect(choosePolicyAction(obs, { explore: { counts, random: () => 0.9 } })).toEqual({
      kind: "act",
      actionId: "pick:1",
    });
  });

  it("never picks main_menu or try_again even when they are the least used", () => {
    const obs = observation(makeDecision("title", ["main_menu", "try_again", "hit"]));
    const counts = new Map([["hit", 5]]);
    expect(choosePolicyAction(obs, { explore: { counts, random: () => 0.99 } })).toEqual({
      kind: "act",
      actionId: "hit",
    });
  });

  it("stops when only leaving the game is offered", () => {
    const obs = observation(makeDecision("title", ["main_menu", "try_again"]));
    expect(choosePolicyAction(obs, { explore: { counts: new Map(), random: () => 0 } })).toMatchObject({
      kind: "stop",
      reason: "no_action",
    });
  });

  it("spreads the uses evenly over a long run", () => {
    const counts = new Map<string, number>();
    const random = mulberry32(3);
    for (let step = 0; step < 40; step += 1) {
      const choice = choosePolicyAction(encounterObs, { explore: { counts, random } });
      if (choice.kind !== "act") {
        throw new Error(`expected an action at step ${String(step)}`);
      }
      const kind = choice.actionId.split(":")[0] ?? choice.actionId;
      counts.set(kind, (counts.get(kind) ?? 0) + 1);
    }
    expect([...counts.values()].sort((a, b) => a - b)).toEqual([10, 10, 10, 10]);
  });

  it("makes the same choices for the same seeded draws", () => {
    const choose = (seed: number): string[] => {
      const counts = new Map<string, number>();
      const random = mulberry32(seed);
      return Array.from({ length: 30 }, () => {
        const choice = choosePolicyAction(encounterObs, { explore: { counts, random } });
        if (choice.kind !== "act") {
          return choice.reason;
        }
        const kind = choice.actionId.split(":")[0] ?? choice.actionId;
        counts.set(kind, (counts.get(kind) ?? 0) + 1);
        return choice.actionId;
      });
    };
    expect(choose(11)).toEqual(choose(11));
  });
});

describe("realtimeDelayMs", () => {
  it("draws zero for the lowest value and the maximum for the highest", () => {
    expect(realtimeDelayMs(() => 0)).toBe(0);
    expect(realtimeDelayMs(() => 0.999999)).toBe(REALTIME_DELAY_MAX_MS);
  });

  it("is uniform over 0 to 2500 ms", () => {
    expect(realtimeDelayMs(() => 0.5)).toBe(1250);
    expect(REALTIME_DELAY_MAX_MS).toBe(2500);
  });

  it("is reproducible from the same seeded generator", () => {
    const draws = (seed: number): number[] => {
      const random = mulberry32(seed);
      return [realtimeDelayMs(random), realtimeDelayMs(random), realtimeDelayMs(random)];
    };
    expect(draws(7)).toEqual(draws(7));
    for (const delay of draws(7)) {
      expect(delay).toBeGreaterThanOrEqual(0);
      expect(delay).toBeLessThanOrEqual(REALTIME_DELAY_MAX_MS);
    }
  });
});
