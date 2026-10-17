import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureUnlockAll, PLAYER_SETTINGS_FILE, withConfigValue } from "./player-settings.js";

describe("withConfigValue", () => {
  it("creates the section and the key from an empty text", () => {
    expect(withConfigValue("", "Settings", "unlock_all", "true")).toBe("[Settings]\nunlock_all=true\n");
  });

  it("adds the key first in an existing section and keeps the other lines in order", () => {
    const text = "[Settings]\nmusic_volume=0.5\nwindowed=true\n";
    expect(withConfigValue(text, "Settings", "unlock_all", "true")).toBe(
      "[Settings]\nunlock_all=true\nmusic_volume=0.5\nwindowed=true\n",
    );
  });

  it("replaces an existing value and leaves everything else as it was", () => {
    const text = '[Display]\nmode=2\n\n[Settings]\nmusic_volume=0.5\nunlock_all=false\nlanguage="en"\n\n[Other]\nx=1\n';
    expect(withConfigValue(text, "Settings", "unlock_all", "true")).toBe(
      '[Display]\nmode=2\n\n[Settings]\nmusic_volume=0.5\nunlock_all=true\nlanguage="en"\n\n[Other]\nx=1\n',
    );
  });

  it("does not touch a key of the same name in another section", () => {
    const text = "[Other]\nunlock_all=false\n[Settings]\nmusic_volume=0.5\n";
    expect(withConfigValue(text, "Settings", "unlock_all", "true")).toBe(
      "[Other]\nunlock_all=false\n[Settings]\nunlock_all=true\nmusic_volume=0.5\n",
    );
  });

  it("appends the section when the file has none, with a blank line before it", () => {
    expect(withConfigValue('[Display]\nmode=2\n', "Settings", "unlock_all", "true")).toBe(
      "[Display]\nmode=2\n\n[Settings]\nunlock_all=true\n",
    );
  });

  it("keeps CRLF line endings when the text has them", () => {
    expect(withConfigValue("[Settings]\r\nmusic_volume=0.5\r\n", "Settings", "unlock_all", "true")).toBe(
      "[Settings]\r\nunlock_all=true\r\nmusic_volume=0.5\r\n",
    );
    expect(withConfigValue("[Display]\r\n", "Settings", "unlock_all", "true")).toBe(
      "[Display]\r\n\r\n[Settings]\r\nunlock_all=true\r\n",
    );
  });

  it("returns the same text when the value is already set", () => {
    const text = "[Settings]\nunlock_all=true\nmusic_volume=0.5\n";
    expect(withConfigValue(text, "Settings", "unlock_all", "true")).toBe(text);
  });
});

describe("ensureUnlockAll", () => {
  let appData: string;
  let profileDir: string;
  let settingsPath: string;

  beforeEach(async () => {
    appData = await mkdtemp(join(tmpdir(), "dndg-appdata-"));
    profileDir = join(appData, "DnDG_harness_smoke");
    settingsPath = join(profileDir, PLAYER_SETTINGS_FILE);
  });

  afterEach(async () => {
    await rm(appData, { recursive: true, force: true });
  });

  it("creates the profile directory and the settings file when neither exists", async () => {
    const update = await ensureUnlockAll(appData, "smoke");
    expect(update).toEqual({ path: settingsPath, changed: true });
    expect(await readFile(settingsPath, "utf8")).toBe("[Settings]\nunlock_all=true\n");
  });

  it("sets the key in an existing file and keeps the rest of it", async () => {
    await mkdir(profileDir, { recursive: true });
    await writeFile(settingsPath, "[Settings]\nmusic_volume=0.5\nunlock_all=false\n");
    expect((await ensureUnlockAll(appData, "smoke")).changed).toBe(true);
    expect(await readFile(settingsPath, "utf8")).toBe("[Settings]\nmusic_volume=0.5\nunlock_all=true\n");
  });

  it("writes nothing when the key is already true", async () => {
    await mkdir(profileDir, { recursive: true });
    await writeFile(settingsPath, "[Settings]\nunlock_all=true\n");
    expect((await ensureUnlockAll(appData, "smoke")).changed).toBe(false);
    expect(await readFile(settingsPath, "utf8")).toBe("[Settings]\nunlock_all=true\n");
  });

  it("refuses a profile name that does not name a directory under APPDATA, and an empty APPDATA", async () => {
    await expect(ensureUnlockAll(appData, "")).rejects.toThrow(/not a harness profile directory/);
    await expect(ensureUnlockAll("", "smoke")).rejects.toThrow(/not a harness profile directory/);
  });
});
