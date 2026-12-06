import { z } from "zod";
import type { LogStore } from "../logs/store.js";

// The record a split run writes when it stops at a split (loop.ts splitRun). It is the handoff: the later invocation that
// continues the game starts its history from the summary, with the latest direction and the last script's output.
// summaries counts the summaries written in the chain so far, so the continuation numbers its own from there.
export const splitRecordSchema = z
  .object({
    kind: z.literal("split"),
    summary: z.string(),
    direction: z.string().nullable(),
    lastScriptOutput: z.string().nullable(),
    summaries: z.number().int().nonnegative(),
  })
  .strict();

export type SplitRecord = z.infer<typeof splitRecordSchema>;

// The split run a run carries on from: its id, and the handoff record it stopped with.
export interface Continuation {
  runId: string;
  record: SplitRecord;
}

// The options of an invocation that bear on split runs. continueRun is undefined when --continue is not given, null when
// it is given without a run id (the latest open split run), and the run id otherwise.
export interface SplitOptions {
  splitEnabled: boolean;
  runs: number;
  maxDecisions: number | undefined;
  continueRun: string | null | undefined;
}

// Throws when the options cannot be combined with the config's split setting. A continuation needs the split on; a split
// run is one game, so it is one run per invocation and takes no decision limit of its own (the config's limits are null).
export function checkSplitOptions(options: SplitOptions): void {
  if (options.continueRun !== undefined && !options.splitEnabled) {
    throw new Error("--continue needs split.enabled to be true in the agent config");
  }
  if (!options.splitEnabled) {
    return;
  }
  if (options.maxDecisions !== undefined) {
    throw new Error("--max-decisions cannot be used with split runs (split.enabled is true)");
  }
  if (options.runs !== 1) {
    throw new Error("--runs must be 1 with split runs (split.enabled is true)");
  }
}

// The continuation of a split run, read from the log database. runId null selects the newest split run that no run has
// continued yet. The run must have stopped at a split, must not be continued already, and must have been played on the
// profile the invocation uses (its save lives there).
export function resolveContinuation(logs: LogStore, runId: string | null, profile: string): Continuation {
  const target = runId ?? logs.latestOpenSplitRun()?.id ?? null;
  if (target === null) {
    throw new Error("there is no open split run to continue; run without --continue to start a new game");
  }
  const run = logs.readRun(target);
  if (run === null) {
    throw new Error(`run ${target} is not in the log database`);
  }
  if (run.kind !== "agent") {
    throw new Error(`run ${target} is not an agent run`);
  }
  if (run.outcome !== "split") {
    throw new Error(`run ${target} did not stop at a split (its outcome is ${run.outcome ?? "unknown"})`);
  }
  if (logs.hasContinuation(target)) {
    throw new Error(`run ${target} was already continued`);
  }
  const played = profileOf(run.config);
  if (played !== null && played !== profile) {
    throw new Error(`run ${target} was played on profile ${played}, not ${profile}; continue it with --profile ${played}`);
  }
  const parsed = splitRecordSchema.safeParse(logs.readSplitRecord(target));
  if (!parsed.success) {
    throw new Error(`run ${target} has no valid split record: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`);
  }
  return { runId: target, record: parsed.data };
}

// The profile a stored config names, or null when the stored config has none.
function profileOf(config: unknown): string | null {
  if (typeof config !== "object" || config === null || !("config" in config)) {
    return null;
  }
  const inner: unknown = config.config;
  if (typeof inner !== "object" || inner === null || !("profile" in inner)) {
    return null;
  }
  return typeof inner.profile === "string" ? inner.profile : null;
}
