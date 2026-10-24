import { describe, expect, it } from "vitest";
import { memoryOpsValueSchema } from "../memory/op-schema.js";
import { CHOOSE_ACTION, chooseActionTool } from "./tool.js";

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
