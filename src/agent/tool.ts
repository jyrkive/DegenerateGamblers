import type { ToolSpec } from "../chat/types.js";

// The tool that runs a TypeScript script in the game's REPL (architecture.md section 5.17). It is the only tool a run
// offers, on every request, so the prompt prefix does not change.
export const RUN_CODE = "run_code";

const RUN_CODE_DESCRIPTION =
  "Runs a TypeScript script in the game's REPL and returns its output. The Game API is in the system prompt.";

export function runCodeTool(): ToolSpec {
  return {
    name: RUN_CODE,
    description: RUN_CODE_DESCRIPTION,
    parameters: {
      type: "object",
      properties: { code: { type: "string", description: "The TypeScript script." } },
      required: ["code"],
      additionalProperties: false,
    },
  };
}
