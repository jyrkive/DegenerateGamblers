import type { ToolSpec } from "../chat/types.js";
import { memoryOpsValueSchema } from "../memory/op-schema.js";
import { PILE_NAMES } from "./model-view.js";

// The one tool the model answers a move with (architecture.md section 5.12). Its definition is part of the prompt
// prefix, so it is identical on every request of a run. The valid action ids stay in the observation: an enum here
// would change with every decision and invalidate the cached prefix.
export const CHOOSE_ACTION = "choose_action";

const CHOOSE_ACTION_DESCRIPTION =
  "Choose exactly one action for the current decision. Call it exactly once per decision, with the id of the action " +
  "to take from decision.actions[].id in the latest observation.";

// The tool that shows the current contents of one pile (architecture.md section 5.15). It is offered on every request of
// a tool-mode run, summaries included, so the prompt prefix does not change.
export const VIEW_CARDS = "view_cards";

const VIEW_CARDS_DESCRIPTION =
  "Show the current cards of one pile: your sleeve (your hand), the draw pile, the discard pile, your deck, or the " +
  "opponent's draw pile, discard pile or deck. The sleeve, the draw and discard piles and the opponent's cards are " +
  "shown only during an encounter.";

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

// The view_cards tool: one pile name, from PILE_NAMES.
export function viewCardsTool(): ToolSpec {
  return {
    name: VIEW_CARDS,
    description: VIEW_CARDS_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        pile: { type: "string", enum: [...PILE_NAMES], description: "The pile to show." },
      },
      required: ["pile"],
      additionalProperties: false,
    },
  };
}
