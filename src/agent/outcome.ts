// How a run ended, and the kinds of model request. Kept apart from loop.ts so the viewer page can import the types
// without pulling in the agent code.
export type RunOutcome =
  | "won"
  | "lost"
  | "max_decisions"
  | "floor_complete"
  | "budget"
  | "agent_error"
  | "rejections"
  | "bridge_error"
  | "interrupted"
  | "repl_idle"
  // The run stopped at a split (split.ts): its history was summarized and a later invocation continues the game.
  | "split"
  // The saved game does not match the handoff record of the split run it continues (split.ts).
  | "save_mismatch";

// The outcomes a run ends with at the game's end screen. The final turn is asked only for these.
export type EndedOutcome = Extract<RunOutcome, "won" | "lost">;

// "final" is the last turn of a won or lost run (the final turn, see the loop). "direction" is the director's
// conversation (architecture.md section 5.16), "direction_review" the memory auditor's conversation (the stored kind is
// kept so old runs replay unchanged), "audit_search" a memory search request of the memory auditor and "memory_search" one
// of the director; none of them is a replay target.
// "move" is the old choose_action request and "script" a run_code request (architecture.md section 5.17).
export const TURN_KINDS = [
  "move",
  "script",
  "summary",
  "final",
  "direction",
  "direction_review",
  "memory_search",
  "audit_search",
] as const;
export type TurnKind = (typeof TURN_KINDS)[number];
