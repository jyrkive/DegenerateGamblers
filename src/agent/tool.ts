import type { ToolSpec } from "../chat/types.js";
import { memoryOpsValueSchema } from "../memory/op-schema.js";

// The one tool the model answers a move with (architecture.md section 5.12). Its definition is part of the prompt
// prefix, so it is identical on every request of a run. The valid action ids stay in the observation: an enum here
// would change with every decision and invalidate the cached prefix.
export const CHOOSE_ACTION = "choose_action";

const CHOOSE_ACTION_DESCRIPTION =
  "Choose exactly one action for the current decision. Call it exactly once per decision, with the id of the action " +
  "to take from decision.actions[].id in the latest observation.";

// The tool offered on every request of a run. With memory on, the call also carries the same op list a JSON answer does;
// with it off, the call has actionId alone.
export function chooseActionTool(withMemory: boolean): ToolSpec {
  const properties: Record<string, object> = {
    actionId: { type: "string", description: "One of decision.actions[].id from the latest observation." },
  };
  const required = ["actionId"];
  if (withMemory) {
    properties.memory = memoryOpsValueSchema();
    required.push("memory");
  }
  return {
    name: CHOOSE_ACTION,
    description: CHOOSE_ACTION_DESCRIPTION,
    parameters: { type: "object", properties, required, additionalProperties: false },
  };
}
