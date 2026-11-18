import type { ChatDelta, ChatModel, ChatRequest, ChatResult, ChatUsage, ToolCall } from "./types.js";

// The repetition guard (architecture.md section 5.11). A reply that repeats itself, in its reasoning or its content, is
// aborted mid-stream, thrown away and sent again as the identical request, because the providers ignore every
// repetition penalty. The measure is the share of distinct shingles (substrings of SHINGLE_LENGTH characters) in the
// last W characters of a stream: a loop repeats its shingles, so the share falls far below what normal text gives.

// The length of one shingle, in characters.
export const SHINGLE_LENGTH = 16;
// The window lengths, in characters. A window is checked only once the stream is at least that long. The longer one
// catches loops whose period is too long for the shorter one to see twice.
export const WINDOW_LENGTHS: readonly number[] = [2000, 8000];
// A window whose share of distinct shingles is below this repeats itself.
export const REPETITION_RATIO = 0.2;
// The stream is checked after every this many characters of new text.
export const CHECK_EVERY_CHARS = 256;

// The most text a detector keeps: the longest window.
const KEEP_CHARS = Math.max(...WINDOW_LENGTHS);

// The text of a reply's tool calls, one call a line as name(arguments). A loop of calls repeats its shingles as text does.
export function serializeToolCalls(calls: readonly Pick<ToolCall, "name" | "arguments">[]): string {
  return calls.map((call) => `${call.name}(${call.arguments})`).join("\n");
}

// The share of distinct shingles in a text, which must be at least SHINGLE_LENGTH characters long.
function distinctShare(text: string): number {
  const count = text.length - SHINGLE_LENGTH + 1;
  const seen = new Set<string>();
  for (let index = 0; index < count; index += 1) {
    seen.add(text.slice(index, index + SHINGLE_LENGTH));
  }
  return seen.size / count;
}

// Whether one of the windows at the end of a text, each only when the text is at least that long, repeats itself.
function repeatsInWindows(text: string, streamLength: number): boolean {
  return WINDOW_LENGTHS.some(
    (window) => streamLength >= window && distinctShare(text.slice(-window)) < REPETITION_RATIO,
  );
}

// Watches one stream of text as it arrives. One detector per stream (reasoning and content are separate).
export class RepetitionDetector {
  // The last KEEP_CHARS characters of the stream.
  private tail = "";
  // Every character pushed since the last reset.
  private length = 0;
  // Characters pushed since the last check.
  private sinceCheck = 0;
  private fired = false;

  // Appends text and, once CHECK_EVERY_CHARS have arrived since the last check, checks the windows. Returns true once
  // repetition has been found; the answer stays true after that.
  push(text: string): boolean {
    if (this.fired) {
      return true;
    }
    this.tail = (this.tail + text).slice(-KEEP_CHARS);
    this.length += text.length;
    this.sinceCheck += text.length;
    if (this.sinceCheck < CHECK_EVERY_CHARS) {
      return false;
    }
    this.sinceCheck = 0;
    this.fired = repeatsInWindows(this.tail, this.length);
    return this.fired;
  }

  // Forgets the stream: the next text is a new stream.
  reset(): void {
    this.tail = "";
    this.length = 0;
    this.sinceCheck = 0;
    this.fired = false;
  }
}

// The window test on the tail of a complete text, for a reply that was not streamed or finished between two checks.
export function repeatsAtEnd(text: string): boolean {
  return repeatsInWindows(text, text.length);
}

// A reply the guard threw away. stream is the stream that repeated itself. reasoning and content are the text that arrived
// before the discard. usage and finishReason are the provider's when the reply had completed, and null when it was aborted
// mid-stream (providers report usage only at the end).
export interface DiscardedReply {
  stream: "reasoning" | "content" | "tool_calls";
  reasoning: string;
  content: string;
  usage: ChatUsage | null;
  finishReason: string | null;
  latencyMs: number;
}

// Thrown when every attempt repeated itself.
export class RepetitionError extends Error {
  constructor(attempts: number) {
    super(`the reply repeated itself on ${String(attempts)} attempts in a row`);
    this.name = "RepetitionError";
  }
}

// The reason an attempt's controller is aborted with when the detector fires.
class RepetitionAbort extends Error {
  constructor(stream: DiscardedReply["stream"]) {
    super(`the ${stream} repeated itself`);
    this.name = "RepetitionAbort";
  }
}

type Stream = DiscardedReply["stream"];

// The text and detectors of one attempt. The text and the detectors start again whenever the client starts the text
// again on an HTTP retry (a new delta.httpAttempt).
class AttemptWatch {
  private httpAttempt = 0;
  // The highest httpAttempt seen: the viewer keys this attempt's text by it, so the next attempt's keys go above it.
  highestHttpAttempt = 0;
  reasoning = "";
  content = "";
  // The stream that repeated itself, or null while none has.
  firedOn: Stream | null = null;
  private reasoningDetector = new RepetitionDetector();
  private contentDetector = new RepetitionDetector();

  // Takes one delta. Returns the stream that repeats itself once one does (on this delta or an earlier one), else null.
  accept(delta: ChatDelta): Stream | null {
    if (delta.httpAttempt !== this.httpAttempt) {
      this.httpAttempt = delta.httpAttempt;
      this.reasoning = "";
      this.content = "";
      this.reasoningDetector = new RepetitionDetector();
      this.contentDetector = new RepetitionDetector();
    }
    this.highestHttpAttempt = Math.max(this.highestHttpAttempt, delta.httpAttempt);
    this.reasoning += delta.reasoning;
    this.content += delta.content;
    const reasoningRepeats = this.reasoningDetector.push(delta.reasoning);
    const contentRepeats = this.contentDetector.push(delta.content);
    if (this.firedOn === null) {
      if (reasoningRepeats) {
        this.firedOn = "reasoning";
      } else if (contentRepeats) {
        this.firedOn = "content";
      }
    }
    return this.firedOn;
  }
}

type AttemptOutcome =
  | { kind: "done"; result: ChatResult }
  | { kind: "discarded"; discarded: DiscardedReply; highestHttpAttempt: number };

// One attempt of the same request. Its deltas are forwarded with the offset of the discarded attempts before it, and once
// the detector fires no further delta is forwarded and the controller is aborted.
async function attemptOnce(
  model: ChatModel,
  request: ChatRequest,
  signal: AbortSignal | undefined,
  onDelta: ((delta: ChatDelta) => void) | undefined,
  offset: number,
): Promise<AttemptOutcome> {
  const controller = new AbortController();
  const attemptSignal = signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal]);
  const watch = new AttemptWatch();
  const started = Date.now();
  const relay = (delta: ChatDelta): void => {
    if (watch.firedOn !== null) {
      return;
    }
    // The delta that makes a stream repeat is forwarded, as text that arrived; nothing after it is.
    const repeated = watch.accept(delta);
    onDelta?.({ ...delta, httpAttempt: delta.httpAttempt + offset });
    if (repeated !== null) {
      controller.abort(new RepetitionAbort(repeated));
    }
  };

  let result: ChatResult;
  try {
    result = await model.complete(request, attemptSignal, relay);
  } catch (error: unknown) {
    const fired = watch.firedOn;
    if (fired !== null && signal?.aborted !== true) {
      return {
        kind: "discarded",
        discarded: {
          stream: fired,
          reasoning: watch.reasoning,
          content: watch.content,
          usage: null,
          finishReason: null,
          latencyMs: Date.now() - started,
        },
        highestHttpAttempt: watch.highestHttpAttempt,
      };
    }
    throw error;
  }

  // A reply that came back is checked too: the detector may have fired on it, or its end may repeat (a request that does not
  // stream has no deltas to watch).
  const stream = watch.firedOn ?? streamRepeatingAtEnd(result);
  if (stream !== null) {
    return {
      kind: "discarded",
      discarded: {
        stream,
        reasoning: result.reasoning ?? "",
        content: result.content ?? "",
        usage: result.usage,
        finishReason: result.finishReason,
        latencyMs: result.latencyMs,
      },
      highestHttpAttempt: watch.highestHttpAttempt,
    };
  }
  return { kind: "done", result };
}

// The stream whose end repeats itself in a complete reply, reasoning first, or null when none does. Tool calls arrive whole,
// not as deltas, so they are checked only here, on the completed reply.
function streamRepeatingAtEnd(result: ChatResult): Stream | null {
  if (repeatsAtEnd(result.reasoning ?? "")) {
    return "reasoning";
  }
  if (repeatsAtEnd(result.content ?? "")) {
    return "content";
  }
  return repeatsAtEnd(serializeToolCalls(result.toolCalls)) ? "tool_calls" : null;
}

// Sends the request through the model with the repetition guard. With retries null the guard is off and the call is the
// model's own. Otherwise up to retries + 1 attempts of the same request object are made; an attempt that repeats itself is
// discarded (onDiscard is awaited with it) and the identical request is sent again. When every attempt repeated itself,
// RepetitionError is thrown. An error that is not the guard's own abort, or an abort of the outer signal, is rethrown.
export async function completeGuarded(
  model: ChatModel,
  request: ChatRequest,
  signal: AbortSignal | undefined,
  onDelta: ((delta: ChatDelta) => void) | undefined,
  retries: number | null,
  onDiscard: (discarded: DiscardedReply) => Promise<void>,
): Promise<ChatResult> {
  if (retries === null) {
    return model.complete(request, signal, onDelta);
  }
  let offset = 0;
  for (let attempt = 1; attempt <= retries + 1; attempt += 1) {
    const outcome = await attemptOnce(model, request, signal, onDelta, offset);
    if (outcome.kind === "done") {
      return outcome.result;
    }
    offset += outcome.highestHttpAttempt;
    await onDiscard(outcome.discarded);
  }
  throw new RepetitionError(retries + 1);
}
