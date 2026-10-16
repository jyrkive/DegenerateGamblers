import { existsSync } from "node:fs";

// Loads KEY=value lines from an env file when it exists. Node does not override variables that are already set, so
// the process environment wins. Returns whether the file was found.
export function loadEnvFileIfPresent(path: string): boolean {
  if (!existsSync(path)) {
    return false;
  }
  process.loadEnvFile(path);
  return true;
}
