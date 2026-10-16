import { sameDelta, type ViewerEvent } from "./events.js";

export type ViewerMode = "live" | "replay";

export type ViewerEventListener = (event: ViewerEvent) => void;
export type FrameListener = (png: Buffer) => void;
export type ReplyDeltaViewerEvent = Extract<ViewerEvent, { type: "reply_delta" }>;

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
        ? { ...current, reasoning: current.reasoning + event.reasoning, content: current.content + event.content, t: event.t }
        : { ...event };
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

  publishFrame(png: Buffer): void {
    this.frame = png;
    for (const listener of this.frameListeners) {
      try {
        listener(png);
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
