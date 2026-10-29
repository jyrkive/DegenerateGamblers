import { describe, expect, it } from "vitest";
import { memoryOpsValueSchema } from "../memory/op-schema.js";
import { PILE_NAMES } from "./model-view.js";
import { CHOOSE_ACTION, chooseActionTool, VIEW_CARDS, viewCardsTool } from "./tool.js";

describe("chooseActionTool", () => {
  it("offers the constant choose_action tool with its fixed description", () => {
    expect(CHOOSE_ACTION).toBe("choose_action");
    const tool = chooseActionTool(false);
    expect(tool.name).toBe("choose_action");
    expect(tool.description).toBe(
      "Choose exactly one action for the current decision. Call it exactly once per decision, with the id of the " +
        "action to take from decision.actions[].id in the latest observation.",
    );
  });

  it("offers actionId alone when memory is off: a plain string, never an enum", () => {
    expect(chooseActionTool(false).parameters).toEqual({
      type: "object",
      properties: {
        actionId: { type: "string", description: "One of decision.actions[].id from the latest observation." },
      },
      required: ["actionId"],
      additionalProperties: false,
    });
  });

  it("offers the same memory value schema as the JSON answer when memory is on", () => {
    const parameters = chooseActionTool(true).parameters as {
      properties: Record<string, object>;
      required: string[];
      additionalProperties: boolean;
    };
    expect(Object.keys(parameters.properties)).toEqual(["actionId", "memory"]);
    expect(parameters.properties.memory).toEqual(memoryOpsValueSchema());
    expect(parameters.required).toEqual(["actionId", "memory"]);
    expect(parameters.additionalProperties).toBe(false);
  });

  it("uses the same tool definition on every call, so the prompt prefix stays cacheable", () => {
    expect(chooseActionTool(true)).toEqual(chooseActionTool(true));
  });
});

describe("viewCardsTool", () => {
  it("offers the view_cards tool with its fixed description", () => {
    expect(VIEW_CARDS).toBe("view_cards");
    const tool = viewCardsTool();
    expect(tool.name).toBe("view_cards");
    expect(tool.description).toBe(
      "Show the current cards of one pile: your sleeve (your hand), the draw pile, the discard pile, your deck, or the " +
        "opponent's draw pile, discard pile or deck. The sleeve, the draw and discard piles and the opponent's cards are " +
        "shown only during an encounter.",
    );
  });

  it("takes one pile name from PILE_NAMES, required and nothing else", () => {
    expect(viewCardsTool().parameters).toEqual({
      type: "object",
      properties: {
        pile: {
          type: "string",
          enum: [
            "sleeve",
            "draw_pile",
            "discard_pile",
            "deck",
            "opponent_draw_pile",
            "opponent_discard_pile",
            "opponent_deck",
          ],
          description: "The pile to show.",
        },
      },
      required: ["pile"],
      additionalProperties: false,
    });
    expect(PILE_NAMES).toEqual([
      "sleeve",
      "draw_pile",
      "discard_pile",
      "deck",
      "opponent_draw_pile",
      "opponent_discard_pile",
      "opponent_deck",
    ]);
  });

  it("uses the same tool definition on every call, so the prompt prefix stays cacheable", () => {
    expect(viewCardsTool()).toEqual(viewCardsTool());
  });
});
