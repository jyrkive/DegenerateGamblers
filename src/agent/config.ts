import { readFile } from "node:fs/promises";
import { z } from "zod";

export const REASONING_EFFORTS = ["max", "xhigh", "high", "medium", "low", "minimal", "none"] as const;

// Every field is required and unknown keys are an error. Defaults live in config/agent.json, not in code.
export const agentConfigSchema = z
  .object({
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
    structuredOutput: z.union([z.literal(true), z.literal(false), z.literal("auto")]),
    includeReasoningInHistory: z.boolean(),
    maxInvalidRetries: z.number().int().nonnegative(),
    maxConsecutiveRejections: z.number().int().positive(),
    maxDecisions: z.number().int().positive(),
    maxCostUsdPerRun: z.number().nonnegative(),
    requestTimeoutMs: z.number().int().positive(),
    httpRetries: z.number().int().nonnegative(),
    promptFiles: z.array(z.string().min(1)).min(1),
    profile: z.string().regex(/^[A-Za-z0-9_-]+$/),
    freshProfile: z.boolean(),
    timeScale: z.number().positive(),
    animationSpeed: z.number().positive().nullable(),
    windowed: z.boolean(),
  })
  .strict();

export type AgentConfig = z.infer<typeof agentConfigSchema>;

export async function loadAgentConfig(path: string): Promise<AgentConfig> {
  const text = await readFile(path, "utf8");
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error: unknown) {
    throw new Error(`${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
  const parsed = agentConfigSchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`);
    throw new Error(`${path} is invalid:\n  ${issues.join("\n  ")}`);
  }
  return parsed.data;
}
