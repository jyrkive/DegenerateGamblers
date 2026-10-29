import { BridgeError } from "../bridge-client/index.js";
import type { ChatDelta, ChatMessage, ChatModel, ChatRequest, ChatResult, ToolCall, ToolSpec } from "../chat/types.js";
import type { ActResult, Decision, Observation, Phase, RunState } from "../protocol/index.js";
import {
  noopViewerSink,
  type ActLogEntry,
  type ReplyUsage,
  type ViewerEventBody,
  type ViewerSink,
} from "../viewer/events.js";
import { activeConditions, conditionsHold, isAlwaysMemory } from "../memory/conditions.js";
import type { MemoryStore } from "../memory/store.js";
import type { Memory, MemoryOpLog, MemoryOpOutcome, MemoryOpParse, MemoryRef } from "../memory/types.js";
import { trackedDecisionChoices } from "../choices/choices.js";
import { countPick, type ChoiceHistory } from "../choices/history.js";
import type { ChoicePick } from "../logs/store.js";
import { choiceHistorySection } from "../choices/prompt.js";
import { parseAnswer, parseToolAnswer, type ToolAnswerParse, type ViewRequest } from "./answer.js";
import type { AgentConfig } from "./config.js";
import type { EndedOutcome, RunOutcome, TurnKind } from "./outcome.js";
import {
  autoLoadedSection,
  buildMoveSchema,
  finalAction,
  finalPromptText,
  finalTurnToolResult,
  memoryIndexSection,
  memoryReAskMessage,
  memoryResultSection,
  moveMessage,
  notExecutedResult,
  reAskMessage,
  renderLogEntry,
  resultSection,
  setupSection,
  SUMMARY_TOOL_RESULT,
  SUMMARY_TOOL_RETRY_NOTE,
  summaryMessage,
  summaryRequestText,
  TOOL_TIMEOUT_RESULT,
  toolMemoryReAskMessage,
  toolReAskMessage,
} from "./prompt.js";
import { pileView, type ModelViewOptions } from "./model-view.js";
import { chooseDeck, chooseDifficulty, chooseWeightedDeck, type SetupChoice } from "./setup.js";
import { parseSummaryReply } from "./summary.js";
import { chooseActionTool, VIEW_CARDS, viewCardsTool } from "./tool.js";

// Waits after a timed-out act or wait before the run gives up on the bridge.
export const STALL_RETRIES = 3;
export const STALL_WAIT_MS = 60_000;
// Most starting-screen actions the harness takes in a row without a model decision in between.
export const MAX_SETUP_ACTIONS_IN_A_ROW = 6;

export type { RunOutcome, TurnKind } from "./outcome.js";

// The bridge calls the loop makes. BridgeClient satisfies it structurally.
export interface AgentBridge {
  wait(timeoutMs?: number): Promise<Observation>;
  act(actionId: string, timeoutMs?: number): Promise<ActResult>;
  observe(debug?: boolean): Promise<Observation>;
}

type RefusalCode = "illegal_action" | "action_rejected";

export type ActRecord =
  | { result: "ok"; log: string[] }
  | { result: RefusalCode | "timeout" | "error"; error: string }
  | { result: "not_attempted" };

export interface TurnUsage {
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  costUsd: number | null;
}

// One line of turns.jsonl: one model request, including re-asks (attempt > 1). `appended` is the user message that
// opened this request; the model's reply is in `content` and, when returned, `reasoning`.
export interface TurnRecord {
  kind: TurnKind;
  seq: number;
  phase: Phase;
  attempt: number;
  model: string;
  historyLength: number;
  // Whether this request sent the per-decision response schema.
  structuredOutput: boolean;
  appended: ChatMessage[];
  content: string | null;
  reasoning: string | null;
  // The calls the reply asked for, with the raw argument text; absent when it asked for none.
  toolCalls?: readonly { name: string; arguments: string }[];
  // The text each call of the reply got, in call order. Set only when the reply made a view_cards call, so the record
  // shows what the view calls returned; otherwise the history's tool messages are the record.
  toolResults?: string[];
  finishReason: string | null;
  usage: TurnUsage | null;
  latencyMs: number | null;
  // The serving provider and the generation id from the response; null when absent or when no reply came back.
  provider: string | null;
  generationId: string | null;
  chosenActionId: string | null;
  parseError: string | null;
  modelError: string | null;
  act: ActRecord;
  // The memory ops this request's answer ran, in order; empty when none ran.
  memoryOps: MemoryOpLog[];
  // The memories auto-loaded before the move, by path. Set on the move's first request only.
  memoryLoaded: string[];
}

// Where the loop writes its artifacts. RunArtifacts satisfies it.
export interface RunRecorder {
  appendTurn(record: TurnRecord): Promise<void>;
  writeDebug(data: unknown): Promise<void>;
}

export interface FinalRun {
  floor: string;
  hp: number;
  maxHp: number;
  chips: number;
  encounterCount: number;
}

export interface RunTokens {
  prompt: number;
  completion: number;
  reasoning: number;
  cached: number;
}

export interface RunSummary {
  outcome: RunOutcome;
  message: string;
  decisions: number;
  reAsks: number;
  rejections: number;
  requests: number;
  summaries: number;
  tokens: RunTokens;
  costUsd: number;
  wallMs: number;
  finalRun: FinalRun | null;
}

// The memory side of a run: the store the ops write to, and the run id they are recorded under.
export interface AgentMemory {
  store: MemoryStore;
  runId: string | null;
}

export interface AgentLoopDeps {
  bridge: AgentBridge;
  model: ChatModel;
  config: AgentConfig;
  systemPrompt: string;
  // The text of config.summaryPromptFile, sent as the last user message of a summary request.
  summaryPrompt: string;
  // The text of config.summaryMemoryPromptFile, appended to summaryPrompt after a blank line when memory is on.
  summaryMemoryPrompt: string;
  // The text of config.finalTurnPromptFile, or null when the final turn is off.
  finalTurnPrompt: string | null;
  artifacts: RunRecorder;
  signal: AbortSignal;
  log: (line: string) => void;
  // Receives the events the viewer shows. Optional: without it nothing is emitted.
  viewer?: ViewerSink;
  // Null when memory is off: no index, no auto-load, and the ops in an answer are ignored.
  memory: AgentMemory | null;
  // How often each offered choice was taken in past runs. Null when the choice history is off: the agent is then
  // asked without the counts, and nothing is said about experimenting.
  choices: ChoiceHistory | null;
  // Called with the choices the run made, so they can be stored for the runs to come. Optional: without it the run's
  // own picks are counted in the history it is shown, but not kept.
  onChoicePicks?: (picks: ChoicePick[]) => void;
  // The id of the run, recorded with its choice picks.
  runId?: string | null;
  // How many times each deck (by id) was taken in past runs, for startingDeck mode weighted. Read when the deck is
  // chosen. Optional: without it every deck counts as never taken.
  deckCounts?: () => ReadonlyMap<string, number>;
  // A random number in [0, 1), for startingDeck mode weighted. Defaults to Math.random.
  random?: () => number;
}

export function runAgentRun(deps: AgentLoopDeps): Promise<RunSummary> {
  return new AgentRun(deps).run();
}

// Prompt tokens as the loop uses them: the provider's count, or when it reports none, the history's characters / 4.
export function promptTokensOf(result: ChatResult, messages: readonly ChatMessage[]): number {
  return result.usage.promptTokens > 0 ? result.usage.promptTokens : estimatePromptTokens(messages);
}

export function estimatePromptTokens(messages: readonly ChatMessage[]): number {
  const characters = messages.reduce(
    (total, message) =>
      total +
      message.content.length +
      (message.reasoning?.length ?? 0) +
      (message.toolCalls ?? []).reduce((callsTotal, call) => callsTotal + call.name.length + call.arguments.length, 0),
    0,
  );
  return Math.floor(characters / 4);
}

interface Stop {
  outcome: RunOutcome;
  message: string;
}

type Step<T> = { ok: true; value: T } | { ok: false; stop: Stop };

type ActAttempt =
  | { kind: "ok"; observation: Observation; log: string[]; entries: ActLogEntry[] }
  | { kind: "refused"; refusal: RefusalCode; text: string }
  | { kind: "timeout"; error: unknown }
  | { kind: "failed"; error: unknown };

// What every request record shares, filled in before the request is sent.
interface RequestBase {
  kind: TurnKind;
  seq: number;
  phase: Phase;
  attempt: number;
  model: string;
  historyLength: number;
  structuredOutput: boolean;
  appended: ChatMessage[];
  memoryLoaded: string[];
}

// A request that got a reply.
interface Reply {
  base: RequestBase;
  result: ChatResult;
}

// The answer to one decision: the reply that gave it, the action it chose, and what its memory ops did.
interface Answered {
  reply: Reply;
  actionId: string;
  label: string;
  memory: MemoryOpOutcome[];
  // The call that gave the answer in tool mode; null in JSON mode.
  toolCall: ToolCall | null;
  // The view_cards calls of the reply, in tool mode; empty otherwise.
  views: readonly ViewRequest[];
}

// What a re-ask carries into a new answer: the messages that asked, and the invalid answers counted so far. After a
// views-only round the messages are none, because the view results are already in the history.
interface Carried {
  appended: ChatMessage[];
  invalidAnswers: number;
}

// An accepted summary: its text without the memory block, and what the block's ops did.
interface Summarized {
  text: string;
  memory: MemoryOpOutcome[];
}

const NOT_ATTEMPTED: ActRecord = { result: "not_attempted" };

// The view of the first move after a summary: both decks and all four draw and discard piles, because the history
// before it is gone.
const AFTER_SUMMARY_VIEW: ModelViewOptions = { decks: true, piles: true, sleeve: true };

// State of one run and the play loop. The history is one growing chat: the system message, then each move's user
// message and the model's reply. It is replaced only by a summary.
class AgentRun {
  private readonly deps: AgentLoopDeps;
  private readonly startedAt = Date.now();
  private readonly systemMessage: ChatMessage;
  private readonly viewer: ViewerSink;
  private history: ChatMessage[];
  // The result section of the last act, waiting to open the next move message.
  private pendingResult: string | null = null;
  // Set once a reply reports prompt tokens at or above summarizeAtTokens. The summary runs before the next move.
  private summarizeDue = false;
  // The encounter whose decks the run has shown (see encounterKey), and how many moves have been opened.
  private encounterShown: string | null = null;
  private movesOpened = 0;
  // In "auto" mode, whether move requests send the schema. An empty answer to a schema request turns it off until
  // the next summary reset.
  private schemaEnabled = true;
  private decisions = 0;
  private reAsks = 0;
  private rejections = 0;
  private consecutiveRejections = 0;
  private requests = 0;
  private summaries = 0;
  private readonly tokens: RunTokens = { prompt: 0, completion: 0, reasoning: 0, cached: 0 };
  private costUsd = 0;
  private costWarned = false;
  private lastObservation: Observation | null = null;
  // Whether an observation has shown run.floor equal to stopAfterFloor. Leaving a floor counts only after that.
  private floorSeen = false;
  // The memory paths loaded in the current history: auto-loaded, saved, or loaded by an op. Cleared at a summary reset.
  private readonly memoryLoaded = new Set<string>();
  // The memory index the system prompt shows. A summary message repeats the index only when it has changed since.
  private readonly indexAtStart: string | null;
  // The memory block of the last answer's ops; it opens the next move with the act's result.
  private pendingMemory: string | null = null;
  // With startingDeck mode harness: the next starting-screen action is the deck, or the difficulty (or confirm) after it.
  private setupStage: "deck" | "difficulty" = "deck";
  // Starting-screen actions taken since the last model decision. Capped at MAX_SETUP_ACTIONS_IN_A_ROW.
  private setupActions = 0;
  // The labels of the setup actions the model has not been shown yet. The first move after setup opens with them.
  private pendingSetup: string[] = [];
  // How many past runs the choice history covers.
  private readonly choiceRuns: number;
  // The choices the run has made, kept so they can be stored when the run ends.
  private readonly picks: ChoicePick[] = [];
  // Whether the model answers with a choose_action call instead of JSON text.
  private readonly toolMode: boolean;
  // The tools offered on every request of the run. Empty in JSON mode.
  private readonly tools: readonly ToolSpec[];

  constructor(deps: AgentLoopDeps) {
    this.deps = deps;
    this.viewer = deps.viewer ?? noopViewerSink;
    this.systemMessage = { role: "system", content: deps.systemPrompt };
    this.history = [this.systemMessage];
    this.indexAtStart = deps.memory === null ? null : memoryIndexSection(deps.memory.store.list());
    this.choiceRuns = deps.choices?.runs ?? 0;
    this.toolMode = deps.config.answerFormat === "tool";
    this.tools = this.toolMode ? [chooseActionTool(deps.memory !== null), viewCardsTool()] : [];
  }

  async run(): Promise<RunSummary> {
    const stop = await this.play();
    this.flushPicks();
    return this.summarize(stop);
  }

  // Hands the run's own picks to the sink, so the runs to come count this one too. A failure is logged and swallowed:
  // losing the counts costs the next run its history, never this run.
  private flushPicks(): void {
    const sink = this.deps.onChoicePicks;
    if (sink === undefined || this.picks.length === 0) {
      return;
    }
    try {
      sink(this.picks);
    } catch (error: unknown) {
      this.deps.log(`the run's choice picks could not be stored: ${describe(error)}`);
    }
  }

  // A log line that also goes to the viewer.
  private notice(line: string, seq: number | null = null): void {
    this.deps.log(line);
    this.emit({ type: "notice", seq, text: line });
  }

  private emit(event: ViewerEventBody): void {
    this.viewer.emit(event);
  }

  // A method, not a property read, so TypeScript does not keep the value narrowed across awaits.
  private isAborted(): boolean {
    return this.deps.signal.aborted;
  }

  private async play(): Promise<Stop> {
    const first = await this.awaitSettled();
    if (!first.ok) {
      return first.stop;
    }
    let observation = first.value;
    for (;;) {
      this.lastObservation = observation;
      if (this.isAborted()) {
        return { outcome: "interrupted", message: "interrupted" };
      }
      if (observation.phase === "run_won" || observation.phase === "run_lost") {
        return this.endRun(observation);
      }
      if (observation.phase === "unknown") {
        return this.dumpAndStop("the bridge reported phase unknown", observation);
      }
      const left = this.leftStopFloor(observation);
      if (left !== null) {
        return left;
      }
      if (this.decisions >= this.deps.config.maxDecisions) {
        return { outcome: "max_decisions", message: `reached ${String(this.decisions)} accepted actions` };
      }
      const decision = observation.decision;
      if (!observation.settled || decision === null) {
        const next = await this.awaitSettled();
        if (!next.ok) {
          return next.stop;
        }
        observation = next.value;
        continue;
      }
      if (decision.actions.length === 0) {
        return this.dumpAndStop("the settled decision offers no actions", observation);
      }
      if (observation.phase === "deck_selection" && this.deps.config.startingDeck.mode !== "model") {
        const setup = await this.chooseSetup(observation, decision);
        if (!setup.ok) {
          return setup.stop;
        }
        observation = setup.value;
        continue;
      }
      this.setupActions = 0;
      const step = await this.decide(observation, decision);
      if (!step.ok) {
        return step.stop;
      }
      observation = step.value;
    }
  }

  // The stopAfterFloor limit (architecture.md section 5.1). The run has left the floor once it has been on it and then
  // either shows another non-empty floor, or reaches land_card_choice while still on it (the floor is chosen there).
  // Checked before any decision is asked, so the model is never asked about the screen that leaves the floor.
  private leftStopFloor(observation: Observation): Stop | null {
    const target = this.deps.config.stopAfterFloor;
    if (target === null) {
      return null;
    }
    const floor = observation.run?.floor ?? "";
    if (floor === target) {
      this.floorSeen = true;
      return observation.phase === "land_card_choice" ? floorStop(target) : null;
    }
    return this.floorSeen && floor !== "" ? floorStop(target) : null;
  }

  // One decision: ask the model for its answer, then act on the chosen id. Returns the observation to continue from.
  private async decide(observation: Observation, decision: Decision): Promise<Step<Observation>> {
    // The choices of the screen are on offer from here on, whether or not the model's answer is accepted.
    this.countOffered(decision);
    const asked = await this.answer(observation, decision, "move");
    if (!asked.ok) {
      return asked;
    }
    const answered = asked.value;
    const { reply, actionId, memory } = answered;
    // The ops ran before the act, so their result shows even when the act times out or is refused. In tool mode the block
    // joins the act's tool result instead, so nothing waits for the next move.
    const memoryText = memoryResultSection(memory);
    this.pendingMemory = this.toolMode ? null : memoryText;
    const actOutcome = await this.act(actionId);
    switch (actOutcome.kind) {
      case "ok":
        this.countTaken(actionId);
        return this.acceptedMove(answered, actOutcome, memoryText);
      case "refused":
        return this.refusedMove(answered, actOutcome, memoryText, observation);
      case "timeout": {
        const message = describe(actOutcome.error);
        // The timed-out act still answers the choose call, so the history keeps every call the reply made.
        let toolResults: string[] | null = null;
        if (this.toolMode && answered.toolCall !== null) {
          const text = joinSections(TOOL_TIMEOUT_RESULT, memoryText);
          toolResults = this.answerToolCalls(answered, text, observation);
          this.pendingResult = text;
        }
        await this.deps.artifacts.appendTurn(
          answeredTurn(reply, actionId, null, { result: "timeout", error: message }, memory, toolResults),
        );
        return this.recoverStall(actOutcome.error, `act ${actionId}`);
      }
      case "failed": {
        const message = describe(actOutcome.error);
        await this.deps.artifacts.appendTurn(answeredTurn(reply, actionId, null, { result: "error", error: message }, memory));
        return { ok: false, stop: { outcome: "bridge_error", message } };
      }
    }
  }

  // Counts the choices of the screen the run is answering, so the agent sees its own picks in the counts it is shown
  // later in the run. The choices of the screen are all counted as offered, whether or not the model answers.
  private countOffered(decision: Decision): void {
    const history = this.deps.choices;
    if (history === null) {
      return;
    }
    const choices = trackedDecisionChoices(decision);
    if (choices === null) {
      return;
    }
    for (const choice of choices) {
      const pick: ChoicePick = {
        runId: this.deps.runId ?? "",
        kind: choice.kind,
        name: choice.name,
        id: choice.id,
        offered: true,
        taken: false,
        actionId: choice.actionId,
      };
      countPick(history, pick);
      this.picks.push(pick);
    }
  }

  // Counts the choice the run just took. A refused action took nothing, so it is not counted.
  private countTaken(actionId: string): void {
    const history = this.deps.choices;
    if (history === null) {
      return;
    }
    for (const pick of this.picks) {
      if (pick.actionId === actionId && !pick.taken) {
        pick.taken = true;
        countPick(history, { ...pick, offered: false });
      }
    }
  }

  // The deck to take: by priority in mode harness, or at random weighted towards the least taken decks in mode weighted.
  private chooseStartingDeck(actions: Decision["actions"]): SetupChoice | null {
    const { startingDeck } = this.deps.config;
    if (startingDeck.mode === "weighted") {
      const counts = this.deps.deckCounts?.() ?? new Map<string, number>();
      return chooseWeightedDeck(actions, counts, this.deps.random ?? Math.random);
    }
    return chooseDeck(actions, startingDeck.priority);
  }

  // One starting-screen action with startingDeck mode harness or weighted (architecture.md section 4). The model is not asked and the
  // history does not change: the action is taken, shown to the viewer as a setup event, and the observation it returns
  // is the next one to continue from. The deck comes first, then the difficulty (or confirm_deck) on the next screen.
  private async chooseSetup(observation: Observation, decision: Decision): Promise<Step<Observation>> {
    const offered = decision.actions.map((action) => action.id).join(", ");
    if (this.setupStage === "deck") {
      const choice = this.chooseStartingDeck(decision.actions);
      if (choice === null) {
        return {
          ok: false,
          stop: { outcome: "agent_error", message: `the harness found no deck to choose on deck_selection; offered: ${offered}` },
        };
      }
      return this.takeSetup(observation, choice);
    }
    const pick = chooseDifficulty(decision.actions, this.deps.config.startingDeck.difficulty);
    switch (pick.kind) {
      case "chosen":
        return this.takeSetup(observation, pick.choice);
      case "not_offered": {
        const chips = pick.offered.length === 0 ? "no difficulty chips" : pick.offered.join(", ");
        return {
          ok: false,
          stop: {
            outcome: "agent_error",
            message: `configured difficulty ${String(pick.configured)} is not offered; offered: ${chips}`,
          },
        };
      }
      case "none":
        return {
          ok: false,
          stop: {
            outcome: "agent_error",
            message: `the harness found no difficulty or confirm_deck to choose on deck_selection; offered: ${offered}`,
          },
        };
    }
  }

  // Takes one chosen starting-screen action: the setup count check, the act, the viewer event and the log line.
  private async takeSetup(observation: Observation, choice: SetupChoice): Promise<Step<Observation>> {
    if (this.setupActions >= MAX_SETUP_ACTIONS_IN_A_ROW) {
      return {
        ok: false,
        stop: {
          outcome: "agent_error",
          message: `the harness took ${String(MAX_SETUP_ACTIONS_IN_A_ROW)} setup actions in a row on deck_selection; stopping`,
        },
      };
    }
    this.setupActions += 1;
    const { id: actionId, label } = choice.action;
    this.setupStage = this.setupStage === "deck" ? "difficulty" : "deck";
    const outcome = await this.act(actionId);
    switch (outcome.kind) {
      case "ok":
        if (actionId !== "confirm_deck") {
          this.pendingSetup.push(label);
        }
        this.emit({ type: "setup", seq: observation.seq, actionId, label, reason: choice.reason });
        this.deps.log(`#${String(observation.seq)} ${observation.phase} -> ${actionId} (harness: ${choice.reason})`);
        return { ok: true, value: outcome.observation };
      case "refused":
        return {
          ok: false,
          stop: { outcome: "agent_error", message: `the harness could not take ${actionId}: ${outcome.refusal}: ${outcome.text}` },
        };
      case "timeout":
        return this.recoverStall(outcome.error, `act ${actionId}`);
      case "failed":
        return { ok: false, stop: { outcome: "bridge_error", message: describe(outcome.error) } };
    }
  }

  // Asks the model for one decision's answer and returns the chosen action. The move and the final turn both come
  // through here: the request is re-asked on an invalid answer and resent on an empty one. The caller records the
  // answer's turn and acts on it (or does not).
  private async answer(
    observation: Observation,
    decision: Decision,
    kind: TurnKind,
    carried: Carried | null = null,
  ): Promise<Step<Answered>> {
    const { config } = this.deps;
    const legalIds = decision.actions.map((action) => action.id);
    let appended: ChatMessage[];
    let invalidAnswers: number;
    let loaded: string[] = [];
    if (carried === null) {
      this.emit({ type: "observation", seq: observation.seq, observation });
      const opened = await this.openMove(observation);
      if (!opened.ok) {
        return opened;
      }
      appended = [opened.value.message];
      loaded = opened.value.loaded;
      invalidAnswers = 0;
    } else {
      appended = carried.appended;
      invalidAnswers = carried.invalidAnswers;
    }

    for (let attempt = 1; ; attempt += 1) {
      if (this.isAborted()) {
        return { ok: false, stop: { outcome: "interrupted", message: "interrupted" } };
      }
      const messages = [...this.history];
      const sendsSchema = !this.toolMode && this.sendsSchema();
      const request: ChatRequest = {
        model: config.model,
        messages,
        reasoningEffort: config.reasoningEffort,
        maxOutputTokens: config.maxOutputTokens,
        temperature: config.temperature,
        providerRouting: config.providerRouting,
        tools: this.tools,
        responseSchema: sendsSchema ? buildMoveSchema(legalIds, this.deps.memory !== null) : null,
        stream: config.stream,
      };
      const base: RequestBase = {
        kind,
        seq: observation.seq,
        phase: observation.phase,
        attempt,
        model: config.model,
        historyLength: messages.length,
        structuredOutput: sendsSchema,
        appended,
        memoryLoaded: attempt === 1 ? loaded : [],
      };

      const called = await this.callModel(request, base);
      if (!called.ok) {
        return called;
      }
      const reply: Reply = { base, result: called.value };
      if (promptTokensOf(reply.result, messages) >= config.summarizeAtTokens) {
        this.summarizeDue = true;
      }

      // An empty answer is retried with the identical request: nothing is added to the history, so the model sees
      // the same conversation again. In tool mode a reply with a call is not empty, whatever its content.
      const empty = this.toolMode
        ? reply.result.toolCalls.length === 0 && isEmptyAnswer(reply.result.content)
        : isEmptyAnswer(reply.result.content);
      if (empty) {
        const emptyError = "the answer was empty.";
        this.emit({ type: "answer", seq: observation.seq, actionId: null, label: null, invalid: emptyError });
        await this.deps.artifacts.appendTurn(answeredTurn(reply, null, emptyError, NOT_ATTEMPTED));
        if (this.overBudget()) {
          return { ok: false, stop: this.budgetStop() };
        }
        // In auto mode the first empty answer to a schema request switches the schema off. The resend is free: it
        // does not count toward maxInvalidRetries.
        if (sendsSchema && config.structuredOutput === "auto") {
          this.schemaEnabled = false;
          this.notice(
            `structured output switched off: empty answer with schema (provider ${reply.result.provider ?? "not reported"})`,
            observation.seq,
          );
          continue;
        }
        invalidAnswers += 1;
        if (invalidAnswers > config.maxInvalidRetries) {
          return {
            ok: false,
            stop: {
              outcome: "agent_error",
              message: `no valid answer after ${String(attempt)} requests: ${emptyError}`,
            },
          };
        }
        this.reAsks += 1;
        this.notice(`retrying decision #${String(observation.seq)} with the same request: ${emptyError}`, observation.seq);
        continue;
      }

      this.history.push(assistantMessage(reply.result, config.includeReasoningInHistory));

      if (!this.toolMode) {
        const jsonParsed = parseAnswer(reply.result.content, legalIds);
        if (this.overBudget()) {
          await this.deps.artifacts.appendTurn(
            answeredTurn(reply, jsonParsed.ok ? jsonParsed.actionId : null, parseErrorOf(jsonParsed), NOT_ATTEMPTED),
          );
          return { ok: false, stop: this.budgetStop() };
        }
        if (!jsonParsed.ok) {
          this.emit({ type: "answer", seq: observation.seq, actionId: null, label: null, invalid: jsonParsed.error });
          await this.deps.artifacts.appendTurn(answeredTurn(reply, null, jsonParsed.error, NOT_ATTEMPTED));
          invalidAnswers += 1;
          if (invalidAnswers > config.maxInvalidRetries) {
            return {
              ok: false,
              stop: {
                outcome: "agent_error",
                message: `no valid answer after ${String(attempt)} requests: ${jsonParsed.error}`,
              },
            };
          }
          this.reAsks += 1;
          this.notice(`re-asking for decision #${String(observation.seq)}: ${jsonParsed.error}`, observation.seq);
          const reask: ChatMessage = { role: "user", content: reAskMessage(jsonParsed.error, legalIds) };
          this.history.push(reask);
          appended = [reask];
          continue;
        }

        const jsonActionId = jsonParsed.actionId;
        const jsonLabel = decision.actions.find((action) => action.id === jsonActionId)?.label ?? jsonActionId;
        this.emit({ type: "answer", seq: observation.seq, actionId: jsonActionId, label: jsonLabel, invalid: null });
        const jsonMemory = this.applyMemory(jsonParsed.memory, observation.seq);
        return {
          ok: true,
          value: { reply, actionId: jsonActionId, label: jsonLabel, memory: jsonMemory, toolCall: null, views: [] },
        };
      }

      // Tool mode: one choose_action call is the answer, and its arguments are checked as a JSON answer object. The
      // view_cards calls are answered from the observation the decision was asked on, or from the one the act leaves.
      const calls = reply.result.toolCalls;
      const parsed = parseToolAnswer(calls, legalIds);
      if (this.overBudget()) {
        await this.deps.artifacts.appendTurn(
          answeredTurn(reply, chosenIdOfTool(parsed), parseErrorOf(parsed), NOT_ATTEMPTED),
        );
        return { ok: false, stop: this.budgetStop() };
      }
      if (!parsed.ok) {
        this.emit({ type: "answer", seq: observation.seq, actionId: null, label: null, invalid: parsed.error });
        // Every call the reply made is answered, so the history keeps the conversation a provider expects.
        for (const call of calls) {
          this.history.push(toolResultMessage(call, notExecutedResult(parsed.error)));
        }
        await this.deps.artifacts.appendTurn(answeredTurn(reply, null, parsed.error, NOT_ATTEMPTED));
        invalidAnswers += 1;
        if (invalidAnswers > config.maxInvalidRetries) {
          return {
            ok: false,
            stop: {
              outcome: "agent_error",
              message: `no valid answer after ${String(attempt)} requests: ${parsed.error}`,
            },
          };
        }
        this.reAsks += 1;
        this.notice(`re-asking for decision #${String(observation.seq)}: ${parsed.error}`, observation.seq);
        const reask: ChatMessage = { role: "user", content: toolReAskMessage(parsed.error, legalIds) };
        this.history.push(reask);
        appended = [reask];
        continue;
      }

      if (!("call" in parsed)) {
        // A views-only round: the calls are answered and the model is asked again. It is not an invalid answer, and it
        // does not count toward maxInvalidRetries.
        const views = parsed.views;
        const texts = this.answerCalls(calls, (call) => this.viewResult(call, views, observation));
        await this.deps.artifacts.appendTurn(answeredTurn(reply, null, null, NOT_ATTEMPTED, [], texts));
        appended = [];
        continue;
      }

      const actionId = parsed.actionId;
      const label = decision.actions.find((action) => action.id === actionId)?.label ?? actionId;
      this.emit({ type: "answer", seq: observation.seq, actionId, label, invalid: null });
      const memory = this.applyMemory(parsed.memory, observation.seq);
      return { ok: true, value: { reply, actionId, label, memory, toolCall: parsed.call, views: parsed.views } };
    }
  }

  // The run has ended at a won or lost phase. The model gets one last turn when the final turn is on and the budget
  // is not spent. A failure there is noted in the summary message; the outcome stays won or lost.
  private async endRun(observation: Observation): Promise<Stop> {
    const outcome: EndedOutcome = observation.phase === "run_won" ? "won" : "lost";
    const message = outcome === "won" ? "the run was won" : "the run was lost";
    const prompt = this.deps.finalTurnPrompt;
    if (prompt === null || this.overBudget()) {
      return { outcome, message };
    }
    const finished = await this.finalTurn(observation, outcome, prompt);
    if (finished.ok) {
      return { outcome, message };
    }
    this.notice(`final turn failed: ${finished.stop.message}`);
    return { outcome, message: `${message}; the final turn failed: ${finished.stop.message}` };
  }

  // The final turn: the usual move message, with the observation's decision replaced by the final prompt and its one
  // action. The chosen id is recorded but never sent to the bridge, so the game is not acted on.
  private async finalTurn(observation: Observation, outcome: EndedOutcome, template: string): Promise<Step<void>> {
    const action = finalAction(outcome);
    const decision: Decision = {
      phase: observation.phase,
      prompt: finalPromptText(template, outcome),
      actions: [action],
    };
    const finalObservation: Observation = { ...observation, decision };
    const asked = await this.answer(finalObservation, decision, "final");
    if (!asked.ok) {
      return asked;
    }
    const firstResults = this.recordFinalToolResults(asked.value, finalObservation);
    await this.deps.artifacts.appendTurn(
      answeredTurn(asked.value.reply, asked.value.actionId, null, NOT_ATTEMPTED, asked.value.memory, firstResults),
    );
    // A failed memory op is sent back once. The re-ask counts toward maxInvalidRetries; the outcome never changes.
    const failed = asked.value.memory.some((op) => !op.ok);
    if (!failed || this.deps.config.maxInvalidRetries < 1 || this.overBudget()) {
      return { ok: true, value: undefined };
    }
    const reask: ChatMessage = {
      role: "user",
      content: this.toolMode
        ? toolMemoryReAskMessage(asked.value.memory, action.id)
        : memoryReAskMessage(asked.value.memory, action.id),
    };
    this.history.push(reask);
    this.reAsks += 1;
    this.notice("re-asking the final turn: a memory op failed", observation.seq);
    const again = await this.answer(finalObservation, decision, "final", { appended: [reask], invalidAnswers: 1 });
    if (!again.ok) {
      return again;
    }
    const againResults = this.recordFinalToolResults(again.value, finalObservation);
    await this.deps.artifacts.appendTurn(
      answeredTurn(again.value.reply, again.value.actionId, null, NOT_ATTEMPTED, again.value.memory, againResults),
    );
    return { ok: true, value: undefined };
  }

  // Answers the final turn's calls in tool mode: the action is recorded, but the game is not acted on. The view calls
  // read the final observation. Null in JSON mode, and when the turn made no view call (see answerToolCalls).
  private recordFinalToolResults(answer: Answered, observation: Observation): string[] | null {
    if (!this.toolMode || answer.toolCall === null) {
      return null;
    }
    const text = joinSections(finalTurnToolResult(answer.actionId, answer.label), memoryResultSection(answer.memory));
    return this.answerToolCalls(answer, text, observation);
  }

  // Answers every call of a tool-mode reply, in call order: the choose call gets chooseText and each view call its pile
  // text, read from the observation given. Returns the texts for the turn record when the reply made a view call, and
  // null otherwise, so a reply with only the choose call keeps the record it always had.
  private answerToolCalls(answered: Answered, chooseText: string, observation: Observation): string[] | null {
    const { toolCall, views } = answered;
    const texts = this.answerCalls(answered.reply.result.toolCalls, (call) =>
      call === toolCall ? chooseText : this.viewResult(call, views, observation),
    );
    return views.length === 0 ? null : texts;
  }

  // Pushes one tool message per call, in call order, with the text textOf gives it. Returns the texts.
  private answerCalls(calls: readonly ToolCall[], textOf: (call: ToolCall) => string): string[] {
    return calls.map((call) => {
      const text = textOf(call);
      this.history.push(toolResultMessage(call, text));
      return text;
    });
  }

  // The tool result of one view_cards call, read from the observation given. A refused call gets its reason as its result,
  // and the run goes on. A view is noted to the log and the viewer.
  private viewResult(call: ToolCall, views: readonly ViewRequest[], observation: Observation): string {
    const request = views.find((view) => view.call === call);
    if (request === undefined) {
      return notExecutedResult(`the ${VIEW_CARDS} call was not read.`);
    }
    if ("error" in request) {
      this.notice(`view refused: ${request.error}`, observation.seq);
      return notExecutedResult(request.error);
    }
    const shown = pileView(observation, request.pile);
    if (!shown.ok) {
      this.notice(`view refused: ${shown.error}`, observation.seq);
      return notExecutedResult(shown.error);
    }
    this.notice(`viewed ${request.pile} (${String(shown.count)} ${shown.count === 1 ? "card" : "cards"})`, observation.seq);
    return shown.text;
  }

  // Whether a move request sends the response schema: always in mode true, never in mode false, and in auto mode
  // until an empty answer has switched it off.
  private sendsSchema(): boolean {
    const mode = this.deps.config.structuredOutput;
    return mode === true || (mode === "auto" && this.schemaEnabled);
  }

  // Opens the next move in the history with the pending result, the memories auto-loaded for it, the choice history
  // and the observation. When a summary is due, the history is replaced first, and the same message opens the new
  // history.
  private async openMove(observation: Observation): Promise<Step<{ message: ChatMessage; loaded: string[] }>> {
    const previous = this.takePendingResult();
    const setup = this.takePendingSetup();
    const choices = this.choiceSection(observation);
    const format = this.deps.config.answerFormat;
    // The decks and the sleeve show on the run's first move and on the first move of each encounter (architecture.md
    // section 5.15). The piles show only on the first move after a summary. encounterIsNew records the encounter it sees.
    const firstMove = this.movesOpened === 0;
    this.movesOpened += 1;
    const newEncounter = this.encounterIsNew(observation);
    const encounterStart = firstMove || newEncounter;
    if (!this.summarizeDue) {
      const direct = this.recall(observation);
      // In tool mode the previous result was the last act's tool message, which is already in the history.
      const show: ModelViewOptions = { decks: encounterStart, piles: false, sleeve: encounterStart };
      const opening: ChatMessage = {
        role: "user",
        content: moveMessage(observation, this.toolMode ? null : previous, format, direct.text, setup, choices, show),
      };
      this.history.push(opening);
      return { ok: true, value: { message: opening, loaded: direct.paths } };
    }
    const summary = await this.summarizeHistory(observation);
    if (!summary.ok) {
      return summary;
    }
    // The summary replaces the history, so the memories loaded in it are out of view and may load again.
    this.memoryLoaded.clear();
    const recalled = this.recall(observation);
    // The reset repeats the last act's result as text, in both modes: the history's tool message is dropped.
    const pending = moveMessage(observation, previous, format, recalled.text, setup, choices, AFTER_SUMMARY_VIEW);
    const memory = memoryResultSection(summary.value.memory);
    const reset: ChatMessage = {
      role: "user",
      content: summaryMessage(summary.value.text, pending, this.changedIndex(), memory),
    };
    this.history = [this.systemMessage, reset];
    this.summarizeDue = false;
    this.notice(
      `summary ${String(this.summaries)} written; the history was replaced before decision #${String(observation.seq)}`,
      observation.seq,
    );
    if (!this.schemaEnabled) {
      this.schemaEnabled = true;
      this.notice("structured output re-enabled after summary", observation.seq);
    }
    return { ok: true, value: { message: reset, loaded: recalled.paths } };
  }

  // Whether the observation is on an encounter whose decks the run has not shown yet. Records the encounter when it is.
  private encounterIsNew(observation: Observation): boolean {
    const key = encounterKey(observation);
    if (key === null || key === this.encounterShown) {
      return false;
    }
    this.encounterShown = key;
    return true;
  }

  // The result that opens the next move: the act's result section, then the memory block of the answer's ops.
  private takePendingResult(): string | null {
    const parts = [this.pendingResult, this.pendingMemory].filter((part): part is string => part !== null);
    this.pendingResult = null;
    this.pendingMemory = null;
    return parts.length === 0 ? null : parts.join("\n\n");
  }

  // The setup section for the move that follows the harness's setup actions. Once taken, it is not shown again.
  private takePendingSetup(): string | null {
    const section = setupSection(this.pendingSetup);
    this.pendingSetup = [];
    return section;
  }

  // The choice history section for a move: how often each offered choice has been taken in past runs. Null when the
  // screen offers no tracked choice, or when the choice history is off.
  private choiceSection(observation: Observation): string | null {
    const history = this.deps.choices;
    if (history === null) {
      return null;
    }
    const choices = trackedDecisionChoices(observation.decision);
    if (choices === null) {
      return null;
    }
    return choiceHistorySection({ choices, history, runs: this.choiceRuns });
  }

  // The memories due before a move: those whose conditions hold now, that are not loaded yet, and that are not always
  // memories (the system prompt shows those). Emits the recall event and returns the section and the paths.
  private recall(observation: Observation): { text: string | null; paths: string[] } {
    const memory = this.deps.memory;
    if (memory === null) {
      return { text: null, paths: [] };
    }
    const active = activeConditions(observation);
    const due = memory.store
      .list()
      .filter(
        (entry) =>
          !isAlwaysMemory(entry.conditions) &&
          conditionsHold(entry.conditions, active) &&
          !this.memoryLoaded.has(entry.path),
      );
    if (due.length === 0) {
      return { text: null, paths: [] };
    }
    const paths = due.map((entry) => entry.path);
    for (const path of paths) {
      this.memoryLoaded.add(path);
    }
    this.emit({ type: "memory", seq: observation.seq, loaded: due.map(refOf), ops: [] });
    return { text: autoLoadedSection(due), paths };
  }

  // Applies one answer's memory ops in order and returns what each did. The ops are independent of the move. With memory
  // off they are ignored, with a note.
  private applyMemory(ops: readonly MemoryOpParse[], seq: number): MemoryOpOutcome[] {
    if (ops.length === 0) {
      return [];
    }
    const memory = this.deps.memory;
    if (memory === null) {
      this.notice("memory ops ignored: memory is off", seq);
      return [];
    }
    const author = { runId: memory.runId, model: this.deps.config.model };
    const outcomes = ops.map((entry): MemoryOpOutcome => {
      if (!entry.ok) {
        return { ok: false, op: entry.op, path: entry.path, error: entry.error };
      }
      return memory.store.apply(entry.op, author);
    });
    for (const outcome of outcomes) {
      if (outcome.ok && (outcome.op === "save" || outcome.op === "load")) {
        this.memoryLoaded.add(outcome.path);
      }
    }
    this.emit({ type: "memory", seq, loaded: [], ops: outcomes.map(memoryLogOf) });
    return outcomes;
  }

  // The memory index when it differs from the one the system prompt shows; null when it is unchanged or memory is off.
  private changedIndex(): string | null {
    const memory = this.deps.memory;
    if (memory === null) {
      return null;
    }
    const current = memoryIndexSection(memory.store.list());
    return current === this.indexAtStart ? null : current;
  }

  // Asks for a plain-text summary of the history. The reply may start with a memory block (section 5.1), whose ops run
  // only once the summary is accepted. An empty summary is retried, then the run stops. In tool mode a reply that calls
  // a tool is an invalid summary too: each call gets a tool result, then the text is asked for again.
  private async summarizeHistory(observation: Observation): Promise<Step<Summarized>> {
    const { config } = this.deps;
    const memoryOn = this.deps.memory !== null;
    const prompt: ChatMessage = {
      role: "user",
      content: summaryRequestText(this.deps.summaryPrompt, memoryOn ? this.deps.summaryMemoryPrompt : null, this.toolMode),
    };
    // The prompt opens the summary in the history, so a retry after a forbidden call does not repeat the instruction.
    this.history.push(prompt);
    let appended: ChatMessage[] = [prompt];
    let invalidSummaries = 0;
    for (let attempt = 1; ; attempt += 1) {
      if (this.isAborted()) {
        return { ok: false, stop: { outcome: "interrupted", message: "interrupted" } };
      }
      const messages = [...this.history];
      const request: ChatRequest = {
        model: config.model,
        messages,
        reasoningEffort: config.reasoningEffort,
        maxOutputTokens: config.summaryMaxOutputTokens,
        temperature: config.temperature,
        providerRouting: config.providerRouting,
        tools: this.tools,
        responseSchema: null,
        stream: config.stream,
      };
      const base: RequestBase = {
        kind: "summary",
        seq: observation.seq,
        phase: observation.phase,
        attempt,
        model: config.model,
        historyLength: messages.length,
        structuredOutput: false,
        appended,
        memoryLoaded: [],
      };
      const called = await this.callModel(request, base);
      if (!called.ok) {
        return called;
      }
      const reply: Reply = { base, result: called.value };
      if (reply.result.toolCalls.length > 0) {
        const callError = "the summary called a tool.";
        this.history.push(assistantMessage(reply.result, config.includeReasoningInHistory));
        for (const call of reply.result.toolCalls) {
          this.history.push(toolResultMessage(call, SUMMARY_TOOL_RESULT));
        }
        await this.deps.artifacts.appendTurn(answeredTurn(reply, null, callError, NOT_ATTEMPTED));
        if (this.overBudget()) {
          return { ok: false, stop: this.budgetStop() };
        }
        invalidSummaries += 1;
        if (invalidSummaries > config.maxInvalidRetries) {
          return {
            ok: false,
            stop: {
              outcome: "agent_error",
              message: `no summary after ${String(attempt)} requests: ${callError}`,
            },
          };
        }
        const note: ChatMessage = { role: "user", content: SUMMARY_TOOL_RETRY_NOTE };
        this.history.push(note);
        appended = [note];
        continue;
      }
      const parsed = parseSummaryReply(called.value.content ?? "", memoryOn);
      const emptyError = parsed.text === "" ? "the summary was empty." : null;
      if (this.overBudget()) {
        await this.deps.artifacts.appendTurn(answeredTurn(reply, null, emptyError, NOT_ATTEMPTED));
        return { ok: false, stop: this.budgetStop() };
      }
      // An empty summary is retried, so its block's ops are not applied: the retry would apply them a second time.
      const memory = emptyError === null ? this.applyMemory(parsed.memory, observation.seq) : [];
      await this.deps.artifacts.appendTurn(answeredTurn(reply, null, emptyError, NOT_ATTEMPTED, memory));
      if (emptyError === null) {
        this.summaries += 1;
        this.emit({ type: "summary", index: this.summaries, text: parsed.text });
        return { ok: true, value: { text: parsed.text, memory } };
      }
      invalidSummaries += 1;
      if (invalidSummaries > config.maxInvalidRetries) {
        return {
          ok: false,
          stop: {
            outcome: "agent_error",
            message: `no summary after ${String(attempt)} requests: ${emptyError}`,
          },
        };
      }
    }
  }

  // One model request. A failed request is recorded and stops the run; the caller records successful replies.
  private async callModel(request: ChatRequest, base: RequestBase): Promise<Step<ChatResult>> {
    this.emit({
      type: "request_started",
      seq: base.seq,
      kind: base.kind,
      attempt: base.attempt,
      structuredOutput: base.structuredOutput,
    });
    // Streamed text goes to the viewer only; it is never written to the run's events or artifacts.
    const onDelta = (delta: ChatDelta): void => {
      this.emit({
        type: "reply_delta",
        seq: base.seq,
        kind: base.kind,
        attempt: base.attempt,
        httpAttempt: delta.httpAttempt,
        reasoning: delta.reasoning,
        content: delta.content,
      });
    };
    try {
      const result = await this.deps.model.complete(request, this.deps.signal, onDelta);
      this.requests += 1;
      this.addUsage(result);
      this.emit({
        type: "reply",
        seq: base.seq,
        kind: base.kind,
        attempt: base.attempt,
        reasoning: result.reasoning,
        content: result.content,
        usage: toReplyUsage(result),
        latencyMs: result.latencyMs,
        provider: result.provider,
      });
      return { ok: true, value: result };
    } catch (error: unknown) {
      if (this.isAborted()) {
        return { ok: false, stop: { outcome: "interrupted", message: "interrupted" } };
      }
      const message = `model request failed: ${describe(error)}`;
      await this.deps.artifacts.appendTurn(failedTurn(base, message));
      return { ok: false, stop: { outcome: "agent_error", message } };
    }
  }

  private async acceptedMove(
    answered: Answered,
    outcome: Extract<ActAttempt, { kind: "ok" }>,
    memoryText: string | null,
  ): Promise<Step<Observation>> {
    const { reply, actionId, label, memory, toolCall } = answered;
    const result = resultSection({ kind: "accepted", actionId, label }, outcome.log);
    let toolResults: string[] | null = null;
    if (this.toolMode && toolCall !== null) {
      // The act's result answers the choose call. The pending result keeps it for a summary reset, which drops the tool
      // message. The view calls are read from the settled observation, the one the next move starts from.
      const text = joinSections(result, memoryText);
      toolResults = this.answerToolCalls(answered, text, outcome.observation);
      this.pendingResult = text;
    } else {
      this.pendingResult = result;
    }
    await this.deps.artifacts.appendTurn(
      answeredTurn(reply, actionId, null, { result: "ok", log: outcome.log }, memory, toolResults),
    );
    this.emit({
      type: "act_result",
      seq: reply.base.seq,
      accepted: true,
      refusal: null,
      text: null,
      lines: result.split("\n"),
      entries: outcome.entries,
    });
    this.decisions += 1;
    this.consecutiveRejections = 0;
    this.deps.log(
      `#${String(reply.base.seq)} ${reply.base.phase} -> ${actionId} (decision ${String(this.decisions)}, cost ${formatUsd(this.costUsd)})`,
    );
    return { ok: true, value: outcome.observation };
  }

  private async refusedMove(
    answered: Answered,
    outcome: Extract<ActAttempt, { kind: "refused" }>,
    memoryText: string | null,
    observation: Observation,
  ): Promise<Step<Observation>> {
    const { reply, actionId, memory, toolCall } = answered;
    const result = resultSection({ kind: "refused", refusal: outcome.refusal, text: outcome.text }, []);
    let toolResults: string[] | null = null;
    if (this.toolMode && toolCall !== null) {
      // A refused act leaves the game where it was, so the view calls read the observation the decision was asked on.
      const text = joinSections(result, memoryText);
      toolResults = this.answerToolCalls(answered, text, observation);
      this.pendingResult = text;
    } else {
      this.pendingResult = result;
    }
    await this.deps.artifacts.appendTurn(
      answeredTurn(reply, actionId, null, { result: outcome.refusal, error: outcome.text }, memory, toolResults),
    );
    this.emit({
      type: "act_result",
      seq: reply.base.seq,
      accepted: false,
      refusal: outcome.refusal,
      text: outcome.text,
      lines: result.split("\n"),
      entries: [],
    });
    this.rejections += 1;
    this.consecutiveRejections += 1;
    this.deps.log(
      `#${String(reply.base.seq)} ${actionId} refused (${String(this.consecutiveRejections)} in a row): ${outcome.refusal}: ${outcome.text}`,
    );
    if (this.consecutiveRejections >= this.deps.config.maxConsecutiveRejections) {
      return {
        ok: false,
        stop: {
          outcome: "rejections",
          message: `${String(this.consecutiveRejections)} refused actions in a row; last: ${outcome.refusal}: ${outcome.text}`,
        },
      };
    }
    return this.awaitSettled();
  }

  private async act(actionId: string): Promise<ActAttempt> {
    try {
      const result = await this.deps.bridge.act(actionId);
      return {
        kind: "ok",
        observation: result.observation,
        log: result.log.map(renderLogEntry),
        entries: result.log.map((entry) => ({ kind: entry.kind, text: renderLogEntry(entry) })),
      };
    } catch (error: unknown) {
      if (isBridgeError(error, "timeout")) {
        return { kind: "timeout", error };
      }
      if (isBridgeError(error, "illegal_action")) {
        return { kind: "refused", refusal: "illegal_action", text: refusalText(error) };
      }
      if (isBridgeError(error, "action_rejected")) {
        return { kind: "refused", refusal: "action_rejected", text: refusalText(error) };
      }
      return { kind: "failed", error };
    }
  }

  private addUsage(result: ChatResult): void {
    this.tokens.prompt += result.usage.promptTokens;
    this.tokens.completion += result.usage.completionTokens;
    this.tokens.reasoning += result.usage.reasoningTokens;
    this.tokens.cached += result.usage.cachedTokens;
    if (result.usage.costUsd === null) {
      if (!this.costWarned) {
        this.costWarned = true;
        this.deps.log("warning: the provider reported no usage.cost; counting requests without it as $0");
      }
      return;
    }
    this.costUsd += result.usage.costUsd;
  }

  private overBudget(): boolean {
    return this.costUsd >= this.deps.config.maxCostUsdPerRun;
  }

  private budgetStop(): Stop {
    return {
      outcome: "budget",
      message: `cost ${formatUsd(this.costUsd)} reached the limit of ${formatUsd(this.deps.config.maxCostUsdPerRun)}`,
    };
  }

  // Waits for the next settled observation. A timed-out wait is retried; any other bridge error stops the run.
  private async awaitSettled(): Promise<Step<Observation>> {
    try {
      return { ok: true, value: await this.deps.bridge.wait() };
    } catch (error: unknown) {
      return this.recoverStall(error, "wait");
    }
  }

  private async recoverStall(error: unknown, what: string): Promise<Step<Observation>> {
    if (!isBridgeError(error, "timeout")) {
      return { ok: false, stop: { outcome: "bridge_error", message: describe(error) } };
    }
    for (let attempt = 1; attempt <= STALL_RETRIES; attempt += 1) {
      this.notice(`${what} timed out; waiting again (${String(attempt)}/${String(STALL_RETRIES)})`);
      try {
        return { ok: true, value: await this.deps.bridge.wait(STALL_WAIT_MS) };
      } catch (retryError: unknown) {
        if (!isBridgeError(retryError, "timeout")) {
          return { ok: false, stop: { outcome: "bridge_error", message: describe(retryError) } };
        }
      }
    }
    const message = `no settled decision after ${what} and ${String(STALL_RETRIES)} extra waits`;
    return { ok: false, stop: await this.dumpAndStop(message, null) };
  }

  // Stops with bridge_error. The debug dump goes to the artifacts only, never to the agent.
  private async dumpAndStop(message: string, observation: Observation | null): Promise<Stop> {
    let dump: unknown;
    try {
      dump = await this.deps.bridge.observe(true);
    } catch (error: unknown) {
      dump = { error: describe(error) };
    }
    await this.deps.artifacts.writeDebug({ message, lastObservation: observation, dump });
    return { outcome: "bridge_error", message };
  }

  private summarize(stop: Stop): RunSummary {
    return {
      outcome: stop.outcome,
      message: stop.message,
      decisions: this.decisions,
      reAsks: this.reAsks,
      rejections: this.rejections,
      requests: this.requests,
      summaries: this.summaries,
      tokens: { ...this.tokens },
      costUsd: this.costUsd,
      wallMs: Date.now() - this.startedAt,
      finalRun: finalRunOf(this.lastObservation?.run ?? null),
    };
  }
}

function assistantMessage(result: ChatResult, includeReasoning: boolean): ChatMessage {
  const message: ChatMessage = { role: "assistant", content: result.content ?? "" };
  if (includeReasoning && result.reasoning !== null) {
    message.reasoning = result.reasoning;
  }
  if (result.toolCalls.length > 0) {
    message.toolCalls = result.toolCalls;
  }
  return message;
}

// The tool message that answers one call. The call id is kept only when the provider supplied one.
function toolResultMessage(call: ToolCall, content: string): ChatMessage {
  const message: ChatMessage = { role: "tool", content, toolName: call.name };
  if (call.id !== "") {
    message.toolCallId = call.id;
  }
  return message;
}

// Joins the non-empty sections of one message with a blank line between them.
function joinSections(...parts: (string | null)[]): string {
  return parts.filter((part): part is string => part !== null && part !== "").join("\n\n");
}

function isEmptyAnswer(content: string | null): boolean {
  return content === null || content.trim() === "";
}

function parseErrorOf(parsed: { ok: true } | { ok: false; error: string }): string | null {
  return parsed.ok ? null : parsed.error;
}

function answeredTurn(
  reply: Reply,
  chosenActionId: string | null,
  parseError: string | null,
  act: ActRecord,
  memory: readonly MemoryOpOutcome[] = [],
  toolResults: string[] | null = null,
): TurnRecord {
  const { base, result } = reply;
  const record: TurnRecord = {
    ...base,
    content: result.content,
    reasoning: result.reasoning,
    finishReason: result.finishReason,
    usage: toTurnUsage(result),
    latencyMs: result.latencyMs,
    provider: result.provider,
    generationId: result.generationId,
    chosenActionId,
    parseError,
    modelError: null,
    act,
    memoryOps: memory.map(memoryLogOf),
  };
  if (result.toolCalls.length > 0) {
    record.toolCalls = result.toolCalls.map((call) => ({ name: call.name, arguments: call.arguments }));
  }
  if (toolResults !== null) {
    record.toolResults = toolResults;
  }
  return record;
}

// The action a tool-mode answer chose; null for an invalid reply and for a views-only round.
function chosenIdOfTool(parsed: ToolAnswerParse): string | null {
  return "actionId" in parsed ? parsed.actionId : null;
}

// Names the encounter a screen is on: the floor, the encounter count and the foe's room. Null when the screen is not an
// encounter. Two screens of one encounter share the key.
function encounterKey(observation: Observation): string | null {
  const { run, encounter } = observation;
  if (encounter === null) {
    return null;
  }
  return `${run?.floor ?? ""}:${String(run?.encounterCount ?? 0)}:${encounter.opponent.roomId}`;
}

function memoryLogOf(outcome: MemoryOpOutcome): MemoryOpLog {
  if (outcome.ok) {
    return outcome.created === undefined
      ? { op: outcome.op, path: outcome.path, ok: true }
      : { op: outcome.op, path: outcome.path, ok: true, created: outcome.created };
  }
  return { op: outcome.op, path: outcome.path, ok: false, error: outcome.error };
}

function refOf(entry: Memory): MemoryRef {
  return { path: entry.path, title: entry.title };
}

function failedTurn(base: RequestBase, modelError: string): TurnRecord {
  return {
    ...base,
    content: null,
    reasoning: null,
    finishReason: null,
    usage: null,
    latencyMs: null,
    provider: null,
    generationId: null,
    chosenActionId: null,
    parseError: null,
    modelError,
    act: NOT_ATTEMPTED,
    memoryOps: [],
  };
}

function finalRunOf(run: RunState | null): FinalRun | null {
  if (run === null) {
    return null;
  }
  return {
    floor: run.floor,
    hp: run.hp,
    maxHp: run.maxHp,
    chips: run.chips,
    encounterCount: run.encounterCount,
  };
}

function floorStop(floor: string): Stop {
  return { outcome: "floor_complete", message: `left ${floor}: stopAfterFloor` };
}

function toReplyUsage(result: ChatResult): ReplyUsage {
  return {
    promptTokens: result.usage.promptTokens,
    completionTokens: result.usage.completionTokens,
    reasoningTokens: result.usage.reasoningTokens,
    cachedTokens: result.usage.cachedTokens,
  };
}

function toTurnUsage(result: ChatResult): TurnUsage {
  return {
    promptTokens: result.usage.promptTokens,
    completionTokens: result.usage.completionTokens,
    reasoningTokens: result.usage.reasoningTokens,
    cachedTokens: result.usage.cachedTokens,
    costUsd: result.usage.costUsd,
  };
}

function isBridgeError(error: unknown, code: BridgeError["code"]): error is BridgeError {
  return error instanceof BridgeError && error.code === code;
}

// The game's own text for a refused action, from the error details, else the error message.
export function refusalText(error: BridgeError): string {
  const details: unknown = error.details;
  if (typeof details === "object" && details !== null && "errorText" in details) {
    const text = details.errorText;
    if (typeof text === "string") {
      return text;
    }
  }
  return error.message;
}

function describe(error: unknown): string {
  if (error instanceof BridgeError) {
    return `bridge error ${error.code}: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

function formatUsd(value: number): string {
  return `$${value.toFixed(4)}`;
}
