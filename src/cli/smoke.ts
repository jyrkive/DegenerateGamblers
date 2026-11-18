import { BridgeError, type BridgeClient } from "../bridge-client/index.js";
import { describeGameExit, launchGame, type GameLaunch } from "../launcher/index.js";
import { labelledRunId } from "../logs/ids.js";
import { LOGS_DB_PATH } from "../logs/paths.js";
import { LogStore } from "../logs/store.js";
import { observationSchema, type ActResult, type Observation } from "../protocol/index.js";
import {
  DEFAULT_EVENT_TEST_PROFILE,
  EVENT_TEST_MAX_DECISIONS,
  type EventTestOptions,
  type SmokeOptions,
} from "./args.js";
import { mulberry32 } from "./prng.js";
import {
  actionKind,
  choosePolicyAction,
  nextActedInEvent,
  realtimeDelayMs,
  type PolicyContext,
} from "./smoke-policy.js";

const ENCOUNTER_PHASE = "encounter";
const ROOM_CHOICE_PHASE = "room_choice";
const MAX_ACTION_REJECTIONS = 2;
const MAX_UNSETTLED_RETRIES = 3;

type StopKind =
  | "max_decisions"
  | "run_end"
  | "room_choice"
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

// Holds the state of one run: the bridge connection, the JSONL record and the counters that the stop summary,
// the explore policy and the per-encounter timings read.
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
    // The run's id in the log database; its records are appended there.
    readonly runId: string,
    readonly logs: LogStore,
    // Draws for the random and explore policies; undefined for the first policy.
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

  record(entry: unknown): Promise<void> {
    this.logs.appendRecord(this.runId, entry);
    return Promise.resolve();
  }
}

// Plays the game with the smoke policy and returns the process exit code:
// 0 for a run end or the decision limit, 1 for any other stop.
export async function runSmoke(options: SmokeOptions): Promise<number> {
  return withRun("smoke", options, false, (run) => playLoop(run, () => undefined));
}

// Starts a fresh run with the dev methods, plays to the first room choice, sends the run to the event's room and
// plays the event until the next room choice, a run end or a stall. Exit code 0 only when the run reaches a room
// choice or ends, 1 for any other stop.
export async function runEventTest(options: EventTestOptions): Promise<number> {
  const smoke: SmokeOptions = {
    profile: DEFAULT_EVENT_TEST_PROFILE,
    fresh: true,
    maxDecisions: EVENT_TEST_MAX_DECISIONS,
    timeScale: options.timeScale,
    animationSpeed: options.animationSpeed,
    headless: false,
    policy: options.policy,
    seed: options.seed,
  };
  return withRun("event-test", smoke, true, (run) => playEvent(run, options));
}

// Launches the game, runs the play function on the connection and prints the stop summary. The dev flag is set
// only for event tests, so smoke runs never enable the dev methods.
async function withRun(
  label: "smoke" | "event-test",
  options: SmokeOptions,
  dev: boolean,
  play: (run: SmokeRun) => Promise<StopResult>,
): Promise<number> {
  const startedAt = new Date();
  const runId = labelledRunId(label, startedAt);
  const logs = LogStore.open(LOGS_DB_PATH, []);
  try {
    logs.createRun({ id: runId, kind: label, startedAt, model: null, framesDir: null });
    return await playRun(runId, logs, label, options, dev, play);
  } finally {
    logs.close();
  }
}

async function playRun(
  runId: string,
  logs: LogStore,
  label: "smoke" | "event-test",
  options: SmokeOptions,
  dev: boolean,
  play: (run: SmokeRun) => Promise<StopResult>,
): Promise<number> {
  console.log(
    `${label}: profile ${options.profile}${options.fresh ? " (fresh)" : ""}, time scale ${String(options.timeScale)}, ` +
      `animation speed ${String(options.animationSpeed)}, max decisions ${String(options.maxDecisions)}`,
  );
  console.log(`record: run ${runId} in ${LOGS_DB_PATH}`);
  const seed = options.policy === "first" ? undefined : (options.seed ?? randomSeed());
  console.log(`policy: ${options.policy}${seed === undefined ? "" : `, seed ${String(seed)}`}`);

  const game: GameLaunch = await launchGame({
    profile: options.profile,
    freshProfile: options.fresh,
    headless: options.headless,
    windowed: !options.headless,
    timeScale: options.timeScale,
    dev,
  }, (openedAt) => logs.openGameLog(runId, openedAt));
  let started: SmokeRun | undefined;
  try {
    console.log(`game process ${String(game.child.pid)} started, log: ${game.logId}`);
    await game.client.configure({ timeScale: options.timeScale, animationSpeed: options.animationSpeed });
    const run = new SmokeRun(game.client, options, runId, logs, seed === undefined ? undefined : mulberry32(seed));
    started = run;
    await run.record({ kind: "hello", hello: game.hello });
    const outcome = await play(run).catch((error: unknown): StopResult => {
      const message = describeError(error);
      console.error(message);
      return { stop: "error", exitCode: 1, message };
    });
    await finish(run, outcome);
    return outcome.exitCode;
  } finally {
    await game.dispose();
    // The exit is read after dispose, so a game that already died on its own shows as such in the record.
    const exit = game.exitStatus();
    console.log(`game exit: ${describeGameExit(exit)}`);
    await started?.record({ kind: "game_exit", exit: exit ?? null });
    console.log("game closed");
  }
}

// Plays until stopAt returns a stop for the observation about to be decided, or until the game stops the policy.
async function playLoop(
  run: SmokeRun,
  stopAt: (next: Observation) => StopResult | undefined,
): Promise<StopResult> {
  let observation = await run.client.wait();
  // Whether the previous action was taken in an event decision, so the policy knows it is still in that event visit.
  let actedInEvent = false;
  let unsettledRetries = 0;
  // The seq of the real-time decision that has already been paced, so each one waits only once.
  let pacedSeq: number | undefined;
  for (;;) {
    run.trackObservation(observation);
    await run.record({ kind: "observation", observation });
    if (run.decisions >= run.options.maxDecisions) {
      return { stop: "max_decisions", exitCode: 0, message: `reached ${String(run.options.maxDecisions)} decisions` };
    }
    const reached = stopAt(observation);
    if (reached !== undefined) {
      return reached;
    }
    // A real-time decision waits a seeded delay, then is observed again, so that the policy acts on the moved state.
    // The first policy has no generator and never waits.
    if (observation.realtime !== null && observation.settled && run.random !== undefined && pacedSeq !== observation.seq) {
      pacedSeq = observation.seq;
      const delayMs = realtimeDelayMs(run.random);
      await run.record({ kind: "pace", seq: observation.seq, delayMs });
      await sleep(delayMs);
      observation = await run.client.wait();
      continue;
    }
    const choice = choosePolicyAction(observation, policyContext(run, actedInEvent));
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

async function playEvent(run: SmokeRun, options: EventTestOptions): Promise<StopResult> {
  const atRoomChoice = (observation: Observation): StopResult | undefined =>
    observation.phase === ROOM_CHOICE_PHASE
      ? { stop: "room_choice", exitCode: 0, message: "reached a room choice" }
      : undefined;
  const first = await playLoop(run, atRoomChoice);
  if (first.stop !== "room_choice") {
    return first.stop === "run_end"
      ? { stop: "run_end", exitCode: 1, message: `run ended before the first room choice: ${first.message}` }
      : first;
  }

  if (options.chips !== undefined) {
    await run.client.devSetChips(options.chips);
    await run.record({ kind: "dev_set_chips", chips: options.chips });
    console.log(`chips set to ${String(options.chips)}`);
  }
  for (const cardId of options.addCards) {
    await run.client.devAddCard(cardId);
    await run.record({ kind: "dev_add_card", cardId });
    console.log(`added card ${cardId} to the deck`);
  }
  for (const cardId of options.addFoilCards) {
    await run.client.devAddCard(cardId, { foil: true });
    await run.record({ kind: "dev_add_card", cardId, foil: true });
    console.log(`added foil card ${cardId} to the deck`);
  }
  for (const charmId of options.addCharms) {
    const added = await run.client.devAddCharm(charmId);
    await run.record({ kind: "dev_add_charm", charmId, skippedEffect: added.skippedEffect ?? false, observation: added });
    console.log(`added charm ${String(charmId)} to the run${added.skippedEffect ? " (its pickup effect was skipped)" : ""}`);
  }
  let entered: ActResult;
  try {
    entered = await run.client.devGotoRoom(options.room);
  } catch (error: unknown) {
    if (!(error instanceof BridgeError) || error.code !== "timeout") {
      throw error;
    }
    return timeoutStop(run, `dev_goto_room ${options.room}`, error.details);
  }
  await run.record({ kind: "dev_goto_room", roomId: options.room, log: entered.log });
  console.log(`entered room ${options.room}`);

  const before = new Map(run.actionCounts);
  const outcome = await playLoop(run, atRoomChoice);
  const eventCounts = countsSince(run.actionCounts, before);
  await run.record({ kind: "event", roomId: options.room, stop: outcome.stop, actions: countsObject(eventCounts) });
  console.log(`event ${options.room} actions: ${formatCounts(eventCounts) || "none"}`);
  return outcome;
}

// The explore policy reads the counts of the whole run; the random draws are the run's seeded generator.
function policyContext(run: SmokeRun, actedInEvent: boolean): PolicyContext {
  if (run.options.policy === "explore" && run.random !== undefined) {
    return { actedInEvent, explore: { counts: run.actionCounts, random: run.random } };
  }
  return { actedInEvent, random: run.random };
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
      // The card events are stored only when the act carried some, so records of other acts keep their shape.
      const cardStats = result.cardStats ?? [];
      await run.record({
        kind: "result",
        seq: observation.seq,
        log: result.log,
        ...(cardStats.length > 0 ? { cardStats } : {}),
      });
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
  console.log(`debug dump (${reason}) recorded for run ${run.runId}`);
}

async function finish(run: SmokeRun, outcome: StopResult): Promise<void> {
  await run.record({ kind: "stop", stop: outcome.stop, message: outcome.message });
  console.log(`stopped (${outcome.stop}): ${outcome.message}`);
  console.log(
    `summary: decisions ${String(run.decisions)}, encounters ${String(run.encounters)}, ` +
      `phases seen: ${[...run.phasesSeen].join(", ")}`,
  );
  const rejected = run.rejections;
  await run.record({ kind: "coverage", actions: countsObject(run.actionCounts), rejected });
  console.log(`action coverage: ${formatCounts(run.actionCounts) || "none"}`);
  console.log(`rejected actions: ${String(rejected.length)}`);
  for (const entry of rejected) {
    console.log(`  ${entry.actionId}: ${entry.errorText}`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function countsSince(now: ReadonlyMap<string, number>, before: ReadonlyMap<string, number>): Map<string, number> {
  const delta = new Map<string, number>();
  for (const [kind, count] of now) {
    const added = count - (before.get(kind) ?? 0);
    if (added > 0) {
      delta.set(kind, added);
    }
  }
  return delta;
}

function countsObject(counts: ReadonlyMap<string, number>): Record<string, number> {
  return Object.fromEntries([...counts].sort(byCountThenName));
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
