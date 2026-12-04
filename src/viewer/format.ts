// Pure formatting helpers for the viewer page. They have no DOM or Node dependencies, so the tests run them directly.

// The game's base resolution. The game is drawn at a whole-number multiple of this size, never a fractional one.
export const GAME_WIDTH = 640;
export const GAME_HEIGHT = 360;
// Room kept beside the game for the feed, and below it for the status row and the decision panel.
export const SIDE_ROOM_PX = 480;
export const BELOW_ROOM_PX = 120;

// A duration as m:ss, or h:mm:ss from one hour on.
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const ss = String(seconds).padStart(2, "0");
  if (hours > 0) {
    return `${String(hours)}:${String(minutes).padStart(2, "0")}:${ss}`;
  }
  return `${String(minutes)}:${ss}`;
}

// Whole seconds for a short wait, as in "thinking… 12s".
export function formatSeconds(ms: number): string {
  return `${String(Math.max(0, Math.floor(ms / 1000)))}s`;
}

// A count with thousands separators, in English digits whatever the browser locale.
export function formatCount(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

// A token count in a compact form: 950, 12.3k, 4.56M.
export function formatTokens(value: number): string {
  if (value < 1000) {
    return String(Math.round(value));
  }
  if (value < 1_000_000) {
    return `${(value / 1000).toFixed(1)}k`;
  }
  return `${(value / 1_000_000).toFixed(2)}M`;
}

// A decode speed as "~85 tok/s". Below 10 tokens a second it keeps one decimal, as "~7.5 tok/s".
export function formatSpeed(tokensPerSecond: number): string {
  const value = tokensPerSecond < 10 ? tokensPerSecond.toFixed(1) : String(Math.round(tokensPerSecond));
  return `~${value} tok/s`;
}

// The part of a whole as a whole percentage. A zero whole has no percentage and shows a dash.
export function formatPercent(part: number, whole: number): string {
  if (whole <= 0) {
    return "–";
  }
  return `${String(Math.round((part / whole) * 100))}%`;
}

// The context used: the last prompt's tokens as a share of the summary threshold. Zero when there is no threshold.
export function contextPercent(lastPromptTokens: number, summarizeAtTokens: number): number {
  if (summarizeAtTokens <= 0) {
    return 0;
  }
  return Math.round((lastPromptTokens / summarizeAtTokens) * 100);
}

// The clock time of a unix millisecond timestamp, in local time as HH:MM:SS.
export function clockTime(t: number): string {
  const date = new Date(t);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

// The largest whole-number scale at which the 640×360 game fits the given box. Below 1 (a box smaller than the
// game) the scale is 1, so the picture is never resampled to a fraction.
export function gameScale(viewportWidth: number, viewportHeight: number, headerHeight: number): number {
  const byWidth = Math.floor((viewportWidth - SIDE_ROOM_PX) / GAME_WIDTH);
  const byHeight = Math.floor((viewportHeight - headerHeight - BELOW_ROOM_PX) / GAME_HEIGHT);
  const scale = Math.min(byWidth, byHeight);
  return Number.isFinite(scale) && scale >= 1 ? scale : 1;
}
