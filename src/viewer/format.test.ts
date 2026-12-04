import { describe, expect, it } from "vitest";
import {
  clockTime,
  contextPercent,
  formatCount,
  formatDuration,
  formatPercent,
  formatSeconds,
  formatSpeed,
  formatTokens,
  GAME_HEIGHT,
  BELOW_ROOM_PX,
  GAME_WIDTH,
  gameScale,
  SIDE_ROOM_PX,
} from "./format.js";

describe("formatDuration", () => {
  it("shows minutes and seconds, and hours from one hour on", () => {
    expect(formatDuration(0)).toBe("0:00");
    expect(formatDuration(65_900)).toBe("1:05");
    expect(formatDuration(3_725_000)).toBe("1:02:05");
    expect(formatDuration(-5)).toBe("0:00");
  });

  it("formats a short wait in whole seconds", () => {
    expect(formatSeconds(12_999)).toBe("12s");
  });
});

describe("count, token and percentage figures", () => {
  it("groups counts in English digits", () => {
    expect(formatCount(12_345)).toBe("12,345");
  });

  it("shortens token counts", () => {
    expect(formatTokens(950)).toBe("950");
    expect(formatTokens(12_345)).toBe("12.3k");
    expect(formatTokens(4_560_000)).toBe("4.56M");
  });

  it("gives a share as a percentage, and a dash for a zero whole", () => {
    expect(formatPercent(1, 3)).toBe("33%");
    expect(formatPercent(0, 0)).toBe("–");
  });

  it("measures the context used against the summary threshold", () => {
    expect(contextPercent(131_072, 262_144)).toBe(50);
    expect(contextPercent(10, 0)).toBe(0);
  });
});

describe("clockTime", () => {
  it("shows local time as HH:MM:SS", () => {
    expect(clockTime(new Date(2026, 9, 16, 8, 5, 3).getTime())).toBe("08:05:03");
  });
});

describe("gameScale", () => {
  it("picks the largest whole scale that leaves the feed and the room below the game", () => {
    expect(gameScale(1920, 1080, 64)).toBe(2);
    expect(gameScale(1920, 950, 64)).toBe(2);
    expect(gameScale(2560, 1440, 64)).toBe(3);
    expect(gameScale(3840, 2160, 64)).toBe(5);
  });

  it("gives 1 when the window is too small for a second step", () => {
    expect(gameScale(1280, 720, 64)).toBe(1);
    expect(gameScale(1920, 800, 64)).toBe(1);
    expect(gameScale(1100, 800, 64)).toBe(1);
    expect(gameScale(Number.NaN, 100, 64)).toBe(1);
  });

  it("never returns a scale whose game does not fit the room it is given", () => {
    const sizes: [number, number, number][] = [
      [1920, 1080, 64],
      [1921, 1081, 70],
      [2560, 1440, 64],
      [3000, 1600, 80],
    ];
    for (const [width, height, header] of sizes) {
      const scale = gameScale(width, height, header);
      expect(scale).toBeGreaterThanOrEqual(1);
      if (scale >= 2) {
        expect(scale * GAME_WIDTH).toBeLessThanOrEqual(width - SIDE_ROOM_PX);
        expect(scale * GAME_HEIGHT).toBeLessThanOrEqual(height - header - BELOW_ROOM_PX);
      }
    }
  });
});

describe("formatSpeed", () => {
  it("shows a speed of ten tokens a second or more as a whole number", () => {
    expect(formatSpeed(85.4)).toBe("~85 tok/s");
    expect(formatSpeed(10)).toBe("~10 tok/s");
  });

  it("keeps one decimal below ten tokens a second", () => {
    expect(formatSpeed(7.5)).toBe("~7.5 tok/s");
    expect(formatSpeed(0)).toBe("~0.0 tok/s");
  });
});
