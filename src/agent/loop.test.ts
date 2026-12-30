import { describe, expect, it } from "vitest";
import type { ChatMessage, ChatRequest, ChatResult, ToolCall } from "../chat/types.js";
import type { ActResult, CardView, Observation, RelicView } from "../protocol/index.js";
import { MemoryStore } from "../memory/store.js";
import { memoryEnvStore } from "../repl/test-support.js";
import type { ViewerEventBody } from "../viewer/events.js";
import { DEFAULT_REPL_CONFIG, replLimits, type AgentConfig } from "./config.js";
import type { DirectionPrompts } from "./direction.js";
import {
  FIRST_SPEAK_NUDGE_DECISIONS,
  runAgentRun,
  SPEAK_NUDGE_INTERVAL,
  STALL_WAIT_MS,
  type AgentSpeech,
  type RunSummary,
  type TurnRecord,
} from "./loop.js";
import { CALL_RUN_CODE, finalReAsk, NEW_RUN, notRunText, speakNudge, SUMMARY_NUDGE } from "./prompt.js";
import type { Continuation } from "./split.js";
import {
  actOk,
  bridgeError,
  callReply,
  cardView,
  ENABLED_DIRECTION_CONFIG,
  encounterState,
  FakeBridge,
  makeObservation,
  MemoryRecorder,
  RecordingSink,
  reply,
  runCodeReply,
  runState,
  ScriptedModel,
  type ScriptedReply,
  sideState,
  terminal,
  testConfig,
} from "./test-support.js";
import { RUN_CODE, runCodeTool } from "./tool.js";

interface Run {
  summary: RunSummary;
  model: ScriptedModel;
  bridge: FakeBridge;
  recorder: MemoryRecorder;
  sink: RecordingSink;
  lines: string[];
}

interface RunOptions {
  replies: ScriptedReply[];
  waits: (Observation | Error)[];
  acts?: (ActResult | Error)[];
  config?: Partial<AgentConfig>;
  finalTurnPrompt?: string;
  memory?: MemoryStore;
  directionPrompts?: DirectionPrompts;
  continuation?: Continuation;
  speech?: AgentSpeech | null;
  sink?: RecordingSink;
}

// Runs the loop against the scripted model and bridge, with the REPL session and its environment store for real.
async function runLoop(options: RunOptions): Promise<Run> {
  const config = testConfig(options.config);
  const model = new ScriptedModel(options.replies);
  const bridge = new FakeBridge({ waits: options.waits, acts: options.acts ?? [] });
  const recorder = new MemoryRecorder();
  const sink = options.sink ?? new RecordingSink();
  const lines: string[] = [];
  const env = memoryEnvStore();
  try {
    const summary = await runAgentRun({
      bridge,
      model,
      config,
      systemPrompt: "SYSTEM",
      summaryPrompt: "SUMMARY PROMPT",
      summaryMemoryPrompt: "MEMORY SUMMARY PROMPT",
      finalTurnPrompt: options.finalTurnPrompt ?? null,
      artifacts: recorder,
      signal: new AbortController().signal,
      log: (line: string) => {
        lines.push(line);
      },
      viewer: sink,
      memory: options.memory === undefined ? null : { store: options.memory, runId: "test-run" },
      choices: null,
      runId: "test-run",
      directionPrompts: options.directionPrompts ?? null,
      repl: { store: env, limits: replLimits(config.repl) },
      continuation: options.continuation ?? null,
      speech: options.speech ?? null,
    });
    return { summary, model, bridge, recorder, sink, lines };
  } finally {
    env.close();
  }
}

function requestAt(run: Run, index: number): ChatRequest {
  const found = run.model.requests[index];
  if (found === undefined) {
    throw new Error("the run made no request " + String(index));
  }
  return found;
}

function turnAt(run: Run, index: number): TurnRecord {
  const found = run.recorder.turns[index];
  if (found === undefined) {
    throw new Error("the run wrote no turn " + String(index));
  }
  return found;
}

function withUsage(result: ChatResult, usage: { promptTokens?: number; costUsd?: number }): ChatResult {
  return {
    ...result,
    usage: {
      ...result.usage,
      promptTokens: usage.promptTokens ?? result.usage.promptTokens,
      costUsd: usage.costUsd ?? result.usage.costUsd,
    },
  };
}

function pickerObservation(seq: number): Observation {
  return makeObservation(seq, ["back", "choose:0", "choose:1"], {
    phase: "encounter_choice",
    decision: {
      phase: "encounter_choice",
      prompt: "Pick one",
      actions: [
        { id: "back", label: "Back" },
        { id: "choose:0", label: "Keep A" },
        { id: "choose:1", label: "Keep B" },
      ],
      options: [
        { name: "A", text: "first" },
        { name: "B", text: "second" },
      ],
    },
  });
}

// The tool messages of a request, which answer the calls of the reply before it.
function toolAnswers(request: ChatRequest): unknown[] {
  return request.messages.filter((message) => message.role === "tool").map((message) => message.content);
}

// A won run whose summary is due before its final turn: the summary's first reply is calls only, so it is nudged for text.
function summaryThenFinal(): Promise<Run> {
  return runLoop({
    waits: [makeObservation(1, ["hit"])],
    acts: [actOk(terminal(2, "run_won"))],
    replies: [
      runCodeReply("await hit();"),
      runCodeReply("console.log('summary script');"),
      reply("the summary text"),
      runCodeReply("await rejoice();"),
    ],
    config: { summarizeAtTokens: 10 },
    finalTurnPrompt: "The run is over: {outcome}.",
  });
}

describe("runAgentRun: run_code turns", () => {
  it("runs one script with two acts, and shows the first request as New run with no observation", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["hit", "stand"])],
      acts: [actOk(makeObservation(2, ["stand"])), actOk(terminal(3, "run_won"))],
      replies: [runCodeReply("await hit();\nawait stand();")],
    });
    expect(run.summary.outcome).toBe("won");
    expect(run.bridge.acts).toEqual(["hit", "stand"]);
    const first = requestAt(run, 0);
    expect(first.tools).toEqual([runCodeTool()]);
    expect(first.messages[1]).toEqual({ role: "user", content: NEW_RUN });
    expect(JSON.stringify(first.messages)).not.toContain("Choose an action");
    const turn = turnAt(run, 0);
    expect(turn.kind).toBe("script");
    expect(turn.scripts?.[0]?.acts.map((act) => act.actionId)).toEqual(["hit", "stand"]);
  });

  it("throws ActionUnavailable for an id that is not offered, without reaching the bridge", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["stand"])],
      acts: [actOk(terminal(2, "run_won"))],
      replies: [
        runCodeReply("try {\n  await hit();\n} catch (error) {\n  console.log(error.name + ': ' + error.message);\n}\nawait stand();"),
      ],
    });
    expect(run.bridge.acts).toEqual(["stand"]);
    expect(turnAt(run, 0).scripts?.[0]?.output).toContain("ActionUnavailable: not offered now; offered: stand");
  });

  it("shows a refusal to the script as its game text, and counts it as a rejection", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["hit", "stand"]), makeObservation(1, ["hit", "stand"])],
      acts: [bridgeError("illegal_action", "no", { errorText: "no" }), actOk(terminal(2, "run_won"))],
      replies: [runCodeReply("try {\n  await hit();\n} catch (error) {\n  console.log(error.message);\n}\nawait stand();")],
    });
    expect(run.summary.rejections).toBe(1);
    expect(run.bridge.acts).toEqual(["hit", "stand"]);
    expect(turnAt(run, 0).scripts?.[0]?.output).toContain("refused (illegal_action): no");
  });

  it("sends the index that an on_choice callback picks as choose:i", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["hit", "stand"])],
      acts: [actOk(pickerObservation(2)), actOk(terminal(3, "run_won"))],
      replies: [runCodeReply("await hit(() => 1);")],
    });
    expect(run.bridge.acts).toEqual(["hit", "choose:1"]);
  });

  it("ends a run mid-script with RunOver, then runs the final turn without sending its action", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["hit", "stand"])],
      acts: [actOk(terminal(2, "run_lost"))],
      replies: [runCodeReply("await hit();\nawait stand();"), runCodeReply("await grieve();")],
      finalTurnPrompt: "The run is over: {outcome}.",
    });
    expect(run.summary.outcome).toBe("lost");
    expect(run.bridge.acts).toEqual(["hit"]);
    const final = run.recorder.turns.find((turn) => turn.kind === "final");
    expect(final?.chosenActionId).toBe("grieve");
    expect(final?.act).toEqual({ result: "not_attempted" });
    expect(final?.scripts?.[0]).toMatchObject({ outcome: "ok" });
    expect(final?.scripts?.[0]?.acts).toEqual([{ seq: 2, actionId: "grieve", accepted: true }]);
  });

  it("asks for the final action again, then notes the failure once maxInvalidRetries is passed", async () => {
    const run = await runLoop({
      waits: [terminal(1, "run_lost")],
      replies: [runCodeReply("1 + 1"), runCodeReply("2 + 2")],
      config: { maxInvalidRetries: 1 },
      finalTurnPrompt: "The run is over: {outcome}.",
    });
    expect(run.summary.outcome).toBe("lost");
    expect(run.summary.message).toContain("the final turn failed");
    expect(run.summary.reAsks).toBe(1);
    expect(requestAt(run, 1).messages.at(-1)).toEqual({ role: "user", content: finalReAsk("grieve") });
    expect(run.lines.some((line) => line.includes("final turn failed"))).toBe(true);
  });

  it("stops with repl_idle after maxIdleScripts scripts in a row that act nothing", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["hit"])],
      replies: [runCodeReply("console.log('look');"), runCodeReply("console.log('look');")],
      config: { repl: { ...DEFAULT_REPL_CONFIG, database: ":memory:", maxIdleScripts: 2 } },
    });
    expect(run.summary.outcome).toBe("repl_idle");
    expect(run.model.requests).toHaveLength(2);
  });

  it("asks for run_code again after a reply with text and no call", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["hit"])],
      acts: [actOk(terminal(2, "run_won"))],
      replies: [reply("I will hit."), runCodeReply("await hit();")],
    });
    expect(run.summary.outcome).toBe("won");
    expect(run.summary.reAsks).toBe(1);
    expect(requestAt(run, 1).messages.at(-1)).toEqual({ role: "user", content: CALL_RUN_CODE });
    expect(turnAt(run, 0).parseError).toBe("the reply did not call run_code.");
  });

  it("sends an empty answer again, unchanged", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["hit"])],
      acts: [actOk(terminal(2, "run_won"))],
      replies: [reply(null), runCodeReply("await hit();")],
    });
    expect(run.summary.outcome).toBe("won");
    expect(requestAt(run, 1).messages).toEqual(requestAt(run, 0).messages);
  });

  it("does not run a run_code call past maxScriptsPerReply, and answers it with the reason", async () => {
    const first: ToolCall = { id: "call-1", name: RUN_CODE, arguments: JSON.stringify({ code: "await hit();" }) };
    const second: ToolCall = { id: "call-2", name: RUN_CODE, arguments: JSON.stringify({ code: "await stand();" }) };
    const run = await runLoop({
      waits: [makeObservation(1, ["hit", "stand"])],
      acts: [actOk(terminal(2, "run_won"))],
      replies: [{ ...runCodeReply("await hit();"), toolCalls: [first, second] }],
      config: { repl: { ...DEFAULT_REPL_CONFIG, database: ":memory:", maxScriptsPerReply: 1 } },
    });
    expect(run.bridge.acts).toEqual(["hit"]);
    expect(turnAt(run, 0).scripts?.[1]).toMatchObject({
      outcome: "not_run",
      output: notRunText("at most 1 scripts per reply"),
    });
  });

  it("waits again after an act times out, and the script goes on", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["hit", "stand"]), makeObservation(1, ["hit", "stand"])],
      acts: [bridgeError("timeout", "slow"), actOk(terminal(2, "run_won"))],
      replies: [runCodeReply("try {\n  await hit();\n} catch (error) {\n  console.log(error.message);\n}\nawait stand();")],
    });
    expect(run.summary.outcome).toBe("won");
    expect(run.bridge.waitTimeouts).toEqual([undefined, STALL_WAIT_MS]);
    expect(run.lines).toContain("act hit timed out; waiting again (1/3)");
    expect(turnAt(run, 0).scripts?.[0]?.output).toContain("the action timed out");
    expect(turnAt(run, 0).scripts?.[0]?.output).toContain("refused (timeout)");
    expect(run.bridge.acts).toEqual(["hit", "stand"]);
  });

  it("asks for a summary at summarizeAtTokens, takes its memory save, and resets the history to the summary", async () => {
    const memory = MemoryStore.open(":memory:", { maxTextChars: 2000 });
    try {
      const run = await runLoop({
        waits: [makeObservation(1, ["hit", "stand"])],
        acts: [actOk(makeObservation(2, ["stand"])), actOk(terminal(3, "run_won"))],
        replies: [
          runCodeReply("await hit();"),
          runCodeReply(
            "await memory.save('notes/x', 'X', 'a note', []);\ntry {\n  await stand();\n} catch (error) {\n  console.log(error.message);\n}",
          ),
          reply("the summary text"),
          runCodeReply("await stand();"),
        ],
        config: { summarizeAtTokens: 10 },
        memory,
      });
      expect(run.summary.outcome).toBe("won");
      expect(run.summary.summaries).toBe(1);
      expect(run.summary.reAsks).toBe(1);
      expect(run.recorder.turns.map((turn) => turn.kind)).toEqual(["script", "summary", "summary", "script"]);
      expect(requestAt(run, 1).messages.at(-1)?.content).toContain("SUMMARY PROMPT");
      expect(turnAt(run, 1).scripts?.[0]?.output).toContain("no actions during a summary");
      expect(run.bridge.acts).toEqual(["hit", "stand"]);
      expect(memory.list().map((entry) => entry.path)).toContain("notes/x");
      expect(turnAt(run, 1).scripts?.[0]?.memoryOps[0]).toMatchObject({ op: "save", ok: true });
      expect(requestAt(run, 2).messages.at(-1)).toEqual({ role: "user", content: SUMMARY_NUDGE });
      const reset = requestAt(run, 3).messages;
      expect(reset.map((message) => message.role)).toEqual(["system", "user"]);
      expect(reset[1]?.content).toContain("the summary text");
    } finally {
      memory.close();
    }
  });

  it("takes the starting deck for the harness, and tells the model in its first request", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["deck:001", "deck:002"], { phase: "deck_selection" })],
      acts: [
        actOk(makeObservation(2, ["confirm_deck"], { phase: "deck_selection" })),
        actOk(makeObservation(3, ["hit"])),
        actOk(terminal(4, "run_won")),
      ],
      replies: [runCodeReply("await hit();")],
      config: { startingDeck: { mode: "harness", priority: ["002"], difficulty: null } },
    });
    expect(run.bridge.acts).toEqual(["deck:002", "confirm_deck", "hit"]);
    expect(JSON.stringify(requestAt(run, 0).messages)).toContain("The harness chose your starting deck: label deck:002.");
  });

  it("stops with budget once a reply takes the cost past maxCostUsdPerRun", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["hit"])],
      replies: [withUsage(runCodeReply("await hit();"), { costUsd: 1 })],
      config: { maxCostUsdPerRun: 0.5 },
    });
    expect(run.summary.outcome).toBe("budget");
    expect(run.bridge.acts).toEqual([]);
  });

  it("delivers an auto-loaded memory once, in the request where its condition first holds", async () => {
    const memory = MemoryStore.open(":memory:", { maxTextChars: 2000 });
    try {
      memory.apply(
        {
          op: "save",
          path: "cards/010",
          title: "Card 010",
          text: "Remember the 010.",
          conditions: [{ kind: "card_offered", id: "010" }],
        },
        { runId: "seed", model: "test" },
      );
      const offering = makeObservation(1, ["hit", "stand"], {
        decision: {
          phase: "encounter",
          prompt: "Choose an action",
          actions: [
            { id: "hit", label: "label hit" },
            { id: "stand", label: "label stand" },
          ],
          offers: [{ kind: "card", id: "010", name: "Card 010" }],
        },
      });
      const run = await runLoop({
        waits: [offering],
        acts: [actOk(makeObservation(2, ["stand"])), actOk(terminal(3, "run_won"))],
        replies: [runCodeReply("await hit();"), runCodeReply("await stand();")],
        memory,
      });
      expect(JSON.stringify(requestAt(run, 0).messages)).toContain("Remember the 010.");
      expect(turnAt(run, 0).memoryLoaded).toEqual(["cards/010"]);
      expect(turnAt(run, 1).memoryLoaded).toEqual([]);
    } finally {
      memory.close();
    }
  });

  it("does not count a link as a load, and a note loaded through its link is not delivered again", async () => {
    const memory = MemoryStore.open(":memory:", { maxTextChars: 2000 });
    try {
      memory.apply(
        {
          op: "save",
          path: "cards/010",
          title: "Card 010",
          text: "Remember the 010.",
          conditions: [{ kind: "card_offered", id: "010" }],
        },
        { runId: "seed", model: "test" },
      );
      memory.apply({ op: "link", path: "shops/010", target: "cards/010" }, { runId: "seed", model: "test" });
      const offering = makeObservation(1, ["hit", "stand"], {
        decision: {
          phase: "encounter",
          prompt: "Choose an action",
          actions: [
            { id: "hit", label: "label hit" },
            { id: "stand", label: "label stand" },
          ],
          offers: [{ kind: "card", id: "010", name: "Card 010" }],
        },
      });
      const run = await runLoop({
        waits: [offering],
        acts: [actOk(makeObservation(2, ["stand"])), actOk(terminal(3, "run_won"))],
        replies: [runCodeReply("await memory.load('shops/010');\nawait hit();"), runCodeReply("await stand();")],
        memory,
      });
      expect(turnAt(run, 0).memoryLoaded).toEqual(["cards/010"]);
      expect(turnAt(run, 0).scripts?.[0]?.memoryOps[0]).toMatchObject({ op: "load", ok: true, path: "cards/010" });
      expect(turnAt(run, 1).memoryLoaded).toEqual([]);
    } finally {
      memory.close();
    }
  });

  it("makes a link in a script, and a link alone does not load its note", async () => {
    const memory = MemoryStore.open(":memory:", { maxTextChars: 2000 });
    try {
      memory.apply(
        {
          op: "save",
          path: "cards/999",
          title: "Card 999",
          text: "Not offered.",
          conditions: [{ kind: "card_offered", id: "999" }],
        },
        { runId: "seed", model: "test" },
      );
      const run = await runLoop({
        waits: [makeObservation(1, ["hit", "stand"])],
        acts: [actOk(makeObservation(2, ["stand"])), actOk(terminal(3, "run_won"))],
        replies: [runCodeReply("await memory.link('shops/999', 'cards/999');\nawait hit();"), runCodeReply("await stand();")],
        memory,
      });
      expect(memory.links().map((link) => link.path)).toEqual(["shops/999"]);
      expect(turnAt(run, 0).memoryLoaded).toEqual([]);
      expect(turnAt(run, 0).scripts?.[0]?.memoryOps.at(-1)).toMatchObject({ op: "link", ok: true, path: "shops/999" });
    } finally {
      memory.close();
    }
  });

  it("stops with max_decisions once the accepted acts reach maxDecisions", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["hit", "stand"])],
      acts: [actOk(makeObservation(2, ["stand"]))],
      replies: [runCodeReply("await hit();\nawait stand();")],
      config: { maxDecisions: 1 },
    });
    expect(run.summary.outcome).toBe("max_decisions");
    expect(run.bridge.acts).toEqual(["hit"]);
  });

  it("dumps the state and stops with bridge_error on an unknown phase", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, [], { phase: "unknown", decision: null })],
      replies: [],
    });
    expect(run.summary.outcome).toBe("bridge_error");
    expect(run.summary.message).toBe("the bridge reported phase unknown");
    expect(run.recorder.debugDumps).toHaveLength(1);
    expect(run.model.requests).toHaveLength(0);
  });

  it("stops with floor_complete at land_card_choice once stopAfterFloors is reached", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["hit"], { phase: "land_card_choice", run: runState("f1", 1) })],
      replies: [],
      config: { stopAfterFloors: 1 },
    });
    expect(run.summary.outcome).toBe("floor_complete");
    expect(run.model.requests).toHaveLength(0);
  });

  it("does not count the foyer as a floor, so stopAfterFloors 1 plays on in the tavern", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["hit"], { run: runState("foyer", 0) })],
      acts: [
        actOk(makeObservation(2, ["stand"], { run: runState("tavern", 1) })),
        actOk(makeObservation(3, ["pick"], { phase: "land_card_choice", run: runState("tavern", 2) })),
      ],
      replies: [runCodeReply("await hit();"), runCodeReply("await stand();")],
      config: { stopAfterFloors: 1 },
    });
    expect(run.summary.outcome).toBe("floor_complete");
    expect(run.bridge.acts).toEqual(["hit", "stand"]);
    expect(requestAt(run, 1).messages.length).toBeGreaterThan(0);
    expect(run.summary.finalRun?.floor).toBe("tavern");
    expect(run.model.requests).toHaveLength(2);
  });

  it("stops with floor_complete on a floor after the tavern once stopAfterFloors 1 is past the foyer", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["hit"], { run: runState("foyer", 0) })],
      acts: [
        actOk(makeObservation(2, ["stand"], { run: runState("tavern", 1) })),
        actOk(makeObservation(3, ["stand"], { run: runState("lounge", 2) })),
      ],
      replies: [runCodeReply("await hit();"), runCodeReply("await stand();")],
      config: { stopAfterFloors: 1 },
    });
    expect(run.summary.outcome).toBe("floor_complete");
    expect(run.bridge.acts).toEqual(["hit", "stand"]);
    expect(run.model.requests).toHaveLength(2);
    expect(run.summary.finalRun?.floor).toBe("lounge");
  });

  it("lets the director read the script a decision ran, through read_reasoning", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["hit", "stand"])],
      acts: [actOk(makeObservation(2, ["stand"])), actOk(terminal(3, "run_won"))],
      replies: [
        withUsage(runCodeReply("await hit();"), { promptTokens: 60 }),
        callReply("read_reasoning", { seqs: [1] }),
        callReply("give_direction", { direction: "Keep going." }),
        runCodeReply("await stand();"),
      ],
      config: { summarizeAtTokens: 100, direction: { ...ENABLED_DIRECTION_CONFIG, thresholds: [0.5] } },
      directionPrompts: { system: "DIRECTOR", audit: "AUDIT", search: "SEARCH" },
    });
    expect(run.summary.outcome).toBe("won");
    expect(JSON.stringify(requestAt(run, 2).messages)).toContain("await hit();");
    expect(JSON.stringify(requestAt(run, 3).messages)).toContain("Keep going.");
  });

  it("gives the director the stored functions a script used, from the script that stored them, through read_reasoning", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["hit", "stand"])],
      acts: [actOk(makeObservation(2, ["stand", "hit"])), actOk(makeObservation(3, ["hit"])), actOk(terminal(4, "run_won"))],
      replies: [
        withUsage(runCodeReply("function BR3_loop(n) { return n * 2; }\nawait hit();"), { promptTokens: 60 }),
        callReply("give_direction", { direction: "First." }),
        withUsage(runCodeReply("await BR3_loop(5);\nawait stand();"), { promptTokens: 95 }),
        callReply("read_reasoning", { seqs: [2] }),
        callReply("give_direction", { direction: "Second." }),
        runCodeReply("await hit();"),
      ],
      config: { summarizeAtTokens: 100, direction: { ...ENABLED_DIRECTION_CONFIG, thresholds: [0.5, 0.9] } },
      directionPrompts: { system: "DIRECTOR", audit: "AUDIT", search: "SEARCH" },
    });
    expect(run.summary.outcome).toBe("won");
    const toolResult = JSON.stringify(requestAt(run, 4).messages);
    expect(toolResult).toContain("## Stored functions the scripts used");
    expect(toolResult).toContain("### BR3_loop (used by #2)");
    expect(toolResult).toContain("function BR3_loop(n) { return n * 2; }");
  });

  it("sends the summary request with summaryMaxOutputTokens and the other requests with maxOutputTokens", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["hit"])],
      acts: [actOk(terminal(2, "run_won"))],
      replies: [
        runCodeReply("await hit();"),
        runCodeReply("console.log('summary script');"),
        reply("the summary text"),
        runCodeReply("await rejoice();"),
      ],
      config: { summarizeAtTokens: 10, maxOutputTokens: 1000, summaryMaxOutputTokens: 77 },
      finalTurnPrompt: "The run is over: {outcome}.",
    });
    expect(requestAt(run, 0).maxOutputTokens).toBe(1000);
    expect(requestAt(run, 2).maxOutputTokens).toBe(77);
    expect(requestAt(run, 3).maxOutputTokens).toBe(1000);
  });

  it("sends run_code as the only tool on script, summary and final requests", async () => {
    const run = await summaryThenFinal();
    expect(run.model.requests.length).toBe(4);
    for (const request of run.model.requests) {
      expect(request.tools).toEqual([runCodeTool()]);
    }
  });

  it("runs the summary before the final turn when one is due, and ends the reset message with the final prompt", async () => {
    const run = await summaryThenFinal();
    expect(run.recorder.turns.map((turn) => turn.kind)).toEqual(["script", "summary", "summary", "final"]);
    const reset = requestAt(run, 3).messages;
    expect(reset.map((message) => message.role)).toEqual(["system", "user"]);
    expect(reset[1]?.content).toContain("the summary text");
    expect(reset[1]?.content).toMatch(/The run is over: won\.$/);
    expect(turnAt(run, 3).chosenActionId).toBe("rejoice");
    expect(run.summary.outcome).toBe("won");
  });

  it("nudges a summary reply with calls and no text for its text, and does not count it as invalid", async () => {
    const run = await summaryThenFinal();
    expect(requestAt(run, 2).messages.at(-1)).toEqual({ role: "user", content: SUMMARY_NUDGE });
    expect(turnAt(run, 1).parseError).toBeNull();
  });

  // Mistral 5 Flash sends a preamble with its memory call ("I'm saving … first. Then I'll hand off …") and means the
  // summary for the next reply. The preamble must not become the summary: the calls run, then the text is asked for again.
  it("does not take text sent with a summary tool call as the summary", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["hit"])],
      acts: [actOk(terminal(2, "run_won"))],
      replies: [
        runCodeReply("await hit();"),
        {
          ...runCodeReply("console.log('summary script');"),
          content: "I'm saving the lessons first. Then I'll hand off the exact run state.",
        },
        reply("the real summary text"),
        runCodeReply("await rejoice();"),
      ],
      config: { summarizeAtTokens: 10 },
      finalTurnPrompt: "The run is over: {outcome}.",
    });
    expect(run.summary.outcome).toBe("won");
    expect(run.recorder.turns.map((turn) => turn.kind)).toEqual(["script", "summary", "summary", "final"]);
    expect(requestAt(run, 2).messages.at(-1)).toEqual({ role: "user", content: SUMMARY_NUDGE });
    expect(turnAt(run, 1).parseError).toBeNull();
    const reset = requestAt(run, 3).messages[1]?.content;
    expect(reset).toContain("the real summary text");
    expect(reset).not.toContain("saving the lessons first");
  });

  it("keeps the last play script's output in the summary reset, and leaves a summary script's output out of it", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["hit"])],
      acts: [actOk(makeObservation(2, ["stand"])), actOk(terminal(3, "run_won"))],
      replies: [
        runCodeReply("console.log('play output');\nawait hit();"),
        runCodeReply("console.log('summary output');"),
        reply("the summary text"),
        runCodeReply("await stand();"),
      ],
      config: { summarizeAtTokens: 10 },
    });
    expect(run.summary.outcome).toBe("won");
    const reset = requestAt(run, 3).messages[1]?.content;
    expect(reset).toContain("## Last script output\n\nplay output");
    expect(reset).not.toContain("summary output");
  });

  it("emits a speech event with stripped text at the first voice packet, streams the packets, and shows a failure as a notice with no audio", async () => {
    const order: string[] = [];
    let voiceRequested: (() => void) | undefined;
    const requested = new Promise<void>((resolve) => {
      voiceRequested = resolve;
    });
    let resolveVoice: () => void = () => undefined;
    const voice = new Promise<void>((resolve) => {
      resolveVoice = resolve;
    });
    const sink = new RecordingSink();
    const pending = runLoop({
      waits: [makeObservation(1, ["hit"])],
      acts: [actOk(terminal(2, "run_won"))],
      replies: [
        runCodeReply('await speak("[sigh] tough break", "weary");\nawait hit();'),
        reply(null),
      ],
      speech: {
        stream: (text: string) => {
          order.push(`voice:${text}`);
          voiceRequested?.();
          return {
            name: 1,
            audioPath: "/speech/1.wav",
            chunks: (async function* () {
              await voice;
              yield { pcm: Buffer.from([1, 2]), sampleRate: 24000 };
            })(),
          };
        },
      },
      sink,
    });
    await requested;
    expect(order).toEqual(["voice:tough break"]);
    expect(sink.events.some((event) => event.type === "speech")).toBe(false);
    resolveVoice();
    const run = await pending;
    expect(run.sink.events.filter((event) => event.type === "speech")).toEqual([
      { type: "speech", seq: 1, emotion: "weary", text: "tough break", name: 1, stream: true, audio: "/speech/1.wav" },
    ]);
    expect(run.sink.events.filter((event) => event.type === "speech_chunk")).toEqual([
      { type: "speech_chunk", name: 1, pcm: "AQI=", sampleRate: 24000, final: false },
      { type: "speech_chunk", name: 1, pcm: "", sampleRate: 24000, final: true },
    ]);

    const failed = await runLoop({
      waits: [makeObservation(1, ["hit"])],
      acts: [actOk(terminal(2, "run_won"))],
      replies: [runCodeReply('await speak("hi", "weary");\nawait hit();'), reply(null)],
      speech: {
        stream: () => ({
          name: 1,
          audioPath: "/speech/1.wav",
          chunks: (async function* (): AsyncGenerator<{ pcm: Buffer; sampleRate: number }> {
            yield await Promise.reject(new Error("boom"));
          })(),
        }),
      },
    });
    expect(failed.sink.events.filter((event) => event.type === "speech")).toEqual([
      { type: "speech", seq: 1, emotion: "weary", text: "hi", name: 1, audio: null },
    ]);
    expect(failed.lines.some((line) => line.includes("speech: voice generation failed (boom); showing the line without audio"))).toBe(true);
  });

  it("emits a speech event without audio when speech is off", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["hit"])],
      acts: [actOk(terminal(2, "run_won"))],
      replies: [runCodeReply('await speak("nice [laughter]", "amused");\nawait hit();'), reply(null)],
      speech: null,
    });
    expect(run.sink.events.filter((event) => event.type === "speech")).toEqual([
      { type: "speech", seq: 1, emotion: "amused", text: "nice", name: 0, audio: null },
    ]);
  });

  it("refuses an unknown emotion, empty text and tag-only text as script errors, with no speech event", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["hit"]), makeObservation(2, ["hit"])],
      acts: [actOk(makeObservation(2, ["hit"])), actOk(terminal(3, "run_won"))],
      replies: [
        runCodeReply('try { await speak("hi", "nope"); } catch (e) { console.log(e.name + ": " + e.message); }\nawait hit();'),
        runCodeReply("await hit();"),
      ],
    });
    expect(toolAnswers(requestAt(run, 1))).toEqual([
      "RangeError: unknown emotion \"nope\"; use one from the Max emotions list\n> hit: label hit",
    ]);
    expect(run.sink.events.some((event) => event.type === "speech")).toBe(false);

    const empty = await runLoop({
      waits: [makeObservation(1, ["hit"]), makeObservation(2, ["hit"])],
      acts: [actOk(makeObservation(2, ["hit"])), actOk(terminal(3, "run_won"))],
      replies: [
        runCodeReply('try { await speak("   ", "weary"); } catch (e) { console.log(e.message); }\nawait hit();'),
        runCodeReply("await hit();"),
      ],
    });
    expect(toolAnswers(requestAt(empty, 1))).toEqual(["speak needs a line of text\n> hit: label hit"]);

    const tagsOnly = await runLoop({
      waits: [makeObservation(1, ["hit"]), makeObservation(2, ["hit"])],
      acts: [actOk(makeObservation(2, ["hit"])), actOk(terminal(3, "run_won"))],
      replies: [
        runCodeReply('try { await speak("[sigh] [laughter]", "weary"); } catch (e) { console.log(e.message); }\nawait hit();'),
        runCodeReply("await hit();"),
      ],
    });
    expect(toolAnswers(requestAt(tagsOnly, 1))).toEqual(["the line has no words outside its speech tags\n> hit: label hit"]);
  });

  it("nudges Max to speak after 10 silent decisions, then after 25 more silent ones", async () => {
    // The speaking script's own act follows its line, so it is the first of the 25 silent decisions after it.
    const total = FIRST_SPEAK_NUDGE_DECISIONS + 1 + SPEAK_NUDGE_INTERVAL;
    const replies: ScriptedReply[] = Array.from({ length: total }, () => runCodeReply("await hit();"));
    replies[FIRST_SPEAK_NUDGE_DECISIONS] = runCodeReply('await speak("about time", "amused");\nawait hit();');
    const acts = Array.from({ length: total - 1 }, (ignored, index) => actOk(makeObservation(index + 2, ["hit"])));
    acts.push(actOk(terminal(total + 1, "run_won")));
    const run = await runLoop({ waits: [makeObservation(1, ["hit"])], acts, replies });
    expect(run.summary.outcome).toBe("won");
    const last = (index: number): ChatMessage | undefined => requestAt(run, index).messages.at(-1);
    expect(last(FIRST_SPEAK_NUDGE_DECISIONS - 1)?.content).not.toBe(speakNudge(FIRST_SPEAK_NUDGE_DECISIONS));
    expect(last(FIRST_SPEAK_NUDGE_DECISIONS)).toEqual({ role: "user", content: speakNudge(FIRST_SPEAK_NUDGE_DECISIONS) });
    expect(last(total - 2)?.content).not.toBe(speakNudge(SPEAK_NUDGE_INTERVAL));
    expect(last(total - 1)).toEqual({ role: "user", content: speakNudge(SPEAK_NUDGE_INTERVAL) });
    expect(run.sink.events.some((event) => event.type === "speech" && event.text === "about time")).toBe(true);
  });

  it("nudges a run that never speaks at 10, 25 and 50 silent decisions", async () => {
    const total = 51;
    const replies: ScriptedReply[] = Array.from({ length: total }, () => runCodeReply("await hit();"));
    const acts = Array.from({ length: total - 1 }, (ignored, index) => actOk(makeObservation(index + 2, ["hit"])));
    acts.push(actOk(terminal(total + 1, "run_won")));
    const run = await runLoop({ waits: [makeObservation(1, ["hit"])], acts, replies });
    expect(run.summary.outcome).toBe("won");
    const last = (index: number): ChatMessage | undefined => requestAt(run, index).messages.at(-1);
    for (const checkpoint of [FIRST_SPEAK_NUDGE_DECISIONS, SPEAK_NUDGE_INTERVAL, 2 * SPEAK_NUDGE_INTERVAL]) {
      expect(last(checkpoint)).toEqual({ role: "user", content: speakNudge(checkpoint) });
      expect(last(checkpoint - 1)?.content).not.toBe(speakNudge(checkpoint - 1));
    }
    expect(last(FIRST_SPEAK_NUDGE_DECISIONS + SPEAK_NUDGE_INTERVAL)?.content).not.toBe(
      speakNudge(SPEAK_NUDGE_INTERVAL),
    );
  });

  it("does not count a refused speak line toward the nudge", async () => {
    const total = FIRST_SPEAK_NUDGE_DECISIONS + 1;
    const replies: ScriptedReply[] = Array.from({ length: total }, () => runCodeReply("await hit();"));
    replies[0] = runCodeReply('try { await speak("hi", "nope"); } catch { console.log("no"); }\nawait hit();');
    const acts = Array.from({ length: total - 1 }, (ignored, index) => actOk(makeObservation(index + 2, ["hit"])));
    acts.push(actOk(terminal(total + 1, "run_won")));
    const run = await runLoop({ waits: [makeObservation(1, ["hit"])], acts, replies });
    expect(run.summary.outcome).toBe("won");
    expect(requestAt(run, total - 1).messages.at(-1)).toEqual({ role: "user", content: speakNudge(FIRST_SPEAK_NUDGE_DECISIONS) });
    expect(run.sink.events.some((event) => event.type === "speech")).toBe(false);
  });

  it("answers a call to another tool with the only-tool reason, and goes on from its tool message", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["hit"])],
      acts: [actOk(terminal(2, "run_won"))],
      replies: [callReply("other_tool", {}), runCodeReply("await hit();")],
    });
    expect(run.summary.outcome).toBe("won");
    expect(toolAnswers(requestAt(run, 1))).toEqual(["not run: the only tool is run_code"]);
    expect(requestAt(run, 1).messages.at(-1)?.role).toBe("tool");
  });

  it("answers a run_code call whose code is not a string with its not-run reason", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["hit"])],
      acts: [actOk(terminal(2, "run_won"))],
      replies: [callReply(RUN_CODE, { code: 5 }), runCodeReply("await hit();")],
    });
    expect(run.summary.outcome).toBe("won");
    expect(toolAnswers(requestAt(run, 1))).toEqual(["not run: code must be a string"]);
  });

  it("answers a script longer than maxCodeChars with its not-run reason", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["hit"])],
      acts: [actOk(terminal(2, "run_won"))],
      replies: [runCodeReply("await hit();  // padded"), runCodeReply("await hit();")],
      config: { repl: { ...DEFAULT_REPL_CONFIG, maxCodeChars: 12 } },
    });
    expect(run.summary.outcome).toBe("won");
    expect(toolAnswers(requestAt(run, 1))).toEqual(["not run: code is longer than 12 characters"]);
  });

  it("resets the invalid count on a valid reply", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["hit", "stand"])],
      acts: [actOk(makeObservation(2, ["stand"])), actOk(terminal(3, "run_won"))],
      replies: [reply("no tool here"), runCodeReply("await hit();"), callReply("other_tool", {}), runCodeReply("await stand();")],
      config: { maxInvalidRetries: 1 },
    });
    expect(run.summary.outcome).toBe("won");
    expect(run.summary.reAsks).toBe(2);
  });

  it("sends no observation dump and no decision prompt in any request", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["hit", "stand"])],
      acts: [actOk(makeObservation(2, ["stand"])), actOk(terminal(3, "run_won"))],
      replies: [runCodeReply("await hit();"), runCodeReply("await stand();")],
    });
    expect(run.model.requests.length).toBeGreaterThan(1);
    for (const request of run.model.requests) {
      const text = JSON.stringify(request.messages);
      expect(text).not.toContain("## Observation");
      expect(text).not.toContain("Choose an action");
    }
  });

  it("throws RunStopped to the next act of a script once a limit stops the run", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["hit", "stand"])],
      acts: [actOk(makeObservation(2, ["stand"]))],
      replies: [runCodeReply("try {\n  await hit();\n  await stand();\n} catch (error) {\n  console.log(error.name);\n}")],
      config: { maxDecisions: 1 },
    });
    expect(run.summary.outcome).toBe("max_decisions");
    expect(run.bridge.acts).toEqual(["hit"]);
    expect(turnAt(run, 0).scripts?.[0]?.output).toContain("RunStopped");
  });

  it("tells a script that the harness chooses the deck when a deck screen comes up after the harness setup", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["hit"])],
      acts: [
        actOk(makeObservation(2, ["deck:001"], { phase: "deck_selection" })),
        actOk(makeObservation(3, ["confirm_deck"], { phase: "deck_selection" })),
        actOk(terminal(4, "run_won")),
      ],
      replies: [runCodeReply("await hit();\ntry {\n  await hit();\n} catch (error) {\n  console.log(error.message);\n}")],
      config: { startingDeck: { mode: "harness", priority: ["001"], difficulty: null } },
    });
    expect(turnAt(run, 0).scripts?.[0]?.output).toContain("the harness chooses the deck");
    expect(run.bridge.acts).toEqual(["hit", "deck:001", "confirm_deck"]);
  });

  it("runs the final turn's scripts, so memory works in them, and await grieve() ends the turn", async () => {
    const memory = MemoryStore.open(":memory:", { maxTextChars: 2000 });
    try {
      const run = await runLoop({
        waits: [terminal(1, "run_lost")],
        replies: [runCodeReply("await memory.save('notes/final', 'F', 'a final note', []);\nawait grieve();")],
        finalTurnPrompt: "The run is over: {outcome}.",
        memory,
      });
      expect(run.summary.outcome).toBe("lost");
      expect(memory.list().map((entry) => entry.path)).toContain("notes/final");
      expect(run.bridge.acts).toEqual([]);
      const final = turnAt(run, 0);
      expect(final.kind).toBe("final");
      expect(final.chosenActionId).toBe("grieve");
      expect(final.scripts?.[0]?.memoryOps[0]).toMatchObject({ op: "save", ok: true });
    } finally {
      memory.close();
    }
  });

  it("asks the final turn for grieve() again when its reply does not end with it", async () => {
    const run = await runLoop({
      waits: [terminal(1, "run_lost")],
      replies: [runCodeReply("1 + 1"), runCodeReply("await grieve();")],
      finalTurnPrompt: "The run is over: {outcome}.",
    });
    expect(run.summary.outcome).toBe("lost");
    expect(finalReAsk("grieve")).toBe("End the turn with `grieve()`.");
    expect(requestAt(run, 1).messages.at(-1)).toEqual({ role: "user", content: finalReAsk("grieve") });
    expect(turnAt(run, 1).chosenActionId).toBe("grieve");
  });
});

describe("runAgentRun: sleeve decisions", () => {
  const SLEEVE_HEADING = "## Sleeve decisions since the last direction";

  // The text of a request: its messages, one after another.
  function textOf(request: ChatRequest): string {
    return request.messages.map((message) => message.content).join("\n\n");
  }

  // An encounter observation against "Foe": the player at 12 of 21 with the given hand, Advantage, relics and actions.
  function sleeveObservation(
    seq: number,
    actionIds: readonly string[],
    hand: CardView[],
    options: { advantage?: number; relics?: RelicView[] } = {},
  ): Observation {
    return makeObservation(seq, actionIds, {
      run: runState("floor", 1),
      encounter: encounterState({
        player: sideState({ score: 12, maxScore: 21, advantage: options.advantage ?? 1, hand, relics: options.relics ?? [] }),
      }),
    });
  }

  // A run with the director on: the first act (hit) is taken on the first observation, the director gives a direction before the
  // next play turn (request 1), and the play turn stands and ends the run.
  function directedRun(first: Observation): Promise<Run> {
    return runLoop({
      waits: [first],
      acts: [actOk(makeObservation(2, ["stand"])), actOk(terminal(3, "run_won"))],
      replies: [
        withUsage(runCodeReply("await hit();"), { promptTokens: 60 }),
        callReply("give_direction", { direction: "Keep going." }),
        runCodeReply("await stand();"),
      ],
      config: { summarizeAtTokens: 100, direction: { ...ENABLED_DIRECTION_CONFIG, thresholds: [0.5] } },
      directionPrompts: { system: "DIRECTOR", audit: "AUDIT", search: "SEARCH" },
    });
  }

  it("shows the director the act when the player could play two sleeve cards", async () => {
    const run = await directedRun(
      sleeveObservation(1, ["hit", "play_hand:0", "play_hand:1"], [cardView("ace", { name: "Ace" }), cardView("king", { name: "King" })]),
    );
    const text = textOf(requestAt(run, 1));
    expect(text).toContain("#1 vs Foe: score 12/21, Advantage 1\nCould play:\n  Ace ");
    expect(text).toContain("\n  King ");
    expect(text).toContain("Took: label hit");
  });

  it("does not record an act when the player could play one sleeve card", async () => {
    const run = await directedRun(
      sleeveObservation(1, ["hit", "play_hand:0"], [cardView("ace", { name: "Ace" }), cardView("king", { name: "King" })]),
    );
    expect(textOf(requestAt(run, 1))).toContain(`${SLEEVE_HEADING}\n\n(none)`);
  });

  it("records a sleeve play even when the player could play only one sleeve card", async () => {
    const run = await runLoop({
      waits: [sleeveObservation(1, ["hit", "play_hand:0"], [cardView("ace", { name: "Ace" })])],
      acts: [actOk(makeObservation(2, ["stand"])), actOk(terminal(3, "run_won"))],
      replies: [
        withUsage(runCodeReply("await hand[0].play();"), { promptTokens: 60 }),
        callReply("give_direction", { direction: "Keep going." }),
        runCodeReply("await stand();"),
      ],
      config: { summarizeAtTokens: 100, direction: { ...ENABLED_DIRECTION_CONFIG, thresholds: [0.5] } },
      directionPrompts: { system: "DIRECTOR", audit: "AUDIT", search: "SEARCH" },
    });
    const text = textOf(requestAt(run, 1));
    expect(text).toContain("#1 vs Foe: score 12/21, Advantage 1\nCould play:\n  Ace ");
    expect(text).toContain("Took: label play_hand:0");
  });

  it("counts every sleeve card while a Bargaining Chip can buy Advantage, and marks the block buyable", async () => {
    const relic = { id: "001", name: "Bargaining Chip", text: "", clickable: true };
    const run = await directedRun(
      sleeveObservation(1, ["hit", "activate_relic:0"], [cardView("ace", { name: "Ace" }), cardView("king", { name: "King" })], {
        advantage: 0,
        relics: [relic],
      }),
    );
    const text = textOf(requestAt(run, 1));
    expect(text).toContain("#1 vs Foe: score 12/21, Advantage 0 (buyable)\nCould play:\n  Ace ");
    expect(text).toContain("\n  King ");
  });

  it("counts a foil sleeve card with Advantage 0, which its play does not cost", async () => {
    const run = await directedRun(
      sleeveObservation(
        1,
        ["hit", "play_hand:0", "play_hand:1"],
        [cardView("ace", { name: "Ace", foil: true }), cardView("king", { name: "King", foil: true })],
        { advantage: 0 },
      ),
    );
    const text = textOf(requestAt(run, 1));
    expect(text).toContain("#1 vs Foe: score 12/21, Advantage 0\nCould play:\n  Ace ");
    expect(text).not.toContain("(buyable)");
  });

  it("clears the sleeve decisions once a direction is given, so the next director sees none", async () => {
    const run = await runLoop({
      waits: [sleeveObservation(1, ["hit", "play_hand:0", "play_hand:1"], [cardView("ace", { name: "Ace" }), cardView("king", { name: "King" })])],
      acts: [actOk(makeObservation(2, ["stand"])), actOk(makeObservation(3, ["hit"])), actOk(terminal(4, "run_won"))],
      replies: [
        withUsage(runCodeReply("await hit();"), { promptTokens: 60 }),
        callReply("give_direction", { direction: "First." }),
        withUsage(runCodeReply("await stand();"), { promptTokens: 95 }),
        callReply("give_direction", { direction: "Second." }),
        runCodeReply("await hit();"),
      ],
      config: { summarizeAtTokens: 100, direction: { ...ENABLED_DIRECTION_CONFIG, thresholds: [0.5, 0.9] } },
      directionPrompts: { system: "DIRECTOR", audit: "AUDIT", search: "SEARCH" },
    });
    expect(run.summary.outcome).toBe("won");
    expect(textOf(requestAt(run, 1))).toContain("#1 vs Foe");
    expect(textOf(requestAt(run, 3))).toContain(`${SLEEVE_HEADING}\n\n(none)`);
    expect(textOf(requestAt(run, 3))).not.toContain("#1 vs Foe");
  });

  it("records nothing, and asks no director, when direction is off", async () => {
    const run = await runLoop({
      waits: [sleeveObservation(1, ["hit", "play_hand:0", "play_hand:1"], [cardView("ace", { name: "Ace" }), cardView("king", { name: "King" })])],
      acts: [actOk(terminal(2, "run_won"))],
      replies: [runCodeReply("await hit();")],
    });
    expect(run.summary.outcome).toBe("won");
    expect(run.model.requests).toHaveLength(1);
  });
});

describe("runAgentRun: run_code events", () => {
  function eventsOf<T extends ViewerEventBody["type"]>(sink: RecordingSink, type: T): Extract<ViewerEventBody, { type: T }>[] {
    return sink.events.filter((event): event is Extract<ViewerEventBody, { type: T }> => event.type === type);
  }

  it("brackets a script with its code, and its acts carry the seqs their answers carry", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["hit", "stand"])],
      acts: [actOk(makeObservation(2, ["stand"])), actOk(terminal(3, "run_won"))],
      replies: [runCodeReply("await hit();\nawait stand();")],
    });
    const types = run.sink.events.map((event) => event.type);
    const started = eventsOf(run.sink, "code_started");
    expect(started).toMatchObject([{ seq: 1, callId: "call-1", code: "await hit();\nawait stand();" }]);
    expect(types.indexOf("code_started")).toBeLessThan(types.indexOf("answer"));
    expect(types.indexOf("code_finished")).toBeGreaterThan(types.lastIndexOf("act_result"));
    const finished = eventsOf(run.sink, "code_finished");
    expect(finished).toMatchObject([{ seq: 1, callId: "call-1", outcome: "ok" }]);
    expect(finished[0]?.entries).toMatchObject([
      { kind: "act", seq: 1, actionId: "hit" },
      { kind: "text", style: "notice" },
      { kind: "act", seq: 2, actionId: "stand" },
    ]);
    const answerSeqs = eventsOf(run.sink, "answer").map((answer) => answer.seq);
    expect(answerSeqs).toEqual([1, 2]);
    expect(finished[0]?.entries.flatMap((entry) => (entry.kind === "text" ? [] : [entry.seq]))).toEqual(answerSeqs);
  });

  it("emits the pair for a call that did not run, with its code and the reason it was answered with", async () => {
    const first: ToolCall = { id: "call-1", name: RUN_CODE, arguments: JSON.stringify({ code: "await hit();" }) };
    const second: ToolCall = { id: "call-2", name: RUN_CODE, arguments: JSON.stringify({ code: "await stand();" }) };
    const run = await runLoop({
      waits: [makeObservation(1, ["hit", "stand"])],
      acts: [actOk(terminal(2, "run_won"))],
      replies: [{ ...runCodeReply("await hit();"), toolCalls: [first, second] }],
      config: { repl: { ...DEFAULT_REPL_CONFIG, database: ":memory:", maxScriptsPerReply: 1 } },
    });
    expect(eventsOf(run.sink, "code_started").map((event) => [event.callId, event.code])).toEqual([
      ["call-1", "await hit();"],
      ["call-2", "await stand();"],
    ]);
    expect(eventsOf(run.sink, "code_finished")[1]).toMatchObject({
      callId: "call-2",
      outcome: "not_run",
      output: notRunText("at most 1 scripts per reply"),
      entries: [],
      cpuMs: 0,
      wallMs: 0,
      killReason: null,
      env: { saved: [], forgot: [], notSaved: [] },
    });
  });

  it("emits the pair for the summary's script and the final turn's script too", async () => {
    const run = await summaryThenFinal();
    const started = eventsOf(run.sink, "code_started");
    expect(started.map((event) => event.code)).toEqual(["await hit();", "console.log('summary script');", "await rejoice();"]);
    expect(eventsOf(run.sink, "code_finished")).toHaveLength(started.length);
  });

  it("gives a reply the characters of its tool calls' names and arguments, which its completion tokens include", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["hit", "stand"])],
      acts: [actOk(terminal(2, "run_won"))],
      replies: [runCodeReply("await hit();")],
    });
    const argumentsText = JSON.stringify({ code: "await hit();" });
    expect(eventsOf(run.sink, "reply")[0]).toMatchObject({ seq: 1, toolCallChars: RUN_CODE.length + argumentsText.length });
  });
});

// A split run's config: the split is on, and the limits a split run must not have are off.
const SPLIT_CONFIG: Partial<AgentConfig> = {
  split: { enabled: true, graceTokens: 1000 },
  summarizeAtTokens: 10,
  maxDecisions: null,
  maxCostUsdPerRun: null,
};

const SPLIT_RECORD: Continuation["record"] = {
  kind: "split",
  summary: "earlier summary",
  direction: "go left",
  lastScriptOutput: "old output",
  summaries: 2,
};

function titleObservation(actionIds: readonly string[]): Observation {
  return makeObservation(1, actionIds, { phase: "title" });
}

describe("runAgentRun: split runs", () => {
  it("stops at the first room pick once the history is due, after summarizing it and writing the handoff record", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["room:1", "room:2"], { phase: "room_choice" })],
      acts: [actOk(makeObservation(2, ["hit"], { phase: "encounter" }))],
      replies: [withUsage(runCodeReply("await room(1);"), { promptTokens: 20 }), reply("the summary text")],
      config: SPLIT_CONFIG,
    });
    expect(run.summary.outcome).toBe("split");
    expect(run.summary.summaries).toBe(1);
    expect(run.bridge.acts).toEqual(["room:1"]);
    expect(run.model.requests).toHaveLength(2);
    expect(run.recorder.records).toEqual([
      expect.objectContaining({
        kind: "split",
        summary: "the summary text",
        direction: null,
        summaries: 1,
      }),
    ]);
  });

  it("does not split at a room pick made before the history is due", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["room:1"], { phase: "room_choice" })],
      acts: [actOk(terminal(2, "run_won"))],
      replies: [withUsage(runCodeReply("await room(1);"), { promptTokens: 5 })],
      config: SPLIT_CONFIG,
    });
    expect(run.summary.outcome).toBe("won");
    expect(run.recorder.records).toEqual([]);
  });

  it("summarizes in the run past the grace, keeps playing, and writes no record", async () => {
    const run = await runLoop({
      waits: [makeObservation(1, ["hit"])],
      acts: [actOk(makeObservation(2, ["hit"])), actOk(terminal(3, "run_won"))],
      replies: [
        withUsage(runCodeReply("await hit();"), { promptTokens: 20 }),
        reply("the summary text"),
        runCodeReply("await hit();"),
      ],
      config: { ...SPLIT_CONFIG, split: { enabled: true, graceTokens: 5 } },
    });
    expect(run.summary.outcome).toBe("won");
    expect(run.summary.summaries).toBe(1);
    expect(run.recorder.records).toEqual([]);
    expect(run.bridge.acts).toEqual(["hit", "hit"]);
  });

  it("lets a new game start on the title of a split run when the title offers no save", async () => {
    const run = await runLoop({
      waits: [titleObservation(["new_game"])],
      acts: [actOk(terminal(2, "run_won"))],
      replies: [runCodeReply("await new_game();")],
      config: SPLIT_CONFIG,
    });
    expect(run.summary.outcome).toBe("won");
    expect(run.bridge.acts).toEqual(["new_game"]);
  });

  it("stops with save_mismatch on a new game when the title offers a save to continue", async () => {
    const run = await runLoop({
      waits: [titleObservation(["continue", "new_game"])],
      replies: [],
      config: SPLIT_CONFIG,
    });
    expect(run.summary.outcome).toBe("save_mismatch");
    expect(run.summary.message).toContain("agent --continue");
    expect(run.bridge.acts).toEqual([]);
    expect(run.model.requests).toHaveLength(0);
  });

  it("presses continue on the title, seeds the history from the record, and plays on", async () => {
    const run = await runLoop({
      waits: [titleObservation(["continue", "new_game"])],
      acts: [actOk(makeObservation(2, ["hit"])), actOk(terminal(3, "run_won"))],
      replies: [runCodeReply("await hit();")],
      config: SPLIT_CONFIG,
      continuation: { runId: "run-a", record: SPLIT_RECORD },
    });
    expect(run.summary.outcome).toBe("won");
    expect(run.bridge.acts).toEqual(["continue", "hit"]);
    expect(run.lines).toContain("continued from run run-a; the history was replaced before decision #2");
    const first = requestAt(run, 0);
    const text = JSON.stringify(first.messages);
    expect(text).toContain("earlier summary");
    expect(text).toContain("go left");
    expect(text).toContain("old output");
    expect(run.recorder.records).toEqual([]);
  });

  it("stops with save_mismatch when a continuation's title offers no save to continue", async () => {
    const run = await runLoop({
      waits: [titleObservation(["new_game"])],
      replies: [],
      config: SPLIT_CONFIG,
      continuation: { runId: "run-a", record: SPLIT_RECORD },
    });
    expect(run.summary.outcome).toBe("save_mismatch");
    expect(run.summary.message).toContain("run-a");
    expect(run.bridge.acts).toEqual([]);
    expect(run.model.requests).toHaveLength(0);
  });
});
