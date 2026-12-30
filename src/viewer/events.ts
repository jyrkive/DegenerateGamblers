import type { RunOutcome, TurnKind } from "../agent/outcome.js";
import type { Observation } from "../protocol/observation.js";
import type { MemoryOpLog, MemoryRef } from "../memory/types.js";

// The events the agent loop and the run emit for the viewer. They are shared by the server and the page, so this file
// imports types only. Every event is also appended to events.jsonl in the run folder.

// Token figures of one reply, as the viewer shows them.
export interface ReplyUsage {
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
}

// Who plays the run: the agent loop, or a person through the launch command's REPL. Absent means the agent.
export type RunDriver = "agent" | "manual";

export interface RunStartedEvent {
  type: "run_started";
  runDir: string;
  model: string;
  reasoningEffort: string;
  summarizeAtTokens: number;
  driver?: RunDriver;
}

// The settled observation of a decision. `frame` is the file name under frames/ of the game frame saved with it, or
// null when no frame came within the last 2 s (or frames are off). The sink fills `frame` in.
export interface ObservationEvent {
  type: "observation";
  seq: number;
  observation: Observation;
  frame?: string | null;
}

export interface RequestStartedEvent {
  type: "request_started";
  seq: number;
  kind: TurnKind;
  attempt: number;
}

export interface ReplyEvent {
  type: "reply";
  seq: number;
  kind: TurnKind;
  attempt: number;
  reasoning: string | null;
  content: string | null;
  usage: ReplyUsage | null;
  latencyMs: number | null;
  provider: string | null;
  // true for a reply the repetition guard threw away: its usage and time count, but its text is not shown, since the same
  // request is sent again and its reply replaces the text. Absent on every other reply.
  discarded?: boolean;
  // The characters of the reply's tool-call names and arguments. They count in its completion tokens, but they are neither
  // reasoning nor content, so the page's token estimate needs them. Absent when there are none, and in older runs.
  toolCallChars?: number;
}

// Text streamed for a request as it arrives. Live only: it goes to the page and is never written to events.jsonl.
// `httpAttempt` is 1 for the first HTTP attempt of the request and goes up with each retry; either text may be "".
// `toolCallChars` is the tool-call characters the chunk added, as on the reply; absent when it added none.
export interface ReplyDeltaEvent {
  type: "reply_delta";
  seq: number;
  kind: TurnKind;
  attempt: number;
  httpAttempt: number;
  reasoning: string;
  content: string;
  toolCallChars?: number;
}

// The toolCallChars field of an event or delta: the key is left out when there are none, so the event is the same as before.
export function toolCallCharsField(chars: number): { toolCallChars?: number } {
  return chars > 0 ? { toolCallChars: chars } : {};
}

// Whether two deltas belong to the same HTTP attempt of the same request, so their text is one stream.
export function sameDelta(a: ReplyDeltaEvent, b: ReplyDeltaEvent): boolean {
  return a.seq === b.seq && a.kind === b.kind && a.attempt === b.attempt && a.httpAttempt === b.httpAttempt;
}

// The parsed answer: the chosen action, or the parse error (or the empty-answer message) when there is none.
export interface AnswerEvent {
  type: "answer";
  seq: number;
  actionId: string | null;
  label: string | null;
  invalid: string | null;
}

// One game log entry of an act, with the text the agent was shown for it. The feed shows dialogue, notes and game entries.
export interface ActLogEntry {
  kind: "dialogue" | "phase" | "note" | "game";
  text: string;
}

// The result of an act as the agent sees it: `lines` are exactly the lines of the agent's ## Result section, and
// `entries` are the same log entries in structured form (empty for a refusal).
export interface ActResultEvent {
  type: "act_result";
  seq: number;
  accepted: boolean;
  refusal: "illegal_action" | "action_rejected" | null;
  text: string | null;
  lines: string[];
  entries: ActLogEntry[];
}

export interface SummaryEvent {
  type: "summary";
  index: number;
  text: string;
}

// The director's direction for the player's next move (architecture.md section 5.16). `seq` counts the directions of the
// run from 1, the way a summary's index counts summaries; it is not a decision's seq.
export interface DirectionEvent {
  type: "direction";
  seq: number;
  text: string;
}

// The memory audit is still running after the director ended. `seq` is the decision seq the direction is given before.
export interface DirectionWaitingEvent {
  type: "direction_waiting";
  seq: number;
}

// A loop log line that matters to someone watching: schema switches, re-asks, summaries, stall waits.
export interface NoticeEvent {
  type: "notice";
  seq: number | null;
  text: string;
}

// The memory activity of one move (architecture.md section 5.7): the memories auto-loaded before it, and the ops its
// answer ran. Recall and ops are emitted separately, so either list may be empty.
export interface MemoryEvent {
  type: "memory";
  seq: number;
  loaded: MemoryRef[];
  ops: MemoryOpLog[];
}

// The harness chose an action on the starting screens (startingDeck mode harness): the model was not asked. `reason`
// says why that action was chosen.
export interface SetupEvent {
  type: "setup";
  seq: number;
  actionId: string;
  label: string;
  reason: string;
}

// One entry of a run_code call's output, as the page shows it. An act or a pick carries the seq of the decision it acted
// on and the game log of the act, in the same form as an act result's entries. The rest are text rows.
export type ScriptEntryView =
  | { kind: "act"; seq: number; actionId: string; label: string; entries: ActLogEntry[] }
  | { kind: "pick"; seq: number; index: number; label: string; entries: ActLogEntry[] }
  | { kind: "text"; style: "console" | "speak" | "memory" | "env" | "notice" | "error"; text: string };

// A run_code call is about to run. `seq` is the settled decision seq when it starts, and `code` is the call's code ("" when
// the call did not run and its code was not a string).
export interface CodeStartedEvent {
  type: "code_started";
  seq: number;
  callId: string;
  code: string;
}

// The mirror of the session's env changes: the names saved (with their kinds), forgotten and refused, as plain JSON.
export interface ScriptEnvView {
  saved: { name: string; kind: "data" | "function" | "class" }[];
  forgot: string[];
  notSaved: { name: string; reason: string }[];
}

// A run_code call ended, or did not run ("not_run", with the reason as its output). `output` is the tool result the model got.
export interface CodeFinishedEvent {
  type: "code_finished";
  seq: number;
  callId: string;
  outcome: "ok" | "error" | "compile_error" | "killed" | "not_run";
  output: string;
  entries: ScriptEntryView[];
  cpuMs: number;
  wallMs: number;
  killReason: "cpu" | "wall" | "memory" | null;
  env: ScriptEnvView;
}

// Max speaks: `text` has bracketed tags stripped, `emotion` is an id under assets/max-emotions, and `audio` is the
// generated WAV's URL path (/speech/<n>.wav) or null when voice generation failed or is off.
export interface SpeechEvent {
  type: "speech";
  seq: number;
  text: string;
  emotion: string;
  // The line's number: its WAV is its audio path, and its streamed chunks carry the same number.
  name: number;
  // True while the voice is streaming live: audio arrives as speech_chunk events and the WAV at audio is
  // still being written. Absent in stored events (replay plays the finished WAV) and when speech is off.
  stream?: boolean;
  audio: string | null;
}

// One packet of a speaking line's voice: base64 int16 little-endian PCM. Live only, like reply_delta: it
// goes to the page as it is generated and is never written to events.jsonl.
export interface SpeechChunkEvent {
  type: "speech_chunk";
  name: number;
  pcm: string;
  sampleRate: number;
  // True on a trailing empty packet sent when the stream ends: generation is complete and every
  // audio packet has been sent. Data packets as they land carry false or omit it.
  final?: boolean;
}

export interface RunFinishedEvent {
  type: "run_finished";
  outcome: RunOutcome;
  message: string;
  decisions: number;
  reAsks: number;
  rejections: number;
  requests: number;
  summaries: number;
  tokens: { prompt: number; completion: number; reasoning: number; cached: number };
  wallMs: number;
}

// An event as the loop emits it, before the sink stamps the time.
export type ViewerEventBody =
  | RunStartedEvent
  | ObservationEvent
  | RequestStartedEvent
  | ReplyEvent
  | ReplyDeltaEvent
  | AnswerEvent
  | ActResultEvent
  | SummaryEvent
  | DirectionEvent
  | DirectionWaitingEvent
  | NoticeEvent
  | MemoryEvent
  | SetupEvent
  | CodeStartedEvent
  | CodeFinishedEvent
  | SpeechEvent
  | SpeechChunkEvent
  | RunFinishedEvent;

// An event as it is stored and served: `t` is unix milliseconds.
export type ViewerEvent = ViewerEventBody & { t: number };

// The screen is unchanged since the last game frame (the bridge's frame_idle line). Live only, like reply_delta: it goes
// to the page and is never written to events.jsonl, so it is not a ViewerEvent.
export interface FrameIdleEvent {
  type: "frame_idle";
  t: number;
}

export type LiveViewerEvent = ViewerEvent | FrameIdleEvent;

// Receives the loop's events. The default does nothing, so the loop runs the same without a viewer.
export interface ViewerSink {
  emit(event: ViewerEventBody): void;
}

// The file name of a decision's game frame under frames/ (and the URL part under /frames/).
export function decisionFrameName(seq: number): string {
  return `${String(seq)}.png`;
}

export const noopViewerSink: ViewerSink = {
  emit: () => undefined,
};
