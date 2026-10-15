import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GAME_FILES, prepareLaunchDir } from "./launch-dir.js";

let root: string;
let installDir: string;
let launchDir: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dndg-launch-dir-"));
  installDir = join(root, "install");
  launchDir = join(root, "launch");
  await mkdir(installDir, { recursive: true });
  for (const name of GAME_FILES) {
    await writeFile(join(installDir, name), `contents of ${name}`);
  }
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("prepareLaunchDir", () => {
  it("links the game files and leaves unrelated files alone", async () => {
    await mkdir(launchDir, { recursive: true });
    await writeFile(join(launchDir, "override.cfg"), "keep me");
    await prepareLaunchDir(installDir, launchDir);
    await prepareLaunchDir(installDir, launchDir);
    for (const name of GAME_FILES) {
      expect(await readFile(join(launchDir, name), "utf8")).toBe(`contents of ${name}`);
    }
    expect(await readFile(join(launchDir, "override.cfg"), "utf8")).toBe("keep me");
  });

  it("recreates a link after the install file is replaced with a different size", async () => {
    await prepareLaunchDir(installDir, launchDir);
    const updated = "a newer, longer build of the executable";
    await unlink(join(installDir, "DnDG_64.exe"));
    await writeFile(join(installDir, "DnDG_64.exe"), updated);
    await prepareLaunchDir(installDir, launchDir);
    expect(await readFile(join(launchDir, "DnDG_64.exe"), "utf8")).toBe(updated);
  });
});
