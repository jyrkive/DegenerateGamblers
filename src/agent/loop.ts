import { BridgeError } from "../bridge-client/index.js";
import { completeGuarded, type DiscardedReply } from "../chat/repetition.js";
import { estimatePromptTokens } from "../chat/tokens.js";
import type { ChatDelta, ChatMessage, ChatModel, ChatRequest, ChatResult, ChatUsage, ToolCall, ToolSpec } from "../chat/types.js";
import type { ActResult, CardView, Decision, GameLogEvent, LogEntry, Observation, Phase, RunState } from "../protocol/index.js";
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
import { isRecorded, trackedDecisionChoices } from "../choices/choices.js";
import { countPick, type ChoiceHistory } from "../choices/history.js";
import type { ChoicePick } from "../logs/store.js";
import { choiceHistorySection } from "../choices/prompt.js";
import { parseToolAnswer, type ToolAnswerParse, type ViewRequest } from "./answer.js";
import type { AgentConfig } from "./config.js";
import { estimateDiscardedUsage } from "./pricing.js";
import {
  DirectionTrigger,
  keepNewestMoves,
  runDirection,
  type DirectionDeps,
  type DirectionPrompts,
  type LoggedMove,
  type PastDecision,
  type PlayerReasoning,
  type RequestMeta,
} from "./direction.js";
import type { EndedOutcome, RunOutcome, TurnKind } from "./outcome.js";
import {
  autoLoadedSection,
  directionSection,
  finalAction,
  finalPromptText,
  finalTurnToolResult,
  memoryIndexSection,
  memoryResultSection,
  moveMessage,
  notExecutedResult,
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
import { CardStatsTracker } from "./card-stats.js";
import { pileView, type ModelViewOptions } from "./model-view.js";
import { chooseDeck, chooseDifficulty, chooseWeightedDeck, type SetupChoice } from "./setup.js";
import { parseSummaryReply } from "./summary.js";
import { RoundStatsTracker } from "./stats.js";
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
  // Set on a reply the repetition guard threw away (architecture.md section 5.11), with the stream that repeated itself. Such
  // a turn counts for its cost only: its text is never replayed or sent back to the model.
  repetition?: { stream: DiscardedReply["stream"] };
}

// Where the loop writes its artifacts. RunArtifacts satisfies it.
export interface RunRecorder {
  appendTurn(record: TurnRecord): Promise<void>;
  // One entry of the run's records, kind taken from its kind field (e.g. a round's statistics, §5.16).
  appendRecord(entry: unknown): Promise<void>;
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
  // The texts of the direction agent's prompt files (architecture.md section 5.16): the director's system prompt, the memory
  // auditor's and the memory search's. Required when config.direction.enabled is set; null otherwise.
  directionPrompts: DirectionPrompts | null;
}

export function runAgentRun(deps: AgentLoopDeps): Promise<RunSummary> {
  return new AgentRun(deps).run();
}

// Prompt tokens as the loop uses them: the provider's count, or when it reports none, the history's characters / 4.
export function promptTokensOf(result: ChatResult, messages: readonly ChatMessage[]): number {
  return result.usage.promptTokens > 0 ? result.usage.promptTokens : estimatePromptTokens(messages);
}

interface Stop {
  outcome: RunOutcome;
  message: string;
}

type Step<T> = { ok: true; value: T } | { ok: false; stop: Stop };

type ActAttempt =
  | { kind: "ok"; result: ActResult; observation: Observation; log: string[]; entries: ActLogEntry[] }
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
  // The choose_action call that gave the answer.
  toolCall: ToolCall;
  // The view_cards calls of the reply; empty when it made none.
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

// The direction agent's state for one run (architecture.md section 5.16). The trigger marks the prompt-token thresholds
// crossed in the current history segment, the trackers build the round statistics and the card effect rates from the
// observations and acts, and deps is what the director's and the memory auditor's conversations run with. gameLog holds the
// accepted moves since the last direction given, for the memory auditor (trimmed from the front to the auditLogChars
// limit as it grows), and gameLogDropped how many moves that trimming has dropped since. decisions holds the accepted
// decisions of the player outside encounters since the last direction given, oldest first, for the director (the render trims
// it to decisionLogChars). startDeck is the run's deck when the decisions log starts: the run's first deck before the first
// direction, then the deck the observation of the last direction given had. Null until a run deck is seen.
interface DirectionState {
  trigger: DirectionTrigger;
  stats: RoundStatsTracker;
  cards: CardStatsTracker;
  deps: DirectionDeps;
  gameLog: LoggedMove[];
  gameLogDropped: number;
  decisions: PastDecision[];
  startDeck: CardView[] | null;
  // The player's reasoning and answer text of each accepted decision, by seq, for the director's read_reasoning tool. Kept
  // for the whole run, never reset.
  reasoning: Map<number, PlayerReasoning>;
}

// The phases of the decisions the director reads outside encounters. The encounter phases are covered by the statistics, and
// the other phases are not decisions.
const DECISION_PHASES: ReadonlySet<Phase> = new Set<Phase>([
  "deck_selection",
  "room_choice",
  "reward",
  "event",
  "event_choice",
  "land_card_choice",
]);

// The game log events a decision's result keeps for the director: what the move did to the deck, chips, hp and advantage.
// The rest of the log (dialogue, phase changes, the draws of a new encounter) is noise for it.
const DECISION_RESULT_EVENTS: ReadonlySet<GameLogEvent> = new Set<GameLogEvent>(["deck", "chips", "hp", "advantage"]);

// State of one run and the play loop. The history is one growing chat: the system message, then each move's user
// message and the model's reply. It is replaced only by a summary.
class AgentRun {
  private readonly deps: AgentLoopDeps;
  private readonly startedAt = Date.now();
  private readonly systemMessage: ChatMessage;
  private readonly viewer: ViewerSink;
  private history: ChatMessage[];
  // The result text of the last act (its tool result, with the memory block of its answer). The history already holds
  // it as a tool message, so it is repeated only in the move that follows a summary, which drops that message.
  private pendingResult: string | null = null;
  // Set once a reply reports prompt tokens at or above summarizeAtTokens. The summary runs before the next move.
  private summarizeDue = false;
  // The direction agent, or null when it is off. Nothing about the run is recorded for it then.
  private readonly direction: DirectionState | null;
  // Set once a direction threshold is crossed. The direction is asked at the next move, unless a summary runs first.
  private directionDue = false;
  // The directions given so far, oldest first, as the player got them (the director's text with the memory audit merged
  // in). A summary reset repeats the latest one, since the history drops it.
  private readonly directions: string[] = [];
  // The director's own texts, oldest first, without the audit items: what the director is shown as its earlier directions.
  private readonly directorTexts: string[] = [];
  // The seq of the last round before the last direction given (0 for none): the statistics report counts from it.
  private directionSince = 0;
  // The text of the latest summary, which the director is shown. Null before the first summary.
  private latestSummary: string | null = null;
  // The encounter whose decks the run has shown (see encounterKey), and whether the run's decks have been shown: on the
  // first move whose observation has a run, not on the title screen before it.
  private encounterShown: string | null = null;
  private runDeckShown = false;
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
  // The floors the run has entered (the stopAfterFloors limit, architecture.md section 5.1), and the last non-empty
  // run.floor they were counted from.
  private floorsEntered = 0;
  private lastFloor = "";
  // The memory paths loaded in the current history: auto-loaded, saved, or loaded by an op. Cleared at a summary reset.
  private readonly memoryLoaded = new Set<string>();
  // The memory index the system prompt shows. A summary message repeats the index only when it has changed since.
  private readonly indexAtStart: string | null;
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
  // The tools offered on every request of the run.
  private readonly tools: readonly ToolSpec[];

  constructor(deps: AgentLoopDeps) {
    this.deps = deps;
    this.viewer = deps.viewer ?? noopViewerSink;
    this.systemMessage = { role: "system", content: deps.systemPrompt };
    this.history = [this.systemMessage];
    this.indexAtStart = deps.memory === null ? null : memoryIndexSection(deps.memory.store.list());
    this.choiceRuns = deps.choices?.runs ?? 0;
    this.tools = [chooseActionTool(deps.memory !== null), viewCardsTool()];
    this.direction = this.directionState(deps);
  }

  // The direction agent's state, or null when it is off. The round statistics start empty: a run's directions are not
  // resumed from the log.
  private directionState(deps: AgentLoopDeps): DirectionState | null {
    const { direction } = deps.config;
    if (!direction.enabled) {
      return null;
    }
    const prompts = deps.directionPrompts;
    if (prompts === null) {
      throw new Error("the direction agent is enabled but its prompt files were not read");
    }
    return {
      trigger: new DirectionTrigger(direction.thresholds, deps.config.summarizeAtTokens),
      stats: new RoundStatsTracker({ persist: (record) => deps.artifacts.appendRecord(record) }),
      cards: new CardStatsTracker({ persist: (record) => deps.artifacts.appendRecord(record) }),
      deps: {
        config: deps.config,
        prompts,
        store: deps.memory?.store ?? null,
        complete: (request, meta) => this.completeDirector(request, meta),
        record: (turn) => deps.artifacts.appendTurn(turn),
        now: () => Date.now(),
        waiting: (seq) => {
          this.emit({ type: "direction_waiting", seq });
        },
      },
      gameLog: [],
      gameLogDropped: 0,
      decisions: [],
      startDeck: null,
      reasoning: new Map(),
    };
  }

  // Sets the start of the decisions log to the run's deck, when no start is set yet and the observation has a deck. Called on
  // each observation, so the first deck of the run is kept until a direction is given (directionFor sets it then).
  private captureStartDeck(observation: Observation): void {
    const direction = this.direction;
    const deck = observation.run?.deck ?? [];
    if (direction !== null && direction.startDeck === null && deck.length > 0) {
      direction.startDeck = [...deck];
    }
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
      this.direction?.stats.observe(observation);
      this.captureStartDeck(observation);
      if (this.isAborted()) {
        return { outcome: "interrupted", message: "interrupted" };
      }
      if (observation.phase === "run_won" || observation.phase === "run_lost") {
        return this.endRun(observation);
      }
      if (observation.phase === "unknown") {
        return this.dumpAndStop("the bridge reported phase unknown", observation);
      }
      const limitStop = this.floorLimitStop(observation);
      if (limitStop !== null) {
        return limitStop;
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

  // The stopAfterFloors limit (architecture.md section 5.1). Each change of the non-empty run.floor is a floor entered,
  // the Tavern being the first. The run stops once it has entered the limit and is at land_card_choice (the next floor
  // is picked there), or once it has entered more floors than the limit (a floor entered without a land_card_choice,
  // such as the Secret Passage). Checked before any decision is asked, so the model is never asked about that screen.
  private floorLimitStop(observation: Observation): Stop | null {
    const floor = observation.run?.floor ?? "";
    if (floor !== "" && floor !== this.lastFloor) {
      this.lastFloor = floor;
      this.floorsEntered += 1;
    }
    const limit = this.deps.config.stopAfterFloors;
    if (limit === null) {
      return null;
    }
    if (this.floorsEntered > limit) {
      return floorStop(limit);
    }
    return this.floorsEntered >= limit && observation.phase === "land_card_choice" ? floorStop(limit) : null;
  }

  // One decision: ask the model for its answer, then act on the chosen id. Returns the observation to continue from.
  private async decide(observation: Observation, decision: Decision): Promise<Step<Observation>> {
    // The choices of the screen are on offer from here on, whether or not the model's answer is accepted.
    this.countOffered(decision, observation.run?.floor);
    const asked = await this.answer(observation, decision, "move");
    if (!asked.ok) {
      return asked;
    }
    const answered = asked.value;
    const { reply, actionId, memory } = answered;
    // The memory block of the answer's ops joins the act's tool result, so it shows even when the act times out or is
    // refused, and nothing waits for the next move.
    const memoryText = memoryResultSection(memory);
    const actOutcome = await this.act(actionId);
    switch (actOutcome.kind) {
      case "ok":
        this.countTaken(actionId);
        await this.recordRound(observation, actionId, actOutcome.result);
        this.recordDecision(observation, decision, actionId, actOutcome.result.log);
        this.recordReasoning(observation.seq, reply.result);
        return this.acceptedMove(answered, actOutcome, memoryText);
      case "refused":
        return this.refusedMove(answered, actOutcome, memoryText, observation);
      case "timeout": {
        const message = describe(actOutcome.error);
        // The timed-out act still answers the choose call, so the history keeps every call the reply made.
        const text = joinSections(TOOL_TIMEOUT_RESULT, memoryText);
        const toolResults = this.answerToolCalls(answered, text, observation);
        this.pendingResult = text;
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
  private countOffered(decision: Decision, floor: string | undefined): void {
    const history = this.deps.choices;
    if (history === null) {
      return;
    }
    const choices = trackedDecisionChoices(decision, floor);
    if (choices === null) {
      return;
    }
    for (const choice of choices) {
      // A choice that is not recorded is shown to the model but never counted, so it is not kept for the run's record.
      if (!isRecorded(choice)) {
        continue;
      }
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

  // Records the act for the round statistics (architecture.md section 5.16). The act's odds are read here and nowhere else:
  // they never reach the prompt, the history or the turn records. A failure is noted and the run goes on.
  private async recordRound(observation: Observation, actionId: string, result: ActResult): Promise<void> {
    const direction = this.direction;
    if (direction === null) {
      return;
    }
    try {
      await direction.stats.recordAct({ observation, actionId, result });
    } catch (error: unknown) {
      this.notice(`round statistics could not be recorded: ${describe(error)}`, observation.seq);
    }
    try {
      await direction.cards.recordAct({ observation, actionId, result });
    } catch (error: unknown) {
      this.notice(`card effect rates could not be recorded: ${describe(error)}`, observation.seq);
    }
  }

  // Keeps an accepted decision of the player for the director's decisions section. Only a decision with a choice in it is kept:
  // one in a decision phase outside encounters, with at least two actions. The run's state is the one the decision was asked
  // on, and the result is the game's log of what the move changed.
  private recordDecision(observation: Observation, decision: Decision, actionId: string, log: readonly LogEntry[]): void {
    const direction = this.direction;
    if (direction === null || !DECISION_PHASES.has(observation.phase) || decision.actions.length < 2) {
      return;
    }
    const run = observation.run;
    direction.decisions.push({
      seq: observation.seq,
      phase: observation.phase,
      run: run === null ? null : { floor: run.floor, hp: run.hp, maxHp: run.maxHp, chips: run.chips },
      decision,
      takenId: actionId,
      result: log.flatMap((entry) => (entry.kind === "game" && DECISION_RESULT_EVENTS.has(entry.event) ? [renderLogEntry(entry)] : [])),
    });
  }

  // Keeps the player's reasoning and answer text of an accepted decision for the director's read_reasoning tool. A blank text
  // is not kept, and a decision with neither is not recorded.
  private recordReasoning(seq: number, result: ChatResult): void {
    const direction = this.direction;
    if (direction === null || (isEmptyAnswer(result.reasoning) && isEmptyAnswer(result.content))) {
      return;
    }
    direction.reasoning.set(seq, {
      reasoning: isEmptyAnswer(result.reasoning) ? null : result.reasoning,
      content: isEmptyAnswer(result.content) ? null : result.content,
    });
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
      const opened = await this.openMove(observation, kind === "move");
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
      const request: ChatRequest = {
        model: config.model,
        messages,
        reasoningEffort: config.reasoningEffort,
        maxOutputTokens: config.maxOutputTokens,
        temperature: config.temperature,
        providerRouting: config.providerRouting,
        tools: this.tools,
        stream: config.stream,
      };
      const base: RequestBase = {
        kind,
        seq: observation.seq,
        phase: observation.phase,
        attempt,
        model: config.model,
        historyLength: messages.length,
        appended,
        memoryLoaded: attempt === 1 ? loaded : [],
      };

      const called = await this.callModel(request, base);
      if (!called.ok) {
        return called;
      }
      const reply: Reply = { base, result: called.value };
      const promptTokens = promptTokensOf(reply.result, messages);
      if (promptTokens >= config.summarizeAtTokens) {
        this.summarizeDue = true;
      }
      if (this.direction?.trigger.update(promptTokens) === true) {
        this.directionDue = true;
      }

      // An empty answer is retried with the identical request: nothing is added to the history, so the model sees
      // the same conversation again. A reply with a call is not empty, whatever its content.
      const empty = reply.result.toolCalls.length === 0 && isEmptyAnswer(reply.result.content);
      if (empty) {
        const emptyError = "the answer was empty.";
        this.emit({ type: "answer", seq: observation.seq, actionId: null, label: null, invalid: emptyError });
        await this.deps.artifacts.appendTurn(answeredTurn(reply, null, emptyError, NOT_ATTEMPTED));
        if (this.overBudget()) {
          return { ok: false, stop: this.budgetStop() };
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

      // One choose_action call is the answer, and its arguments are checked as an answer object. The view_cards calls are
      // answered from the observation the decision was asked on, or from the one the act leaves.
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
    const reask: ChatMessage = { role: "user", content: toolMemoryReAskMessage(asked.value.memory, action.id) };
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

  // Answers the final turn's calls: the action is recorded, but the game is not acted on. The view calls read the final
  // observation. Returns null when the turn made no view call (see answerToolCalls).
  private recordFinalToolResults(answer: Answered, observation: Observation): string[] | null {
    const text = joinSections(finalTurnToolResult(answer.actionId, answer.label), memoryResultSection(answer.memory));
    return this.answerToolCalls(answer, text, observation);
  }

  // Answers every call of a reply, in call order: the choose call gets chooseText and each view call its pile text,
  // read from the observation given. Returns the texts for the turn record when the reply made a view call, and null
  // otherwise, so a reply with only the choose call keeps the record it always had.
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

  // Opens the next move in the history with the pending result, the setup, the direction when one is due, the memories
  // auto-loaded for it, the choice history and the observation. When a summary is due, the history is replaced first,
  // and the same message opens the new history; the summary comes first, so no direction is asked then. directing is
  // false for the final turn, which is not a move.
  private async openMove(
    observation: Observation,
    directing: boolean,
  ): Promise<Step<{ message: ChatMessage; loaded: string[] }>> {
    const previous = this.takePendingResult();
    const setup = this.takePendingSetup();
    const choices = this.choiceSection(observation);
    // The decks show on the first move with a run and on the first move of each encounter; the sleeve only on the first
    // move of each encounter, because it is empty until one starts (architecture.md section 5.15). The piles show only on
    // the first move after a summary. encounterIsNew records the encounter it sees.
    const firstRunMove = observation.run !== null && !this.runDeckShown;
    if (observation.run !== null) {
      this.runDeckShown = true;
    }
    const newEncounter = this.encounterIsNew(observation);
    if (!this.summarizeDue) {
      const direct = this.recall(observation);
      const direction = directing ? await this.directionFor(observation) : null;
      // The previous result is the last act's tool message, which is already in the history.
      const show: ModelViewOptions = { decks: firstRunMove || newEncounter, piles: false, sleeve: newEncounter };
      const opening: ChatMessage = {
        role: "user",
        content: moveMessage(observation, null, direct.text, setup, choices, show, direction),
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
    // The reset repeats the last act's result as text: the history's tool message is dropped.
    const pending = moveMessage(observation, previous, recalled.text, setup, choices, AFTER_SUMMARY_VIEW);
    const memory = memoryResultSection(summary.value.memory);
    // The reset repeats the latest direction too, since the history it was in is dropped.
    const latest = this.directions.at(-1);
    const reset: ChatMessage = {
      role: "user",
      content: summaryMessage(
        summary.value.text,
        pending,
        this.changedIndex(),
        memory,
        latest === undefined ? null : directionSection(latest),
      ),
    };
    this.history = [this.systemMessage, reset];
    this.summarizeDue = false;
    // A new history segment: every direction threshold may fire again, and the summary is what the director sees.
    this.latestSummary = summary.value.text;
    this.direction?.trigger.resetSegment();
    this.directionDue = false;
    this.notice(
      `summary ${String(this.summaries)} written; the history was replaced before decision #${String(observation.seq)}`,
      observation.seq,
    );
    return { ok: true, value: { message: reset, loaded: recalled.paths } };
  }

  // The direction due before this move, asked of the director and the memory auditor, which run in parallel: its section
  // for the move's message, or null when none is due, the budget is spent, or neither gives one (the reason is noted). A
  // direction given with one party failed says so in a notice (one per note of the outcome). A direction given is recorded
  // and shown to the viewer; the statistics, the game log and the decisions section count from here on.
  private async directionFor(observation: Observation): Promise<string | null> {
    const direction = this.direction;
    if (direction === null || !this.directionDue) {
      return null;
    }
    this.directionDue = false;
    if (this.overBudget()) {
      return null;
    }
    const outcome = await runDirection(
      {
        seq: observation.seq,
        phase: observation.phase,
        observation,
        report: [
          direction.stats.report(observation, {
            since: this.directionSince,
            digestRounds: this.deps.config.direction.digestRounds,
          }),
          direction.cards.report(observation),
        ].join("\n\n"),
        summary: this.latestSummary,
        earlier: [...this.directorTexts],
        gameLog: [...direction.gameLog],
        gameLogDropped: direction.gameLogDropped,
        inView: [...this.memoryLoaded],
        decisions: [...direction.decisions],
        startDeck: direction.startDeck,
        reasoning: new Map(direction.reasoning),
      },
      direction.deps,
    );
    if (outcome.kind === "none") {
      this.notice(`no direction for decision #${String(observation.seq)}: ${outcome.reason}`, observation.seq);
      return null;
    }
    for (const note of outcome.notes) {
      this.notice(`direction for decision #${String(observation.seq)}: ${note}`, observation.seq);
    }
    this.directions.push(outcome.text);
    if (outcome.directorText !== null) {
      this.directorTexts.push(outcome.directorText);
    }
    this.directionSince = direction.stats.rounds.at(-1)?.seq ?? 0;
    // The next audit reads the moves from here on, and the director's next decisions section starts here.
    direction.gameLog = [];
    direction.gameLogDropped = 0;
    direction.decisions = [];
    // The next decision is asked on this observation, so its deck is the deck at the start of the next decisions log.
    direction.startDeck = observation.run === null || observation.run.deck.length === 0 ? null : [...observation.run.deck];
    this.emit({ type: "direction", seq: this.directions.length, text: outcome.text });
    this.deps.log(`direction ${String(this.directions.length)} (decision #${String(observation.seq)}): ${outcome.text}`);
    return directionSection(outcome.text);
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

  // The result text of the last act, and clears it.
  private takePendingResult(): string | null {
    const pending = this.pendingResult;
    this.pendingResult = null;
    return pending;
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
    const choices = trackedDecisionChoices(observation.decision, observation.run?.floor);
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
  // only once the summary is accepted. An empty summary is retried, then the run stops. A reply that calls a tool is an
  // invalid summary too: each call gets a tool result, then the text is asked for again.
  private async summarizeHistory(observation: Observation): Promise<Step<Summarized>> {
    const { config } = this.deps;
    const memoryOn = this.deps.memory !== null;
    const prompt: ChatMessage = {
      role: "user",
      content: summaryRequestText(this.deps.summaryPrompt, memoryOn ? this.deps.summaryMemoryPrompt : null),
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
        stream: config.stream,
      };
      const base: RequestBase = {
        kind: "summary",
        seq: observation.seq,
        phase: observation.phase,
        attempt,
        model: config.model,
        historyLength: messages.length,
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

  // One request of the direction agent (the director's, the memory auditor's, or a memory search of either): sent through
  // the model with the viewer events of a move's request, whatever its kind, and counted in the run's requests and cost.
  // A failure is thrown to the caller, which records it as a turn.
  private async completeDirector(request: ChatRequest, meta: RequestMeta): Promise<ChatResult> {
    this.emit({ type: "request_started", seq: meta.seq, kind: meta.kind, attempt: meta.attempt });
    const onDelta = (delta: ChatDelta): void => {
      this.emit({
        type: "reply_delta",
        seq: meta.seq,
        kind: meta.kind,
        attempt: meta.attempt,
        httpAttempt: delta.httpAttempt,
        reasoning: delta.reasoning,
        content: delta.content,
      });
    };
    // A director request's discarded reply is recorded without the appended messages, which the answered turn records.
    const base: RequestBase = {
      kind: meta.kind,
      seq: meta.seq,
      phase: meta.phase,
      attempt: meta.attempt,
      model: request.model,
      historyLength: request.messages.length,
      appended: [],
      memoryLoaded: [],
    };
    const result = await completeGuarded(
      this.deps.model,
      request,
      this.deps.signal,
      onDelta,
      this.deps.config.repetitionRetries,
      (discarded) => this.discardReply(base, request, discarded),
    );
    this.requests += 1;
    this.addUsage(result.usage);
    this.emit({
      type: "reply",
      seq: meta.seq,
      kind: meta.kind,
      attempt: meta.attempt,
      reasoning: result.reasoning,
      content: result.content,
      usage: toReplyUsage(result.usage),
      latencyMs: result.latencyMs,
      provider: result.provider,
    });
    return result;
  }

  // One model request. A failed request is recorded and stops the run; the caller records successful replies.
  private async callModel(request: ChatRequest, base: RequestBase): Promise<Step<ChatResult>> {
    this.emit({ type: "request_started", seq: base.seq, kind: base.kind, attempt: base.attempt });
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
      const result = await completeGuarded(
        this.deps.model,
        request,
        this.deps.signal,
        onDelta,
        this.deps.config.repetitionRetries,
        (discarded) => this.discardReply(base, request, discarded),
      );
      this.requests += 1;
      this.addUsage(result.usage);
      this.emit({
        type: "reply",
        seq: base.seq,
        kind: base.kind,
        attempt: base.attempt,
        reasoning: result.reasoning,
        content: result.content,
        usage: toReplyUsage(result.usage),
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
    const { reply, actionId, label, memory } = answered;
    const result = resultSection({ kind: "accepted", actionId, label }, outcome.log);
    // The act's result answers the choose call. The pending result keeps it for a summary reset, which drops the tool
    // message. The view calls are read from the settled observation, the one the next move starts from.
    const text = joinSections(result, memoryText);
    const toolResults = this.answerToolCalls(answered, text, outcome.observation);
    this.pendingResult = text;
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
    this.logMove({ seq: reply.base.seq, phase: reply.base.phase, label, log: outcome.log });
    this.decisions += 1;
    this.consecutiveRejections = 0;
    this.deps.log(
      `#${String(reply.base.seq)} ${reply.base.phase} -> ${actionId} (decision ${String(this.decisions)}, cost ${formatUsd(this.costUsd)})`,
    );
    return { ok: true, value: outcome.observation };
  }

  // Keeps an accepted move for the memory auditor's game log. Refused moves and the harness's setup moves are not kept.
  // The log is trimmed from the front to the auditLogChars limit as it grows, and the moves dropped are counted.
  private logMove(move: LoggedMove): void {
    const direction = this.direction;
    if (direction === null) {
      return;
    }
    direction.gameLog.push(move);
    const kept = keepNewestMoves(direction.gameLog, this.deps.config.direction.auditLogChars);
    direction.gameLogDropped += direction.gameLog.length - kept.length;
    direction.gameLog = kept;
  }

  private async refusedMove(
    answered: Answered,
    outcome: Extract<ActAttempt, { kind: "refused" }>,
    memoryText: string | null,
    observation: Observation,
  ): Promise<Step<Observation>> {
    const { reply, actionId, memory } = answered;
    const result = resultSection({ kind: "refused", refusal: outcome.refusal, text: outcome.text }, []);
    // A refused act leaves the game where it was, so the view calls read the observation the decision was asked on.
    const text = joinSections(result, memoryText);
    const toolResults = this.answerToolCalls(answered, text, observation);
    this.pendingResult = text;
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
        result,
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

  // A reply the repetition guard threw away (architecture.md section 5.11). It is one request, counted in the requests, the
  // tokens and the cost, and shown to the viewer as a discarded reply. It is recorded as a turn with its repetition marker.
  // The text is never sent back to the model: the caller sends the same request again.
  private async discardReply(base: RequestBase, request: ChatRequest, discarded: DiscardedReply): Promise<void> {
    const usage = estimateDiscardedUsage(request, discarded, this.deps.config.pricing);
    this.requests += 1;
    this.addUsage(usage);
    this.emit({
      type: "reply",
      seq: base.seq,
      kind: base.kind,
      attempt: base.attempt,
      reasoning: discarded.reasoning,
      content: discarded.content,
      usage: toReplyUsage(usage),
      latencyMs: discarded.latencyMs,
      provider: null,
      discarded: true,
    });
    await this.deps.artifacts.appendTurn(discardedTurn(base, discarded, usage));
    const repeated = repeatedLabel(discarded.stream);
    this.notice(`a ${base.kind} reply for decision #${String(base.seq)} repeated its ${repeated}; it was discarded`, base.seq);
  }

  private addUsage(usage: ChatUsage): void {
    this.tokens.prompt += usage.promptTokens;
    this.tokens.completion += usage.completionTokens;
    this.tokens.reasoning += usage.reasoningTokens;
    this.tokens.cached += usage.cachedTokens;
    if (usage.costUsd === null) {
      if (!this.costWarned) {
        this.costWarned = true;
        this.deps.log(
          "warning: the provider reported no usage.cost and there is no pricing entry for the model; counting requests without a cost as $0",
        );
      }
      return;
    }
    this.costUsd += usage.costUsd;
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
    usage: toTurnUsage(result.usage),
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

// How the notice names the stream that repeated itself.
function repeatedLabel(stream: DiscardedReply["stream"]): string {
  switch (stream) {
    case "reasoning":
      return "reasoning";
    case "content":
      return "content";
    case "tool_calls":
      return "tool calls";
  }
}

// The turn of a reply the repetition guard threw away. It loads no memories: the same request that is sent again does.
function discardedTurn(base: RequestBase, discarded: DiscardedReply, usage: ChatUsage): TurnRecord {
  return {
    ...base,
    memoryLoaded: [],
    content: discarded.content,
    reasoning: discarded.reasoning,
    finishReason: discarded.finishReason,
    usage: toTurnUsage(usage),
    latencyMs: discarded.latencyMs,
    provider: null,
    generationId: null,
    chosenActionId: null,
    parseError: null,
    modelError: null,
    act: NOT_ATTEMPTED,
    memoryOps: [],
    repetition: { stream: discarded.stream },
  };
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

function floorStop(limit: number): Stop {
  return { outcome: "floor_complete", message: `entered ${String(limit)} floors: stopAfterFloors` };
}

function toReplyUsage(usage: ChatUsage): ReplyUsage {
  return {
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    reasoningTokens: usage.reasoningTokens,
    cachedTokens: usage.cachedTokens,
  };
}

function toTurnUsage(usage: ChatUsage): TurnUsage {
  return {
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    reasoningTokens: usage.reasoningTokens,
    cachedTokens: usage.cachedTokens,
    costUsd: usage.costUsd,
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
