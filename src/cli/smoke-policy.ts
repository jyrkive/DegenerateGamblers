import type { Observation } from "../protocol/index.js";

export const HIT_BELOW_SCORE = 17;

const CONFIRM_ACTION = "confirm_deck";
const HIT_ACTION = "hit";
const STAND_ACTION = "stand";
const SKIP_PREFIX = "skip";
const CHOOSE_FIRST_ACTION = "choose:0";
const ROOM_FIRST_ACTION = "room:0";
const NEVER_CHOOSE = new Set(["back", "main_menu"]);

export type StopReason = "no_decision" | "run_end" | "no_action";

export type PolicyChoice =
  | { kind: "act"; actionId: string }
  | { kind: "stop"; reason: StopReason; message: string };

export function choosePolicyAction(observation: Observation): PolicyChoice {
  const decision = observation.decision;
  if (decision === null) {
    return { kind: "stop", reason: "no_decision", message: `no decision offered in phase ${observation.phase}` };
  }
  if (decision.phase === "run_lost" || decision.phase === "run_won") {
    return { kind: "stop", reason: "run_end", message: `run ended (${decision.phase})` };
  }
  const ids = decision.actions.map((action) => action.id);
  if (decision.phase === "encounter") {
    return chooseEncounterAction(observation, ids);
  }
  if (decision.phase === "encounter_choice" || decision.phase === "event_choice") {
    return chooseFirstOf(CHOOSE_FIRST_ACTION, ids);
  }
  if (decision.phase === "room_choice") {
    return chooseFirstOf(ROOM_FIRST_ACTION, ids);
  }
  if (ids.includes(CONFIRM_ACTION)) {
    return act(CONFIRM_ACTION);
  }
  const actionId = ids.find(isChoosable);
  if (actionId === undefined) {
    return { kind: "stop", reason: "no_action", message: `no usable action in phase ${decision.phase}` };
  }
  return act(actionId);
}

function chooseEncounterAction(observation: Observation, ids: readonly string[]): PolicyChoice {
  const score = observation.encounter?.player.score ?? null;
  const wantsHit = score === null || score < HIT_BELOW_SCORE;
  if (wantsHit && ids.includes(HIT_ACTION)) {
    return act(HIT_ACTION);
  }
  if (ids.includes(STAND_ACTION)) {
    return act(STAND_ACTION);
  }
  return { kind: "stop", reason: "no_action", message: "no hit or stand action offered in the encounter" };
}

function chooseFirstOf(actionId: string, ids: readonly string[]): PolicyChoice {
  if (ids.includes(actionId)) {
    return act(actionId);
  }
  return { kind: "stop", reason: "no_action", message: `${actionId} is not offered` };
}

function isChoosable(actionId: string): boolean {
  return !actionId.startsWith(SKIP_PREFIX) && !NEVER_CHOOSE.has(actionId);
}

function act(actionId: string): PolicyChoice {
  return { kind: "act", actionId };
}
