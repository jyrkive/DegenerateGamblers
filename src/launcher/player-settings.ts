import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeletableProfileDir, profileDirPath } from "./profile.js";

// The game's settings file in the profile directory: a Godot ConfigFile, plain text.
export const PLAYER_SETTINGS_FILE = "player_settings.cfg";

const UNLOCK_SECTION = "Settings";
const UNLOCK_KEY = "unlock_all";

export interface PlayerSettingsUpdate {
  path: string;
  // Whether the file was written. False when unlock_all was already true.
  changed: boolean;
}

// The text of a Godot ConfigFile with key set to value in [section]. The other lines keep their order and text. A missing
// key becomes the first line of the section, a missing section is appended, and an empty text gets the section. The
// line endings stay CRLF when the text has them, else LF.
export function withConfigValue(text: string, section: string, key: string, value: string): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") {
    lines.pop();
  }
  const header = `[${section}]`;
  const assignment = `${key}=${value}`;
  const start = lines.findIndex((line) => line.trim() === header);
  if (start === -1) {
    const last = lines.at(-1);
    const separator = last === undefined || last.trim() === "" ? [] : [""];
    return [...lines, ...separator, header, assignment].join(eol) + eol;
  }
  let end = start + 1;
  while (end < lines.length && !isSectionHeader(lines[end] ?? "")) {
    end += 1;
  }
  const body = lines.slice(start + 1, end);
  const hasKey = body.some((line) => keyOf(line) === key);
  const newBody = hasKey
    ? body.map((line) => (keyOf(line) === key ? assignment : line))
    : [assignment, ...body];
  return [...lines.slice(0, start + 1), ...newBody, ...lines.slice(end)].join(eol) + eol;
}

// Makes sure the profile's player settings have unlock_all=true under [Settings]: every deck, High Stakes and all five
// difficulty chips. The file is created when it does not exist. Only a file in the profile directory under APPDATA is
// written, the same directories removeFreshProfile may delete.
export async function ensureUnlockAll(appData: string, profile: string): Promise<PlayerSettingsUpdate> {
  const dir = profileDirPath(appData, profile);
  if (!isDeletableProfileDir(appData, dir)) {
    throw new Error(`refusing to write "${dir}": not a harness profile directory under APPDATA`);
  }
  const path = join(dir, PLAYER_SETTINGS_FILE);
  const current = await readSettings(path);
  const next = withConfigValue(current, UNLOCK_SECTION, UNLOCK_KEY, "true");
  if (next === current) {
    return { path, changed: false };
  }
  await mkdir(dir, { recursive: true });
  await writeFile(path, next, "utf8");
  return { path, changed: true };
}

async function readSettings(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error: unknown) {
    if (isMissingFile(error)) {
      return "";
    }
    throw error;
  }
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function isSectionHeader(line: string): boolean {
  return /^\s*\[.*\]\s*$/.test(line);
}

// The key of an assignment line, or null for a header or a line without "=".
function keyOf(line: string): string | null {
  if (isSectionHeader(line)) {
    return null;
  }
  const index = line.indexOf("=");
  return index === -1 ? null : line.slice(0, index).trim();
}
