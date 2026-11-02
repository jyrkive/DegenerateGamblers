import type { RunOutcome, TurnKind } from "../agent/outcome.js";
import type { Observation } from "../protocol/observation.js";
import type { ActLogEntry, ViewerEvent, RunFinishedEvent } from "./events.js";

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

// The director's direction, numbered within the run like a summary.
export interface DirectionCard extends CardBase {
  kind: "direction";
  index: number;
  text: string;
}

export interface NoticeCard extends CardBase {
  kind: "notice";
  text: string;
}

// The summary being written, shown while its request streams. It has one fixed key and is replaced by the summary
// card when the summary arrives, or removed when the run finishes first.
export interface ProvisionalSummaryCard extends CardBase {
  kind: "provisional";
  reasoning: string;
  text: string;
  streamKey: string | null;
}

export const PROVISIONAL_KEY = "ps";

export type FeedCard = DecisionCard | SetupCard | SummaryCard | DirectionCard | NoticeCard | ProvisionalSummaryCard;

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
      return {
        ...state,
        status: event.kind === "summary" ? "summarizing" : "thinking",
        pending: { kind: event.kind, since: event.t },
        touched: [],
      };
    case "reply":
      return replied(state, event);
    case "reply_delta":
      return streamed(state, event);
    case "answer":
      return answered(state, event);
    case "act_result":
      return acted(state, event);
    case "summary":
      return summarized(state, event);
    case "direction":
      return directed(state, event);
    case "notice":
      return noticed(state, event);
    case "memory":
      return remembered(state, event);
    case "setup":
      return setupChosen(state, event);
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

// The requests that are neither a move nor a summary: the director's and the memory search's. Their seq is not a
// decision's, so they never touch a decision card, and their prompt size is not the player's context size.
function isAuxiliaryKind(kind: TurnKind): boolean {
  return kind === "direction" || kind === "memory_search";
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
  const next: FeedState = {
    ...state,
    totals,
    pending: null,
    status: event.kind === "summary" || auxiliary ? state.status : "acting",
    touched: [],
  };
  if (auxiliary) {
    return next;
  }
  if (event.kind === "summary") {
    const provisional = findProvisional(state);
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

// Streamed text. A move's reasoning goes to its decision card; a summary's goes to the provisional summary card. Text
// of the same request and attempt is appended; text of any other one replaces what was shown.
function streamed(state: FeedState, event: Extract<ViewerEvent, { type: "reply_delta" }>): FeedState {
  const streamKey = `${String(event.attempt)}/${String(event.httpAttempt)}`;
  const next: FeedState = { ...state, touched: [] };
  if (event.kind === "summary") {
    return streamedSummary(next, event, streamKey);
  }
  if (isAuxiliaryKind(event.kind)) {
    return next;
  }
  const decision = findDecision(state, event.seq);
  if (decision === null) {
    return next;
  }
  const continuing = decision.streamKey === streamKey;
  return withCard(next, {
    ...decision,
    reasoning: (continuing ? (decision.reasoning ?? "") : "") + event.reasoning,
    streamKey,
  });
}

function streamedSummary(
  state: FeedState,
  event: Extract<ViewerEvent, { type: "reply_delta" }>,
  streamKey: string,
): FeedState {
  const current = findProvisional(state);
  const continuing = current !== null && current.streamKey === streamKey;
  const provisional: ProvisionalSummaryCard = {
    kind: "provisional",
    key: PROVISIONAL_KEY,
    t: current?.t ?? event.t,
    reasoning: (continuing ? current.reasoning : "") + event.reasoning,
    text: (continuing ? current.text : "") + event.content,
    streamKey,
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
  const dropped = withoutProvisional(state);
  const next = withCard(dropped, card);
  return {
    ...next,
    touched: [...dropped.touched, card.key],
    totals: { ...state.totals, summaries: state.totals.summaries + 1 },
  };
}

function directed(state: FeedState, event: Extract<ViewerEvent, { type: "direction" }>): FeedState {
  const card: DirectionCard = {
    kind: "direction",
    key: `dir${String(event.seq)}`,
    t: event.t,
    index: event.seq,
    text: event.text,
  };
  return withCard(state, card);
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

// The state without the provisional summary card. Its key is touched when the card was there, so the page drops it.
function withoutProvisional(state: FeedState): FeedState {
  if (findProvisional(state) === null) {
    return { ...state, touched: [] };
  }
  return {
    ...state,
    cards: state.cards.filter((card) => card.key !== PROVISIONAL_KEY),
    touched: [PROVISIONAL_KEY],
  };
}

function findProvisional(state: FeedState): ProvisionalSummaryCard | null {
  return state.cards.find((card): card is ProvisionalSummaryCard => card.kind === "provisional") ?? null;
}

function noticed(state: FeedState, event: Extract<ViewerEvent, { type: "notice" }>): FeedState {
  const card = event.seq === null ? null : findDecision(state, event.seq);
  if (card !== null) {
    return withCard({ ...state, touched: [] }, { ...card, warnings: [...card.warnings, event.text] });
  }
  const notice: NoticeCard = { kind: "notice", key: `n${String(state.noticeCount)}`, t: event.t, text: event.text };
  return { ...withCard(state, notice), noticeCount: state.noticeCount + 1 };
}

// The memory rows of a move: one per recalled memory, then one per op. A rule failure is a bad row.
function remembered(state: FeedState, event: Extract<ViewerEvent, { type: "memory" }>): FeedState {
  const rows: MemoryRow[] = [
    ...event.loaded.map((memory) => ({ text: `Recalled ${memory.path}: ${memory.title}`, bad: false })),
    ...event.ops.map((op): MemoryRow => {
      if (!op.ok) {
        return { text: `Failed ${op.op} ${op.path}: ${op.error ?? "error"}`, bad: true };
      }
      return { text: `${memoryVerb(op.op)} ${op.path}${createdNote(op.created)}`, bad: false };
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
