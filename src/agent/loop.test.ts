import { describe, expect, it } from "vitest";
import type { ChatMessage, ChatModel, ChatRequest, ChatResult, ToolCall } from "../chat/types.js";
import type { ActResult, HitOdds, Observation, RunState } from "../protocol/index.js";
import { estimatePromptTokens } from "../chat/tokens.js";
import type { AgentConfig } from "./config.js";
import { GIVE_DIRECTION, GIVE_MEMORY_AUDIT, READ_REASONING, SEARCH_MEMORIES } from "./direction.js";
import { SUMMARY_TOOL_NOTE, SUMMARY_TOOL_RETRY_NOTE } from "./prompt.js";
import { chooseActionTool, viewCardsTool } from "./tool.js";
import {
  MAX_SETUP_ACTIONS_IN_A_ROW,
  promptTokensOf,
  runAgentRun,
  STALL_WAIT_MS,
  type AgentMemory,
  type RunSummary,
} from "./loop.js";
import type { DirectionEvent, ViewerEventBody } from "../viewer/events.js";
import { MemoryStore } from "../memory/store.js";
import type { ChoiceHistory } from "../choices/history.js";
import type { ChoicePick } from "../logs/store.js";
import type { RoundRecord } from "./stats.js";
import {
  FakeBridge,
  MemoryRecorder,
  RecordingSink,
  ScriptedModel,
  type ScriptedReply,
  actOk,
  bridgeError,
  callReply,
  cardView,
  ENABLED_DIRECTION_CONFIG,
  encounterState,
  makeObservation,
  sideState,
  reply,
  runState,
  terminal,
  testConfig,
  toolReply,
} from "./test-support.js";

const SYSTEM = "SYSTEM PROMPT";
const SUMMARY_PROMPT = "SUMMARIZE NOW";
const SUMMARY_MEMORY_PROMPT = "WRITE MEMORY FIRST";
const DIRECTION_PROMPTS = { system: "DIRECTOR SYSTEM", audit: "AUDIT SYSTEM", search: "SEARCH SYSTEM" };
// Reasoning that repeats itself past the guard's first window, so a reply that streams it is discarded.
const LOOP_TEXT = "— hmm!!! ".repeat(400);

interface Script {
  waits: (Observation | Error)[];
  acts?: (ActResult | Error)[];
  replies: ScriptedReply[];
  config?: Partial<AgentConfig>;
  signal?: AbortSignal;
  // The final-turn prompt text. Off unless a test sets it, so the tests that end on a terminal phase need no final reply.
  finalTurn?: string | null;
  // The memory store and run id of the run. Off unless a test sets it.
  memory?: AgentMemory;
  // The choice history of the past runs. Off unless a test sets it.
  choices?: ChoiceHistory;
  // Called with the choices the run made. Off unless a test sets it.
  onChoicePicks?: (picks: ChoicePick[]) => void;
  // The id of the run, recorded with its choice picks.
  runId?: string;
  // The past deck counts and the random source for startingDeck mode weighted.
  deckCounts?: () => ReadonlyMap<string, number>;
  random?: () => number;
}

interface Outcome {
  summary: RunSummary;
  bridge: FakeBridge;
  model: ScriptedModel;
  recorder: MemoryRecorder;
  logs: string[];
  viewer: RecordingSink;
}

async function run(script: Script, model?: ChatModel): Promise<Outcome> {
  const bridge = new FakeBridge({ waits: script.waits, acts: script.acts ?? [] });
  const scripted = new ScriptedModel(script.replies);
  const recorder = new MemoryRecorder();
  const logs: string[] = [];
  const viewer = new RecordingSink();
  const config = testConfig({ maxDecisions: 100, ...script.config });
  const summary = await runAgentRun({
    viewer,
    bridge,
    model: model ?? scripted,
    config,
    systemPrompt: SYSTEM,
    summaryPrompt: SUMMARY_PROMPT,
    summaryMemoryPrompt: SUMMARY_MEMORY_PROMPT,
    finalTurnPrompt: script.finalTurn ?? null,
    directionPrompts: config.direction.enabled ? DIRECTION_PROMPTS : null,
    artifacts: recorder,
    memory: script.memory ?? null,
    choices: script.choices ?? null,
    runId: script.runId ?? "r1",
    ...(script.onChoicePicks === undefined ? {} : { onChoicePicks: script.onChoicePicks }),
    ...(script.deckCounts === undefined ? {} : { deckCounts: script.deckCounts }),
    ...(script.random === undefined ? {} : { random: script.random }),
    signal: script.signal ?? new AbortController().signal,
    log: (line: string) => {
      logs.push(line);
    },
  });
  return { summary, bridge, model: scripted, recorder, logs, viewer };
}

// The conversations of a run with the direction agent and memory on, told apart by their system prompt.
type Route = "move" | "director" | "audit" | "search";

function perRoute<T>(make: (route: Route) => T): Record<Route, T> {
  return { move: make("move"), director: make("director"), audit: make("audit"), search: make("search") };
}

function routeOf(request: ChatRequest): Route {
  const system = request.messages[0]?.content;
  if (system === DIRECTION_PROMPTS.system) {
    return "director";
  }
  if (system === DIRECTION_PROMPTS.audit) {
    return "audit";
  }
  return system === DIRECTION_PROMPTS.search ? "search" : "move";
}

// A model for the direction with memory on, where the director and the memory auditor run in parallel and their requests
// interleave: each request is answered from the queue of its own conversation. A route's replies can be delayed by a real
// timer, so everything not delayed settles first; that decides which of the two conversations ends first.
class RoutedModel implements ChatModel {
  readonly id = "routed";
  // Every request by route (copied, so later mutation of the conversation does not show), and the order they were sent in.
  readonly requests = perRoute<ChatRequest[]>(() => []);
  readonly sent: Route[] = [];
  // The most requests that were waiting for their reply at the same time.
  maxInFlight = 0;
  private inFlight = 0;
  private readonly queues: Record<Route, (ChatResult | Error)[]>;
  private readonly delays: Record<Route, number>;

  constructor(replies: Record<Route, (ChatResult | Error)[]>, delays: Partial<Record<Route, number>> = {}) {
    this.queues = perRoute((route) => [...replies[route]]);
    this.delays = perRoute((route) => delays[route] ?? 0);
  }

  async complete(request: ChatRequest): Promise<ChatResult> {
    const route = routeOf(request);
    this.requests[route].push({ ...request, messages: request.messages.map((message) => ({ ...message })) });
    this.sent.push(route);
    const next = this.queues[route].shift();
    this.inFlight += 1;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      const delay = this.delays[route];
      if (delay > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
      }
      if (next === undefined) {
        throw new Error(`the ${route} conversation has no reply left`);
      }
      if (next instanceof Error) {
        throw next;
      }
      return next;
    } finally {
      this.inFlight -= 1;
    }
  }
}

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(`no item at index ${String(index)}`);
  }
  return item;
}

function requestAt(model: ScriptedModel, index: number): ChatRequest {
  return at(model.requests, index);
}

function messagesAt(model: ScriptedModel, index: number): ChatMessage[] {
  return [...requestAt(model, index).messages];
}

// An observation on the given floor (run.floor), in the given phase.
function onFloor(seq: number, floor: string, actionIds: readonly string[], phase: Observation["phase"] = "encounter"): Observation {
  const state: RunState = {
    seed: "seed",
    floor,
    encounterCount: 1,
    hp: 10,
    maxHp: 10,
    chips: 0,
    deck: [],
    relics: [],
    luckyCharms: [],
    room: null,
  };
  return makeObservation(seq, actionIds, { phase, run: state });
}

describe("runAgentRun: moves", () => {
  it("plays moves until the run is lost", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a", "b"])],
      replies: [toolReply("a"), toolReply("a")],
      acts: [
        actOk(makeObservation(2, ["a"]), [{ kind: "dialogue", text: "one" }]),
        actOk(terminal(3, "run_lost")),
      ],
    });
    expect(out.summary.outcome).toBe("lost");
    expect(out.summary.decisions).toBe(2);
    expect(out.summary.requests).toBe(2);
    expect(out.bridge.acts).toEqual(["a", "a"]);
    expect(out.bridge.waitTimeouts).toEqual([undefined]);
  });

  it("keeps one growing history: each request extends the previous one exactly", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a", "b"])],
      replies: [toolReply("a"), toolReply("b"), toolReply("a")],
      acts: [
        actOk(makeObservation(2, ["a", "b"]), [{ kind: "dialogue", text: "one" }]),
        actOk(makeObservation(3, ["a", "b"]), [{ kind: "phase", from: "encounter", to: "run_won" }]),
        actOk(terminal(4, "run_won")),
      ],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.model.requests).toHaveLength(3);

    const first = messagesAt(out.model, 0);
    expect(first.map((message) => message.role)).toEqual(["system", "user"]);
    expect(first[0]).toEqual({ role: "system", content: SYSTEM });
    expect(first[1]?.content).toBe(
      `## Observation\n\`\`\`json\n${JSON.stringify(makeObservation(1, ["a", "b"]))}\n\`\`\`\n\n` +
        "Call choose_action exactly once with one of decision.actions[].id.",
    );

    const second = messagesAt(out.model, 1);
    expect(second.slice(0, first.length)).toEqual(first);
    expect(second.slice(first.length)).toEqual([
      { role: "assistant", content: "", toolCalls: [{ id: "call-1", name: "choose_action", arguments: '{"actionId":"a"}' }] },
      { role: "tool", content: "## Result\nAccepted: a (label a)\n- one", toolName: "choose_action", toolCallId: "call-1" },
      expect.anything(),
    ]);
    expect(at(second, 4).content).toContain("## Observation\n");

    const third = messagesAt(out.model, 2);
    expect(third.slice(0, second.length)).toEqual(second);
    expect(third.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "user",
      "assistant",
      "tool",
      "user",
    ]);
    expect(at(third, 6).content).toBe("## Result\nAccepted: b (label b)\n- phase encounter -> run_won");
    expect(at(third, 7).content).toContain("## Observation\n");
    expect(out.recorder.turns.map((turn) => turn.historyLength)).toEqual([2, 5, 8]);
  });

  it("reports a refused action in the next Result section and asks again on a fresh observation", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a", "b"]), makeObservation(2, ["a", "b"])],
      replies: [toolReply("a"), toolReply("b")],
      acts: [bridgeError("action_rejected", "refused", { errorText: "nope" }), actOk(terminal(3, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.summary.rejections).toBe(1);
    expect(out.bridge.waitTimeouts).toEqual([undefined, undefined]);
    const second = messagesAt(out.model, 1);
    expect(at(second, 3).content).toBe("## Result\nRefused (action_rejected): nope\n- (no messages)");
    expect(at(second, 4).content).toContain("## Observation\n");
    expect(out.recorder.turns[0]?.act).toEqual({ result: "action_rejected", error: "nope" });
  });

  it("records a refused action and stops after maxConsecutiveRejections in a row", async () => {
    const refusal = (): Error => bridgeError("illegal_action", "changed", { errorText: "changed" });
    const out = await run({
      config: { maxConsecutiveRejections: 2 },
      waits: [makeObservation(1, ["a"]), makeObservation(2, ["a"]), makeObservation(3, ["a"])],
      replies: [toolReply("a"), toolReply("a")],
      acts: [refusal(), refusal()],
    });
    expect(out.summary.outcome).toBe("rejections");
    expect(out.summary.rejections).toBe(2);
    expect(out.recorder.turns.map((turn) => turn.act.result)).toEqual(["illegal_action", "illegal_action"]);
  });

  it("stops at maxDecisions", async () => {
    const out = await run({
      config: { maxDecisions: 1 },
      waits: [makeObservation(1, ["a"])],
      replies: [toolReply("a")],
      acts: [actOk(makeObservation(2, ["a"]))],
    });
    expect(out.summary.outcome).toBe("max_decisions");
    expect(out.summary.decisions).toBe(1);
  });

  it("stops floor_complete at land_card_choice once the Tavern is the one floor allowed, before the model is asked", async () => {
    const out = await run({
      config: { stopAfterFloors: 1 },
      finalTurn: "FINAL TURN",
      waits: [onFloor(1, "tavern", ["a"])],
      replies: [toolReply("a")],
      acts: [actOk(onFloor(2, "tavern", ["a", "b"], "land_card_choice"))],
    });
    expect(out.summary.outcome).toBe("floor_complete");
    expect(out.summary.message).toBe("entered 1 floors: stopAfterFloors");
    expect(out.summary.decisions).toBe(1);
    expect(out.bridge.acts).toEqual(["a"]);
    expect(out.model.requests).toHaveLength(1);
    expect(out.recorder.turns).toHaveLength(1);
  });

  it("stops floor_complete as soon as a floor is entered past the limit, without a land_card_choice", async () => {
    const out = await run({
      config: { stopAfterFloors: 1 },
      waits: [onFloor(1, "tavern", ["a", "b"])],
      replies: [toolReply("a")],
      acts: [actOk(onFloor(2, "secret_passage", ["a"]))],
    });
    expect(out.summary.outcome).toBe("floor_complete");
    expect(out.summary.message).toBe("entered 1 floors: stopAfterFloors");
    expect(out.summary.decisions).toBe(1);
    expect(out.summary.finalRun?.floor).toBe("secret_passage");
    expect(out.bridge.acts).toEqual(["a"]);
    expect(out.model.requests).toHaveLength(1);
  });

  it("lets one more floor through when the limit is 2, and stops at the land_card_choice of that floor", async () => {
    const out = await run({
      config: { stopAfterFloors: 2 },
      waits: [onFloor(1, "tavern", ["a"], "land_card_choice")],
      replies: [toolReply("a"), toolReply("a")],
      acts: [actOk(onFloor(2, "lounge", ["a"])), actOk(onFloor(3, "lounge", ["a", "b"], "land_card_choice"))],
    });
    expect(out.summary.outcome).toBe("floor_complete");
    expect(out.summary.message).toBe("entered 2 floors: stopAfterFloors");
    expect(out.summary.decisions).toBe(2);
    expect(out.summary.finalRun?.floor).toBe("lounge");
    expect(out.bridge.acts).toEqual(["a", "a"]);
    expect(out.model.requests).toHaveLength(2);
  });

  it("stops once the second floor is entered past a limit of 2 without a land_card_choice", async () => {
    const out = await run({
      config: { stopAfterFloors: 2 },
      waits: [onFloor(1, "tavern", ["a"], "land_card_choice")],
      replies: [toolReply("a"), toolReply("a")],
      acts: [actOk(onFloor(2, "lounge", ["a"])), actOk(onFloor(3, "vip_area", ["a"]))],
    });
    expect(out.summary.outcome).toBe("floor_complete");
    expect(out.summary.message).toBe("entered 2 floors: stopAfterFloors");
    expect(out.summary.decisions).toBe(2);
    expect(out.bridge.acts).toEqual(["a", "a"]);
    expect(out.model.requests).toHaveLength(2);
  });

  it("does not stop at land_card_choice before any floor has been entered", async () => {
    const out = await run({
      config: { stopAfterFloors: 1 },
      waits: [makeObservation(1, ["a", "b"], { phase: "land_card_choice" })],
      replies: [toolReply("a"), toolReply("a")],
      acts: [actOk(onFloor(2, "tavern", ["a"])), actOk(terminal(3, "run_lost"))],
    });
    expect(out.summary.outcome).toBe("lost");
    expect(out.summary.decisions).toBe(2);
    expect(out.model.requests).toHaveLength(2);
  });

  it("does not count an observation with no run as entering a floor", async () => {
    const out = await run({
      config: { stopAfterFloors: 1 },
      waits: [onFloor(1, "tavern", ["a"])],
      replies: [toolReply("a"), toolReply("a")],
      acts: [actOk(makeObservation(2, ["a"])), actOk(terminal(3, "run_lost"))],
    });
    expect(out.summary.outcome).toBe("lost");
    expect(out.summary.decisions).toBe(2);
  });

  it("plays on through every floor and its land_card_choice when stopAfterFloors is null", async () => {
    const out = await run({
      waits: [onFloor(1, "tavern", ["a"])],
      replies: [toolReply("a"), toolReply("a"), toolReply("a")],
      acts: [
        actOk(onFloor(2, "tavern", ["a"], "land_card_choice")),
        actOk(onFloor(3, "lounge", ["a"])),
        actOk(terminal(4, "run_won")),
      ],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.bridge.acts).toEqual(["a", "a", "a"]);
    expect(out.model.requests).toHaveLength(3);
  });

  it("stops with budget when the summed cost reaches the limit, before acting", async () => {
    const out = await run({
      config: { maxCostUsdPerRun: 0.5 },
      waits: [makeObservation(1, ["a"])],
      replies: [toolReply("a", { costUsd: 0.6 })],
    });
    expect(out.summary.outcome).toBe("budget");
    expect(out.bridge.acts).toEqual([]);
    expect(out.recorder.turns[0]?.act).toEqual({ result: "not_attempted" });
  });

  it("warns once when the provider reports no cost and counts those requests as zero", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a"])],
      replies: [toolReply("a", { costUsd: null }), toolReply("a", { costUsd: null })],
      acts: [actOk(makeObservation(2, ["a"])), actOk(terminal(3, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.summary.costUsd).toBe(0);
    expect(out.logs.filter((line) => line.includes("no usage.cost"))).toHaveLength(1);
  });
});

describe("runAgentRun: invalid answers", () => {
  it("re-asks an invalid answer and keeps the bad answer and the re-ask in the history", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a", "b"])],
      replies: [reply("I choose a"), toolReply("zzz"), toolReply("a")],
      acts: [actOk(terminal(2, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.summary.reAsks).toBe(2);
    expect(out.recorder.turns.map((turn) => turn.attempt)).toEqual([1, 2, 3]);

    const second = messagesAt(out.model, 1);
    expect(second.slice(-2)).toEqual([
      { role: "assistant", content: "I choose a" },
      {
        role: "user",
        content:
          "Your answer was invalid: the answer contained no tool call. Valid ids: a, b. Call choose_action exactly once with one of them.",
      },
    ]);
    const third = messagesAt(out.model, 2);
    expect(third).toHaveLength(7);
    expect(at(third, 2)).toEqual({ role: "assistant", content: "I choose a" });
    expect(at(third, 4)).toEqual({
      role: "assistant",
      content: "",
      toolCalls: [{ id: "call-1", name: "choose_action", arguments: '{"actionId":"zzz"}' }],
    });
    expect(at(third, 5).content).toBe('Not executed: actionId "zzz" is not offered.');
    expect(third.at(-1)?.content).toContain('actionId "zzz" is not offered. Valid ids: a, b.');
    expect(out.recorder.turns[0]?.parseError).toBe("the answer contained no tool call.");
  });

  it("retries an empty answer with the identical request and adds nothing to the history", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a"])],
      replies: [reply(""), reply("  "), toolReply("a")],
      acts: [actOk(terminal(2, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.summary.reAsks).toBe(2);
    expect(out.summary.requests).toBe(3);
    expect(messagesAt(out.model, 1)).toEqual(messagesAt(out.model, 0));
    expect(messagesAt(out.model, 2)).toEqual(messagesAt(out.model, 0));
    expect(messagesAt(out.model, 2).some((message) => message.role === "assistant")).toBe(false);
    expect(out.recorder.turns.map((turn) => [turn.attempt, turn.parseError, turn.chosenActionId])).toEqual([
      [1, "the answer was empty.", null],
      [2, "the answer was empty.", null],
      [3, null, "a"],
    ]);
  });

  it("counts an empty answer and a bad answer against the same retry budget", async () => {
    const out = await run({
      config: { maxInvalidRetries: 1 },
      waits: [makeObservation(1, ["a"])],
      replies: [reply(""), reply("I choose a")],
    });
    expect(out.summary.outcome).toBe("agent_error");
    expect(out.summary.message).toBe("no valid answer after 2 requests: the answer contained no tool call.");
    expect(out.bridge.acts).toEqual([]);
  });

  it("stops with agent_error when empty answers run out", async () => {
    const out = await run({
      config: { maxInvalidRetries: 1 },
      waits: [makeObservation(1, ["a"])],
      replies: [reply(""), reply(null)],
    });
    expect(out.summary.outcome).toBe("agent_error");
    expect(out.summary.message).toBe("no valid answer after 2 requests: the answer was empty.");
    expect(out.summary.requests).toBe(2);
  });

  it("stops with agent_error when the re-asks run out and never picks an action", async () => {
    const out = await run({
      config: { maxInvalidRetries: 1 },
      waits: [makeObservation(1, ["a"])],
      replies: [reply("x"), reply("y")],
    });
    expect(out.summary.outcome).toBe("agent_error");
    expect(out.summary.requests).toBe(2);
    expect(out.bridge.acts).toEqual([]);
  });

  it("stops with agent_error when the model request fails", async () => {
    const out = await run({ waits: [makeObservation(1, ["a"])], replies: [new Error("boom")] });
    expect(out.summary.outcome).toBe("agent_error");
    expect(out.summary.message).toBe("model request failed: boom");
    expect(out.recorder.turns[0]?.modelError).toBe("model request failed: boom");
    expect(out.recorder.turns[0]).toMatchObject({ provider: null, generationId: null });
  });

  it("stops as interrupted when aborted during a model request", async () => {
    const controller = new AbortController();
    const model: ChatModel = {
      id: "aborting",
      complete: () => {
        controller.abort();
        return Promise.reject(new Error("aborted"));
      },
    };
    const out = await run({ waits: [makeObservation(1, ["a"])], replies: [], signal: controller.signal }, model);
    expect(out.summary.outcome).toBe("interrupted");
  });

  it("stops as interrupted when aborted before the first request", async () => {
    const controller = new AbortController();
    controller.abort();
    const out = await run({ waits: [makeObservation(1, ["a"])], replies: [], signal: controller.signal });
    expect(out.summary.outcome).toBe("interrupted");
    expect(out.model.requests).toHaveLength(0);
  });
});

describe("runAgentRun: provenance", () => {
  it("records the serving provider and generation id of each answered turn", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a"])],
      replies: [
        { ...toolReply("a"), provider: "Io Net", generationId: "gen-1" },
        { ...toolReply("a"), provider: null, generationId: null },
      ],
      acts: [actOk(makeObservation(2, ["a"])), actOk(terminal(3, "run_won"))],
    });
    expect(out.recorder.turns.map((turn) => [turn.provider, turn.generationId])).toEqual([
      ["Io Net", "gen-1"],
      [null, null],
    ]);
  });

  it("records the provider of an empty answer that is retried", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a"])],
      replies: [{ ...reply(""), provider: "Io Net", generationId: "gen-0" }, toolReply("a")],
      acts: [actOk(terminal(2, "run_won"))],
    });
    expect(out.recorder.turns[0]).toMatchObject({ provider: "Io Net", generationId: "gen-0", chosenActionId: null });
  });
});

describe("runAgentRun: bridge stalls and failures", () => {
  it("waits again after a timed-out act and carries on", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a"]), terminal(2, "run_won")],
      replies: [toolReply("a")],
      acts: [bridgeError("timeout", "slow")],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.bridge.waitTimeouts).toEqual([undefined, STALL_WAIT_MS]);
    expect(out.recorder.turns[0]?.act).toEqual({ result: "timeout", error: "bridge error timeout: slow" });
  });

  it("gives up after the stall waits with bridge_error and a debug dump", async () => {
    const timeout = (): Error => bridgeError("timeout", "slow");
    const out = await run({
      waits: [makeObservation(1, ["a"]), timeout(), timeout(), timeout()],
      replies: [toolReply("a")],
      acts: [timeout()],
    });
    expect(out.summary.outcome).toBe("bridge_error");
    expect(out.bridge.waitTimeouts).toEqual([undefined, STALL_WAIT_MS, STALL_WAIT_MS, STALL_WAIT_MS]);
    expect(out.bridge.observeCalls).toBe(1);
    expect(out.recorder.debugDumps).toHaveLength(1);
  });

  it("stops with bridge_error and a debug dump on phase unknown", async () => {
    const out = await run({ waits: [makeObservation(1, [], { phase: "unknown", decision: null })], replies: [] });
    expect(out.summary.outcome).toBe("bridge_error");
    expect(out.recorder.debugDumps).toHaveLength(1);
  });

  it("stops with bridge_error and no dump when an act fails outright", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a"])],
      replies: [toolReply("a")],
      acts: [new Error("socket gone")],
    });
    expect(out.summary.outcome).toBe("bridge_error");
    expect(out.summary.message).toBe("socket gone");
    expect(out.recorder.debugDumps).toHaveLength(0);
  });
});

describe("runAgentRun: reasoning in the history", () => {
  it.each([true, false])("includes the reasoning only when includeReasoningInHistory is %s", async (include) => {
    const out = await run({
      config: { includeReasoningInHistory: include },
      waits: [makeObservation(1, ["a"])],
      replies: [toolReply("a", { reasoning: "THINK" }), toolReply("a")],
      acts: [actOk(makeObservation(2, ["a"])), actOk(terminal(3, "run_won"))],
    });
    const call = [{ id: "call-1", name: "choose_action", arguments: '{"actionId":"a"}' }];
    const assistant = at(messagesAt(out.model, 1), 2);
    if (include) {
      expect(assistant).toEqual({ role: "assistant", content: "", toolCalls: call, reasoning: "THINK" });
    } else {
      expect(assistant).not.toHaveProperty("reasoning");
    }
  });
});

describe("runAgentRun: summaries", () => {
  it("summarizes once prompt tokens reach the threshold and then replaces the history", async () => {
    const out = await run({
      config: { summarizeAtTokens: 100, summaryMaxOutputTokens: 777 },
      waits: [makeObservation(1, ["a", "b"])],
      replies: [toolReply("a", { promptTokens: 150 }), reply("A SUMMARY", 0, 9000), toolReply("a")],
      acts: [actOk(makeObservation(2, ["a", "b"])), actOk(terminal(3, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.summary.summaries).toBe(1);
    expect(out.recorder.turns.map((turn) => turn.kind)).toEqual(["move", "summary", "move"]);

    const first = messagesAt(out.model, 0);
    const summaryRequest = requestAt(out.model, 1);
    expect(summaryRequest.maxOutputTokens).toBe(777);
    expect(summaryRequest.messages.at(-1)).toEqual({ role: "user", content: `${SUMMARY_PROMPT}\n\n${SUMMARY_TOOL_NOTE}` });
    expect(summaryRequest.messages.slice(0, -1)).toEqual([
      ...first,
      { role: "assistant", content: "", toolCalls: [{ id: "call-1", name: "choose_action", arguments: '{"actionId":"a"}' }] },
      { role: "tool", content: "## Result\nAccepted: a (label a)\n- (no messages)", toolName: "choose_action", toolCallId: "call-1" },
    ]);
    expect(out.recorder.turns[1]?.historyLength).toBe(5);
    expect(out.recorder.turns[1]?.content).toBe("A SUMMARY");

    const afterSummary = messagesAt(out.model, 2);
    expect(afterSummary).toHaveLength(2);
    expect(afterSummary[0]).toEqual({ role: "system", content: SYSTEM });
    expect(afterSummary[1]?.role).toBe("user");
    expect(afterSummary[1]?.content).toContain(
      "## Summary of the run so far\n\nA SUMMARY\n\n## Result\nAccepted: a (label a)\n- (no messages)\n\n## Observation\n",
    );
    expect(afterSummary[1]?.content).toContain(JSON.stringify(makeObservation(2, ["a", "b"])));
  });

  it("retries an empty summary and continues once it is not empty", async () => {
    const out = await run({
      config: { summarizeAtTokens: 100, maxInvalidRetries: 1 },
      waits: [makeObservation(1, ["a"])],
      replies: [toolReply("a", { promptTokens: 150 }), reply(""), reply("A SUMMARY"), toolReply("a")],
      acts: [actOk(makeObservation(2, ["a"])), actOk(terminal(3, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.summary.summaries).toBe(1);
    const summaryTurns = out.recorder.turns.filter((turn) => turn.kind === "summary");
    expect(summaryTurns.map((turn) => turn.parseError)).toEqual(["the summary was empty.", null]);
    // The empty attempt and its retry send the same history.
    expect(messagesAt(out.model, 2)).toEqual(messagesAt(out.model, 1));
  });

  it("stops with agent_error when the summaries stay empty", async () => {
    const out = await run({
      config: { summarizeAtTokens: 100, maxInvalidRetries: 1 },
      waits: [makeObservation(1, ["a"])],
      replies: [toolReply("a", { promptTokens: 150 }), reply(""), reply("   ")],
      acts: [actOk(makeObservation(2, ["a"]))],
    });
    expect(out.summary.outcome).toBe("agent_error");
    expect(out.summary.message).toBe("no summary after 2 requests: the summary was empty.");
    expect(out.summary.summaries).toBe(0);
    expect(out.bridge.acts).toEqual(["a"]);
  });

  it("estimates prompt tokens from the history when the provider reports none", async () => {
    const out = await run({
      config: { summarizeAtTokens: 1 },
      waits: [makeObservation(1, ["a"])],
      replies: [toolReply("a", { promptTokens: 0 }), reply("A SUMMARY", 0, 0), toolReply("a", { promptTokens: 0 })],
      acts: [actOk(makeObservation(2, ["a"])), actOk(terminal(3, "run_won"))],
    });
    expect(out.recorder.turns.map((turn) => turn.kind)).toEqual(["move", "summary", "move"]);
    expect(out.summary.summaries).toBe(1);
  });

  it("does not summarize below the threshold", async () => {
    const out = await run({
      config: { summarizeAtTokens: 100 },
      waits: [makeObservation(1, ["a"])],
      replies: [toolReply("a", { promptTokens: 99 }), toolReply("a", { promptTokens: 99 })],
      acts: [actOk(makeObservation(2, ["a"])), actOk(terminal(3, "run_won"))],
    });
    expect(out.recorder.turns.map((turn) => turn.kind)).toEqual(["move", "move"]);
    expect(out.summary.summaries).toBe(0);
  });
});

describe("runAgentRun: direction", () => {
  const enabled: Partial<AgentConfig> = { direction: ENABLED_DIRECTION_CONFIG, summarizeAtTokens: 800 };

  function directionEvents(out: Outcome): DirectionEvent[] {
    return out.viewer.events.filter((event): event is DirectionEvent => event.type === "direction");
  }

  it("asks the director once a reply's prompt tokens reach a threshold, and shows its direction in the next move", async () => {
    const out = await run({
      config: enabled,
      waits: [makeObservation(1, ["a", "b"])],
      replies: [toolReply("a", { promptTokens: 320 }), callReply(GIVE_DIRECTION, { direction: "Play safer." }), toolReply("a")],
      acts: [actOk(makeObservation(2, ["a", "b"])), actOk(terminal(3, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.recorder.turns.map((turn) => turn.kind)).toEqual(["move", "direction", "move"]);
    expect(requestAt(out.model, 1).tools.map((tool) => tool.name)).toEqual([READ_REASONING, GIVE_DIRECTION]);
    expect(String(messagesAt(out.model, 1).at(-1)?.content)).toContain("### Card effect rates");
    expect(String(messagesAt(out.model, 2).at(-1)?.content)).toContain("## Direction\nPlay safer.");
    expect(directionEvents(out)).toEqual([{ type: "direction", seq: 1, text: "Play safer." }]);
    // With memory off there is no memory audit to wait for.
    expect(out.viewer.events.some((event) => event.type === "direction_waiting")).toBe(false);
  });

  it("lets the director read the reasoning of an accepted decision, with read_reasoning", async () => {
    const out = await run({
      config: enabled,
      waits: [makeObservation(1, ["a", "b"])],
      replies: [
        toolReply("a", { promptTokens: 320, reasoning: "The foresight shows a 21 next." }),
        callReply(READ_REASONING, { seqs: [1] }),
        callReply(GIVE_DIRECTION, { direction: "Go." }),
        toolReply("a"),
      ],
      acts: [actOk(makeObservation(2, ["a", "b"])), actOk(terminal(3, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(String(messagesAt(out.model, 2).at(-1)?.content)).toBe("### #1\n\nReasoning:\nThe foresight shows a 21 next.");
  });

  it("answers read_reasoning for a decision whose reply had no reasoning or answer text with no reasoning recorded", async () => {
    const out = await run({
      config: enabled,
      waits: [makeObservation(1, ["a", "b"])],
      replies: [
        toolReply("a", { promptTokens: 320 }),
        callReply(READ_REASONING, { seqs: [1] }),
        callReply(GIVE_DIRECTION, { direction: "Go." }),
        toolReply("a"),
      ],
      acts: [actOk(makeObservation(2, ["a", "b"])), actOk(terminal(3, "run_won"))],
    });
    expect(String(messagesAt(out.model, 2).at(-1)?.content)).toBe("No reasoning recorded for: #1.");
  });

  it("discards a director reply that repeats itself, records it as a turn of its own, and asks the director again", async () => {
    const looping = {
      result: { ...callReply(GIVE_DIRECTION, { direction: "Loop." }), reasoning: LOOP_TEXT },
      deltas: [{ reasoning: LOOP_TEXT }],
    };
    const out = await run({
      config: { ...enabled, repetitionRetries: 1 },
      waits: [makeObservation(1, ["a", "b"])],
      replies: [toolReply("a", { promptTokens: 320 }), looping, callReply(GIVE_DIRECTION, { direction: "Play safer." }), toolReply("a")],
      acts: [actOk(makeObservation(2, ["a", "b"])), actOk(terminal(3, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.recorder.turns.map((turn) => turn.kind)).toEqual(["move", "direction", "direction", "move"]);
    expect(out.recorder.turns.map((turn) => turn.repetition !== undefined)).toEqual([false, true, false, false]);
    // The discarded request appended nothing: the answered request, the same send, records what was appended.
    expect(out.recorder.turns[1]?.appended).toEqual([]);
    expect(out.recorder.turns[2]?.appended).toHaveLength(2);
    expect(requestAt(out.model, 2)).toEqual(requestAt(out.model, 1));
    expect(directionEvents(out)).toEqual([{ type: "direction", seq: 1, text: "Play safer." }]);
  });

  it("asks again at each threshold the prompt tokens reach, and each direction joins the move after it", async () => {
    const out = await run({
      config: enabled,
      waits: [makeObservation(1, ["a", "b"])],
      replies: [
        toolReply("a", { promptTokens: 320 }),
        callReply(GIVE_DIRECTION, { direction: "First." }),
        toolReply("a", { promptTokens: 520 }),
        callReply(GIVE_DIRECTION, { direction: "Second." }),
        toolReply("a", { promptTokens: 720 }),
        callReply(GIVE_DIRECTION, { direction: "Third." }),
        toolReply("b"),
      ],
      acts: [
        actOk(makeObservation(2, ["a", "b"])),
        actOk(makeObservation(3, ["a", "b"])),
        actOk(makeObservation(4, ["a", "b"])),
        actOk(terminal(5, "run_won")),
      ],
    });
    expect(out.bridge.acts).toEqual(["a", "a", "a", "b"]);
    expect(out.recorder.turns.map((turn) => turn.kind)).toEqual([
      "move",
      "direction",
      "move",
      "direction",
      "move",
      "direction",
      "move",
    ]);
    expect(String(messagesAt(out.model, 2).at(-1)?.content)).toContain("## Direction\nFirst.");
    expect(String(messagesAt(out.model, 4).at(-1)?.content)).toContain("## Direction\nSecond.");
    expect(String(messagesAt(out.model, 6).at(-1)?.content)).toContain("## Direction\nThird.");
    expect(directionEvents(out).map((event) => event.seq)).toEqual([1, 2, 3]);
  });

  it("asks once when one reply crosses several thresholds", async () => {
    const out = await run({
      config: enabled,
      waits: [makeObservation(1, ["a", "b"])],
      replies: [toolReply("a", { promptTokens: 520 }), callReply(GIVE_DIRECTION, { direction: "One." }), toolReply("b")],
      acts: [actOk(makeObservation(2, ["a", "b"])), actOk(terminal(3, "run_won"))],
    });
    expect(out.recorder.turns.map((turn) => turn.kind)).toEqual(["move", "direction", "move"]);
    expect(directionEvents(out)).toHaveLength(1);
  });

  it("summarizes first, when a reply reaches the summary threshold, and asks no director for that move", async () => {
    const out = await run({
      config: enabled,
      waits: [makeObservation(1, ["a", "b"])],
      replies: [toolReply("a", { promptTokens: 900 }), reply("A SUMMARY"), toolReply("b")],
      acts: [actOk(makeObservation(2, ["a", "b"])), actOk(terminal(3, "run_won"))],
    });
    expect(out.recorder.turns.map((turn) => turn.kind)).toEqual(["move", "summary", "move"]);
    expect(directionEvents(out)).toEqual([]);
    expect(String(messagesAt(out.model, 2)[1]?.content)).not.toContain("## Direction");
  });

  it("repeats the latest direction in the summary reset, and asks again after the reset", async () => {
    const out = await run({
      config: enabled,
      waits: [makeObservation(1, ["a", "b"])],
      replies: [
        toolReply("a", { promptTokens: 320 }),
        callReply(GIVE_DIRECTION, { direction: "d1" }),
        toolReply("a", { promptTokens: 900 }),
        reply("A SUMMARY"),
        toolReply("a", { promptTokens: 320 }),
        callReply(GIVE_DIRECTION, { direction: "d2" }),
        toolReply("b"),
      ],
      acts: [
        actOk(makeObservation(2, ["a", "b"])),
        actOk(makeObservation(3, ["a", "b"])),
        actOk(makeObservation(4, ["a", "b"])),
        actOk(terminal(5, "run_won")),
      ],
    });
    expect(out.summary.summaries).toBe(1);
    expect(out.recorder.turns.map((turn) => turn.kind)).toEqual([
      "move",
      "direction",
      "move",
      "summary",
      "move",
      "direction",
      "move",
    ]);
    expect(messagesAt(out.model, 4)).toHaveLength(2);
    expect(String(messagesAt(out.model, 4)[1]?.content)).toContain("## Direction\nd1");
    expect(String(messagesAt(out.model, 6).at(-1)?.content)).toContain("## Direction\nd2");
    expect(directionEvents(out).map((event) => event.text)).toEqual(["d1", "d2"]);
  });

  it("records the hit odds' bust chance in the round record, and keeps the odds out of the model's view", async () => {
    const hitOdds: HitOdds = { score: 12, maxScore: 21, shrouded: false, drawCount: 37, bustCount: 13, next: null };
    const out = await run({
      config: enabled,
      waits: [
        makeObservation(1, ["hit", "stand"], {
          run: runState("upward", 1),
          encounter: encounterState({
            player: sideState({ hp: 20, maxHp: 20, score: 12, maxScore: 21 }),
            opponentSide: sideState({ hp: 20, maxHp: 20 }),
          }),
        }),
      ],
      replies: [toolReply("hit")],
      acts: [
        {
          observation: terminal(2, "run_won"),
          log: [
            {
              kind: "game",
              event: "round",
              text: "round",
              data: {
                winner: "you",
                damage: 4,
                blackjack: false,
                spades: 0,
                diamonds: 0,
                hearts: 0,
                everything: 0,
                additional: 0,
                multiplier: 1,
                youScore: 19,
                foeScore: 14,
                youBusted: false,
                foeBusted: false,
              },
            },
          ],
          odds: hitOdds,
        },
      ],
    });
    expect(out.summary.outcome).toBe("won");
    const rounds = out.recorder.records as RoundRecord[];
    expect(rounds).toHaveLength(1);
    expect(rounds[0]?.hits[0]?.bustChance).toBeCloseTo(13 / 37, 10);
    expect(rounds[0]?.decisions).toEqual([1]);
    expect(JSON.stringify([out.model.requests, out.recorder.turns, out.viewer.events])).not.toContain("bustCount");
  });

  describe("with memory on, the director and the memory auditor run in parallel", () => {
    interface Directed {
      waits: (Observation | Error)[];
      acts: (ActResult | Error)[];
      // The player's replies (its moves and its summaries), the director's, the memory auditor's, and the memory searches'.
      moves: ChatResult[];
      director: (ChatResult | Error)[];
      audit: (ChatResult | Error)[];
      search?: ChatResult[];
      store?: MemoryStore;
      config?: Partial<AgentConfig>;
      delays?: Partial<Record<Route, number>>;
    }

    async function directed(script: Directed): Promise<Outcome & { routed: RoutedModel }> {
      const routed = new RoutedModel(
        { move: script.moves, director: script.director, audit: script.audit, search: script.search ?? [] },
        script.delays ?? {},
      );
      const out = await run(
        {
          config: { ...enabled, ...script.config },
          memory: { store: script.store ?? MemoryStore.open(":memory:", { maxTextChars: 2000 }), runId: "run-test" },
          waits: script.waits,
          acts: script.acts,
          replies: [],
        },
        routed,
      );
      return { ...out, routed };
    }

    // A first move that crosses the first threshold, then a second: the direction is asked before the second, at decision #2.
    function oneDirection(): Pick<Directed, "waits" | "acts" | "moves"> {
      return {
        waits: [makeObservation(1, ["a", "b"])],
        moves: [toolReply("a", { promptTokens: 320 }), toolReply("a")],
        acts: [actOk(makeObservation(2, ["a", "b"])), actOk(terminal(3, "run_won"))],
      };
    }

    function directorSays(text: string): ChatResult {
      return callReply(GIVE_DIRECTION, { direction: text });
    }

    function auditSays(items: string[]): ChatResult {
      return callReply(GIVE_MEMORY_AUDIT, { items });
    }

    function eventTypes(out: Outcome): string[] {
      return out.viewer.events.map((event) => event.type);
    }

    function lastMessage(request: ChatRequest): string {
      return String(request.messages.at(-1)?.content);
    }

    // The user message that opens the memory auditor's conversation of the nth direction.
    function auditOf(out: { routed: RoutedModel }, index: number): string {
      return at(at(out.routed.requests.audit, index).messages, 1).content;
    }

    // The user message that opens the director's conversation of the nth direction.
    function directorOf(out: { routed: RoutedModel }, index: number): string {
      return at(at(out.routed.requests.director, index).messages, 1).content;
    }

    function floorStore(): MemoryStore {
      const store = MemoryStore.open(":memory:", { maxTextChars: 2000 });
      store.apply(
        { op: "save", path: "floor", title: "Floor", text: "Text of floor", conditions: [{ kind: "floor_offered", id: "tavern" }] },
        { runId: null, model: null },
      );
      return store;
    }

    function tavern(seq: number): Observation {
      return makeObservation(seq, ["a"], {
        decision: {
          phase: "encounter",
          prompt: "Choose an action",
          actions: [{ id: "a", label: "label a" }],
          offers: [{ kind: "floor", id: "tavern", name: "Tavern" }],
        },
      });
    }

    it("gives the director's text with the audit's items at its end, and stores the auditor's turns as direction_review", async () => {
      const out = await directed({
        ...oneDirection(),
        director: [directorSays("Play safer.")],
        audit: [auditSays(["Delete note x."])],
      });
      expect(out.summary.outcome).toBe("won");
      const kinds = out.recorder.turns.map((turn) => turn.kind);
      expect(kinds).toHaveLength(4);
      expect(kinds[0]).toBe("move");
      expect(kinds.slice(1, 3)).toEqual(expect.arrayContaining(["direction", "direction_review"]));
      expect(kinds[3]).toBe("move");
      expect(at(out.routed.requests.audit, 0).messages[0]?.content).toBe("AUDIT SYSTEM");
      const merged = "Play safer.\n\n- Delete note x.";
      expect(lastMessage(at(out.routed.requests.move, 1))).toContain(`## Direction\n${merged}`);
      expect(directionEvents(out)).toEqual([{ type: "direction", seq: 1, text: merged }]);
      expect(out.viewer.events.some((event) => event.type === "notice")).toBe(false);
    });

    it("runs the two conversations at the same time: the auditor's request goes out before the director's reply is in", async () => {
      const out = await directed({
        ...oneDirection(),
        director: [directorSays("Play safer.")],
        audit: [auditSays([])],
        delays: { director: 5, audit: 5 },
      });
      expect(out.routed.sent).toEqual(["move", "audit", "director", "move"]);
      expect(out.routed.maxInFlight).toBe(2);
    });

    it("tells the viewer the direction waits for the memory audit when the director ends first", async () => {
      const out = await directed({
        ...oneDirection(),
        director: [directorSays("Play safer.")],
        audit: [auditSays(["Delete note x."])],
        delays: { audit: 5 },
      });
      const types = eventTypes(out);
      expect(out.viewer.events.filter((event) => event.type === "direction_waiting")).toEqual([
        { type: "direction_waiting", seq: 2 },
      ]);
      expect(types.indexOf("direction_waiting")).toBeLessThan(types.indexOf("direction"));
      expect(directionEvents(out).map((event) => event.text)).toEqual(["Play safer.\n\n- Delete note x."]);
    });

    it("says nothing about waiting when the memory audit ends first", async () => {
      const out = await directed({
        ...oneDirection(),
        director: [directorSays("Play safer.")],
        audit: [auditSays([])],
        delays: { director: 5 },
      });
      expect(eventTypes(out)).not.toContain("direction_waiting");
      expect(directionEvents(out).map((event) => event.text)).toEqual(["Play safer."]);
    });

    it("gives the auditor the game log of the accepted moves since the last direction, and clears it after each direction", async () => {
      const out = await directed({
        waits: [makeObservation(1, ["a", "b"]), makeObservation(3, ["a", "b"])],
        moves: [
          toolReply("a"),
          toolReply("b"),
          toolReply("a", { promptTokens: 320 }),
          toolReply("a", { promptTokens: 520 }),
          toolReply("a"),
        ],
        acts: [
          actOk(makeObservation(2, ["a", "b"]), [{ kind: "dialogue", text: "first" }]),
          bridgeError("action_rejected", "refused", { errorText: "nope" }),
          actOk(makeObservation(4, ["a", "b"]), [{ kind: "dialogue", text: "third" }]),
          actOk(makeObservation(5, ["a", "b"]), [{ kind: "dialogue", text: "fourth" }]),
          actOk(terminal(6, "run_won")),
        ],
        director: [directorSays("One."), directorSays("Two.")],
        audit: [auditSays([]), auditSays([])],
      });
      expect(out.summary.outcome).toBe("won");
      expect(out.routed.requests.audit).toHaveLength(2);
      // The first audit reads the accepted moves #1 and #3; the refused #2 is left out.
      const first = auditOf(out, 0);
      expect(first).toContain("## Game log since the last direction");
      expect(first).toContain("#1 encounter: label a\n- first");
      expect(first).toContain("#3 encounter: label a\n- third");
      expect(first).not.toContain("label b");
      expect(first).not.toContain("fourth");
      // The log was cleared when the first direction was given: the second audit reads move #4 only.
      const second = auditOf(out, 1);
      expect(second).toContain("#4 encounter: label a\n- fourth");
      expect(second).not.toContain("first");
      expect(second).not.toContain("third");
      expect(second).not.toContain("earlier move");
    });

    it("trims the game log to auditLogChars from the front and counts the moves dropped", async () => {
      const out = await directed({
        waits: [makeObservation(1, ["a"])],
        moves: [toolReply("a"), toolReply("a"), toolReply("a"), toolReply("a", { promptTokens: 320 }), toolReply("a")],
        acts: [
          actOk(makeObservation(2, ["a"]), [{ kind: "dialogue", text: "m1" }]),
          actOk(makeObservation(3, ["a"]), [{ kind: "dialogue", text: "m2" }]),
          actOk(makeObservation(4, ["a"]), [{ kind: "dialogue", text: "m3" }]),
          actOk(makeObservation(5, ["a"]), [{ kind: "dialogue", text: "m4" }]),
          actOk(terminal(6, "run_won")),
        ],
        director: [directorSays("One.")],
        audit: [auditSays([])],
        // A move renders as 26 characters; two joined by a blank line are 54, three are 82.
        config: { direction: { ...ENABLED_DIRECTION_CONFIG, auditLogChars: 60 } },
      });
      expect(out.summary.outcome).toBe("won");
      const message = auditOf(out, 0);
      expect(message).toContain("(2 earlier moves left out for length)");
      expect(message).toContain("#3 encounter: label a\n- m3\n\n#4 encounter: label a\n- m4");
      expect(message).not.toContain("- m1");
      expect(message).not.toContain("- m2");
    });

    // A reward screen with two actions: a Spade of 5's offered for the pick, or a skip.
    function rewardOf(seq: number): Observation {
      return makeObservation(seq, ["take", "skip"], {
        phase: "reward",
        decision: {
          phase: "reward",
          prompt: "Choose a reward.",
          actions: [
            { id: "take", label: "Take Spade of 5's" },
            { id: "skip", label: "Skip the rewards" },
          ],
          options: [cardView("spade", { name: "Spade of 5's" })],
        },
      });
    }

    // A reward screen with one action, which is not a choice.
    function singleOf(seq: number): Observation {
      return makeObservation(seq, ["a"], {
        phase: "reward",
        decision: { phase: "reward", prompt: "Only one card.", actions: [{ id: "a", label: "Take the card" }] },
      });
    }

    it("gives the director the reward the player took, with the deck line of its result and the pick marked", async () => {
      const out = await directed({
        waits: [rewardOf(1)],
        moves: [toolReply("take", { promptTokens: 320 }), toolReply("a")],
        acts: [
          actOk(makeObservation(2, ["a", "b"]), [
            { kind: "game", event: "deck", text: "Deck: added Spade of 5's (1 -> 2 cards)" },
            { kind: "game", event: "damage", text: "Damage 4" },
          ]),
          actOk(terminal(3, "run_won")),
        ],
        director: [directorSays("Play safer.")],
        audit: [auditSays([])],
      });
      expect(out.summary.outcome).toBe("won");
      const message = directorOf(out, 0);
      expect(message).toContain(
        [
          "#1 reward: Choose a reward.",
          "Cards:",
          `  1. Spade of 5's {"id":"spade","name":"Spade of 5's","suit":"hearts","value":5,"x":1}`,
          "Actions:",
          "  - Take Spade of 5's (taken)",
          "  - Skip the rewards",
          "Result: Deck: added Spade of 5's (1 -> 2 cards)",
        ].join("\n"),
      );
      expect(message).not.toContain("Damage 4");
      expect(auditOf(out, 0)).not.toContain("Decisions outside encounters");
    });

    it("leaves out the encounter moves, the refused moves and the single-action decisions", async () => {
      const out = await directed({
        waits: [makeObservation(1, ["a", "b"]), rewardOf(3)],
        moves: [toolReply("a"), toolReply("take"), toolReply("skip"), toolReply("a", { promptTokens: 320 }), toolReply("skip")],
        acts: [
          actOk(rewardOf(2)),
          bridgeError("action_rejected", "refused", { errorText: "nope" }),
          actOk(singleOf(4)),
          actOk(rewardOf(5)),
          actOk(terminal(6, "run_won")),
        ],
        director: [directorSays("Play safer.")],
        audit: [auditSays([])],
      });
      expect(out.summary.outcome).toBe("won");
      const message = directorOf(out, 0);
      expect(message).toContain(
        `#3 reward: Choose a reward.\nCards:\n  1. Spade of 5's {"id":"spade","name":"Spade of 5's","suit":"hearts","value":5,"x":1}\nActions:\n  - Take Spade of 5's\n  - Skip the rewards (taken)`,
      );
      expect(message).not.toContain("#1 encounter");
      expect(message).not.toContain("#2 reward");
      expect(message).not.toContain("Only one card");
      expect(message).not.toContain("#5 reward");
    });

    it("lists only the decisions made since the last direction given", async () => {
      const out = await directed({
        waits: [rewardOf(1)],
        moves: [toolReply("take", { promptTokens: 320 }), toolReply("skip", { promptTokens: 520 }), toolReply("take")],
        acts: [actOk(rewardOf(2)), actOk(rewardOf(3)), actOk(terminal(4, "run_won"))],
        director: [directorSays("One."), directorSays("Two.")],
        audit: [auditSays([]), auditSays([])],
      });
      expect(out.summary.outcome).toBe("won");
      expect(directorOf(out, 0)).toContain("#1 reward: Choose a reward.");
      const second = directorOf(out, 1);
      expect(second).toContain("## Decisions outside encounters since the last direction");
      expect(second).toContain("#2 reward: Choose a reward.");
      expect(second).not.toContain("#1 reward");
    });

    // The reward screen of rewardOf, in a run whose deck is the given one.
    function rewardInRun(seq: number, deck: RunState["deck"]): Observation {
      return { ...rewardOf(seq), run: runState("floor 2", 3, { deck }) };
    }

    it("shows the first direction the run's starting deck, and the second the deck as it was when the first was given", async () => {
      const ace = cardView("ace", { name: "Ace of Spades" });
      const seven = cardView("seven", { name: "7 of Hearts" });
      const joker = cardView("joker", { name: "Joker" });
      const out = await directed({
        waits: [rewardInRun(1, [ace])],
        moves: [toolReply("take", { promptTokens: 320 }), toolReply("skip", { promptTokens: 520 }), toolReply("take")],
        acts: [actOk(rewardInRun(2, [ace, seven])), actOk(rewardInRun(3, [ace, seven, joker])), actOk(terminal(4, "run_won"))],
        director: [directorSays("One."), directorSays("Two.")],
        audit: [auditSays([]), auditSays([])],
      });
      expect(out.summary.outcome).toBe("won");
      const aceJson = `{"id":"ace","name":"Ace of Spades","suit":"hearts","value":5,"x":1}`;
      const sevenJson = `{"id":"seven","name":"7 of Hearts","suit":"hearts","value":5,"x":1}`;
      expect(directorOf(out, 0)).toContain(`Deck at the start (1 card):\n\`\`\`json\n[${aceJson}]\n\`\`\`\n\n#1 reward`);
      // The second direction's start is the deck of the first direction's observation: the Joker came after it.
      expect(directorOf(out, 1)).toContain(
        `Deck at the start (2 cards):\n\`\`\`json\n[${aceJson},${sevenJson}]\n\`\`\`\n\n#2 reward`,
      );
    });

    it("keeps the decisions for the next direction when a direction is not given", async () => {
      const out = await directed({
        waits: [rewardOf(1)],
        moves: [toolReply("take", { promptTokens: 320 }), toolReply("skip", { promptTokens: 520 }), toolReply("take")],
        acts: [actOk(rewardOf(2)), actOk(rewardOf(3)), actOk(terminal(4, "run_won"))],
        director: [new Error("boom"), directorSays("Two.")],
        audit: [new Error("connection reset"), auditSays([])],
      });
      expect(out.summary.outcome).toBe("won");
      expect(directionEvents(out)).toEqual([{ type: "direction", seq: 1, text: "Two." }]);
      const second = directorOf(out, 1);
      expect(second).toContain("#1 reward: Choose a reward.");
      expect(second).toContain("#2 reward: Choose a reward.");
    });

    it("tells the auditor the notes the player loaded, with their text now", async () => {
      const out = await directed({
        waits: [tavern(1)],
        moves: [toolReply("a", { promptTokens: 320 }), toolReply("a")],
        acts: [actOk(tavern(2)), actOk(terminal(3, "run_won"))],
        director: [directorSays("One.")],
        audit: [auditSays([])],
        store: floorStore(),
      });
      expect(out.summary.outcome).toBe("won");
      expect(out.recorder.turns[0]?.memoryLoaded).toEqual(["floor"]);
      expect(auditOf(out, 0)).toContain("## Notes in the player's view\n\n### floor: Floor\n\nText of floor");
    });

    it("shows the director its own earlier texts, not the merged ones, and repeats the merged one in a summary reset", async () => {
      const out = await directed({
        waits: [makeObservation(1, ["a", "b"])],
        moves: [
          toolReply("a", { promptTokens: 320 }),
          toolReply("a", { promptTokens: 900 }),
          reply("A SUMMARY"),
          toolReply("a", { promptTokens: 320 }),
          toolReply("b"),
        ],
        acts: [
          actOk(makeObservation(2, ["a", "b"])),
          actOk(makeObservation(3, ["a", "b"])),
          actOk(makeObservation(4, ["a", "b"])),
          actOk(terminal(5, "run_won")),
        ],
        director: [directorSays("Play safer."), directorSays("Hold more.")],
        audit: [auditSays(["Delete note x."]), auditSays([])],
      });
      expect(out.summary.outcome).toBe("won");
      expect(out.summary.summaries).toBe(1);
      const merged = "Play safer.\n\n- Delete note x.";
      expect(directionEvents(out).map((event) => event.text)).toEqual([merged, "Hold more."]);
      // The player's own message after the reset repeats what it was given: the merged text.
      expect(String(at(out.routed.requests.move, 3).messages[1]?.content)).toContain(`## Direction\n${merged}`);
      // The director sees its own text of the first direction, without the audit items.
      expect(directorOf(out, 0)).toContain("## Earlier directions\n\n(none yet)");
      expect(directorOf(out, 1)).toContain("## Earlier directions\n\n1. Play safer.");
      expect(directorOf(out, 1)).not.toContain("Delete note x.");
    });

    it("notes a failed memory audit and keeps the director's direction", async () => {
      const out = await directed({
        ...oneDirection(),
        director: [directorSays("Draft.")],
        audit: [new Error("connection reset")],
      });
      expect(out.summary.outcome).toBe("won");
      expect(out.recorder.turns.filter((turn) => turn.kind === "direction_review").map((turn) => turn.modelError)).toEqual([
        "connection reset",
      ]);
      expect(lastMessage(at(out.routed.requests.move, 1))).toContain("## Direction\nDraft.");
      expect(directionEvents(out)).toEqual([{ type: "direction", seq: 1, text: "Draft." }]);
      expect(out.viewer.events).toContainEqual(
        expect.objectContaining({
          type: "notice",
          seq: 2,
          text: "direction for decision #2: the memory audit failed: connection reset",
        }),
      );
    });

    it("notes a failed director and gives the audit's items alone", async () => {
      const out = await directed({
        ...oneDirection(),
        director: [new Error("boom")],
        audit: [auditSays(["Delete note x."])],
      });
      expect(out.summary.outcome).toBe("won");
      expect(lastMessage(at(out.routed.requests.move, 1))).toContain("## Direction\n- Delete note x.");
      expect(directionEvents(out)).toEqual([{ type: "direction", seq: 1, text: "- Delete note x." }]);
      expect(out.viewer.events).toContainEqual(
        expect.objectContaining({ type: "notice", seq: 2, text: "direction for decision #2: the director failed: boom" }),
      );
    });

    it("gives no direction when the director failed and the audit failed or has nothing to add", async () => {
      const bothFailed = await directed({
        ...oneDirection(),
        director: [new Error("boom")],
        audit: [new Error("connection reset")],
      });
      expect(bothFailed.summary.outcome).toBe("won");
      expect(directionEvents(bothFailed)).toEqual([]);
      expect(lastMessage(at(bothFailed.routed.requests.move, 1))).not.toContain("## Direction");
      expect(bothFailed.viewer.events).toContainEqual(
        expect.objectContaining({
          type: "notice",
          seq: 2,
          text: "no direction for decision #2: the director failed: boom; the memory auditor failed: connection reset",
        }),
      );

      const emptyAudit = await directed({ ...oneDirection(), director: [new Error("boom")], audit: [auditSays([])] });
      expect(directionEvents(emptyAudit)).toEqual([]);
      expect(emptyAudit.viewer.events).toContainEqual(
        expect.objectContaining({
          type: "notice",
          seq: 2,
          text: "no direction for decision #2: the director failed: boom; the memory auditor had nothing to add",
        }),
      );
    });

    it("sends the auditor's memory searches as audit_search and the director's as memory_search, through the viewer too", async () => {
      const search = callReply(SEARCH_MEMORIES, { path: "", criteria: "the tavern" });
      const out = await directed({
        ...oneDirection(),
        store: floorStore(),
        director: [search, directorSays("Play safer.")],
        audit: [search, auditSays([])],
        search: [reply('["floor"]'), reply('["floor"]')],
      });
      expect(out.summary.outcome).toBe("won");
      const turns = out.recorder.turns.map((turn) => turn.kind);
      expect(turns.filter((kind) => kind === "audit_search")).toHaveLength(1);
      expect(turns.filter((kind) => kind === "memory_search")).toHaveLength(1);
      expect(turns.filter((kind) => kind === "direction_review")).toHaveLength(2);
      expect(turns.filter((kind) => kind === "direction")).toHaveLength(2);
      const started = out.viewer.events.flatMap((event) => (event.type === "request_started" ? [event.kind] : []));
      const replied = out.viewer.events.flatMap((event) => (event.type === "reply" ? [event.kind] : []));
      for (const kinds of [started, replied]) {
        expect(kinds.filter((kind) => kind === "audit_search")).toHaveLength(1);
        expect(kinds.filter((kind) => kind === "memory_search")).toHaveLength(1);
      }
      expect(directionEvents(out)).toEqual([{ type: "direction", seq: 1, text: "Play safer." }]);
    });
  });


  it("asks no director and writes no round records when direction is off", async () => {
    const out = await run({
      config: { summarizeAtTokens: 800 },
      waits: [makeObservation(1, ["a", "b"])],
      replies: [toolReply("a", { promptTokens: 320 }), toolReply("b")],
      acts: [actOk(makeObservation(2, ["a", "b"])), actOk(terminal(3, "run_won"))],
    });
    expect(out.model.requests).toHaveLength(2);
    expect(out.recorder.turns.map((turn) => turn.kind)).toEqual(["move", "move"]);
    expect(out.recorder.records).toEqual([]);
    expect(directionEvents(out)).toEqual([]);
  });
});

describe("runAgentRun: viewer events", () => {
  function eventTypes(out: Outcome): string[] {
    return out.viewer.events.map((event) => event.type);
  }

  it("emits an accepted move as observation, request, reply, answer, then the result with its entries", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a", "b"])],
      replies: [toolReply("a", { reasoning: "think" })],
      acts: [
        actOk(terminal(2, "run_won"), [
          { kind: "dialogue", text: "You drew a 5." },
          { kind: "phase", from: "encounter", to: "run_won" },
        ]),
      ],
    });
    expect(eventTypes(out)).toEqual(["observation", "request_started", "reply", "answer", "act_result"]);
    expect(out.viewer.events[1]).toEqual({ type: "request_started", seq: 1, kind: "move", attempt: 1 });
    expect(out.viewer.events[2]).toMatchObject({ type: "reply", seq: 1, kind: "move", attempt: 1, reasoning: "think", content: null });
    expect(out.viewer.events[3]).toEqual({ type: "answer", seq: 1, actionId: "a", label: "label a", invalid: null });
    expect(out.viewer.events[4]).toMatchObject({
      type: "act_result",
      seq: 1,
      accepted: true,
      refusal: null,
      text: null,
      entries: [
        { kind: "dialogue", text: "You drew a 5." },
        { kind: "phase", text: "phase encounter -> run_won" },
      ],
    });
  });

  it("emits a re-ask as an invalid answer and a notice, then the next request and the accepted result", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a", "b"])],
      replies: [toolReply("zzz"), toolReply("a")],
      acts: [actOk(terminal(2, "run_won"))],
    });
    expect(eventTypes(out)).toEqual([
      "observation",
      "request_started",
      "reply",
      "answer",
      "notice",
      "request_started",
      "reply",
      "answer",
      "act_result",
    ]);
    const reask = out.viewer.events[3];
    expect(reask).toMatchObject({ type: "answer", seq: 1, actionId: null, label: null });
    expect(reask?.type === "answer" ? reask.invalid : "").toMatch(/\S/);
    const notice = out.viewer.events[4];
    expect(notice).toMatchObject({ type: "notice", seq: 1 });
    expect(notice?.type === "notice" ? notice.text : "").toContain("re-asking for decision #1");
    expect(out.viewer.events[5]).toMatchObject({ type: "request_started", seq: 1, attempt: 2 });
    expect(out.viewer.events[7]).toEqual({ type: "answer", seq: 1, actionId: "a", label: "label a", invalid: null });
  });

  it("emits a refused act as a refused result with its kind, text and no entries", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a", "b"]), makeObservation(2, ["a", "b"])],
      replies: [toolReply("a"), toolReply("b")],
      acts: [bridgeError("action_rejected", "refused", { errorText: "nope" }), actOk(terminal(3, "run_won"))],
    });
    const results = out.viewer.events.filter((event) => event.type === "act_result");
    expect(results).toEqual([
      expect.objectContaining({ seq: 1, accepted: false, refusal: "action_rejected", text: "nope", entries: [] }),
      expect.objectContaining({ seq: 2, accepted: true, refusal: null, text: null, entries: [] }),
    ]);
  });

  it("emits the summary after its request and reply, before the move that follows it", async () => {
    const out = await run({
      config: { summarizeAtTokens: 100, summaryMaxOutputTokens: 777 },
      waits: [makeObservation(1, ["a", "b"])],
      replies: [toolReply("a", { promptTokens: 150 }), reply("A SUMMARY", 0, 9000), toolReply("a")],
      acts: [actOk(makeObservation(2, ["a", "b"])), actOk(terminal(3, "run_won"))],
    });
    const requestKinds = out.viewer.events.flatMap((event) => (event.type === "request_started" ? [event.kind] : []));
    expect(requestKinds).toEqual(["move", "summary", "move"]);
    const summaryAt = out.viewer.events.findIndex((event) => event.type === "summary");
    expect(out.viewer.events.slice(summaryAt - 2, summaryAt + 1)).toMatchObject([
      { type: "request_started", seq: 2, kind: "summary", attempt: 1 },
      { type: "reply", seq: 2, kind: "summary", content: "A SUMMARY" },
      { type: "summary", index: 1, text: "A SUMMARY" },
    ]);
    const next = out.viewer.events[summaryAt + 1];
    expect(next).toMatchObject({ type: "notice", seq: 2 });
    expect(next?.type === "notice" ? next.text : "").toContain("summary 1 written");
  });
});

describe("runAgentRun: streamed replies", () => {
  it("emits each streamed text as a reply_delta, with its request's seq, kind and attempt, before the reply", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a", "b"])],
      replies: [
        { result: toolReply("a", { reasoning: "picked a" }), deltas: [{ reasoning: "pick" }, { reasoning: "ed a", content: '{"actionId":"a"}' }] },
      ],
      acts: [actOk(terminal(2, "run_won"))],
    });
    expect(out.viewer.events.map((event) => event.type)).toEqual([
      "observation",
      "request_started",
      "reply_delta",
      "reply_delta",
      "reply",
      "answer",
      "act_result",
    ]);
    expect(out.viewer.events[2]).toEqual({
      type: "reply_delta",
      seq: 1,
      kind: "move",
      attempt: 1,
      httpAttempt: 1,
      reasoning: "pick",
      content: "",
    });
    expect(out.viewer.events[3]).toEqual({
      type: "reply_delta",
      seq: 1,
      kind: "move",
      attempt: 1,
      httpAttempt: 1,
      reasoning: "ed a",
      content: '{"actionId":"a"}',
    });
  });

  it("tags the deltas of a re-asked move with the re-ask's attempt", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a", "b"])],
      replies: [
        { result: reply("I choose a"), deltas: [{ content: "I choose" }] },
        { result: toolReply("a"), deltas: [{ reasoning: "second try" }] },
      ],
      acts: [actOk(terminal(2, "run_won"))],
    });
    const deltas = out.viewer.events.filter((event) => event.type === "reply_delta");
    expect(deltas.map((event) => [event.seq, event.kind, event.attempt])).toEqual([
      [1, "move", 1],
      [1, "move", 2],
    ]);
  });

  it("discards a move reply that repeats itself, sends the identical request again and acts on the reply that does not", async () => {
    const out = await run({
      config: { repetitionRetries: 1 },
      waits: [makeObservation(1, ["a", "b"])],
      replies: [
        { result: toolReply("a", { reasoning: LOOP_TEXT, costUsd: 0.5 }), deltas: [{ reasoning: LOOP_TEXT }] },
        toolReply("b", { reasoning: "clean", costUsd: 0.25 }),
      ],
      acts: [actOk(terminal(2, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.bridge.acts).toEqual(["b"]);
    expect(requestAt(out.model, 1)).toEqual(requestAt(out.model, 0));
    // The discarded attempt counts as a request and its cost, and its turn is marked as discarded.
    expect(out.summary.requests).toBe(2);
    expect(out.summary.costUsd).toBeCloseTo(0.75);
    expect(out.recorder.turns.map((turn) => [turn.attempt, turn.repetition?.stream ?? null, turn.chosenActionId])).toEqual([
      [1, "reasoning", null],
      [1, null, "b"],
    ]);
    expect(out.logs).toContain("a move reply for decision #1 repeated its reasoning; it was discarded");
    expect(out.viewer.events.flatMap((event) => (event.type === "reply" ? [event.discarded === true] : []))).toEqual([true, false]);
  });

  it("discards a move reply whose tool calls repeat themselves, records it as a tool_calls discard, and acts on the reply that does not", async () => {
    // About 300 choose_action calls alternating between two actions: a flood, not a choice.
    const flood: ToolCall[] = Array.from({ length: 300 }, (item, index) => ({
      id: `call-${String(index + 1)}`,
      name: "choose_action",
      arguments: JSON.stringify({ actionId: index % 2 === 0 ? "a" : "b" }),
    }));
    const out = await run({
      config: { repetitionRetries: 1 },
      waits: [makeObservation(1, ["a", "b"])],
      replies: [{ ...toolReply("a"), toolCalls: flood }, toolReply("b")],
      acts: [actOk(terminal(2, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.bridge.acts).toEqual(["b"]);
    expect(requestAt(out.model, 1)).toEqual(requestAt(out.model, 0));
    expect(out.recorder.turns.map((turn) => [turn.attempt, turn.repetition?.stream ?? null, turn.chosenActionId])).toEqual([
      [1, "tool_calls", null],
      [1, null, "b"],
    ]);
    expect(out.logs).toContain("a move reply for decision #1 repeated its tool calls; it was discarded");
  });

  it("stops with agent_error once every allowed attempt of a move repeats itself, after recording each discarded one", async () => {
    const looping = { result: toolReply("a", { reasoning: LOOP_TEXT }), deltas: [{ reasoning: LOOP_TEXT }] };
    const out = await run({
      config: { repetitionRetries: 1 },
      waits: [makeObservation(1, ["a", "b"])],
      replies: [looping, looping],
    });
    expect(out.summary.outcome).toBe("agent_error");
    expect(out.summary.message).toContain("the reply repeated itself on 2 attempts in a row");
    expect(out.bridge.acts).toEqual([]);
    expect(out.recorder.turns.map((turn) => turn.repetition !== undefined)).toEqual([true, true, false]);
    expect(out.recorder.turns.at(-1)?.modelError).toContain("the reply repeated itself on 2 attempts in a row");
  });

  it("does not guard the replies when repetitionRetries is null", async () => {
    const out = await run({
      config: { repetitionRetries: null },
      waits: [makeObservation(1, ["a", "b"])],
      replies: [{ result: toolReply("a", { reasoning: LOOP_TEXT }), deltas: [{ reasoning: LOOP_TEXT }] }],
      acts: [actOk(terminal(2, "run_won"))],
    });
    expect(out.bridge.acts).toEqual(["a"]);
    expect(out.recorder.turns.some((turn) => turn.repetition !== undefined)).toBe(false);
  });
});

describe("runAgentRun: final turn", () => {
  const FINAL_PROMPT = "The run is over: you {outcome}. Look back.";
  const ANSWER_INSTRUCTION = "Call choose_action exactly once with one of decision.actions[].id.";
  const ENDINGS = [
    { phase: "run_won", outcome: "won", id: "rejoice", label: "Rejoice" },
    { phase: "run_lost", outcome: "lost", id: "grieve", label: "Grieve" },
  ] as const;

  // A one-decision run that ends at phase `phase`, followed by the final turn's scripted reply.
  function endedRun(phase: "run_won" | "run_lost", finalReply: ScriptedReply, config: Partial<AgentConfig> = {}): Script {
    return {
      config,
      waits: [makeObservation(1, ["a"])],
      replies: [toolReply("a"), finalReply],
      acts: [actOk(terminal(2, phase), [{ kind: "dialogue", text: "one" }])],
      finalTurn: FINAL_PROMPT,
    };
  }

  it.each(ENDINGS)("asks once more after a $outcome run, offering only $id, and sends no act", async (ending) => {
    const out = await run(endedRun(ending.phase, toolReply(ending.id)));
    expect(out.summary.outcome).toBe(ending.outcome);
    expect(out.model.requests).toHaveLength(2);
    expect(out.bridge.acts).toEqual(["a"]);

    const observation = {
      ...terminal(2, ending.phase),
      decision: {
        phase: ending.phase,
        prompt: `The run is over: you ${ending.outcome}. Look back.`,
        actions: [{ id: ending.id, label: ending.label }],
      },
    };
    const last = messagesAt(out.model, 1);
    expect(at(last, 3)).toEqual({
      role: "tool",
      content: "## Result\nAccepted: a (label a)\n- one",
      toolName: "choose_action",
      toolCallId: "call-1",
    });
    expect(last.at(-1)).toEqual({
      role: "user",
      content: `## Observation\n\`\`\`json\n${JSON.stringify(observation)}\n\`\`\`\n\n${ANSWER_INSTRUCTION}`,
    });
  });

  it("records a final turn as kind final with its answer and no act, counts its tokens, and not its decision", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a"])],
      replies: [toolReply("a"), toolReply("rejoice", { promptTokens: 40 })],
      acts: [actOk(terminal(2, "run_won"))],
      finalTurn: FINAL_PROMPT,
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.summary.decisions).toBe(1);
    expect(out.summary.requests).toBe(2);
    expect(out.summary.tokens).toEqual({ prompt: 50, completion: 10, reasoning: 4, cached: 0 });
    expect(out.recorder.turns.map((turn) => turn.kind)).toEqual(["move", "final"]);
    expect(out.recorder.turns[1]).toMatchObject({
      seq: 2,
      phase: "run_won",
      attempt: 1,
      content: null,
      chosenActionId: "rejoice",
      parseError: null,
      act: { result: "not_attempted" },
      toolCalls: [{ name: "choose_action", arguments: '{"actionId":"rejoice"}' }],
    });
  });

  it("shows the final turn to the viewer as an observation, a request, a reply and an answer, with no act result", async () => {
    const out = await run(endedRun("run_won", toolReply("rejoice")));
    expect(out.viewer.events.map((event) => event.type).slice(-4)).toEqual(["observation", "request_started", "reply", "answer"]);
    expect(out.viewer.events.slice(-3)).toMatchObject([
      { type: "request_started", seq: 2, kind: "final", attempt: 1 },
      { type: "reply", seq: 2, kind: "final", content: null },
      { type: "answer", seq: 2, actionId: "rejoice", label: "Rejoice", invalid: null },
    ]);
    expect(out.viewer.events.filter((event) => event.type === "act_result")).toHaveLength(1);
  });

  it("keeps the outcome when the final turn runs out of re-asks, and notes the failure", async () => {
    const out = await run({ ...endedRun("run_won", reply("I choose a")), config: { maxInvalidRetries: 0 } });
    expect(out.summary.outcome).toBe("won");
    expect(out.summary.message).toBe(
      "the run was won; the final turn failed: no valid answer after 1 requests: the answer contained no tool call.",
    );
    expect(out.logs).toContain("final turn failed: no valid answer after 1 requests: the answer contained no tool call.");
    expect(out.bridge.acts).toEqual(["a"]);
  });

  it("keeps the outcome when the final request fails over HTTP", async () => {
    const out = await run(endedRun("run_lost", new Error("boom")));
    expect(out.summary.outcome).toBe("lost");
    expect(out.summary.message).toBe("the run was lost; the final turn failed: model request failed: boom");
    expect(out.recorder.turns.at(-1)).toMatchObject({ kind: "final", modelError: "model request failed: boom" });
  });

  it("is not asked when finalTurnPromptFile is null", async () => {
    const out = await run({ ...endedRun("run_won", toolReply("rejoice")), finalTurn: null });
    expect(out.summary.outcome).toBe("won");
    expect(out.model.requests).toHaveLength(1);
    expect(out.recorder.turns.map((turn) => turn.kind)).toEqual(["move"]);
  });

  it("is skipped when the budget is already spent", async () => {
    const out = await run({
      config: { maxCostUsdPerRun: 0 },
      waits: [terminal(1, "run_won")],
      replies: [],
      finalTurn: FINAL_PROMPT,
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.model.requests).toHaveLength(0);
  });
});

describe("runAgentRun: memory", () => {
  const FLOOR_TEXT = "## Memories\n\n### floor: Floor\n\nText of floor";

  // A store with one memory that is due when the tavern is offered.
  function storeWithFloor(): MemoryStore {
    const store = MemoryStore.open(":memory:", { maxTextChars: 2000 });
    store.apply(
      {
        op: "save",
        path: "floor",
        title: "Floor",
        text: "Text of floor",
        conditions: [{ kind: "floor_offered", id: "tavern" }],
      },
      { runId: null, model: null },
    );
    return store;
  }

  function offering(seq: number): Observation {
    return makeObservation(seq, ["a"], {
      decision: {
        phase: "encounter",
        prompt: "Choose an action",
        actions: [{ id: "a", label: "label a" }],
        offers: [{ kind: "floor", id: "tavern", name: "Tavern" }],
      },
    });
  }

  function lastContent(model: ScriptedModel, index: number): string {
    return String(messagesAt(model, index).at(-1)?.content);
  }

  // The Result of the answer before the request's observation: the tool message just before the last message.
  function resultOf(model: ScriptedModel, index: number): string {
    return String(messagesAt(model, index).at(-2)?.content);
  }

  it("auto-loads a memory whose condition holds, not again on the next move, and records it on the turn", async () => {
    const out = await run({
      memory: { store: storeWithFloor(), runId: "run-test" },
      waits: [offering(1)],
      replies: [toolReply("a"), toolReply("a")],
      acts: [actOk(offering(2)), actOk(terminal(3, "run_lost"))],
    });
    expect(out.summary.outcome).toBe("lost");
    expect(lastContent(out.model, 0)).toContain(FLOOR_TEXT);
    expect(lastContent(out.model, 1)).not.toContain("## Memories");
    expect(out.recorder.turns[0]?.memoryLoaded).toEqual(["floor"]);
    expect(out.recorder.turns[1]?.memoryLoaded).toEqual([]);
    expect(out.viewer.events).toContainEqual(
      expect.objectContaining({ type: "memory", seq: 1, loaded: [{ path: "floor", title: "Floor" }], ops: [] }),
    );
  });

  it("a conditions op changes the note's conditions and shows what it did in the next Result", async () => {
    const store = storeWithFloor();
    const out = await run({
      memory: { store, runId: "run-test" },
      waits: [makeObservation(1, ["a"])],
      replies: [
        toolReply("a", { memory: [{"op":"conditions","path":"floor","add":[{"kind":"card_offered","id":"166"}],"remove":[{"kind":"floor_offered","id":"tavern"}]}] }),
        toolReply("a"),
      ],
      acts: [actOk(offering(2)), actOk(terminal(3, "run_lost"))],
    });
    expect(out.summary.outcome).toBe("lost");
    expect(store.get("floor")).toMatchObject({ text: "Text of floor", conditions: [{ kind: "card_offered", id: "166" }] });
    expect(resultOf(out.model, 1)).toContain(
      "## Memory\n- conditions floor: added card_offered 166; removed floor_offered tavern",
    );
    expect(out.recorder.turns[0]?.memoryOps).toEqual([{ op: "conditions", path: "floor", ok: true }]);
    expect(out.viewer.events).toContainEqual(
      expect.objectContaining({ type: "memory", seq: 1, loaded: [], ops: [{ op: "conditions", path: "floor", ok: true }] }),
    );
  });

  it("a load op shows the memory's text in the next Result and stops its auto-load", async () => {
    const out = await run({
      memory: { store: storeWithFloor(), runId: "run-test" },
      waits: [makeObservation(1, ["a"])],
      replies: [toolReply("a", { memory: [{"op":"load","path":"floor"}] }), toolReply("a")],
      acts: [actOk(offering(2)), actOk(terminal(3, "run_lost"))],
    });
    expect(out.summary.outcome).toBe("lost");
    expect(resultOf(out.model, 1)).toContain("## Memory\n- loaded floor: Floor\n  Text of floor");
    expect(lastContent(out.model, 1)).not.toContain("## Memories");
    expect(out.recorder.turns[0]?.memoryOps).toEqual([{ op: "load", path: "floor", ok: true }]);
    expect(out.viewer.events).toContainEqual(
      expect.objectContaining({ type: "memory", seq: 1, loaded: [], ops: [{ op: "load", path: "floor", ok: true }] }),
    );
  });

  it("a list op shows its children in the next Result, and changes neither the store nor what is loaded", async () => {
    const store = storeWithFloor();
    store.apply(
      {
        op: "save",
        path: "floor/tavern",
        title: "Tavern",
        text: "Tavern text",
        conditions: [{ kind: "card_owned", id: "185" }],
      },
      { runId: null, model: null },
    );
    store.apply(
      { op: "save", path: "floor/shop", title: "Shop", text: "Shop text", conditions: [] },
      { runId: null, model: null },
    );
    const out = await run({
      memory: { store, runId: "run-test" },
      waits: [makeObservation(1, ["a"])],
      replies: [toolReply("a", { memory: [{ op: "list", path: "floor", pattern: "t*" }] }), toolReply("a")],
      acts: [actOk(offering(2)), actOk(terminal(3, "run_lost"))],
    });
    expect(out.summary.outcome).toBe("lost");
    expect(resultOf(out.model, 1)).toContain(
      "## Memory\n- listed floor matching t*: 1 note\n  floor/tavern: Tavern [card_owned:185]",
    );
    expect(out.recorder.turns[0]?.memoryOps).toEqual([{ op: "list", path: "floor", ok: true }]);
    expect(out.recorder.turns[0]?.memoryLoaded).toEqual([]);
    expect(out.viewer.events).toContainEqual(
      expect.objectContaining({ type: "memory", seq: 1, loaded: [], ops: [{ op: "list", path: "floor", ok: true }] }),
    );
    expect(store.count()).toBe(3);
    expect(store.get("floor/tavern")).toMatchObject({ title: "Tavern", conditions: [{ kind: "card_owned", id: "185" }] });
  });

  it("a failed op on the final turn is sent back once, and the re-ask is counted", async () => {
    const out = await run({
      memory: { store: storeWithFloor(), runId: "run-test" },
      waits: [makeObservation(1, ["a"])],
      replies: [
        toolReply("a"),
        toolReply("rejoice", { memory: [{"op":"delete","path":"nope"}] }),
        toolReply("rejoice"),
      ],
      acts: [actOk(terminal(2, "run_won"))],
      finalTurn: "The run is over: you {outcome}. Look back.",
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.summary.reAsks).toBe(1);
    expect(out.model.requests).toHaveLength(3);
    expect(lastContent(out.model, 2)).toContain(
      'Some of your memory operations failed:\n- error in op 1: no memory at "nope"',
    );
  });

  it("saves under missing parents in one answer: siblings share the new parent, and the Result and the viewer say what was created", async () => {
    const store = storeWithFloor();
    const out = await run({
      memory: { store, runId: "run-test" },
      waits: [makeObservation(1, ["a"])],
      replies: [
        toolReply("a", { memory: [{"op":"save","path":"cards/glitched_card","title":"Glitched","text":"g","conditions":[]},{"op":"save","path":"cards/bard","title":"Bard","text":"b","conditions":[]}] }),
        toolReply("a"),
      ],
      acts: [actOk(offering(2)), actOk(terminal(3, "run_lost"))],
    });
    expect(out.summary.outcome).toBe("lost");
    expect(resultOf(out.model, 1)).toContain(
      "## Memory\n- saved cards/glitched_card (created cards)\n- saved cards/bard",
    );
    expect(out.recorder.turns[0]?.memoryOps).toEqual([
      { op: "save", path: "cards/glitched_card", ok: true, created: ["cards"] },
      { op: "save", path: "cards/bard", ok: true },
    ]);
    expect(out.viewer.events).toContainEqual(
      expect.objectContaining({
        type: "memory",
        seq: 1,
        ops: [
          { op: "save", path: "cards/glitched_card", ok: true, created: ["cards"] },
          { op: "save", path: "cards/bard", ok: true },
        ],
      }),
    );
    expect(store.get("cards")).toMatchObject({ title: "Cards", text: "", conditions: [] });
    expect(store.count()).toBe(4);
  });

  it("reloads a memory after a summary replaces the history, without the index when it is unchanged", async () => {
    const out = await run({
      config: { summarizeAtTokens: 100 },
      memory: { store: storeWithFloor(), runId: "run-test" },
      waits: [offering(1)],
      replies: [toolReply("a", { promptTokens: 150 }), reply("A SUMMARY", 0, 9000), toolReply("a")],
      acts: [actOk(offering(2)), actOk(terminal(3, "run_won"))],
    });
    expect(out.summary.summaries).toBe(1);
    const reset = lastContent(out.model, 2);
    expect(reset).toContain(FLOOR_TEXT);
    expect(reset).not.toContain("## Memory index");
  });

  it("repeats the memory index after a summary only when a save changed it", async () => {
    const out = await run({
      config: { summarizeAtTokens: 100 },
      memory: { store: storeWithFloor(), runId: "run-test" },
      waits: [offering(1)],
      replies: [
        toolReply("a", { memory: [{"op":"save","path":"other","title":"Other","text":"o","conditions":[]}], promptTokens: 150 }),
        reply("A SUMMARY", 0, 9000),
        toolReply("a"),
      ],
      acts: [actOk(offering(2)), actOk(terminal(3, "run_won"))],
    });
    expect(out.summary.summaries).toBe(1);
    expect(lastContent(out.model, 2)).toContain(
      "## Memory index\nTop-level notes only, as `path: title [conditions]`; sub-notes are under them. `no conditions` means the note is never shown unless loaded.\nfloor: Floor [floor_offered:tavern]\nother: Other [no conditions]",
    );
  });

  it("does not repeat the memory index after a summary when the save was below the top level", async () => {
    const out = await run({
      config: { summarizeAtTokens: 100 },
      memory: { store: storeWithFloor(), runId: "run-test" },
      waits: [offering(1)],
      replies: [
        toolReply("a", { memory: [{"op":"save","path":"floor/shop","title":"Shop","text":"s","conditions":[]}], promptTokens: 150 }),
        reply("A SUMMARY", 0, 9000),
        toolReply("a"),
      ],
      acts: [actOk(offering(2)), actOk(terminal(3, "run_won"))],
    });
    expect(out.summary.summaries).toBe(1);
    expect(lastContent(out.model, 2)).not.toContain("## Memory index");
  });

  // A summary test: the move that is over the threshold, the summary reply, then the move after the reset.
  const SUMMARY_LOOP: Omit<Script, "replies"> = {
    config: { summarizeAtTokens: 100 },
    waits: [offering(1)],
    acts: [actOk(offering(2)), actOk(terminal(3, "run_won"))],
  };
  const SAVE_OTHER_BLOCK = '```memory\n[{"op":"save","path":"other","title":"Other","text":"o","conditions":[]}]\n```';
  const EDIT_FLOOR_BLOCK = '```memory\n[{"op":"edit","path":"floor","old":"Text of floor","new":"Edited text"}]\n```';

  it("applies a conditions op in the memory block of a summary, and the index shows the new conditions", async () => {
    const store = storeWithFloor();
    const conditionsBlock =
      '```memory\n[{"op":"conditions","path":"floor","add":[{"kind":"card_offered","id":"166"}],"remove":[{"kind":"floor_offered","id":"tavern"}]}]\n```';
    const out = await run({
      ...SUMMARY_LOOP,
      memory: { store, runId: "run-test" },
      replies: [toolReply("a", { promptTokens: 150 }), reply(`${conditionsBlock}\n\nA SUMMARY`, 0, 9000), toolReply("a")],
    });
    expect(out.summary.summaries).toBe(1);
    expect(out.recorder.turns[1]).toMatchObject({
      kind: "summary",
      parseError: null,
      memoryOps: [{ op: "conditions", path: "floor", ok: true }],
    });
    expect(store.get("floor")?.conditions).toEqual([{ kind: "card_offered", id: "166" }]);
    expect(lastContent(out.model, 2)).toContain(
      "## Summary of the run so far\n\nA SUMMARY\n\n## Memory\n- conditions floor: added card_offered 166; removed floor_offered tavern\n\n## Memory index\nTop-level notes only, as `path: title [conditions]`; sub-notes are under them. `no conditions` means the note is never shown unless loaded.\nfloor: Floor [card_offered:166]\n\n## Result\n",
    );
  });

  it("applies the memory block of a summary, keeps the rest as the summary, and records the ops on the summary turn", async () => {
    const out = await run({
      ...SUMMARY_LOOP,
      memory: { store: storeWithFloor(), runId: "run-test" },
      replies: [toolReply("a", { promptTokens: 150 }), reply(`${SAVE_OTHER_BLOCK}\n\nA SUMMARY`, 0, 9000), toolReply("a")],
    });
    expect(out.summary.summaries).toBe(1);
    expect(out.recorder.turns[1]).toMatchObject({
      kind: "summary",
      seq: 2,
      content: `${SAVE_OTHER_BLOCK}\n\nA SUMMARY`,
      parseError: null,
      memoryOps: [{ op: "save", path: "other", ok: true }],
    });
    expect(out.viewer.events).toContainEqual(expect.objectContaining({ type: "summary", text: "A SUMMARY" }));
    expect(out.viewer.events).toContainEqual(
      expect.objectContaining({ type: "memory", seq: 2, loaded: [], ops: [{ op: "save", path: "other", ok: true }] }),
    );
    expect(lastContent(out.model, 2)).toContain(
      "## Summary of the run so far\n\nA SUMMARY\n\n## Memory\n- saved other\n\n## Memory index\nTop-level notes only, as `path: title [conditions]`; sub-notes are under them. `no conditions` means the note is never shown unless loaded.\nfloor: Floor [floor_offered:tavern]\nother: Other [no conditions]\n\n## Result\n",
    );
  });

  it("notes a malformed memory block as one error result and still uses the summary", async () => {
    const out = await run({
      ...SUMMARY_LOOP,
      memory: { store: storeWithFloor(), runId: "run-test" },
      replies: [toolReply("a", { promptTokens: 150 }), reply('```memory\n[{"op":\n```\nA SUMMARY', 0, 9000), toolReply("a")],
    });
    expect(out.summary.summaries).toBe(1);
    const ops = out.recorder.turns[1]?.memoryOps ?? [];
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ op: "", path: "", ok: false });
    expect(ops[0]?.error).toMatch(/^memory block: not valid JSON: \S/);
    expect(lastContent(out.model, 2)).toContain("## Summary of the run so far\n\nA SUMMARY\n\n## Memory\n- error in op 1: memory block: not valid JSON");
  });

  it("applies the block's ops once when an empty summary is retried, and sends the same history again", async () => {
    const store = storeWithFloor();
    const out = await run({
      ...SUMMARY_LOOP,
      config: { summarizeAtTokens: 100, maxInvalidRetries: 1 },
      memory: { store, runId: "run-test" },
      replies: [
        toolReply("a", { promptTokens: 150 }),
        reply(EDIT_FLOOR_BLOCK, 0, 9000),
        reply(`${EDIT_FLOOR_BLOCK}\n\nA SUMMARY`, 0, 9000),
        toolReply("a"),
      ],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.recorder.turns.map((turn) => turn.kind)).toEqual(["move", "summary", "summary", "move"]);
    expect(out.recorder.turns[1]).toMatchObject({ parseError: "the summary was empty.", memoryOps: [] });
    expect(out.recorder.turns[2]).toMatchObject({ parseError: null, memoryOps: [{ op: "edit", path: "floor", ok: true }] });
    expect(messagesAt(out.model, 2)).toEqual(messagesAt(out.model, 1));
    expect(out.viewer.events.filter((event) => event.type === "memory" && event.ops.length > 0)).toHaveLength(1);
    expect(store.get("floor")?.text).toBe("Edited text");
    expect(lastContent(out.model, 3)).toContain("## Memory\n- edited floor\n");
    expect(lastContent(out.model, 3)).not.toContain("error in op");
  });

  it("shows a load op's text in the message after the summary reset", async () => {
    const out = await run({
      ...SUMMARY_LOOP,
      memory: { store: storeWithFloor(), runId: "run-test" },
      replies: [
        toolReply("a", { promptTokens: 150 }),
        reply('```memory\n[{"op":"load","path":"floor"}]\n```\nA SUMMARY', 0, 9000),
        toolReply("a"),
      ],
    });
    expect(lastContent(out.model, 2)).toContain("## Summary of the run so far\n\nA SUMMARY\n\n## Memory\n- loaded floor: Floor\n  Text of floor\n\n## Result\n");
    expect(lastContent(out.model, 2)).not.toContain("## Memory index");
  });

  it("does not apply the block's ops when the budget runs out on the summary reply", async () => {
    const store = storeWithFloor();
    const out = await run({
      ...SUMMARY_LOOP,
      config: { summarizeAtTokens: 100, maxCostUsdPerRun: 5 },
      memory: { store, runId: "run-test" },
      replies: [toolReply("a", { promptTokens: 150 }), reply(`${SAVE_OTHER_BLOCK}\n\nA SUMMARY`, 6, 9000)],
    });
    expect(out.summary.outcome).toBe("budget");
    expect(store.get("other")).toBeNull();
    expect(out.recorder.turns[1]?.memoryOps).toEqual([]);
  });

  it("asks for the summary with the memory prompt after the summary prompt when memory is on", async () => {
    const out = await run({
      ...SUMMARY_LOOP,
      memory: { store: storeWithFloor(), runId: "run-test" },
      replies: [toolReply("a", { promptTokens: 150 }), reply("A SUMMARY", 0, 9000), toolReply("a")],
    });
    expect(messagesAt(out.model, 1).at(-1)).toEqual({
      role: "user",
      content: `${SUMMARY_PROMPT}\n\n${SUMMARY_MEMORY_PROMPT}\n\n${SUMMARY_TOOL_NOTE}`,
    });
  });

  it("leaves a memory block in the summary text when memory is off", async () => {
    const out = await run({
      ...SUMMARY_LOOP,
      replies: [toolReply("a", { promptTokens: 150 }), reply(`${SAVE_OTHER_BLOCK}\n\nA SUMMARY`, 0, 9000), toolReply("a")],
    });
    expect(out.summary.summaries).toBe(1);
    expect(out.viewer.events).toContainEqual(expect.objectContaining({ type: "summary", text: `${SAVE_OTHER_BLOCK}\n\nA SUMMARY` }));
    expect(out.recorder.turns[1]?.memoryOps).toEqual([]);
    expect(messagesAt(out.model, 2)[1]?.content).toContain(`## Summary of the run so far\n\n${SAVE_OTHER_BLOCK}\n\nA SUMMARY`);
    expect(messagesAt(out.model, 1).at(-1)).toEqual({ role: "user", content: `${SUMMARY_PROMPT}\n\n${SUMMARY_TOOL_NOTE}` });
  });

  it("ignores memory ops with a notice when memory is off", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a"])],
      replies: [toolReply("a", { memory: [{"op":"save","path":"x","title":"X","text":"t","conditions":[]}] })],
      acts: [actOk(terminal(2, "run_lost"))],
    });
    expect(out.summary.outcome).toBe("lost");
    expect(out.recorder.turns[0]?.memoryOps).toEqual([]);
    expect(out.viewer.events).toContainEqual(
      expect.objectContaining({ type: "notice", text: "memory ops ignored: memory is off" }),
    );
  });
});

describe("runAgentRun: starting deck", () => {
  const HARNESS = { mode: "harness" as const, priority: ["glitched", "hearts"], difficulty: 0 };

  // The deck_selection screen with the given actions. Each action's label is "label <id>".
  function deckScreen(seq: number, actionIds: readonly string[]): Observation {
    return makeObservation(seq, actionIds, {
      phase: "deck_selection",
      decision: {
        phase: "deck_selection",
        prompt: "Choose a deck",
        actions: actionIds.map((id) => ({ id, label: `label ${id}` })),
      },
    });
  }

  function eventsOf(out: Outcome, type: string): ViewerEventBody[] {
    return out.viewer.events.filter((event) => event.type === type);
  }

  it("takes the first offered priority deck and the configured difficulty, and never asks the model", async () => {
    const out = await run({
      waits: [deckScreen(1, ["deck:hearts", "deck:glitched", "back"])],
      acts: [
        actOk(deckScreen(2, ["deck:hearts", "deck:glitched", "back", "difficulty:0", "difficulty:1"])),
        actOk(makeObservation(3, ["a"])),
        actOk(terminal(4, "run_won")),
      ],
      replies: [toolReply("a")],
      config: { maxDecisions: 1, startingDeck: HARNESS },
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.summary.decisions).toBe(1);
    expect(out.bridge.acts).toEqual(["deck:glitched", "difficulty:0", "a"]);
    expect(out.model.requests).toHaveLength(1);
    expect(out.recorder.turns.map((turn) => turn.kind)).toEqual(["move"]);
    expect(out.viewer.events.slice(0, 2).map((event) => event.type)).toEqual(["setup", "setup"]);
    expect(eventsOf(out, "setup")).toEqual([
      { type: "setup", seq: 1, actionId: "deck:glitched", label: "label deck:glitched", reason: "first offered priority deck" },
      { type: "setup", seq: 2, actionId: "difficulty:0", label: "label difficulty:0", reason: "configured difficulty" },
    ]);
  });

  it("in mode weighted draws the deck from the past counts and never asks the model", async () => {
    const out = await run({
      waits: [deckScreen(1, ["deck:hearts", "deck:glitched", "back"])],
      acts: [actOk(deckScreen(2, ["difficulty:0"])), actOk(makeObservation(3, ["a"])), actOk(terminal(4, "run_won"))],
      replies: [toolReply("a")],
      config: { startingDeck: { mode: "weighted", priority: [], difficulty: 0 } },
      deckCounts: () => new Map([["hearts", 9]]),
      random: () => 0.5,
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.bridge.acts).toEqual(["deck:glitched", "difficulty:0", "a"]);
    expect(out.model.requests).toHaveLength(1);
    expect(eventsOf(out, "setup")[0]).toMatchObject({
      actionId: "deck:glitched",
      reason: "weighted random deck (taken 0 times before, 2 decks offered)",
    });
  });

  it("puts the setup section before the observation of the first model message only", async () => {
    const out = await run({
      waits: [deckScreen(1, ["deck:glitched", "back"])],
      acts: [
        actOk(deckScreen(2, ["difficulty:0", "difficulty:1"])),
        actOk(makeObservation(3, ["a"])),
        actOk(makeObservation(4, ["a"])),
        actOk(terminal(5, "run_won")),
      ],
      replies: [toolReply("a"), toolReply("a")],
      config: { startingDeck: HARNESS },
    });
    expect(out.summary.outcome).toBe("won");
    const first = String(messagesAt(out.model, 0).at(-1)?.content);
    expect(first).toContain("## Setup\nThe harness chose your starting deck: label deck:glitched; label difficulty:0.");
    expect(first.indexOf("## Setup")).toBeLessThan(first.indexOf("## Observation"));
    const second = String(messagesAt(out.model, 1).at(-1)?.content);
    expect(second).not.toContain("## Setup");
    expect(second).toContain("## Observation");
  });

  it("confirms the deck when no difficulty chips are offered", async () => {
    const out = await run({
      waits: [deckScreen(1, ["deck:hearts", "back"])],
      acts: [actOk(deckScreen(2, ["confirm_deck", "back"])), actOk(makeObservation(3, ["a"])), actOk(terminal(4, "run_won"))],
      replies: [toolReply("a")],
      config: { startingDeck: HARNESS },
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.bridge.acts).toEqual(["deck:hearts", "confirm_deck", "a"]);
    expect(eventsOf(out, "setup")).toMatchObject([
      { actionId: "deck:hearts", reason: "first offered priority deck" },
      { actionId: "confirm_deck", reason: "no difficulty chips: confirm the deck" },
    ]);
    expect(String(messagesAt(out.model, 0).at(-1)?.content)).toContain(
      "## Setup\nThe harness chose your starting deck: label deck:hearts.",
    );
  });

  it("falls back to random_deck when no priority deck is offered, then the lowest difficulty when the configured one is null", async () => {
    const out = await run({
      waits: [deckScreen(1, ["deck:hearts", "random_deck", "back"])],
      acts: [
        actOk(deckScreen(2, ["difficulty:2", "difficulty:1", "back"])),
        actOk(makeObservation(3, ["a"])),
        actOk(terminal(4, "run_won")),
      ],
      replies: [toolReply("a")],
      config: { startingDeck: { mode: "harness", priority: ["glitched"], difficulty: null } },
    });
    expect(out.bridge.acts).toEqual(["random_deck", "difficulty:1", "a"]);
    expect(eventsOf(out, "setup")).toMatchObject([
      { actionId: "random_deck", reason: "no priority deck offered: random deck" },
      { actionId: "difficulty:1", reason: "no difficulty configured: lowest offered" },
    ]);
  });

  it("falls back to the first deck offered when no priority deck and no random_deck are offered", async () => {
    const out = await run({
      waits: [deckScreen(1, ["back", "deck:clubs", "deck:hearts"])],
      acts: [actOk(deckScreen(2, ["confirm_deck"])), actOk(makeObservation(3, ["a"])), actOk(terminal(4, "run_won"))],
      replies: [toolReply("a")],
      config: { startingDeck: { mode: "harness", priority: ["glitched"], difficulty: 0 } },
    });
    expect(out.bridge.acts).toEqual(["deck:clubs", "confirm_deck", "a"]);
  });

  it("stops with agent_error when the configured difficulty is not offered, and never takes the lowest chip", async () => {
    const out = await run({
      waits: [deckScreen(1, ["deck:hearts"])],
      acts: [actOk(deckScreen(2, ["difficulty:2", "difficulty:1"]))],
      replies: [],
      config: { startingDeck: { mode: "harness", priority: ["hearts"], difficulty: 4 } },
    });
    expect(out.summary.outcome).toBe("agent_error");
    expect(out.summary.message).toBe("configured difficulty 4 is not offered; offered: difficulty:2, difficulty:1");
    expect(out.bridge.acts).toEqual(["deck:hearts"]);
    expect(out.model.requests).toHaveLength(0);
  });

  it("stops with agent_error when a difficulty of 1 or more is configured and the deck screen offers no chips", async () => {
    const out = await run({
      waits: [deckScreen(1, ["deck:hearts"])],
      acts: [actOk(deckScreen(2, ["confirm_deck", "back"]))],
      replies: [],
      config: { startingDeck: { mode: "harness", priority: ["hearts"], difficulty: 2 } },
    });
    expect(out.summary.outcome).toBe("agent_error");
    expect(out.summary.message).toBe("configured difficulty 2 is not offered; offered: no difficulty chips");
    expect(out.bridge.acts).toEqual(["deck:hearts"]);
    expect(out.model.requests).toHaveLength(0);
  });

  it("confirms the deck when no difficulty chips are offered and none is configured", async () => {
    const out = await run({
      waits: [deckScreen(1, ["deck:hearts", "back"])],
      acts: [actOk(deckScreen(2, ["confirm_deck", "back"])), actOk(makeObservation(3, ["a"])), actOk(terminal(4, "run_won"))],
      replies: [toolReply("a")],
      config: { startingDeck: { mode: "harness", priority: ["hearts"], difficulty: null } },
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.bridge.acts).toEqual(["deck:hearts", "confirm_deck", "a"]);
    expect(eventsOf(out, "setup")[1]).toMatchObject({ reason: "no difficulty chips: confirm the deck" });
  });

  it("never takes back: a deck_selection that offers only back stops the run before the model", async () => {
    const out = await run({
      waits: [deckScreen(1, ["back"])],
      replies: [],
      config: { startingDeck: HARNESS },
    });
    expect(out.summary.outcome).toBe("agent_error");
    expect(out.summary.message).toBe("the harness found no deck to choose on deck_selection; offered: back");
    expect(out.bridge.acts).toEqual([]);
    expect(out.model.requests).toHaveLength(0);
  });

  it("stops with agent_error when the difficulty screen offers neither a difficulty nor confirm_deck", async () => {
    const out = await run({
      waits: [deckScreen(1, ["deck:hearts"])],
      acts: [actOk(deckScreen(2, ["deck:hearts"]))],
      replies: [],
      config: { startingDeck: HARNESS },
    });
    expect(out.summary.outcome).toBe("agent_error");
    expect(out.summary.message).toMatch(/difficulty or confirm_deck/);
    expect(out.bridge.acts).toEqual(["deck:hearts"]);
  });

  it("stops with agent_error after six setup actions in a row, without a seventh", async () => {
    const screen = deckScreen(2, ["deck:hearts", "difficulty:0"]);
    const out = await run({
      waits: [deckScreen(1, ["deck:hearts", "difficulty:0"])],
      acts: Array.from({ length: MAX_SETUP_ACTIONS_IN_A_ROW }, () => actOk(screen)),
      replies: [],
      config: { startingDeck: HARNESS },
    });
    expect(out.summary.outcome).toBe("agent_error");
    expect(out.summary.message).toMatch(/6 setup actions in a row/);
    expect(out.bridge.acts).toHaveLength(MAX_SETUP_ACTIONS_IN_A_ROW);
    expect(out.model.requests).toHaveLength(0);
  });

  it("stops with bridge_error when a setup act fails outright", async () => {
    const out = await run({
      waits: [deckScreen(1, ["deck:hearts"])],
      acts: [new Error("socket closed")],
      replies: [],
      config: { startingDeck: HARNESS },
    });
    expect(out.summary.outcome).toBe("bridge_error");
    expect(out.summary.message).toBe("socket closed");
  });

  it("names the refused setup action and the game's reason", async () => {
    const out = await run({
      waits: [deckScreen(1, ["deck:hearts"])],
      acts: [bridgeError("illegal_action", "not offered", { errorText: "No such deck" })],
      replies: [],
      config: { startingDeck: HARNESS },
    });
    expect(out.summary.outcome).toBe("agent_error");
    expect(out.summary.message).toBe("the harness could not take deck:hearts: illegal_action: No such deck");
  });

  it("in mode model, the model is asked on deck_selection and no setup event is emitted", async () => {
    const out = await run({
      waits: [deckScreen(1, ["deck:hearts", "deck:glitched"])],
      acts: [actOk(terminal(2, "run_won"))],
      replies: [toolReply("deck:glitched")],
      config: { startingDeck: { mode: "model", priority: [], difficulty: null } },
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.bridge.acts).toEqual(["deck:glitched"]);
    expect(out.model.requests).toHaveLength(1);
    expect(eventsOf(out, "setup")).toEqual([]);
    expect(String(messagesAt(out.model, 0).at(-1)?.content)).not.toContain("## Setup");
  });
});

describe("runAgentRun: choice history", () => {
  // An observation on a lucky charm reward screen, offering two charms.
  function charmScreen(seq: number): Observation {
    return makeObservation(seq, ["charm:0", "charm:1"], {
      phase: "event",
      decision: {
        phase: "event",
        prompt: "Choose a lucky charm.",
        actions: [
          { id: "charm:0", label: "Take Dream Catcher" },
          { id: "charm:1", label: "Take Shooting Star" },
        ],
        options: [
          { name: "Dream Catcher", text: "" },
          { name: "Shooting Star", text: "" },
        ],
        offers: [
          { kind: "charm", id: "4", name: "Dream Catcher" },
          { kind: "charm", id: "41", name: "Shooting Star" },
        ],
      },
    });
  }

  const HISTORY: ChoiceHistory = {
    runs: 4,
    stats: new Map([
      [
        "charm",
        new Map([
          ["Dream Catcher", { kind: "charm", name: "Dream Catcher", id: "4", offered: 6, taken: 5 }],
          ["Shooting Star", { kind: "charm", name: "Shooting Star", id: "41", offered: 2, taken: 0 }],
        ]),
      ],
    ]),
  };

  it("tells the model how often each choice was taken, and asks it to experiment", async () => {
    const out = await run({
      waits: [charmScreen(1)],
      acts: [actOk(terminal(2, "run_won"))],
      replies: [toolReply("charm:0")],
      choices: HISTORY,
    });
    const message = String(messagesAt(out.model, 0).at(-1)?.content);
    expect(message).toContain("## Choice history (Lucky Charm)");
    // The run's own screen is one of the offers, so Dream Catcher is offered 7 times now.
    expect(message).toContain("- Dream Catcher: offered 7 times, taken 5 times");
    expect(message).toContain("- Shooting Star: offered 3 times, never taken");
    expect(message).toContain("Experiment: prefer an option that has been taken rarely, or never.");
  });

  it("says nothing about the choices on a screen that offers none", async () => {
    const out = await run({
      waits: [makeObservation(1, ["hit", "stand"])],
      acts: [actOk(terminal(2, "run_won"))],
      replies: [toolReply("hit")],
      choices: HISTORY,
    });
    expect(String(messagesAt(out.model, 0).at(-1)?.content)).not.toContain("## Choice history");
  });

  it("counts the run's own picks, so the model sees them later in the run", async () => {
    const history: ChoiceHistory = { runs: 4, stats: new Map() };
    await run({
      waits: [charmScreen(1), charmScreen(2)],
      acts: [actOk(charmScreen(2)), actOk(terminal(3, "run_won"))],
      replies: [toolReply("charm:0"), toolReply("charm:0")],
      choices: history,
    });
    expect(history.stats.get("charm")?.get("Dream Catcher")).toMatchObject({ offered: 2, taken: 2 });
    expect(history.stats.get("charm")?.get("Shooting Star")).toMatchObject({ offered: 2, taken: 0 });
  });

  it("counts a refused choice as offered but not taken, as the scan of a past run does", async () => {
    const history: ChoiceHistory = { runs: 4, stats: new Map() };
    await run({
      waits: [charmScreen(1)],
      acts: [bridgeError("action_rejected", "no")],
      replies: [toolReply("charm:0")],
      choices: history,
    });
    expect(history.stats.get("charm")?.get("Dream Catcher")).toMatchObject({ offered: 1, taken: 0 });
    expect(history.stats.get("charm")?.get("Shooting Star")).toMatchObject({ offered: 1, taken: 0 });
  });

  it("hands the run's picks to the sink, so the runs to come count this one", async () => {
    const picked: ChoicePick[] = [];
    await run({
      waits: [charmScreen(1)],
      acts: [actOk(terminal(2, "run_won"))],
      replies: [toolReply("charm:1")],
      choices: HISTORY,
      onChoicePicks: (picks) => picked.push(...picks),
    });
    expect(picked).toEqual([
      { runId: "r1", kind: "charm", name: "Dream Catcher", id: "4", offered: true, taken: false, actionId: "charm:0" },
      { runId: "r1", kind: "charm", name: "Shooting Star", id: "41", offered: true, taken: true, actionId: "charm:1" },
    ]);
  });

  it("shows the choice history again after a summary replaced the history", async () => {
    // A long run summarises, and the history is replaced. The choice history must still be there afterwards.
    const out = await run({
      config: { summarizeAtTokens: 100, summaryMaxOutputTokens: 777 },
      waits: [charmScreen(1), charmScreen(2)],
      acts: [actOk(charmScreen(2)), actOk(terminal(3, "run_won"))],
      replies: [toolReply("charm:0", { promptTokens: 150 }), reply("A SUMMARY", 0, 9000), toolReply("charm:0")],
      choices: HISTORY,
    });
    const last = String(messagesAt(out.model, out.model.requests.length - 1).at(-1)?.content);
    expect(last).toContain("## Choice history (Lucky Charm)");
    // The run's own two screens are counted too: Dream Catcher was offered 6 times and taken 5 before, and the run
    // offered it twice more and took it once.
    expect(last).toContain("- Dream Catcher: offered 10 times, taken 7 times");
  });
});

describe("runAgentRun: the Secret Passage choice", () => {
  // The Secret Passage on the VIP Area: Split takes the Casino, and Stay keeps the VIP Area.
  function passageScreen(seq: number): Observation {
    return makeObservation(seq, ["event:1", "event:2"], {
      phase: "event",
      run: runState("vip_area", 1),
      decision: {
        phase: "event",
        prompt: "Choose one.",
        actions: [
          { id: "event:1", label: "Split" },
          { id: "event:2", label: "Stay the Course" },
        ],
        options: [
          { name: "Split", text: "" },
          { name: "Stay the Course", text: "" },
        ],
        offers: [
          { kind: "floor", id: "underground_casino", name: "Casino" },
          { kind: "floor", id: "vip_area", name: "VIP Area" },
        ],
      },
    });
  }

  it("counts Split as the other floor, offered and taken, when Split is taken", async () => {
    const history: ChoiceHistory = { runs: 4, stats: new Map() };
    await run({
      waits: [passageScreen(1)],
      acts: [actOk(terminal(2, "run_won"))],
      replies: [toolReply("event:1")],
      choices: history,
    });
    expect(history.stats.get("floor")?.get("Casino")).toMatchObject({ offered: 1, taken: 1 });
    expect(history.stats.get("floor")?.get("VIP Area")).toBeUndefined();
  });

  it("counts nothing for Stay when Stay is taken, and the other floor as offered but not taken", async () => {
    const history: ChoiceHistory = { runs: 4, stats: new Map() };
    await run({
      waits: [passageScreen(1)],
      acts: [actOk(terminal(2, "run_won"))],
      replies: [toolReply("event:2")],
      choices: history,
    });
    expect(history.stats.get("floor")?.get("Casino")).toMatchObject({ offered: 1, taken: 0 });
    expect(history.stats.get("floor")?.get("VIP Area")).toBeUndefined();
  });

  it("shows the model the counts of the floor Stay keeps, which the screen does not add to", async () => {
    const history: ChoiceHistory = {
      runs: 4,
      stats: new Map([
        [
          "floor",
          new Map([["VIP Area", { kind: "floor", name: "VIP Area", id: "vip_area", offered: 3, taken: 1 }]]),
        ],
      ]),
    };
    const out = await run({
      waits: [passageScreen(1)],
      acts: [actOk(terminal(2, "run_won"))],
      replies: [toolReply("event:2")],
      choices: history,
    });
    const message = String(messagesAt(out.model, 0).at(-1)?.content);
    expect(message).toContain("## Choice history (Floor)");
    expect(message).toContain("- Casino: offered once, never taken");
    expect(message).toContain("- VIP Area: offered 3 times, taken once");
  });
});

describe("runAgentRun: tool answers", () => {
  function callOf(actionId: string, id = "call-1", name = "choose_action"): ToolCall {
    return { id, name, arguments: JSON.stringify({ actionId }) };
  }

  it("acts on a valid choose_action call and answers it with a tool message", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a", "b"])],
      replies: [toolReply("a"), toolReply("b")],
      acts: [
        actOk(makeObservation(2, ["a", "b"]), [{ kind: "dialogue", text: "one" }]),
        actOk(terminal(3, "run_won")),
      ],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.bridge.acts).toEqual(["a", "b"]);

    const first = requestAt(out.model, 0);
    expect(first.tools).toEqual([chooseActionTool(false), viewCardsTool()]);
    expect(String(first.messages.at(-1)?.content).endsWith(
      "Call choose_action exactly once with one of decision.actions[].id.",
    )).toBe(true);

    const second = messagesAt(out.model, 1);
    expect(second.map((message) => message.role)).toEqual(["system", "user", "assistant", "tool", "user"]);
    expect(at(second, 2)).toEqual({
      role: "assistant",
      content: "",
      toolCalls: [{ id: "call-1", name: "choose_action", arguments: '{"actionId":"a"}' }],
    });
    expect(at(second, 3)).toEqual({
      role: "tool",
      content: "## Result\nAccepted: a (label a)\n- one",
      toolName: "choose_action",
      toolCallId: "call-1",
    });
    expect(at(second, 4).content).not.toContain("## Result");
    expect(at(second, 4).content).toContain("## Observation");
    expect(out.recorder.turns[0]?.toolCalls).toEqual([
      { name: "choose_action", arguments: '{"actionId":"a"}' },
    ]);
  });

  it("re-asks an answer whose actionId is not offered", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a", "b"])],
      replies: [toolReply("zzz"), toolReply("b")],
      acts: [actOk(terminal(2, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.summary.reAsks).toBe(1);
    expect(out.bridge.acts).toEqual(["b"]);
    expect(messagesAt(out.model, 1).slice(-3)).toEqual([
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "call-1", name: "choose_action", arguments: '{"actionId":"zzz"}' }],
      },
      { role: "tool", content: 'Not executed: actionId "zzz" is not offered.', toolName: "choose_action", toolCallId: "call-1" },
      {
        role: "user",
        content:
          'Your answer was invalid: actionId "zzz" is not offered. Valid ids: a, b. Call choose_action exactly once with one of them.',
      },
    ]);
    expect(out.recorder.turns.map((turn) => [turn.attempt, turn.parseError, turn.chosenActionId])).toEqual([
      [1, 'actionId "zzz" is not offered.', null],
      [2, null, "b"],
    ]);
  });

  it("re-asks a non-empty reply that made no call, without a tool result", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a"])],
      replies: [reply("I choose a"), toolReply("a")],
      acts: [actOk(terminal(2, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.summary.reAsks).toBe(1);
    expect(messagesAt(out.model, 1).slice(-2)).toEqual([
      { role: "assistant", content: "I choose a" },
      {
        role: "user",
        content:
          "Your answer was invalid: the answer contained no tool call. Valid ids: a. Call choose_action exactly once with one of them.",
      },
    ]);
    expect(out.recorder.turns[0]?.parseError).toBe("the answer contained no tool call.");
  });

  it("resends the identical request for a reply with no call and empty content", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a"])],
      replies: [reply(""), toolReply("a")],
      acts: [actOk(terminal(2, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.summary.reAsks).toBe(1);
    expect(messagesAt(out.model, 1)).toEqual(messagesAt(out.model, 0));
    expect(out.recorder.turns[0]?.parseError).toBe("the answer was empty.");
  });

  it("re-asks two calls without acting, answering both", async () => {
    const twoCalls: ChatResult = {
      ...toolReply("a"),
      toolCalls: [callOf("a", "call-1"), callOf("b", "call-2")],
    };
    const out = await run({
      waits: [makeObservation(1, ["a", "b"])],
      replies: [twoCalls, toolReply("b")],
      acts: [actOk(terminal(2, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.summary.reAsks).toBe(1);
    expect(out.bridge.acts).toEqual(["b"]);
    const second = messagesAt(out.model, 1);
    expect(second.map((message) => message.role)).toEqual(["system", "user", "assistant", "tool", "tool", "user"]);
    const error = "the answer contained 2 tool calls; call choose_action exactly once.";
    expect(at(second, 3)).toMatchObject({ role: "tool", content: `Not executed: ${error}`, toolCallId: "call-1" });
    expect(at(second, 4)).toMatchObject({ role: "tool", content: `Not executed: ${error}`, toolCallId: "call-2" });
    expect(at(second, 5).content).toBe(
      `Your answer was invalid: ${error} Valid ids: a, b. Call choose_action exactly once with one of them.`,
    );
  });

  it("answers a refused act with its result in the tool message", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a", "b"]), makeObservation(2, ["a", "b"])],
      replies: [toolReply("a"), toolReply("b")],
      acts: [bridgeError("action_rejected", "refused", { errorText: "nope" }), actOk(terminal(3, "run_won"))],
    });
    expect(out.summary.rejections).toBe(1);
    expect(at(messagesAt(out.model, 1), 3)).toEqual({
      role: "tool",
      content: "## Result\nRefused (action_rejected): nope\n- (no messages)",
      toolName: "choose_action",
      toolCallId: "call-1",
    });
    expect(out.recorder.turns[0]?.act).toEqual({ result: "action_rejected", error: "nope" });
  });

  it("answers a timed-out act with the timeout result in the tool message before the stall waits", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a"]), makeObservation(2, ["a"]), terminal(3, "run_won")],
      replies: [toolReply("a"), toolReply("a")],
      acts: [bridgeError("timeout", "slow"), actOk(terminal(3, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.bridge.waitTimeouts).toEqual([undefined, STALL_WAIT_MS]);
    expect(at(messagesAt(out.model, 1), 3)).toEqual({
      role: "tool",
      content: "## Result\nThe action timed out; waiting for the game to settle.",
      toolName: "choose_action",
      toolCallId: "call-1",
    });
  });

  it("offers the memory field and puts the ops' result in the tool message when memory is on", async () => {
    const store = MemoryStore.open(":memory:", { maxTextChars: 2000 });
    const out = await run({
      memory: { store, runId: "run-test" },
      waits: [makeObservation(1, ["a"])],
      replies: [
        toolReply("a", {
          memory: [{ op: "save", path: "note", title: "Note", text: "n", conditions: [] }],
        }),
        toolReply("a"),
      ],
      acts: [actOk(makeObservation(2, ["a"])), actOk(terminal(3, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(requestAt(out.model, 0).tools).toEqual([chooseActionTool(true), viewCardsTool()]);
    expect(at(messagesAt(out.model, 1), 3).content).toBe(
      "## Result\nAccepted: a (label a)\n- (no messages)\n\n## Memory\n- saved note",
    );
    expect(store.get("note")?.text).toBe("n");
  });

  it("carries the tool and the summary note in tool-mode summary requests, and repeats the act in the reset", async () => {
    const out = await run({
      config: { summarizeAtTokens: 100, summaryMaxOutputTokens: 777 },
      waits: [makeObservation(1, ["a", "b"])],
      replies: [toolReply("a", { promptTokens: 150 }), reply("A SUMMARY", 0, 9000), toolReply("b")],
      acts: [
        actOk(makeObservation(2, ["a", "b"]), [{ kind: "dialogue", text: "one" }]),
        actOk(terminal(3, "run_won")),
      ],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.recorder.turns.map((turn) => turn.kind)).toEqual(["move", "summary", "move"]);
    const summary = requestAt(out.model, 1);
    expect(summary.tools).toEqual([chooseActionTool(false), viewCardsTool()]);
    expect(summary.maxOutputTokens).toBe(777);
    expect(summary.messages.at(-1)).toEqual({
      role: "user",
      content: `${SUMMARY_PROMPT}\n\n${SUMMARY_TOOL_NOTE}`,
    });
    const reset = String(messagesAt(out.model, 2).at(-1)?.content);
    expect(reset).toContain("## Summary of the run so far\n\nA SUMMARY\n\n## Result\nAccepted: a (label a)\n- one\n\n## Observation\n");
  });

  it("treats a summary that calls the tool as invalid, answers the call, and retries without repeating the instruction", async () => {
    const out = await run({
      config: { summarizeAtTokens: 100, summaryMaxOutputTokens: 777 },
      waits: [makeObservation(1, ["a", "b"])],
      replies: [
        toolReply("a", { promptTokens: 150 }),
        toolReply("a"),
        reply("A SUMMARY", 0, 9000),
        toolReply("b"),
      ],
      acts: [
        actOk(makeObservation(2, ["a", "b"]), [{ kind: "dialogue", text: "one" }]),
        actOk(terminal(3, "run_won")),
      ],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.recorder.turns.map((turn) => [turn.kind, turn.parseError])).toEqual([
      ["move", null],
      ["summary", "the summary called a tool."],
      ["summary", null],
      ["move", null],
    ]);
    expect(out.recorder.turns[1]?.toolCalls).toEqual([{ name: "choose_action", arguments: '{"actionId":"a"}' }]);

    const retry = messagesAt(out.model, 2);
    expect(retry.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "user",
      "assistant",
      "tool",
      "user",
    ]);
    expect(at(retry, 5)).toMatchObject({
      role: "assistant",
      toolCalls: [{ id: "call-1", name: "choose_action", arguments: '{"actionId":"a"}' }],
    });
    expect(at(retry, 6)).toEqual({
      role: "tool",
      content: "No tool is available in a summary. Write the summary as plain text.",
      toolName: "choose_action",
      toolCallId: "call-1",
    });
    expect(at(retry, 7)).toEqual({ role: "user", content: SUMMARY_TOOL_RETRY_NOTE });
    // The instruction is in the history once; the retry note does not repeat it.
    expect(retry.filter((message) => message.content.includes(SUMMARY_PROMPT))).toHaveLength(1);
    expect(out.recorder.turns[2]?.appended).toEqual([{ role: "user", content: SUMMARY_TOOL_RETRY_NOTE }]);
  });

  it("stops with agent_error when a summary keeps calling the tool", async () => {
    const out = await run({
      config: { summarizeAtTokens: 100, maxInvalidRetries: 0 },
      waits: [makeObservation(1, ["a"])],
      replies: [toolReply("a", { promptTokens: 150 }), toolReply("a")],
      acts: [actOk(makeObservation(2, ["a"]))],
    });
    expect(out.summary.outcome).toBe("agent_error");
    expect(out.summary.message).toBe("no summary after 1 requests: the summary called a tool.");
    expect(out.summary.summaries).toBe(0);
  });

  it("asks the final turn with the tool, records the choice, and never acts on it", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a"])],
      replies: [toolReply("a"), toolReply("rejoice")],
      acts: [actOk(terminal(2, "run_won"), [{ kind: "dialogue", text: "one" }])],
      finalTurn: "The run is over: you {outcome}. Look back.",
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.summary.decisions).toBe(1);
    expect(out.bridge.acts).toEqual(["a"]);
    expect(requestAt(out.model, 1).tools).toEqual([chooseActionTool(false), viewCardsTool()]);
    expect(out.recorder.turns.map((turn) => turn.kind)).toEqual(["move", "final"]);
    expect(out.recorder.turns[1]).toMatchObject({
      content: null,
      chosenActionId: "rejoice",
      parseError: null,
      act: { result: "not_attempted" },
      toolCalls: [{ name: "choose_action", arguments: '{"actionId":"rejoice"}' }],
    });
  });

  it("answers the final turn's call with a tool result, then asks once more through the tool when a memory op failed", async () => {
    const store = MemoryStore.open(":memory:", { maxTextChars: 2000 });
    const out = await run({
      memory: { store, runId: "run-test" },
      waits: [makeObservation(1, ["a"])],
      replies: [
        toolReply("a"),
        toolReply("rejoice", { memory: [{ op: "delete", path: "nope" }] }),
        toolReply("rejoice"),
      ],
      acts: [actOk(terminal(2, "run_won"))],
      finalTurn: "The run is over: you {outcome}. Look back.",
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.summary.reAsks).toBe(1);
    expect(out.bridge.acts).toEqual(["a"]);
    const reask = messagesAt(out.model, 2);
    expect(reask.slice(-3)).toEqual([
      {
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "call-1",
            name: "choose_action",
            arguments: '{"actionId":"rejoice","memory":[{"op":"delete","path":"nope"}]}',
          },
        ],
      },
      {
        role: "tool",
        content:
          'Recorded: rejoice (Rejoice). The game is not acted on.\n\n## Memory\n- error in op 1: no memory at "nope"',
        toolName: "choose_action",
        toolCallId: "call-1",
      },
      {
        role: "user",
        content:
          'Some of your memory operations failed:\n- error in op 1: no memory at "nope"\nCall choose_action again with actionId "rejoice" and the corrected memory operations.',
      },
    ]);
    expect(out.recorder.turns.map((turn) => turn.kind)).toEqual(["move", "final", "final"]);
  });
});

describe("runAgentRun: view_cards", () => {
  function chooseCallOf(actionId: string, id = "choose-1"): ToolCall {
    return { id, name: "choose_action", arguments: JSON.stringify({ actionId }) };
  }

  function viewCallOf(pile: string, id = "view-1"): ToolCall {
    return { id, name: "view_cards", arguments: JSON.stringify({ pile }) };
  }

  // A reply of view_cards calls alone, one per pile named.
  function viewReply(...piles: string[]): ChatResult {
    return { ...toolReply("a"), toolCalls: piles.map((pile, index) => viewCallOf(pile, `view-${String(index + 1)}`)) };
  }

  // A card as view_cards lists it: its id, name, suit, value and x. The defaults are left out.
  function plain(id: string): object {
    return { id, name: `card ${id}`, suit: "hearts", value: 5, x: 1 };
  }

  function pileText(heading: string, cards: object[]): string {
    return `## ${heading}\n\`\`\`json\n${JSON.stringify(cards)}\n\`\`\``;
  }

  // A screen on the first encounter of a run, with the given cards in the player's draw pile.
  function drawScreen(seq: number, ids: string[]): Observation {
    return makeObservation(seq, ["a", "b"], {
      encounter: encounterState({ player: sideState({ drawPile: ids.map((id) => cardView(id)), drawCount: ids.length }) }),
    });
  }

  it("shows the pile a view_cards call asks for as its tool result, asks again, and counts no invalid answer", async () => {
    const out = await run({
      waits: [drawScreen(1, ["p1"])],
      replies: [viewReply("draw_pile"), toolReply("a")],
      acts: [actOk(terminal(2, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.summary.reAsks).toBe(0);
    expect(out.bridge.acts).toEqual(["a"]);
    const text = pileText("Draw pile (1 card, sorted, not in draw order)", [plain("p1")]);
    expect(out.recorder.turns.map((turn) => [turn.kind, turn.parseError, turn.chosenActionId])).toEqual([
      ["move", null, null],
      ["move", null, "a"],
    ]);
    expect(out.recorder.turns[0]).toMatchObject({ act: { result: "not_attempted" }, toolResults: [text] });
    const second = messagesAt(out.model, 1);
    expect(second.map((message) => message.role)).toEqual(["system", "user", "assistant", "tool"]);
    expect(at(second, 2)).toEqual({ role: "assistant", content: "", toolCalls: [viewCallOf("draw_pile")] });
    expect(at(second, 3)).toEqual({ role: "tool", content: text, toolName: "view_cards", toolCallId: "view-1" });
    expect(out.logs).toContain("viewed draw_pile (1 card)");
  });

  it("gives a view_cards call with a bad pile the reason as its result, and the round goes on", async () => {
    const out = await run({
      config: { maxInvalidRetries: 0 },
      waits: [drawScreen(1, ["p1"])],
      replies: [viewReply("hand", "draw_pile"), toolReply("a")],
      acts: [actOk(terminal(2, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.summary.reAsks).toBe(0);
    const second = messagesAt(out.model, 1);
    expect(at(second, 3)).toEqual({
      role: "tool",
      content: "Not executed: the view_cards pile must be one of sleeve, draw_pile, discard_pile, deck, opponent_draw_pile, opponent_discard_pile, opponent_deck.",
      toolName: "view_cards",
      toolCallId: "view-1",
    });
    expect(at(second, 4).content).toBe(pileText("Draw pile (1 card, sorted, not in draw order)", [plain("p1")]));
    expect(out.logs).toContain(
      "view refused: the view_cards pile must be one of sleeve, draw_pile, discard_pile, deck, opponent_draw_pile, opponent_discard_pile, opponent_deck.",
    );
  });

  it("refuses a hidden draw pile and a deck outside a run, each with its reason, and the round goes on", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a", "b"], { encounter: encounterState({ player: sideState({ drawPile: null }) }) })],
      replies: [viewReply("draw_pile", "deck"), toolReply("a")],
      acts: [actOk(terminal(2, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    const second = messagesAt(out.model, 1);
    expect(at(second, 3).content).toBe("Not executed: the draw pile is hidden right now, so it cannot be viewed.");
    expect(at(second, 4).content).toBe("Not executed: the deck is not shown: no run is in progress.");
  });

  it("shows the discard piles of both sides as views, with no sorting note or shuffle line", async () => {
    const out = await run({
      waits: [
        makeObservation(1, ["a", "b"], {
          encounter: encounterState({
            player: sideState({ discardPile: [cardView("d1"), cardView("d2")] }),
            opponentSide: sideState({ discardPile: [] }),
          }),
        }),
      ],
      replies: [viewReply("discard_pile", "opponent_discard_pile"), toolReply("a")],
      acts: [actOk(terminal(2, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    const second = messagesAt(out.model, 1);
    expect(at(second, 3).content).toBe(pileText("Discard pile (2 cards)", [plain("d2"), plain("d1")]));
    expect(at(second, 4).content).toBe(pileText("Opponent discard pile (0 cards)", []));
    expect(out.logs).toContain("viewed discard_pile (2 cards)");
    expect(out.logs).toContain("viewed opponent_discard_pile (0 cards)");
  });

  it("shows the sleeve as a view in the hand's order, and the round goes on past a refused deck", async () => {
    const out = await run({
      waits: [
        makeObservation(1, ["a", "b"], {
          encounter: encounterState({ player: sideState({ hand: [cardView("h2"), cardView("h1")] }) }),
        }),
      ],
      replies: [viewReply("sleeve", "deck"), toolReply("a")],
      acts: [actOk(terminal(2, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    const second = messagesAt(out.model, 1);
    expect(at(second, 3).content).toBe(pileText("Sleeve (2 cards)", [plain("h2"), plain("h1")]));
    expect(at(second, 4).content).toBe("Not executed: the deck is not shown: no run is in progress.");
    expect(out.logs).toContain("viewed sleeve (2 cards)");
  });

  it("refuses the sleeve outside an encounter, with its reason", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a", "b"])],
      replies: [viewReply("sleeve"), toolReply("a")],
      acts: [actOk(terminal(2, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(at(messagesAt(out.model, 1), 3).content).toBe("Not executed: the sleeve is shown only during an encounter.");
  });

  it("refuses the discard piles outside an encounter, each with its reason, and the round goes on", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a", "b"])],
      replies: [viewReply("discard_pile", "opponent_discard_pile"), toolReply("a")],
      acts: [actOk(terminal(2, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    const second = messagesAt(out.model, 1);
    expect(at(second, 3).content).toBe("Not executed: the discard pile is shown only during an encounter.");
    expect(at(second, 4).content).toBe("Not executed: the opponent discard pile is shown only during an encounter.");
  });

  it("does not count views-only rounds toward maxInvalidRetries", async () => {
    const out = await run({
      config: { maxInvalidRetries: 0 },
      waits: [drawScreen(1, ["p1"])],
      replies: [viewReply("draw_pile"), viewReply("draw_pile"), toolReply("a")],
      acts: [actOk(terminal(2, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.summary.reAsks).toBe(0);
    expect(out.model.requests).toHaveLength(3);
    expect(out.recorder.turns.map((turn) => turn.parseError)).toEqual([null, null, null]);
  });

  it("answers an act and its view calls in call order, reading the views from the observation the act settles on", async () => {
    const out = await run({
      waits: [drawScreen(1, ["p1"])],
      replies: [{ ...toolReply("a"), toolCalls: [chooseCallOf("a"), viewCallOf("draw_pile")] }, toolReply("b")],
      acts: [actOk(drawScreen(2, ["p2"])), actOk(terminal(3, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.bridge.acts).toEqual(["a", "b"]);
    const second = messagesAt(out.model, 1);
    expect(second.map((message) => message.role)).toEqual(["system", "user", "assistant", "tool", "tool", "user"]);
    const chooseText = "## Result\nAccepted: a (label a)\n- (no messages)";
    expect(at(second, 3)).toEqual({ role: "tool", content: chooseText, toolName: "choose_action", toolCallId: "choose-1" });
    const text = pileText("Draw pile (1 card, sorted, not in draw order)", [plain("p2")]);
    expect(at(second, 4)).toEqual({ role: "tool", content: text, toolName: "view_cards", toolCallId: "view-1" });
    expect(out.recorder.turns[0]?.toolResults).toEqual([chooseText, text]);
  });

  it("reads the views of a refused act from the observation the decision was asked on", async () => {
    const out = await run({
      waits: [drawScreen(1, ["p1"]), drawScreen(2, ["p9"])],
      replies: [{ ...toolReply("a"), toolCalls: [chooseCallOf("a"), viewCallOf("draw_pile")] }, toolReply("b")],
      acts: [bridgeError("action_rejected", "refused", { errorText: "nope" }), actOk(terminal(3, "run_won"))],
    });
    expect(out.summary.rejections).toBe(1);
    const second = messagesAt(out.model, 1);
    expect(at(second, 4).content).toBe(pileText("Draw pile (1 card, sorted, not in draw order)", [plain("p1")]));
  });

  it("reads the views of a timed-out act from the observation the decision was asked on, before the stall waits", async () => {
    const out = await run({
      waits: [drawScreen(1, ["p1"]), drawScreen(2, ["p9"]), terminal(3, "run_won")],
      replies: [{ ...toolReply("a"), toolCalls: [chooseCallOf("a"), viewCallOf("draw_pile")] }, toolReply("a")],
      acts: [bridgeError("timeout", "slow"), actOk(terminal(3, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    const second = messagesAt(out.model, 1);
    expect(at(second, 3).content).toBe("## Result\nThe action timed out; waiting for the game to settle.");
    expect(at(second, 4).content).toBe(pileText("Draw pile (1 card, sorted, not in draw order)", [plain("p1")]));
  });

  it("records no tool results for a reply that made no view call", async () => {
    const out = await run({
      waits: [drawScreen(1, ["p1"])],
      replies: [toolReply("a")],
      acts: [actOk(terminal(2, "run_won"))],
    });
    expect(out.recorder.turns[0]).not.toHaveProperty("toolResults");
  });

  it("answers the final turn's view calls from the final observation, after the recorded choice", async () => {
    const ended = makeObservation(2, [], {
      phase: "run_won",
      decision: null,
      run: runState("Floor 1", 1, { deck: [cardView("c9")] }),
    });
    const out = await run({
      waits: [drawScreen(1, ["p1"])],
      replies: [
        toolReply("a"),
        { ...toolReply("rejoice"), toolCalls: [chooseCallOf("rejoice", "final-choose"), viewCallOf("deck", "final-view")] },
      ],
      acts: [actOk(ended)],
      finalTurn: "The run is over: you {outcome}. Look back.",
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.bridge.acts).toEqual(["a"]);
    expect(out.recorder.turns.at(-1)).toMatchObject({
      kind: "final",
      chosenActionId: "rejoice",
      act: { result: "not_attempted" },
    });
    expect(out.recorder.turns.at(-1)?.toolResults).toEqual([
      "Recorded: rejoice (Rejoice). The game is not acted on.",
      pileText("Deck (1 card)", [plain("c9")]),
    ]);
  });
});

describe("runAgentRun: decks and draw piles shown", () => {
  // A screen on an encounter of the run: the run's deck, the foe's deck, the player's hand, both draw piles and both
  // discard piles hold one card each.
  function encounterScreen(seq: number, encounterCount: number): Observation {
    return makeObservation(seq, ["a", "b"], {
      run: runState("Floor 1", encounterCount, { deck: [cardView("c1")] }),
      encounter: encounterState({
        opponent: { name: "Foe", roomId: "foe", standsAt: null, deck: [cardView("o1")] },
        player: sideState({
          hand: [cardView("h1")],
          drawPile: [cardView("p1")],
          discardPile: [cardView("d1")],
          drawCount: 1,
        }),
        opponentSide: sideState({ drawPile: [cardView("q1")], discardPile: [cardView("e1")], drawCount: 1 }),
      }),
    });
  }

  function lastContentAt(model: ScriptedModel, index: number): string {
    return String(messagesAt(model, index).at(-1)?.content);
  }

  it("shows the decks and the sleeve on the run's first move and on each new encounter, and no pile", async () => {
    const out = await run({
      waits: [encounterScreen(1, 1)],
      replies: [toolReply("a"), toolReply("a"), toolReply("a")],
      acts: [actOk(encounterScreen(2, 1)), actOk(encounterScreen(3, 2)), actOk(terminal(4, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(lastContentAt(out.model, 0)).toContain('"deck":[{"id":"c1"');
    expect(lastContentAt(out.model, 0)).toContain('"deck":[{"id":"o1"');
    expect(lastContentAt(out.model, 0)).toContain('"hand":[{"id":"h1"');
    // The same encounter again: the decks and the sleeve are not sent a second time.
    expect(lastContentAt(out.model, 1)).not.toContain('"deck"');
    expect(lastContentAt(out.model, 1)).not.toContain('"hand":[{"id":"h1"');
    // A new encounter shows the decks and the sleeve again.
    expect(lastContentAt(out.model, 2)).toContain('"deck":[{"id":"c1"');
    expect(lastContentAt(out.model, 2)).toContain('"hand":[{"id":"h1"');
    for (let index = 0; index < out.model.requests.length; index += 1) {
      expect(lastContentAt(out.model, index)).not.toContain('"drawPile"');
      expect(lastContentAt(out.model, index)).not.toContain('"discardPile"');
      expect(lastContentAt(out.model, index)).not.toContain("drawCount");
    }
  });

  it("shows the decks, the draw piles and the discard piles on the first move after a summary", async () => {
    const out = await run({
      config: { summarizeAtTokens: 100 },
      waits: [encounterScreen(1, 1)],
      replies: [toolReply("a", { promptTokens: 150 }), reply("A SUMMARY", 0, 9000), toolReply("a")],
      acts: [actOk(encounterScreen(2, 1)), actOk(terminal(3, "run_won"))],
    });
    expect(out.summary.summaries).toBe(1);
    const reset = lastContentAt(out.model, 2);
    expect(reset).toContain('"deck":[{"id":"c1"');
    expect(reset).toContain('"drawPile":[{"id":"p1"');
    expect(reset).toContain('"drawPile":[{"id":"q1"');
    expect(reset).toContain('"discardPile":[{"id":"d1"');
    expect(reset).toContain('"discardPile":[{"id":"e1"');
    expect(reset).toContain('"hand":[{"id":"h1"');
    expect(reset).not.toContain("drawCount");
  });

  describe("the run's deck on the first move with a run", () => {
    const HARNESS_START = { mode: "harness" as const, priority: ["glitched"], difficulty: 0 };

    // The title screen has no run. The harness answers the deck and difficulty screens itself.
    function titleScreen(seq: number): Observation {
      return makeObservation(seq, ["new_game"], { phase: "title" });
    }

    function setupScreen(seq: number, actionIds: readonly string[]): Observation {
      return makeObservation(seq, actionIds, {
        phase: "deck_selection",
        decision: {
          phase: "deck_selection",
          prompt: "Choose a deck",
          actions: actionIds.map((id) => ({ id, label: `label ${id}` })),
        },
      });
    }

    // A screen with a run that is on no encounter.
    function runScreen(seq: number, actionIds: readonly string[]): Observation {
      return makeObservation(seq, actionIds, { run: runState("Floor 1", 1, { deck: [cardView("c1")] }) });
    }

    it("shows the run's deck on the first move with a run, after the title screen and the harness's setup", async () => {
      const out = await run({
        config: { startingDeck: HARNESS_START },
        waits: [titleScreen(1)],
        replies: [toolReply("new_game"), toolReply("a")],
        acts: [
          actOk(setupScreen(2, ["deck:glitched", "back"])),
          actOk(setupScreen(3, ["difficulty:0"])),
          actOk(runScreen(4, ["a"])),
          actOk(terminal(5, "run_won")),
        ],
      });
      expect(out.summary.outcome).toBe("won");
      expect(out.model.requests).toHaveLength(2);
      expect(lastContentAt(out.model, 0)).not.toContain('"deck"');
      expect(lastContentAt(out.model, 1)).toContain("## Setup");
      expect(lastContentAt(out.model, 1)).toContain('"deck":[{"id":"c1"');
    });

    it("does not show the run's deck again on a later move with a run that starts no encounter", async () => {
      const out = await run({
        waits: [runScreen(1, ["a"])],
        replies: [toolReply("a"), toolReply("a")],
        acts: [actOk(runScreen(2, ["a"])), actOk(terminal(3, "run_won"))],
      });
      expect(out.summary.outcome).toBe("won");
      expect(lastContentAt(out.model, 0)).toContain('"deck":[{"id":"c1"');
      expect(lastContentAt(out.model, 1)).not.toContain('"deck"');
    });

    it("a summary due before the run's first move shows the deck in its reset, and the moves after it do not", async () => {
      const out = await run({
        config: { summarizeAtTokens: 100, startingDeck: HARNESS_START },
        waits: [titleScreen(1)],
        replies: [
          toolReply("new_game", { promptTokens: 150 }),
          reply("A SUMMARY", 0, 9000),
          toolReply("a"),
          toolReply("a"),
        ],
        acts: [
          actOk(setupScreen(2, ["deck:glitched", "back"])),
          actOk(setupScreen(3, ["difficulty:0"])),
          actOk(runScreen(4, ["a"])),
          actOk(runScreen(5, ["a"])),
          actOk(terminal(6, "run_won")),
        ],
      });
      expect(out.summary.summaries).toBe(1);
      expect(lastContentAt(out.model, 2)).toContain("A SUMMARY");
      expect(lastContentAt(out.model, 2)).toContain('"deck":[{"id":"c1"');
      expect(lastContentAt(out.model, 3)).not.toContain('"deck"');
    });
  });
});

describe("prompt token estimate", () => {
  it("is the history's characters divided by 4", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: "12345678" },
      { role: "user", content: "abcd" },
      { role: "assistant", content: "ab", reasoning: "cdef" },
    ];
    expect(estimatePromptTokens(messages)).toBe(4);
  });

  it("uses the provider's count when it is positive, else the estimate", () => {
    const messages: ChatMessage[] = [{ role: "system", content: "12345678" }];
    expect(promptTokensOf(reply("x", 0, 42), messages)).toBe(42);
    expect(promptTokensOf(reply("x", 0, 0), messages)).toBe(2);
  });
});
