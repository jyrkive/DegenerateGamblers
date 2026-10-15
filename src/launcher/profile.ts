import { rm, stat } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";

export const PROFILE_DIR_PREFIX = "DnDG_harness_";

export function profileDirPath(appData: string, profile: string): string {
  return resolve(appData, PROFILE_DIR_PREFIX + profile);
}

export function isDeletableProfileDir(appData: string, dir: string): boolean {
  if (appData.trim() === "") {
    return false;
  }
  const parent = resolve(appData);
  const target = resolve(dir);
  const name = basename(target);
  if (!name.startsWith(PROFILE_DIR_PREFIX) || name.length === PROFILE_DIR_PREFIX.length) {
    return false;
  }
  return samePath(dirname(target), parent);
}

export async function removeFreshProfile(appData: string, profile: string): Promise<boolean> {
  const dir = profileDirPath(appData, profile);
  if (!isDeletableProfileDir(appData, dir)) {
    throw new Error(`refusing to delete "${dir}": not a harness profile directory under APPDATA`);
  }
  const exists = await stat(dir).then(
    (info) => info.isDirectory(),
    () => false,
  );
  if (!exists) {
    return false;
  }
  await rm(dir, { recursive: true, force: true });
  return true;
}

function samePath(a: string, b: string): boolean {
  if (process.platform === "win32") {
    return a.toLowerCase() === b.toLowerCase();
  }
  return a === b;
}
