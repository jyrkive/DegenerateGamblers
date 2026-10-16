import { describe, expect, it } from "vitest";
import { resolveLaunchConfig } from "./config.js";
import { buildGameArgs } from "./game-args.js";

describe("buildGameArgs", () => {
  it("passes engine args before -- and the harness port after it", () => {
    expect(buildGameArgs({ windowed: true, headless: false, timeScale: undefined }, 5555)).toEqual([
      "--windowed",
      "--",
      "--harness-port=5555",
    ]);
  });

  it("adds headless and time scale before the separator", () => {
    expect(buildGameArgs({ windowed: false, headless: true, timeScale: 4 }, 6001)).toEqual([
      "--headless",
      "--time-scale",
      "4",
      "--",
      "--harness-port=6001",
    ]);
  });

  it("adds both flags when windowed and headless are both set", () => {
    expect(buildGameArgs({ windowed: true, headless: true, timeScale: 0.5 }, 7000)).toEqual([
      "--windowed",
      "--headless",
      "--time-scale",
      "0.5",
      "--",
      "--harness-port=7000",
    ]);
  });
});

describe("resolveLaunchConfig", () => {
  it("fills in the documented defaults", () => {
    const config = resolveLaunchConfig();
    expect(config).toMatchObject({
      installDir: "E:\\SteamLibrary\\steamapps\\common\\Dungeons & Degenerate Gamblers",
      launchDir: "E:\\DegenerateGamblers\\Launch",
      profile: "default",
      windowed: true,
      headless: false,
      timeScale: undefined,
      connectTimeoutMs: 60_000,
    });
  });

  it("rejects profile names that would break the override.cfg quoting", () => {
    expect(() => resolveLaunchConfig({ profile: 'bad"name' })).toThrow(/invalid profile/);
  });
});

describe("buildGameArgs with the dev flag", () => {
  it("passes --harness-dev after the harness port only when dev is set", () => {
    expect(buildGameArgs({ windowed: true, headless: false, timeScale: undefined, dev: true }, 5555)).toEqual([
      "--windowed",
      "--",
      "--harness-port=5555",
      "--harness-dev",
    ]);
    expect(buildGameArgs({ windowed: true, headless: false, timeScale: undefined, dev: false }, 5555)).not.toContain(
      "--harness-dev",
    );
  });
});
