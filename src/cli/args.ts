import type { LaunchOptions } from "../launcher/index.js";

export type CliCommand = { kind: "help" } | { kind: "launch"; options: LaunchOptions };

export function parseCliArgs(argv: readonly string[]): CliCommand {
  const [command, ...rest] = argv;
  if (command === undefined || command === "help") {
    return { kind: "help" };
  }
  if (command !== "launch") {
    throw new Error(`unknown command "${command}"`);
  }
  return { kind: "launch", options: parseLaunchOptions(rest) };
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
