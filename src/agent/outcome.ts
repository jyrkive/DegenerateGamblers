// How a run ended, and the kinds of model request. Kept apart from loop.ts so the viewer page can import the types
// without pulling in the agent code.
export type RunOutcome =
  | "won"
  | "lost"
  | "max_decisions"
  | "budget"
  | "agent_error"
  | "rejections"
  | "bridge_error"
  | "interrupted";

export type TurnKind = "move" | "summary";
