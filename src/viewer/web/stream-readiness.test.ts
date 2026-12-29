import { describe, expect, it } from "vitest";
import { estimateDurationSeconds, StreamReadiness } from "./stream-readiness.js";

const LONG = "I came in at 31 HP and beat the whole dungeon without losing another point—that is how you gamble!";

function feed(readiness: StreamReadiness, packets: number, intervalMs: number): boolean[] {
  const results: boolean[] = [];
  for (let i = 0; i !== packets; i += 1) {
    const seconds = i === 0 ? 0.4 : 0.8;
    results.push(readiness.observe(seconds, 1000 + i * intervalMs, false));
  }
  return results;
}

describe("StreamReadiness", () => {
  it("estimates duration from character count", () => {
    expect(estimateDurationSeconds("x".repeat(130))).toBe(10);
    expect(estimateDurationSeconds("")).toBeCloseTo(1 / 13);
  });

  it("starts playback once buffered audio covers the conservative generation remainder", () => {
    const results = feed(new StreamReadiness(LONG), 9, 1550);
    expect(results[0]).toBe(false);
    expect(results[7]).toBe(false);
    expect(results[8]).toBe(true);
  });

  it("keeps buffering when generation arrives slowly", () => {
    const results = feed(new StreamReadiness(LONG), 9, 4000);
    expect(results.every((ready) => !ready)).toBe(true);
  });

  it("always starts on the final packet", () => {
    const readiness = new StreamReadiness(LONG);
    expect(readiness.observe(0.4, 1000, false)).toBe(false);
    expect(readiness.observe(0.8, 2550, true)).toBe(true);
  });

  it("starts a short line on its second packet", () => {
    const readiness = new StreamReadiness("hi");
    expect(readiness.observe(0.4, 1000, false)).toBe(false);
    expect(readiness.observe(0.8, 2550, false)).toBe(true);
  });
});
