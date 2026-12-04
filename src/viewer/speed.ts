// The decode speed of a request in progress, estimated from the characters streamed for it. No backend reports the tokens of
// a reply mid-stream, so the page counts characters and converts them to tokens with the run's own calibration (feed.ts). It
// is pure: no DOM or Node dependencies, so the tests run it directly.

// The window the speed is measured over: the last minute of the request's streamed text.
export const SPEED_WINDOW_MS = 60_000;
// A speed needs at least this much time between its first and last sample; a shorter span is too noisy to show.
export const MIN_SPEED_SPAN_MS = 1000;
// The characters per token when the run has no calibration yet. English text runs about four characters to a token.
export const DEFAULT_CHARS_PER_TOKEN = 4;

export interface SpeedSample {
  t: number;
  chars: number;
}

// The streamed characters of one HTTP attempt of a request. `key` identifies the attempt, `startT` is when it began, and
// `samples` are the deltas after its first one, in order, within the window.
export interface SpeedMeter {
  key: string;
  startT: number;
  samples: readonly SpeedSample[];
}

// A delta of the meter's attempt adds its characters, and a delta of any other attempt starts a new meter. The first delta
// of an attempt only marks its start, so its text is not counted. A page that connects mid-request is sent all the text
// streamed so far as one merged delta (hub.snapshot), and counting that would make it look as if it arrived at once.
export function addSample(meter: SpeedMeter | null, key: string, t: number, chars: number): SpeedMeter {
  if (meter?.key !== key) {
    return { key, startT: t, samples: [] };
  }
  const kept = meter.samples.filter((sample) => sample.t > t - SPEED_WINDOW_MS);
  return { ...meter, samples: [...kept, { t, chars }] };
}

// The characters per second over the window that ends at the last sample. The end is the last sample's time, not the wall
// clock: a tool call's arguments stream without text, and that silence is not slow decoding. Null with no samples, or when
// the span is shorter than MIN_SPEED_SPAN_MS.
export function charsPerSecond(meter: SpeedMeter | null): number | null {
  const last = meter?.samples.at(-1);
  if (meter === null || last === undefined) {
    return null;
  }
  const end = last.t;
  const from = Math.max(meter.startT, end - SPEED_WINDOW_MS);
  if (end - from < MIN_SPEED_SPAN_MS) {
    return null;
  }
  let chars = 0;
  for (const sample of meter.samples) {
    if (sample.t > from) {
      chars += sample.chars;
    }
  }
  return chars / ((end - from) / 1000);
}

// The characters a token takes, as the run has measured it so far. The default when there is no calibration yet, or when
// either figure is zero.
export interface TokenCalibration {
  chars: number;
  tokens: number;
}

export function charsPerToken(calibration: TokenCalibration | undefined): number {
  if (calibration === undefined || calibration.chars === 0 || calibration.tokens === 0) {
    return DEFAULT_CHARS_PER_TOKEN;
  }
  return calibration.chars / calibration.tokens;
}
