// Gap-free playback gating for one streamed speech line.
//
// Qwen3-TTS packets carry no progress or total length (only an index and is_final), and generation runs
// slower than realtime here, so playing packets as they arrive gaps. The page therefore buffers packets
// and starts the alert and playback only when generation is estimated, with a stacked set of conservative
// factors, to finish before playback would end (the ~99.9% criterion): the remaining generation time is
// projected from an upper estimate of the clip length at a discounted observed generation rate, and must
// fit inside a lower estimate of the playback window. The final packet always starts playback: by then
// generation is complete and every packet is buffered. Estimates are deliberately stacked against
// starting early; in the worst case playback starts at the final packet and the alert is simply late.

export const ESTIMATED_CHARS_PER_SECOND = 13;

const UPPER_DURATION_FACTOR = 1.2;
const LOWER_DURATION_FACTOR = 0.9;
const RATE_FACTOR = 0.8;
const MIN_ELAPSED_MS = 750;
const MIN_AFTER_FIRST_SECONDS = 0.7;

export function estimateDurationSeconds(text: string): number {
  return Math.max(1, text.trim().length) / ESTIMATED_CHARS_PER_SECOND;
}

export class StreamReadiness {
  private readonly estimatedSeconds: number;
  private bufferedSeconds = 0;
  private firstSeconds = 0;
  private firstAtMs: number | null = null;
  private packets = 0;

  constructor(text: string) {
    this.estimatedSeconds = estimateDurationSeconds(text);
  }

  // Records one buffered packet (its audio duration in seconds) and says whether playback may start.
  observe(seconds: number, nowMs: number, final: boolean): boolean {
    if (this.packets === 0) {
      this.firstSeconds = seconds;
      this.firstAtMs = nowMs;
    }
    this.packets += 1;
    this.bufferedSeconds += seconds;
    if (final) {
      return true;
    }
    return this.ready(nowMs);
  }

  private ready(nowMs: number): boolean {
    if (this.firstAtMs === null) {
      return false;
    }
    const elapsedMs = nowMs - this.firstAtMs;
    if (elapsedMs >= MIN_ELAPSED_MS) {
      const afterFirstSeconds = this.bufferedSeconds - this.firstSeconds;
      if (afterFirstSeconds >= MIN_AFTER_FIRST_SECONDS) {
        // Generation rate measured between packets (the first packet's audio was made before it landed).
        const rate = afterFirstSeconds / (elapsedMs / 1000);
        if (rate > 0) {
          const upper = Math.max(this.bufferedSeconds, this.estimatedSeconds * UPPER_DURATION_FACTOR);
          const lower = Math.max(this.bufferedSeconds, this.estimatedSeconds * LOWER_DURATION_FACTOR);
          const finishInSeconds = (upper - this.bufferedSeconds) / (rate * RATE_FACTOR);
          return !(finishInSeconds - lower > 0);
        }
      }
    }
    return false;
  }
}
