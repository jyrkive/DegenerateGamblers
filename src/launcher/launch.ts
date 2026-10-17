import { execFile, spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BridgeClient, BridgeConnectionError, type BridgeClient as BridgeClientType } from "../bridge-client/index.js";
import type { HelloResult } from "../protocol/index.js";
import { BRIDGE_SCRIPT_PATH, resolveLaunchConfig, type LaunchConfig, type LaunchOptions } from "./config.js";
import { watchGameExit, type GameExit } from "./game-exit.js";
import { buildGameArgs } from "./game-args.js";
import { prepareLaunchDir } from "./launch-dir.js";
import { renderOverrideCfg } from "./override-cfg.js";
import { findFreePort } from "./ports.js";
import { removeFreshProfile } from "./profile.js";
import { findScriptErrors, scriptErrorMessage } from "./script-errors.js";

const CONNECT_RETRY_INTERVAL_MS = 500;
const KILL_TIMEOUT_MS = 10_000;
const EXIT_GRACE_MS = 500;

export interface GameLaunch {
  client: BridgeClientType;
  child: ChildProcess;
  hello: HelloResult;
  logPath: string;
  // How the game process ended, or undefined while it runs.
  exitStatus: () => GameExit | undefined;
  dispose: () => Promise<void>;
}

export async function launchGame(options: LaunchOptions = {}): Promise<GameLaunch> {
  const config = resolveLaunchConfig(options);
  if (config.freshProfile) {
    await clearFreshProfile(config.profile);
  }
  await prepareLaunchDir(config.installDir, config.launchDir);
  await writeFile(
    join(config.launchDir, "override.cfg"),
    renderOverrideCfg({ profile: config.profile, bridgeScriptPath: BRIDGE_SCRIPT_PATH }),
  );

  const port = await findFreePort();
  const logPath = createLogPath(config);
  const child = spawnGame(config, port, logPath);
  const exitWatch = watchGameExit(child);
  const client = await connectOrKill(child, port, config, logPath);
  const abandon = async (): Promise<void> => {
    exitWatch.markDispose();
    await client.close();
    await killProcessTree(child);
  };

  let hello: HelloResult;
  try {
    hello = await client.hello();
  } catch (error: unknown) {
    await abandon();
    throw error;
  }

  // A bridge script that failed to load does not stop the bridge, so the run would stall later. The log up to the
  // handshake is checked here; the game's startup is complete by then.
  const scriptErrors = findScriptErrors(await readFile(logPath, "utf8"));
  if (scriptErrors.length > 0) {
    await abandon();
    throw new Error(scriptErrorMessage(scriptErrors, logPath));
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
    })();
    return disposing;
  };

  return { client, child, hello, logPath, exitStatus: exitWatch.status, dispose };
}

async function clearFreshProfile(profile: string): Promise<void> {
  const appData = process.env.APPDATA;
  if (appData === undefined || appData === "") {
    throw new Error("APPDATA is not set; cannot clear the fresh profile");
  }
  await removeFreshProfile(appData, profile);
}

function createLogPath(config: LaunchConfig): string {
  const logDir = join(config.outputDir, "logs");
  mkdirSync(logDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/:/g, "-");
  return join(logDir, `game-${stamp}.log`);
}

function spawnGame(config: LaunchConfig, port: number, logPath: string): ChildProcess {
  const logFd = openSync(logPath, "w");
  try {
    const child = spawn(join(config.launchDir, "DnDG_64.exe"), buildGameArgs(config, port), {
      cwd: config.launchDir,
      stdio: ["ignore", logFd, logFd],
    });
    child.once("error", (error: Error) => {
      console.error(`failed to start the game process: ${error.message}`);
    });
    return child;
  } finally {
    closeSync(logFd);
  }
}

async function connectOrKill(
  child: ChildProcess,
  port: number,
  config: LaunchConfig,
  logPath: string,
): Promise<BridgeClientType> {
  const deadline = Date.now() + config.connectTimeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    if (hasExited(child)) {
      throw new Error(`the game exited before the bridge connected (log: ${logPath})`);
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
    `could not connect to the bridge within ${String(config.connectTimeoutMs)} ms (log: ${logPath})`,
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

function runTaskkill(pid: number): Promise<void> {
  return new Promise((resolve) => {
    execFile("taskkill", ["/pid", String(pid), "/T", "/F"], () => {
      resolve();
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
