import { readFile } from "node:fs/promises";
import { z } from "zod";

export const REASONING_EFFORTS = ["max", "xhigh", "high", "medium", "low", "minimal", "none"] as const;

// The live viewer (src/viewer). fps 0 means no game frames are requested; the event stream still runs.
export const viewerConfigSchema = z
  .object({
    enabled: z.boolean(),
    port: z.number().int().min(1).max(65535),
    fps: z.number().int().min(0).max(60),
    saveDecisionFrames: z.boolean(),
  })
  .strict();

// The memory store (architecture.md section 5.7). With enabled false there is no index, no auto-load, and the memory ops
// in an answer are ignored. maxTextChars is the limit of one memory's text.
export const memoryConfigSchema = z
  .object({
    enabled: z.boolean(),
    database: z.string().min(1),
    maxTextChars: z.number().int().positive(),
  })
  .strict();

export type MemoryConfig = z.infer<typeof memoryConfigSchema>;

// The direction agent (architecture.md section 5.16). It uses the backend and model of the player. thresholds are
// fractions of summarizeAtTokens at which a direction is due, each in (0,1], strictly ascending. promptFiles is the director's
// system prompt and reviewPromptFiles the memory reviewer's, which checks the director's draft when memory is on;
// reviewSectionMaxChars is the longest section of the director's message the reviewer is shown in full. searchPromptFile is
// the system prompt of the memory search subagent. maxToolRounds bounds each conversation's tool rounds before it must give
// its direction, searchChunkChars is the size of one search request's memory chunk, and digestRounds the number of recent
// rounds the statistics report lists. A search over every memory (empty path) reads a random sample of at most
// searchSampleChars rendered characters of them, and searchReasoningEffort is the reasoning effort of the search's
// requests (the player's reasoningEffort is used by the director's and the reviewer's).
export const directionConfigSchema = z
  .object({
    enabled: z.boolean(),
    promptFiles: z.array(z.string().min(1)).min(1),
    reviewPromptFiles: z.array(z.string().min(1)),
    reviewSectionMaxChars: z.number().int().positive(),
    searchPromptFile: z.string().min(1),
    thresholds: z.array(z.number().gt(0).max(1)),
    maxOutputTokens: z.number().int().positive(),
    maxToolRounds: z.number().int().positive(),
    searchChunkChars: z.number().int().positive(),
    searchSampleChars: z.number().int().positive(),
    searchReasoningEffort: z.enum(REASONING_EFFORTS),
    digestRounds: z.number().int().positive(),
  })
  .strict()
  .superRefine((value, context) => {
    value.thresholds.forEach((threshold, index) => {
      const previous = value.thresholds[index - 1];
      if (previous !== undefined && threshold <= previous) {
        context.addIssue({
          code: "custom",
          path: ["thresholds", index],
          message: "must be strictly ascending",
        });
      }
    });
  });

export type DirectionConfig = z.infer<typeof directionConfigSchema>;

// The direction block replay fills in for a stored config that predates the direction agent: disabled, with the values
// config/agent.json ships, so the record still validates. The memory reviewer's prompt files are empty: a block without the
// reviewer has no review to read.
export const DISABLED_DIRECTION_CONFIG: DirectionConfig = {
  enabled: false,
  promptFiles: ["prompts/direction.md", "prompts/game-primer.md"],
  reviewPromptFiles: [],
  reviewSectionMaxChars: 4000,
  searchPromptFile: "prompts/memory-search.md",
  thresholds: [0.375, 0.625, 0.875],
  maxOutputTokens: 16384,
  maxToolRounds: 8,
  searchChunkChars: 40000,
  searchSampleChars: 40000,
  searchReasoningEffort: "low",
  digestRounds: 12,
};

// The starting deck (architecture.md section 4). Mode "model" leaves the deck_selection screen to the model. Mode
// "harness" makes the loop choose: the first offered id of priority, else random_deck, else the first deck; then the
// configured difficulty, which must be offered (null: the lowest one offered). With no chips, confirm_deck is taken
// when the difficulty is 0 or null; a difficulty of 1 or more that is not offered stops the run with agent_error. Mode
// "weighted" draws the deck at random from those offered, favouring the decks taken least in past runs (priority is
// ignored), then picks the difficulty the same way. priority may be empty except in mode "harness".
export const startingDeckSchema = z
  .object({
    mode: z.enum(["model", "harness", "weighted"]),
    priority: z.array(z.string().min(1)),
    difficulty: z.number().int().min(0).max(4).nullable(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.mode === "harness" && value.priority.length === 0) {
      context.addIssue({ code: "custom", path: ["priority"], message: "must not be empty when mode is harness" });
    }
  });

export type StartingDeckConfig = z.infer<typeof startingDeckSchema>;

// Every field is required and unknown keys are an error. Defaults live in config/agent.json, not in code.
export const agentConfigSchema = z
  .object({
    backend: z.enum(["openrouter", "deepseek", "ollama"]),
    model: z.string().min(1),
    reasoningEffort: z.enum(REASONING_EFFORTS),
    maxOutputTokens: z.number().int().positive(),
    temperature: z.number().min(0).max(2).nullable(),
    providerRouting: z.record(z.string(), z.unknown()),
    apiKeyEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
    envFile: z.string().min(1),
    summarizeAtTokens: z.number().int().positive(),
    summaryMaxOutputTokens: z.number().int().positive(),
    summaryPromptFile: z.string().min(1),
    // The text appended to summaryPromptFile in a summary request, after a blank line, when memory is enabled.
    summaryMemoryPromptFile: z.string().min(1),
    // The instruction for the final turn of a won or lost run. Null turns the final turn off.
    finalTurnPromptFile: z.string().min(1).nullable(),
    // true asks for a server-sent event stream, so the viewer shows the reply as it arrives; false asks for plain JSON.
    stream: z.boolean(),
    includeReasoningInHistory: z.boolean(),
    maxInvalidRetries: z.number().int().nonnegative(),
    maxConsecutiveRejections: z.number().int().positive(),
    maxDecisions: z.number().int().positive(),
    // The maximum number of floors the run may enter, the starting Tavern counting as the first (architecture.md section
    // 5.1). Null turns the limit off.
    stopAfterFloors: z.number().int().positive().nullable(),
    maxCostUsdPerRun: z.number().nonnegative(),
    requestTimeoutMs: z.number().int().positive(),
    httpRetries: z.number().int().nonnegative(),
    promptFiles: z.array(z.string().min(1)).min(1),
    profile: z.string().regex(/^[A-Za-z0-9_-]+$/),
    freshProfile: z.boolean(),
    // true sets unlock_all in the profile's player settings before the game starts (every deck, High Stakes and all chips).
    unlockAll: z.boolean(),
    startingDeck: startingDeckSchema,
    timeScale: z.number().positive(),
    animationSpeed: z.number().positive().nullable(),
    windowed: z.boolean(),
    viewer: viewerConfigSchema,
    memory: memoryConfigSchema,
    direction: directionConfigSchema,
  })
  .strict()
  .superRefine((value, context) => {
    // DeepSeek requires the reasoning_content passback with tools, and only includeReasoningInHistory can supply it.
    if (value.backend === "deepseek" && !value.includeReasoningInHistory) {
      context.addIssue({
        code: "custom",
        path: ["includeReasoningInHistory"],
        message: "must be true with the DeepSeek backend, which needs the reasoning passback with tools",
      });
    }
  });

export type AgentConfig = z.infer<typeof agentConfigSchema>;
export type ViewerConfig = AgentConfig["viewer"];

// The manual play viewer (the launch command) reads only the port and the frame rate of the viewer object. Its other
// keys belong to the agent and are not checked here.
const manualViewerSchema = z.object({
  port: viewerConfigSchema.shape.port,
  fps: viewerConfigSchema.shape.fps,
});

export type ManualViewerConfig = z.infer<typeof manualViewerSchema>;

export async function loadAgentConfig(path: string): Promise<AgentConfig> {
  const parsed = agentConfigSchema.safeParse(await readJson(path));
  if (!parsed.success) {
    throw new Error(`${path} is invalid:\n  ${issuesOf(parsed.error)}`);
  }
  return parsed.data;
}

export async function loadManualViewerConfig(path: string): Promise<ManualViewerConfig> {
  const json = await readJson(path);
  const viewer: unknown = typeof json === "object" && json !== null && "viewer" in json ? json.viewer : undefined;
  const parsed = manualViewerSchema.safeParse(viewer);
  if (!parsed.success) {
    throw new Error(`${path} has an invalid viewer object:\n  ${issuesOf(parsed.error)}`);
  }
  return parsed.data;
}

async function readJson(path: string): Promise<unknown> {
  const text = await readFile(path, "utf8");
  try {
    return JSON.parse(text);
  } catch (error: unknown) {
    throw new Error(`${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
}

function issuesOf(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("\n  ");
}
