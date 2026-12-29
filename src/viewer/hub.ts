import type { BridgeEvent } from "../protocol/messages.js";
import { sameDelta, toolCallCharsField, type FrameIdleEvent, type LiveViewerEvent, type SpeechChunkEvent, type ViewerEvent } from "./events.js";
import type { LatestFrame } from "./run-viewer.js";

export type ViewerMode = "live" | "replay";

export type ViewerEventListener = (event: LiveViewerEvent) => void;
export type FrameListener = (png: Buffer) => void;
export type ReplyDeltaViewerEvent = Extract<ViewerEvent, { type: "reply_delta" }>;
export type SpeechChunkViewerEvent = SpeechChunkEvent & { t: number };

// The viewer's shared state: the current run's events, the run folder that holds its frames, and the latest game
// frame. The run writes into it and the server reads from it. A listener that throws is dropped from that call only,
// so one broken connection never affects the run or the other connections.
export class ViewerHub {
  readonly mode: ViewerMode;
  private events: ViewerEvent[] = [];
  // The streamed text of the request in progress. It is not an event of the run: it is shown until the reply is
  // published, and a page that connects in between gets it from snapshot().
  private partial: ReplyDeltaViewerEvent | null = null;
  private directory: string | null = null;
  private frame: Buffer | null = null;
  // When the latest frame or frame_idle came. A frame_idle keeps the latest frame current for the decision frames.
  private frameAt = 0;
  private readonly eventListeners = new Set<ViewerEventListener>();
  private readonly frameListeners = new Set<FrameListener>();

  constructor(mode: ViewerMode) {
    this.mode = mode;
  }

  // The folder of the current run (it holds frames/). Null before the first run.
  get runDirectory(): string | null {
    return this.directory;
  }

  // Starts a new run: the events of the previous run are dropped. Connected pages follow through the run_started event.
  beginRun(directory: string): void {
    this.events = [];
    this.partial = null;
    this.directory = directory;
  }

  // The events of the current run, in order, then the streamed text in progress as one reply_delta. A copy, so the
  // caller can iterate while events arrive.
  snapshot(): ViewerEvent[] {
    const events = [...this.events];
    if (this.partial !== null) {
      events.push({ ...this.partial });
    }
    return events;
  }

  // Sends streamed text to the listeners without recording it as an event. Deltas of the same attempt are appended to
  // the partial text; a delta of any other request or attempt replaces it.
  publishTransient(event: ReplyDeltaViewerEvent): void {
    const current = this.partial;
    this.partial =
      current !== null && sameDelta(current, event)
        ? {
            ...current,
            reasoning: current.reasoning + event.reasoning,
            content: current.content + event.content,
            ...toolCallCharsField((current.toolCallChars ?? 0) + (event.toolCallChars ?? 0)),
            t: event.t,
          }
        : { ...event };
    for (const listener of this.eventListeners) {
      try {
        listener(event);
      } catch {
        // See publish.
      }
    }
  }

  // Sends one streamed voice packet to the listeners without recording it as an event.
  publishChunk(event: SpeechChunkViewerEvent): void {
    for (const listener of this.eventListeners) {
      try {
        listener(event);
      } catch {
        // See publish.
      }
    }
  }

  publish(event: ViewerEvent): void {
    this.events.push(event);
    this.partial = null;
    for (const listener of this.eventListeners) {
      try {
        listener(event);
      } catch {
        // A failing listener must not stop the others or the run.
      }
    }
  }

  subscribeEvents(listener: ViewerEventListener): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  latestFrame(): Buffer | null {
    return this.frame;
  }

  // The latest frame with the time it was last confirmed: a frame, or a frame_idle that came after it.
  currentFrame(): LatestFrame | null {
    return this.frame === null ? null : { png: this.frame, receivedAt: this.frameAt };
  }

  publishFrame(png: Buffer, at: number = Date.now()): void {
    this.frame = png;
    this.frameAt = at;
    for (const listener of this.frameListeners) {
      try {
        listener(png);
      } catch {
        // See publish.
      }
    }
  }

  // The screen is unchanged since the last frame. It goes to the event listeners only, like streamed text, so the page
  // resets its no-signal timer on it and the latest frame stays current.
  publishIdle(at: number = Date.now()): void {
    this.frameAt = at;
    const event: FrameIdleEvent = { type: "frame_idle", t: at };
    for (const listener of this.eventListeners) {
      try {
        listener(event);
      } catch {
        // See publish.
      }
    }
  }

  subscribeFrames(listener: FrameListener): () => void {
    this.frameListeners.add(listener);
    return () => {
      this.frameListeners.delete(listener);
    };
  }
}

// Hands a bridge event to the hub: a frame becomes the latest frame, and a frame_idle keeps the latest frame current.
export function forwardGameEvent(hub: ViewerHub, event: BridgeEvent, at: number = Date.now()): void {
  if (event.event === "frame") {
    hub.publishFrame(Buffer.from(event.png, "base64"), at);
  } else {
    hub.publishIdle(at);
  }
}
