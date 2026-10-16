import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadAgentConfig } from "./config.js";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dndg-agent-config-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("loadAgentConfig", () => {
  it("loads the committed config/agent.json with the agreed model and defaults", async () => {
    const config = await loadAgentConfig(join(REPO_ROOT, "config", "agent.json"));
    expect(config.model).toBe("xiaomi/mimo-v2.6-flash");
    expect(config.reasoningEffort).toBe("high");
    expect(config.envFile).toBe(".env");
    expect(config.summarizeAtTokens).toBe(262144);
    expect(config.summaryMaxOutputTokens).toBe(16384);
    expect(config.summaryPromptFile).toBe("prompts/summarize.md");
    expect(config.structuredOutput).toBe("auto");
    expect(config.stream).toBe(true);
    expect(config.includeReasoningInHistory).toBe(false);
  });

  it("accepts stream as true or false and requires it to be a boolean", async () => {
    const original = JSON.parse(await readFile(join(REPO_ROOT, "config", "agent.json"), "utf8")) as Record<string, unknown>;
    const path = join(dir, "agent.json");
    for (const stream of [true, false]) {
      await writeFile(path, JSON.stringify({ ...original, stream }));
      expect((await loadAgentConfig(path)).stream).toBe(stream);
    }
    await writeFile(path, JSON.stringify({ ...original, stream: "yes" }));
    await expect(loadAgentConfig(path)).rejects.toThrow(/stream/);
  });

  it("accepts structuredOutput as true, false or \"auto\" and rejects other values", async () => {
    const original = JSON.parse(await readFile(join(REPO_ROOT, "config", "agent.json"), "utf8")) as Record<string, unknown>;
    const path = join(dir, "agent.json");
    for (const mode of [true, false, "auto"]) {
      await writeFile(path, JSON.stringify({ ...original, structuredOutput: mode }));
      expect((await loadAgentConfig(path)).structuredOutput).toBe(mode);
    }
    await writeFile(path, JSON.stringify({ ...original, structuredOutput: "sometimes" }));
    await expect(loadAgentConfig(path)).rejects.toThrow(/structuredOutput/);
  });

  it("rejects unknown keys, including the removed history and notes keys", async () => {
    const original = JSON.parse(await readFile(join(REPO_ROOT, "config", "agent.json"), "utf8")) as Record<string, unknown>;
    const path = join(dir, "agent.json");
    await writeFile(path, JSON.stringify({ ...original, historyTurns: 40 }));
    await expect(loadAgentConfig(path)).rejects.toThrow(/is invalid/);
    await expect(loadAgentConfig(path)).rejects.toThrow(/historyTurns/);
  });

  it("rejects a file that is not JSON", async () => {
    const path = join(dir, "agent.json");
    await writeFile(path, "{ nope");
    await expect(loadAgentConfig(path)).rejects.toThrow(/is not valid JSON/);
  });
});

describe("loadAgentConfig viewer", () => {
  it("loads the viewer block with its defaults from config/agent.json", async () => {
    const config = await loadAgentConfig(join(REPO_ROOT, "config", "agent.json"));
    expect(config.viewer).toEqual({ enabled: true, port: 47800, fps: 5, saveDecisionFrames: true });
  });

  it("rejects a port outside 1..65535 and an fps above 30", async () => {
    const original = JSON.parse(await readFile(join(REPO_ROOT, "config", "agent.json"), "utf8")) as Record<string, unknown>;
    const path = join(dir, "agent.json");
    const viewer = { enabled: true, port: 47800, fps: 5, saveDecisionFrames: true };
    for (const bad of [{ ...viewer, port: 0 }, { ...viewer, port: 65536 }, { ...viewer, port: 1.5 }, { ...viewer, fps: 31 }]) {
      await writeFile(path, JSON.stringify({ ...original, viewer: bad }));
      await expect(loadAgentConfig(path)).rejects.toThrow(/viewer/);
    }
  });

  it("rejects unknown keys inside the viewer block", async () => {
    const original = JSON.parse(await readFile(join(REPO_ROOT, "config", "agent.json"), "utf8")) as Record<string, unknown>;
    const path = join(dir, "agent.json");
    await writeFile(path, JSON.stringify({ ...original, viewer: { enabled: true, port: 47800, fps: 5, saveDecisionFrames: true, quality: 80 } }));
    await expect(loadAgentConfig(path)).rejects.toThrow(/quality/);
  });
});
