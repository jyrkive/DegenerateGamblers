// Shared fakes for the agent tests: a scripted chat model, a scripted bridge, an in-memory recorder and builders.
import { BridgeError } from "../bridge-client/index.js";
import type { ChatDelta, ChatModel, ChatRequest, ChatResult } from "../chat/types.js";
import type {
  ActResult,
  CardView,
  EncounterState,
  ErrorCode,
  LogEntry,
  Observation,
  RunState,
  SideState,
} from "../protocol/index.js";
import type { ViewerEventBody, ViewerSink } from "../viewer/events.js";
import {
  DEFAULT_REPL_CONFIG,
  DISABLED_DIRECTION_CONFIG,
  DISABLED_SPEECH_CONFIG,
  DISABLED_SPLIT_CONFIG,
  type AgentConfig,
  type DirectionConfig,
} from "./config.js";
import type { AgentBridge, RunRecorder, TurnRecord } from "./loop.js";
import { CHOOSE_ACTION } from "./replay-legacy.js";
import { RUN_CODE } from "./tool.js";

// A direction block with the agent switched on, for tests that exercise the director; testConfig keeps it off.
export const ENABLED_DIRECTION_CONFIG: DirectionConfig = { ...DISABLED_DIRECTION_CONFIG, enabled: true };

export function testConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    backend: "openrouter",
    model: "test/model",
    reasoningEffort: "high",
    maxOutputTokens: 1000,
    temperature: null,
    providerRouting: {},
    apiKeyEnv: "TEST_KEY_ENV",
    envFile: ".env",
    summarizeAtTokens: 262144,
    summaryMaxOutputTokens: 1000,
    summaryPromptFile: "prompts/summarize.md",
    summaryMemoryPromptFile: "prompts/summarize-memory.md",
    finalTurnPromptFile: "prompts/final-turn.md",
    stream: true,
    includeReasoningInHistory: false,
    maxInvalidRetries: 3,
    repetitionRetries: null,
    maxConsecutiveRejections: 5,
    maxDecisions: 100,
    stopAfterFloors: null,
    maxCostUsdPerRun: 5,
    pricing: {},
    requestTimeoutMs: 1000,
    httpRetries: 0,
    promptFiles: ["prompts/system.md"],
    profile: "agent-test",
    freshProfile: true,
    unlockAll: false,
    startingDeck: { mode: "model", priority: [], difficulty: null },
    timeScale: 1,
    animationSpeed: null,
    windowed: true,
    viewer: { enabled: false, port: 47800, fps: 0, saveDecisionFrames: false },
    memory: { enabled: false, database: ":memory:", maxTextChars: 2000 },
    repl: { ...DEFAULT_REPL_CONFIG, database: ":memory:" },
    speech: DISABLED_SPEECH_CONFIG,
    direction: DISABLED_DIRECTION_CONFIG,
    split: DISABLED_SPLIT_CONFIG,
    ...overrides,
  };
}

export function makeObservation(seq: number, actionIds: readonly string[], overrides: Partial<Observation> = {}): Observation {
  return {
    seq,
    settled: true,
    phase: "encounter",
    decision: {
      phase: "encounter",
      prompt: "Choose an action",
      actions: actionIds.map((id) => ({ id, label: `label ${id}` })),
    },
    run: null,
    encounter: null,
    dialogue: null,
    realtime: null,
    eventState: null,
    ...overrides,
  };
}

export function terminal(seq: number, phase: "run_won" | "run_lost"): Observation {
  return makeObservation(seq, [], { phase, decision: null });
}

// A card as the bridge sends it: the defaults are the ones a plain card shows (no foil, no text, no flags).
export function cardView(id: string, overrides: Partial<CardView> = {}): CardView {
  return {
    id,
    name: `card ${id}`,
    suit: "hearts",
    value: 5,
    x: 1,
    foil: false,
    text: "",
    flags: [],
    ...overrides,
  };
}

// One side of an encounter, with empty piles and the draw pile shown.
export function sideState(overrides: Partial<SideState> = {}): SideState {
  return {
    hp: 20,
    maxHp: 20,
    shield: 0,
    chips: 0,
    score: null,
    maxScore: 21,
    advantage: 0,
    hand: [],
    playPile: [],
    discardPile: [],
    drawPile: [],
    drawCount: 0,
    nextDraw: null,
    luckyCharms: [],
    relics: [],
    stood: false,
    busted: null,
    ...overrides,
  };
}

// An encounter with a named foe (room id "foe") and empty decks; the overrides replace any part of it.
export function encounterState(overrides: Partial<EncounterState> = {}): EncounterState {
  return {
    opponent: { name: "Foe", roomId: "foe", standsAt: null, deck: [] },
    player: sideState(),
    opponentSide: sideState(),
    playOrderReversed: false,
    ...overrides,
  };
}

// A run in progress on the given floor, with an empty deck and no relics or charms; the overrides replace any part.
export function runState(floor: string, encounterCount: number, overrides: Partial<RunState> = {}): RunState {
  return {
    seed: "seed",
    floor,
    encounterCount,
    hp: 30,
    maxHp: 30,
    chips: 0,
    deck: [],
    relics: [],
    luckyCharms: [],
    room: null,
    ...overrides,
  };
}

export function reply(
  content: string | null,
  costUsd: number | null = 0,
  promptTokens = 10,
  reasoning: string | null = null,
): ChatResult {
  return {
    content,
    reasoning,
    toolCalls: [],
    finishReason: "stop",
    usage: { promptTokens, completionTokens: 5, reasoningTokens: 2, cachedTokens: 0, costUsd },
    latencyMs: 1,
    provider: null,
    generationId: null,
    raw: null,
  };
}

// A tool-mode reply: one choose_action call carrying the given action id and, when given, the memory ops.
export function toolReply(
  actionId: string,
  options: { reasoning?: string | null; memory?: unknown; promptTokens?: number; costUsd?: number | null } = {},
): ChatResult {
  const args: Record<string, unknown> = { actionId };
  if (options.memory !== undefined) {
    args.memory = options.memory;
  }
  return {
    content: null,
    reasoning: options.reasoning ?? null,
    toolCalls: [{ id: "call-1", name: CHOOSE_ACTION, arguments: JSON.stringify(args) }],
    finishReason: "tool_calls",
    usage: {
      promptTokens: options.promptTokens ?? 10,
      completionTokens: 5,
      reasoningTokens: 2,
      cachedTokens: 0,
      costUsd: options.costUsd === undefined ? 0 : options.costUsd,
    },
    latencyMs: 1,
    provider: null,
    generationId: null,
    raw: null,
  };
}

// A reply with one call of the named tool, its arguments given as an object.
export function callReply(name: string, args: Record<string, unknown>): ChatResult {
  return {
    content: null,
    reasoning: null,
    toolCalls: [{ id: "call-1", name, arguments: JSON.stringify(args) }],
    finishReason: "tool_calls",
    usage: { promptTokens: 10, completionTokens: 5, reasoningTokens: 2, cachedTokens: 0, costUsd: 0 },
    latencyMs: 1,
    provider: null,
    generationId: null,
    raw: null,
  };
}

// A reply with one run_code call that carries the given code.
export function runCodeReply(code: string, id = "call-1"): ChatResult {
  return { ...callReply(RUN_CODE, { code }), toolCalls: [{ id, name: RUN_CODE, arguments: JSON.stringify({ code }) }] };
}

export function actOk(observation: Observation, log: LogEntry[] = []): ActResult {
  return { observation, log };
}

export function bridgeError(code: ErrorCode, message: string, details?: unknown): BridgeError {
  return new BridgeError(code, message, details);
}

// A reply whose text is streamed first. The deltas go to onDelta on a streamed request (as HTTP attempt 1), then the
// result resolves. On a plain request the deltas are not sent.
export interface StreamedReply {
  result: ChatResult;
  deltas: { reasoning?: string; content?: string }[];
}

export type ScriptedReply = ChatResult | Error | StreamedReply;

function isStreamedReply(item: ScriptedReply): item is StreamedReply {
  return "deltas" in item;
}

// Answers requests from a fixed list. Each request is copied, so later mutation of the conversation does not show.
export class ScriptedModel implements ChatModel {
  readonly id = "scripted";
  readonly requests: ChatRequest[] = [];
  private readonly replies: ScriptedReply[];

  constructor(replies: ScriptedReply[]) {
    this.replies = [...replies];
  }

  complete(req: ChatRequest, signal?: AbortSignal, onDelta?: (delta: ChatDelta) => void): Promise<ChatResult> {
    this.requests.push({ ...req, messages: req.messages.map((message) => ({ ...message })) });
    const next = this.replies.shift();
    if (next === undefined) {
      return Promise.reject(new Error("the scripted model has no reply left"));
    }
    if (next instanceof Error) {
      return Promise.reject(next);
    }
    if (!isStreamedReply(next)) {
      return Promise.resolve(next);
    }
    if (req.stream && onDelta !== undefined) {
      for (const delta of next.deltas) {
        onDelta({ httpAttempt: 1, reasoning: delta.reasoning ?? "", content: delta.content ?? "" });
      }
    }
    return Promise.resolve(next.result);
  }
}

export interface BridgeScript {
  waits: (Observation | Error)[];
  acts?: (ActResult | Error)[];
}

// Answers wait and act from fixed lists and records the calls.
export class FakeBridge implements AgentBridge {
  readonly acts: string[] = [];
  readonly waitTimeouts: (number | undefined)[] = [];
  observeCalls = 0;
  private readonly waits: (Observation | Error)[];
  private readonly actResults: (ActResult | Error)[];

  constructor(script: BridgeScript) {
    this.waits = [...script.waits];
    this.actResults = [...(script.acts ?? [])];
  }

  wait(timeoutMs?: number): Promise<Observation> {
    this.waitTimeouts.push(timeoutMs);
    const next = this.waits.shift();
    if (next === undefined) {
      return Promise.reject(new Error("the fake bridge has no wait result left"));
    }
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  }

  act(actionId: string): Promise<ActResult> {
    this.acts.push(actionId);
    const next = this.actResults.shift();
    if (next === undefined) {
      return Promise.reject(new Error("the fake bridge has no act result left"));
    }
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  }

  observe(): Promise<Observation> {
    this.observeCalls += 1;
    return Promise.resolve(makeObservation(0, []));
  }
}

export class MemoryRecorder implements RunRecorder {
  readonly turns: TurnRecord[] = [];
  readonly records: unknown[] = [];
  readonly debugDumps: unknown[] = [];

  appendTurn(record: TurnRecord): Promise<void> {
    this.turns.push(record);
    return Promise.resolve();
  }

  appendRecord(entry: unknown): Promise<void> {
    this.records.push(entry);
    return Promise.resolve();
  }

  writeDebug(data: unknown): Promise<void> {
    this.debugDumps.push(data);
    return Promise.resolve();
  }
}

// Keeps the viewer events in the order the loop emitted them.
export class RecordingSink implements ViewerSink {
  readonly events: ViewerEventBody[] = [];

  emit(event: ViewerEventBody): void {
    this.events.push(event);
  }
}
