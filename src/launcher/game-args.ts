import type { LaunchConfig } from "./config.js";

export function buildGameArgs(config: Pick<LaunchConfig, "windowed" | "headless" | "timeScale">, port: number): string[] {
  const args: string[] = [];
  if (config.windowed) {
    args.push("--windowed");
  }
  if (config.headless) {
    args.push("--headless");
  }
  if (config.timeScale !== undefined) {
    args.push("--time-scale", String(config.timeScale));
  }
  args.push("--", `--harness-port=${String(port)}`);
  return args;
}
