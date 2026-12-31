import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { ReplLimits } from "../repl/session.js";

export const REASONING_EFFORTS = ["max", "xhigh", "high", "medium", "low", "minimal", "none"] as const;

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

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

// The REPL player (architecture.md section 5.17). database is the environment store's file. memoryLimitMb is the sandbox's heap,
// scriptCpuMs the CPU time and scriptWallMs the wall time of one script (less the time its acts took). maxScriptsPerReply is
// the run_code calls one reply runs, and maxIdleScripts the scripts in a row that act nothing before the run ends.
// maxActsPerScript is the acts one script may make (null is no limit) and maxPickerChain the picks one action may chain.
// maxCodeChars is the longest code of one call, maxOutputChars the cap of a tool result, maxConsoleEntries the console
// entries one script keeps and sleepMaxMs the longest sleep. envMaxEntryBytes and envMaxTotalBytes cap one stored value and
// the whole environment store.
export const replConfigSchema = z
  .object({
    database: z.string().min(1),
    memoryLimitMb: z.number().int().min(16),
    scriptCpuMs: z.number().int().min(100),
    scriptWallMs: z.number().int().min(1000),
    maxScriptsPerReply: z.number().int().min(1),
    maxIdleScripts: z.number().int().min(1),
    maxActsPerScript: z.number().int().min(1).nullable(),
    maxPickerChain: z.number().int().min(1),
    maxCodeChars: z.number().int().min(1000),
    maxOutputChars: z.number().int().min(1000),
    maxConsoleEntries: z.number().int().min(1),
    sleepMaxMs: z.number().int().min(1),
    envMaxEntryBytes: z.number().int().min(1024),
    envMaxTotalBytes: z.number().int().min(1024),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.envMaxTotalBytes < value.envMaxEntryBytes) {
      context.addIssue({
        code: "custom",
        path: ["envMaxTotalBytes"],
        message: "must not be less than envMaxEntryBytes",
      });
    }
  });

export type ReplConfig = z.infer<typeof replConfigSchema>;

// The speech worker (Qwen3-TTS). enabled false turns voice generation off: speak still shows the line, with no audio.
// python is the interpreter that has Qwen3-TTS installed, model the HF id or local path, device null lets the worker
// use CUDA, speaker a CustomVoice preset voice, and language the synthesis language. volume is the viewer's
// playback gain for Max's voice (0..1, 1 = full): a preference served to the page on /session, never stored on a
// run's events, and replay reads the current config's value rather than the replayed run's. It changes nothing the
// worker generates. Delivery style comes from the line's emotion (voice/styles.ts), never from here.
export const speechConfigSchema = z
  .object({
    enabled: z.boolean(),
    python: z.string().min(1),
    model: z.string().min(1),
    device: z.string().min(1).nullable(),
    speaker: z.string().min(1),
    language: z.string().min(1),
    volume: z.number().min(0).max(1).default(1),
    startupTimeoutMs: z.number().int().positive(),
    generationTimeoutMs: z.number().int().positive(),
  })
  .strict();

export type SpeechConfig = z.infer<typeof speechConfigSchema>;

// The speech block replay fills in for a stored config that predates Max's speech, and a run with speech off.
export const DISABLED_SPEECH_CONFIG: SpeechConfig = {
  enabled: false,
  python: "python",
  model: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice",
  device: null,
  speaker: "Ryan",
  language: "English",
  volume: 1,
  startupTimeoutMs: 600000,
  generationTimeoutMs: 120000,
};

// The repl block replay fills in for a stored config that predates the REPL player, and the values config/agent.json ships.
export const DEFAULT_REPL_CONFIG: ReplConfig = {
  database: "data/repl.sqlite",
  memoryLimitMb: 128,
  scriptCpuMs: 2000,
  scriptWallMs: 120000,
  maxScriptsPerReply: 4,
  maxIdleScripts: 25,
  maxActsPerScript: 100,
  maxPickerChain: 10,
  maxCodeChars: 20000,
  maxOutputChars: 12000,
  maxConsoleEntries: 200,
  sleepMaxMs: 10000,
  envMaxEntryBytes: 65536,
  envMaxTotalBytes: 1048576,
};

// The direction agent (architecture.md section 5.16). It uses the backend of the player. model and reasoningEffort are the
// director's, auditModel and auditReasoningEffort the memory auditor's, and searchModel the memory search's (the search's
// reasoning effort is searchReasoningEffort); null takes the player's model or reasoning effort. thresholds are
// fractions of summarizeAtTokens at which a direction is due, each in (0,1], strictly ascending. promptFiles is the director's
// system prompt and auditPromptFiles the memory auditor's, which runs beside the director when memory is on and audits the
// notes the player is shown; auditLogChars is the most rendered characters of the game log it is shown. decisionLogChars is
// the most rendered characters of the director's decisions section, the decisions since the last direction (the oldest are
// kept). sleeveLogChars is the most rendered characters of its sleeve decisions section, the sleeve plays and the other acts
// in encounters with two or more sleeve cards playable, since the last direction (the largest blocks without a sleeve play
// are left out first). searchPromptFile is the system prompt of the memory search subagent. maxToolRounds bounds each
// conversation's tool rounds before it must give its answer, searchChunkChars is the size of one search request's memory
// chunk, and digestRounds the number of recent rounds the statistics report lists. A search over every memory (empty path)
// reads a random sample of at most searchSampleChars rendered characters of them.
export const directionConfigSchema = z
  .object({
    enabled: z.boolean(),
    model: z.string().min(1).nullable(),
    reasoningEffort: z.enum(REASONING_EFFORTS).nullable(),
    auditModel: z.string().min(1).nullable(),
    auditReasoningEffort: z.enum(REASONING_EFFORTS).nullable(),
    searchModel: z.string().min(1).nullable(),
    promptFiles: z.array(z.string().min(1)).min(1),
    auditPromptFiles: z.array(z.string().min(1)),
    auditLogChars: z.number().int().positive(),
    decisionLogChars: z.number().int().positive(),
    sleeveLogChars: z.number().int().positive(),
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

// The split of a long run (src/agent/split.ts). With enabled, the run stops at the first room pick made once its history
// reaches summarizeAtTokens, after summarizing the history, and a later invocation continues the same game (agent --continue).
// graceTokens is the room pick's allowance: at summarizeAtTokens plus graceTokens the history is summarized in the run when
// no room was picked in time, so it cannot outgrow the context. With enabled, maxDecisions, maxCostUsdPerRun and
// stopAfterFloors must be null and freshProfile false (agentConfigSchema).
export const splitConfigSchema = z
  .object({
    enabled: z.boolean(),
    graceTokens: z.number().int().positive(),
  })
  .strict();

export type SplitConfig = z.infer<typeof splitConfigSchema>;

// The split block replay fills in for a stored config that predates split runs: disabled.
export const DISABLED_SPLIT_CONFIG: SplitConfig = { enabled: false, graceTokens: 32768 };

// The price of one model's tokens, in USD per million tokens: the prompt tokens not served from the cache, the cached prompt
// tokens and the completion tokens. The table in agentConfigSchema's pricing key prices the requests of a backend that reports
// no cost (pricing.ts).
export const modelPriceSchema = z
  .object({
    inputUsdPerMTok: z.number().nonnegative(),
    cachedInputUsdPerMTok: z.number().nonnegative(),
    outputUsdPerMTok: z.number().nonnegative(),
  })
  .strict();

export type ModelPrice = z.infer<typeof modelPriceSchema>;

// The price table: model name to its price. A model not in the table keeps the cost the provider reported (none, when none).
export const pricingSchema = z.record(z.string().min(1), modelPriceSchema);

export type Pricing = z.infer<typeof pricingSchema>;

// The direction block replay fills in for a stored config that predates the direction agent: disabled, with the values
// config/agent.json ships, so the record still validates. The memory auditor's prompt files are empty: a block without the
// auditor has no audit to read.
export const DISABLED_DIRECTION_CONFIG: DirectionConfig = {
  enabled: false,
  model: null,
  reasoningEffort: null,
  auditModel: null,
  auditReasoningEffort: null,
  searchModel: null,
  promptFiles: ["prompts/direction.md", "prompts/game-primer.md"],
  auditPromptFiles: [],
  auditLogChars: 40000,
  decisionLogChars: 40000,
  sleeveLogChars: 20000,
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
    backend: z.enum(["openrouter", "deepseek", "ollama", "strata"]),
    model: z.string().min(1),
    reasoningEffort: z.enum(REASONING_EFFORTS),
    maxOutputTokens: z.number().int().positive(),
    temperature: z.number().min(0).max(2).nullable(),
    providerRouting: z.record(z.string(), z.unknown()),
    // The variable that holds the API key. Null means no key: only the Strata backend, a local server, takes it.
    apiKeyEnv: z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
      .nullable(),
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
    // The re-sends of a reply that repeated itself (architecture.md section 5.11), each a discarded attempt. Null turns the
    // repetition guard off.
    repetitionRetries: z.number().int().nonnegative().nullable(),
    maxConsecutiveRejections: z.number().int().positive(),
    // The accepted actions per run. Null turns the limit off.
    maxDecisions: z.number().int().positive().nullable(),
    // The maximum number of floors the run may enter, the starting Tavern counting as the first (architecture.md section
    // 5.1). Null turns the limit off.
    stopAfterFloors: z.number().int().positive().nullable(),
    // The cost at which the run stops (architecture.md section 5.1). Null turns the limit off.
    maxCostUsdPerRun: z.number().nonnegative().nullable(),
    // The price of each model's tokens, for the backends that report no cost (see Pricing). {} prices nothing.
    pricing: pricingSchema,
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
    repl: replConfigSchema,
    speech: speechConfigSchema,
    direction: directionConfigSchema,
    split: splitConfigSchema,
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
    // Only the local Strata server runs without a key; a cloud backend needs the variable it reads its key from.
    if (value.apiKeyEnv === null && value.backend !== "strata") {
      context.addIssue({
        code: "custom",
        path: ["apiKeyEnv"],
        message: "may be null only with the strata backend, which needs no key",
      });
    }
    // A split run is one game across invocations: its limits would count each invocation apart, and a fresh profile would
    // start a new game on the continuation.
    if (value.split.enabled) {
      for (const key of ["maxDecisions", "maxCostUsdPerRun", "stopAfterFloors"] as const) {
        if (value[key] !== null) {
          context.addIssue({
            code: "custom",
            path: [key],
            message: "must be null when split.enabled is true",
          });
        }
      }
      if (value.freshProfile) {
        context.addIssue({
          code: "custom",
          path: ["freshProfile"],
          message: "must be false when split.enabled is true",
        });
      }
    }
  });

export type AgentConfig = z.infer<typeof agentConfigSchema>;
export type ViewerConfig = AgentConfig["viewer"];

// The sandbox limits of a config's repl block (session.ts ReplLimits). The rest of the block is read by the loop and the store.
export function replLimits(config: ReplConfig): ReplLimits {
  return {
    memoryLimitMb: config.memoryLimitMb,
    scriptCpuMs: config.scriptCpuMs,
    scriptWallMs: config.scriptWallMs,
    maxActsPerScript: config.maxActsPerScript,
    maxPickerChain: config.maxPickerChain,
    maxOutputChars: config.maxOutputChars,
    maxConsoleEntries: config.maxConsoleEntries,
    sleepMaxMs: config.sleepMaxMs,
  };
}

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
