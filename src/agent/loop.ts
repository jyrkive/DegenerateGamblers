import { BridgeError } from "../bridge-client/index.js";
import { isRecorded, trackedDecisionChoices } from "../choices/choices.js";
import { countPick, type ChoiceHistory } from "../choices/history.js";
import { completeGuarded, type DiscardedReply } from "../chat/repetition.js";
import { estimatePromptTokens } from "../chat/tokens.js";
import type { ChatDelta, ChatMessage, ChatModel, ChatRequest, ChatResult, ChatUsage, ToolCall, ToolSpec } from "../chat/types.js";
import type { ChoicePick } from "../logs/store.js";
import { activeConditions, conditionsHold, isAlwaysMemory } from "../memory/conditions.js";
import { parseMemoryOps } from "../memory/ops.js";
import type { MemoryStore } from "../memory/store.js";
import type { Memory, MemoryEntry, MemoryOpLog, MemoryOpOutcome, MemoryRef } from "../memory/types.js";
import type { EnvEntry, EnvStore } from "../repl/env-store.js";
import type { MoveRecord } from "../repl/history.js";
import type { OutputEntry } from "../repl/output.js";
import type { KillReason } from "../repl/sandbox.js";
import {
  type ActRecord as ScriptAct,
  type CurrentState,
  type EnvChanges,
  type HostActResult,
  type MemoryOp as ReplMemoryOp,
  type ReplHost,
  type ReplLimits,
  ReplSession,
  type RunEnd,
  type ScriptOutcome,
} from "../repl/session.js";
import type { ActResult, CardView, Decision, GameLogEvent, LogEntry, Observation, Phase, RunState } from "../protocol/index.js";
import {
  noopViewerSink,
  toolCallCharsField,
  type ActLogEntry,
  type ReplyUsage,
  type ViewerEventBody,
  type ViewerSink,
} from "../viewer/events.js";
import type { AgentConfig } from "./config.js";
import { CardStatsTracker } from "./card-stats.js";
import { functionsUsed, type StoredFunction } from "./script-functions.js";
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
  type SleeveDecision,
} from "./direction.js";
import type { EndedOutcome, RunOutcome, TurnKind } from "./outcome.js";
import {
  autoLoadedSection,
  CALL_RUN_CODE,
  directionSection,
  finalAction,
  finalPromptText,
  finalReAsk,
  joinSections,
  memoryIndexSection,
  NEW_RUN,
  notRunText,
  ONLY_RUN_CODE,
  renderLogEntry,
  resetMessage,
  setupSection,
  speakNudge,
  SUMMARY_NUDGE,
  summaryRequestText,
} from "./prompt.js";
import { actLogEntries, codeFinishedEvent } from "./script-view.js";
import { chooseDeck, chooseDifficulty, chooseWeightedDeck, type SetupChoice } from "./setup.js";
import { advantageBuyable, PLAY_HAND_PREFIX, RoundStatsTracker } from "./stats.js";
import { RUN_CODE, runCodeTool } from "./tool.js";
import type { Continuation, SplitRecord } from "./split.js";
import { MAX_EMOTION_IDS } from "../voice/emotions.js";
import type { SpeechChunk } from "../voice/qwen.js";
import { stripSpeechTags } from "../voice/tags.js";

// Waits after a timed-out act or wait before the run gives up on the bridge.
export const STALL_RETRIES = 3;
export const STALL_WAIT_MS = 60_000;
// Most starting-screen actions the harness takes in a row without a model decision in between.
export const MAX_SETUP_ACTIONS_IN_A_ROW = 6;
// Silent decisions (since Max last spoke) at which the harness nudges Max to speak: this many before the run's first
// line, then at every multiple of SPEAK_NUDGE_INTERVAL. A nudge does not restart the count, so an ignored first nudge
// is followed by the next at the next multiple, not a full interval later.
export const FIRST_SPEAK_NUDGE_DECISIONS = 10;
export const SPEAK_NUDGE_INTERVAL = 25;

export type { RunOutcome, TurnKind } from "./outcome.js";

// The bridge calls the loop makes. BridgeClient satisfies it structurally.
export interface AgentBridge {
  wait(timeoutMs?: number): Promise<Observation>;
  act(actionId: string, timeoutMs?: number): Promise<ActResult>;
  observe(debug?: boolean): Promise<Observation>;
}

type RefusalCode = "illegal_action" | "action_rejected";

// What a turn's act did. Acts made by a script are recorded on the script, so a model turn's act is only ever not attempted.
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

// One run_code call of a reply: its code, how its script ended ("not_run" when the call was refused before it ran), what it
// printed and what it did. The output is the tool result the model got.
export interface ScriptRecord {
  callId: string;
  code: string;
  outcome: ScriptOutcome | "not_run";
  output: string;
  entries: OutputEntry[];
  acts: ScriptAct[];
  memoryOps: MemoryOpLog[];
  cpuMs: number;
  wallMs: number;
  hostMs: number;
  killReason: KillReason | null;
  env: EnvChanges;
}

// One line of turns.jsonl: one model request, including re-asks (attempt > 1). `appended` is the user messages that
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
  // The run_code calls of the reply, in call order, with what each did; absent when the reply made none.
  scripts?: ScriptRecord[];
  // Old runs only: the text each tool call got, one per call, as the loop stored it before the REPL player. The loop no
  // longer writes it; replay reads it from the old runs.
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
  // The memory ops of the turn. Memory ops run inside scripts, so they are on the scripts; this list stays empty.
  memoryOps: MemoryOpLog[];
  // The memories auto-loaded before the request, by path. Set on the request's first attempt only.
  memoryLoaded: string[];
  // Set on a reply the repetition guard threw away (architecture.md section 5.11), with the stream that repeated itself. Such
  // a turn counts for its cost only: its text is never replayed or sent back to the model.
  repetition?: { stream: DiscardedReply["stream"] };
}

// Where the loop writes its artifacts. RunArtifacts satisfies it.
export interface RunRecorder {
  appendTurn(record: TurnRecord): Promise<void>;
  // One entry of the run's records, kind taken from its kind field (e.g. a round's statistics, section 5.16).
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

// Max's voice side of a run: streams the line's voice packets while writing its WAV for replay. A throw is
// reported by the loop as a notice and the line is shown without (further) audio.
export interface AgentSpeechStream {
  // The line's number and its WAV's viewer path, known before the first packet so the speech event can
  // carry them from the first packet on.
  name: number;
  audioPath: string;
  // The line's voice packets (int16 LE PCM) as they are generated.
  chunks: AsyncIterable<SpeechChunk>;
}

export interface AgentSpeech {
  stream(text: string, emotion: string): AgentSpeechStream;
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
  // Null when memory is off: no index, no auto-load, and the memory host call throws.
  memory: AgentMemory | null;
  // How often each offered choice was taken in past runs. Null when the choice history is off.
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
  // The texts of the direction agent's prompt files (architecture.md section 5.16). Required when config.direction.enabled
  // is set; null otherwise.
  directionPrompts: DirectionPrompts | null;
  // The REPL's environment store and its sandbox limits (config.repl). The caller opens the store and closes it.
  repl: { store: EnvStore; limits: ReplLimits };
  // The split run this run continues (agent --continue). Null or absent for a new game.
  continuation?: Continuation | null;
  // Max's speech: generates the voice of each speak line. Null or absent means no audio (the line is still shown).
  speech?: AgentSpeech | null;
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

// The result of running a reply's calls: the records of its run_code calls, and how many of them ran.
interface CallsRun {
  records: ScriptRecord[];
  ran: number;
}

// The kinds of turn that run scripts: a play turn, a summary, or the final turn.
type CallMode = "play" | "summary" | "final";

// The direction agent's state for one run (architecture.md section 5.16). The trigger marks the prompt-token thresholds
// crossed in the current history segment, the card tracker builds the card effect rates from the observations and acts, and
// deps is what the director's and the memory auditor's conversations run with. gameLog holds the accepted moves since the last
// direction given, for the memory auditor (trimmed from the front to the auditLogChars limit as it grows), and gameLogDropped
// how many moves that trimming has dropped since. decisions holds the accepted decisions of the player outside encounters
// since the last direction given, oldest first. sleeveDecisions holds the acts in encounters, since the last direction given,
// when the player could play at least two sleeve cards or the act is a sleeve play. startDeck is the run's deck when the
// decisions log starts. Null until a run deck is seen. reasoning keeps the player's text of each accepted act, by seq, for
// the director's read_reasoning tool (the acts of one script share one entry).
interface DirectionState {
  trigger: DirectionTrigger;
  cards: CardStatsTracker;
  deps: DirectionDeps;
  gameLog: LoggedMove[];
  gameLogDropped: number;
  decisions: PastDecision[];
  sleeveDecisions: SleeveDecision[];
  startDeck: CardView[] | null;
  reasoning: Map<number, PlayerReasoning>;
}

const NOT_ATTEMPTED: ActRecord = { result: "not_attempted" };
const INTERRUPTED: Stop = { outcome: "interrupted", message: "interrupted" };
const EMPTY_ANSWER = "the answer was empty.";
const NO_OUTPUT = "the script printed nothing.";
// The floor every run starts on (deck selection, the intro events, the first lucky charm pick). It is not a floor entered.
const FOYER_FLOOR = "foyer";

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
const DECISION_RESULT_EVENTS: ReadonlySet<GameLogEvent> = new Set<GameLogEvent>(["deck", "chips", "hp", "advantage"]);

// State of one run and the play loop. The model is never shown an observation: it reads the state through a script, and the
// history is one growing chat of the scripts it ran. It is replaced only by a summary.
class AgentRun {
  private readonly deps: AgentLoopDeps;
  private readonly startedAt = Date.now();
  private readonly systemMessage: ChatMessage;
  private readonly viewer: ViewerSink;
  private readonly tools: readonly ToolSpec[] = [runCodeTool()];
  // The round statistics of the run (section 5.16), kept in every run. They are stored as the run's records.
  private readonly stats: RoundStatsTracker;
  private readonly direction: DirectionState | null;
  // The memory index the system prompt shows. A summary message repeats the index only when it has changed since.
  private readonly indexAtStart: string | null;
  // The choices the run has made, kept so they can be stored when the run ends.
  private readonly picks: ChoicePick[] = [];
  // The directions given so far, oldest first, as the player got them. A summary reset repeats the latest one.
  private readonly directions: string[] = [];
  // The director's own texts, oldest first: what the director is shown as its earlier directions.
  private readonly directorTexts: string[] = [];
  // The memory paths loaded in the current history: auto-loaded, saved, or loaded by a script. Cleared at a summary reset.
  private readonly memoryLoaded = new Set<string>();
  // The accepted acts of the run, oldest first, as the REPL's state shows them.
  private readonly moves: MoveRecord[] = [];
  private session: ReplSession | null = null;
  private history: ChatMessage[];
  // The sections the next request's user message is made of, joined into one message. The first request opens with NEW_RUN.
  private queued: string[] = [NEW_RUN];
  // Which kind of turn is running: a play turn, a summary, or the final turn. Actions are blocked in a summary.
  private mode: "play" | "summary" | "final" = "play";
  // Set when the final turn's action is performed. The final turn ends then.
  private finalDone = false;
  private stop: Stop | null = null;
  // The settled observation the run is on, and the REPL state built from it.
  private observation: Observation | null = null;
  private state: CurrentState | null = null;
  // The seq whose choices were last counted as offered, so a screen is counted once.
  private countedSeq = -1;
  // Set once a reply reports prompt tokens at or above summarizeAtTokens. The summary runs before the next move.
  private summarizeDue = false;
  // Set once a reply reports prompt tokens at or above summarizeAtTokens in a split run. The next room pick is the save point.
  private splitDue = false;
  // Set at the save point: a room pick was accepted while splitDue. The run stops at its next turn (splitRun).
  private splitReady = false;
  // The split run this run continues, until its first decision has its history. The harness presses continue on the title
  // for it, once (continuePressed).
  private continuation: Continuation | null;
  private continuePressed = false;
  // Set once a direction threshold is crossed. The direction is asked at the next move, unless a summary runs first.
  private directionDue = false;
  // The seq of the last round before the last direction given (0 for none): the statistics report counts from it.
  private directionSince = 0;
  // The text of the latest summary, which the director is shown. Null before the first summary.
  private latestSummary: string | null = null;
  // The output of the last script of play, which the summary reset repeats. Null when the last script was a summary's.
  private lastScriptOutput: string | null = null;
  // The memory ops of the script being run, in order.
  private scriptMemoryOps: MemoryOpLog[] = [];
  // Scripts in a row that act nothing, and replies in a row that were not valid.
  private idleScripts = 0;
  private invalidReplies = 0;
  private decisions = 0;
  // Accepted decisions since Max last spoke. Only a spoken line restarts it; a delivered nudge does not. The next
  // nudge checkpoint is at FIRST_SPEAK_NUDGE_DECISIONS, and after a line (or a nudge) at the next multiple of
  // SPEAK_NUDGE_INTERVAL past the count.
  private decisionsSinceSpeak = 0;
  private nextSpeakNudgeAt = FIRST_SPEAK_NUDGE_DECISIONS;
  private reAsks = 0;
  private rejections = 0;
  private consecutiveRejections = 0;
  private requests = 0;
  private summaries = 0;
  private readonly tokens: RunTokens = { prompt: 0, completion: 0, reasoning: 0, cached: 0 };
  private costUsd = 0;
  private costWarned = false;
  // The floors the run has entered, not counting the Foyer (the stopAfterFloors limit, architecture.md section 5.1), and the
  // last non-empty run.floor other than the Foyer they were counted from.
  private floorsEntered = 0;
  private lastFloor = "";
  // With startingDeck mode harness or weighted: the next starting-screen action is the deck, or the difficulty after it.
  private setupStage: "deck" | "difficulty" = "deck";
  // Starting-screen actions taken since the last model decision. Capped at MAX_SETUP_ACTIONS_IN_A_ROW.
  private setupActions = 0;
  // The labels of the setup actions the model has not been shown yet. The first request after setup opens with them.
  private pendingSetup: string[] = [];
  // The reply that asked for the script being run, so the director's reasoning can be read from it.
  private pendingReply: ChatResult | null = null;

  constructor(deps: AgentLoopDeps) {
    this.deps = deps;
    this.viewer = deps.viewer ?? noopViewerSink;
    this.systemMessage = { role: "system", content: deps.systemPrompt };
    this.history = [this.systemMessage];
    this.continuation = deps.continuation ?? null;
    this.indexAtStart = deps.memory === null ? null : memoryIndexSection(deps.memory.store.list(), deps.memory.store.links());
    this.stats = new RoundStatsTracker({ persist: (record) => deps.artifacts.appendRecord(record) });
    this.direction = this.directionState(deps);
  }

  // The direction agent's state, or null when it is off. The card statistics start empty: a run's directions are not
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
      sleeveDecisions: [],
      startDeck: null,
      reasoning: new Map(),
    };
  }

  // Sets the start of the decisions log to the run's deck, when no start is set yet and the observation has a deck.
  private captureStartDeck(observation: Observation): void {
    const direction = this.direction;
    const deck = observation.run?.deck ?? [];
    if (direction !== null && direction.startDeck === null && deck.length > 0) {
      direction.startDeck = [...deck];
    }
  }

  async run(): Promise<RunSummary> {
    const session = new ReplSession(this.replHost(), this.deps.repl.limits, {
      store: this.deps.repl.store,
      runId: this.deps.runId ?? "",
    });
    this.session = session;
    try {
      const stop = await this.play();
      this.flushPicks();
      return this.summarize(stop);
    } finally {
      this.session = null;
      await session.dispose();
    }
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

  // The REPL's host: the state, the blocks, the run's end, the acts, a fresh observation, a sleep and the memory ops.
  private replHost(): ReplHost {
    return {
      current: () => this.currentState(),
      blocked: () => this.blockedReason(),
      runEnd: () => this.runEnd(),
      act: (actionId) => this.performAct(actionId),
      observe: () => this.deps.bridge.observe(),
      sleep: (ms) => sleepFor(ms),
      speak: (text, emotion) => this.speakHost(text, emotion),
      memory: (op, args) => this.memoryHost(op, args),
    };
  }

  // Max speaks a line: validates the emotion and text, streams the voice, and emits the speech event at
  // the first packet, then one speech_chunk event per packet as it lands, plus a final empty
  // speech_chunk when the stream ends. Packets go out at once (never held back one packet): generation
  // runs slower than realtime, so a held packet would leave the page silent past its no-packet fallback
  // and make it play the still-growing WAV instead. The page buffers the packets and starts the alert
  // and playback only when generation is near-certain to stay ahead.
  // A failure before the first packet still shows the line without audio;
  // one mid-stream is a notice and the packets already sent play out.
  private async speakHost(text: string, emotion: string): Promise<void> {
    if (!MAX_EMOTION_IDS.has(emotion)) {
      throw new RangeError(`unknown emotion "${emotion}"; use one from the Max emotions list`);
    }
    if (text.trim() === "") {
      throw new RangeError("speak needs a line of text");
    }
    const shown = stripSpeechTags(text);
    if (shown === "") {
      throw new RangeError("the line has no words outside its speech tags");
    }
    // The line will be shown (with or without audio), so it counts as spoken and restarts the nudge count. The first
    // checkpoint after a line is a full interval out, not the opening FIRST_SPEAK_NUDGE_DECISIONS.
    this.decisionsSinceSpeak = 0;
    this.nextSpeakNudgeAt = SPEAK_NUDGE_INTERVAL;
    const seq = this.settledObservation().seq;
    if (this.deps.speech === undefined || this.deps.speech === null) {
      this.emit({ type: "speech", seq, emotion, text: shown, name: 0, audio: null });
      return;
    }
    const stream = this.deps.speech.stream(shown, emotion);
    let shownAlert = false;
    let lastSampleRate: number | null = null;
    // The stream's end, marked on an empty packet: the page starts playback on it at the latest, when
    // generation is certainly finished and cannot stall playback.
    const emitFinal = (): void => {
      if (lastSampleRate !== null) {
        this.emit({ type: "speech_chunk", name: stream.name, pcm: "", sampleRate: lastSampleRate, final: true });
      }
    };
    try {
      for await (const chunk of stream.chunks) {
        if (!shownAlert) {
          this.emit({ type: "speech", seq, emotion, text: shown, name: stream.name, stream: true, audio: stream.audioPath });
          shownAlert = true;
        }
        this.emit({
          type: "speech_chunk",
          name: stream.name,
          pcm: chunk.pcm.toString("base64"),
          sampleRate: chunk.sampleRate,
          final: false,
        });
        lastSampleRate = chunk.sampleRate;
      }
      emitFinal();
    } catch (error: unknown) {
      emitFinal();
      this.notice(`speech: voice generation failed (${describe(error)}); showing the line without audio`, seq);
    }
    if (!shownAlert) {
      this.emit({ type: "speech", seq, emotion, text: shown, name: stream.name, audio: null });
    }
  }

  private replSession(): ReplSession {
    if (this.session === null) {
      throw new Error("the REPL session is not open");
    }
    return this.session;
  }

  private settledObservation(): Observation {
    if (this.observation === null) {
      throw new Error("the run has no settled observation yet");
    }
    return this.observation;
  }

  private currentState(): CurrentState {
    if (this.state === null) {
      throw new Error("the run has no state yet");
    }
    return this.state;
  }

  // Makes an observation the run's state: the round statistics read it, its offers are counted once, and the REPL's
  // state is rebuilt from it.
  private setObservation(observation: Observation): void {
    const previousSeq = this.observation?.seq ?? null;
    this.observation = observation;
    if (observation.seq !== previousSeq) {
      this.emit({ type: "observation", seq: observation.seq, observation });
    }
    this.stats.observe(observation);
    this.captureStartDeck(observation);
    if (observation.seq !== this.countedSeq) {
      this.countedSeq = observation.seq;
      if (observation.decision !== null) {
        this.countOffered(observation.decision, observation.run?.floor);
      }
    }
    this.state = {
      seq: observation.seq,
      observation,
      moves: [...this.moves],
      rounds: [...this.stats.rounds],
      timesTaken: this.timesTakenMap(),
    };
  }

  // How often each offered choice was taken, by `kind:id`, for the offers of the REPL's state (null when the choice history
  // is off).
  private timesTakenMap(): ReadonlyMap<string, number> | null {
    const history = this.deps.choices;
    if (history === null) {
      return null;
    }
    const taken = new Map<string, number>();
    for (const byName of history.stats.values()) {
      for (const stat of byName.values()) {
        if (stat.id !== "") {
          taken.set(`${stat.kind}:${stat.id}`, stat.taken);
        }
      }
    }
    return taken;
  }

  // The next settled observation, from the one given (an act's, say) when that is settled already, else from a wait. It
  // becomes the run's state. A timed-out wait is retried first (recoverStall).
  private async settleFrom(first: Observation | null): Promise<Step<Observation>> {
    let observation: Observation | null = first;
    for (;;) {
      if (observation !== null && isSettled(observation)) {
        this.setObservation(observation);
        return { ok: true, value: observation };
      }
      const next = await this.awaitSettled();
      if (!next.ok) {
        return next;
      }
      observation = next.value;
    }
  }

  private async play(): Promise<Stop> {
    const first = await this.settleFrom(null);
    if (!first.ok) {
      return first.stop;
    }
    for (;;) {
      if (this.stop !== null) {
        return this.stop;
      }
      const observation = this.settledObservation();
      const ended = endedOutcome(observation.phase);
      if (ended !== null) {
        return this.endRun(ended);
      }
      if (this.splitReady) {
        return this.splitRun(observation);
      }
      const limit = await this.stateStop(observation);
      if (limit !== null) {
        return limit;
      }
      const decision = observation.decision;
      if (decision === null) {
        return this.dumpAndStop("the settled observation has no decision", observation);
      }
      if (observation.phase === "title" && this.deps.config.split.enabled) {
        const title = await this.titleTurn(observation, decision);
        if (!title.ok) {
          return title.stop;
        }
        if (title.value) {
          continue;
        }
      }
      if (observation.phase === "deck_selection" && this.deps.config.startingDeck.mode !== "model") {
        const setup = await this.chooseSetup(observation, decision);
        if (!setup.ok) {
          return setup.stop;
        }
        continue;
      }
      this.setupActions = 0;
      const setupText = this.takePendingSetup();
      let loaded: string[];
      const continuation = this.continuation;
      if (continuation !== null) {
        loaded = this.resumeHistory(continuation, observation, setupText);
      } else if (this.summarizeDue) {
        const summary = await this.summarizeHistory(observation);
        if (!summary.ok) {
          return summary.stop;
        }
        loaded = this.resetHistory(summary.value, observation, setupText, null);
      } else {
        if (setupText !== null) {
          this.queued.push(setupText);
        }
        if (this.directionDue) {
          const section = await this.directionFor(observation);
          if (section !== null) {
            this.queued.push(section);
          }
        }
        const recalled = this.recall(observation);
        if (recalled.text !== null) {
          this.queued.push(recalled.text);
        }
        loaded = recalled.paths;
      }
      const nudge = this.takeSpeakNudge();
      if (nudge !== null) {
        this.queued.push(nudge);
      }
      const turn = await this.playTurn(observation, loaded);
      if (!turn.ok) {
        return turn.stop;
      }
    }
  }

  // The stops that end the run before a decision is asked: an unknown phase, the floor limit, the decision limit, and a
  // settled decision that offers nothing.
  private async stateStop(observation: Observation): Promise<Stop | null> {
    if (observation.phase === "unknown") {
      return this.dumpAndStop("the bridge reported phase unknown", observation);
    }
    const floor = this.floorLimitStop(observation);
    if (floor !== null) {
      return floor;
    }
    if (this.decisionLimitReached()) {
      return { outcome: "max_decisions", message: `reached ${String(this.decisions)} accepted actions` };
    }
    if (observation.decision !== null && observation.decision.actions.length === 0) {
      return this.dumpAndStop("the settled decision offers no actions", observation);
    }
    return null;
  }

  // The stopAfterFloors limit (architecture.md section 5.1). Each change of the non-empty run.floor is a floor entered,
  // the Tavern being the first: the Foyer is not counted, as every run starts on it. The run stops once it has entered
  // the limit and is at land_card_choice (the next floor is picked there), or once it has entered more floors than the
  // limit (a floor entered without a land_card_choice, such as the Secret Passage).
  private floorLimitStop(observation: Observation): Stop | null {
    const floor = observation.run?.floor ?? "";
    if (floor !== "" && floor !== FOYER_FLOOR && floor !== this.lastFloor) {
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

  // One play turn: the queued sections open the request as one user message, and the reply's scripts run. A reply is valid
  // when a run_code script ran in it. A reply that called no tool is asked for run_code again. A reply whose calls ran no
  // script is answered by its tool messages alone, and counts as invalid.
  private async playTurn(observation: Observation, loaded: string[]): Promise<Step<void>> {
    const appended: ChatMessage[] = this.queued.length === 0 ? [] : [userMessage(joinSections(this.queued))];
    this.queued = [];
    this.history.push(...appended);
    const asked = await this.request("script", observation, appended, loaded);
    if (!asked.ok) {
      return asked;
    }
    const reply = asked.value;
    this.history.push(assistantMessage(reply.result, this.deps.config.includeReasoningInHistory));
    const { records, ran } = await this.runCalls(reply.result.toolCalls, "play", reply.result);
    if (ran === 0) {
      return this.invalidReply(reply, records);
    }
    this.invalidReplies = 0;
    await this.deps.artifacts.appendTurn(answeredTurn(reply, null, null, NOT_ATTEMPTED, records));
    return { ok: true, value: undefined };
  }

  // A reply that ran no script is invalid. It is recorded with its reason, and past maxInvalidRetries invalid replies in a
  // row the run stops. A reply with no call is asked for run_code again (CALL_RUN_CODE); the others go on from the tool
  // messages that answered their calls.
  private async invalidReply(reply: Reply, records: readonly ScriptRecord[]): Promise<Step<void>> {
    const noCall = reply.result.toolCalls.length === 0;
    const error = noCall ? "the reply did not call run_code." : "no run_code script ran in the reply.";
    this.emit({ type: "answer", seq: reply.base.seq, actionId: null, label: null, invalid: error });
    await this.deps.artifacts.appendTurn(answeredTurn(reply, null, error, NOT_ATTEMPTED, records));
    this.invalidReplies += 1;
    if (this.invalidReplies > this.deps.config.maxInvalidRetries) {
      return {
        ok: false,
        stop: { outcome: "agent_error", message: `no valid reply after ${String(this.invalidReplies)} invalid replies: ${error}` },
      };
    }
    this.reAsks += 1;
    this.notice(`invalid reply for decision #${String(reply.base.seq)}: ${error}`, reply.base.seq);
    if (noCall) {
      this.queued.push(CALL_RUN_CODE);
    }
    return { ok: true, value: undefined };
  }

  // Runs the calls of a reply in order and answers every call: a call that is not run_code gets the only-tool reason, a
  // run_code call that is not run gets its reason, and each run gets its output. Returns the records of the run_code calls
  // and how many of them ran.
  private async runCalls(calls: readonly ToolCall[], mode: CallMode, result: ChatResult): Promise<CallsRun> {
    const records: ScriptRecord[] = [];
    let runs = 0;
    let ran = 0;
    for (const call of calls) {
      if (call.name !== RUN_CODE) {
        this.history.push(toolResultMessage(call, notRunText(ONLY_RUN_CODE)));
        continue;
      }
      runs += 1;
      const code = codeOf(call);
      if (code === null) {
        const text = notRunText("code must be a string");
        this.history.push(toolResultMessage(call, text));
        records.push(this.notRun(call.id, "", text));
        continue;
      }
      const reason = this.notRunReason(code, runs);
      if (reason !== null) {
        const text = notRunText(reason);
        this.history.push(toolResultMessage(call, text));
        records.push(this.notRun(call.id, code, text));
        continue;
      }
      ran += 1;
      const record = await this.runScript(call, code, mode, result);
      records.push(record);
      this.history.push(toolResultMessage(call, record.output === "" ? NO_OUTPUT : record.output));
    }
    return { records, ran };
  }

  // A run_code call that did not run: its record, and the code_started and code_finished events the viewer shows it with.
  private notRun(callId: string, code: string, text: string): ScriptRecord {
    const record = notRunRecord(callId, code, text);
    const seq = this.settledObservation().seq;
    this.emit({ type: "code_started", seq, callId, code });
    this.emit(codeFinishedEvent(seq, callId, record));
    return record;
  }

  // Why a run_code call is not run, or null when it runs: too many calls in the reply, code too long, or the run has ended.
  private notRunReason(code: string, runs: number): string | null {
    const limits = this.deps.config.repl;
    if (runs > limits.maxScriptsPerReply) {
      return `at most ${String(limits.maxScriptsPerReply)} scripts per reply`;
    }
    if (code.length > limits.maxCodeChars) {
      return `code is longer than ${String(limits.maxCodeChars)} characters`;
    }
    if (this.runEnd() !== null) {
      return "the run has ended";
    }
    return null;
  }

  // One script, run through the session. Its reasoning is kept for the director. A play script's output is the last script
  // output. A play or summary script that acts nothing counts toward maxIdleScripts; a final script counts nothing. The
  // script's code and its end are emitted around it, at the seq the script starts from.
  private async runScript(call: ToolCall, code: string, mode: CallMode, result: ChatResult): Promise<ScriptRecord> {
    this.scriptMemoryOps = [];
    this.pendingReply = result;
    const seq = this.settledObservation().seq;
    this.emit({ type: "code_started", seq, callId: call.id, code });
    const stored = this.direction === null ? [] : this.storedEntries(seq);
    const outcome = await this.replSession().runScript(code);
    this.pendingReply = null;
    this.emit(codeFinishedEvent(seq, call.id, outcome));
    if (this.direction !== null) {
      const accepted = outcome.acts.filter((act) => act.accepted).map((act) => act.seq);
      const functions = accepted.length === 0 ? [] : this.scriptFunctions(seq, code, stored);
      this.recordReasoning(accepted, result, code, functions);
    }
    if (mode === "play") {
      this.lastScriptOutput = outcome.output;
    }
    if (mode !== "final") {
      this.noteIdle(outcome.acts);
    }
    return {
      callId: call.id,
      code,
      outcome: outcome.outcome,
      output: outcome.output,
      entries: [...outcome.entries],
      acts: [...outcome.acts],
      memoryOps: [...this.scriptMemoryOps],
      cpuMs: outcome.cpuMs,
      wallMs: outcome.wallMs,
      hostMs: outcome.hostMs,
      killReason: outcome.killReason,
      env: outcome.env,
    };
  }

  // Counts a script that acted nothing toward maxIdleScripts; one that acted resets the count. Past the limit the run stops.
  private noteIdle(acts: readonly ScriptAct[]): void {
    if (acts.some((act) => act.accepted)) {
      this.idleScripts = 0;
      return;
    }
    this.idleScripts += 1;
    const limit = this.deps.config.repl.maxIdleScripts;
    if (this.idleScripts >= limit && this.stop === null) {
      this.stop = { outcome: "repl_idle", message: `${String(limit)} scripts in a row made no action` };
    }
  }

  // The end of a won or lost run: the final turn, if it is on and the budget is not spent. A failure there is noted in the
  // summary message; the outcome stays won or lost.
  private async endRun(outcome: EndedOutcome): Promise<Stop> {
    const message = outcome === "won" ? "the run was won" : "the run was lost";
    const prompt = this.deps.finalTurnPrompt;
    if (prompt === null || this.overBudget()) {
      return { outcome, message };
    }
    const finished = await this.finalTurn(this.settledObservation(), outcome, prompt);
    if (finished.ok) {
      return { outcome, message };
    }
    this.notice(`final turn failed: ${finished.stop.message}`);
    return { outcome, message: `${message}; the final turn failed: ${finished.stop.message}` };
  }

  // The final turn, on the terminal observation: the final action is the only one offered, and the final prompt is its
  // message. A summary runs first when one is due, and the final prompt then ends the reset message. The scripts run, and
  // the turn ends when the final action is performed. Otherwise the final action is asked for again, up to maxInvalidRetries
  // times.
  private async finalTurn(observation: Observation, outcome: EndedOutcome, template: string): Promise<Step<void>> {
    const action = finalAction(outcome);
    const prompt = finalPromptText(template, outcome);
    let appended: ChatMessage[] = [userMessage(prompt)];
    if (this.summarizeDue) {
      const summary = await this.summarizeHistory(observation);
      if (!summary.ok) {
        return { ok: false, stop: summary.stop };
      }
      this.resetHistory(summary.value, observation, this.takePendingSetup(), prompt);
      appended = [];
    }
    this.setObservation(finalObservationOf(observation, outcome, template));
    this.mode = "final";
    try {
      let invalid = 0;
      for (;;) {
        this.history.push(...appended);
        const asked = await this.request("final", observation, appended, []);
        if (!asked.ok) {
          return asked;
        }
        const reply = asked.value;
        this.history.push(assistantMessage(reply.result, this.deps.config.includeReasoningInHistory));
        const { records } = await this.runCalls(reply.result.toolCalls, "final", reply.result);
        if (this.finalDone) {
          await this.deps.artifacts.appendTurn(answeredTurn(reply, action.id, null, NOT_ATTEMPTED, records));
          return { ok: true, value: undefined };
        }
        const error = `the reply did not end with ${action.id}().`;
        await this.deps.artifacts.appendTurn(answeredTurn(reply, null, error, NOT_ATTEMPTED, records));
        invalid += 1;
        if (invalid > this.deps.config.maxInvalidRetries) {
          return {
            ok: false,
            stop: { outcome: "agent_error", message: `no final action after ${String(invalid)} invalid replies: ${error}` },
          };
        }
        this.reAsks += 1;
        this.notice(`re-asking the final turn: ${error}`, observation.seq);
        appended = [userMessage(finalReAsk(action.id))];
      }
    } finally {
      this.mode = "play";
    }
  }

  // Asks for a plain-text summary of the history. Scripts may run in it: memory ops work, acts are blocked, and a script that
  // acts nothing counts toward maxIdleScripts. Only the text of a reply with no calls is the summary: a reply that calls a
  // tool runs its calls, then is asked for the text again, whatever text it carried (it is usually a preamble saying what
  // the calls are about to do, e.g. Mistral's "I'm saving … first. Then I'll hand off …", and the summary proper is meant
  // for the next reply). That re-ask is not an invalid reply. The run stops when a script in the summary stops it.
  private async summarizeHistory(observation: Observation): Promise<Step<string>> {
    const { config } = this.deps;
    const memoryOn = this.deps.memory !== null;
    let appended: ChatMessage[] = [
      userMessage(summaryRequestText(this.deps.summaryPrompt, memoryOn ? this.deps.summaryMemoryPrompt : null)),
    ];
    this.mode = "summary";
    try {
      for (;;) {
        this.history.push(...appended);
        const asked = await this.request("summary", observation, appended, []);
        if (!asked.ok) {
          return asked;
        }
        const reply = asked.value;
        this.history.push(assistantMessage(reply.result, config.includeReasoningInHistory));
        const { records } = await this.runCalls(reply.result.toolCalls, "summary", reply.result);
        const text = (reply.result.content ?? "").trim();
        await this.deps.artifacts.appendTurn(answeredTurn(reply, null, null, NOT_ATTEMPTED, records));
        if (this.stop !== null) {
          return { ok: false, stop: this.stop };
        }
        if (text !== "" && reply.result.toolCalls.length === 0) {
          this.summaries += 1;
          this.emit({ type: "summary", index: this.summaries, text });
          return { ok: true, value: text };
        }
        this.reAsks += 1;
        this.notice(
          `the summary reply was not plain text alone: asking for it as plain text with no tool call`,
          observation.seq,
        );
        appended = [userMessage(SUMMARY_NUDGE)];
      }
    } finally {
      this.mode = "play";
    }
  }

  // The split at the save point (split.ts): the history is summarized, and the handoff record goes to the run's records. The
  // run then stops with the split outcome; a later invocation continues the saved game from that record.
  private async splitRun(observation: Observation): Promise<Stop> {
    const summary = await this.summarizeHistory(observation);
    if (!summary.ok) {
      return summary.stop;
    }
    const record: SplitRecord = {
      kind: "split",
      summary: summary.value,
      direction: this.directions.at(-1) ?? null,
      lastScriptOutput: this.lastScriptOutput,
      summaries: this.summaries,
    };
    await this.deps.artifacts.appendRecord(record);
    this.notice(`split after decision #${String(observation.seq)}: the run stops here; agent --continue carries it on`, observation.seq);
    return { outcome: "split", message: `split after ${String(this.decisions)} accepted actions; continue with agent --continue` };
  }

  // The title of a split run. A continuation presses continue, once, so the saved game loads; a new game leaves its new_game
  // to the model. A save the title offers is never overwritten by a new game, and a continuation with no save to load is a
  // mismatch. Returns true when the harness pressed continue.
  private async titleTurn(observation: Observation, decision: Decision): Promise<Step<boolean>> {
    const offered = decision.actions.find((action) => action.id === "continue");
    const offers = decision.actions.map((action) => action.id).join(", ");
    const { continuation } = this;
    if (continuation === null) {
      if (offered !== undefined) {
        return saveMismatch(
          `the profile ${this.deps.config.profile} has a saved game to continue, and this run would start a new game over it; continue the split run with agent --continue`,
        );
      }
      return { ok: true, value: false };
    }
    if (this.continuePressed || offered === undefined) {
      return saveMismatch(
        `split run ${continuation.runId} has no saved game to continue: the title offers ${offers}`,
      );
    }
    this.continuePressed = true;
    const outcome = await this.act(offered.id);
    const settled = await this.harnessOutcome(
      observation,
      offered.id,
      offered.label,
      `continues split run ${continuation.runId}`,
      outcome,
    );
    if (!settled.ok) {
      return { ok: false, stop: settled.stop };
    }
    return { ok: true, value: true };
  }

  // The outcome of an act the harness made: the setup event and the log line when it was taken, then the settle after it. A
  // refusal, a timeout or a bridge failure is handled as on the deck screen.
  private async harnessOutcome(
    observation: Observation,
    actionId: string,
    label: string,
    reason: string,
    outcome: ActAttempt,
  ): Promise<Step<Observation>> {
    switch (outcome.kind) {
      case "ok":
        this.emit({ type: "setup", seq: observation.seq, actionId, label, reason });
        this.deps.log(`#${String(observation.seq)} ${observation.phase} -> ${actionId} (harness: ${reason})`);
        return this.settleFrom(outcome.observation);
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

  // The history of a continuation's first decision: the summary the split run stopped with, as a summary reset gives it. The
  // record's latest direction and last script output are the ones the reset repeats, and its summary count carries on.
  private resumeHistory(continuation: Continuation, observation: Observation, setup: string | null): string[] {
    const { record } = continuation;
    this.continuation = null;
    this.summaries = record.summaries;
    this.lastScriptOutput = record.lastScriptOutput;
    if (record.direction !== null) {
      this.directions.push(record.direction);
    }
    return this.resetHistory(record.summary, observation, setup, null, continuation.runId);
  }

  // The history after a summary: the single message that holds the summary, the last script output, the latest direction,
  // the index when it changed, the memories due now, the setup, and the final prompt (null outside the final turn). Returns
  // the paths of the memories auto-loaded for it. continuedFrom is the split run a continuation starts from, for the notice.
  private resetHistory(
    summary: string,
    observation: Observation,
    setup: string | null,
    finalPrompt: string | null,
    continuedFrom: string | null = null,
  ): string[] {
    this.memoryLoaded.clear();
    const recalled = this.recall(observation);
    const latest = this.directions.at(-1);
    const reset: ChatMessage = userMessage(
      joinSections([
        resetMessage(
          summary,
          this.lastScriptOutput,
          this.changedIndex(),
          recalled.text,
          latest === undefined ? null : directionSection(latest),
          setup,
        ),
        finalPrompt,
      ]),
    );
    this.history = [this.systemMessage, reset];
    this.queued = [];
    this.lastScriptOutput = null;
    this.summarizeDue = false;
    this.splitDue = false;
    this.directionDue = false;
    this.latestSummary = summary;
    this.direction?.trigger.resetSegment();
    const origin = continuedFrom === null ? `summary ${String(this.summaries)} written` : `continued from run ${continuedFrom}`;
    this.notice(`${origin}; the history was replaced before decision #${String(observation.seq)}`, observation.seq);
    return recalled.paths;
  }

  // One model request of the given kind, with the appended messages already in the history. An empty reply is sent again
  // unchanged, and counts as an invalid reply. A reply that ends the budget stops the run.
  private async request(kind: TurnKind, observation: Observation, appended: ChatMessage[], loaded: string[]): Promise<Step<Reply>> {
    const { config } = this.deps;
    for (let attempt = 1; ; attempt += 1) {
      if (this.isAborted()) {
        return { ok: false, stop: INTERRUPTED };
      }
      const messages = [...this.history];
      const request: ChatRequest = {
        model: config.model,
        messages,
        reasoningEffort: config.reasoningEffort,
        maxOutputTokens: kind === "summary" ? config.summaryMaxOutputTokens : config.maxOutputTokens,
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
      if (kind !== "summary") {
        const promptTokens = promptTokensOf(reply.result, messages);
        const split = config.split;
        if (promptTokens >= config.summarizeAtTokens) {
          if (split.enabled) {
            this.splitDue = true;
          } else {
            this.summarizeDue = true;
          }
        }
        // A split run that has no room pick in time summarizes in the run, so its history cannot outgrow the context.
        if (split.enabled && promptTokens >= config.summarizeAtTokens + split.graceTokens) {
          this.summarizeDue = true;
        }
        if (this.direction?.trigger.update(promptTokens) === true) {
          this.directionDue = true;
        }
      }
      if (this.overBudget()) {
        await this.deps.artifacts.appendTurn(answeredTurn(reply, null, null, NOT_ATTEMPTED));
        return { ok: false, stop: this.budgetStop() };
      }
      if (reply.result.toolCalls.length === 0 && isEmptyAnswer(reply.result.content)) {
        this.emit({ type: "answer", seq: observation.seq, actionId: null, label: null, invalid: EMPTY_ANSWER });
        await this.deps.artifacts.appendTurn(answeredTurn(reply, null, EMPTY_ANSWER, NOT_ATTEMPTED));
        this.invalidReplies += 1;
        if (this.invalidReplies > config.maxInvalidRetries) {
          return {
            ok: false,
            stop: { outcome: "agent_error", message: `no valid reply after ${String(this.invalidReplies)} invalid replies: ${EMPTY_ANSWER}` },
          };
        }
        this.reAsks += 1;
        this.notice(`resending the ${kind} request for decision #${String(observation.seq)}: ${EMPTY_ANSWER}`, observation.seq);
        continue;
      }
      return { ok: true, value: reply };
    }
  }

  // Records the act a script made: the round statistics and the card rates, the move, the decision for the director, and the
  // counts. A refused act changes nothing and counts toward maxConsecutiveRejections.
  private async performAct(actionId: string): Promise<HostActResult> {
    const before = this.settledObservation();
    const decision = before.decision;
    const label = decision?.actions.find((action) => action.id === actionId)?.label ?? actionId;
    if (this.mode === "final") {
      this.finalDone = true;
      this.emit({ type: "answer", seq: before.seq, actionId, label, invalid: null });
      return { accepted: true, label, log: [] };
    }
    const attempt = await this.act(actionId);
    switch (attempt.kind) {
      case "ok": {
        this.countTaken(actionId);
        await this.recordRound(before, actionId, attempt.result);
        if (decision !== null) {
          this.recordDecision(before, decision, actionId, attempt.result.log);
          this.recordSleeveDecision(before, decision, actionId, label);
        }
        this.moves.push({ seq: before.seq, phase: before.phase, actionId, label, log: attempt.result.log });
        this.logMove({ seq: before.seq, phase: before.phase, label, log: attempt.log });
        this.decisions += 1;
        this.decisionsSinceSpeak += 1;
        this.consecutiveRejections = 0;
        if (this.splitDue && before.phase === "room_choice" && actionId.startsWith("room:")) {
          // The game saves when a room is picked, so the room pick is where a split can resume from.
          this.splitReady = true;
        }
        this.emit({ type: "answer", seq: before.seq, actionId, label, invalid: null });
        this.emit({
          type: "act_result",
          seq: before.seq,
          accepted: true,
          refusal: null,
          text: null,
          lines: attempt.log,
          entries: attempt.entries,
        });
        this.deps.log(`#${String(before.seq)} ${before.phase} -> ${actionId} (decision ${String(this.decisions)}, cost ${formatUsd(this.costUsd)})`);
        const settled = await this.settleFrom(attempt.observation);
        if (!settled.ok) {
          this.stop = this.stop ?? settled.stop;
        } else {
          this.stopForLimits(settled.value);
        }
        return { accepted: true, label, log: attempt.result.log };
      }
      case "refused": {
        this.rejections += 1;
        this.consecutiveRejections += 1;
        this.emit({ type: "answer", seq: before.seq, actionId, label, invalid: null });
        this.emit({ type: "act_result", seq: before.seq, accepted: false, refusal: attempt.refusal, text: attempt.text, lines: [], entries: [] });
        this.deps.log(`#${String(before.seq)} ${actionId} refused (${String(this.consecutiveRejections)} in a row): ${attempt.refusal}: ${attempt.text}`);
        if (this.consecutiveRejections >= this.deps.config.maxConsecutiveRejections) {
          this.stop = this.stop ?? {
            outcome: "rejections",
            message: `${String(this.consecutiveRejections)} refused actions in a row; last: ${attempt.refusal}: ${attempt.text}`,
          };
        }
        const settled = await this.settleFrom(null);
        if (!settled.ok) {
          this.stop = this.stop ?? settled.stop;
        }
        return { accepted: false, code: attempt.refusal, text: attempt.text };
      }
      case "timeout": {
        const recovered = await this.recoverStall(attempt.error, `act ${actionId}`);
        if (recovered.ok) {
          const settled = await this.settleFrom(recovered.value);
          if (!settled.ok) {
            this.stop = this.stop ?? settled.stop;
          }
        } else {
          this.stop = this.stop ?? recovered.stop;
        }
        return { accepted: false, code: "timeout", text: "the action timed out; the game was waited on" };
      }
      case "failed": {
        const message = describe(attempt.error);
        this.stop = this.stop ?? { outcome: "bridge_error", message };
        return { accepted: false, code: "error", text: message };
      }
    }
  }

  // The speak nudge for the next play request, once the silent run since the last spoken line reaches the next
  // checkpoint, else null. The count is not restarted: the following checkpoint is the next multiple of
  // SPEAK_NUDGE_INTERVAL past it, so a run that never speaks is nudged at 10, 25, 50, 75... silent decisions. A
  // script that jumps past several checkpoints in one turn gets one nudge, at the count it reached.
  private takeSpeakNudge(): string | null {
    const silent = this.decisionsSinceSpeak;
    if (silent >= this.nextSpeakNudgeAt) {
      this.nextSpeakNudgeAt = (Math.floor(silent / SPEAK_NUDGE_INTERVAL) + 1) * SPEAK_NUDGE_INTERVAL;
      return speakNudge(silent);
    }
    return null;
  }

  private stopForLimits(observation: Observation): void {
    if (this.stop !== null) {
      return;
    }
    if (this.decisionLimitReached()) {
      this.stop = { outcome: "max_decisions", message: `reached ${String(this.decisions)} accepted actions` };
      return;
    }
    this.stop = this.floorLimitStop(observation);
  }

  // Whether the maxDecisions limit (null: none) has been reached.
  private decisionLimitReached(): boolean {
    const limit = this.deps.config.maxDecisions;
    return limit !== null && this.decisions >= limit;
  }

  // What the REPL may do now: nothing during a summary, and nothing while the harness chooses the deck or continues the
  // saved game. The final turn's action is always allowed.
  private blockedReason(): string | null {
    if (this.mode === "summary") {
      return "no actions during a summary";
    }
    if (this.mode === "final") {
      return null;
    }
    const observation = this.settledObservation();
    if (observation.phase === "deck_selection" && this.deps.config.startingDeck.mode !== "model") {
      return "the harness chooses the deck";
    }
    if (observation.phase === "title" && this.continuation !== null) {
      return "the harness continues the saved game";
    }
    return null;
  }

  // The run's end as the REPL sees it: stopped once the loop has stopped the run, over once the game has ended. A room pick
  // that is the save point of a split ends the script in play, so the summary of the split can run (splitRun).
  private runEnd(): RunEnd | null {
    if (this.mode === "final" && !this.finalDone) {
      return null;
    }
    if (this.stop !== null || this.isAborted() || (this.mode === "play" && this.splitReady)) {
      return { kind: "stopped" };
    }
    const phase = this.observation?.phase;
    if (phase === "run_won") {
      return { kind: "over", outcome: "won" };
    }
    if (phase === "run_lost") {
      return { kind: "over", outcome: "lost" };
    }
    return null;
  }

  // One memory op from a script, through the parser the reply's memory list used to use. The op is applied at once; a
  // failure throws to the script with its reason.
  private memoryHost(op: ReplMemoryOp, args: readonly unknown[]): unknown {
    const memory = this.deps.memory;
    if (memory === null) {
      throw new Error("memory is off");
    }
    const [parsed] = parseMemoryOps([rawMemoryOp(op, args)]);
    if (parsed === undefined) {
      throw new Error("the memory op was not read");
    }
    if (!parsed.ok) {
      this.scriptMemoryOps.push({ op: parsed.op, path: parsed.path, ok: false, error: parsed.error });
      throw new Error(parsed.error);
    }
    const outcome = memory.store.apply(parsed.op, { runId: memory.runId, model: this.deps.config.model });
    const logged = memoryLogOf(outcome);
    this.scriptMemoryOps.push(logged);
    this.emit({ type: "memory", seq: this.settledObservation().seq, loaded: [], ops: [logged] });
    if (!outcome.ok) {
      throw new Error(outcome.error);
    }
    if (outcome.op === "save" || outcome.op === "load") {
      this.memoryLoaded.add(outcome.path);
    }
    return this.memoryResult(memory, op, outcome);
  }

  // What a memory op hands the script: nothing for the writes, the memory with its conditions and children for a load, and
  // the entries found for a list.
  private memoryResult(memory: AgentMemory, op: ReplMemoryOp, outcome: Extract<MemoryOpOutcome, { ok: true }>): unknown {
    switch (op) {
      case "save":
      case "edit":
      case "conditions":
      case "delete":
      case "link":
        return null;
      case "load": {
        const listed = memory.store.apply({ op: "list", path: outcome.path, pattern: null }, { runId: memory.runId, model: this.deps.config.model });
        const children = listed.ok ? (listed.entries ?? []) : [];
        return {
          path: outcome.path,
          title: outcome.title ?? "",
          text: outcome.text ?? "",
          conditions: memory.store.get(outcome.path)?.conditions ?? [],
          children: children.map((child) => ({ path: child.path, title: child.title, ...linkField(child) })),
        };
      }
      case "list":
        return (outcome.entries ?? []).map((entry) => ({
          path: entry.path,
          title: entry.title,
          conditions: entry.conditions,
          ...linkField(entry),
        }));
    }
  }

  // Asks the model for the answer to a turn and returns the reply. A failure stops the run, and is recorded as a turn.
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
        ...toolCallCharsField(delta.toolCallChars ?? 0),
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
        ...toolCallFields(result),
      });
      return { ok: true, value: result };
    } catch (error: unknown) {
      if (this.isAborted()) {
        return { ok: false, stop: INTERRUPTED };
      }
      const message = `model request failed: ${describe(error)}`;
      await this.deps.artifacts.appendTurn(failedTurn(base, message));
      return { ok: false, stop: { outcome: "agent_error", message } };
    }
  }

  // One request of the direction agent (the director's, the memory auditor's, or a memory search of either): sent through
  // the model with the viewer events of a turn, whatever its kind, and counted in the run's requests and cost. A failure is
  // thrown to the caller, which records it as a turn.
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
        ...toolCallCharsField(delta.toolCallChars ?? 0),
      });
    };
    // A discarded director reply is recorded without the appended messages, which the answered turn records.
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
      ...toolCallFields(result),
    });
    return result;
  }

  // The direction due before this turn, asked of the director and the memory auditor, which run in parallel: its section for
  // the message, or null when none is due, the budget is spent, or neither gives one (the reason is noted). A direction given
  // is recorded and shown to the viewer; the statistics, the game log and the decisions section count from here on.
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
          this.stats.report(observation, {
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
        sleeveDecisions: [...direction.sleeveDecisions],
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
    this.directionSince = this.stats.rounds.at(-1)?.seq ?? 0;
    // The next audit reads the moves from here on, and the director's next decisions section starts here.
    direction.gameLog = [];
    direction.gameLogDropped = 0;
    direction.decisions = [];
    direction.sleeveDecisions = [];
    // The next decision is asked on this observation, so its deck is the deck at the start of the next decisions log.
    direction.startDeck = observation.run === null || observation.run.deck.length === 0 ? null : [...observation.run.deck];
    this.emit({ type: "direction", seq: this.directions.length, text: outcome.text });
    this.deps.log(`direction ${String(this.directions.length)} (decision #${String(observation.seq)}): ${outcome.text}`);
    return directionSection(outcome.text);
  }

  // The memories due before a turn: those whose conditions hold now, that are not loaded yet, and that are not always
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

  // The memory index when it differs from the one the system prompt shows; null when it is unchanged or memory is off.
  private changedIndex(): string | null {
    const memory = this.deps.memory;
    if (memory === null) {
      return null;
    }
    const current = memoryIndexSection(memory.store.list(), memory.store.links());
    return current === this.indexAtStart ? null : current;
  }

  // Takes the setup section for the next request and clears it, so it is shown once.
  private takePendingSetup(): string | null {
    const section = setupSection(this.pendingSetup);
    this.pendingSetup = [];
    return section;
  }

  // Counts the choices of the screen the run is on, so the agent sees its own picks in the counts it is shown later in the run.
  // The choices of the screen are all counted as offered, whether or not the run takes one.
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

  // Records the act for the round statistics (architecture.md section 5.16), and for the card rates when the director is on.
  // The act's odds are read here and nowhere else: they never reach the REPL state the model reads. A failure is noted and
  // the run goes on.
  private async recordRound(observation: Observation, actionId: string, result: ActResult): Promise<void> {
    try {
      await this.stats.recordAct({ observation, actionId, result });
    } catch (error: unknown) {
      this.notice(`round statistics could not be recorded: ${describe(error)}`, observation.seq);
    }
    const direction = this.direction;
    if (direction === null) {
      return;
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
      run: run === null ? null : { floor: run.floor, hp: run.hp, maxHp: run.maxHp, chips: run.chips, advantage: run.advantage ?? 0 },
      decision,
      takenId: actionId,
      result: log.flatMap((entry) => (entry.kind === "game" && DECISION_RESULT_EVENTS.has(entry.event) ? [renderLogEntry(entry)] : [])),
    });
  }

  // Keeps an accepted act in an encounter for the director's sleeve decisions section, when the player could play at least two
  // sleeve cards or the act is a sleeve play: a hand card whose play_hand action was offered, and with a Bargaining Chip or
  // Chipotle Pepper activation offered (Advantage can be bought on command), every non-foil hand card too. Every other kind of
  // act counts when the player could play two sleeve cards.
  private recordSleeveDecision(observation: Observation, decision: Decision, actionId: string, label: string): void {
    const direction = this.direction;
    const encounter = observation.encounter;
    if (direction === null || observation.phase !== "encounter" || encounter === null) {
      return;
    }
    const actionIds = decision.actions.map((action) => action.id);
    const offered = new Set(actionIds);
    const buyable = advantageBuyable(encounter, actionIds);
    const cards = encounter.player.hand.filter((card, index) => offered.has(PLAY_HAND_PREFIX + String(index)) || (buyable && !card.foil));
    if (cards.length < 2 && !actionId.startsWith(PLAY_HAND_PREFIX)) {
      return;
    }
    const { player } = encounter;
    direction.sleeveDecisions.push({
      seq: observation.seq,
      foe: encounter.opponent.name,
      score: player.score,
      maxScore: player.maxScore,
      advantage: player.advantage,
      buyable,
      cards,
      takenId: actionId,
      takenLabel: label,
    });
  }

  // Keeps the player's reasoning and answer text, the code it ran and the stored functions the code uses, for the accepted acts
  // of one script: the director's read_reasoning tool reads them. A blank text is not kept; the code always is. The acts share
  // one object.
  private recordReasoning(seqs: readonly number[], result: ChatResult, code: string, functions: readonly StoredFunction[]): void {
    const direction = this.direction;
    if (direction === null || seqs.length === 0) {
      return;
    }
    const codeBlock = `\`\`\`ts\n${code}\n\`\`\``;
    const content = isEmptyAnswer(result.content) ? codeBlock : `${String(result.content)}\n\n${codeBlock}`;
    const entry: PlayerReasoning = {
      reasoning: isEmptyAnswer(result.reasoning) ? null : result.reasoning,
      content,
      functions,
    };
    for (const seq of seqs) {
      direction.reasoning.set(seq, entry);
    }
  }

  // The stored environment entries, read before a script runs (the script may redefine them). Empty when they cannot be read.
  private storedEntries(seq: number): EnvEntry[] {
    try {
      return this.deps.repl.store.entries();
    } catch (error: unknown) {
      this.notice(`the stored functions could not be read: ${describe(error)}`, seq);
      return [];
    }
  }

  // The stored functions a script uses, from the entries read before it ran. Empty when they cannot be parsed.
  private scriptFunctions(seq: number, code: string, stored: readonly EnvEntry[]): StoredFunction[] {
    try {
      return functionsUsed(code, stored);
    } catch (error: unknown) {
      this.notice(`the stored functions of a script could not be found: ${describe(error)}`, seq);
      return [];
    }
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

  // The deck to take: by priority in mode harness, or at random weighted towards the least taken decks in mode weighted.
  private chooseStartingDeck(actions: Decision["actions"]): SetupChoice | null {
    const { startingDeck } = this.deps.config;
    if (startingDeck.mode === "weighted") {
      const counts = this.deps.deckCounts?.() ?? new Map<string, number>();
      return chooseWeightedDeck(actions, counts, this.deps.random ?? Math.random);
    }
    return chooseDeck(actions, startingDeck.priority);
  }

  // One starting-screen action with startingDeck mode harness or weighted (architecture.md section 4). The model is not asked:
  // the action is taken, shown to the viewer as a setup event, and the observation it returns is the next one to continue
  // from. The deck comes first, then the difficulty (or confirm_deck) on the next screen.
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
    if (outcome.kind === "ok" && actionId !== "confirm_deck") {
      this.pendingSetup.push(label);
    }
    return this.harnessOutcome(observation, actionId, label, choice.reason, outcome);
  }

  private async act(actionId: string): Promise<ActAttempt> {
    try {
      const result = await this.deps.bridge.act(actionId);
      return {
        kind: "ok",
        result,
        observation: result.observation,
        log: result.log.map(renderLogEntry),
        entries: actLogEntries(result.log),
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

  // Whether the maxCostUsdPerRun limit (null: none) has been reached.
  private overBudget(): boolean {
    const limit = this.deps.config.maxCostUsdPerRun;
    return limit !== null && this.costUsd >= limit;
  }

  private budgetStop(): Stop {
    const limit = this.deps.config.maxCostUsdPerRun;
    if (limit === null) {
      throw new Error("the budget stop was asked with no cost limit");
    }
    return {
      outcome: "budget",
      message: `cost ${formatUsd(this.costUsd)} reached the limit of ${formatUsd(limit)}`,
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
      finalRun: finalRunOf(this.observation?.run ?? null),
    };
  }
}

function userMessage(content: string): ChatMessage {
  return { role: "user", content };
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

function isEmptyAnswer(content: string | null): boolean {
  return content === null || content.trim() === "";
}

// The toolCallChars of a reply event: the characters of its tool calls' names and arguments. The key is left out when the
// reply has no calls, so such an event is the same as before.
function toolCallFields(result: ChatResult): { toolCallChars?: number } {
  return toolCallCharsField(result.toolCalls.reduce((sum, call) => sum + call.name.length + call.arguments.length, 0));
}

// The code a run_code call carries, or null when its arguments are not an object with a string code.
function codeOf(call: ToolCall): string | null {
  const args: unknown = parseArguments(call.arguments);
  if (typeof args !== "object" || args === null || !("code" in args)) {
    return null;
  }
  return typeof args.code === "string" ? args.code : null;
}

function parseArguments(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// The record of a run_code call that did not run: its code, and the text it was answered with.
function notRunRecord(callId: string, code: string, text: string): ScriptRecord {
  return {
    callId,
    code,
    outcome: "not_run",
    output: text,
    entries: [],
    acts: [],
    memoryOps: [],
    cpuMs: 0,
    wallMs: 0,
    hostMs: 0,
    killReason: null,
    env: { saved: [], forgot: [], notSaved: [] },
  };
}

// The raw memory op the parser reads, from the args of a guest memory call (the path comes first).
function rawMemoryOp(op: ReplMemoryOp, args: readonly unknown[]): unknown {
  const path = args[0];
  switch (op) {
    case "save":
      return { op, path, title: args[1], text: args[2], conditions: args[3] };
    case "edit":
      return { op, path, old: args[1], new: args[2] };
    case "conditions":
      return { op, path, ...conditionFields(args[1]) };
    case "delete":
    case "load":
      return { op, path };
    case "list":
      return { op, path, pattern: args[1] };
    case "link":
      return { op, path, target: args[1] };
  }
}

// The add and remove lists of a conditions change, as the parser reads them.
function conditionFields(change: unknown): { add: unknown; remove: unknown } {
  const add = typeof change === "object" && change !== null && "add" in change ? change.add : undefined;
  const remove = typeof change === "object" && change !== null && "remove" in change ? change.remove : undefined;
  return { add, remove };
}

// The terminal observation the final turn runs on: the run's own observation, with the final action as its only decision.
function finalObservationOf(observation: Observation, outcome: EndedOutcome, template: string): Observation {
  return {
    ...observation,
    decision: { phase: observation.phase, prompt: finalPromptText(template, outcome), actions: [finalAction(outcome)] },
  };
}

function sleepFor(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

// Whether an observation is one the loop can act on: settled with a decision, or a screen that ends the run or is unknown.
function isSettled(observation: Observation): boolean {
  if (observation.phase === "run_won" || observation.phase === "run_lost" || observation.phase === "unknown") {
    return true;
  }
  return observation.settled && observation.decision !== null;
}

function endedOutcome(phase: Phase): EndedOutcome | null {
  if (phase === "run_won") {
    return "won";
  }
  if (phase === "run_lost") {
    return "lost";
  }
  return null;
}

// The turn of a request whose reply the loop read (or refused): the chosen id, the parse error, the act and the scripts it ran.
function answeredTurn(
  reply: Reply,
  chosenActionId: string | null,
  parseError: string | null,
  act: ActRecord,
  scripts: readonly ScriptRecord[] = [],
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
    memoryOps: [],
  };
  if (result.toolCalls.length > 0) {
    record.toolCalls = result.toolCalls.map((call) => ({ name: call.name, arguments: call.arguments }));
  }
  if (scripts.length > 0) {
    record.scripts = [...scripts];
  }
  return record;
}

// Names the memory an op's outcome is about, as the viewer and the turn record keep it.
function memoryLogOf(outcome: MemoryOpOutcome): MemoryOpLog {
  if (outcome.ok) {
    return outcome.created === undefined
      ? { op: outcome.op, path: outcome.path, ok: true }
      : { op: outcome.op, path: outcome.path, ok: true, created: outcome.created };
  }
  return { op: outcome.op, path: outcome.path, ok: false, error: outcome.error };
}

// A list entry's link, as the script sees it: the target's path when the entry is a link, and no key otherwise.
function linkField(entry: MemoryEntry): { link?: string } {
  return entry.link === undefined ? {} : { link: entry.link };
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

// The step that stops a split run because its saved game and its handoff record do not match (outcome save_mismatch).
function saveMismatch<T>(message: string): Step<T> {
  return { ok: false, stop: { outcome: "save_mismatch", message } };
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
