import { guestFunctionNames } from "./actions.js";

// The guest's global names (architecture.md section 5.17). One list for the prelude, the reserved-name check and the API
// reference test, so a name is added in one place.

// The state globals: read-only, always the latest settled state.
export const STATE_GLOBALS: readonly string[] = [
  "phase",
  "prompt",
  "dialogue",
  "event_state",
  "actions",
  "options",
  "shown_cards",
  "offers",
  "run",
  "deck",
  "relics",
  "charms",
  "player",
  "foe",
  "hand",
  "play_pile",
  "foe_play_pile",
  "draw_pile",
  "foe_draw_pile",
  "discard_pile",
  "foe_discard_pile",
  "next_draw",
  "foe_next_draw",
  "foe_deck",
  "play_order_reversed",
  "moves",
  "rounds",
];

// The state globals the guest pulls on first use, each from its own host call, not in the state snapshot.
export const LAZY_STATE_GLOBALS: readonly string[] = ["moves", "rounds"];

// The globals that are not state: the functions and classes of the guest API, and env (section 5.17).
export const OTHER_GLOBALS: readonly string[] = [
  "act",
  "observe",
  "sleep",
  "speak",
  "console",
  "memory",
  "env",
  "ActionUnavailable",
  "StaleState",
  "RunOver",
  "RunStopped",
];

// What no script may declare: the state, the API and every action function. Assigning to one would break the run.
// The hidden global the sync and restore bodies call. A script cannot declare it, and the guest never stores it.
export const ENV_HOOK_GLOBAL = "__repl_env";

export const RESERVED_NAMES: ReadonlySet<string> = new Set([
  ...STATE_GLOBALS,
  ...OTHER_GLOBALS,
  ...guestFunctionNames(),
  ENV_HOOK_GLOBAL,
]);
