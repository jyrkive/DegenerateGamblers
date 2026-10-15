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

  it("rejects an unknown command, an unknown option and a non-positive time scale", () => {
    expect(() => parseCliArgs(["explode"])).toThrow(/unknown command/);
    expect(() => parseCliArgs(["launch", "--nope"])).toThrow(/unknown option/);
    expect(() => parseCliArgs(["launch", "--time-scale", "0"])).toThrow(/positive number/);
    expect(() => parseCliArgs(["launch", "--profile"])).toThrow(/needs a value/);
  });
});
