import { mkdir } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentOptions } from "../cli/args.js";
import { BridgeConnectionError, BridgeError, BridgeProtocolError } from "../bridge-client/index.js";
import { launchGame, type GameLaunch } from "../launcher/index.js";
import { AGENT_RUNS_DIR, LOGS_DB_PATH } from "../logs/paths.js";
import { LogStore } from "../logs/store.js";
import { StubModel, type StubKind } from "../chat/stub.js";
import type { ChatModel } from "../chat/types.js";
import { isAlwaysMemory } from "../memory/conditions.js";
import { MemoryStore } from "../memory/store.js";
import { historyFromRows, scanChoiceHistory, type ChoiceHistory } from "../choices/history.js";
import { RunViewer } from "../viewer/run-viewer.js";
import { ViewerHub, forwardGameEvent } from "../viewer/hub.js";
import { startViewerServer, type ViewerServer } from "../viewer/server.js";
import type { ViewerEventBody } from "../viewer/events.js";
import { RunArtifacts, readGitCommit, readPromptFiles, type PromptFileHash } from "./artifacts.js";
import { loadAgentConfig, replLimits, type AgentConfig } from "./config.js";
import type { DirectionPrompts } from "./direction.js";
import { loadEnvFileIfPresent } from "./env.js";
import { backendLabel, createModel } from "./model.js";
import type { RunOutcome } from "./outcome.js";
import { runAgentRun, type AgentSpeech, type RunSummary } from "./loop.js";
import { QwenWorker } from "../voice/qwen.js";
import { EMOTION_STYLES } from "../voice/styles.js";
import { checkSplitOptions, resolveContinuation, type Continuation } from "./split.js";
import { alwaysMemoriesSection, buildSystemPrompt, fillPromptPlaceholders, memoryIndexSection, restoredEnvSection } from "./prompt.js";
import { EnvStore } from "../repl/env-store.js";
import { probeSandbox } from "../repl/sandbox.js";
import { checkStrataServer, STRATA_BASE_URL, type StrataServerInfo } from "../strata/client.js";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const DEFAULT_CONFIG_PATH = join(REPO_ROOT, "config", "agent.json");
const WEB_ROOT = join(REPO_ROOT, "dist", "viewer-web");
const EXIT_USAGE = 2;
const EXIT_INTERRUPTED = 130;
const STRATA_CHECK_TIMEOUT_MS = 10_000;

// A problem with the setup (config, prompt files, API key). Reported without launching the game.
class SetupError extends Error {}

interface AgentSetup {
  config: AgentConfig;
  systemPrompt: string;
  summaryPrompt: string;
  summaryMemoryPrompt: string;
  // The text of finalTurnPromptFile, or null when the final turn is off.
  finalTurnPrompt: string | null;
  // The texts of the direction agent's prompts, or null when the direction agent is off.
  directionPrompts: DirectionPrompts | null;
  promptHashes: PromptFileHash[];
  apiKey: string;
  stubKind: StubKind | undefined;
  // Seed of the random stub for the first run. Run i uses seed + i - 1.
  seed: number | undefined;
  runs: number;
}

// Runs the agent loop for `runs` games in sequence, each with its own launch and artifacts folder. The viewer server
// (when enabled) starts once, before the first launch, and serves every run. Returns the exit code.
export async function runAgent(options: AgentOptions): Promise<number> {
  const probe = probeSandbox();
  if (!probe.ok) {
    console.error(`the REPL sandbox is unavailable: ${probe.reason} (no game was launched)`);
    return EXIT_USAGE;
  }
  let setup: AgentSetup;
  try {
    setup = await prepareSetup(options);
  } catch (error: unknown) {
    console.error(errorText(error));
    return EXIT_USAGE;
  }

  const logs = LogStore.open(LOGS_DB_PATH, setup.apiKey === "" ? [] : [setup.apiKey]);
  let continuation: Continuation | null = null;
  if (options.continueRun !== undefined) {
    try {
      continuation = resolveContinuation(logs, options.continueRun, setup.config.profile);
    } catch (error: unknown) {
      logs.close();
      console.error(`${errorText(error)} (no game was launched)`);
      return EXIT_USAGE;
    }
    console.log(`continuing split run ${continuation.runId}`);
  }
  const hub = new ViewerHub("live");
  let server: ViewerServer | null = null;
  if (setup.config.viewer.enabled) {
    try {
      server = await startViewerServer({ port: setup.config.viewer.port, hub, webRoot: WEB_ROOT, speechVolume: setup.config.speech.volume });
    } catch (error: unknown) {
      console.error(`${errorText(error)}; set viewer.port in the agent config to a free port (no game was launched)`);
      return EXIT_USAGE;
    }
    console.log(`viewer: ${server.url}`);
  }

  let voice: QwenWorker | null = null;
  if (setup.config.speech.enabled) {
    voice = new QwenWorker({
      python: setup.config.speech.python,
      model: setup.config.speech.model,
      device: setup.config.speech.device,
      workerScript: join(REPO_ROOT, "src", "voice", "qwen_worker.py"),
      startupTimeoutMs: setup.config.speech.startupTimeoutMs,
      generationTimeoutMs: setup.config.speech.generationTimeoutMs,
    });
    try {
      console.log(await voice.start());
    } catch (error: unknown) {
      await voice.close();
      console.error(`${errorText(error)} (no game was launched)`);
      return EXIT_USAGE;
    }
  }

  const memory = openMemory(setup.config);
  const env = EnvStore.open(resolve(REPO_ROOT, setup.config.repl.database), {
    maxEntryBytes: setup.config.repl.envMaxEntryBytes,
    maxTotalBytes: setup.config.repl.envMaxTotalBytes,
  });
  const choices = openChoiceHistory(logs);
  const controller = new AbortController();
  const current: { game: GameLaunch | undefined } = { game: undefined };
  const onInterrupt = (): void => {
    if (controller.signal.aborted) {
      console.log("second Ctrl+C: closing the game now");
      const closing = current.game?.dispose() ?? Promise.resolve();
      void closing.finally(() => {
        process.exit(EXIT_INTERRUPTED);
      });
      return;
    }
    controller.abort();
    console.log("Ctrl+C: finishing the current write, then closing the game");
  };
  process.on("SIGINT", onInterrupt);
  try {
    let exitCode = 0;
    for (let runIndex = 1; runIndex <= setup.runs; runIndex += 1) {
      const outcome = await runOnce(setup, logs, memory, env, choices, continuation, runIndex, controller.signal, hub, voice, (game) => {
        current.game = game;
      });
      exitCode = Math.max(exitCode, exitCodeOf(outcome));
      if (controller.signal.aborted) {
        break;
      }
    }
    return controller.signal.aborted ? EXIT_INTERRUPTED : exitCode;
  } catch (error: unknown) {
    console.error(errorText(error));
    return 1;
  } finally {
    process.off("SIGINT", onInterrupt);
    await voice?.close();
    await server?.close();
    memory?.close();
    env.close();
    logs.close();
  }
}

// The memory store of the run, or null when memory is off. It opens once per process and serves every run.
function openMemory(config: AgentConfig): MemoryStore | null {
  if (!config.memory.enabled) {
    return null;
  }
  return MemoryStore.open(resolve(REPO_ROOT, config.memory.database), { maxTextChars: config.memory.maxTextChars });
}

// The choice history of the past runs: how often each offered floor, Unique Chip and Lucky Charm was taken.
//
// The runs in the log database that have not been counted yet are counted now, so the counts grow as runs happen. A
// failure to read the history costs the run its counts, never the run itself.
function openChoiceHistory(logs: LogStore): ChoiceHistory | null {
  try {
    const scan = scanChoiceHistory(logs);
    logs.writeChoicePicks(scan.runIds, scan.picks);
    const history = historyFromRows(logs.readChoicePicks(), logs.listAgentRuns().length);
    console.log(`choice history: ${String(history.runs)} past runs, ${String(scan.picks.length)} choices counted`);
    return history;
  } catch (error: unknown) {
    console.log(`choice history unavailable: ${errorText(error)}; the agent is asked without the counts`);
    return null;
  }
}

// The memory part of the system prompt, after the prompt files: the index of every memory, then the full text of the
// always memories. It is built once per run, so the prefix stays the same for the whole run.
export function memoryPromptText(store: MemoryStore): string {
  const memories = store.list();
  const always = memories.filter((memory) => isAlwaysMemory(memory.conditions));
  return [memoryIndexSection(memories, store.links()), alwaysMemoriesSection(always)].join("\n\n");
}

async function prepareSetup(options: AgentOptions): Promise<AgentSetup> {
  const configPath = options.configPath === undefined ? DEFAULT_CONFIG_PATH : resolve(options.configPath);
  const loaded = await loadAgentConfig(configPath);
  checkSplitOptions({
    splitEnabled: loaded.split.enabled,
    runs: options.runs,
    maxDecisions: options.maxDecisions,
    continueRun: options.continueRun,
  });
  const config: AgentConfig = {
    ...loaded,
    profile: options.profile ?? loaded.profile,
    maxDecisions: options.maxDecisions ?? loaded.maxDecisions,
  };
  const prompts = await readPromptFiles(config.promptFiles, REPO_ROOT);
  const summaryPrompt = await readPromptFiles([config.summaryPromptFile], REPO_ROOT);
  const summaryMemoryPrompt = await readPromptFiles([config.summaryMemoryPromptFile], REPO_ROOT);
  const finalTurn =
    config.finalTurnPromptFile === null ? null : await readPromptFiles([config.finalTurnPromptFile], REPO_ROOT);
  // The direction agent's prompts are hashed here so the run record shows which texts it used (architecture.md 5.16).
  const directionPrompts = await readPromptFiles(config.direction.promptFiles, REPO_ROOT);
  const directionAuditPrompts = await readPromptFiles(config.direction.auditPromptFiles, REPO_ROOT);
  const directionSearchPrompt = await readPromptFiles([config.direction.searchPromptFile], REPO_ROOT);
  // The memory auditor runs only with memory on, and then it needs its system prompt.
  if (config.direction.enabled && config.memory.enabled && directionAuditPrompts.texts.length === 0) {
    throw new SetupError("direction.auditPromptFiles is empty, but the memory auditor of the direction agent needs its prompt");
  }

  let apiKey = "";
  if (options.stubModel === undefined) {
    apiKey = apiKeyOf(config);
    if (config.backend === "strata") {
      // A split run's history can grow by its grace before the summary, so the context must hold that too.
      const grace = config.split.enabled ? config.split.graceTokens : 0;
      console.log(await checkStrataStartup(config.summarizeAtTokens, globalThis.fetch, grace));
    }
  }
  // {maxTextChars} in a prompt file is the memory text limit, so the agent is told the real number; {emotions} is Max's list.
  const fillPlaceholders = (text: string): string => fillPromptPlaceholders(text, config.memory.maxTextChars);
  return {
    config,
    systemPrompt: buildSystemPrompt(prompts.texts.map(fillPlaceholders)),
    summaryPrompt: summaryPrompt.texts[0] ?? "",
    summaryMemoryPrompt: summaryMemoryPrompt.texts[0] ?? "",
    finalTurnPrompt: finalTurn?.texts[0] ?? null,
    directionPrompts: config.direction.enabled
      ? {
          system: buildSystemPrompt(directionPrompts.texts.map(fillPlaceholders)),
          audit: buildSystemPrompt(directionAuditPrompts.texts.map(fillPlaceholders)),
          search: fillPlaceholders(directionSearchPrompt.texts[0] ?? ""),
        }
      : null,
    promptHashes: [
      ...prompts.hashes,
      ...summaryPrompt.hashes,
      ...summaryMemoryPrompt.hashes,
      ...(finalTurn?.hashes ?? []),
      ...directionPrompts.hashes,
      ...directionAuditPrompts.hashes,
      ...directionSearchPrompt.hashes,
    ],
    apiKey,
    stubKind: options.stubModel,
    seed: options.stubModel === "random" ? (options.seed ?? randomSeed()) : undefined,
    runs: options.runs,
  };
}

// The API key of a run, from the variable the config names. A null apiKeyEnv means no key: the local Strata server takes
// none, and the key is "".
function apiKeyOf(config: AgentConfig): string {
  if (config.apiKeyEnv === null) {
    return "";
  }
  loadEnvFileIfPresent(join(REPO_ROOT, config.envFile));
  const key = process.env[config.apiKeyEnv];
  if (key === undefined || key === "") {
    throw new SetupError(
      `the environment variable ${config.apiKeyEnv} is not set; put your ${backendLabel(config.backend)} API key in it (the key is never written to disk)`,
    );
  }
  return key;
}

// The startup check of a Strata run (architecture.md section 5.18). Returns the line to log about the server. Throws a
// SetupError when nothing answers, or when summarizeAtTokens plus graceTokens (0 when split runs are off) is not below the
// server's context.
export async function checkStrataStartup(
  summarizeAtTokens: number,
  fetchFn: typeof fetch = globalThis.fetch,
  graceTokens = 0,
): Promise<string> {
  const origin = new URL(STRATA_BASE_URL).origin;
  let server: StrataServerInfo;
  try {
    server = await checkStrataServer({ timeoutMs: STRATA_CHECK_TIMEOUT_MS, fetchFn });
  } catch (error: unknown) {
    throw new SetupError(
      `nothing answers at ${origin}; start Strata (strata launch --preset "Qwen4-35B-A3B") and run again (${errorText(error)})`,
    );
  }
  const limit = summarizeAtTokens + graceTokens;
  if (server.contextTokens !== null && limit >= server.contextTokens) {
    const reached =
      graceTokens === 0
        ? `summarizeAtTokens is ${String(summarizeAtTokens)}`
        : `summarizeAtTokens ${String(summarizeAtTokens)} plus split.graceTokens ${String(graceTokens)} is ${String(limit)}`;
    const lower = graceTokens === 0 ? "summarizeAtTokens" : "summarizeAtTokens or split.graceTokens";
    throw new SetupError(
      `${reached}, which is not below the Strata server's context of ${String(server.contextTokens)} tokens; lower ${lower} in the config`,
    );
  }
  const models = server.modelIds.length === 0 ? "none listed" : server.modelIds.join(", ");
  const context = server.contextTokens === null ? "unknown" : `${String(server.contextTokens)} tokens`;
  return `strata at ${origin}: models ${models}, context ${context}`;
}

async function runOnce(
  setup: AgentSetup,
  logs: LogStore,
  memory: MemoryStore | null,
  env: EnvStore,
  choices: ChoiceHistory | null,
  continuation: Continuation | null,
  runIndex: number,
  signal: AbortSignal,
  hub: ViewerHub,
  voice: QwenWorker | null,
  onGame: (active: GameLaunch | undefined) => void,
): Promise<RunOutcome> {
  const startedAt = new Date();
  const seed = setup.seed === undefined ? undefined : setup.seed + runIndex - 1;
  const model = createRunModel(setup, seed);
  const config: AgentConfig = setup.stubKind === undefined ? setup.config : { ...setup.config, model: model.id };
  const artifacts = RunArtifacts.create({
    store: logs,
    outputRoot: AGENT_RUNS_DIR,
    now: startedAt,
    runIndex,
    model: config.model,
    ...(continuation === null ? {} : { continues: continuation.runId }),
  });
  console.log(
    `run ${String(runIndex)} of ${String(setup.runs)}: backend ${config.backend}, profile ${config.profile}${config.freshProfile ? " (fresh)" : ""}, ` +
      `model ${config.model}${seed === undefined ? "" : `, seed ${String(seed)}`}`,
  );
  console.log(`artifacts: ${artifacts.dir}`);
  const memoryCount = memory === null ? null : memory.count();
  const memoryTexts = memory === null ? [] : [memoryPromptText(memory)];
  const systemPrompt = buildSystemPrompt([setup.systemPrompt, ...memoryTexts, restoredEnvSection(env.list())]);

  // The decision frames take the latest game frame from the hub. Frames reach the viewer only when it is enabled.
  const sink = new RunViewer({
    hub,
    store: artifacts,
    saveDecisionFrames: config.viewer.enabled && config.viewer.saveDecisionFrames,
    latestFrame: () => hub.currentFrame(),
    log: (line: string) => {
      console.log(line);
    },
  });
  hub.beginRun(artifacts.dir);
  let spoken = 0;
  const voiceWorker = voice;
  const speech: AgentSpeech = {
    stream: (text, emotion) => {
      // Speech off is handled by the loop (it never calls this); voice is non-null exactly when enabled.
      spoken += 1;
      const name = `${String(spoken)}.wav`;
      const dir = join(artifacts.dir, "speech");
      void mkdir(dir, { recursive: true });
      return {
        name: spoken,
        audioPath: `/speech/${name}`,
        chunks: (async function* () {
          if (voiceWorker !== null) {
            yield* voiceWorker.speak(
              text,
              join(dir, name),
              config.speech.speaker,
              config.speech.language,
              EMOTION_STYLES[emotion as keyof typeof EMOTION_STYLES],
            );
          }
        })(),
      };
    },
  };
  sink.emit({
    type: "run_started",
    runDir: basename(artifacts.dir),
    model: config.model,
    reasoningEffort: config.reasoningEffort,
    summarizeAtTokens: config.summarizeAtTokens,
  });

  let game: GameLaunch;
  try {
    game = await launchGame({
      profile: config.profile,
      freshProfile: config.freshProfile,
      unlockAll: config.unlockAll,
      windowed: config.windowed,
      headless: false,
      timeScale: config.timeScale,
      dev: false,
    }, (openedAt) => logs.openGameLog(artifacts.id, openedAt));
  } catch (error: unknown) {
    const message = errorText(error);
    await artifacts.writeConfig(configRecord(runIndex, startedAt, config, seed, setup.promptHashes, memoryCount, null));
    const summary = bridgeFailure(message, startedAt);
    await artifacts.writeSummary(summaryRecord(runIndex, startedAt, config, seed, summary));
    finishViewer(sink, summary);
    await sink.flush();
    console.error(message);
    return "bridge_error";
  }
  onGame(game);
  const framesOn = config.viewer.enabled && config.viewer.fps > 0;
  const stopFrames = game.client.onEvent((event) => {
    forwardGameEvent(hub, event);
  });
  try {
    console.log(`game process ${String(game.child.pid)} started, log: ${game.logId}`);
    await artifacts.writeConfig(
      configRecord(runIndex, startedAt, config, seed, setup.promptHashes, memoryCount, {
        hello: game.hello,
        gitCommit: await readGitCommit(REPO_ROOT),
      }),
    );
    let summary: RunSummary;
    try {
      await game.client.configure({
        timeScale: config.timeScale,
        ...(config.animationSpeed === null ? {} : { animationSpeed: config.animationSpeed }),
      });
      if (framesOn) {
        await requestFrames(game, config.viewer.fps);
      }
      summary = await runAgentRun({
        bridge: game.client,
        model,
        config,
        systemPrompt,
        summaryPrompt: setup.summaryPrompt,
        summaryMemoryPrompt: setup.summaryMemoryPrompt,
        finalTurnPrompt: setup.finalTurnPrompt,
        directionPrompts: setup.directionPrompts,
        artifacts,
        signal,
        log: (line: string) => {
          console.log(line);
        },
        viewer: sink,
        memory: memory === null ? null : { store: memory, runId: artifacts.id },
        repl: { store: env, limits: replLimits(config.repl) },
        choices,
        runId: artifacts.id,
        deckCounts: () => logs.readDeckCounts(),
        onChoicePicks: (picks) => {
          logs.writeChoicePicks([artifacts.id], picks);
        },
        continuation,
        speech,
      });
    } catch (error: unknown) {
      if (!isBridgeFailure(error)) {
        throw error;
      }
      summary = bridgeFailure(errorText(error), startedAt);
    }
    await artifacts.writeSummary(summaryRecord(runIndex, startedAt, config, seed, summary));
    finishViewer(sink, summary);
    await sink.flush();
    console.log(`outcome: ${summary.outcome} (${summary.message})`);
    console.log(JSON.stringify(summary, null, 2));
    return summary.outcome;
  } finally {
    stopFrames();
    if (framesOn) {
      await requestFrames(game, 0);
    }
    onGame(undefined);
    await game.dispose();
    console.log("game closed");
  }
}

// Starts or stops the game's frame stream. A failure only costs the viewer its frames, never the run.
async function requestFrames(game: GameLaunch, fps: number): Promise<void> {
  try {
    await game.client.frames({ fps });
  } catch (error: unknown) {
    console.log(`viewer: game frames unavailable (${errorText(error)}); the run continues without them`);
  }
}

function finishViewer(sink: RunViewer, summary: RunSummary): void {
  const finished: ViewerEventBody = {
    type: "run_finished",
    outcome: summary.outcome,
    message: summary.message,
    decisions: summary.decisions,
    reAsks: summary.reAsks,
    rejections: summary.rejections,
    requests: summary.requests,
    summaries: summary.summaries,
    tokens: { ...summary.tokens },
    wallMs: summary.wallMs,
  };
  sink.emit(finished);
}

function createRunModel(setup: AgentSetup, seed: number | undefined): ChatModel {
  if (setup.stubKind !== undefined) {
    return new StubModel(setup.stubKind, seed ?? 0);
  }
  return createModel(setup.config, setup.apiKey);
}

function configRecord(
  runIndex: number,
  startedAt: Date,
  config: AgentConfig,
  seed: number | undefined,
  promptFiles: PromptFileHash[],
  memoryCount: number | null,
  bridge: { hello: unknown; gitCommit: string | null } | null,
): Record<string, unknown> {
  return {
    runIndex,
    startedAt: startedAt.toISOString(),
    seed: seed ?? null,
    config,
    // The memories in the store when the run started; null when memory is off.
    memoryCount,
    promptFiles,
    bridgeHello: bridge?.hello ?? null,
    gitCommit: bridge?.gitCommit ?? null,
  };
}

function summaryRecord(
  runIndex: number,
  startedAt: Date,
  config: AgentConfig,
  seed: number | undefined,
  summary: RunSummary,
): Record<string, unknown> {
  return {
    runIndex,
    startedAt: startedAt.toISOString(),
    endedAt: new Date().toISOString(),
    model: config.model,
    seed: seed ?? null,
    ...summary,
  };
}

function bridgeFailure(message: string, startedAt: Date): RunSummary {
  return {
    outcome: "bridge_error",
    message,
    decisions: 0,
    reAsks: 0,
    rejections: 0,
    requests: 0,
    summaries: 0,
    tokens: { prompt: 0, completion: 0, reasoning: 0, cached: 0 },
    costUsd: 0,
    wallMs: Date.now() - startedAt.getTime(),
    finalRun: null,
  };
}

function isBridgeFailure(error: unknown): boolean {
  return (
    error instanceof BridgeError || error instanceof BridgeConnectionError || error instanceof BridgeProtocolError
  );
}

function exitCodeOf(outcome: RunOutcome): number {
  switch (outcome) {
    case "won":
    case "lost":
    case "max_decisions":
    case "floor_complete":
    case "budget":
      return 0;
    case "agent_error":
    case "rejections":
    case "bridge_error":
    case "repl_idle":
      return 1;
    case "split":
      return 0;
    case "save_mismatch":
      return EXIT_USAGE;
    case "interrupted":
      return EXIT_INTERRUPTED;
  }
}

function randomSeed(): number {
  return Math.floor(Math.random() * 2 ** 32);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
