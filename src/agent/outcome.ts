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
  | "interrupted";

// The outcomes a run ends with at the game's end screen. The final turn is asked only for these.
export type EndedOutcome = Extract<RunOutcome, "won" | "lost">;

// "final" is the last turn of a won or lost run (the final turn, see the loop).
export type TurnKind = "move" | "summary" | "final";
