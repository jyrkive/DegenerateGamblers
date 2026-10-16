import { decisionFrameName, type ViewerEvent, type ViewerEventBody, type ViewerSink } from "./events.js";
import type { ViewerHub } from "./hub.js";

// A decision keeps the latest game frame when that frame came within this many milliseconds.
export const DECISION_FRAME_MAX_AGE_MS = 2000;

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
}

// The viewer's sink for one run. Each event is published to the hub at once and appended to events.jsonl in order by
// a queue, so a slow disk never delays the loop. A failed write is logged once and the run goes on.
export class RunViewer implements ViewerSink {
  private readonly options: RunViewerOptions;
  private queue: Promise<void> = Promise.resolve();
  private warned = false;

  constructor(options: RunViewerOptions) {
    this.options = options;
  }

  emit(body: ViewerEventBody): void {
    const t = this.now();
    if (body.type !== "observation") {
      this.record({ ...body, t }, null);
      return;
    }
    const png = this.decisionFrame(t);
    const frame = png === null ? null : decisionFrameName(body.seq);
    this.record({ ...body, frame, t }, png === null ? null : { seq: body.seq, png });
  }

  // Resolves once every event and frame queued so far is on disk.
  flush(): Promise<void> {
    return this.queue;
  }

  private now(): number {
    return this.options.clock?.() ?? Date.now();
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
    this.queue = this.queue
      .then(async () => {
        if (frame !== null) {
          await this.options.store.saveFrame(frame.seq, frame.png);
        }
        await this.options.store.appendEvent(event);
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
