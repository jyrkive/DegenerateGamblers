import { fileURLToPath } from "node:url";
import { join } from "node:path";

export interface LaunchConfig {
  installDir: string;
  launchDir: string;
  outputDir: string;
  profile: string;
  windowed: boolean;
  headless: boolean;
  timeScale: number | undefined;
  connectTimeoutMs: number;
  freshProfile: boolean;
  // Sets unlock_all in the profile's player settings before the game starts (every deck, High Stakes and all chips).
  unlockAll: boolean;
  // Enables the bridge's dev methods (testing only). Never set for agent runs.
  dev: boolean;
}

export type LaunchOptions = Partial<LaunchConfig>;

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

export const BRIDGE_SCRIPT_PATH = join(REPO_ROOT, "bridge", "Bridge.gd");

export const DEFAULT_LAUNCH_CONFIG: LaunchConfig = {
  installDir: "E:\\SteamLibrary\\steamapps\\common\\Dungeons & Degenerate Gamblers",
  launchDir: "E:\\DegenerateGamblers\\Launch",
  outputDir: join(REPO_ROOT, "output"),
  profile: "default",
  windowed: true,
  headless: false,
  timeScale: undefined,
  connectTimeoutMs: 60_000,
  freshProfile: false,
  unlockAll: false,
  dev: false,
};

const PROFILE_PATTERN = /^[A-Za-z0-9_-]+$/;

export function resolveLaunchConfig(options: LaunchOptions = {}): LaunchConfig {
  const config: LaunchConfig = { ...DEFAULT_LAUNCH_CONFIG, ...options };
  if (!PROFILE_PATTERN.test(config.profile)) {
    throw new Error(`invalid profile name "${config.profile}": use letters, digits, "_" or "-"`);
  }
  return config;
}
