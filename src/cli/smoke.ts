import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { BridgeError, type BridgeClient } from "../bridge-client/index.js";
import { DEFAULT_LAUNCH_CONFIG, launchGame, type GameLaunch } from "../launcher/index.js";
import { observationSchema, type Observation } from "../protocol/index.js";
import type { SmokeOptions } from "./args.js";
import { mulberry32 } from "./prng.js";
import { choosePolicyAction, nextActedInEvent } from "./smoke-policy.js";

const ENCOUNTER_PHASE = "encounter";
const MAX_ACTION_REJECTIONS = 2;
const MAX_UNSETTLED_RETRIES = 3;

type StopKind =
  | "max_decisions"
  | "run_end"
  | "unknown_phase"
  | "no_decision"
  | "no_action"
  | "action_rejected"
  | "unsettled"
  | "timeout"
  | "error";

interface StopResult {
  readonly stop: StopKind;
  readonly exitCode: 0 | 1;
  readonly message: string;
}

type ActOutcome =
  | { readonly kind: "ok"; readonly observation: Observation }
  | { readonly kind: "unsettled" }
  | { readonly kind: "stop"; readonly result: StopResult };

// Holds the state of one smoke run: the bridge connection, the JSONL record
// and the counters that the stop summary and per-encounter timings read.
class SmokeRun {
  readonly phasesSeen = new Set<string>();
  // Accepted actions counted by their kind (the id before the first colon).
  readonly actionCounts = new Map<string, number>();
  readonly rejections: { actionId: string; errorText: string }[] = [];
  private decisionCount = 0;
  private encounterCount = 0;
  private encounterStartedAt: number | undefined;

  constructor(
    readonly client: BridgeClient,
    readonly options: SmokeOptions,
    readonly recordPath: string,
    // Draws for the random policy; undefined for the first policy.
    readonly random: (() => number) | undefined,
  ) {}

  get decisions(): number {
    return this.decisionCount;
  }

  get encounters(): number {
    return this.encounterCount;
  }

  startDecision(): void {
    this.decisionCount += 1;
  }

  countAction(actionId: string): void {
    const kind = actionKind(actionId);
    this.actionCounts.set(kind, (this.actionCounts.get(kind) ?? 0) + 1);
  }

  trackObservation(observation: Observation): void {
    this.phasesSeen.add(observation.phase);
    if (observation.phase === ENCOUNTER_PHASE) {
      this.encounterStartedAt ??= Date.now();
      return;
    }
    if (this.encounterStartedAt !== undefined) {
      this.encounterCount += 1;
      const seconds = (Date.now() - this.encounterStartedAt) / 1000;
      console.log(
        `encounter ${String(this.encounterCount)} finished in ${seconds.toFixed(1)} s wall ` +
          `at time scale ${String(this.options.timeScale)}`,
      );
      this.encounterStartedAt = undefined;
    }
  }

  async record(entry: unknown): Promise<void> {
    await appendFile(this.recordPath, `${JSON.stringify(entry)}\n`);
  }
}

// Plays the game with the smoke policy and returns the process exit code:
// 0 for a run end or the decision limit, 1 for any other stop.
export async function runSmoke(options: SmokeOptions): Promise<number> {
  const recordPath = await createRecordPath();
  console.log(
    `smoke: profile ${options.profile}${options.fresh ? " (fresh)" : ""}, time scale ${String(options.timeScale)}, ` +
      `animation speed ${String(options.animationSpeed)}, max decisions ${String(options.maxDecisions)}`,
  );
  console.log(`record: ${recordPath}`);
  const seed = options.policy === "random" ? (options.seed ?? randomSeed()) : undefined;
  console.log(`policy: ${options.policy}${seed === undefined ? "" : `, seed ${String(seed)}`}`);

  const game: GameLaunch = await launchGame({
    profile: options.profile,
    freshProfile: options.fresh,
    headless: options.headless,
    windowed: !options.headless,
    timeScale: options.timeScale,
  });
  try {
    console.log(`game process ${String(game.child.pid)} started, log: ${game.logPath}`);
    await game.client.configure({ timeScale: options.timeScale, animationSpeed: options.animationSpeed });
    const run = new SmokeRun(game.client, options, recordPath, seed === undefined ? undefined : mulberry32(seed));
    await run.record({ kind: "hello", hello: game.hello });
    const outcome = await playLoop(run).catch((error: unknown): StopResult => {
      const message = describeError(error);
      console.error(message);
      return { stop: "error", exitCode: 1, message };
    });
    await finish(run, outcome);
    return outcome.exitCode;
  } finally {
    await game.dispose();
    console.log("game closed");
  }
}

async function playLoop(run: SmokeRun): Promise<StopResult> {
  let observation = await run.client.wait();
  // Whether the previous action was taken in an event decision, so the policy knows it is still in that event visit.
  let actedInEvent = false;
  let unsettledRetries = 0;
  for (;;) {
    run.trackObservation(observation);
    await run.record({ kind: "observation", observation });
    if (run.decisions >= run.options.maxDecisions) {
      return { stop: "max_decisions", exitCode: 0, message: `reached ${String(run.options.maxDecisions)} decisions` };
    }
    const choice = choosePolicyAction(observation, { actedInEvent, random: run.random });
    if (choice.kind === "stop") {
      return stopFor(run, observation, choice.reason, choice.message);
    }
    const outcome = await actOnce(run, observation, choice.actionId);
    if (outcome.kind === "stop") {
      return outcome.result;
    }
    if (outcome.kind === "unsettled") {
      // The game changed between the observation and the action. The decision is made again on a fresh settled one.
      unsettledRetries += 1;
      if (unsettledRetries > MAX_UNSETTLED_RETRIES) {
        return {
          stop: "unsettled",
          exitCode: 1,
          message: `decision did not settle after ${String(MAX_UNSETTLED_RETRIES)} retries (${choice.actionId})`,
        };
      }
      observation = await run.client.wait();
      continue;
    }
    unsettledRetries = 0;
    actedInEvent = nextActedInEvent(actedInEvent, observation.decision?.phase);
    observation = outcome.observation;
  }
}

async function stopFor(
  run: SmokeRun,
  observation: Observation,
  reason: "no_decision" | "run_end" | "no_action",
  message: string,
): Promise<StopResult> {
  if (reason === "run_end") {
    return { stop: "run_end", exitCode: 0, message };
  }
  if (reason === "no_action") {
    return { stop: "no_action", exitCode: 1, message };
  }
  if (observation.phase === "unknown") {
    await dumpDebug(run, "unknown phase");
    return { stop: "unknown_phase", exitCode: 1, message: `${message}; debug dump recorded` };
  }
  await dumpDebug(run, "no decision");
  return { stop: "no_decision", exitCode: 1, message: `${message}; debug dump recorded` };
}

async function actOnce(run: SmokeRun, observation: Observation, actionId: string): Promise<ActOutcome> {
  run.startDecision();
  console.log(
    `#${String(observation.seq)} ${observation.phase} -> ${actionId} ` +
      `hp=${String(observation.run?.hp ?? "-")} chips=${String(observation.run?.chips ?? "-")}`,
  );
  await run.record({ kind: "action", seq: observation.seq, actionId });

  let rejections = 0;
  for (;;) {
    try {
      const result = await run.client.act(actionId);
      run.countAction(actionId);
      await run.record({ kind: "result", seq: observation.seq, log: result.log });
      return { kind: "ok", observation: result.observation };
    } catch (error: unknown) {
      if (!(error instanceof BridgeError)) {
        throw error;
      }
      if (error.code === "timeout") {
        return { kind: "stop", result: await timeoutStop(run, actionId, error.details) };
      }
      if (error.code === "illegal_action" && error.message.includes("not settled")) {
        await run.record({ kind: "unsettled", seq: observation.seq, actionId });
        console.log(`  action ${actionId} skipped: decision changed before it was sent`);
        return { kind: "unsettled" };
      }
      if (error.code !== "action_rejected") {
        throw error;
      }
      rejections += 1;
      const text = errorTextOf(error.details) ?? error.message;
      run.rejections.push({ actionId, errorText: text });
      await run.record({ kind: "rejected", seq: observation.seq, actionId, errorText: text });
      console.log(`  action ${actionId} rejected (${String(rejections)}): ${text}`);
      if (rejections >= MAX_ACTION_REJECTIONS) {
        return {
          kind: "stop",
          result: { stop: "action_rejected", exitCode: 1, message: `${actionId} rejected twice: ${text}` },
        };
      }
    }
  }
}

async function timeoutStop(run: SmokeRun, actionId: string, details: unknown): Promise<StopResult> {
  const last = observationSchema.safeParse(details);
  if (!last.success || last.data.decision === null) {
    await dumpDebug(run, "timeout");
  }
  const phase = last.success ? last.data.phase : "unknown";
  return {
    stop: "timeout",
    exitCode: 1,
    message: `no settled decision after ${actionId}; last phase ${phase}`,
  };
}

async function dumpDebug(run: SmokeRun, reason: string): Promise<void> {
  const debug = await run.client.observe(true);
  await run.record({ kind: "debug", reason, observation: debug });
  console.log(`debug dump (${reason}) recorded in ${run.recordPath}`);
}

async function finish(run: SmokeRun, outcome: StopResult): Promise<void> {
  await run.record({ kind: "stop", stop: outcome.stop, message: outcome.message });
  console.log(`stopped (${outcome.stop}): ${outcome.message}`);
  console.log(
    `summary: decisions ${String(run.decisions)}, encounters ${String(run.encounters)}, ` +
      `phases seen: ${[...run.phasesSeen].join(", ")}`,
  );
  const actions = Object.fromEntries([...run.actionCounts].sort(byCountThenName));
  const rejected = run.rejections;
  await run.record({ kind: "coverage", actions, rejected });
  console.log(`action coverage: ${formatCounts(run.actionCounts) || "none"}`);
  console.log(`rejected actions: ${String(rejected.length)}`);
  for (const entry of rejected) {
    console.log(`  ${entry.actionId}: ${entry.errorText}`);
  }
}

function actionKind(actionId: string): string {
  return actionId.split(":")[0] ?? actionId;
}

function formatCounts(counts: ReadonlyMap<string, number>): string {
  return [...counts].sort(byCountThenName).map(([kind, count]) => `${kind} ${String(count)}`).join(", ");
}

function byCountThenName(a: [string, number], b: [string, number]): number {
  return b[1] - a[1] || a[0].localeCompare(b[0]);
}

function randomSeed(): number {
  return Math.floor(Math.random() * 2 ** 32);
}

async function createRecordPath(): Promise<string> {
  const dir = join(DEFAULT_LAUNCH_CONFIG.outputDir, "runs");
  await mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/:/g, "-");
  return join(dir, `smoke-${stamp}.jsonl`);
}

function errorTextOf(details: unknown): string | undefined {
  if (typeof details === "object" && details !== null && "errorText" in details) {
    const text = details.errorText;
    return typeof text === "string" ? text : undefined;
  }
  return undefined;
}

function describeError(error: unknown): string {
  if (error instanceof BridgeError) {
    return `bridge error ${error.code}: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}
