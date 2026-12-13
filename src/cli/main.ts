// Must stay the first import. The modules that load node:sqlite are imported on demand below, after this filter is in
// place: ES modules instantiate their whole static graph before any module body runs, so a static import of them
// would announce node:sqlite before the filter exists.
import "./quiet-warnings.js";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { BridgeError, type BridgeClient } from "../bridge-client/index.js";
import { loadManualViewerConfig, type ManualViewerConfig } from "../agent/config.js";
import { launchGame, type GameLaunch, type LaunchOptions } from "../launcher/index.js";
import { LOGS_DB_PATH } from "../logs/paths.js";
import type { Observation } from "../protocol/observation.js";
import { noopViewerSink } from "../viewer/events.js";
import { ViewerHub, forwardGameEvent } from "../viewer/hub.js";
import { hubSink, ManualSession } from "../viewer/manual.js";
import { startViewerServer, type ViewerServer } from "../viewer/server.js";
import { parseCliArgs, parsePositiveNumber, type LaunchViewerOptions } from "./args.js";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const AGENT_CONFIG_PATH = join(REPO_ROOT, "config", "agent.json");
const VIEWER_WEB_ROOT = join(REPO_ROOT, "dist", "viewer-web");
const EXIT_USAGE = 2;

const USAGE = `usage:
  npm run cli -- launch [--profile <name>] [--fresh] [--headless] [--time-scale <factor>] [--dev]
                        [--viewer-port <n>] [--no-viewer]
  npm run cli -- smoke [--profile <name>] [--fresh] [--max-decisions <n>] [--time-scale <factor>]
                       [--animation-speed <factor>] [--headless] [--policy first|random|explore] [--seed <n>]
  npm run cli -- event-test --room <id> [--chips <n>] [--add-card <id>]... [--add-foil-card <id>]...
                            [--add-charm <id>]... [--time-scale <factor>] [--animation-speed <factor>]
                            [--policy explore|first|random] [--seed <n>]
  npm run cli -- agent [--config <path>] [--runs <n>] [--profile <name>] [--max-decisions <n>]
                       [--stub-model first|random] [--seed <n>] [--continue [<run id>]]
  npm run cli -- view <run id> [--port <n>]
  npm run cli -- replay-decision <run id> --seq <n> [--variants fresh,summary,full] [--repeat <n>]
                                 [--out <path>] [--dry-run] [--save-prompts] [--with-memory]
  npm run cli -- runs list
  npm run cli -- runs export <run id> [--out <dir>]
  npm run cli -- perf <run id>
  npm run cli -- import-logs
  npm run cli -- memory list
  npm run cli -- memory view [--port <n>]
  npm run cli -- memory link <path> <target>
  npm run cli -- memory delete <path> [<path> ...]
  npm run cli -- memory clear
  npm run cli -- repl list [--database <path> | --config <path>]
  npm run cli -- repl show <name> [--database <path> | --config <path>]
  npm run cli -- repl forget <name> [--database <path> | --config <path>]
  npm run cli -- repl clear [--database <path> | --config <path>]
  npm run cli -- choices

REPL commands:
  observe                              print the current observation
  debug                                print the observation with the debug dump
  actions                              list the legal actions of the current decision
  wait [timeoutMs]                     wait for the next settled decision and print it
  act <actionId>                       perform a legal action and print the result
  configure <timeScale> <animSpeed>    set engine time scale and animation speed
  help                                 show this list
  quit                                 close the game and exit`;

async function main(): Promise<void> {
  let command: ReturnType<typeof parseCliArgs>;
  try {
    command = parseCliArgs(process.argv.slice(2));
  } catch (error: unknown) {
    console.error(errorMessage(error));
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  if (command.kind === "help") {
    console.log(USAGE);
    return;
  }
  if (command.kind === "smoke") {
    const { runSmoke } = await import("./smoke.js");
    process.exitCode = await runSmoke(command.options);
    return;
  }
  if (command.kind === "event-test") {
    const { runEventTest } = await import("./smoke.js");
    process.exitCode = await runEventTest(command.options);
    return;
  }
  if (command.kind === "agent") {
    const { runAgent } = await import("../agent/run.js");
    process.exitCode = await runAgent(command.options);
    return;
  }
  if (command.kind === "view") {
    const { runView } = await import("../viewer/view.js");
    process.exitCode = await runView(command.options);
    return;
  }
  if (command.kind === "replay-decision") {
    const { runReplayDecision } = await import("./replay-commands.js");
    process.exitCode = await runReplayDecision(command.options);
    return;
  }
  if (command.kind === "runs-list" || command.kind === "runs-export" || command.kind === "import-logs") {
    const { runLogsCommand } = await import("./logs-commands.js");
    process.exitCode = await runLogsCommand(command);
    return;
  }
  if (command.kind === "perf") {
    const { runPerfCommand } = await import("./perf-commands.js");
    process.exitCode = runPerfCommand(command.runId);
    return;
  }
  if (command.kind === "memory-view") {
    const { runMemoryView } = await import("../viewer/memory-view.js");
    process.exitCode = await runMemoryView(command.options);
    return;
  }
  if (
    command.kind === "memory-list" ||
    command.kind === "memory-clear" ||
    command.kind === "memory-delete" ||
    command.kind === "memory-link"
  ) {
    const { runMemoryCommand } = await import("./memory-commands.js");
    process.exitCode = await runMemoryCommand(command);
    return;
  }
  if (command.kind === "repl-list" || command.kind === "repl-show" || command.kind === "repl-forget" || command.kind === "repl-clear") {
    const { runReplCommand } = await import("./repl-commands.js");
    process.exitCode = await runReplCommand(command);
    return;
  }
  if (command.kind === "choices-list") {
    const { runChoicesCommand } = await import("./choices-commands.js");
    process.exitCode = runChoicesCommand();
    return;
  }
  process.exitCode = await runLaunch(command.options, command.viewer);
}

// Starts the game and the REPL. With the viewer on, its server starts first, so a port that cannot be listened on stops
// the command before the game launches. Returns the exit code.
async function runLaunch(options: LaunchOptions, viewer: LaunchViewerOptions): Promise<number> {
  const hub = new ViewerHub("live");
  let server: ViewerServer | null = null;
  let fps = 0;
  if (viewer.enabled) {
    let settings: ManualViewerConfig;
    try {
      settings = await loadManualViewerConfig(AGENT_CONFIG_PATH);
    } catch (error: unknown) {
      console.error(errorMessage(error));
      return EXIT_USAGE;
    }
    fps = settings.fps;
    try {
      server = await startViewerServer({ port: viewer.port ?? settings.port, hub, webRoot: VIEWER_WEB_ROOT });
    } catch (error: unknown) {
      console.error(
        `${errorMessage(error)}; pass --viewer-port <n> or set viewer.port in config/agent.json to a free port (no game was launched)`,
      );
      return EXIT_USAGE;
    }
    console.log(`viewer: ${server.url}`);
  }
  const session = new ManualSession(server === null ? noopViewerSink : hubSink(hub));

  const store = await import("../logs/store.js");
  const logs = store.LogStore.open(LOGS_DB_PATH, []);
  console.log("launching game...");
  let game: GameLaunch;
  try {
    game = await launchGame(options, (openedAt) => logs.openGameLog(null, openedAt));
  } catch (error: unknown) {
    await server?.close();
    logs.close();
    throw error;
  }
  console.log(`game process ${String(game.child.pid)} started, log: ${game.logId}`);
  console.log(pretty(game.hello));

  const unsubscribeFrames =
    server === null
      ? () => undefined
      : game.client.onEvent((event) => {
          forwardGameEvent(hub, event);
        });
  if (server !== null && fps > 0) {
    await requestFrames(game, fps);
  }
  session.start();
  startRepl(game, session, async () => {
    session.finish();
    if (server !== null && fps > 0) {
      await requestFrames(game, 0);
    }
    unsubscribeFrames();
    await game.dispose();
    await server?.close();
    logs.close();
    console.log("game closed");
  });
  return 0;
}

// Starts or stops the game's frame stream for the viewer. A failure only costs the viewer its frames.
async function requestFrames(game: GameLaunch, fps: number): Promise<void> {
  try {
    await game.client.frames({ fps });
  } catch (error: unknown) {
    console.log(`viewer: game frames unavailable (${describeError(error)}); the viewer shows no game frames`);
  }
}

function startRepl(game: GameLaunch, session: ManualSession, dispose: () => Promise<void>): void {
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "dndg> " });
  let shutdown: Promise<void> | undefined;
  // The shutdown is recorded before the readline closes: closing it fires the "close" handler, which calls quit again.
  const quit = (): Promise<void> => {
    if (shutdown === undefined) {
      shutdown = dispose();
      rl.close();
    }
    return shutdown;
  };

  let queue: Promise<void> = Promise.resolve();
  rl.on("line", (line: string) => {
    queue = queue.then(() => runCommand(line, game.client, session, quit));
  });
  rl.on("SIGINT", () => {
    void quit();
  });
  rl.on("close", () => {
    void quit();
  });
  rl.prompt();
}

async function runCommand(
  line: string,
  client: BridgeClient,
  session: ManualSession,
  quit: () => Promise<void>,
): Promise<void> {
  const [name = "", ...args] = line.trim().split(/\s+/);
  try {
    switch (name) {
      case "":
        break;
      case "observe":
        console.log(pretty(await observe(client, session, false)));
        break;
      case "debug":
        console.log(pretty(await observe(client, session, true)));
        break;
      case "actions":
        console.log(pretty((await observe(client, session, false)).decision?.actions ?? []));
        break;
      case "wait":
        console.log(pretty(await wait(client, session, optionalTimeout(args))));
        break;
      case "act":
        await act(client, session, args);
        break;
      case "configure":
        await configure(client, args);
        break;
      case "help":
        console.log(USAGE);
        break;
      case "quit":
        await quit();
        break;
      default:
        console.log(`unknown command "${name}", type help`);
    }
  } catch (error: unknown) {
    console.log(describeError(error));
  }
}

// An observation the REPL received: shown to the viewer under the current decision number too.
async function observe(client: BridgeClient, session: ManualSession, debug: boolean): Promise<Observation> {
  const observation = debug ? await client.observe(true) : await client.observe();
  session.observed(observation);
  return observation;
}

async function wait(client: BridgeClient, session: ManualSession, timeoutMs: number | undefined): Promise<Observation> {
  const observation = await client.wait(timeoutMs);
  session.observed(observation);
  return observation;
}

function optionalTimeout(args: readonly string[]): number | undefined {
  const [text, ...extra] = args;
  if (text === undefined) {
    return undefined;
  }
  if (extra.length > 0) {
    throw new Error("usage: wait [timeoutMs]");
  }
  return parsePositiveNumber(text, "timeoutMs");
}

async function act(client: BridgeClient, session: ManualSession, args: readonly string[]): Promise<void> {
  const [actionId, ...extra] = args;
  if (actionId === undefined || extra.length > 0) {
    throw new Error("usage: act <actionId>");
  }
  console.log(pretty(await session.act(client, actionId)));
}

async function configure(client: BridgeClient, args: readonly string[]): Promise<void> {
  const [timeScale, animationSpeed] = args;
  if (timeScale === undefined || animationSpeed === undefined || args.length !== 2) {
    throw new Error("usage: configure <timeScale> <animationSpeed>");
  }
  const result = await client.configure({
    timeScale: parsePositiveNumber(timeScale, "timeScale"),
    animationSpeed: parsePositiveNumber(animationSpeed, "animationSpeed"),
  });
  console.log(pretty(result));
}

function describeError(error: unknown): string {
  if (error instanceof BridgeError) {
    const details = error.details === undefined ? "" : `\n${pretty(error.details)}`;
    return `bridge error ${error.code}: ${error.message}${details}`;
  }
  return errorMessage(error);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function pretty(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

main().catch((error: unknown) => {
  console.error(errorMessage(error));
  process.exitCode = 1;
});
