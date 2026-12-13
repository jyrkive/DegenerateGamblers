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
      viewer: { enabled: true, port: undefined },
    });
  });

  it("turns windowed off when headless is requested", () => {
    expect(parseCliArgs(["launch", "--headless"])).toEqual({
      kind: "launch",
      options: { headless: true, windowed: false },
      viewer: { enabled: true, port: undefined },
    });
  });

  it("parses launch with a fresh profile", () => {
    expect(parseCliArgs(["launch", "--fresh"])).toEqual({
      kind: "launch",
      options: { freshProfile: true },
      viewer: { enabled: true, port: undefined },
    });
  });

  it("turns the live viewer on for launch by default, on the port from config unless --viewer-port is given", () => {
    expect(parseCliArgs(["launch"])).toEqual({ kind: "launch", options: {}, viewer: { enabled: true, port: undefined } });
    expect(parseCliArgs(["launch", "--viewer-port", "47810"])).toEqual({
      kind: "launch",
      options: {},
      viewer: { enabled: true, port: 47810 },
    });
  });

  it("turns the viewer off with --no-viewer", () => {
    expect(parseCliArgs(["launch", "--no-viewer"])).toEqual({
      kind: "launch",
      options: {},
      viewer: { enabled: false, port: undefined },
    });
  });

  it("rejects a viewer port that is not a port number, and --viewer-port with --no-viewer", () => {
    expect(() => parseCliArgs(["launch", "--viewer-port"])).toThrow(/needs a value/);
    expect(() => parseCliArgs(["launch", "--viewer-port", "0"])).toThrow(/--viewer-port must be a positive number/);
    expect(() => parseCliArgs(["launch", "--viewer-port", "2.5"])).toThrow(/--viewer-port must be a whole number/);
    expect(() => parseCliArgs(["launch", "--viewer-port", "70000"])).toThrow(/--viewer-port must be at most 65535/);
    expect(() => parseCliArgs(["launch", "--viewer-port", "47810", "--no-viewer"])).toThrow(/cannot be used together/);
    expect(() => parseCliArgs(["launch", "--no-viewer", "--viewer-port", "47810"])).toThrow(/cannot be used together/);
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

describe("parseCliArgs for dev launches and event tests", () => {
  it("turns on the dev methods only for launch --dev", () => {
    expect(parseCliArgs(["launch", "--dev"])).toEqual({
      kind: "launch",
      options: { dev: true },
      viewer: { enabled: true, port: undefined },
    });
    expect(() => parseCliArgs(["smoke", "--dev"])).toThrow(/unknown option "--dev"/);
  });

  it("accepts the explore policy for smoke", () => {
    expect(parseCliArgs(["smoke", "--policy", "explore"])).toMatchObject({ options: { policy: "explore" } });
  });

  it("parses event-test with its defaults", () => {
    expect(parseCliArgs(["event-test", "--room", "event_sofa_sleeper"])).toEqual({
      kind: "event-test",
      options: {
        room: "event_sofa_sleeper",
        chips: undefined,
        addCards: [],
        addFoilCards: [],
        addCharms: [],
        timeScale: 4,
        animationSpeed: 3,
        policy: "explore",
        seed: undefined,
      },
    });
  });

  it("parses every event-test flag", () => {
    expect(
      parseCliArgs([
        "event-test",
        "--room",
        "event_card_printer",
        "--chips",
        "500",
        "--add-card",
        "305",
        "--add-card",
        "305",
        "--add-foil-card",
        "152",
        "--add-charm",
        "51",
        "--add-charm",
        "31",
        "--time-scale",
        "1",
        "--animation-speed",
        "1.5",
        "--policy",
        "first",
        "--seed",
        "9",
      ]),
    ).toEqual({
      kind: "event-test",
      options: {
        room: "event_card_printer",
        chips: 500,
        addCards: ["305", "305"],
        addFoilCards: ["152"],
        addCharms: [51, 31],
        timeScale: 1,
        animationSpeed: 1.5,
        policy: "first",
        seed: 9,
      },
    });
  });

  it("runs event-test at real speed when asked to", () => {
    expect(
      parseCliArgs(["event-test", "--room", "x", "--time-scale", "1", "--animation-speed", "1"]),
    ).toMatchObject({ options: { timeScale: 1, animationSpeed: 1 } });
  });

  it("rejects a non-positive event-test speed", () => {
    expect(() => parseCliArgs(["event-test", "--room", "x", "--time-scale", "0"])).toThrow(/positive number/);
    expect(() => parseCliArgs(["event-test", "--room", "x", "--animation-speed", "-1"])).toThrow(/positive number/);
  });

  it("rejects an event-test card id that is not three digits", () => {
    expect(() => parseCliArgs(["event-test", "--room", "x", "--add-card", "RSVP"])).toThrow(/three-digit card id/);
    expect(() => parseCliArgs(["event-test", "--room", "x", "--add-foil-card", "RSVP"])).toThrow(/three-digit card id/);
  });

  it("rejects an event-test charm id that is not a whole number", () => {
    expect(() => parseCliArgs(["event-test", "--room", "x", "--add-charm", "51.5"])).toThrow(/whole number/);
    expect(() => parseCliArgs(["event-test", "--room", "x", "--add-charm", "-1"])).toThrow();
  });

  it("rejects an event test without a room, a negative chip count and an unknown flag", () => {
    expect(() => parseCliArgs(["event-test"])).toThrow(/needs --room/);
    expect(() => parseCliArgs(["event-test", "--room", "x", "--chips", "-5"])).toThrow(/whole number of 0 or more/);
    expect(() => parseCliArgs(["event-test", "--room", "x", "--dev"])).toThrow(/unknown option "--dev"/);
  });
});

describe("parseCliArgs agent", () => {
  it("uses the defaults when no flag is given", () => {
    expect(parseCliArgs(["agent"])).toEqual({
      kind: "agent",
      options: {
        configPath: undefined,
        runs: 1,
        profile: undefined,
        maxDecisions: undefined,
        stubModel: undefined,
        seed: undefined,
      },
    });
  });

  it("parses every agent flag", () => {
    expect(
      parseCliArgs([
        "agent",
        "--config",
        "my.json",
        "--runs",
        "3",
        "--profile",
        "trial_1",
        "--max-decisions",
        "150",
        "--stub-model",
        "random",
        "--seed",
        "7",
      ]),
    ).toEqual({
      kind: "agent",
      options: {
        configPath: "my.json",
        runs: 3,
        profile: "trial_1",
        maxDecisions: 150,
        stubModel: "random",
        seed: 7,
      },
    });
  });

  it("rejects --seed without --stub-model random, an unknown stub kind, and --dev", () => {
    expect(() => parseCliArgs(["agent", "--seed", "7"])).toThrow(/--seed needs --stub-model random/);
    expect(() => parseCliArgs(["agent", "--stub-model", "smart"])).toThrow(/--stub-model must be one of/);
    expect(() => parseCliArgs(["agent", "--dev"])).toThrow(/unknown option "--dev"/);
  });

  it("parses --continue with a run id, without one, and before another flag", () => {
    expect(parseCliArgs(["agent", "--continue", "20261206T101010Z-1"])).toMatchObject({
      kind: "agent",
      options: { continueRun: "20261206T101010Z-1" },
    });
    expect(parseCliArgs(["agent", "--continue"])).toMatchObject({
      kind: "agent",
      options: { continueRun: null },
    });
    expect(parseCliArgs(["agent", "--continue", "--runs", "1"])).toMatchObject({
      kind: "agent",
      options: { continueRun: null, runs: 1 },
    });
  });

  it("leaves continueRun unset when --continue is not given", () => {
    const parsed = parseCliArgs(["agent"]);
    expect(parsed.kind === "agent" && "continueRun" in parsed.options).toBe(false);
  });
});

describe("parseCliArgs view", () => {
  it("takes the run id and an optional port", () => {
    expect(parseCliArgs(["view", "20261016T083003Z-1"])).toEqual({
      kind: "view",
      options: { run: "20261016T083003Z-1", port: undefined },
    });
    expect(parseCliArgs(["view", "smoke-2026-10-16T08-30-03.123Z", "--port", "47801"])).toEqual({
      kind: "view",
      options: { run: "smoke-2026-10-16T08-30-03.123Z", port: 47801 },
    });
  });

  it("rejects a missing run, an extra argument, an unknown option and a bad port", () => {
    expect(() => parseCliArgs(["view"])).toThrow(/needs a run id/);
    expect(() => parseCliArgs(["view", "a", "b"])).toThrow(/unexpected argument/);
    expect(() => parseCliArgs(["view", "a", "--fast"])).toThrow(/unknown option/);
    expect(() => parseCliArgs(["view", "a", "--port", "70000"])).toThrow(/65535/);
  });
});

describe("parseCliArgs runs and import-logs", () => {
  it("parses runs list and import-logs", () => {
    expect(parseCliArgs(["runs", "list"])).toEqual({ kind: "runs-list" });
    expect(parseCliArgs(["import-logs"])).toEqual({ kind: "import-logs" });
  });

  it("parses runs export with and without an output folder", () => {
    expect(parseCliArgs(["runs", "export", "run-1"])).toEqual({
      kind: "runs-export",
      runId: "run-1",
      outDir: undefined,
    });
    expect(parseCliArgs(["runs", "export", "run-1", "--out", "E:/exports/run-1"])).toEqual({
      kind: "runs-export",
      runId: "run-1",
      outDir: "E:/exports/run-1",
    });
  });

  it("rejects a runs command without a known action, a missing run id and extra arguments", () => {
    expect(() => parseCliArgs(["runs"])).toThrow(/runs needs an action/);
    expect(() => parseCliArgs(["runs", "delete", "run-1"])).toThrow(/runs needs an action/);
    expect(() => parseCliArgs(["runs", "export"])).toThrow(/needs a run id/);
    expect(() => parseCliArgs(["runs", "export", "a", "b"])).toThrow(/unexpected argument/);
    expect(() => parseCliArgs(["runs", "export", "a", "--out"])).toThrow(/needs a value/);
    expect(() => parseCliArgs(["runs", "list", "extra"])).toThrow(/takes no arguments/);
    expect(() => parseCliArgs(["import-logs", "extra"])).toThrow(/takes no arguments/);
  });
});

describe("parseCliArgs perf", () => {
  it("takes the run id", () => {
    expect(parseCliArgs(["perf", "run-1"])).toEqual({ kind: "perf", runId: "run-1" });
  });

  it("rejects a missing run id, an option in its place and extra arguments", () => {
    expect(() => parseCliArgs(["perf"])).toThrow(/perf needs a run id/);
    expect(() => parseCliArgs(["perf", "--port"])).toThrow(/perf needs a run id/);
    expect(() => parseCliArgs(["perf", "a", "b"])).toThrow(/unexpected argument/);
  });
});

describe("parseCliArgs replay-decision", () => {
  it("uses the defaults: a run id, --seq, and all three variants once", () => {
    expect(parseCliArgs(["replay-decision", "20261028T161055Z-1", "--seq", "558"])).toEqual({
      kind: "replay-decision",
      options: {
        runId: "20261028T161055Z-1",
        seq: 558,
        variants: ["fresh", "summary", "full"],
        repeat: 1,
        outPath: undefined,
        dryRun: false,
        savePrompts: false,
        withMemory: false,
      },
    });
  });

  it("parses every flag and keeps the variant order, dropping a repeated name", () => {
    expect(
      parseCliArgs([
        "replay-decision",
        "run-1",
        "--seq",
        "12",
        "--variants",
        "full, fresh,full",
        "--repeat",
        "3",
        "--out",
        "E:/reports/run-1.json",
        "--dry-run",
        "--save-prompts",
        "--with-memory",
      ]),
    ).toEqual({
      kind: "replay-decision",
      options: {
        runId: "run-1",
        seq: 12,
        variants: ["full", "fresh"],
        repeat: 3,
        outPath: "E:/reports/run-1.json",
        dryRun: true,
        savePrompts: true,
        withMemory: true,
      },
    });
  });

  it("rejects a missing run id, a missing seq, an unknown variant and bad numbers", () => {
    expect(() => parseCliArgs(["replay-decision", "--seq", "1"])).toThrow(/needs a run id/);
    expect(() => parseCliArgs(["replay-decision", "run-1"])).toThrow(/needs --seq/);
    expect(() => parseCliArgs(["replay-decision", "run-1", "--seq", "1", "--variants", "long"])).toThrow(
      /--variants must list/,
    );
    expect(() => parseCliArgs(["replay-decision", "run-1", "--seq", "1", "--variants", ","])).toThrow(/at least one/);
    expect(() => parseCliArgs(["replay-decision", "run-1", "--seq", "0"])).toThrow(/positive number/);
    expect(() => parseCliArgs(["replay-decision", "run-1", "--seq", "1", "--repeat", "0"])).toThrow(/positive number/);
    expect(() => parseCliArgs(["replay-decision", "run-1", "--seq", "1", "--nope"])).toThrow(/unknown option/);
    expect(() => parseCliArgs(["replay-decision", "run-1", "run-2", "--seq", "1"])).toThrow(/unexpected argument/);
  });
});

describe("parseCliArgs memory", () => {
  it("parses memory list and memory clear", () => {
    expect(parseCliArgs(["memory", "list"])).toEqual({ kind: "memory-list" });
    expect(parseCliArgs(["memory", "clear"])).toEqual({ kind: "memory-clear" });
  });

  it("parses memory view with an optional port", () => {
    expect(parseCliArgs(["memory", "view"])).toEqual({ kind: "memory-view", options: { port: undefined } });
    expect(parseCliArgs(["memory", "view", "--port", "9000"])).toEqual({ kind: "memory-view", options: { port: 9000 } });
    expect(() => parseCliArgs(["memory", "view", "--port"])).toThrow(/needs a value/);
    expect(() => parseCliArgs(["memory", "view", "--port", "70000"])).toThrow(/at most 65535/);
    expect(() => parseCliArgs(["memory", "view", "extra"])).toThrow(/unknown option/);
  });

  it("parses memory delete with one or more paths", () => {
    expect(parseCliArgs(["memory", "delete", "events/trade_offer"])).toEqual({
      kind: "memory-delete",
      paths: ["events/trade_offer"],
    });
    expect(parseCliArgs(["memory", "delete", "cards/gold_card", "cards/trump_card"])).toEqual({
      kind: "memory-delete",
      paths: ["cards/gold_card", "cards/trump_card"],
    });
  });

  it("rejects memory delete without a path, and with an option", () => {
    expect(() => parseCliArgs(["memory", "delete"])).toThrow(/needs at least one memory path/);
    expect(() => parseCliArgs(["memory", "delete", "--all"])).toThrow(/unknown option/);
  });

  it("parses memory link with a path and a target", () => {
    expect(parseCliArgs(["memory", "link", "shops/slot_machine", "events/slot_machine"])).toEqual({
      kind: "memory-link",
      path: "shops/slot_machine",
      target: "events/slot_machine",
    });
  });

  it("rejects memory link with the wrong number of paths, or with an option", () => {
    expect(() => parseCliArgs(["memory", "link", "shops/slot_machine"])).toThrow(/memory link takes two paths/);
    expect(() => parseCliArgs(["memory", "link", "a", "b", "c"])).toThrow(/got 3 arguments/);
    expect(() => parseCliArgs(["memory", "link", "--force", "b"])).toThrow(/unknown option/);
  });

  it("names memory link among the actions when the action is unknown", () => {
    expect(() => parseCliArgs(["memory", "move"])).toThrow(/memory link <path> <target>/);
  });

  it("rejects a memory command without a known action, and extra arguments", () => {
    expect(() => parseCliArgs(["memory"])).toThrow(/memory needs an action/);
    expect(() => parseCliArgs(["memory", "list", "extra"])).toThrow(/takes no arguments/);
  });
});

describe("parseCliArgs repl", () => {
  it("parses list and clear, with an optional database", () => {
    expect(parseCliArgs(["repl", "list"])).toEqual({ kind: "repl-list", database: undefined });
    expect(parseCliArgs(["repl", "clear", "--database", "data/other.sqlite"])).toEqual({
      kind: "repl-clear",
      database: "data/other.sqlite",
    });
  });

  it("parses show and forget with one name", () => {
    expect(parseCliArgs(["repl", "show", "helper"])).toEqual({ kind: "repl-show", name: "helper", database: undefined });
    expect(parseCliArgs(["repl", "forget", "helper", "--database", "x.sqlite"])).toEqual({
      kind: "repl-forget",
      name: "helper",
      database: "x.sqlite",
    });
  });

  it("reads the database from --config, and rejects --config with --database", () => {
    expect(parseCliArgs(["repl", "list", "--config", "config/agent.json"])).toEqual({
      kind: "repl-list",
      database: undefined,
      configPath: "config/agent.json",
    });
    expect(parseCliArgs(["repl", "forget", "helper", "--config", "config/agent.json"])).toEqual({
      kind: "repl-forget",
      name: "helper",
      database: undefined,
      configPath: "config/agent.json",
    });
    expect(() => parseCliArgs(["repl", "clear", "--config", "a.json", "--database", "b.sqlite"])).toThrow(
      /takes --database or --config, not both/,
    );
    expect(() => parseCliArgs(["repl", "show", "helper", "--config"])).toThrow(/--config needs a value/);
  });

  it("rejects a repl command without an action, a missing or extra name, and unknown options", () => {
    expect(() => parseCliArgs(["repl"])).toThrow(/repl needs an action/);
    expect(() => parseCliArgs(["repl", "show"])).toThrow(/repl show takes one name/);
    expect(() => parseCliArgs(["repl", "forget", "a", "b"])).toThrow(/repl forget takes one name/);
    expect(() => parseCliArgs(["repl", "list", "extra"])).toThrow(/repl list takes no name/);
    expect(() => parseCliArgs(["repl", "list", "--port", "1"])).toThrow(/unknown option/);
    expect(() => parseCliArgs(["repl", "list", "--database"])).toThrow(/--database needs a value/);
  });
});
