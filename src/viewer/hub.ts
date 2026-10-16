import type { ViewerEvent } from "./events.js";

export type ViewerMode = "live" | "replay";

export type ViewerEventListener = (event: ViewerEvent) => void;
export type FrameListener = (png: Buffer) => void;

// The viewer's shared state: the current run's events, the run folder that holds its frames, and the latest game
// frame. The run writes into it and the server reads from it. A listener that throws is dropped from that call only,
// so one broken connection never affects the run or the other connections.
export class ViewerHub {
  readonly mode: ViewerMode;
  private events: ViewerEvent[] = [];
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
    this.directory = directory;
  }

  // The events of the current run, in order. A copy, so the caller can iterate while events arrive.
  snapshot(): ViewerEvent[] {
    return [...this.events];
  }

  publish(event: ViewerEvent): void {
    this.events.push(event);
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
