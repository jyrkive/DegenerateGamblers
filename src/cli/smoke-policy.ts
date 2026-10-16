import type { LegalAction, Observation } from "../protocol/index.js";

export const HIT_BELOW_SCORE = 17;

const CONFIRM_ACTION = "confirm_deck";
const HIT_ACTION = "hit";
const STAND_ACTION = "stand";
const SKIP_PREFIX = "skip";
const CHOOSE_FIRST_ACTION = "choose:0";
const ROOM_FIRST_ACTION = "room:0";
const LAND_FIRST_ACTION = "land:0";
const RELIC_FIRST_ACTION = "relic:0";
const FLIP_PREFIX = "flip:";
const SIMPLE_CHOICE_PREFIX = "event:";
const PICK_FIRST_ACTION = "pick:0";
const LEAVE_ACTION = "leave";
const NEVER_CHOOSE = new Set(["back", "main_menu"]);
// The random policy never leaves the game: these two actions end the session instead of playing it.
const NEVER_RANDOM = new Set(["main_menu", "try_again"]);

export type StopReason = "no_decision" | "run_end" | "no_action";

export type PolicyChoice =
  | { kind: "act"; actionId: string }
  | { kind: "stop"; reason: StopReason; message: string };

// The explore policy's view of the run: how often each action kind was accepted so far, and a seeded draw in [0, 1).
export interface ExploreContext {
  readonly counts: ReadonlyMap<string, number>;
  readonly random: () => number;
}

// actedInEvent: the policy already acted in the current event visit (the previous action was taken in an event decision).
// random: present only for the random policy; a draw in [0, 1) from the run's seeded generator.
// explore: present only for the explore policy; takes precedence over random.
export interface PolicyContext {
  actedInEvent?: boolean;
  random?: (() => number) | undefined;
  explore?: ExploreContext | undefined;
}

export const REALTIME_DELAY_MAX_MS = 2500;

// Waits before a decision on a real-time element, so that the chart or the lever has moved when the policy acts.
// The draw is uniform over 0 to REALTIME_DELAY_MAX_MS and comes from the run's seeded generator.
export function realtimeDelayMs(random: () => number): number {
  return Math.round(random() * REALTIME_DELAY_MAX_MS);
}

// The kind of an action is the text before its first colon, so "pick:2" and "pick:0" share the kind "pick".
export function actionKind(actionId: string): string {
  return actionId.split(":")[0] ?? actionId;
}

// An event visit lasts through the event's own card pickers (event_choice) and ends at any other phase.
export function nextActedInEvent(actedInEvent: boolean, actedPhase: string | undefined): boolean {
  if (actedPhase === "event") {
    return true;
  }
  if (actedPhase === "event_choice") {
    return actedInEvent;
  }
  return false;
}

export function choosePolicyAction(observation: Observation, context: PolicyContext = {}): PolicyChoice {
  const decision = observation.decision;
  if (decision === null) {
    return { kind: "stop", reason: "no_decision", message: `no decision offered in phase ${observation.phase}` };
  }
  if (decision.phase === "run_lost" || decision.phase === "run_won") {
    return { kind: "stop", reason: "run_end", message: `run ended (${decision.phase})` };
  }
  if (context.explore !== undefined) {
    return chooseExploreAction(decision.actions, context.explore);
  }
  if (context.random !== undefined) {
    return chooseRandomAction(decision.actions, context.random);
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
  if (decision.phase === "land_card_choice") {
    return chooseFirstOf(LAND_FIRST_ACTION, ids);
  }
  if (decision.phase === "event") {
    return chooseEventAction(ids, context.actedInEvent === true);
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

// Uniform over the offered actions, except the ones that leave the game. Every offered action is legal, so
// the draw needs no further check.
function chooseRandomAction(actions: readonly LegalAction[], random: () => number): PolicyChoice {
  const candidates = actions.map((action) => action.id).filter((id) => !NEVER_RANDOM.has(id));
  if (candidates.length === 0) {
    return { kind: "stop", reason: "no_action", message: "no action other than leaving the game is offered" };
  }
  const actionId = candidates[Math.min(candidates.length - 1, Math.floor(random() * candidates.length))];
  if (actionId === undefined) {
    return { kind: "stop", reason: "no_action", message: "random draw picked no action" };
  }
  return act(actionId);
}

// Prefers the action kinds used least so far in the run, so that a long run reaches the screens that are
// rarely offered. Ties are broken by the seeded draw. Like the random policy, it never leaves the game.
function chooseExploreAction(actions: readonly LegalAction[], explore: ExploreContext): PolicyChoice {
  const candidates = actions.map((action) => action.id).filter((id) => !NEVER_RANDOM.has(id));
  if (candidates.length === 0) {
    return { kind: "stop", reason: "no_action", message: "no action other than leaving the game is offered" };
  }
  const usesOf = (id: string): number => explore.counts.get(actionKind(id)) ?? 0;
  const fewest = Math.min(...candidates.map(usesOf));
  const leastUsed = candidates.filter((id) => usesOf(id) === fewest);
  const actionId = leastUsed[Math.min(leastUsed.length - 1, Math.floor(explore.random() * leastUsed.length))];
  if (actionId === undefined) {
    return { kind: "stop", reason: "no_action", message: "explore draw picked no action" };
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

// Unique-UI events: take the first relic, flip the first face-down tarot then pick the first,
// and leave shops rather than spend chips. Simple-choice events take a choice first; once the policy has acted in
// this event visit, it leaves if leave is offered (repeatable counterfeiter events re-present their choices after
// every pick). Other events fall through to the first choosable.
function chooseEventAction(ids: readonly string[], actedInEvent: boolean): PolicyChoice {
  if (actedInEvent && ids.includes(LEAVE_ACTION)) {
    return act(LEAVE_ACTION);
  }
  if (ids.includes(RELIC_FIRST_ACTION)) {
    return act(RELIC_FIRST_ACTION);
  }
  const simpleChoice = ids.find((id) => id.startsWith(SIMPLE_CHOICE_PREFIX));
  if (simpleChoice !== undefined) {
    return act(simpleChoice);
  }
  for (const preferred of [LEAVE_ACTION, PICK_FIRST_ACTION]) {
    if (ids.includes(preferred)) {
      return act(preferred);
    }
  }
  const flip = ids.find((id) => id.startsWith(FLIP_PREFIX));
  if (flip !== undefined) {
    return act(flip);
  }
  const actionId = ids.find(isChoosable);
  if (actionId === undefined) {
    return { kind: "stop", reason: "no_action", message: "no usable action in event" };
  }
  return act(actionId);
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
