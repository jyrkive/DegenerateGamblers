import type { Observation } from "../protocol/index.js";
import { CONDITION_KINDS, type ConditionKind, type MemoryCondition } from "./types.js";

// The id format each condition kind takes, as the agent sees it in observations. There is no catalogue to check against,
// only the shape of the id.
interface IdFormat {
  pattern: RegExp;
  hint: string;
}

const THREE_DIGITS: IdFormat = { pattern: /^\d{3}$/, hint: "three digits, like 185" };
const INTEGER: IdFormat = { pattern: /^\d+$/, hint: "a whole number, like 7" };
const SNAKE_CASE: IdFormat = { pattern: /^[a-z][a-z0-9_]*$/, hint: "a snake_case key, like tavern" };

// The id format of a kind, or null for `always`, which takes no id.
export function idFormatOf(kind: ConditionKind): IdFormat | null {
  switch (kind) {
    case "always":
      return null;
    case "card_owned":
    case "card_offered":
    case "card_in_foe_deck":
    case "chip_owned":
    case "chip_offered":
      return THREE_DIGITS;
    case "charm_owned":
    case "charm_offered":
    case "charm_foe_owned":
      return INTEGER;
    case "foe_offered":
    case "foe_playing":
    case "floor_offered":
      return SNAKE_CASE;
  }
}

export function isConditionKind(kind: string): kind is ConditionKind {
  return (CONDITION_KINDS as readonly string[]).includes(kind);
}

export type ConditionCheck = { ok: true; condition: MemoryCondition } | { ok: false; error: string };

// Checks one condition the agent wrote: a known kind, and an id of the kind's format (none for `always`).
export function checkCondition(kind: string, id: string | null): ConditionCheck {
  if (!isConditionKind(kind)) {
    return { ok: false, error: `unknown condition kind "${kind}"` };
  }
  const format = idFormatOf(kind);
  if (format === null) {
    return id === null
      ? { ok: true, condition: { kind, id: null } }
      : { ok: false, error: 'condition "always" takes no id' };
  }
  if (id === null || !format.pattern.test(id)) {
    return { ok: false, error: `condition "${kind}" needs an id: ${format.hint}; got ${JSON.stringify(id)}` };
  }
  return { ok: true, condition: { kind, id } };
}

// The key a condition holds under in activeConditions: "always", or "<kind>:<id>".
export function conditionKey(condition: MemoryCondition): string {
  return condition.kind === "always" ? "always" : `${condition.kind}:${condition.id ?? ""}`;
}

// A condition as the agent writes it back: "always", or "<kind> <id>" such as "card_owned 166".
export function describeCondition(condition: MemoryCondition): string {
  return condition.id === null ? condition.kind : `${condition.kind} ${condition.id}`;
}

// Whether a memory's conditions hold under the active set (OR across the list). An empty list never holds.
export function conditionsHold(conditions: readonly MemoryCondition[], active: ReadonlySet<string>): boolean {
  return conditions.some((condition) => active.has(conditionKey(condition)));
}

// A memory with an `always` condition is shown in the system prompt in full, so it is never auto-loaded.
export function isAlwaysMemory(conditions: readonly MemoryCondition[]): boolean {
  return conditions.some((condition) => condition.kind === "always");
}

// The condition keys that hold for an observation. Only what the observation shows counts: offers are the screen's own
// list (architecture.md section 3.1), and the encounter parts are present only during an encounter.
export function activeConditions(observation: Observation): Set<string> {
  const active = new Set<string>(["always"]);
  for (const offer of observation.decision?.offers ?? []) {
    active.add(`${offer.kind}_offered:${offer.id}`);
  }
  const run = observation.run;
  if (run !== null) {
    for (const card of run.deck) {
      active.add(`card_owned:${card.id}`);
    }
    for (const relic of run.relics) {
      active.add(`chip_owned:${relic.id}`);
    }
    for (const charm of run.luckyCharms) {
      active.add(`charm_owned:${String(charm.id)}`);
    }
  }
  const encounter = observation.encounter;
  if (encounter !== null) {
    active.add(`foe_playing:${encounter.opponent.roomId}`);
    for (const card of encounter.opponent.deck) {
      if ("id" in card) {
        active.add(`card_in_foe_deck:${card.id}`);
      }
    }
    // Chip off the Old Block's copies are in the player's live relic list, not in the run's.
    for (const relic of encounter.player.relics) {
      active.add(`chip_owned:${relic.id}`);
    }
    for (const charm of encounter.opponentSide.luckyCharms) {
      active.add(`charm_foe_owned:${String(charm.id)}`);
    }
  }
  return active;
}
