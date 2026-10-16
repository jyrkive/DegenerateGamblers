import { createInterface } from "node:readline";
import { BridgeError, type BridgeClient } from "../bridge-client/index.js";
import { launchGame, type GameLaunch, type LaunchOptions } from "../launcher/index.js";
import { runAgent } from "../agent/run.js";
import { runView } from "../viewer/view.js";
import { parseCliArgs, parsePositiveNumber } from "./args.js";
import { runEventTest, runSmoke } from "./smoke.js";

const USAGE = `usage:
  npm run cli -- launch [--profile <name>] [--fresh] [--headless] [--time-scale <factor>] [--dev]
  npm run cli -- smoke [--profile <name>] [--fresh] [--max-decisions <n>] [--time-scale <factor>]
                       [--animation-speed <factor>] [--headless] [--policy first|random|explore] [--seed <n>]
  npm run cli -- event-test --room <id> [--chips <n>] [--policy explore|first|random] [--seed <n>]
  npm run cli -- agent [--config <path>] [--runs <n>] [--profile <name>] [--max-decisions <n>]
                       [--stub-model first|random] [--seed <n>]
  npm run cli -- view <run folder> [--port <n>]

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
    process.exitCode = await runSmoke(command.options);
    return;
  }
  if (command.kind === "event-test") {
    process.exitCode = await runEventTest(command.options);
    return;
  }
  if (command.kind === "agent") {
    process.exitCode = await runAgent(command.options);
    return;
  }
  if (command.kind === "view") {
    process.exitCode = await runView(command.options);
    return;
  }
  await runLaunch(command.options);
}

async function runLaunch(options: LaunchOptions): Promise<void> {
  console.log("launching game...");
  const game = await launchGame(options);
  console.log(`game process ${String(game.child.pid)} started, log: ${game.logPath}`);
  console.log(pretty(game.hello));
  startRepl(game);
}

function startRepl(game: GameLaunch): void {
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "dndg> " });
  let shutdown: Promise<void> | undefined;
  const quit = (): Promise<void> => {
    shutdown ??= (async (): Promise<void> => {
      rl.close();
      await game.dispose();
      console.log("game closed");
    })();
    return shutdown;
  };

  let queue: Promise<void> = Promise.resolve();
  rl.on("line", (line: string) => {
    queue = queue.then(() => runCommand(line, game.client, quit));
  });
  rl.on("SIGINT", () => {
    void quit();
  });
  rl.on("close", () => {
    void quit();
  });
  rl.prompt();
}

async function runCommand(line: string, client: BridgeClient, quit: () => Promise<void>): Promise<void> {
  const [name = "", ...args] = line.trim().split(/\s+/);
  try {
    switch (name) {
      case "":
        break;
      case "observe":
        console.log(pretty(await client.observe()));
        break;
      case "debug":
        console.log(pretty(await client.observe(true)));
        break;
      case "actions":
        console.log(pretty((await client.observe()).decision?.actions ?? []));
        break;
      case "wait":
        console.log(pretty(await client.wait(optionalTimeout(args))));
        break;
      case "act":
        await act(client, args);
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

async function act(client: BridgeClient, args: readonly string[]): Promise<void> {
  const [actionId, ...extra] = args;
  if (actionId === undefined || extra.length > 0) {
    throw new Error("usage: act <actionId>");
  }
  console.log(pretty(await client.act(actionId)));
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
