import { describe, expect, it } from "vitest";
import type { ChatMessage, ChatModel, ChatRequest, ChatResult, ToolCall } from "../chat/types.js";
import type { ActResult, Observation, RunState } from "../protocol/index.js";
import type { AgentConfig } from "./config.js";
import { buildMoveSchema, SUMMARY_TOOL_NOTE, SUMMARY_TOOL_RETRY_NOTE } from "./prompt.js";
import { chooseActionTool, viewCardsTool } from "./tool.js";
import {
  estimatePromptTokens,
  MAX_SETUP_ACTIONS_IN_A_ROW,
  promptTokensOf,
  runAgentRun,
  STALL_WAIT_MS,
  type AgentMemory,
  type RunSummary,
} from "./loop.js";
import type { ViewerEventBody } from "../viewer/events.js";
import { MemoryStore } from "../memory/store.js";
import type { ChoiceHistory } from "../choices/history.js";
import type { ChoicePick } from "../logs/store.js";
import {
  FakeBridge,
  MemoryRecorder,
  RecordingSink,
  ScriptedModel,
  type ScriptedReply,
  actOk,
  bridgeError,
  cardView,
  encounterState,
  makeObservation,
  sideState,
  reply,
  runState,
  terminal,
  testConfig,
  toolReply,
} from "./test-support.js";

const ANSWER_A = '{"actionId":"a"}';
const ANSWER_B = '{"actionId":"b"}';
const SYSTEM = "SYSTEM PROMPT";
const SUMMARY_PROMPT = "SUMMARIZE NOW";
const SUMMARY_MEMORY_PROMPT = "WRITE MEMORY FIRST";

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
  const summary = await runAgentRun({
    viewer,
    bridge,
    model: model ?? scripted,
    config: testConfig({ maxDecisions: 100, ...script.config }),
    systemPrompt: SYSTEM,
    summaryPrompt: SUMMARY_PROMPT,
    summaryMemoryPrompt: SUMMARY_MEMORY_PROMPT,
    finalTurnPrompt: script.finalTurn ?? null,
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
      replies: [reply(ANSWER_A), reply(ANSWER_A)],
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
      replies: [reply(ANSWER_A), reply(ANSWER_B), reply(ANSWER_A)],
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
        'Answer with one JSON object: {"actionId": <one of decision.actions[].id>}.',
    );

    const second = messagesAt(out.model, 1);
    expect(second.slice(0, first.length)).toEqual(first);
    expect(second.slice(first.length)).toEqual([{ role: "assistant", content: ANSWER_A }, expect.anything()]);
    expect(at(second, 3).content).toContain("## Result\nAccepted: a (label a)\n- one\n\n## Observation\n");

    const third = messagesAt(out.model, 2);
    expect(third.slice(0, second.length)).toEqual(second);
    expect(third.map((message) => message.role)).toEqual(["system", "user", "assistant", "user", "assistant", "user"]);
    expect(at(third, 5).content).toContain("## Result\nAccepted: b (label b)\n- phase encounter -> run_won\n\n## Observation\n");
    expect(out.recorder.turns.map((turn) => turn.historyLength)).toEqual([2, 4, 6]);
  });

  it("reports a refused action in the next Result section and asks again on a fresh observation", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a", "b"]), makeObservation(2, ["a", "b"])],
      replies: [reply(ANSWER_A), reply(ANSWER_B)],
      acts: [bridgeError("action_rejected", "refused", { errorText: "nope" }), actOk(terminal(3, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.summary.rejections).toBe(1);
    expect(out.bridge.waitTimeouts).toEqual([undefined, undefined]);
    const second = messagesAt(out.model, 1);
    expect(at(second, 3).content).toContain("## Result\nRefused (action_rejected): nope\n- (no messages)\n\n## Observation\n");
    expect(out.recorder.turns[0]?.act).toEqual({ result: "action_rejected", error: "nope" });
  });

  it("records a refused action and stops after maxConsecutiveRejections in a row", async () => {
    const refusal = (): Error => bridgeError("illegal_action", "changed", { errorText: "changed" });
    const out = await run({
      config: { maxConsecutiveRejections: 2 },
      waits: [makeObservation(1, ["a"]), makeObservation(2, ["a"]), makeObservation(3, ["a"])],
      replies: [reply(ANSWER_A), reply(ANSWER_A)],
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
      replies: [reply(ANSWER_A)],
      acts: [actOk(makeObservation(2, ["a"]))],
    });
    expect(out.summary.outcome).toBe("max_decisions");
    expect(out.summary.decisions).toBe(1);
  });

  it("stops floor_complete once the floor has been left to another floor, with no final turn", async () => {
    const out = await run({
      config: { stopAfterFloor: "floor_1" },
      finalTurn: "FINAL TURN",
      waits: [onFloor(1, "floor_1", ["a"])],
      replies: [reply(ANSWER_A), reply(ANSWER_A)],
      acts: [actOk(onFloor(2, "floor_1", ["a"])), actOk(onFloor(3, "floor_2", ["a"]))],
    });
    expect(out.summary.outcome).toBe("floor_complete");
    expect(out.summary.message).toBe("left floor_1: stopAfterFloor");
    expect(out.summary.decisions).toBe(2);
    expect(out.summary.finalRun?.floor).toBe("floor_2");
    expect(out.bridge.acts).toEqual(["a", "a"]);
    expect(out.model.requests).toHaveLength(2);
    expect(out.recorder.turns).toHaveLength(2);
  });

  it("stops floor_complete at land_card_choice on the floor, before the model is asked about that screen", async () => {
    const out = await run({
      config: { stopAfterFloor: "floor_1" },
      waits: [onFloor(1, "floor_1", ["a"])],
      replies: [reply(ANSWER_A)],
      acts: [actOk(onFloor(2, "floor_1", ["a", "b"], "land_card_choice"))],
    });
    expect(out.summary.outcome).toBe("floor_complete");
    expect(out.summary.message).toBe("left floor_1: stopAfterFloor");
    expect(out.summary.decisions).toBe(1);
    expect(out.bridge.acts).toEqual(["a"]);
    expect(out.model.requests).toHaveLength(1);
  });

  it("does not stop before the floor has been seen, even on another floor or at land_card_choice", async () => {
    const out = await run({
      config: { stopAfterFloor: "floor_1" },
      waits: [onFloor(1, "floor_2", ["a"], "land_card_choice")],
      replies: [reply(ANSWER_A), reply(ANSWER_A)],
      acts: [actOk(onFloor(2, "floor_3", ["a"])), actOk(terminal(3, "run_lost"))],
    });
    expect(out.summary.outcome).toBe("lost");
    expect(out.summary.decisions).toBe(2);
    expect(out.model.requests).toHaveLength(2);
  });

  it("does not count an observation with no run as leaving the floor", async () => {
    const out = await run({
      config: { stopAfterFloor: "floor_1" },
      waits: [onFloor(1, "floor_1", ["a"])],
      replies: [reply(ANSWER_A), reply(ANSWER_A)],
      acts: [actOk(makeObservation(2, ["a"])), actOk(terminal(3, "run_lost"))],
    });
    expect(out.summary.outcome).toBe("lost");
    expect(out.summary.decisions).toBe(2);
  });

  it("plays on through the floor and its land_card_choice when stopAfterFloor is null", async () => {
    const out = await run({
      waits: [onFloor(1, "floor_1", ["a"])],
      replies: [reply(ANSWER_A), reply(ANSWER_A), reply(ANSWER_A)],
      acts: [
        actOk(onFloor(2, "floor_1", ["a"], "land_card_choice")),
        actOk(onFloor(3, "floor_2", ["a"])),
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
      replies: [reply(ANSWER_A, 0.6)],
    });
    expect(out.summary.outcome).toBe("budget");
    expect(out.bridge.acts).toEqual([]);
    expect(out.recorder.turns[0]?.act).toEqual({ result: "not_attempted" });
  });

  it("warns once when the provider reports no cost and counts those requests as zero", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a"])],
      replies: [reply(ANSWER_A, null), reply(ANSWER_A, null)],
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
      replies: [reply("not json"), reply('{"actionId":"zzz"}'), reply(ANSWER_A)],
      acts: [actOk(terminal(2, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.summary.reAsks).toBe(2);
    expect(out.recorder.turns.map((turn) => turn.attempt)).toEqual([1, 2, 3]);

    const second = messagesAt(out.model, 1);
    expect(second.slice(-2)).toEqual([
      { role: "assistant", content: "not json" },
      {
        role: "user",
        content:
          "Your answer was invalid: the answer contained no JSON object. Valid ids: a, b. Answer again with one JSON object.",
      },
    ]);
    const third = messagesAt(out.model, 2);
    expect(third).toHaveLength(6);
    expect(at(third, 2)).toEqual({ role: "assistant", content: "not json" });
    expect(third.at(-2)).toEqual({ role: "assistant", content: '{"actionId":"zzz"}' });
    expect(third.at(-1)?.content).toContain('actionId "zzz" is not offered. Valid ids: a, b.');
    expect(out.recorder.turns[0]?.parseError).toBe("the answer contained no JSON object.");
  });

  it("retries an empty answer with the identical request and adds nothing to the history", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a"])],
      replies: [reply(""), reply("  "), reply(ANSWER_A)],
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
      replies: [reply(""), reply("not json")],
    });
    expect(out.summary.outcome).toBe("agent_error");
    expect(out.summary.message).toBe("no valid answer after 2 requests: the answer contained no JSON object.");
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

describe("runAgentRun: structured output", () => {
  it("sends no response schema on move requests when structuredOutput is false", async () => {
    const out = await run({
      config: { structuredOutput: false },
      waits: [makeObservation(1, ["a"])],
      replies: [reply(ANSWER_A)],
      acts: [actOk(terminal(2, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(requestAt(out.model, 0).responseSchema).toBeNull();
  });

  it("sends the move schema on move requests when structuredOutput is true", async () => {
    const out = await run({
      config: { structuredOutput: true },
      waits: [makeObservation(1, ["a", "b"])],
      replies: [reply(ANSWER_A)],
      acts: [actOk(terminal(2, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(requestAt(out.model, 0).responseSchema).toEqual(buildMoveSchema(["a", "b"], false));
  });

  it("auto: an empty answer to a schema request is resent without the schema, history unchanged", async () => {
    const out = await run({
      config: { structuredOutput: "auto", maxInvalidRetries: 0 },
      waits: [makeObservation(1, ["a"])],
      replies: [{ ...reply(""), provider: "Io Net" }, reply(ANSWER_A)],
      acts: [actOk(terminal(2, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.summary.reAsks).toBe(0);
    expect(requestAt(out.model, 0).responseSchema).not.toBeNull();
    expect(requestAt(out.model, 1).responseSchema).toBeNull();
    expect(messagesAt(out.model, 1)).toEqual(messagesAt(out.model, 0));
    expect(out.recorder.turns.map((turn) => [turn.structuredOutput, turn.parseError])).toEqual([
      [true, "the answer was empty."],
      [false, null],
    ]);
    expect(out.logs.filter((line) => line.startsWith("structured output"))).toEqual([
      "structured output switched off: empty answer with schema (provider Io Net)",
    ]);
  });

  it("auto: the switch resend does not consume the retry budget", async () => {
    const out = await run({
      config: { structuredOutput: "auto", maxInvalidRetries: 0 },
      waits: [makeObservation(1, ["a"])],
      replies: [reply(""), reply(ANSWER_A)],
      acts: [actOk(terminal(2, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.summary.requests).toBe(2);
  });

  it("auto: empty answers without the schema count against the retry budget", async () => {
    const out = await run({
      config: { structuredOutput: "auto", maxInvalidRetries: 0 },
      waits: [makeObservation(1, ["a"])],
      replies: [reply(""), reply("")],
    });
    expect(out.summary.outcome).toBe("agent_error");
    expect(out.summary.message).toBe("no valid answer after 2 requests: the answer was empty.");
    expect(out.summary.requests).toBe(2);
    expect(requestAt(out.model, 1).responseSchema).toBeNull();
  });

  it("auto: later decisions in the same run send no schema", async () => {
    const out = await run({
      config: { structuredOutput: "auto" },
      waits: [makeObservation(1, ["a"])],
      replies: [reply(""), reply(ANSWER_A), reply(ANSWER_A)],
      acts: [actOk(makeObservation(2, ["a"])), actOk(terminal(3, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.model.requests.map((request) => request.responseSchema === null)).toEqual([false, true, true]);
    expect(out.recorder.turns.map((turn) => turn.structuredOutput)).toEqual([true, false, false]);
  });

  it("auto: the schema is sent again after a summary reset", async () => {
    const out = await run({
      config: { structuredOutput: "auto", summarizeAtTokens: 100, summaryMaxOutputTokens: 777 },
      waits: [makeObservation(1, ["a", "b"])],
      replies: [
        reply("", 0, 150),
        reply(ANSWER_A, 0, 10),
        reply("A SUMMARY", 0, 9000),
        reply(ANSWER_A, 0, 10),
      ],
      acts: [actOk(makeObservation(2, ["a", "b"])), actOk(terminal(3, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.recorder.turns.map((turn) => [turn.kind, turn.structuredOutput])).toEqual([
      ["move", true],
      ["move", false],
      ["summary", false],
      ["move", true],
    ]);
    expect(requestAt(out.model, 3).responseSchema).toEqual(buildMoveSchema(["a", "b"], false));
    expect(out.logs).toContain("structured output re-enabled after summary");
  });

  it("true: the schema is sent on every move request, empty answers included", async () => {
    const out = await run({
      config: { structuredOutput: true, maxInvalidRetries: 1 },
      waits: [makeObservation(1, ["a"])],
      replies: [reply(""), reply(ANSWER_A)],
      acts: [actOk(terminal(2, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.summary.reAsks).toBe(1);
    expect(out.model.requests.map((request) => request.responseSchema !== null)).toEqual([true, true]);
    expect(out.logs.some((line) => line.startsWith("structured output"))).toBe(false);
  });

  it("false: no schema is sent, and an empty answer is retried as usual", async () => {
    const out = await run({
      config: { structuredOutput: false, maxInvalidRetries: 1 },
      waits: [makeObservation(1, ["a"])],
      replies: [reply(""), reply(ANSWER_A)],
      acts: [actOk(terminal(2, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.model.requests.map((request) => request.responseSchema)).toEqual([null, null]);
    expect(out.recorder.turns.map((turn) => turn.structuredOutput)).toEqual([false, false]);
  });
});

describe("runAgentRun: provenance", () => {
  it("records the serving provider and generation id of each answered turn", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a"])],
      replies: [
        { ...reply(ANSWER_A), provider: "Io Net", generationId: "gen-1" },
        { ...reply(ANSWER_A), provider: null, generationId: null },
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
      replies: [{ ...reply(""), provider: "Io Net", generationId: "gen-0" }, reply(ANSWER_A)],
      acts: [actOk(terminal(2, "run_won"))],
    });
    expect(out.recorder.turns[0]).toMatchObject({ provider: "Io Net", generationId: "gen-0", chosenActionId: null });
  });
});

describe("runAgentRun: bridge stalls and failures", () => {
  it("waits again after a timed-out act and carries on", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a"]), terminal(2, "run_won")],
      replies: [reply(ANSWER_A)],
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
      replies: [reply(ANSWER_A)],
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
      replies: [reply(ANSWER_A)],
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
      replies: [reply(ANSWER_A, 0, 10, "THINK"), reply(ANSWER_A)],
      acts: [actOk(makeObservation(2, ["a"])), actOk(terminal(3, "run_won"))],
    });
    const assistant = at(messagesAt(out.model, 1), 2);
    expect(assistant.content).toBe(ANSWER_A);
    if (include) {
      expect(assistant).toEqual({ role: "assistant", content: ANSWER_A, reasoning: "THINK" });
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
      replies: [reply(ANSWER_A, 0, 150), reply("A SUMMARY", 0, 9000), reply(ANSWER_A, 0, 10)],
      acts: [actOk(makeObservation(2, ["a", "b"])), actOk(terminal(3, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.summary.summaries).toBe(1);
    expect(out.recorder.turns.map((turn) => turn.kind)).toEqual(["move", "summary", "move"]);

    const first = messagesAt(out.model, 0);
    const summaryRequest = requestAt(out.model, 1);
    expect(summaryRequest.responseSchema).toBeNull();
    expect(summaryRequest.maxOutputTokens).toBe(777);
    expect(summaryRequest.messages.at(-1)).toEqual({ role: "user", content: SUMMARY_PROMPT });
    expect(summaryRequest.messages.slice(0, -1)).toEqual([...first, { role: "assistant", content: ANSWER_A }]);
    expect(out.recorder.turns[1]?.historyLength).toBe(4);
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
      replies: [reply(ANSWER_A, 0, 150), reply(""), reply("A SUMMARY"), reply(ANSWER_A)],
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
      replies: [reply(ANSWER_A, 0, 150), reply(""), reply("   ")],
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
      replies: [reply(ANSWER_A, 0, 0), reply("A SUMMARY", 0, 0), reply(ANSWER_A, 0, 0)],
      acts: [actOk(makeObservation(2, ["a"])), actOk(terminal(3, "run_won"))],
    });
    expect(out.recorder.turns.map((turn) => turn.kind)).toEqual(["move", "summary", "move"]);
    expect(out.summary.summaries).toBe(1);
  });

  it("does not summarize below the threshold", async () => {
    const out = await run({
      config: { summarizeAtTokens: 100 },
      waits: [makeObservation(1, ["a"])],
      replies: [reply(ANSWER_A, 0, 99), reply(ANSWER_A, 0, 99)],
      acts: [actOk(makeObservation(2, ["a"])), actOk(terminal(3, "run_won"))],
    });
    expect(out.recorder.turns.map((turn) => turn.kind)).toEqual(["move", "move"]);
    expect(out.summary.summaries).toBe(0);
  });
});

describe("runAgentRun: viewer events", () => {
  function eventTypes(out: Outcome): string[] {
    return out.viewer.events.map((event) => event.type);
  }

  it("emits an accepted move as observation, request, reply, answer, then the result with its entries", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a", "b"])],
      replies: [reply(ANSWER_A, 0, 10, "think")],
      acts: [
        actOk(terminal(2, "run_won"), [
          { kind: "dialogue", text: "You drew a 5." },
          { kind: "phase", from: "encounter", to: "run_won" },
        ]),
      ],
    });
    expect(eventTypes(out)).toEqual(["observation", "request_started", "reply", "answer", "act_result"]);
    expect(out.viewer.events[1]).toEqual({ type: "request_started", seq: 1, kind: "move", attempt: 1, structuredOutput: false });
    expect(out.viewer.events[2]).toMatchObject({ type: "reply", seq: 1, kind: "move", attempt: 1, reasoning: "think", content: ANSWER_A });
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
      replies: [reply('{"actionId":"zzz"}'), reply(ANSWER_A)],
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
      replies: [reply(ANSWER_A), reply(ANSWER_B)],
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
      replies: [reply(ANSWER_A, 0, 150), reply("A SUMMARY", 0, 9000), reply(ANSWER_A, 0, 10)],
      acts: [actOk(makeObservation(2, ["a", "b"])), actOk(terminal(3, "run_won"))],
    });
    const requestKinds = out.viewer.events.flatMap((event) => (event.type === "request_started" ? [event.kind] : []));
    expect(requestKinds).toEqual(["move", "summary", "move"]);
    const summaryAt = out.viewer.events.findIndex((event) => event.type === "summary");
    expect(out.viewer.events.slice(summaryAt - 2, summaryAt + 1)).toMatchObject([
      { type: "request_started", seq: 2, kind: "summary", attempt: 1, structuredOutput: false },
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
        { result: reply(ANSWER_A, 0, 10, "picked a"), deltas: [{ reasoning: "pick" }, { reasoning: "ed a", content: ANSWER_A }] },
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
      content: ANSWER_A,
    });
  });

  it("tags the deltas of a re-asked move with the re-ask's attempt", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a", "b"])],
      replies: [
        { result: reply("no json here"), deltas: [{ content: "no json" }] },
        { result: reply(ANSWER_A), deltas: [{ reasoning: "second try" }] },
      ],
      acts: [actOk(terminal(2, "run_won"))],
    });
    const deltas = out.viewer.events.filter((event) => event.type === "reply_delta");
    expect(deltas.map((event) => [event.seq, event.kind, event.attempt])).toEqual([
      [1, "move", 1],
      [1, "move", 2],
    ]);
  });
});

describe("runAgentRun: final turn", () => {
  const FINAL_PROMPT = "The run is over: you {outcome}. Look back.";
  const ANSWER_INSTRUCTION = 'Answer with one JSON object: {"actionId": <one of decision.actions[].id>}.';
  const ENDINGS = [
    { phase: "run_won", outcome: "won", id: "rejoice", label: "Rejoice" },
    { phase: "run_lost", outcome: "lost", id: "grieve", label: "Grieve" },
  ] as const;

  // A one-decision run that ends at phase `phase`, followed by the final turn's scripted reply.
  function endedRun(phase: "run_won" | "run_lost", finalReply: ScriptedReply, config: Partial<AgentConfig> = {}): Script {
    return {
      config,
      waits: [makeObservation(1, ["a"])],
      replies: [reply(ANSWER_A), finalReply],
      acts: [actOk(terminal(2, phase), [{ kind: "dialogue", text: "one" }])],
      finalTurn: FINAL_PROMPT,
    };
  }

  it.each(ENDINGS)("asks once more after a $outcome run, offering only $id, and sends no act", async (ending) => {
    const out = await run(endedRun(ending.phase, reply(`{"actionId":"${ending.id}"}`)));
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
    expect(messagesAt(out.model, 1).at(-1)).toEqual({
      role: "user",
      content: `## Result\nAccepted: a (label a)\n- one\n\n## Observation\n\`\`\`json\n${JSON.stringify(observation)}\n\`\`\`\n\n${ANSWER_INSTRUCTION}`,
    });
  });

  it("sends the schema with its one id when structured output is on", async () => {
    const out = await run({ ...endedRun("run_won", reply('{"actionId":"rejoice"}')), config: { structuredOutput: true } });
    expect(out.summary.outcome).toBe("won");
    expect(requestAt(out.model, 1).responseSchema).toEqual(buildMoveSchema(["rejoice"], false));
  });

  it("records a final turn as kind final with its answer and no act, counts its tokens, and not its decision", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a"])],
      replies: [reply(ANSWER_A, 0, 10), reply('{"actionId":"rejoice"}', 0, 40)],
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
      content: '{"actionId":"rejoice"}',
      chosenActionId: "rejoice",
      parseError: null,
      act: { result: "not_attempted" },
    });
  });

  it("shows the final turn to the viewer as an observation, a request, a reply and an answer, with no act result", async () => {
    const out = await run(endedRun("run_won", reply('{"actionId":"rejoice"}')));
    expect(out.viewer.events.map((event) => event.type).slice(-4)).toEqual(["observation", "request_started", "reply", "answer"]);
    expect(out.viewer.events.slice(-3)).toMatchObject([
      { type: "request_started", seq: 2, kind: "final", attempt: 1 },
      { type: "reply", seq: 2, kind: "final", content: '{"actionId":"rejoice"}' },
      { type: "answer", seq: 2, actionId: "rejoice", label: "Rejoice", invalid: null },
    ]);
    expect(out.viewer.events.filter((event) => event.type === "act_result")).toHaveLength(1);
  });

  it("keeps the outcome when the final turn runs out of re-asks, and notes the failure", async () => {
    const out = await run({ ...endedRun("run_won", reply("not json")), config: { maxInvalidRetries: 0 } });
    expect(out.summary.outcome).toBe("won");
    expect(out.summary.message).toBe(
      "the run was won; the final turn failed: no valid answer after 1 requests: the answer contained no JSON object.",
    );
    expect(out.logs).toContain("final turn failed: no valid answer after 1 requests: the answer contained no JSON object.");
    expect(out.bridge.acts).toEqual(["a"]);
  });

  it("keeps the outcome when the final request fails over HTTP", async () => {
    const out = await run(endedRun("run_lost", new Error("boom")));
    expect(out.summary.outcome).toBe("lost");
    expect(out.summary.message).toBe("the run was lost; the final turn failed: model request failed: boom");
    expect(out.recorder.turns.at(-1)).toMatchObject({ kind: "final", modelError: "model request failed: boom" });
  });

  it("is not asked when finalTurnPromptFile is null", async () => {
    const out = await run({ ...endedRun("run_won", reply('{"actionId":"rejoice"}')), finalTurn: null });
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

  it("auto-loads a memory whose condition holds, not again on the next move, and records it on the turn", async () => {
    const out = await run({
      memory: { store: storeWithFloor(), runId: "run-test" },
      waits: [offering(1)],
      replies: [reply(ANSWER_A), reply(ANSWER_A)],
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
        reply(
          '{"actionId":"a","memory":[{"op":"conditions","path":"floor","add":[{"kind":"card_offered","id":"166"}],"remove":[{"kind":"floor_offered","id":"tavern"}]}]}',
        ),
        reply(ANSWER_A),
      ],
      acts: [actOk(offering(2)), actOk(terminal(3, "run_lost"))],
    });
    expect(out.summary.outcome).toBe("lost");
    expect(store.get("floor")).toMatchObject({ text: "Text of floor", conditions: [{ kind: "card_offered", id: "166" }] });
    expect(lastContent(out.model, 1)).toContain(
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
      replies: [reply('{"actionId":"a","memory":[{"op":"load","path":"floor"}]}'), reply(ANSWER_A)],
      acts: [actOk(offering(2)), actOk(terminal(3, "run_lost"))],
    });
    expect(out.summary.outcome).toBe("lost");
    expect(lastContent(out.model, 1)).toContain("## Memory\n- loaded floor: Floor\n  Text of floor");
    expect(lastContent(out.model, 1)).not.toContain("## Memories");
    expect(out.recorder.turns[0]?.memoryOps).toEqual([{ op: "load", path: "floor", ok: true }]);
    expect(out.viewer.events).toContainEqual(
      expect.objectContaining({ type: "memory", seq: 1, loaded: [], ops: [{ op: "load", path: "floor", ok: true }] }),
    );
  });

  it("a failed op on the final turn is sent back once, and the re-ask is counted", async () => {
    const out = await run({
      memory: { store: storeWithFloor(), runId: "run-test" },
      waits: [makeObservation(1, ["a"])],
      replies: [
        reply(ANSWER_A),
        reply('{"actionId":"rejoice","memory":[{"op":"delete","path":"nope"}]}'),
        reply('{"actionId":"rejoice"}'),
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
        reply(
          '{"actionId":"a","memory":[{"op":"save","path":"cards/glitched_card","title":"Glitched","text":"g","conditions":[]},{"op":"save","path":"cards/bard","title":"Bard","text":"b","conditions":[]}]}',
        ),
        reply(ANSWER_A),
      ],
      acts: [actOk(offering(2)), actOk(terminal(3, "run_lost"))],
    });
    expect(out.summary.outcome).toBe("lost");
    expect(lastContent(out.model, 1)).toContain(
      "## Memory\n- saved cards/glitched_card (created cards)\n- saved cards/bard\n",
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
      replies: [reply(ANSWER_A, 0, 150), reply("A SUMMARY", 0, 9000), reply(ANSWER_A, 0, 10)],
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
        reply(
          '{"actionId":"a","memory":[{"op":"save","path":"other","title":"Other","text":"o","conditions":[]}]}',
          0,
          150,
        ),
        reply("A SUMMARY", 0, 9000),
        reply(ANSWER_A, 0, 10),
      ],
      acts: [actOk(offering(2)), actOk(terminal(3, "run_won"))],
    });
    expect(out.summary.summaries).toBe(1);
    expect(lastContent(out.model, 2)).toContain(
      "## Memory index\nfloor: Floor [floor_offered:tavern]\nother: Other []",
    );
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
      replies: [reply(ANSWER_A, 0, 150), reply(`${conditionsBlock}\n\nA SUMMARY`, 0, 9000), reply(ANSWER_A, 0, 10)],
    });
    expect(out.summary.summaries).toBe(1);
    expect(out.recorder.turns[1]).toMatchObject({
      kind: "summary",
      parseError: null,
      memoryOps: [{ op: "conditions", path: "floor", ok: true }],
    });
    expect(store.get("floor")?.conditions).toEqual([{ kind: "card_offered", id: "166" }]);
    expect(lastContent(out.model, 2)).toContain(
      "## Summary of the run so far\n\nA SUMMARY\n\n## Memory\n- conditions floor: added card_offered 166; removed floor_offered tavern\n\n## Memory index\nfloor: Floor [card_offered:166]\n\n## Result\n",
    );
  });

  it("applies the memory block of a summary, keeps the rest as the summary, and records the ops on the summary turn", async () => {
    const out = await run({
      ...SUMMARY_LOOP,
      memory: { store: storeWithFloor(), runId: "run-test" },
      replies: [reply(ANSWER_A, 0, 150), reply(`${SAVE_OTHER_BLOCK}\n\nA SUMMARY`, 0, 9000), reply(ANSWER_A, 0, 10)],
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
      "## Summary of the run so far\n\nA SUMMARY\n\n## Memory\n- saved other\n\n## Memory index\nfloor: Floor [floor_offered:tavern]\nother: Other []\n\n## Result\n",
    );
  });

  it("notes a malformed memory block as one error result and still uses the summary", async () => {
    const out = await run({
      ...SUMMARY_LOOP,
      memory: { store: storeWithFloor(), runId: "run-test" },
      replies: [reply(ANSWER_A, 0, 150), reply('```memory\n[{"op":\n```\nA SUMMARY', 0, 9000), reply(ANSWER_A, 0, 10)],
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
        reply(ANSWER_A, 0, 150),
        reply(EDIT_FLOOR_BLOCK, 0, 9000),
        reply(`${EDIT_FLOOR_BLOCK}\n\nA SUMMARY`, 0, 9000),
        reply(ANSWER_A, 0, 10),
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
        reply(ANSWER_A, 0, 150),
        reply('```memory\n[{"op":"load","path":"floor"}]\n```\nA SUMMARY', 0, 9000),
        reply(ANSWER_A, 0, 10),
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
      replies: [reply(ANSWER_A, 0, 150), reply(`${SAVE_OTHER_BLOCK}\n\nA SUMMARY`, 6, 9000)],
    });
    expect(out.summary.outcome).toBe("budget");
    expect(store.get("other")).toBeNull();
    expect(out.recorder.turns[1]?.memoryOps).toEqual([]);
  });

  it("asks for the summary with the memory prompt after the summary prompt when memory is on", async () => {
    const out = await run({
      ...SUMMARY_LOOP,
      memory: { store: storeWithFloor(), runId: "run-test" },
      replies: [reply(ANSWER_A, 0, 150), reply("A SUMMARY", 0, 9000), reply(ANSWER_A, 0, 10)],
    });
    expect(messagesAt(out.model, 1).at(-1)).toEqual({
      role: "user",
      content: `${SUMMARY_PROMPT}\n\n${SUMMARY_MEMORY_PROMPT}`,
    });
  });

  it("leaves a memory block in the summary text when memory is off", async () => {
    const out = await run({
      ...SUMMARY_LOOP,
      replies: [reply(ANSWER_A, 0, 150), reply(`${SAVE_OTHER_BLOCK}\n\nA SUMMARY`, 0, 9000), reply(ANSWER_A, 0, 10)],
    });
    expect(out.summary.summaries).toBe(1);
    expect(out.viewer.events).toContainEqual(expect.objectContaining({ type: "summary", text: `${SAVE_OTHER_BLOCK}\n\nA SUMMARY` }));
    expect(out.recorder.turns[1]?.memoryOps).toEqual([]);
    expect(messagesAt(out.model, 2)[1]?.content).toContain(`## Summary of the run so far\n\n${SAVE_OTHER_BLOCK}\n\nA SUMMARY`);
    expect(messagesAt(out.model, 1).at(-1)).toEqual({ role: "user", content: SUMMARY_PROMPT });
  });

  it("ignores memory ops with a notice when memory is off", async () => {
    const out = await run({
      waits: [makeObservation(1, ["a"])],
      replies: [reply('{"actionId":"a","memory":[{"op":"save","path":"x","title":"X","text":"t","conditions":[]}]}')],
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
      replies: [reply(ANSWER_A)],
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
      replies: [reply(ANSWER_A)],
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
      replies: [reply(ANSWER_A), reply(ANSWER_A)],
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
      replies: [reply(ANSWER_A)],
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
      replies: [reply(ANSWER_A)],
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
      replies: [reply(ANSWER_A)],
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
      replies: [reply(ANSWER_A)],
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
      replies: [reply('{"actionId":"deck:glitched"}')],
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
      replies: [reply('{"actionId":"charm:0"}')],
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
      replies: [reply('{"actionId":"hit"}')],
      choices: HISTORY,
    });
    expect(String(messagesAt(out.model, 0).at(-1)?.content)).not.toContain("## Choice history");
  });

  it("counts the run's own picks, so the model sees them later in the run", async () => {
    const history: ChoiceHistory = { runs: 4, stats: new Map() };
    await run({
      waits: [charmScreen(1), charmScreen(2)],
      acts: [actOk(charmScreen(2)), actOk(terminal(3, "run_won"))],
      replies: [reply('{"actionId":"charm:0"}'), reply('{"actionId":"charm:0"}')],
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
      replies: [reply('{"actionId":"charm:0"}')],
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
      replies: [reply('{"actionId":"charm:1"}')],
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
      replies: [reply('{"actionId":"charm:0"}', 0, 150), reply("A SUMMARY", 0, 9000), reply('{"actionId":"charm:0"}')],
      choices: HISTORY,
    });
    const last = String(messagesAt(out.model, out.model.requests.length - 1).at(-1)?.content);
    expect(last).toContain("## Choice history (Lucky Charm)");
    // The run's own two screens are counted too: Dream Catcher was offered 6 times and taken 5 before, and the run
    // offered it twice more and took it once.
    expect(last).toContain("- Dream Catcher: offered 10 times, taken 7 times");
  });
});

describe("runAgentRun: tool answers", () => {
  function callOf(actionId: string, id = "call-1", name = "choose_action"): ToolCall {
    return { id, name, arguments: JSON.stringify({ actionId }) };
  }

  it("acts on a valid choose_action call and answers it with a tool message", async () => {
    const out = await run({
      config: { answerFormat: "tool" },
      waits: [makeObservation(1, ["a", "b"])],
      replies: [toolReply("a"), toolReply("b")],
      acts: [
        actOk(makeObservation(2, ["a", "b"]), [{ kind: "dialogue", text: "one" }]),
        actOk(terminal(3, "run_won")),
      ],
    });
    expect(out.summary.outcome).toBe("won");
    expect(out.bridge.acts).toEqual(["a", "b"]);
    expect(out.recorder.turns.map((turn) => turn.structuredOutput)).toEqual([false, false]);

    const first = requestAt(out.model, 0);
    expect(first.tools).toEqual([chooseActionTool(false), viewCardsTool()]);
    expect(first.responseSchema).toBeNull();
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
      config: { answerFormat: "tool" },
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
      config: { answerFormat: "tool" },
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
      config: { answerFormat: "tool" },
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
      config: { answerFormat: "tool" },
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
      config: { answerFormat: "tool" },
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
      config: { answerFormat: "tool" },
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
      config: { answerFormat: "tool" },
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
      config: { answerFormat: "tool", summarizeAtTokens: 100, summaryMaxOutputTokens: 777 },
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
    expect(summary.responseSchema).toBeNull();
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
      config: { answerFormat: "tool", summarizeAtTokens: 100, summaryMaxOutputTokens: 777 },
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
      config: { answerFormat: "tool", summarizeAtTokens: 100, maxInvalidRetries: 0 },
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
      config: { answerFormat: "tool" },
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
      config: { answerFormat: "tool" },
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
      config: { answerFormat: "tool" },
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
      config: { answerFormat: "tool", maxInvalidRetries: 0 },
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
      config: { answerFormat: "tool" },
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
      config: { answerFormat: "tool" },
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
    expect(at(second, 3).content).toBe(pileText("Discard pile (2 cards)", [plain("d1"), plain("d2")]));
    expect(at(second, 4).content).toBe(pileText("Opponent discard pile (0 cards)", []));
    expect(out.logs).toContain("viewed discard_pile (2 cards)");
    expect(out.logs).toContain("viewed opponent_discard_pile (0 cards)");
  });

  it("shows the sleeve as a view in the hand's order, and the round goes on past a refused deck", async () => {
    const out = await run({
      config: { answerFormat: "tool" },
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
      config: { answerFormat: "tool" },
      waits: [makeObservation(1, ["a", "b"])],
      replies: [viewReply("sleeve"), toolReply("a")],
      acts: [actOk(terminal(2, "run_won"))],
    });
    expect(out.summary.outcome).toBe("won");
    expect(at(messagesAt(out.model, 1), 3).content).toBe("Not executed: the sleeve is shown only during an encounter.");
  });

  it("refuses the discard piles outside an encounter, each with its reason, and the round goes on", async () => {
    const out = await run({
      config: { answerFormat: "tool" },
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
      config: { answerFormat: "tool", maxInvalidRetries: 0 },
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
      config: { answerFormat: "tool" },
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
      config: { answerFormat: "tool" },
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
      config: { answerFormat: "tool" },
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
      config: { answerFormat: "tool" },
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
      config: { answerFormat: "tool" },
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
      replies: [reply(ANSWER_A), reply(ANSWER_A), reply(ANSWER_A)],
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
      replies: [reply(ANSWER_A, 0, 150), reply("A SUMMARY", 0, 9000), reply(ANSWER_A, 0, 10)],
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
