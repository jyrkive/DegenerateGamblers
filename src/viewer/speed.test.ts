import { describe, expect, it } from "vitest";
import {
  addSample,
  charsPerSecond,
  charsPerToken,
  DEFAULT_CHARS_PER_TOKEN,
  MIN_SPEED_SPAN_MS,
  SPEED_WINDOW_MS,
  type SpeedMeter,
} from "./speed.js";

// A meter fed the given deltas of one attempt, in order.
function meterOf(deltas: [t: number, chars: number][], key = "1/1/1"): SpeedMeter | null {
  return deltas.reduce<SpeedMeter | null>((meter, [t, chars]) => addSample(meter, key, t, chars), null);
}

describe("addSample", () => {
  it("does not count the first delta of an attempt, which only marks its start", () => {
    expect(addSample(null, "1/1/1", 1000, 50)).toEqual({ key: "1/1/1", startT: 1000, samples: [] });
  });

  it("starts a new meter with no samples when the key changes, as for a retry or another request", () => {
    const meter = meterOf([
      [1000, 10],
      [2000, 20],
    ]);
    expect(addSample(meter, "1/1/2", 3000, 30)).toEqual({ key: "1/1/2", startT: 3000, samples: [] });
  });

  it("appends the deltas after the first, in order", () => {
    const meter = meterOf([
      [1000, 10],
      [1500, 20],
      [2000, 30],
    ]);
    expect(meter?.samples).toEqual([
      { t: 1500, chars: 20 },
      { t: 2000, chars: 30 },
    ]);
  });

  it("drops the samples at or before the window's start behind the newest one", () => {
    const meter = meterOf([
      [0, 1],
      [1000, 10],
      [2000, 20],
      [SPEED_WINDOW_MS, 30],
    ]);
    // The window behind the newest sample (at 61000) starts at 1000, and the sample at exactly 1000 falls out of it.
    const next = addSample(meter, "1/1/1", SPEED_WINDOW_MS + 1000, 40);
    expect(next.samples).toEqual([
      { t: 2000, chars: 20 },
      { t: SPEED_WINDOW_MS, chars: 30 },
      { t: SPEED_WINDOW_MS + 1000, chars: 40 },
    ]);
  });
});

describe("charsPerSecond", () => {
  it("is null with no samples, since the first delta alone is no sample", () => {
    expect(charsPerSecond(null)).toBeNull();
    expect(charsPerSecond(meterOf([[1000, 50]]))).toBeNull();
  });

  it("is null while the span from the first delta to the last sample is under a second", () => {
    const short = meterOf([
      [1000, 1],
      [1000 + MIN_SPEED_SPAN_MS - 1, 100],
    ]);
    expect(charsPerSecond(short)).toBeNull();

    const enough = addSample(short, "1/1/1", 1000 + MIN_SPEED_SPAN_MS, 100);
    expect(charsPerSecond(enough)).toBe(200);
  });

  it("divides the characters after the first delta by the span from it to the last sample", () => {
    const meter = meterOf([
      [1000, 5],
      [2000, 100],
      [3000, 100],
    ]);
    // 200 characters over the two seconds from the first delta to the last; the first delta's 5 are not counted.
    expect(charsPerSecond(meter)).toBe(100);
  });

  it("measures over the last minute only, so an old burst no longer counts", () => {
    const meter = meterOf([
      [0, 1],
      [1000, 10_000],
      [SPEED_WINDOW_MS, 60],
      [SPEED_WINDOW_MS + 1000, 60],
    ]);
    // The window runs from 1000 to 61000 ms, and only the 120 characters after the burst are in it: 120 over 60 s.
    expect(charsPerSecond(meter)).toBe(2);
  });

  it("ends at the last sample, so a silent tail after it does not lower the speed", () => {
    // The meter has no clock: nothing after its last sample is measured, which is why a tool call's silent arguments
    // do not count as slow decoding.
    const meter = meterOf([
      [1000, 1],
      [2000, 100],
      [3000, 100],
    ]);
    expect(charsPerSecond(meter)).toBe(100);
  });
});

describe("charsPerToken", () => {
  it("uses the default until the run has a calibration", () => {
    expect(charsPerToken(undefined)).toBe(DEFAULT_CHARS_PER_TOKEN);
    expect(charsPerToken({ chars: 0, tokens: 0 })).toBe(DEFAULT_CHARS_PER_TOKEN);
    expect(charsPerToken({ chars: 0, tokens: 10 })).toBe(DEFAULT_CHARS_PER_TOKEN);
    expect(charsPerToken({ chars: 300, tokens: 0 })).toBe(DEFAULT_CHARS_PER_TOKEN);
  });

  it("is the calibrated characters per token", () => {
    expect(charsPerToken({ chars: 300, tokens: 100 })).toBe(3);
  });
});
