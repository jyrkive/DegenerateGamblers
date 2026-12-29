import {
  decisionFrameName,
  sameDelta,
  toolCallCharsField,
  type ReplyDeltaEvent,
  type ViewerEvent,
  type ViewerEventBody,
  type ViewerSink,
} from "./events.js";
import type { ViewerHub } from "./hub.js";

// A decision keeps the latest game frame when that frame came within this many milliseconds.
export const DECISION_FRAME_MAX_AGE_MS = 2000;
// Streamed text reaches the page at most this often; the deltas in between are merged into one.
export const DEFAULT_DELTA_INTERVAL_MS = 100;

// The run folder's writer as RunViewer uses it. RunArtifacts satisfies it.
export interface RunEventStore {
  appendEvent(event: ViewerEvent): Promise<void>;
  saveFrame(seq: number, png: Uint8Array): Promise<void>;
}

export interface LatestFrame {
  png: Buffer;
  receivedAt: number;
}

export interface RunViewerOptions {
  hub: ViewerHub;
  store: RunEventStore;
  saveDecisionFrames: boolean;
  latestFrame: () => LatestFrame | null;
  log: (line: string) => void;
  clock?: () => number;
  deltaIntervalMs?: number;
}

// The streamed text waiting to be published, and the timer that publishes it.
interface PendingDelta {
  body: ReplyDeltaEvent;
  timer: ReturnType<typeof setTimeout>;
}

// The viewer's sink for one run. Each event is published to the hub at once and appended to events.jsonl in order by
// a queue, so a slow disk never delays the loop. A failed write is logged once and the run goes on. Streamed text is
// merged and published to the hub only; it is never stored.
export class RunViewer implements ViewerSink {
  private readonly options: RunViewerOptions;
  private queue: Promise<void> = Promise.resolve();
  private warned = false;
  private pending: PendingDelta | null = null;

  constructor(options: RunViewerOptions) {
    this.options = options;
  }

  emit(body: ViewerEventBody): void {
    if (body.type === "reply_delta") {
      this.coalesce(body);
      return;
    }
    if (body.type === "speech_chunk") {
      this.options.hub.publishChunk({ ...body, t: this.now() });
      return;
    }
    // Streamed text that is still waiting comes before any event that follows it.
    this.publishPending();
    const t = this.now();
    if (body.type !== "observation") {
      this.record({ ...body, t }, null);
      return;
    }
    const png = this.decisionFrame(t);
    const frame = png === null ? null : decisionFrameName(body.seq);
    this.record({ ...body, frame, t }, png === null ? null : { seq: body.seq, png });
  }

  // Publishes any streamed text still waiting, then resolves once every event and frame queued so far is on disk.
  flush(): Promise<void> {
    this.publishPending();
    return this.queue;
  }

  private now(): number {
    return this.options.clock?.() ?? Date.now();
  }

  // Merges a delta into the one waiting. A delta of another request publishes the waiting one first. The first delta
  // of a request starts the timer that publishes the merged text.
  private coalesce(body: ReplyDeltaEvent): void {
    const waiting = this.pending;
    if (waiting !== null && !sameDelta(waiting.body, body)) {
      this.publishPending();
    }
    const current = this.pending;
    if (current !== null) {
      current.body = {
        ...current.body,
        reasoning: current.body.reasoning + body.reasoning,
        content: current.body.content + body.content,
        ...toolCallCharsField((current.body.toolCallChars ?? 0) + (body.toolCallChars ?? 0)),
      };
      return;
    }
    const timer = setTimeout(() => {
      this.publishPending();
    }, this.options.deltaIntervalMs ?? DEFAULT_DELTA_INTERVAL_MS);
    timer.unref();
    this.pending = { body: { ...body }, timer };
  }

  private publishPending(): void {
    const waiting = this.pending;
    if (waiting === null) {
      return;
    }
    this.pending = null;
    clearTimeout(waiting.timer);
    this.options.hub.publishTransient({ ...waiting.body, t: this.now() });
  }

  // The latest frame when decision frames are on and the frame is fresh enough, else null.
  private decisionFrame(now: number): Buffer | null {
    if (!this.options.saveDecisionFrames) {
      return null;
    }
    const latest = this.options.latestFrame();
    if (latest === null || now - latest.receivedAt > DECISION_FRAME_MAX_AGE_MS) {
      return null;
    }
    return latest.png;
  }

  private record(event: ViewerEvent, frame: { seq: number; png: Buffer } | null): void {
    this.options.hub.publish(event);
    // A streamed speech event is stored without its live-only stream flag, so replay plays the finished WAV.
    const stored: ViewerEvent = { ...event };
    if (stored.type === "speech") {
      delete stored.stream;
    }
    this.queue = this.queue
      .then(async () => {
        if (frame !== null) {
          await this.options.store.saveFrame(frame.seq, frame.png);
        }
        await this.options.store.appendEvent(stored);
      })
      .catch((error: unknown) => {
        if (!this.warned) {
          this.warned = true;
          const reason = error instanceof Error ? error.message : String(error);
          this.options.log(`viewer: cannot write the run's viewer files (${reason}); the run continues`);
        }
      });
  }
}
