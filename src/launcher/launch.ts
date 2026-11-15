import { execFile, spawn, type ChildProcess } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BridgeClient, BridgeConnectionError, type BridgeClient as BridgeClientType } from "../bridge-client/index.js";
import { gameLogId } from "../logs/ids.js";
import type { HelloResult } from "../protocol/index.js";
import { BRIDGE_SCRIPT_PATH, resolveLaunchConfig, type LaunchConfig, type LaunchOptions } from "./config.js";
import { watchGameExit, type GameExit } from "./game-exit.js";
import { buildGameArgs } from "./game-args.js";
import { captureGameOutput, type GameLogOpener, type GameOutput } from "./game-log.js";
import { prepareLaunchDir } from "./launch-dir.js";
import { renderOverrideCfg } from "./override-cfg.js";
import { findFreePort } from "./ports.js";
import { removeFreshProfile } from "./profile.js";
import { ensureUnlockAll } from "./player-settings.js";
import { findScriptErrors, scriptErrorMessage } from "./script-errors.js";

const CONNECT_RETRY_INTERVAL_MS = 500;
const KILL_TIMEOUT_MS = 10_000;
const EXIT_GRACE_MS = 500;
// How long dispose waits for the game's output to finish arriving, so its log is complete.
const OUTPUT_DRAIN_MS = 2000;

export interface GameLaunch {
  client: BridgeClientType;
  child: ChildProcess;
  hello: HelloResult;
  // The id of the game's log: the database's id when an opener was given, otherwise the id the log would have had.
  logId: string;
  // How the game process ended, or undefined while it runs.
  exitStatus: () => GameExit | undefined;
  dispose: () => Promise<void>;
}

// Starts the game and connects to its bridge. openLog opens the game's log (the log database's); the output is always
// kept in memory until the handshake, for the script-error check.
export async function launchGame(options: LaunchOptions = {}, openLog?: GameLogOpener): Promise<GameLaunch> {
  const config = resolveLaunchConfig(options);
  if (config.freshProfile) {
    await clearFreshProfile(config.profile);
  }
  if (config.unlockAll) {
    await unlockAllDecks(config.profile);
  }
  await prepareLaunchDir(config.installDir, config.launchDir);
  await writeFile(
    join(config.launchDir, "override.cfg"),
    renderOverrideCfg({ profile: config.profile, bridgeScriptPath: BRIDGE_SCRIPT_PATH }),
  );

  const port = await findFreePort();
  const startedAt = new Date();
  const writer = openLog?.(startedAt) ?? null;
  const logId = writer?.id ?? gameLogId(startedAt);
  const child = spawnGame(config, port);
  const output = captureGameOutput(child, writer, { headless: config.headless });
  const exitWatch = watchGameExit(child);
  const client = await connectOrKill(child, port, config, logId);
  const abandon = async (): Promise<void> => {
    exitWatch.markDispose();
    await client.close();
    await killProcessTree(child);
    await waitForOutput(output);
  };

  let hello: HelloResult;
  try {
    hello = await client.hello();
  } catch (error: unknown) {
    await abandon();
    throw error;
  }

  // A bridge script that failed to load does not stop the bridge, so the run would stall later. The output up to the
  // handshake is checked here; the game's startup is complete by then. Yielding first lets output that arrived with
  // the handshake reach the buffer.
  await yieldToEvents();
  const scriptErrors = findScriptErrors(output.earlyText());
  output.stopEarly();
  if (scriptErrors.length > 0) {
    await abandon();
    throw new Error(scriptErrorMessage(scriptErrors, logId));
  }

  let disposing: Promise<void> | undefined;
  const dispose = (): Promise<void> => {
    disposing ??= (async (): Promise<void> => {
      // A game that is dying shows its exit a moment after the bridge socket drops. The grace keeps that exit from
      // being counted as the launcher's own kill.
      if (exitWatch.status() === undefined) {
        await sleep(EXIT_GRACE_MS);
      }
      exitWatch.markDispose();
      await client.close();
      await killProcessTree(child);
      await waitForOutput(output);
    })();
    return disposing;
  };

  return { client, child, hello, logId, exitStatus: exitWatch.status, dispose };
}

async function clearFreshProfile(profile: string): Promise<void> {
  await removeFreshProfile(appDataDir("clear the fresh profile"), profile);
}

// Sets unlock_all in the profile's player settings. The game reads the file at its start, so this runs before the spawn.
async function unlockAllDecks(profile: string): Promise<void> {
  const update = await ensureUnlockAll(appDataDir("write the player settings"), profile);
  if (update.changed) {
    console.log(`unlock_all=true set in ${update.path}`);
  }
}

function appDataDir(purpose: string): string {
  const appData = process.env.APPDATA;
  if (appData === undefined || appData === "") {
    throw new Error(`APPDATA is not set; cannot ${purpose}`);
  }
  return appData;
}

function spawnGame(config: LaunchConfig, port: number): ChildProcess {
  const child = spawn(join(config.launchDir, "DnDG_64.exe"), buildGameArgs(config, port), {
    cwd: config.launchDir,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.once("error", (error: Error) => {
    console.error(`failed to start the game process: ${error.message}`);
  });
  return child;
}

async function connectOrKill(
  child: ChildProcess,
  port: number,
  config: LaunchConfig,
  logId: string,
): Promise<BridgeClientType> {
  const deadline = Date.now() + config.connectTimeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    if (hasExited(child)) {
      throw new Error(`the game exited before the bridge connected (game log: ${logId})`);
    }
    try {
      return await BridgeClient.connect(port);
    } catch (error: unknown) {
      if (!(error instanceof BridgeConnectionError)) {
        await killProcessTree(child);
        throw error;
      }
      lastError = error;
    }
    await sleep(CONNECT_RETRY_INTERVAL_MS);
  }
  await killProcessTree(child);
  throw new Error(
    `could not connect to the bridge within ${String(config.connectTimeoutMs)} ms (game log: ${logId})`,
    { cause: lastError },
  );
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

async function killProcessTree(child: ChildProcess): Promise<void> {
  if (hasExited(child) || child.pid === undefined) {
    return;
  }
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => {
      resolve();
    });
  });
  if (process.platform === "win32") {
    await runTaskkill(child.pid);
  } else {
    child.kill("SIGKILL");
  }
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`game process ${String(child.pid)} did not exit after kill`));
    }, KILL_TIMEOUT_MS);
  });
  try {
    await Promise.race([exited, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// Waits until the game's streams have closed, so its log is complete, for at most OUTPUT_DRAIN_MS.
async function waitForOutput(output: GameOutput): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, OUTPUT_DRAIN_MS);
  });
  try {
    await Promise.race([output.closed, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function runTaskkill(pid: number): Promise<void> {
  return new Promise((resolve) => {
    execFile("taskkill", ["/pid", String(pid), "/T", "/F"], () => {
      resolve();
    });
  });
}

function yieldToEvents(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
