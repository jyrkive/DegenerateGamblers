import type { LaunchOptions } from "../launcher/index.js";

export const DEFAULT_SMOKE_PROFILE = "smoke";
export const DEFAULT_MAX_DECISIONS = 200;
export const DEFAULT_SMOKE_TIME_SCALE = 4;
export const DEFAULT_SMOKE_ANIMATION_SPEED = 3;
export const DEFAULT_SMOKE_POLICY = "first";
export const SMOKE_POLICIES = ["first", "random"] as const;

export type SmokePolicy = (typeof SMOKE_POLICIES)[number];

export interface SmokeOptions {
  profile: string;
  fresh: boolean;
  maxDecisions: number;
  timeScale: number;
  animationSpeed: number;
  headless: boolean;
  policy: SmokePolicy;
  // Seed of the random policy. Undefined lets the run pick one and log it.
  seed: number | undefined;
}

export type CliCommand =
  | { kind: "help" }
  | { kind: "launch"; options: LaunchOptions }
  | { kind: "smoke"; options: SmokeOptions };

export function parseCliArgs(argv: readonly string[]): CliCommand {
  const [command, ...rest] = argv;
  if (command === undefined || command === "help") {
    return { kind: "help" };
  }
  if (command === "launch") {
    return { kind: "launch", options: parseLaunchOptions(rest) };
  }
  if (command === "smoke") {
    return { kind: "smoke", options: parseSmokeOptions(rest) };
  }
  throw new Error(`unknown command "${command}"`);
}

function parseLaunchOptions(args: readonly string[]): LaunchOptions {
  const options: LaunchOptions = {};
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index] ?? "";
    switch (flag) {
      case "--profile":
        options.profile = readValue(args, index, flag);
        index += 1;
        break;
      case "--fresh":
        options.freshProfile = true;
        break;
      case "--headless":
        options.headless = true;
        options.windowed = false;
        break;
      case "--time-scale":
        options.timeScale = parsePositiveNumber(readValue(args, index, flag), flag);
        index += 1;
        break;
      default:
        throw new Error(`unknown option "${flag}"`);
    }
  }
  return options;
}

function parseSmokeOptions(args: readonly string[]): SmokeOptions {
  const options: SmokeOptions = {
    profile: DEFAULT_SMOKE_PROFILE,
    fresh: false,
    maxDecisions: DEFAULT_MAX_DECISIONS,
    timeScale: DEFAULT_SMOKE_TIME_SCALE,
    animationSpeed: DEFAULT_SMOKE_ANIMATION_SPEED,
    headless: false,
    policy: DEFAULT_SMOKE_POLICY,
    seed: undefined,
  };
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index] ?? "";
    switch (flag) {
      case "--profile":
        options.profile = readValue(args, index, flag);
        index += 1;
        break;
      case "--fresh":
        options.fresh = true;
        break;
      case "--headless":
        options.headless = true;
        break;
      case "--max-decisions":
        options.maxDecisions = parsePositiveInteger(readValue(args, index, flag), flag);
        index += 1;
        break;
      case "--time-scale":
        options.timeScale = parsePositiveNumber(readValue(args, index, flag), flag);
        index += 1;
        break;
      case "--animation-speed":
        options.animationSpeed = parsePositiveNumber(readValue(args, index, flag), flag);
        index += 1;
        break;
      case "--policy":
        options.policy = parsePolicy(readValue(args, index, flag));
        index += 1;
        break;
      case "--seed":
        options.seed = parseSeed(readValue(args, index, flag), flag);
        index += 1;
        break;
      default:
        throw new Error(`unknown option "${flag}"`);
    }
  }
  return options;
}

function parsePolicy(text: string): SmokePolicy {
  const found = SMOKE_POLICIES.find((policy) => policy === text);
  if (found === undefined) {
    throw new Error(`--policy must be one of ${SMOKE_POLICIES.join(", ")}, got "${text}"`);
  }
  return found;
}

export function parseSeed(text: string, label: string): number {
  const value = Number(text);
  if (text.trim() === "" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a whole number of 0 or more, got "${text}"`);
  }
  return value;
}

function readValue(args: readonly string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined) {
    throw new Error(`${flag} needs a value`);
  }
  return value;
}

export function parsePositiveNumber(text: string, label: string): number {
  const value = Number(text);
  if (text.trim() === "" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} must be a positive number, got "${text}"`);
  }
  return value;
}

export function parsePositiveInteger(text: string, label: string): number {
  const value = parsePositiveNumber(text, label);
  if (!Number.isInteger(value)) {
    throw new Error(`${label} must be a whole number, got "${text}"`);
  }
  return value;
}
