import { describe, expect, it } from "vitest";
import type { LiveViewerEvent, ViewerEvent } from "./events.js";
import { ViewerHub, forwardGameEvent, type ReplyDeltaViewerEvent } from "./hub.js";

function delta(overrides: Partial<ReplyDeltaViewerEvent> = {}): ReplyDeltaViewerEvent {
  return {
    type: "reply_delta",
    seq: 1,
    kind: "move",
    attempt: 1,
    httpAttempt: 1,
    reasoning: "",
    content: "",
    t: 100,
    ...overrides,
  };
}

const notice: ViewerEvent = { type: "notice", seq: 1, text: "a note", t: 1 };

describe("ViewerHub streamed text", () => {
  it("sends a transient delta to listeners without recording it as an event", () => {
    const hub = new ViewerHub("live");
    const seen: LiveViewerEvent[] = [];
    hub.subscribeEvents((event) => {
      seen.push(event);
    });
    hub.publishTransient(delta({ reasoning: "a" }));
    expect(seen).toEqual([expect.objectContaining({ type: "reply_delta", reasoning: "a" })]);
    expect(hub.snapshot()).toEqual([expect.objectContaining({ type: "reply_delta", reasoning: "a" })]);
  });

  it("appends deltas of the same attempt to the partial text, and keeps the latest time", () => {
    const hub = new ViewerHub("live");
    hub.publishTransient(delta({ reasoning: "pick", t: 100 }));
    hub.publishTransient(delta({ reasoning: "ed", content: "{}", t: 200 }));
    expect(hub.snapshot()).toEqual([
      expect.objectContaining({ reasoning: "picked", content: "{}", t: 200 }),
    ]);
  });

  it("sums the tool-call characters of deltas of the same attempt", () => {
    const hub = new ViewerHub("live");
    hub.publishTransient(delta({ toolCallChars: 5 }));
    hub.publishTransient(delta({ toolCallChars: 7 }));
    expect(hub.snapshot()).toEqual([expect.objectContaining({ toolCallChars: 12 })]);
  });

  it("leaves the tool-call key out of the partial text when no delta added any", () => {
    const hub = new ViewerHub("live");
    hub.publishTransient(delta({ reasoning: "a" }));
    hub.publishTransient(delta({ reasoning: "b" }));
    expect(hub.snapshot()).toHaveLength(1);
    expect(hub.snapshot()[0]).not.toHaveProperty("toolCallChars");
  });

  it("replaces the partial text when the request or the HTTP attempt changes", () => {
    const hub = new ViewerHub("live");
    hub.publishTransient(delta({ reasoning: "old" }));
    hub.publishTransient(delta({ seq: 2, reasoning: "other request" }));
    expect(hub.snapshot()).toEqual([expect.objectContaining({ seq: 2, reasoning: "other request" })]);

    hub.publishTransient(delta({ seq: 2, httpAttempt: 2, reasoning: "retry" }));
    expect(hub.snapshot()).toEqual([expect.objectContaining({ seq: 2, httpAttempt: 2, reasoning: "retry" })]);
  });

  it("snapshots the run's events followed by the partial text", () => {
    const hub = new ViewerHub("live");
    hub.publish(notice);
    hub.publishTransient(delta({ reasoning: "thinking" }));
    const snapshot = hub.snapshot();
    expect(snapshot.map((event) => event.type)).toEqual(["notice", "reply_delta"]);
    expect(snapshot[1]).toEqual(expect.objectContaining({ reasoning: "thinking" }));
  });

  it("clears the partial text when an event is published", () => {
    const hub = new ViewerHub("live");
    hub.publishTransient(delta({ reasoning: "thinking" }));
    hub.publish(notice);
    expect(hub.snapshot()).toEqual([notice]);
  });

  it("clears the partial text when a new run begins", () => {
    const hub = new ViewerHub("live");
    hub.beginRun("first");
    hub.publishTransient(delta({ reasoning: "thinking" }));
    hub.beginRun("second");
    expect(hub.snapshot()).toEqual([]);
  });

  it("gives the partial text to a copy, so a caller cannot change it", () => {
    const hub = new ViewerHub("live");
    hub.publishTransient(delta({ reasoning: "a" }));
    const [first] = hub.snapshot();
    if (first?.type === "reply_delta") {
      first.reasoning = "changed";
    }
    expect(hub.snapshot()).toEqual([expect.objectContaining({ reasoning: "a" })]);
  });
});

describe("ViewerHub without a run folder", () => {
  it("publishes events and frames to their listeners, with no run directory", () => {
    const hub = new ViewerHub("live");
    const events: LiveViewerEvent[] = [];
    const frames: Buffer[] = [];
    hub.subscribeEvents((event) => {
      events.push(event);
    });
    hub.subscribeFrames((png) => {
      frames.push(png);
    });
    hub.publish(notice);
    hub.publishFrame(Buffer.from([1, 2]));
    expect(hub.runDirectory).toBeNull();
    expect(hub.snapshot()).toEqual([notice]);
    expect(events).toEqual([notice]);
    expect(hub.latestFrame()).toEqual(Buffer.from([1, 2]));
    expect(frames).toHaveLength(1);
  });
});

describe("ViewerHub frame idle", () => {
  it("sends frame_idle to the event listeners without recording it", () => {
    const hub = new ViewerHub("live");
    const seen: LiveViewerEvent[] = [];
    hub.subscribeEvents((event) => {
      seen.push(event);
    });
    hub.publishIdle(4000);
    expect(seen).toEqual([{ type: "frame_idle", t: 4000 }]);
    expect(hub.snapshot()).toEqual([]);
  });

  it("keeps the latest frame current: a frame_idle moves its receive time on", () => {
    const hub = new ViewerHub("live");
    const png = Buffer.from("png");
    expect(hub.currentFrame()).toBeNull();
    hub.publishFrame(png, 1000);
    expect(hub.currentFrame()).toEqual({ png, receivedAt: 1000 });
    hub.publishIdle(2500);
    expect(hub.currentFrame()).toEqual({ png, receivedAt: 2500 });
    expect(hub.latestFrame()).toBe(png);
  });

  it("forwards a bridge frame as the latest frame and an idle line as frame_idle", () => {
    const hub = new ViewerHub("live");
    const seen: LiveViewerEvent[] = [];
    hub.subscribeEvents((event) => {
      seen.push(event);
    });
    forwardGameEvent(hub, { event: "frame", t: 1, width: 2, height: 2, png: "iVBORw==" }, 3000);
    forwardGameEvent(hub, { event: "frame_idle", t: 2 }, 4000);
    expect(hub.latestFrame()).toEqual(Buffer.from("iVBORw==", "base64"));
    expect(hub.currentFrame()?.receivedAt).toBe(4000);
    expect(seen).toEqual([{ type: "frame_idle", t: 4000 }]);
  });
});
