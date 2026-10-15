import { link, lstat, mkdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";

export const GAME_FILES = ["DnDG_64.exe", "DnDG_64.pck", "steam_api64.dll"] as const;

export async function prepareLaunchDir(installDir: string, launchDir: string): Promise<void> {
  await mkdir(launchDir, { recursive: true });
  for (const name of GAME_FILES) {
    const source = join(installDir, name);
    const target = join(launchDir, name);
    const sourceStat = await stat(source);
    if (await isCurrentLink(target, sourceStat.size, sourceStat.mtimeMs)) {
      continue;
    }
    await removeIfPresent(target);
    await link(source, target);
  }
}

async function isCurrentLink(target: string, size: number, mtimeMs: number): Promise<boolean> {
  try {
    const targetStat = await stat(target);
    return targetStat.size === size && targetStat.mtimeMs === mtimeMs;
  } catch (error: unknown) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

async function removeIfPresent(target: string): Promise<void> {
  try {
    await lstat(target);
  } catch (error: unknown) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return;
    }
    throw error;
  }
  await unlink(target);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
