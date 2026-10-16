import type { LiveViewerEvent } from "./events.js";

// The game view's no-signal rule, kept pure so the page's reset is unit-tested. A frame, or a frame_idle that says the
// screen is unchanged, counts as the game still being on the screen.

// The game view says "No signal" when nothing has come from the game for this long.
export const SIGNAL_AFTER_MS = 3000;

// Whether the game view says "No signal". lastSeenAt is 0 before anything arrived; the page's start counts then.
export function signalLost(now: number, lastSeenAt: number, startedAt: number): boolean {
  const since = lastSeenAt === 0 ? startedAt : lastSeenAt;
  return now - since > SIGNAL_AFTER_MS;
}

// The time the game was last seen: a frame_idle resets it to now, any other event leaves it as it was.
export function lastSignalAt(lastSeenAt: number, event: LiveViewerEvent, now: number): number {
  return event.type === "frame_idle" ? now : lastSeenAt;
}
