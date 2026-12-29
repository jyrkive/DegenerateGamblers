import type { RunOutcome, TurnKind } from "../agent/outcome.js";
import type { Observation } from "../protocol/observation.js";
import type { ActLogEntry, CodeFinishedEvent, ScriptEntryView, ViewerEvent, RunFinishedEvent } from "./events.js";
import { addSample, charsPerSecond, charsPerToken, type SpeedMeter, type TokenCalibration } from "./speed.js";

// A run_started event as it is stored, with its time.
export type RunStarted = Extract<ViewerEvent, { type: "run_started" }>;

// The viewer's model of a run, built by applying the events in order. It is pure: the page renders from it, and the
// tests drive it with plain event objects.

export type AgentStatus = "starting" | "thinking" | "acting" | "summarizing" | "finished";

export interface ResultView {
  accepted: boolean;
  refusal: string | null;
  text: string | null;
  // The game's log entries for the act. The feed shows dialogue, notes and game entries; phase entries stay in the record.
  entries: ActLogEntry[];
}

interface CardBase {
  // Stable across updates, so the page can find and replace the card's element.
  key: string;
  t: number;
}

export interface DecisionCard extends CardBase {
  kind: "decision";
  seq: number;
  phase: string;
  observation: Observation;
  // The model's reasoning text, or null when it sent none. The reply's content is never shown on a card.
  reasoning: string | null;
  // "<attempt>/<httpAttempt>" of the request whose reasoning is streaming in, or null when none is.
  streamKey: string | null;
  thinkingMs: number;
  actionId: string | null;
  label: string | null;
  invalid: string | null;
  result: ResultView | null;
  warnings: string[];
  // The memory activity of the move: recalled memories and the results of its ops, in order.
  memory: MemoryRow[];
  // The file name under frames/ of the game frame saved with the decision, or null.
  frame: string | null;
}

// One small row of a card's memory block. A failed op is bad, and the page shows it in red.
export interface MemoryRow {
  text: string;
  bad: boolean;
}

// A choice the harness made on a starting screen. The model was not asked, so the card has no decision.
export interface SetupCard extends CardBase {
  kind: "setup";
  label: string;
  reason: string;
}

export interface SummaryCard extends CardBase {
  kind: "summary";
  index: number;
  text: string;
}

// The director's direction, numbered within the run like a summary. `reasoning` is the director's reasoning of its last
// request, or null when it sent none.
export interface DirectionCard extends CardBase {
  kind: "direction";
  index: number;
  text: string;
  reasoning: string | null;
}

export interface NoticeCard extends CardBase {
  kind: "notice";
  text: string;
}

// The summary or direction being written, shown while its request streams. `source` says which. It has one fixed key and
// is replaced by the summary or direction card when that arrives, or removed when the run finishes first, or, for a
// direction, when the next request that is not the director's (or the memory auditor's, which runs beside it) starts.
export type ProvisionalSource = "summary" | "direction";

export interface ProvisionalCard extends CardBase {
  kind: "provisional";
  source: ProvisionalSource;
  // True once the director has ended and the memory audit has not, so the card says it is waiting for the audit.
  waiting: boolean;
  reasoning: string;
  text: string;
  streamKey: string | null;
  // The memory searches the director has started since its last request. The card's progress line shows them.
  searches: number;
}

export const PROVISIONAL_KEY = "ps";

// What a run_code call ended with, as the card keeps it.
export type ScriptFinish = Omit<CodeFinishedEvent, "type" | "seq" | "callId">;

// A run_code call: its code, and what it did once it ended (null while it runs). Its key is its place in the run, since a
// call id can repeat across replies.
export interface ScriptCard extends CardBase {
  kind: "script";
  seq: number;
  callId: string;
  code: string;
  finished: ScriptFinish | null;
}

// The most output lines a script card shows. The lines past it are counted in one notice row.
export const SCRIPT_OUTPUT_LINES = 25;

export interface ClippedScriptEntries {
  entries: ScriptEntryView[];
  hiddenLines: number;
}

// The entries of a script's output that fit in maxLines rendered lines, in order. An act or a pick is one line, and a text
// entry is its lines (split on "\n"). A text entry that crosses the limit is cut to the lines that fit. hiddenLines counts
// the lines left out.
export function clipScriptEntries(entries: readonly ScriptEntryView[], maxLines: number): ClippedScriptEntries {
  const shown: ScriptEntryView[] = [];
  let budget = maxLines;
  let hiddenLines = 0;
  for (const entry of entries) {
    const lines = entry.kind === "text" ? entry.text.split("\n").length : 1;
    if (lines <= budget) {
      shown.push(entry);
      budget -= lines;
    } else if (entry.kind === "text" && budget > 0) {
      shown.push({ ...entry, text: entry.text.split("\n").slice(0, budget).join("\n") });
      hiddenLines += lines - budget;
      budget = 0;
    } else {
      hiddenLines += lines;
    }
  }
  return { entries: shown, hiddenLines };
}

export type FeedCard = DecisionCard | SetupCard | SummaryCard | DirectionCard | NoticeCard | ProvisionalCard | ScriptCard;

export interface Totals {
  decisions: number;
  summaries: number;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  thinkingMs: number;
  // The prompt size of the latest reply: what the model last saw. The context gauge uses it.
  lastPromptTokens: number;
}

export interface PendingRequest {
  kind: TurnKind;
  since: number;
  // The characters streamed for the request, for its decode speed. Null until a delta of the request arrives.
  speed: SpeedMeter | null;
}

export interface FeedState {
  // Counts the runs seen, so the page knows to clear the feed when a new run starts.
  generation: number;
  run: RunStarted | null;
  status: AgentStatus;
  pending: PendingRequest | null;
  finished: RunFinishedEvent | null;
  cards: readonly FeedCard[];
  // The latest observation of any decision.
  latest: Observation | null;
  // The decision chosen in the feed (replay); null means the newest decision.
  selectedSeq: number | null;
  totals: Totals;
  noticeCount: number;
  // The reasoning of the director's latest reply. The direction card it is given with takes it, and it is then cleared.
  directorReasoning: string | null;
  // The run_code calls started so far in the run. It numbers the script cards' keys.
  scripts: number;
  // The characters and tokens of the run's replies so far, per kind: the director may be a different model from the player.
  calibration: Partial<Record<TurnKind, TokenCalibration>>;
  // The latest decode speed in tokens a second, as the stream showed it when its last figure was measured. It is kept
  // across requests until a newer figure replaces it, and null until the run has one.
  lastSpeed: number | null;
  // The keys of the cards this event changed or added, in the order they were touched.
  touched: readonly string[];
}

export function emptyFeed(): FeedState {
  return {
    generation: 0,
    run: null,
    status: "starting",
    pending: null,
    finished: null,
    cards: [],
    latest: null,
    selectedSeq: null,
    totals: {
      decisions: 0,
      summaries: 0,
      promptTokens: 0,
      completionTokens: 0,
      reasoningTokens: 0,
      cachedTokens: 0,
      thinkingMs: 0,
      lastPromptTokens: 0,
    },
    noticeCount: 0,
    directorReasoning: null,
    scripts: 0,
    calibration: {},
    lastSpeed: null,
    touched: [],
  };
}

export function decisionKey(seq: number): string {
  return `d${String(seq)}`;
}

export function applyEvent(state: FeedState, event: ViewerEvent): FeedState {
  switch (event.type) {
    case "run_started":
      return { ...emptyFeed(), generation: state.generation + 1, run: event, status: "starting" };
    case "observation":
      return observed(state, event.seq, event.t, event.observation, event.frame ?? null);
    case "request_started":
      return requested(state, event);
    case "reply":
      return replied(calibrated(state, event), event);
    case "reply_delta":
      return streamed(metered(state, event), event);
    case "answer":
      return answered(state, event);
    case "act_result":
      return acted(state, event);
    case "summary":
      return summarized(state, event);
    case "direction":
      return directed(state, event);
    case "direction_waiting":
      return waitingForAudit(state, event.t);
    case "notice":
      return noticed(state, event);
    case "memory":
      return remembered(state, event);
    case "setup":
      return setupChosen(state, event);
    case "code_started":
      return scriptStarted(state, event);
    case "code_finished":
      return scriptFinished(state, event);
    case "speech":
    case "speech_chunk":
      return { ...state, touched: [] };
    case "run_finished":
      return runFinished(state, event);
  }
}

// Chooses the decision shown in the game view and the panel. Null follows the newest decision again.
export function selectDecision(state: FeedState, seq: number | null): FeedState {
  return { ...state, selectedSeq: seq, touched: [] };
}

// The decision the page shows: the selected one, or the newest.
export function currentDecision(state: FeedState): DecisionCard | null {
  if (state.selectedSeq !== null) {
    const key = decisionKey(state.selectedSeq);
    return decisionCards(state.cards).find((card) => card.key === key) ?? null;
  }
  const decisions = decisionCards(state.cards);
  return decisions[decisions.length - 1] ?? null;
}

export function decisionCards(cards: readonly FeedCard[]): DecisionCard[] {
  return cards.filter((card): card is DecisionCard => card.kind === "decision");
}

// The header title: the model and its reasoning effort, as the page shows them. A manual run names the player instead.
export function headerTitle(run: RunStarted | null): string {
  if (run === null) {
    return "Dungeons & Degenerate Gamblers";
  }
  if (run.driver === "manual") {
    return "Manual play: Dungeons & Degenerate Gamblers";
  }
  return `${run.model} (${run.reasoningEffort}) plays Dungeons & Degenerate Gamblers`;
}

// The status tile: STARTING, THINKING, ACTING, SUMMARIZING, or FINISHED with the outcome. A manual run shows MANUAL
// until it finishes.
export function statusText(state: FeedState): string {
  if (state.finished !== null) {
    return `FINISHED: ${outcomeLabel(state.finished.outcome)}`;
  }
  if (state.run?.driver === "manual") {
    return "MANUAL";
  }
  return state.status.toUpperCase();
}

// The tiles of the model (thinking time, tokens, context) mean nothing without a model, so a manual run hides them.
export function modelTilesShown(state: FeedState): boolean {
  return state.run?.driver !== "manual";
}

export function outcomeLabel(outcome: RunOutcome): string {
  switch (outcome) {
    case "won":
      return "won";
    case "lost":
      return "lost";
    case "max_decisions":
      return "max decisions reached";
    case "floor_complete":
      return "floor complete";
    case "budget":
      return "budget reached";
    case "agent_error":
      return "agent error";
    case "rejections":
      return "too many rejections";
    case "bridge_error":
      return "bridge error";
    case "interrupted":
      return "interrupted";
    case "repl_idle":
      return "REPL idle";
    case "split":
      return "split";
    case "save_mismatch":
      return "save mismatch";
  }
}

// A game phase as words: encounter_choice becomes "encounter choice".
export function phaseLabel(phase: string): string {
  return phase.replace(/_/g, " ");
}

// The run's elapsed time: the recorded wall time once finished, else the time since the run started.
export function runElapsedMs(state: FeedState, now: number): number {
  if (state.finished !== null) {
    return state.finished.wallMs;
  }
  return state.run === null ? 0 : Math.max(0, now - state.run.t);
}

function observed(
  state: FeedState,
  seq: number,
  t: number,
  observation: Observation,
  frame: string | null,
): FeedState {
  const key = decisionKey(seq);
  const existing = findDecision(state, seq);
  // The final turn of a won or lost run shows as a decision card, but the run's decisions are its accepted actions.
  const final = observation.phase === "run_won" || observation.phase === "run_lost";
  const card: DecisionCard =
    existing === null
      ? {
          kind: "decision",
          key,
          t,
          seq,
          phase: observation.phase,
          observation,
          reasoning: null,
          streamKey: null,
          thinkingMs: 0,
          actionId: null,
          label: null,
          invalid: null,
          result: null,
          warnings: [],
          memory: [],
          frame,
        }
      : { ...existing, phase: observation.phase, observation, frame };
  return {
    ...withCard(state, card),
    latest: observation,
    totals: existing === null && !final ? { ...state.totals, decisions: state.totals.decisions + 1 } : state.totals,
  };
}

// The requests of the memory auditor, which runs beside the director: its conversation and its memory searches. The page
// streams only the director, so they never touch the direction card (its search count included), the pending request, the
// status or the director's reasoning; their replies still count in the totals.
function isAuditorKind(kind: TurnKind): boolean {
  return kind === "direction_review" || kind === "audit_search";
}

// The requests that are neither a move nor a summary: the director's, the memory auditor's and the memory searches'. They
// never touch a decision card, and their prompt size is not the player's context size.
function isAuxiliaryKind(kind: TurnKind): boolean {
  return kind === "direction" || kind === "memory_search" || isAuditorKind(kind);
}

// The requests of a direction that show on the provisional direction card: the director's.
function isDirectionKind(kind: TurnKind): boolean {
  return kind === "direction";
}

// A request starts. A direction's request restarts the provisional direction card empty, so no text of an earlier request
// shows as this one's, and its search count starts again (and it is no longer waiting for the audit). A director's memory
// search counts on that card. The memory auditor's requests change nothing: it runs beside the director, so they say
// nothing about where the direction is. Any other request comes after the direction's conversation, so a direction card
// still there never got its direction, and it goes.
function requested(state: FeedState, event: Extract<ViewerEvent, { type: "request_started" }>): FeedState {
  if (isAuditorKind(event.kind)) {
    return { ...state, touched: [] };
  }
  const next: FeedState = {
    ...state,
    status: event.kind === "summary" ? "summarizing" : "thinking",
    pending: { kind: event.kind, since: event.t, speed: null },
    touched: [],
  };
  if (isDirectionKind(event.kind)) {
    return restartedDirection(next);
  }
  if (event.kind === "memory_search") {
    return searchStarted(next, event.t);
  }
  return withoutProvisional(next, "direction");
}

function restartedDirection(state: FeedState): FeedState {
  const current = findProvisional(state, "direction");
  if (current === null) {
    return state;
  }
  const card: ProvisionalCard = {
    kind: "provisional",
    key: PROVISIONAL_KEY,
    source: "direction",
    t: current.t,
    waiting: false,
    reasoning: "",
    text: "",
    streamKey: null,
    searches: 0,
  };
  return withCard(state, card);
}

// A memory search of the director: one more on the direction card's progress line. The card is made empty when it is not
// there yet, so the progress shows at once. The text of the request it runs under is done while it searches, so the caret
// stops. The search's own text and reply are never shown.
function searchStarted(state: FeedState, t: number): FeedState {
  const current = findProvisional(state, "direction");
  const card: ProvisionalCard =
    current === null
      ? {
          kind: "provisional",
          key: PROVISIONAL_KEY,
          source: "direction",
          t,
          waiting: false,
          reasoning: "",
          text: "",
          streamKey: null,
          searches: 1,
        }
      : { ...current, streamKey: null, searches: current.searches + 1 };
  return withCard(state, card);
}

// The director ended before the memory audit did. The direction card says it waits for the audit, and its text is done, so
// the caret stops. The card is made empty when there is none (the director gave nothing, or the view joined late).
function waitingForAudit(state: FeedState, t: number): FeedState {
  const current = findProvisional(state, "direction");
  const card: ProvisionalCard =
    current === null
      ? {
          kind: "provisional",
          key: PROVISIONAL_KEY,
          source: "direction",
          t,
          waiting: true,
          reasoning: "",
          text: "",
          streamKey: null,
          searches: 0,
        }
      : { ...current, waiting: true, streamKey: null };
  return withCard({ ...state, touched: [] }, card);
}

function replied(state: FeedState, event: Extract<ViewerEvent, { type: "reply" }>): FeedState {
  const usage = event.usage;
  const auxiliary = isAuxiliaryKind(event.kind);
  const totals: Totals = {
    ...state.totals,
    thinkingMs: state.totals.thinkingMs + (event.latencyMs ?? 0),
    promptTokens: state.totals.promptTokens + (usage?.promptTokens ?? 0),
    completionTokens: state.totals.completionTokens + (usage?.completionTokens ?? 0),
    reasoningTokens: state.totals.reasoningTokens + (usage?.reasoningTokens ?? 0),
    cachedTokens: state.totals.cachedTokens + (usage?.cachedTokens ?? 0),
    lastPromptTokens: usage === null || auxiliary ? state.totals.lastPromptTokens : usage.promptTokens,
  };
  // A discarded reply counts for its usage and time only. The same request is sent again, and its streamed text is keyed by
  // the next HTTP attempt, so the cards keep what they show until the reply that replaces it.
  if (event.discarded === true) {
    return { ...state, totals, touched: [] };
  }
  if (isAuditorKind(event.kind)) {
    // The auditor runs beside the director, so its reply costs time and tokens but changes nothing else.
    return { ...state, totals, touched: [] };
  }
  const next: FeedState = {
    ...state,
    totals,
    pending: null,
    status: event.kind === "summary" || auxiliary ? state.status : "acting",
    touched: [],
  };
  if (isDirectionKind(event.kind)) {
    return repliedDirection(next, event);
  }
  if (auxiliary) {
    return next;
  }
  if (event.kind === "summary") {
    const provisional = findProvisional(state, "summary");
    if (provisional === null) {
      return next;
    }
    return withCard(next, {
      ...provisional,
      reasoning: event.reasoning ?? provisional.reasoning,
      streamKey: null,
    });
  }
  const card = findDecision(state, event.seq);
  if (card === null) {
    return next;
  }
  return withCard(next, {
    ...card,
    reasoning: event.reasoning ?? card.reasoning,
    streamKey: null,
    thinkingMs: card.thinkingMs + (event.latencyMs ?? 0),
  });
}

// The director's reply. It makes the provisional direction card when none is there (a replay, or a view that joined
// mid-direction), and otherwise updates it. The reply's text is the request's full text, so it replaces any text streamed
// for the request, unless the reply has none. The reasoning is kept for the direction card that the direction event gives;
// the memory auditor's replies never reach here, so the card keeps the director's reasoning.
function repliedDirection(state: FeedState, event: Extract<ViewerEvent, { type: "reply" }>): FeedState {
  const current = findProvisional(state, "direction");
  const reasoning = event.reasoning ?? current?.reasoning ?? null;
  const text = event.content === null || event.content === "" ? (current?.text ?? "") : event.content;
  const next: FeedState = { ...state, directorReasoning: reasoning };
  const card: ProvisionalCard = {
    kind: "provisional",
    key: PROVISIONAL_KEY,
    source: "direction",
    t: current?.t ?? event.t,
    waiting: current?.waiting ?? false,
    reasoning: reasoning ?? "",
    text,
    streamKey: null,
    searches: current?.searches ?? 0,
  };
  return withCard(next, card);
}

// Streamed text. A move's reasoning goes to its decision card; a summary's and a direction's go to the provisional card.
// Text of the same request is appended, and text of any other request replaces what was shown. A memory search's text is
// not shown, and neither is the memory auditor's.
function streamed(state: FeedState, event: Extract<ViewerEvent, { type: "reply_delta" }>): FeedState {
  const attemptKey = `${String(event.attempt)}/${String(event.httpAttempt)}`;
  const next: FeedState = { ...state, touched: [] };
  // A delta with no text (a chunk of tool-call text alone) only feeds the speed meter, which metered() has done. It touches
  // no card, so it neither creates one nor resets a card's reasoning or stream key.
  if (event.reasoning === "" && event.content === "") {
    return next;
  }
  if (event.kind === "summary") {
    return streamedProvisional(next, event, "summary", attemptKey);
  }
  if (isDirectionKind(event.kind)) {
    // The direction's requests all carry the seq of the decision they direct, and their attempts count up within one
    // direction only, so the seq goes in the key too.
    return streamedProvisional(next, event, "direction", `${String(event.seq)}/${attemptKey}`);
  }
  if (isAuxiliaryKind(event.kind)) {
    return next;
  }
  const decision = findDecision(state, event.seq);
  if (decision === null) {
    return next;
  }
  const continuing = decision.streamKey === attemptKey;
  return withCard(next, {
    ...decision,
    reasoning: (continuing ? (decision.reasoning ?? "") : "") + event.reasoning,
    streamKey: attemptKey,
  });
}

function streamedProvisional(
  state: FeedState,
  event: Extract<ViewerEvent, { type: "reply_delta" }>,
  source: ProvisionalSource,
  streamKey: string,
): FeedState {
  const current = findProvisional(state, source);
  const continuing = current !== null && current.streamKey === streamKey;
  const provisional: ProvisionalCard = {
    kind: "provisional",
    key: PROVISIONAL_KEY,
    source,
    t: current?.t ?? event.t,
    reasoning: (continuing ? current.reasoning : "") + event.reasoning,
    text: (continuing ? current.text : "") + event.content,
    streamKey,
    searches: current?.searches ?? 0,
    waiting: current?.waiting ?? false,
  };
  return withCard(state, provisional);
}

function answered(state: FeedState, event: Extract<ViewerEvent, { type: "answer" }>): FeedState {
  const next: FeedState = { ...state, status: "acting", touched: [] };
  const card = findDecision(state, event.seq);
  if (card === null) {
    return next;
  }
  return withCard(next, { ...card, actionId: event.actionId, label: event.label, invalid: event.invalid });
}

function acted(state: FeedState, event: Extract<ViewerEvent, { type: "act_result" }>): FeedState {
  const next: FeedState = { ...state, status: "acting", touched: [] };
  const card = findDecision(state, event.seq);
  if (card === null) {
    return next;
  }
  const result: ResultView = {
    accepted: event.accepted,
    refusal: event.refusal,
    text: event.text,
    entries: event.entries,
  };
  return withCard(next, { ...card, result });
}

function summarized(state: FeedState, event: Extract<ViewerEvent, { type: "summary" }>): FeedState {
  const card: SummaryCard = { kind: "summary", key: `s${String(event.index)}`, t: event.t, index: event.index, text: event.text };
  const dropped = withoutProvisional(state, "summary");
  const next = withCard(dropped, card);
  return {
    ...next,
    touched: [...dropped.touched, card.key],
    totals: { ...state.totals, summaries: state.totals.summaries + 1 },
  };
}

// The direction takes the reasoning of the director's latest reply. The provisional card that showed it goes.
function directed(state: FeedState, event: Extract<ViewerEvent, { type: "direction" }>): FeedState {
  const card: DirectionCard = {
    kind: "direction",
    key: `dir${String(event.seq)}`,
    t: event.t,
    index: event.seq,
    text: event.text,
    reasoning: state.directorReasoning,
  };
  const dropped = withoutProvisional(state, "direction");
  const next = withCard(dropped, card);
  return { ...next, touched: [...dropped.touched, card.key], directorReasoning: null };
}

// The run ended. A request that failed mid-stream sends no reply to close its streaming, so every decision card still
// streaming stops here and keeps the text it has. The keys of the cards changed here are touched.
function runFinished(state: FeedState, event: Extract<ViewerEvent, { type: "run_finished" }>): FeedState {
  const dropped = withoutProvisional(state);
  const stopped = decisionCards(dropped.cards)
    .filter((card) => card.streamKey !== null)
    .map((card) => card.key);
  const cards = dropped.cards.map((card) =>
    card.kind === "decision" && card.streamKey !== null ? { ...card, streamKey: null } : card,
  );
  return {
    ...dropped,
    cards,
    touched: [...dropped.touched, ...stopped],
    status: "finished",
    pending: null,
    finished: event,
  };
}

// The state without the provisional card. With a source, the card goes only when it shows that source. Its key is touched
// when the card was there, so the page drops it.
function withoutProvisional(state: FeedState, source: ProvisionalSource | null = null): FeedState {
  const card = state.cards.find((existing): existing is ProvisionalCard => existing.kind === "provisional");
  if (card === undefined || (source !== null && card.source !== source)) {
    return { ...state, touched: [] };
  }
  return {
    ...state,
    cards: state.cards.filter((existing) => existing.key !== PROVISIONAL_KEY),
    touched: [PROVISIONAL_KEY],
  };
}

// The provisional card that shows this source, or null.
function findProvisional(state: FeedState, source: ProvisionalSource): ProvisionalCard | null {
  return state.cards.find((card): card is ProvisionalCard => card.kind === "provisional" && card.source === source) ?? null;
}

function noticed(state: FeedState, event: Extract<ViewerEvent, { type: "notice" }>): FeedState {
  const card = event.seq === null ? null : findDecision(state, event.seq);
  if (card !== null) {
    return withCard({ ...state, touched: [] }, { ...card, warnings: [...card.warnings, event.text] });
  }
  const notice: NoticeCard = { kind: "notice", key: `n${String(state.noticeCount)}`, t: event.t, text: event.text };
  return { ...withCard(state, notice), noticeCount: state.noticeCount + 1 };
}

// A run_code call starts: its card is added, and the run is acting.
function scriptStarted(state: FeedState, event: Extract<ViewerEvent, { type: "code_started" }>): FeedState {
  const scripts = state.scripts + 1;
  const card: ScriptCard = {
    kind: "script",
    key: `c${String(scripts)}`,
    t: event.t,
    seq: event.seq,
    callId: event.callId,
    code: event.code,
    finished: null,
  };
  return withCard({ ...state, scripts, status: "acting" }, card);
}

// A run_code call ends: the newest script card of its call id that has not ended takes the finish. With no such card, the
// event is ignored.
function scriptFinished(state: FeedState, event: Extract<ViewerEvent, { type: "code_finished" }>): FeedState {
  const open = [...state.cards]
    .reverse()
    .find((card): card is ScriptCard => card.kind === "script" && card.callId === event.callId && card.finished === null);
  if (open === undefined) {
    return { ...state, touched: [] };
  }
  const finished: ScriptFinish = {
    outcome: event.outcome,
    output: event.output,
    entries: event.entries,
    cpuMs: event.cpuMs,
    wallMs: event.wallMs,
    killReason: event.killReason,
    env: event.env,
  };
  return withCard({ ...state, touched: [] }, { ...open, finished });
}

// The decode speed the page shows, in tokens a second: the latest figure of the stream, as it was measured when the last
// streamed text arrived. It is shown while a request is pending, and null with none.
export function decodeTokensPerSecond(state: FeedState): number | null {
  return state.pending === null ? null : state.lastSpeed;
}

// A streamed delta of the pending request adds its characters, its tool-call characters included, to the request's speed
// meter. The key is the HTTP attempt, so a retry starts a new meter. Deltas of other kinds (the memory auditor's, beside the
// director's) do not touch it. When the meter yields a figure, the figure is stored as the latest one, with the calibration
// of the kind as it stands now, and it stays until a newer figure replaces it.
function metered(state: FeedState, event: Extract<ViewerEvent, { type: "reply_delta" }>): FeedState {
  const pending = state.pending;
  if (pending?.kind !== event.kind) {
    return state;
  }
  const key = `${String(event.seq)}/${String(event.attempt)}/${String(event.httpAttempt)}`;
  const chars = event.reasoning.length + event.content.length + (event.toolCallChars ?? 0);
  const speed = addSample(pending.speed, key, event.t, chars);
  const perSecond = charsPerSecond(speed);
  const lastSpeed = perSecond === null ? state.lastSpeed : perSecond / charsPerToken(state.calibration[pending.kind]);
  return { ...state, pending: { ...pending, speed }, lastSpeed };
}

// A reply that is not discarded adds its characters and completion tokens to its kind's calibration. Its tool-call characters
// are counted too, since the completion tokens include them. A discarded reply is sent again, so it is not counted.
function calibrated(state: FeedState, event: Extract<ViewerEvent, { type: "reply" }>): FeedState {
  const tokens = event.usage?.completionTokens ?? 0;
  const chars = (event.reasoning?.length ?? 0) + (event.content?.length ?? 0) + (event.toolCallChars ?? 0);
  if (event.discarded === true || tokens <= 0 || chars <= 0) {
    return state;
  }
  const current = state.calibration[event.kind];
  const updated: TokenCalibration = {
    chars: (current?.chars ?? 0) + chars,
    tokens: (current?.tokens ?? 0) + tokens,
  };
  return { ...state, calibration: { ...state.calibration, [event.kind]: updated } };
}

// The memory rows of a move: one per recalled memory, then one per op. A rule failure is a bad row.
function remembered(state: FeedState, event: Extract<ViewerEvent, { type: "memory" }>): FeedState {
  const rows: MemoryRow[] = [
    ...event.loaded.map((memory) => ({ text: `Recalled ${memory.path}: ${memory.title}`, bad: false })),
    ...event.ops.map((op): MemoryRow => {
      if (!op.ok) {
        return { text: `Failed ${op.op} ${op.path}: ${op.error ?? "error"}`, bad: true };
      }
      return { text: `${memoryVerb(op.op)} ${op.path === "" ? "(top level)" : op.path}${createdNote(op.created)}`, bad: false };
    }),
  ];
  const card = findDecision(state, event.seq);
  if (card === null || rows.length === 0) {
    return { ...state, touched: [] };
  }
  return withCard({ ...state, touched: [] }, { ...card, memory: [...card.memory, ...rows] });
}

// The row for a setup action. Its key is the decision's seq and the action, so the two setup actions of one screen differ.
function setupChosen(state: FeedState, event: Extract<ViewerEvent, { type: "setup" }>): FeedState {
  const card: SetupCard = {
    kind: "setup",
    key: `setup:${String(event.seq)}:${event.actionId}`,
    t: event.t,
    label: event.label,
    reason: event.reason,
  };
  return withCard(state, card);
}

function memoryVerb(op: string): string {
  switch (op) {
    case "save":
      return "Saved";
    case "edit":
      return "Edited";
    case "conditions":
      return "Updated conditions of";
    case "delete":
      return "Deleted";
    case "load":
      return "Loaded";
    case "list":
      return "Listed";
    case "link":
      return "Linked";
    default:
      return "Op";
  }
}

// The " (created cards)" note a save adds for the parents it auto-created; empty when it created none.
function createdNote(created: readonly string[] | undefined): string {
  return created === undefined || created.length === 0 ? "" : ` (created ${created.join(", ")})`;
}

function findDecision(state: FeedState, seq: number): DecisionCard | null {
  const key = decisionKey(seq);
  return decisionCards(state.cards).find((card) => card.key === key) ?? null;
}

// The state with the card added, or replaced in place when a card with its key exists. The key is marked touched.
function withCard(state: FeedState, card: FeedCard): FeedState {
  const index = state.cards.findIndex((existing) => existing.key === card.key);
  const cards = index === -1 ? [...state.cards, card] : state.cards.map((existing, i) => (i === index ? card : existing));
  return { ...state, cards, touched: [card.key] };
}
