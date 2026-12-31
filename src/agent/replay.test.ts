import { describe, expect, it, vi } from "vitest";
import type { ChatMessage, ChatModel, ChatRequest, ChatResult } from "../chat/types.js";
import { MemoryStore } from "../memory/store.js";
import type { Memory, MemoryCondition, MemoryLink } from "../memory/types.js";
import { DEFAULT_REPL_CONFIG, DISABLED_DIRECTION_CONFIG, DISABLED_SPEECH_CONFIG } from "./config.js";
import { ENABLED_DIRECTION_CONFIG, ScriptedModel, toolReply, makeObservation, testConfig } from "./test-support.js";
import type { TurnRecord } from "./loop.js";
import { chooseActionTool, viewCardsTool } from "./replay-legacy.js";
import {
  REPLAY_MEMORY_NOTE,
  REPLAY_VARIANTS,
  assistantMessageFromRecord,
  buildReplayCase,
  buildReplayVariants,
  buildRunStartMemoryPrompt,
  offeredActionIds,
  parseObservationMessage,
  parseRunConfigRecord,
  parseTurnRecords,
  replayDecision,
  replayRefusal,
  replayMemoryNote,
  selectReplayTarget,
  stripObservationSection,
  systemPromptWithMemory,
  systemPromptWithoutMemory,
  toolResultMessages,
  toolResultText,
  type ReplayPromptFiles,
  type ReplaySystemPrompt,
} from "./replay.js";

function userMessage(content: string): ChatMessage {
  return { role: "user", content };
}

function promptFiles(text = "SYSTEM"): ReplayPromptFiles {
  return { text, files: [], allMatch: true };
}

function noMemoryPrompt(text = "SYSTEM"): ReplaySystemPrompt {
  return systemPromptWithoutMemory(promptFiles(text), null);
}

function memoryAt(path: string, createdAt: string, conditions: MemoryCondition[] = []): Memory {
  const segment = path.split("/").at(-1) ?? path;
  const title = `${segment.charAt(0).toUpperCase()}${segment.slice(1)}`;
  return {
    path,
    title,
    text: `${title} text`,
    conditions,
    createdAt,
    updatedAt: createdAt,
    authorRunId: null,
    authorModel: null,
  };
}

function moveText(seq: number, ids: readonly string[]): string {
  return [
    "## Observation",
    "```json",
    JSON.stringify(makeObservation(seq, ids), null, 2),
    "```",
    "",
    "Call choose_action exactly once with one of decision.actions[].id.",
  ].join("\n");
}

function record(overrides: Partial<TurnRecord> & Pick<TurnRecord, "kind" | "seq">): TurnRecord {
  const base: TurnRecord = {
    kind: overrides.kind,
    seq: overrides.seq,
    phase: "encounter",
    attempt: 1,
    model: "test/model",
    historyLength: 2,
    appended: [],
    content: null,
    reasoning: null,
    finishReason: "stop",
    usage: null,
    latencyMs: null,
    provider: null,
    generationId: null,
    chosenActionId: null,
    parseError: null,
    modelError: null,
    act: { result: "not_attempted" },
    memoryOps: [],
    memoryLoaded: [],
  };
  return { ...base, ...overrides };
}

function moveRecord(seq: number, ids: readonly string[], overrides: Partial<TurnRecord> = {}): TurnRecord {
  return record({
    kind: "move",
    seq,
    appended: [userMessage(moveText(seq, ids))],
    toolCalls: [{ name: "choose_action", arguments: JSON.stringify({ actionId: ids[0] ?? "" }) }],
    chosenActionId: ids[0] ?? null,
    act: { result: "ok", log: ["one"] },
    ...overrides,
  });
}

function summaryRecord(seq: number): TurnRecord {
  return record({
    kind: "summary",
    seq,
    historyLength: 4,
    appended: [userMessage("SUMMARIZE NOW")],
    content: "A SUMMARY",
  });
}

const RESET_PREFIX = "## Summary of the run so far\n\nA SUMMARY\n\n## Result\nAccepted: a (label a)\n- one";

// The first move after a summary: its message opens with the summary and repeats the last act's result as text.
function resetRecord(seq: number, ids: readonly string[]): TurnRecord {
  return record({
    kind: "move",
    seq,
    appended: [userMessage(`${RESET_PREFIX}\n\n${moveText(seq, ids)}`)],
    toolCalls: [{ name: "choose_action", arguments: JSON.stringify({ actionId: ids[0] ?? "" }) }],
    chosenActionId: ids[0] ?? null,
    act: { result: "ok", log: ["one"] },
  });
}

function recordWindow(): TurnRecord[] {
  return [
    moveRecord(1, ["a", "b"]),
    summaryRecord(1),
    resetRecord(1, ["a", "b"]),
    moveRecord(2, ["a", "b"], { historyLength: 5 }),
    moveRecord(3, ["x", "y"], { historyLength: 8, chosenActionId: "y" }),
  ];
}

function variantNamed(records: readonly TurnRecord[], seq: number, name: string): ReturnType<typeof buildReplayCase>["variants"][number] {
  const built = buildReplayCase(records, seq, "SYSTEM", true, REPLAY_VARIANTS);
  const variant = built.variants.find((entry) => entry.name === name);
  if (variant === undefined) {
    throw new Error(`no variant ${name}`);
  }
  return variant;
}

describe("replay: turning recorded turns into a history", () => {
  it("builds fresh from the target's appended messages only", () => {
    const records = recordWindow();
    const fresh = variantNamed(records, 3, "fresh");
    expect(fresh.messages.map((message) => message.role)).toEqual(["system", "user"]);
    expect(fresh.messages[0]).toEqual({ role: "system", content: "SYSTEM" });
    expect(fresh.messages[1]?.content).toBe(moveText(3, ["x", "y"]));
  });

  it("builds summary from the first post-summary message with its observation section removed", () => {
    const records = recordWindow();
    const summary = variantNamed(records, 3, "summary");
    expect(summary.messages.map((message) => message.role)).toEqual(["system", "user", "user"]);
    expect(summary.messages[1]?.content).toBe(RESET_PREFIX);
    expect(summary.messages[1]?.content).not.toContain("## Observation");
    expect(summary.messages[2]?.content).toBe(moveText(3, ["x", "y"]));
  });

  it("builds full from every appended message and assistant reply of the window, with a tool result per move", () => {
    const records = recordWindow();
    const full = variantNamed(records, 3, "full");
    expect(full.messages.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "user",
      "assistant",
      "tool",
      "user",
    ]);
    expect(full.messages[1]?.content).toContain(RESET_PREFIX);
    expect(full.messages[2]).toEqual({
      role: "assistant",
      content: "",
      toolCalls: [{ id: "", name: "choose_action", arguments: '{"actionId":"a"}' }],
    });
    expect(full.messages[3]).toEqual({
      role: "tool",
      content: "## Result\nAccepted: a (label a)\n- one",
      toolName: "choose_action",
    });
    expect(full.messages[4]?.content).toBe(moveText(2, ["a", "b"]));
    // The target's own reply is not part of the request it answered.
    expect(full.messages.at(-1)?.content).toBe(moveText(3, ["x", "y"]));
  });

  it("checks the full history against the target's historyLength and warns on a mismatch", () => {
    const records = recordWindow();
    const full = variantNamed(records, 3, "full");
    expect(full.messages).toHaveLength(8);
    expect(full.targetHistoryLength).toBe(8);
    expect(full.historyLengthMatches).toBe(true);
    expect(full.warning).toBeNull();

    const mismatched = recordWindow();
    const target = mismatched[4];
    if (target === undefined) {
      throw new Error("the window lost its target");
    }
    target.historyLength = 9;
    const warned = variantNamed(mismatched, 3, "full");
    expect(warned.historyLengthMatches).toBe(false);
    expect(warned.warning).toContain("8");
    expect(warned.warning).toContain("9");
  });

  it("starts full at the run's first move and falls back to fresh when there is no summary", () => {
    const records = [moveRecord(1, ["a", "b"]), moveRecord(2, ["x", "y"], { historyLength: 5 })];
    const built = buildReplayCase(records, 2, "SYSTEM", false, REPLAY_VARIANTS);
    const byName = new Map(built.variants.map((variant) => [variant.name, variant]));
    const fresh = byName.get("fresh");
    const summary = byName.get("summary");
    const full = byName.get("full");
    expect(summary?.messages).toEqual(fresh?.messages);
    expect(full?.messages.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "user",
    ]);
    expect(full?.historyLengthMatches).toBe(true);
  });

  it("targets the last attempt of a re-asked decision", () => {
    const records = [
      moveRecord(1, ["a"]),
      summaryRecord(1),
      moveRecord(1, ["a"]),
      moveRecord(1, ["a"], { attempt: 2, appended: [userMessage("RETRY")], historyLength: 5 }),
    ];
    const window = selectReplayTarget(records, 1);
    expect(window.targetIndex).toBe(3);
    expect(window.target.attempt).toBe(2);
    expect(window.targetTurnNumber).toBe(4);
    expect(window.summaryTurnNumber).toBe(2);
    expect(window.firstPostSummaryMoveIndex).toBe(2);
    const full = buildReplayVariants(records, window, "SYSTEM", false, ["full"])[0];
    expect(full?.messages.at(-1)?.content).toBe("RETRY");
    // The observation of the decision comes from the message that opened attempt 1, not from the re-ask.
    expect(String(full?.messages[1]?.content)).toContain('"seq": 1,');
  });

  it("leaves out an empty answer's record, which added nothing to the history", () => {
    const reset = userMessage(`${RESET_PREFIX}\n\n${moveText(1, ["a"])}`);
    const records = [
      moveRecord(1, ["a"]),
      summaryRecord(1),
      record({ kind: "move", seq: 1, appended: [reset], content: "", parseError: "the answer was empty." }),
      record({ kind: "move", seq: 1, attempt: 2, appended: [reset], historyLength: 2 }),
    ];
    const window = selectReplayTarget(records, 1);
    expect(window.targetIndex).toBe(3);
    const full = buildReplayVariants(records, window, "SYSTEM", false, ["full"])[0];
    expect(full?.messages.map((message) => message.role)).toEqual(["system", "user"]);
    expect(full?.historyLengthMatches).toBe(true);
  });
});

describe("replay: message pieces", () => {
  it("strips the observation section and nothing else", () => {
    expect(stripObservationSection(`BEFORE\n\n${moveText(1, ["a"])}`)).toBe("BEFORE");
    expect(stripObservationSection("no observation here")).toBe("no observation here");
  });

  it("adds reasoning to an assistant message only when the config keeps it", () => {
    const target = moveRecord(1, ["a"], { reasoning: "because" });
    expect(assistantMessageFromRecord(target, true)).toEqual({
      role: "assistant",
      content: "",
      reasoning: "because",
      toolCalls: [{ id: "", name: "choose_action", arguments: '{"actionId":"a"}' }],
    });
    expect(assistantMessageFromRecord(target, false)).toEqual({
      role: "assistant",
      content: "",
      toolCalls: [{ id: "", name: "choose_action", arguments: '{"actionId":"a"}' }],
    });
  });

  it("synthesizes the tool result from the act and the answer's memory ops", () => {
    const observation = makeObservation(1, ["a", "b"]);
    const accepted = moveRecord(1, ["a", "b"], { act: { result: "ok", log: ["one", "two"] } });
    expect(toolResultText(accepted, observation)).toBe("## Result\nAccepted: a (label a)\n- one\n- two");
    expect(toolResultMessages(accepted, observation)).toEqual([
      { role: "tool", content: "## Result\nAccepted: a (label a)\n- one\n- two", toolName: "choose_action" },
    ]);

    const withMemory = moveRecord(1, ["a"], {
      memoryOps: [{ op: "save", path: "cards/knife", ok: true, created: ["cards"] }],
    });
    expect(toolResultText(withMemory, observation)).toBe(
      "## Result\nAccepted: a (label a)\n- one\n\n## Memory\n- saved cards/knife (created cards)",
    );

    const refused = moveRecord(1, ["a"], { act: { result: "action_rejected", error: "nope" } });
    expect(toolResultText(refused, observation)).toBe("## Result\nRefused (action_rejected): nope\n- (no messages)");
  });

  it("extracts the offered action ids and the observation from a move message", () => {
    const observation = makeObservation(7, ["a", "b"]);
    expect(offeredActionIds(observation)).toEqual(["a", "b"]);
    expect(offeredActionIds({ ...observation, decision: null })).toEqual([]);
    expect(parseObservationMessage(moveText(7, ["a", "b"]))).toEqual(observation);
    expect(parseObservationMessage("no observation")).toBeNull();
  });

  it("ignores a marker that appears inside the observation's own text", () => {
    const observation = makeObservation(7, ["a", "b"], { dialogue: "## Observation is the heading" });
    const text = [
      "## Observation",
      "```json",
      JSON.stringify(observation, null, 2),
      "```",
      "",
      "Call choose_action exactly once with one of decision.actions[].id.",
    ].join("\n");
    expect(parseObservationMessage(text)).toEqual(observation);
    expect(stripObservationSection(`BEFORE\n\n${text}`)).toBe("BEFORE");
  });
});

const STARTED_AT = "2026-10-28T16:10:55.211Z";

// The store as it stands now: three memories existed at STARTED_AT (the boundary included), two came later.
function snapshotMemories(): Memory[] {
  return [
    memoryAt("before", "2026-10-28T16:10:55.211Z"),
    memoryAt("early", "2026-10-28T10:00:00.000Z"),
    memoryAt("after", "2026-10-28T16:10:55.212Z"),
    memoryAt("later", "2026-10-28T17:46:28.574Z"),
    memoryAt("strategy/always", "2026-10-28T09:00:00.000Z", [{ kind: "always", id: null }]),
  ];
}

describe("replay: view rounds", () => {
  const PILE = "## Draw pile (1 card, sorted, not in draw order)\n```json\n[]\n```";
  const viewCall = { name: "view_cards", arguments: '{"pile":"draw_pile"}' };
  const chooseCall = { name: "choose_action", arguments: '{"actionId":"a"}' };

  // The opening move of a decision that then made a view call: the move's message, the view's result, and no choice.
  function viewRound(seq: number, ids: readonly string[]): TurnRecord {
    return record({
      kind: "move",
      seq,
      appended: [userMessage(moveText(seq, ids))],
      toolCalls: [viewCall],
      toolResults: [PILE],
      historyLength: 2,
    });
  }

  // The choice that followed the view round: it adds no messages of its own.
  function choiceAfterViews(seq: number, historyLength: number): TurnRecord {
    return record({
      kind: "move",
      seq,
      attempt: 2,
      appended: [],
      toolCalls: [chooseCall],
      chosenActionId: "a",
      act: { result: "ok", log: [] },
      historyLength,
    });
  }

  it("builds fresh and full from the opening move, with the view exchange, for a choice made after a view round", () => {
    const records = [viewRound(2, ["a", "b"]), choiceAfterViews(2, 4)];
    const window = selectReplayTarget(records, 2);
    expect(window.targetIndex).toBe(1);
    const built = buildReplayVariants(records, window, "SYSTEM", false, ["fresh", "summary", "full"]);
    const fresh = built.find((variant) => variant.name === "fresh");
    expect(fresh?.messages.map((message) => message.role)).toEqual(["system", "user", "assistant", "tool"]);
    expect(fresh?.messages[3]).toEqual({ role: "tool", content: PILE, toolName: "view_cards" });
    // Without a summary the summary variant is the fresh one.
    expect(built.find((variant) => variant.name === "summary")?.messages).toEqual(fresh?.messages);
    const full = built.find((variant) => variant.name === "full");
    expect(full?.messages).toEqual(fresh?.messages);
    expect(full?.historyLengthMatches).toBe(true);
    expect(full?.warning).toBeNull();
  });

  it("warns when the rebuilt history of a choice after a view round is not the length the request had", () => {
    const records = [viewRound(2, ["a", "b"]), choiceAfterViews(2, 5)];
    const window = selectReplayTarget(records, 2);
    const full = buildReplayVariants(records, window, "SYSTEM", false, ["full"])[0];
    expect(full?.messages).toHaveLength(4);
    expect(full?.historyLengthMatches).toBe(false);
    expect(full?.warning).toBe("full has 4 messages but the target request had 5");
  });

  it("gives each tool call of a record its own recorded text, and derives the text for a record with none", () => {
    const recorded = record({
      kind: "move",
      seq: 1,
      appended: [userMessage(moveText(1, ["a"]))],
      toolCalls: [chooseCall, viewCall],
      toolResults: ["## Result\nAccepted: a (label a)", PILE],
      chosenActionId: "a",
      act: { result: "ok", log: [] },
    });
    expect(toolResultMessages(recorded, null)).toEqual([
      { role: "tool", content: "## Result\nAccepted: a (label a)", toolName: "choose_action" },
      { role: "tool", content: PILE, toolName: "view_cards" },
    ]);

    const derived = record({
      kind: "move",
      seq: 1,
      toolCalls: [chooseCall, viewCall],
      chosenActionId: "a",
      act: { result: "ok", log: [] },
    });
    const text = "## Result\nAccepted: a (a)\n- (no messages)";
    expect(toolResultMessages(derived, null)).toEqual([
      { role: "tool", content: text, toolName: "choose_action" },
      { role: "tool", content: text, toolName: "view_cards" },
    ]);
  });
});

describe("replay: the run-start memory prompt", () => {
  it("keeps the memories created at or before the start and puts the always ones in the full-text section", () => {
    // Edited after the run started: createdAt, not updatedAt, decides membership.
    const edited = memoryAt("edited", "2026-10-28T09:00:00.000Z");
    edited.updatedAt = "2026-10-28T18:00:00.000Z";
    const built = buildRunStartMemoryPrompt([...snapshotMemories(), edited], [], STARTED_AT);
    expect(built.count).toBe(4);
    expect(built.always).toBe(1);
    expect(built.text).toContain("## Memory index");
    expect(built.text).toContain("before: Before");
    expect(built.text).toContain("early: Early");
    expect(built.text).toContain("edited: Edited");
    expect(built.text).not.toContain("after");
    expect(built.text).not.toContain("later");
    expect(built.text).toContain("## Always memories");
    expect(built.text).toContain("### strategy/always: Always");
    expect(built.text).not.toContain("### before");
    // A nested memory is in the always section only; the index names the top level.
    expect(built.text).not.toContain("\nstrategy/always: ");
  });

  it("keeps a link created before the start whose target is in the snapshot, and no other link", () => {
    const link = (path: string, target: string, createdAt: string): MemoryLink => ({
      path,
      target,
      title: path.replace(/_/g, " "),
      conditions: [],
      createdAt,
    });
    const links = [
      link("early_link", "early", "2026-10-28T11:00:00.000Z"),
      link("late_link", "before", "2026-10-28T17:00:00.000Z"),
      link("missing_link", "gone", "2026-10-28T11:00:00.000Z"),
      link("later_link", "later", "2026-10-28T11:00:00.000Z"),
    ];
    const built = buildRunStartMemoryPrompt(snapshotMemories(), links, STARTED_AT);
    expect(built.count).toBe(3);
    expect(built.text).toContain("early_link -> early: early link [no conditions]");
    expect(built.text).not.toContain("late_link");
    expect(built.text).not.toContain("missing_link");
    expect(built.text).not.toContain("later_link");
  });

  it("appends the snapshot to the prompt files and compares its count with the run's recorded count", () => {
    const base = promptFiles("SYSTEM PROMPT");
    const built = buildRunStartMemoryPrompt(snapshotMemories(), [], STARTED_AT);
    const included = systemPromptWithMemory(base, built, STARTED_AT, built.count);
    expect(included.text).toBe(`${base.text}\n\n${built.text}`);
    expect(included.promptFileCharacters).toBe(base.text.length);
    expect(included.memory).toEqual({
      included: true,
      snapshot: STARTED_AT,
      count: 3,
      always: 1,
      recordedCount: 3,
      characters: built.text.length,
      warning: null,
    });
    expect(replayMemoryNote(included.memory)).toContain("3 memories, 1 always");
    expect(replayMemoryNote(included.memory)).toContain(STARTED_AT);

    const mismatched = systemPromptWithMemory(base, built, STARTED_AT, 520);
    if (!mismatched.memory.included) {
      throw new Error("the mismatched prompt should include memory");
    }
    expect(mismatched.memory.warning).toContain("520");
    expect(mismatched.memory.warning).toContain("3");

    const off = systemPromptWithoutMemory(base, 520);
    expect(off.text).toBe(base.text);
    expect(off.promptFileCharacters).toBe(base.text.length);
    expect(off.memory).toEqual({
      included: false,
      snapshot: null,
      count: null,
      always: null,
      recordedCount: 520,
      characters: 0,
      warning: null,
    });
    expect(replayMemoryNote(off.memory)).toBe(REPLAY_MEMORY_NOTE);
  });

  it("reports the snapshot counts and the system prompt sizes with and without the memory part", async () => {
    const base = promptFiles("SYSTEM");
    const built = buildRunStartMemoryPrompt(snapshotMemories(), [], STARTED_AT);
    const systemPrompt = systemPromptWithMemory(base, built, STARTED_AT, 3);
    const output = await replayDecision({
      runId: "run-1",
      seq: 3,
      records: recordWindow(),
      config: testConfig(),
      systemPrompt,
      variants: ["full"],
      repeat: 1,
      dryRun: true,
      savePrompts: false,
      model: null,
    });
    expect(output.report.systemPrompt.memory).toEqual({
      included: true,
      snapshot: STARTED_AT,
      count: 3,
      always: 1,
      recordedCount: 3,
      characters: built.text.length,
      warning: null,
    });
    expect(output.report.systemPrompt.memoryNote).toContain("3 memories, 1 always");
    expect(output.report.systemPrompt.promptFileCharacters).toBe("SYSTEM".length);
    expect(output.report.systemPrompt.characters).toBe(systemPrompt.text.length);
    expect(output.report.systemPrompt.characters).toBeGreaterThan(output.report.systemPrompt.promptFileCharacters);
  });
});

class FakeModel implements ChatModel {
  readonly id = "fake";
  readonly requests: ChatRequest[] = [];
  private readonly result: ChatResult;

  constructor(result: ChatResult) {
    this.result = result;
  }

  complete(req: ChatRequest): Promise<ChatResult> {
    this.requests.push(req);
    return Promise.resolve(this.result);
  }
}

describe("replay: the probe", () => {
  it("parses a choose_action reply, compares it with the recorded action, and never touches the memory store", async () => {
    const records = [
      moveRecord(1, ["a", "b"]),
      summaryRecord(1),
      moveRecord(1, ["a", "b"]),
      moveRecord(2, ["a", "b"], { historyLength: 5 }),
    ];
    const model = new FakeModel(
      toolReply("a", { memory: [{ op: "save", path: "note", title: "Note", text: "n", conditions: [] }] }),
    );
    const apply = vi.spyOn(MemoryStore.prototype, "apply");
    try {
      const output = await replayDecision({
        runId: "run-1",
        seq: 2,
        records,
        config: testConfig({ memory:{ enabled: true, database: ":memory:", maxTextChars: 2000 } }),
        systemPrompt: noMemoryPrompt(),
        variants: ["full"],
        repeat: 1,
        dryRun: false,
        savePrompts: false,
        model,
      });
      const variant = output.report.variants[0];
      expect(variant?.name).toBe("full");
      expect(variant?.messages).toBeUndefined();
      expect(variant?.messageCount).toBe(5);
      const repeat = variant?.repeats[0];
      expect(repeat?.actionId).toBe("a");
      expect(repeat?.matchesRecorded).toBe(true);
      expect(repeat?.parseError).toBeNull();
      expect(repeat?.modelError).toBeNull();
      expect(repeat?.memoryOps).toHaveLength(1);
      expect(repeat?.memoryOps[0]?.ok).toBe(true);
      expect(output.attemptedCalls).toBe(1);
      expect(output.failedCalls).toBe(0);
      expect(apply).not.toHaveBeenCalled();

      const request = model.requests[0];
      expect(request?.tools).toEqual([chooseActionTool(true), viewCardsTool()]);
      expect(request?.messages).toHaveLength(5);
    } finally {
      apply.mockRestore();
    }
  });

  it("builds the report without a model in a dry run", async () => {
    const records = recordWindow();
    const output = await replayDecision({
      runId: "run-1",
      seq: 3,
      records,
      config: testConfig(),
      systemPrompt: systemPromptWithoutMemory(
        {
          text: "SYSTEM",
          files: [{ path: "prompts/system.md", sha256: "abc", recordedSha256: "abc", match: true }],
          allMatch: true,
        },
        520,
      ),
      variants: REPLAY_VARIANTS,
      repeat: 1,
      dryRun: true,
      savePrompts: true,
      model: null,
    });
    expect(output.attemptedCalls).toBe(0);
    expect(output.report.recordedActionId).toBe("y");
    expect(output.report.target.summaryTurnNumber).toBe(2);
    expect(output.report.offeredActions.map((action) => action.id)).toEqual(["x", "y"]);
    expect(output.report.variants.map((variant) => variant.messageCount)).toEqual([2, 3, 8]);
    const full = output.report.variants[2];
    expect(full?.historyLengthMatches).toBe(true);
    expect(full?.messages).toHaveLength(8);
    expect(full?.repeats).toEqual([]);
  });
});

describe("parseRunConfigRecord", () => {
  const hashes = [{ path: "prompts/system.md", sha256: "abc" }];

  it("drops the removed answerFormat and structuredOutput keys of an older run's config", () => {
    const stored = { ...testConfig(), answerFormat: "tool", structuredOutput: "auto" };
    const parsed = parseRunConfigRecord({ config: stored, promptFiles: hashes, memoryCount: 3 });
    expect(parsed.config).toEqual(testConfig());
    expect(parsed.promptFiles).toEqual(hashes);
    expect(parsed.memoryCount).toBe(3);
  });

  it("fills the default repl block into a config from before the REPL player", () => {
    const older: Record<string, unknown> = { ...testConfig() };
    delete older.repl;
    const parsed = parseRunConfigRecord({ config: older, promptFiles: hashes });
    expect(parsed.config.repl).toEqual(DEFAULT_REPL_CONFIG);
  });

  it("fills the speech block off into a config from before Max's speech, and keeps one that has it", () => {
    const older: Record<string, unknown> = { ...testConfig() };
    delete older.speech;
    const parsed = parseRunConfigRecord({ config: older, promptFiles: hashes });
    expect(parsed.config.speech).toEqual(DISABLED_SPEECH_CONFIG);
    expect(parsed.config.speech.enabled).toBe(false);
    const olderBoth: Record<string, unknown> = { ...testConfig() };
    delete olderBoth.repl;
    delete olderBoth.speech;
    expect(parseRunConfigRecord({ config: olderBoth, promptFiles: hashes }).config.speech).toEqual(DISABLED_SPEECH_CONFIG);
    const kept = { ...DISABLED_SPEECH_CONFIG, enabled: true, speaker: "Aiden" };
    expect(parseRunConfigRecord({ config: testConfig({ speech: kept }), promptFiles: hashes }).config.speech).toEqual(kept);
    // A speech block stored before speech.volume existed parses at full volume.
    const noVolume: Record<string, unknown> = { ...DISABLED_SPEECH_CONFIG, enabled: true };
    delete noVolume.volume;
    expect(parseRunConfigRecord({ config: { ...testConfig(), speech: noVolume }, promptFiles: hashes }).config.speech.volume).toBe(1);
    // An OmniVoice-era speech block (instruct, no speaker) is replaced by speech off, not kept.
    const legacy = { ...DISABLED_SPEECH_CONFIG, enabled: true, instruct: "female" };
    delete (legacy as Record<string, unknown>).speaker;
    delete (legacy as Record<string, unknown>).language;
    expect(parseRunConfigRecord({ config: testConfig({ speech: legacy }), promptFiles: hashes }).config.speech).toEqual(
      DISABLED_SPEECH_CONFIG,
    );
  });

  it("drops the obsolete stopAfterFloor key and replays with no floor limit", () => {
    const stored: Record<string, unknown> = { ...testConfig(), stopAfterFloor: "floor_1" };
    delete stored.stopAfterFloors;
    const parsed = parseRunConfigRecord({ config: stored, promptFiles: hashes });
    expect(parsed.config).toEqual(testConfig());
    expect(parsed.config.stopAfterFloors).toBeNull();
  });

  it("keeps the floor limit of a config that has one", () => {
    const parsed = parseRunConfigRecord({ config: testConfig({ stopAfterFloors: 2 }), promptFiles: hashes });
    expect(parsed.config.stopAfterFloors).toBe(2);
  });

  it("refuses a run that used the JSON answer format, by name", () => {
    const stored = { ...testConfig(), answerFormat: "json" };
    expect(() => parseRunConfigRecord({ config: stored, promptFiles: hashes })).toThrow(
      /the run used the removed JSON answer format \(answerFormat json\), so it cannot be replayed; only tool-format runs can/,
    );
  });

  it("refuses a config that is invalid for another reason with the schema's message", () => {
    expect(() => parseRunConfigRecord({ config: { ...testConfig(), backend: "gemini" }, promptFiles: hashes })).toThrow(
      /the run's stored config cannot be replayed: config\.backend/,
    );
  });

  it("refuses a record with no config", () => {
    expect(() => parseRunConfigRecord({ promptFiles: hashes })).toThrow(/the run's stored config cannot be replayed/);
  });

  it("replays a config from before the direction agent with the agent disabled", () => {
    const older: Record<string, unknown> = { ...testConfig({ direction: ENABLED_DIRECTION_CONFIG }) };
    delete older.direction;
    const parsed = parseRunConfigRecord({ config: older, promptFiles: hashes });
    expect(parsed.config.direction).toEqual(DISABLED_DIRECTION_CONFIG);
    expect(parsed.config.direction.enabled).toBe(false);
    expect(parsed.config).toEqual(testConfig());
  });

  it("keeps the direction block of a config that has one", () => {
    const parsed = parseRunConfigRecord({ config: testConfig({ direction: ENABLED_DIRECTION_CONFIG }), promptFiles: hashes });
    expect(parsed.config.direction).toEqual(ENABLED_DIRECTION_CONFIG);
  });

  it("fills the memory auditor's settings into a direction block from before the auditor", () => {
    const olderDirection: Record<string, unknown> = { ...ENABLED_DIRECTION_CONFIG };
    delete olderDirection.auditPromptFiles;
    delete olderDirection.auditLogChars;
    const parsed = parseRunConfigRecord({ config: { ...testConfig(), direction: olderDirection }, promptFiles: hashes });
    expect(parsed.config.direction).toEqual(ENABLED_DIRECTION_CONFIG);
    expect(parsed.config.direction.auditPromptFiles).toEqual([]);
    expect(parsed.config.direction.auditLogChars).toBe(40000);
  });

  it("fills decisionLogChars into a direction block from before the decisions section, and keeps one that has it", () => {
    const olderDirection: Record<string, unknown> = { ...ENABLED_DIRECTION_CONFIG };
    delete olderDirection.decisionLogChars;
    const parsed = parseRunConfigRecord({ config: { ...testConfig(), direction: olderDirection }, promptFiles: hashes });
    expect(parsed.config.direction).toEqual(ENABLED_DIRECTION_CONFIG);
    expect(parsed.config.direction.decisionLogChars).toBe(40000);
    const kept = parseRunConfigRecord({
      config: { ...testConfig(), direction: { ...ENABLED_DIRECTION_CONFIG, decisionLogChars: 1234 } },
      promptFiles: hashes,
    });
    expect(kept.config.direction.decisionLogChars).toBe(1234);
  });

  it("fills sleeveLogChars into a direction block from before the sleeve decisions section, and keeps one that has it", () => {
    const olderDirection: Record<string, unknown> = { ...ENABLED_DIRECTION_CONFIG };
    delete olderDirection.sleeveLogChars;
    const parsed = parseRunConfigRecord({ config: { ...testConfig(), direction: olderDirection }, promptFiles: hashes });
    expect(parsed.config.direction).toEqual(ENABLED_DIRECTION_CONFIG);
    expect(parsed.config.direction.sleeveLogChars).toBe(20000);
    const kept = parseRunConfigRecord({
      config: { ...testConfig(), direction: { ...ENABLED_DIRECTION_CONFIG, sleeveLogChars: 1234 } },
      promptFiles: hashes,
    });
    expect(kept.config.direction.sleeveLogChars).toBe(1234);
  });

  it("moves a stored reviewPromptFiles to auditPromptFiles and drops reviewSectionMaxChars, filling auditLogChars", () => {
    const reviewerDirection: Record<string, unknown> = { ...ENABLED_DIRECTION_CONFIG };
    delete reviewerDirection.auditPromptFiles;
    delete reviewerDirection.auditLogChars;
    reviewerDirection.reviewPromptFiles = ["prompts/direction-review.md", "prompts/game-primer.md"];
    reviewerDirection.reviewSectionMaxChars = 4000;
    const parsed = parseRunConfigRecord({ config: { ...testConfig(), direction: reviewerDirection }, promptFiles: hashes });
    expect(parsed.config.direction).toEqual({
      ...ENABLED_DIRECTION_CONFIG,
      auditPromptFiles: ["prompts/direction-review.md", "prompts/game-primer.md"],
      auditLogChars: 40000,
    });
    expect(parsed.config.direction).not.toHaveProperty("reviewPromptFiles");
    expect(parsed.config.direction).not.toHaveProperty("reviewSectionMaxChars");
  });

  it("keeps a direction block that already has the auditor's settings as it is", () => {
    const direction = { ...ENABLED_DIRECTION_CONFIG, auditPromptFiles: ["prompts/memory-audit.md"], auditLogChars: 1234 };
    const parsed = parseRunConfigRecord({ config: { ...testConfig(), direction }, promptFiles: hashes });
    expect(parsed.config.direction).toEqual(direction);
  });

  it("prefers the auditPromptFiles of a block that has both it and an old reviewPromptFiles", () => {
    const direction = {
      ...ENABLED_DIRECTION_CONFIG,
      auditPromptFiles: ["prompts/memory-audit.md"],
      reviewPromptFiles: ["prompts/direction-review.md"],
    };
    const parsed = parseRunConfigRecord({ config: { ...testConfig(), direction }, promptFiles: hashes });
    expect(parsed.config.direction.auditPromptFiles).toEqual(["prompts/memory-audit.md"]);
    expect(parsed.config.direction).not.toHaveProperty("reviewPromptFiles");
  });

  it("refuses a direction block that is invalid with the schema's message", () => {
    const broken = { ...testConfig(), direction: { ...DISABLED_DIRECTION_CONFIG, thresholds: [2] } };
    expect(() => parseRunConfigRecord({ config: broken, promptFiles: hashes })).toThrow(/config\.direction\.thresholds/);
  });

  it("replays a config from before the price table and the per-role models with an empty table and null models", () => {
    // The shape a run stored before pricing and the per-role models: no pricing key, and a direction block without the five keys.
    const older: Record<string, unknown> = { ...testConfig({ direction: ENABLED_DIRECTION_CONFIG }) };
    delete older.pricing;
    const newKeys = ["model", "reasoningEffort", "auditModel", "auditReasoningEffort", "searchModel"];
    older.direction = Object.fromEntries(Object.entries(ENABLED_DIRECTION_CONFIG).filter(([key]) => !newKeys.includes(key)));
    const parsed = parseRunConfigRecord({ config: older, promptFiles: hashes });
    expect(parsed.config.pricing).toEqual({});
    expect(parsed.config.direction).toEqual({
      ...ENABLED_DIRECTION_CONFIG,
      model: null,
      reasoningEffort: null,
      auditModel: null,
      auditReasoningEffort: null,
      searchModel: null,
    });
    expect(parsed.config).toEqual(testConfig({ direction: ENABLED_DIRECTION_CONFIG }));
  });

  it("replays a config from before the repetition guard with repetitionRetries null", () => {
    const older: Record<string, unknown> = { ...testConfig() };
    delete older.repetitionRetries;
    const parsed = parseRunConfigRecord({ config: older, promptFiles: hashes });
    expect(parsed.config.repetitionRetries).toBeNull();
  });

  it("keeps the per-role models and the price table of a config that has them", () => {
    const priced = {
      ...testConfig(),
      pricing: Object.fromEntries([["some/model", { inputUsdPerMTok: 1, cachedInputUsdPerMTok: 0.1, outputUsdPerMTok: 3 }]]),
      direction: { ...ENABLED_DIRECTION_CONFIG, model: "director/model", searchModel: "search/model" },
    };
    const parsed = parseRunConfigRecord({ config: priced, promptFiles: hashes });
    expect(parsed.config.pricing).toEqual(priced.pricing);
    expect(parsed.config.direction).toMatchObject({ model: "director/model", reasoningEffort: null, searchModel: "search/model" });
  });
});

describe("replay: direction and memory search turns", () => {
  it("parses them as turns of their own kinds, the memory auditor's included", () => {
    const lines = [
      JSON.stringify(record({ kind: "direction", seq: 2, content: "a direction" })),
      JSON.stringify(record({ kind: "memory_search", seq: 2, content: "[]" })),
      JSON.stringify(record({ kind: "direction_review", seq: 2, content: "an audit" })),
      JSON.stringify(record({ kind: "audit_search", seq: 2, content: "[]" })),
    ];
    expect(parseTurnRecords(lines).map((turn) => turn.kind)).toEqual([
      "direction",
      "memory_search",
      "direction_review",
      "audit_search",
    ]);
  });

  it("skips a reply the repetition guard discarded, whose text never reached the model", () => {
    const discarded: TurnRecord = { ...moveRecord(3, ["a"]), repetition: { stream: "reasoning" } };
    const lines = [JSON.stringify(moveRecord(3, ["a"])), JSON.stringify(discarded), JSON.stringify(moveRecord(4, ["b"]))];
    expect(parseTurnRecords(lines).map((turn) => [turn.seq, turn.repetition])).toEqual([
      [3, undefined],
      [4, undefined],
    ]);
  });

  it("are not replay targets, and do not move the summary or the first move after it", () => {
    const records = [
      moveRecord(1, ["a"]),
      summaryRecord(1),
      resetRecord(1, ["a"]),
      record({ kind: "direction", seq: 2, appended: [userMessage("DIRECTOR STATE")], content: "a direction" }),
      record({ kind: "memory_search", seq: 2, appended: [userMessage("SEARCH")], content: "[]" }),
      record({ kind: "direction_review", seq: 2, appended: [userMessage("AUDIT")], content: "an audit" }),
      record({ kind: "audit_search", seq: 2, appended: [userMessage("AUDIT SEARCH")], content: "[]" }),
      moveRecord(2, ["a"], { historyLength: 5 }),
    ];
    const window = selectReplayTarget(records, 2);
    expect(window.target.kind).toBe("move");
    expect(window.targetIndex).toBe(7);
    expect(window.summaryIndex).toBe(1);
    expect(window.firstPostSummaryMoveIndex).toBe(2);
    expect(() => selectReplayTarget([record({ kind: "direction", seq: 3 })], 3)).toThrow(/no move record with seq 3/);
  });
});

const SCRIPT_RUN_REFUSAL =
  "replay-decision works only on runs from before the REPL player (this run's turns are run_code scripts)";

describe("replay: runs from the REPL player", () => {
  it("refuses a run with script turns, with the reason, and selects no target", () => {
    const records = [moveRecord(1, ["x", "y"]), record({ kind: "script", seq: 2 })];
    expect(replayRefusal(records)).toBe(SCRIPT_RUN_REFUSAL);
    expect(() => selectReplayTarget(records, 1)).toThrow(SCRIPT_RUN_REFUSAL);
  });

  it("gives no refusal for a run of move records only", () => {
    expect(replayRefusal([moveRecord(1, ["x"])])).toBeNull();
  });

  it("makes no model call on a script run", async () => {
    const model = new ScriptedModel([]);
    await expect(
      replayDecision({
        runId: "run-1",
        seq: 1,
        records: [moveRecord(1, ["x", "y"]), record({ kind: "script", seq: 2 })],
        config: testConfig(),
        systemPrompt: noMemoryPrompt(),
        variants: REPLAY_VARIANTS,
        repeat: 1,
        dryRun: false,
        savePrompts: false,
        model,
      }),
    ).rejects.toThrow(SCRIPT_RUN_REFUSAL);
    expect(model.requests).toHaveLength(0);
  });
});
