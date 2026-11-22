import { describe, expect, it } from "vitest";
import { RUN_CODE, runCodeTool } from "./tool.js";

describe("runCodeTool", () => {
  it("takes one code string and no other argument, the same object on every call", () => {
    expect(RUN_CODE).toBe("run_code");
    expect(runCodeTool()).toEqual({
      name: "run_code",
      description: "Runs a TypeScript script in the game's REPL and returns its output. The Game API is in the system prompt.",
      parameters: {
        type: "object",
        properties: { code: { type: "string", description: "The TypeScript script." } },
        required: ["code"],
        additionalProperties: false,
      },
    });
    expect(runCodeTool()).toEqual(runCodeTool());
  });
});
