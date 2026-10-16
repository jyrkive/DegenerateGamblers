import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RunArtifacts, readGitCommit, runDirName } from "./artifacts.js";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SECRET = "sk-or-test-secret-value";

let root = "";

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dndg-agent-artifacts-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("runDirName", () => {
  it("names the folder by UTC timestamp and run index", () => {
    expect(runDirName(new Date("2026-10-16T08:30:03.123Z"), 2)).toBe("20261016T083003Z-2");
  });
});

describe("RunArtifacts", () => {
  it("never writes the secret to any file", async () => {
    const artifacts = await RunArtifacts.create({ outputRoot: root, now: new Date(), runIndex: 1, secrets: [SECRET] });
    await artifacts.writeConfig({ note: `key ${SECRET}` });
    await artifacts.appendTurn({ content: SECRET, act: { result: "not_attempted" } });
    await artifacts.writeSummary({ message: SECRET });
    await artifacts.writeDebug({ message: SECRET });

    for (const name of ["config.json", "turns.jsonl", "summary.json", "debug.json"]) {
      const text = await readFile(join(artifacts.dir, name), "utf8");
      expect(text).not.toContain(SECRET);
      expect(text).toContain("[redacted]");
    }
  });

  it("writes config.json only once per run", async () => {
    const artifacts = await RunArtifacts.create({ outputRoot: root, now: new Date(), runIndex: 1, secrets: [] });
    await artifacts.writeConfig({ runIndex: 1 });
    await expect(artifacts.writeConfig({ runIndex: 1 })).rejects.toThrow(/already written/);
  });

  it("appends one JSON line per turn", async () => {
    const artifacts = await RunArtifacts.create({ outputRoot: root, now: new Date(), runIndex: 1, secrets: [] });
    await artifacts.appendTurn({ kind: "move", seq: 1 });
    await artifacts.appendTurn({ kind: "summary", seq: 2 });
    const lines = (await readFile(join(artifacts.dir, "turns.jsonl"), "utf8")).trim().split("\n");
    expect(lines.map((line) => (JSON.parse(line) as { kind: string }).kind)).toEqual(["move", "summary"]);
  });

  it("appends one line per viewer event, in order and scrubbed of secrets", async () => {
    const artifacts = await RunArtifacts.create({ outputRoot: root, now: new Date(), runIndex: 1, secrets: [SECRET] });
    await artifacts.appendEvent({ type: "notice", seq: 1, text: `key ${SECRET}` });
    await artifacts.appendEvent({ type: "answer", seq: 1, actionId: "a", label: "A", invalid: null });
    const lines = (await readFile(join(artifacts.dir, "events.jsonl"), "utf8")).trim().split("\n");
    expect(lines.map((line) => (JSON.parse(line) as { type: string }).type)).toEqual(["notice", "answer"]);
    expect(lines[0]).not.toContain(SECRET);
    expect(lines[0]).toContain("[redacted]");
  });

  it("saves a decision's game frame as frames/<seq>.png", async () => {
    const artifacts = await RunArtifacts.create({ outputRoot: root, now: new Date(), runIndex: 1, secrets: [] });
    await artifacts.saveFrame(7, new Uint8Array([137, 80, 78, 71]));
    const saved = await readFile(join(artifacts.dir, "frames", "7.png"));
    expect([...saved]).toEqual([137, 80, 78, 71]);
  });

  it("writes the serving provider and generation id on each turn line", async () => {
    const artifacts = await RunArtifacts.create({ outputRoot: root, now: new Date(), runIndex: 1, secrets: [] });
    await artifacts.appendTurn({ kind: "move", seq: 1, provider: "Io Net", generationId: "gen-1" });
    const line = (await readFile(join(artifacts.dir, "turns.jsonl"), "utf8")).trim();
    expect(JSON.parse(line)).toMatchObject({ provider: "Io Net", generationId: "gen-1" });
  });
});

describe("readGitCommit", () => {
  it("returns the HEAD commit of this repository", async () => {
    expect(await readGitCommit(REPO_ROOT)).toMatch(/^[0-9a-f]{40}$/);
  });

  it("returns null outside a repository", async () => {
    expect(await readGitCommit(root)).toBeNull();
  });
});
