import { mkdir, mkdtemp, stat, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isDeletableProfileDir, profileDirPath, removeFreshProfile } from "./profile.js";

let appData: string;

beforeEach(async () => {
  appData = await mkdtemp(join(tmpdir(), "dndg-appdata-"));
});

afterEach(async () => {
  await rm(appData, { recursive: true, force: true });
});

describe("isDeletableProfileDir", () => {
  it("accepts a harness profile directly under APPDATA", () => {
    expect(isDeletableProfileDir("/app", "/app/DnDG_harness_smoke")).toBe(true);
  });

  it("rejects the APPDATA folder itself and other folders", () => {
    expect(isDeletableProfileDir("/app", "/app")).toBe(false);
    expect(isDeletableProfileDir("/app", "/app/Godot")).toBe(false);
    expect(isDeletableProfileDir("/app", "/app/DnDG_harness_smoke/nested")).toBe(false);
  });

  it("rejects directories that only share the prefix or lack a profile name", () => {
    expect(isDeletableProfileDir("/app", "/app/DnDG_harness_")).toBe(false);
    expect(isDeletableProfileDir("/app", "/app/Dungeons & Degenerate Gamblers")).toBe(false);
    expect(isDeletableProfileDir("/app", "/app/DnDG_harness_smoke_copy/../../other")).toBe(false);
  });

  it("rejects an empty APPDATA", () => {
    expect(isDeletableProfileDir("", "DnDG_harness_smoke")).toBe(false);
  });
});

describe("profileDirPath", () => {
  it("joins the prefix and the profile name under APPDATA", () => {
    expect(profileDirPath(appData, "smoke")).toBe(join(appData, "DnDG_harness_smoke"));
  });
});

describe("removeFreshProfile", () => {
  it("deletes only the named profile directory", async () => {
    const profileDir = join(appData, "DnDG_harness_smoke");
    await mkdir(join(profileDir, "saves"), { recursive: true });
    await writeFile(join(profileDir, "saves", "save.dat"), "progress");
    const other = join(appData, "DnDG_harness_other");
    await mkdir(other);
    const real = join(appData, "Godot");
    await mkdir(real);

    expect(await removeFreshProfile(appData, "smoke")).toBe(true);
    await expect(stat(profileDir)).rejects.toThrow();
    expect((await stat(other)).isDirectory()).toBe(true);
    expect((await stat(real)).isDirectory()).toBe(true);
  });

  it("reports false when the profile does not exist yet", async () => {
    expect(await removeFreshProfile(appData, "missing")).toBe(false);
  });
});
