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
    expect(config.includeReasoningInHistory).toBe(false);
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
