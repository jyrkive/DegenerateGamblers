import { describe, expect, it } from "vitest";
import { parseCliArgs } from "./args.js";

describe("parseCliArgs", () => {
  it("returns help when no command is given", () => {
    expect(parseCliArgs([])).toEqual({ kind: "help" });
  });

  it("parses launch with profile and time scale", () => {
    expect(parseCliArgs(["launch", "--profile", "dev", "--time-scale", "2.5"])).toEqual({
      kind: "launch",
      options: { profile: "dev", timeScale: 2.5 },
    });
  });

  it("turns windowed off when headless is requested", () => {
    expect(parseCliArgs(["launch", "--headless"])).toEqual({
      kind: "launch",
      options: { headless: true, windowed: false },
    });
  });

  it("parses launch with a fresh profile", () => {
    expect(parseCliArgs(["launch", "--fresh"])).toEqual({
      kind: "launch",
      options: { freshProfile: true },
    });
  });

  it("parses smoke with its defaults", () => {
    expect(parseCliArgs(["smoke"])).toEqual({
      kind: "smoke",
      options: {
        profile: "smoke",
        fresh: false,
        maxDecisions: 200,
        timeScale: 4,
        animationSpeed: 3,
        headless: false,
        policy: "first",
        seed: undefined,
      },
    });
  });

  it("parses every smoke flag", () => {
    expect(
      parseCliArgs([
        "smoke",
        "--profile",
        "run1",
        "--fresh",
        "--max-decisions",
        "50",
        "--time-scale",
        "8",
        "--animation-speed",
        "1.5",
        "--headless",
        "--policy",
        "random",
        "--seed",
        "42",
      ]),
    ).toEqual({
      kind: "smoke",
      options: {
        profile: "run1",
        fresh: true,
        maxDecisions: 50,
        timeScale: 8,
        animationSpeed: 1.5,
        headless: true,
        policy: "random",
        seed: 42,
      },
    });
  });

  it("accepts seed 0 and rejects an unknown policy or a bad seed", () => {
    expect(parseCliArgs(["smoke", "--seed", "0"])).toMatchObject({ options: { seed: 0 } });
    expect(() => parseCliArgs(["smoke", "--policy", "greedy"])).toThrow(/--policy must be one of first, random/);
    expect(() => parseCliArgs(["smoke", "--seed", "-1"])).toThrow(/whole number of 0 or more/);
    expect(() => parseCliArgs(["smoke", "--seed", "1.5"])).toThrow(/whole number of 0 or more/);
    expect(() => parseCliArgs(["smoke", "--seed"])).toThrow(/needs a value/);
  });

  it("rejects an unknown command, an unknown option and bad numbers", () => {
    expect(() => parseCliArgs(["explode"])).toThrow(/unknown command/);
    expect(() => parseCliArgs(["launch", "--nope"])).toThrow(/unknown option/);
    expect(() => parseCliArgs(["smoke", "--nope"])).toThrow(/unknown option/);
    expect(() => parseCliArgs(["launch", "--time-scale", "0"])).toThrow(/positive number/);
    expect(() => parseCliArgs(["launch", "--profile"])).toThrow(/needs a value/);
  });

  it("rejects a max-decisions value that is not a positive whole number", () => {
    expect(() => parseCliArgs(["smoke", "--max-decisions", "2.5"])).toThrow(/whole number/);
    expect(() => parseCliArgs(["smoke", "--max-decisions", "0"])).toThrow(/positive number/);
    expect(() => parseCliArgs(["smoke", "--max-decisions"])).toThrow(/needs a value/);
  });
});
