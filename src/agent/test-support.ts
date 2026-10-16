// Shared fakes for the agent tests: a scripted chat model, a scripted bridge, an in-memory recorder and builders.
import { BridgeError } from "../bridge-client/index.js";
import type { ChatModel, ChatRequest, ChatResult } from "../openrouter/types.js";
import type { ActResult, ErrorCode, LogEntry, Observation } from "../protocol/index.js";
import type { ViewerEventBody, ViewerSink } from "../viewer/events.js";
import type { AgentConfig } from "./config.js";
import type { AgentBridge, RunRecorder, TurnRecord } from "./loop.js";

export function testConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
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
    structuredOutput: false,
    includeReasoningInHistory: false,
    maxInvalidRetries: 3,
    maxConsecutiveRejections: 5,
    maxDecisions: 100,
    maxCostUsdPerRun: 5,
    requestTimeoutMs: 1000,
    httpRetries: 0,
    promptFiles: ["prompts/system.md"],
    profile: "agent-test",
    freshProfile: true,
    timeScale: 1,
    animationSpeed: null,
    windowed: true,
    viewer: { enabled: false, port: 47800, fps: 0, saveDecisionFrames: false },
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

export function reply(
  content: string | null,
  costUsd: number | null = 0,
  promptTokens = 10,
  reasoning: string | null = null,
): ChatResult {
  return {
    content,
    reasoning,
    finishReason: "stop",
    usage: { promptTokens, completionTokens: 5, reasoningTokens: 2, cachedTokens: 0, costUsd },
    latencyMs: 1,
    provider: null,
    generationId: null,
    raw: null,
  };
}

export function actOk(observation: Observation, log: LogEntry[] = []): ActResult {
  return { observation, log };
}

export function bridgeError(code: ErrorCode, message: string, details?: unknown): BridgeError {
  return new BridgeError(code, message, details);
}

// Answers requests from a fixed list. Each request is copied, so later mutation of the conversation does not show.
export class ScriptedModel implements ChatModel {
  readonly id = "scripted";
  readonly requests: ChatRequest[] = [];
  private readonly replies: (ChatResult | Error)[];

  constructor(replies: (ChatResult | Error)[]) {
    this.replies = [...replies];
  }

  complete(req: ChatRequest): Promise<ChatResult> {
    this.requests.push({ ...req, messages: req.messages.map((message) => ({ ...message })) });
    const next = this.replies.shift();
    if (next === undefined) {
      return Promise.reject(new Error("the scripted model has no reply left"));
    }
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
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
  readonly debugDumps: unknown[] = [];

  appendTurn(record: TurnRecord): Promise<void> {
    this.turns.push(record);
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
