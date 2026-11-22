import type { Phase } from "../protocol/index.js";

// The action-id families of architecture.md section 5.17. One row per id prefix: the guest function or mixin that
// performs it, the arguments it takes, and the list an index points into. actions.test.ts checks the table against the
// ids the bridge emits (bridge/handlers).

// "none": the id has no index. "bare": the id has an index, which is optional (buy, flip). "index": the index is
// required. "value": the id carries a value (a suit, a difficulty, a frame) in place of an index.
export type ActionArgKind = "none" | "bare" | "index" | "value";

// The list an index points into, in the observation.
export type ActionList = "options" | "card_array" | "hand" | "play_pile" | "foe_play_pile" | "relics" | "charms";

// The method on a card, relic or charm object that performs a family, when no global function does.
export type MixinName = "play" | "exploit" | "activate";

// What a guest action function passes: a position in the family's list, or a value.
export type ActionArg = number | string;

export interface ActionFamily {
  // The id before the colon: "buy" for "buy" and "buy:2".
  readonly family: string;
  // The global function that performs the family, or null when only a mixin does.
  readonly fn: string | null;
  // The mixin that performs the family, or null for a global family.
  readonly mixin: MixinName | null;
  readonly arg: ActionArgKind;
  // The list an index points into, and the id index of its first element (0 or 1).
  readonly list: ActionList | null;
  readonly base: 0 | 1 | null;
  // The phases the family is used in. Empty when it is not tied to one, and its unavailable reason is then generic.
  readonly phases: readonly Phase[];
  // Made by the harness and never sent to the bridge (the final turn's rejoice and grieve).
  readonly synthetic: boolean;
  // The index is a position in the decision's options when the decision sends optionActions, for the families whose list
  // is not the options (event, experiment). The options-list families take that position with no flag.
  readonly optionIndexed?: boolean;
  // A known gap between the bridge's index and the position the function takes, that optionActions does not cover (see the
  // table in section 5.17).
  readonly caveat?: string;
}

const NO_PHASES: readonly Phase[] = [];
const ENCOUNTER: readonly Phase[] = ["encounter"];
const CHOICE: readonly Phase[] = ["encounter_choice", "event_choice"];
const ROOM: readonly Phase[] = ["room_choice"];
const REWARD: readonly Phase[] = ["reward"];
const LAND: readonly Phase[] = ["land_card_choice"];
const DECK: readonly Phase[] = ["deck_selection"];
const TITLE: readonly Phase[] = ["title"];
const RUN_END: readonly Phase[] = ["run_won", "run_lost"];

// A row whose function is named after its family, unless the fields rename it.
function fam(family: string, fields: Partial<Omit<ActionFamily, "family">> = {}): ActionFamily {
  return {
    family,
    fn: family,
    mixin: null,
    arg: "none",
    list: null,
    base: null,
    phases: NO_PHASES,
    synthetic: false,
    ...fields,
  };
}

export const ACTION_FAMILIES: readonly ActionFamily[] = [
  fam("hit", { phases: ENCOUNTER }),
  fam("stand", { phases: ENCOUNTER }),
  fam("back", { phases: CHOICE }),
  fam("burn"),
  fam("buy_all"),
  fam("confirm_deck", { phases: DECK }),
  fam("confirm_draft"),
  fam("continue", { fn: "continue_run", phases: TITLE }),
  fam("damage"),
  fam("drink_1"),
  fam("drink_2"),
  fam("forfeit"),
  fam("grab"),
  fam("jiggle"),
  fam("leave"),
  fam("left"),
  fam("right"),
  fam("main_menu", { phases: RUN_END }),
  fam("try_again", { phases: RUN_END }),
  fam("new_game", { phases: TITLE }),
  fam("open"),
  fam("print"),
  fam("random_deck", { phases: DECK }),
  fam("remove"),
  fam("replay"),
  fam("reroll"),
  fam("roll"),
  fam("sell"),
  fam("setup"),
  fam("skip"),
  fam("skip_reward", { phases: REWARD }),
  fam("spin"),
  fam("stay"),
  fam("switch", { fn: "switch_pick" }),
  fam("sticker"),
  fam("swap_chip"),
  fam("take"),
  fam("wallet"),
  fam("rejoice", { phases: RUN_END, synthetic: true }),
  fam("grieve", { phases: RUN_END, synthetic: true }),
  fam("buy", { arg: "bare", list: "options", base: 0 }),
  fam("flip", { arg: "bare", list: "options", base: 0 }),
  fam("ask", { arg: "index", list: "options", base: 0 }),
  fam("charm", { arg: "index", list: "options", base: 0 }),
  fam("choose", { arg: "index", list: "options", base: 0, phases: CHOICE }),
  fam("draft", { arg: "index", list: "options", base: 0 }),
  fam("land", { arg: "index", list: "options", base: 0, phases: LAND }),
  fam("pick", { arg: "index", list: "options", base: 0 }),
  fam("relic", { arg: "index", list: "options", base: 0 }),
  fam("room", { arg: "index", list: "options", base: 0, phases: ROOM }),
  fam("want", { arg: "index", list: "options", base: 0 }),
  fam("reward", { arg: "index", list: "options", base: 0, phases: REWARD }),
  fam("package", { fn: "choose_package", arg: "index", list: "options", base: 0 }),
  fam("event", { arg: "index", list: "card_array", base: 1, optionIndexed: true }),
  fam("select", { arg: "value" }),
  fam("swap", { arg: "value" }),
  fam("launch", { arg: "value" }),
  fam("experiment", { arg: "value", optionIndexed: true, caveat: "without optionActions, 1-based as in the id: the value is passed as the id has it" }),
  fam("difficulty", { arg: "value", phases: DECK }),
  fam("deck", { fn: "choose_deck", arg: "value", phases: DECK }),
  fam("play_hand", { fn: null, mixin: "play", arg: "index", list: "hand", base: 0, phases: ENCOUNTER }),
  fam("activate_play", { fn: null, mixin: "exploit", arg: "index", list: "play_pile", base: 0, phases: ENCOUNTER }),
  fam("activate_opponent_play", { fn: null, mixin: "exploit", arg: "index", list: "foe_play_pile", base: 0, phases: ENCOUNTER }),
  fam("activate_relic", { fn: null, mixin: "activate", arg: "index", list: "relics", base: 0, phases: ENCOUNTER }),
  fam("activate_charm", { fn: null, mixin: "activate", arg: "index", list: "charms", base: 0, phases: ENCOUNTER }),
];

// The global action functions, in table order.
export function guestFunctionNames(): string[] {
  return ACTION_FAMILIES.flatMap(row => (row.fn === null ? [] : [row.fn]));
}

// The row of an action id, from its prefix before the colon, or undefined for an id the table does not have.
export function familyOf(actionId: string): ActionFamily | undefined {
  const family = familyPrefix(actionId);
  return ACTION_FAMILIES.find(row => row.family === family);
}

// The id each option picks: the decision's optionActions, parallel to its options. An entry is the id of the offered
// action that picks the option, or null when none is offered now. The handlers whose index is not the option's position
// send it (architecture.md section 3).
export type OptionActions = readonly (string | null)[];

// Thrown when the decision does not let an option be picked: a null entry, or an entry of another family. The guest sees
// it as ActionUnavailable.
export class ActionUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ActionUnavailable";
  }
}

// The action id for a family and its argument. A numeric argument is a position in the family's list; it becomes the
// id index by adding the list's base (base 1 families start at 1). A value is used as given. With optionActions, a number
// for a family that picks options (its list is options, or it is optionIndexed) is a position in the options instead:
// the id is the entry at that position, as the handler gave it, with no base added. A null entry, or an entry of another
// family, throws ActionUnavailable, and the message names the function that picks the option. Throws for an argument the
// family does not take, and for one it needs but does not get.
export function resolveActionId(family: string, arg?: ActionArg, optionActions?: OptionActions): string {
  const row = requireFamily(family);
  const label = row.fn ?? row.family;
  if (arg === undefined) {
    if (row.arg === "none" || row.arg === "bare") {
      return row.family;
    }
    throw new TypeError(`${label} needs an argument`);
  }
  if (row.arg === "none") {
    throw new TypeError(`${label} takes no argument`);
  }
  if (optionActions !== undefined && typeof arg === "number" && picksOption(row)) {
    return optionActionId(row, label, wholePosition(label, arg), optionActions);
  }
  if (row.arg === "index" || row.arg === "bare") {
    return `${row.family}:${String(wholePosition(label, arg) + (row.base ?? 0))}`;
  }
  if (String(arg) === "") {
    throw new RangeError(`${label} needs a value`);
  }
  return `${row.family}:${String(arg)}`;
}

// Whether a number is a position in the options when the decision sends optionActions.
function picksOption(row: ActionFamily): boolean {
  return row.list === "options" || row.optionIndexed === true;
}

function wholePosition(label: string, arg: ActionArg): number {
  if (typeof arg !== "number" || !Number.isInteger(arg) || arg < 0) {
    throw new RangeError(`${label} needs a whole position of 0 or more, got ${String(arg)}`);
  }
  return arg;
}

// The id that picks the option at a position, from the decision's optionActions.
function optionActionId(row: ActionFamily, label: string, position: number, optionActions: OptionActions): string {
  if (position >= optionActions.length) {
    throw new RangeError(`${label} has no option at position ${String(position)} (there are ${String(optionActions.length)} options, counted from 0)`);
  }
  const id = optionActions[position] ?? null;
  if (id === null) {
    throw new ActionUnavailable(`the option at position ${String(position)} cannot be picked now`);
  }
  const picked = familyPrefix(id);
  if (picked !== row.family) {
    const picker = ACTION_FAMILIES.find(item => item.family === picked);
    throw new ActionUnavailable(`this option is picked with ${picker?.fn ?? picked}()`);
  }
  return id;
}

// The family of an action id: the part before the colon, or the whole id when it has none.
function familyPrefix(actionId: string): string {
  const colon = actionId.indexOf(":");
  return colon < 0 ? actionId : actionId.slice(0, colon);
}

function requireFamily(family: string): ActionFamily {
  const row = ACTION_FAMILIES.find(item => item.family === family);
  if (row === undefined) {
    throw new RangeError(`no action family ${family}`);
  }
  return row;
}
