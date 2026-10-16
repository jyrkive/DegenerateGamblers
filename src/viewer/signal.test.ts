import { describe, expect, it } from "vitest";
import type { LiveViewerEvent } from "./events.js";
import { SIGNAL_AFTER_MS, lastSignalAt, signalLost } from "./signal.js";

const idle: LiveViewerEvent = { type: "frame_idle", t: 0 };
const notice: LiveViewerEvent = { type: "notice", seq: null, text: "a note", t: 0 };

describe("no-signal rule", () => {
  it("counts from the page's start until a frame or a frame_idle arrives", () => {
    expect(signalLost(1000 + SIGNAL_AFTER_MS, 0, 1000)).toBe(false);
    expect(signalLost(1000 + SIGNAL_AFTER_MS + 1, 0, 1000)).toBe(true);
  });

  it("a frame_idle resets the timer, and other events leave it", () => {
    expect(lastSignalAt(10_000, idle, 12_000)).toBe(12_000);
    expect(lastSignalAt(10_000, notice, 12_000)).toBe(10_000);
  });

  it("stays on the signal while frame_idle keeps coming, and says no signal once it stops", () => {
    let lastSeen = 10_000;
    lastSeen = lastSignalAt(lastSeen, idle, 12_000);
    expect(signalLost(14_000, lastSeen, 0)).toBe(false);
    expect(signalLost(15_001, lastSeen, 0)).toBe(true);
    lastSeen = lastSignalAt(lastSeen, idle, 15_000);
    expect(signalLost(15_500, lastSeen, 0)).toBe(false);
  });
});
