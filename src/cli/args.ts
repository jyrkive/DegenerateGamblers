import type { LaunchOptions } from "../launcher/index.js";
import type { MemoryViewOptions } from "../viewer/memory-view.js";
import type { ViewOptions } from "../viewer/view.js";
import { STUB_KINDS, type StubKind } from "../chat/stub.js";
import { REPLAY_VARIANTS, type ReplayVariant } from "../agent/replay.js";

export const DEFAULT_SMOKE_PROFILE = "smoke";
export const DEFAULT_MAX_DECISIONS = 200;
export const DEFAULT_SMOKE_TIME_SCALE = 4;
export const DEFAULT_SMOKE_ANIMATION_SPEED = 3;
export const DEFAULT_SMOKE_POLICY = "first";
export const SMOKE_POLICIES = ["first", "random", "explore"] as const;
export const DEFAULT_EVENT_TEST_POLICY = "explore";
export const DEFAULT_EVENT_TEST_PROFILE = "event-test";
export const DEFAULT_EVENT_TEST_TIME_SCALE = 4;
export const DEFAULT_EVENT_TEST_ANIMATION_SPEED = 3;
export const EVENT_TEST_MAX_DECISIONS = 400;

export type SmokePolicy = (typeof SMOKE_POLICIES)[number];

export interface SmokeOptions {
  profile: string;
  fresh: boolean;
  maxDecisions: number;
  timeScale: number;
  animationSpeed: number;
  headless: boolean;
  policy: SmokePolicy;
  // Seed of the random and explore policies. Undefined lets the run pick one and log it.
  seed: number | undefined;
}

export interface EventTestOptions {
  // Room id of the event to test, as dev_list_rooms names it.
  room: string;
  // Chips to set before the room is entered. Undefined keeps the run's chips.
  chips: number | undefined;
  // Card ids to add to the run deck before the room is entered, in the order given. Empty keeps the deck.
  addCards: string[];
  // Card ids to add as foil copies before the room is entered, after addCards, in the order given.
  addFoilCards: string[];
  // Lucky charm ids to give the player before the room is entered, after addCards, in the order given.
  addCharms: number[];
  // The engine's time scale and animation speed for the run. The defaults are the fast test speeds, which the agent never runs at.
  timeScale: number;
  animationSpeed: number;
  policy: SmokePolicy;
  seed: number | undefined;
}

export interface AgentOptions {
  // Config file path as given. Undefined means config/agent.json at the repo root.
  configPath: string | undefined;
  runs: number;
  profile: string | undefined;
  maxDecisions: number | undefined;
  // Replaces the model client with the local stub. Undefined uses the configured backend.
  stubModel: StubKind | undefined;
  // Seed of the random stub. Undefined lets the run pick one and record it.
  seed: number | undefined;
  // --continue: the split run to carry on from, by its run id. Null is --continue with no id (the latest open split run).
  // Undefined when the flag is not given.
  continueRun?: string | null;
}

// The live viewer of a launch (manual play): on by default, with its port from config/agent.json unless given.
export interface LaunchViewerOptions {
  enabled: boolean;
  // From --viewer-port. Undefined means the port in config/agent.json.
  port: number | undefined;
}

// One stored decision replayed through its run's model (src/agent/replay.ts).
export interface ReplayDecisionOptions {
  runId: string;
  seq: number;
  // The context variants to rebuild; at least one.
  variants: ReplayVariant[];
  // How many times each variant is sent to the model.
  repeat: number;
  // The report path as given. Undefined means output/replay/<run id>-seq<n>.json.
  outPath: string | undefined;
  // Build the variants and the report without reading the key or calling the model.
  dryRun: boolean;
  // Keep the full messages in the report.
  savePrompts: boolean;
  // Add the run-start memory index and always memories to the system prompt.
  withMemory: boolean;
}

export type CliCommand =
  | { kind: "help" }
  | { kind: "launch"; options: LaunchOptions; viewer: LaunchViewerOptions }
  | { kind: "smoke"; options: SmokeOptions }
  | { kind: "event-test"; options: EventTestOptions }
  | { kind: "agent"; options: AgentOptions }
  | { kind: "view"; options: ViewOptions }
  | { kind: "runs-list" }
  | { kind: "runs-export"; runId: string; outDir: string | undefined }
  | { kind: "perf"; runId: string }
  | { kind: "import-logs" }
  | { kind: "memory-list" }
  | { kind: "memory-clear" }
  | { kind: "memory-delete"; paths: string[] }
  | { kind: "memory-link"; path: string; target: string }
  | { kind: "memory-view"; options: MemoryViewOptions }
  | { kind: "repl-list"; database: string | undefined; configPath: string | undefined }
  | { kind: "repl-show"; name: string; database: string | undefined; configPath: string | undefined }
  | { kind: "repl-forget"; name: string; database: string | undefined; configPath: string | undefined }
  | { kind: "repl-clear"; database: string | undefined; configPath: string | undefined }
  | { kind: "choices-list" }
  | { kind: "replay-decision"; options: ReplayDecisionOptions };

export function parseCliArgs(argv: readonly string[]): CliCommand {
  const [command, ...rest] = argv;
  if (command === undefined || command === "help") {
    return { kind: "help" };
  }
  if (command === "launch") {
    const { options, viewer } = parseLaunchArgs(rest);
    return { kind: "launch", options, viewer };
  }
  if (command === "smoke") {
    return { kind: "smoke", options: parseSmokeOptions(rest) };
  }
  if (command === "event-test") {
    return { kind: "event-test", options: parseEventTestOptions(rest) };
  }
  if (command === "agent") {
    return { kind: "agent", options: parseAgentOptions(rest) };
  }
  if (command === "view") {
    return { kind: "view", options: parseViewOptions(rest) };
  }
  if (command === "replay-decision") {
    return { kind: "replay-decision", options: parseReplayDecisionOptions(rest) };
  }
  if (command === "runs") {
    return parseRunsCommand(rest);
  }
  if (command === "perf") {
    return parsePerfCommand(rest);
  }
  if (command === "import-logs") {
    if (rest.length > 0) {
      throw new Error(`import-logs takes no arguments, got "${rest[0] ?? ""}"`);
    }
    return { kind: "import-logs" };
  }
  if (command === "memory") {
    return parseMemoryCommand(rest);
  }
  if (command === "repl") {
    return parseReplCommand(rest);
  }
  if (command === "choices") {
    if (rest.length > 0) {
      throw new Error(`choices takes no arguments, got "${rest[0] ?? ""}"`);
    }
    return { kind: "choices-list" };
  }
  throw new Error(`unknown command "${command}"`);
}

function parseViewOptions(args: readonly string[]): ViewOptions {
  let run: string | undefined;
  let port: number | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--port") {
      port = parsePort(readValue(args, index, arg), arg);
      index += 1;
    } else if (arg.startsWith("--")) {
      throw new Error(`unknown option "${arg}"`);
    } else if (run === undefined) {
      run = arg;
    } else {
      throw new Error(`unexpected argument "${arg}"`);
    }
  }
  if (run === undefined) {
    throw new Error("view needs a run id, e.g. view <run id> (see runs list)");
  }
  return { run, port };
}

function parseReplayDecisionOptions(args: readonly string[]): ReplayDecisionOptions {
  let runId: string | undefined;
  let seq: number | undefined;
  let variants: ReplayVariant[] = [...REPLAY_VARIANTS];
  let repeat = 1;
  let outPath: string | undefined;
  let dryRun = false;
  let savePrompts = false;
  let withMemory = false;
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index] ?? "";
    switch (flag) {
      case "--seq":
        seq = parsePositiveInteger(readValue(args, index, flag), flag);
        index += 1;
        break;
      case "--variants":
        variants = parseReplayVariants(readValue(args, index, flag));
        index += 1;
        break;
      case "--repeat":
        repeat = parsePositiveInteger(readValue(args, index, flag), flag);
        index += 1;
        break;
      case "--out":
        outPath = readValue(args, index, flag);
        index += 1;
        break;
      case "--dry-run":
        dryRun = true;
        break;
      case "--save-prompts":
        savePrompts = true;
        break;
      case "--with-memory":
        withMemory = true;
        break;
      default:
        if (flag.startsWith("--")) {
          throw new Error(`unknown option "${flag}"`);
        }
        if (runId === undefined) {
          runId = flag;
        } else {
          throw new Error(`unexpected argument "${flag}"`);
        }
    }
  }
  if (runId === undefined) {
    throw new Error("replay-decision needs a run id, e.g. replay-decision <run id> --seq <n> (see runs list)");
  }
  if (seq === undefined) {
    throw new Error("replay-decision needs --seq <n>, the seq of the recorded decision");
  }
  return { runId, seq, variants, repeat, outPath, dryRun, savePrompts, withMemory };
}

// The variants to replay, in the order given. A repeated name is replayed once.
function parseReplayVariants(text: string): ReplayVariant[] {
  const names = text
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  if (names.length === 0) {
    throw new Error(`--variants needs at least one of ${REPLAY_VARIANTS.join(", ")}`);
  }
  const variants: ReplayVariant[] = [];
  for (const name of names) {
    const found = REPLAY_VARIANTS.find((variant) => variant === name);
    if (found === undefined) {
      throw new Error(`--variants must list ${REPLAY_VARIANTS.join(", ")}, got "${name}"`);
    }
    if (!variants.includes(found)) {
      variants.push(found);
    }
  }
  return variants;
}

function parseRunsCommand(args: readonly string[]): CliCommand {
  const [action, ...rest] = args;
  if (action === "list") {
    if (rest.length > 0) {
      throw new Error(`runs list takes no arguments, got "${rest[0] ?? ""}"`);
    }
    return { kind: "runs-list" };
  }
  if (action === "export") {
    return parseRunsExport(rest);
  }
  throw new Error("runs needs an action: runs list, or runs export <run id> [--out <dir>]");
}

function parsePerfCommand(args: readonly string[]): CliCommand {
  const [runId, ...rest] = args;
  if (runId === undefined || runId.startsWith("--")) {
    throw new Error("perf needs a run id, e.g. perf <run id> (see runs list)");
  }
  if (rest.length > 0) {
    throw new Error(`unexpected argument "${rest[0] ?? ""}"`);
  }
  return { kind: "perf", runId };
}

function parseMemoryCommand(args: readonly string[]): CliCommand {
  const [action, ...rest] = args;
  if (action === "view") {
    return parseMemoryView(rest);
  }
  if (action === "delete") {
    return parseMemoryDelete(rest);
  }
  if (action === "link") {
    return parseMemoryLink(rest);
  }
  if (action !== "list" && action !== "clear") {
    throw new Error(
      "memory needs an action: memory list, memory view [--port <n>], memory link <path> <target>, memory delete <path> [<path> ...], or memory clear",
    );
  }
  if (rest.length > 0) {
    throw new Error(`memory ${action} takes no arguments, got "${rest[0] ?? ""}"`);
  }
  return { kind: action === "list" ? "memory-list" : "memory-clear" };
}

// The path of a new link and the path it points at: exactly two arguments, neither an option.
function parseMemoryLink(args: readonly string[]): CliCommand {
  if (args.length !== 2) {
    throw new Error(`memory link takes two paths: memory link <path> <target>; got ${String(args.length)} arguments`);
  }
  for (const arg of args) {
    if (arg.startsWith("-")) {
      throw new Error(`unknown option "${arg}"`);
    }
  }
  return { kind: "memory-link", path: args[0] ?? "", target: args[1] ?? "" };
}

// The paths of the memories to delete. Every path is one the store knows, so a typo is caught by the
// store's "no memory at" refusal rather than silently deleting nothing.
function parseMemoryDelete(args: readonly string[]): CliCommand {
  if (args.length === 0) {
    throw new Error("memory delete needs at least one memory path");
  }
  const paths: string[] = [];
  for (const arg of args) {
    if (arg.startsWith("--")) {
      throw new Error(`unknown option "${arg}"`);
    }
    paths.push(arg);
  }
  return { kind: "memory-delete", paths };
}

// repl list|show <name>|forget <name>|clear, each with an optional --database <path> or --config <path> (the repl block's
// database). Both is a usage error.
function parseReplCommand(args: readonly string[]): CliCommand {
  const [action, ...rest] = args;
  if (action !== "list" && action !== "show" && action !== "forget" && action !== "clear") {
    throw new Error("repl needs an action: repl list, repl show <name>, repl forget <name>, or repl clear");
  }
  let database: string | undefined;
  let configPath: string | undefined;
  const names: string[] = [];
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index] ?? "";
    if (arg === "--database") {
      database = readValue(rest, index, arg);
      index += 1;
    } else if (arg === "--config") {
      configPath = readValue(rest, index, arg);
      index += 1;
    } else if (arg.startsWith("--")) {
      throw new Error(`unknown option "${arg}"`);
    } else {
      names.push(arg);
    }
  }
  if (database !== undefined && configPath !== undefined) {
    throw new Error(`repl ${action} takes --database or --config, not both`);
  }
  if (action === "list" || action === "clear") {
    if (names.length > 0) {
      throw new Error(`repl ${action} takes no name, got "${names[0] ?? ""}"`);
    }
    return { kind: action === "list" ? "repl-list" : "repl-clear", database, configPath };
  }
  const [name] = names;
  if (name === undefined || names.length !== 1) {
    throw new Error(`repl ${action} takes one name, e.g. repl ${action} <name>`);
  }
  return { kind: action === "show" ? "repl-show" : "repl-forget", name, database, configPath };
}

function parseMemoryView(args: readonly string[]): CliCommand {
  let port: number | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--port") {
      port = parsePort(readValue(args, index, arg), arg);
      index += 1;
    } else {
      throw new Error(`unknown option "${arg}"`);
    }
  }
  return { kind: "memory-view", options: { port } };
}

function parseRunsExport(args: readonly string[]): CliCommand {
  let runId: string | undefined;
  let outDir: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--out") {
      outDir = readValue(args, index, arg);
      index += 1;
    } else if (arg.startsWith("--")) {
      throw new Error(`unknown option "${arg}"`);
    } else if (runId === undefined) {
      runId = arg;
    } else {
      throw new Error(`unexpected argument "${arg}"`);
    }
  }
  if (runId === undefined) {
    throw new Error("runs export needs a run id, e.g. runs export <run id> (see runs list)");
  }
  return { kind: "runs-export", runId, outDir };
}

function parsePort(value: string, flag: string): number {
  const port = parsePositiveInteger(value, flag);
  if (port > 65535) {
    throw new Error(`${flag} must be at most 65535`);
  }
  return port;
}

function parseAgentOptions(args: readonly string[]): AgentOptions {
  const options: AgentOptions = {
    configPath: undefined,
    runs: 1,
    profile: undefined,
    maxDecisions: undefined,
    stubModel: undefined,
    seed: undefined,
  };
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index] ?? "";
    switch (flag) {
      case "--config":
        options.configPath = readValue(args, index, flag);
        index += 1;
        break;
      case "--runs":
        options.runs = parsePositiveInteger(readValue(args, index, flag), flag);
        index += 1;
        break;
      case "--profile":
        options.profile = parseProfileName(readValue(args, index, flag));
        index += 1;
        break;
      case "--max-decisions":
        options.maxDecisions = parsePositiveInteger(readValue(args, index, flag), flag);
        index += 1;
        break;
      case "--stub-model":
        options.stubModel = parseStubKind(readValue(args, index, flag));
        index += 1;
        break;
      case "--seed":
        options.seed = parseSeed(readValue(args, index, flag), flag);
        index += 1;
        break;
      case "--continue": {
        // The run id is optional: the next word is it, unless it is another option or nothing.
        const next = args[index + 1];
        if (next === undefined || next.startsWith("--")) {
          options.continueRun = null;
        } else {
          options.continueRun = next;
          index += 1;
        }
        break;
      }
      default:
        throw new Error(`unknown option "${flag}"`);
    }
  }
  if (options.seed !== undefined && options.stubModel !== "random") {
    throw new Error("--seed needs --stub-model random");
  }
  return options;
}

function parseProfileName(text: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) {
    throw new Error(`invalid profile name "${text}": use letters, digits, "_" or "-"`);
  }
  return text;
}

function parseStubKind(text: string): StubKind {
  const found = STUB_KINDS.find((kind) => kind === text);
  if (found === undefined) {
    throw new Error(`--stub-model must be one of ${STUB_KINDS.join(", ")}, got "${text}"`);
  }
  return found;
}

function parseLaunchArgs(args: readonly string[]): { options: LaunchOptions; viewer: LaunchViewerOptions } {
  const options: LaunchOptions = {};
  const viewer: LaunchViewerOptions = { enabled: true, port: undefined };
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index] ?? "";
    switch (flag) {
      case "--viewer-port":
        viewer.port = parsePort(readValue(args, index, flag), flag);
        index += 1;
        break;
      case "--no-viewer":
        viewer.enabled = false;
        break;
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
      case "--dev":
        options.dev = true;
        break;
      default:
        throw new Error(`unknown option "${flag}"`);
    }
  }
  if (!viewer.enabled && viewer.port !== undefined) {
    throw new Error("--viewer-port and --no-viewer cannot be used together");
  }
  return { options, viewer };
}

function parseEventTestOptions(args: readonly string[]): EventTestOptions {
  const options: EventTestOptions = {
    room: "",
    chips: undefined,
    addCards: [],
    addFoilCards: [],
    addCharms: [],
    timeScale: DEFAULT_EVENT_TEST_TIME_SCALE,
    animationSpeed: DEFAULT_EVENT_TEST_ANIMATION_SPEED,
    policy: DEFAULT_EVENT_TEST_POLICY,
    seed: undefined,
  };
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index] ?? "";
    switch (flag) {
      case "--room":
        options.room = readValue(args, index, flag);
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
      case "--chips":
        options.chips = parseNonNegativeInteger(readValue(args, index, flag), flag);
        index += 1;
        break;
      case "--add-card":
        options.addCards.push(parseCardId(readValue(args, index, flag), flag));
        index += 1;
        break;
      case "--add-foil-card":
        options.addFoilCards.push(parseCardId(readValue(args, index, flag), flag));
        index += 1;
        break;
      case "--add-charm":
        options.addCharms.push(parseNonNegativeInteger(readValue(args, index, flag), flag));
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
  if (options.room === "") {
    throw new Error("event-test needs --room <id>");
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
  return parseNonNegativeInteger(text, label);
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

export function parseNonNegativeInteger(text: string, label: string): number {
  const value = Number(text);
  if (text.trim() === "" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a whole number of 0 or more, got "${text}"`);
  }
  return value;
}

// A card id as the game names it: three digits, such as 305 (RSVP).
export function parseCardId(text: string, label: string): string {
  if (!/^\d{3}$/.test(text)) {
    throw new Error(`${label} needs a three-digit card id, got "${text}"`);
  }
  return text;
}

export function parsePositiveInteger(text: string, label: string): number {
  const value = parsePositiveNumber(text, label);
  if (!Number.isInteger(value)) {
    throw new Error(`${label} must be a whole number, got "${text}"`);
  }
  return value;
}
