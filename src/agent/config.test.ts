import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadAgentConfig, loadManualViewerConfig, REASONING_EFFORTS } from "./config.js";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dndg-agent-config-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("loadAgentConfig", () => {
  // The user changes the model of the default config often, so this test only checks what does not change with it.
  it("loads the committed config/agent.json with a backend that matches its key and the agreed defaults", async () => {
    const config = await loadAgentConfig(join(REPO_ROOT, "config", "agent.json"));
    expect(["openrouter", "deepseek", "ollama"]).toContain(config.backend);
    const keyEnvByBackend: Record<"openrouter" | "deepseek" | "ollama", string> = {
      openrouter: "OPENROUTER_API_KEY",
      deepseek: "DEEPSEEK_API_KEY",
      ollama: "OLLAMA_API_KEY",
    };
    expect(config.apiKeyEnv).toBe(keyEnvByBackend[config.backend]);
    expect(config.model.length).toBeGreaterThan(0);
    expect(REASONING_EFFORTS).toContain(config.reasoningEffort);
    expect([true, false, "auto"]).toContain(config.structuredOutput);
    expect(["json", "tool"]).toContain(config.answerFormat);
    expect(config.envFile).toBe(".env");
    expect(config.summarizeAtTokens).toBe(262144);
    expect(config.summaryMaxOutputTokens).toBe(16384);
    expect(config.summaryPromptFile).toBe("prompts/summarize.md");
    expect(config.summaryMemoryPromptFile).toBe("prompts/summarize-memory.md");
    expect(config.stream).toBe(true);
  });

  it("loads config/agent.openrouter.json with the OpenRouter backend", async () => {
    const config = await loadAgentConfig(join(REPO_ROOT, "config", "agent.openrouter.json"));
    expect(config.backend).toBe("openrouter");
    expect(config.model).toBe("xiaomi/mimo-v2.6-flash");
    expect(config.apiKeyEnv).toBe("OPENROUTER_API_KEY");
    expect(config.reasoningEffort).toBe("high");
    expect(config.structuredOutput).toBe("auto");
    expect(config.answerFormat).toBe("json");
    expect(config.includeReasoningInHistory).toBe(true);
  });

  it("loads config/agent.memtest.json with the DeepSeek backend", async () => {
    const config = await loadAgentConfig(join(REPO_ROOT, "config", "agent.memtest.json"));
    expect(config.backend).toBe("deepseek");
    expect(config.model).toBe("deepseek-flash");
    expect(config.apiKeyEnv).toBe("DEEPSEEK_API_KEY");
    expect(config.reasoningEffort).toBe("high");
    expect(config.structuredOutput).toBe("auto");
    expect(config.answerFormat).toBe("json");
    expect(config.includeReasoningInHistory).toBe(false);
    expect(config.profile).toBe("memtest");
    expect(config.unlockAll).toBe(true);
    expect(config.memory.database).toBe("data/memory-test.sqlite");
  });

  it("rejects an unknown or missing backend", async () => {
    const original = JSON.parse(await readFile(join(REPO_ROOT, "config", "agent.json"), "utf8")) as Record<string, unknown>;
    const path = join(dir, "agent.json");
    await writeFile(path, JSON.stringify({ ...original, backend: "gemini" }));
    await expect(loadAgentConfig(path)).rejects.toThrow(/backend/);
    const withoutBackend: Record<string, unknown> = { ...original };
    delete withoutBackend.backend;
    await writeFile(path, JSON.stringify(withoutBackend));
    await expect(loadAgentConfig(path)).rejects.toThrow(/backend/);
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

  it("accepts finalTurnPromptFile as a path or null and rejects an empty string", async () => {
    const original = JSON.parse(await readFile(join(REPO_ROOT, "config", "agent.json"), "utf8")) as Record<string, unknown>;
    const path = join(dir, "agent.json");
    expect((await loadAgentConfig(join(REPO_ROOT, "config", "agent.json"))).finalTurnPromptFile).toBe("prompts/final-turn.md");
    await writeFile(path, JSON.stringify({ ...original, finalTurnPromptFile: null }));
    expect((await loadAgentConfig(path)).finalTurnPromptFile).toBeNull();
    await writeFile(path, JSON.stringify({ ...original, finalTurnPromptFile: "" }));
    await expect(loadAgentConfig(path)).rejects.toThrow(/finalTurnPromptFile/);
  });

  it("requires summaryMemoryPromptFile to be a non-empty path", async () => {
    const original = JSON.parse(await readFile(join(REPO_ROOT, "config", "agent.json"), "utf8")) as Record<string, unknown>;
    const path = join(dir, "agent.json");
    const withoutField: Record<string, unknown> = { ...original };
    delete withoutField.summaryMemoryPromptFile;
    await writeFile(path, JSON.stringify(withoutField));
    await expect(loadAgentConfig(path)).rejects.toThrow(/summaryMemoryPromptFile/);
    await writeFile(path, JSON.stringify({ ...original, summaryMemoryPromptFile: "" }));
    await expect(loadAgentConfig(path)).rejects.toThrow(/summaryMemoryPromptFile/);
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

describe("loadAgentConfig answerFormat", () => {
  // The committed config with the given fields set.
  async function configWith(fields: Record<string, unknown>): Promise<string> {
    const original = JSON.parse(await readFile(join(REPO_ROOT, "config", "agent.json"), "utf8")) as Record<string, unknown>;
    const path = join(dir, "agent.json");
    await writeFile(path, JSON.stringify({ ...original, ...fields }));
    return path;
  }

  it("accepts json and tool, and rejects anything else", async () => {
    expect((await loadAgentConfig(await configWith({ answerFormat: "json" }))).answerFormat).toBe("json");
    expect((await loadAgentConfig(await configWith({ answerFormat: "tool" }))).answerFormat).toBe("tool");
    await expect(loadAgentConfig(await configWith({ answerFormat: "text" }))).rejects.toThrow(/answerFormat/);
  });

  it("requires the reasoning passback in DeepSeek tool mode", async () => {
    const refused = await configWith({
      backend: "deepseek",
      answerFormat: "tool",
      includeReasoningInHistory: false,
    });
    await expect(loadAgentConfig(refused)).rejects.toThrow(/includeReasoningInHistory/);
    await expect(loadAgentConfig(refused)).rejects.toThrow(
      /must be true when answerFormat is tool with the DeepSeek backend/,
    );
    const accepted = await configWith({ backend: "deepseek", answerFormat: "tool", includeReasoningInHistory: true });
    expect((await loadAgentConfig(accepted)).answerFormat).toBe("tool");
  });

  it("leaves the DeepSeek JSON mode valid without the reasoning passback", async () => {
    const path = await configWith({ backend: "deepseek", answerFormat: "json", includeReasoningInHistory: false });
    expect((await loadAgentConfig(path)).includeReasoningInHistory).toBe(false);
  });
});

describe("loadAgentConfig viewer", () => {
  it("loads the viewer block with its defaults from config/agent.json", async () => {
    const config = await loadAgentConfig(join(REPO_ROOT, "config", "agent.json"));
    expect(config.viewer).toEqual({ enabled: true, port: 47800, fps: 60, saveDecisionFrames: true });
  });

  it("rejects a port outside 1..65535 and an fps above 60", async () => {
    const original = JSON.parse(await readFile(join(REPO_ROOT, "config", "agent.json"), "utf8")) as Record<string, unknown>;
    const path = join(dir, "agent.json");
    const viewer = { enabled: true, port: 47800, fps: 5, saveDecisionFrames: true };
    for (const bad of [{ ...viewer, port: 0 }, { ...viewer, port: 65536 }, { ...viewer, port: 1.5 }, { ...viewer, fps: 61 }]) {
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

  it("loads the memory block from config/agent.json", async () => {
    const config = await loadAgentConfig(join(REPO_ROOT, "config", "agent.json"));
    expect(config.memory).toEqual({ enabled: true, database: "data/memory.sqlite", maxTextChars: 2000 });
  });

  it("rejects a memory block with a bad text limit, an empty database path or unknown keys, and one that is missing", async () => {
    const original = JSON.parse(await readFile(join(REPO_ROOT, "config", "agent.json"), "utf8")) as Record<string, unknown>;
    const path = join(dir, "agent.json");
    const memory = { enabled: true, database: "data/memory.sqlite", maxTextChars: 2000 };
    for (const bad of [
      { ...memory, maxTextChars: 0 },
      { ...memory, maxTextChars: 1.5 },
      { ...memory, database: "" },
      { ...memory, quota: 1 },
    ]) {
      await writeFile(path, JSON.stringify({ ...original, memory: bad }));
      await expect(loadAgentConfig(path)).rejects.toThrow(/memory/);
    }
    await writeFile(path, JSON.stringify({ ...original, memory: undefined }));
    await expect(loadAgentConfig(path)).rejects.toThrow(/memory/);
  });
});

describe("loadAgentConfig startingDeck and unlockAll", () => {
  // The committed config with the given fields set (or removed, for undefined).
  async function configWith(fields: Record<string, unknown>): Promise<string> {
    const original = JSON.parse(await readFile(join(REPO_ROOT, "config", "agent.json"), "utf8")) as Record<string, unknown>;
    const path = join(dir, "agent.json");
    await writeFile(path, JSON.stringify({ ...original, ...fields }));
    return path;
  }

  it("accepts mode model with no priority and a null difficulty, and unlockAll as a boolean", async () => {
    const path = await configWith({ startingDeck: { mode: "model", priority: [], difficulty: null }, unlockAll: true });
    const config = await loadAgentConfig(path);
    expect(config.startingDeck).toEqual({ mode: "model", priority: [], difficulty: null });
    expect(config.unlockAll).toBe(true);
  });

  it("accepts mode harness with a priority list and each chip level from 0 to 4", async () => {
    for (const difficulty of [0, 1, 2, 3, 4]) {
      const path = await configWith({ startingDeck: { mode: "harness", priority: ["glitched", "hearts"], difficulty } });
      expect((await loadAgentConfig(path)).startingDeck).toEqual({ mode: "harness", priority: ["glitched", "hearts"], difficulty });
    }
  });

  it("accepts mode weighted with an empty priority list", async () => {
    const path = await configWith({ startingDeck: { mode: "weighted", priority: [], difficulty: 0 } });
    expect((await loadAgentConfig(path)).startingDeck).toEqual({ mode: "weighted", priority: [], difficulty: 0 });
  });

  it("rejects mode harness with an empty priority list", async () => {
    const path = await configWith({ startingDeck: { mode: "harness", priority: [], difficulty: 0 } });
    await expect(loadAgentConfig(path)).rejects.toThrow(/priority/);
  });

  it("rejects a difficulty outside 0 to 4, or not an integer", async () => {
    for (const difficulty of [5, -1, 1.5, "0"]) {
      const path = await configWith({ startingDeck: { mode: "harness", priority: ["glitched"], difficulty } });
      await expect(loadAgentConfig(path)).rejects.toThrow(/difficulty/);
    }
  });

  it("rejects an unknown mode and unknown keys in startingDeck", async () => {
    const mode = await configWith({ startingDeck: { mode: "auto", priority: ["glitched"], difficulty: 0 } });
    await expect(loadAgentConfig(mode)).rejects.toThrow(/startingDeck\.mode/);
    const extra = await configWith({ startingDeck: { mode: "harness", priority: ["glitched"], difficulty: 0, quota: 1 } });
    await expect(loadAgentConfig(extra)).rejects.toThrow(/quota/);
  });

  it("rejects a config without startingDeck or unlockAll, and a non-boolean unlockAll", async () => {
    await expect(loadAgentConfig(await configWith({ startingDeck: undefined }))).rejects.toThrow(/startingDeck/);
    await expect(loadAgentConfig(await configWith({ unlockAll: undefined }))).rejects.toThrow(/unlockAll/);
    await expect(loadAgentConfig(await configWith({ unlockAll: "yes" }))).rejects.toThrow(/unlockAll/);
  });
});

describe("loadAgentConfig stopAfterFloor", () => {
  // The committed config with the given fields set (or removed, for undefined).
  async function configWith(fields: Record<string, unknown>): Promise<string> {
    const original = JSON.parse(await readFile(join(REPO_ROOT, "config", "agent.json"), "utf8")) as Record<string, unknown>;
    const path = join(dir, "agent.json");
    await writeFile(path, JSON.stringify({ ...original, ...fields }));
    return path;
  }

  it("accepts null (off) and a floor name", async () => {
    expect((await loadAgentConfig(await configWith({ stopAfterFloor: null }))).stopAfterFloor).toBeNull();
    expect((await loadAgentConfig(await configWith({ stopAfterFloor: "tavern" }))).stopAfterFloor).toBe("tavern");
  });

  it("rejects an empty floor name, a non-string, and a config without the key", async () => {
    await expect(loadAgentConfig(await configWith({ stopAfterFloor: "" }))).rejects.toThrow(/stopAfterFloor/);
    await expect(loadAgentConfig(await configWith({ stopAfterFloor: 1 }))).rejects.toThrow(/stopAfterFloor/);
    await expect(loadAgentConfig(await configWith({ stopAfterFloor: undefined }))).rejects.toThrow(/stopAfterFloor/);
  });
});

describe("loadManualViewerConfig", () => {
  it("reads the port and fps of the viewer object of the committed config", async () => {
    const original = JSON.parse(await readFile(join(REPO_ROOT, "config", "agent.json"), "utf8")) as {
      viewer: { port: number; fps: number };
    };
    expect(await loadManualViewerConfig(join(REPO_ROOT, "config", "agent.json"))).toEqual({
      port: original.viewer.port,
      fps: original.viewer.fps,
    });
  });

  it("ignores the agent's enabled and saveDecisionFrames, and any other key of the file", async () => {
    const path = join(dir, "agent.json");
    const viewer = { enabled: "no", port: 47810, fps: 2, saveDecisionFrames: 7 };
    await writeFile(path, JSON.stringify({ model: "not checked here", viewer }));
    expect(await loadManualViewerConfig(path)).toEqual({ port: 47810, fps: 2 });
  });

  it("rejects a port or fps out of range, and a file with no viewer object", async () => {
    const path = join(dir, "agent.json");
    await writeFile(path, JSON.stringify({ viewer: { port: 0, fps: 5 } }));
    await expect(loadManualViewerConfig(path)).rejects.toThrow(/viewer/);
    await writeFile(path, JSON.stringify({ viewer: { port: 47800, fps: 61 } }));
    await expect(loadManualViewerConfig(path)).rejects.toThrow(/viewer/);
    await writeFile(path, JSON.stringify({ model: "x" }));
    await expect(loadManualViewerConfig(path)).rejects.toThrow(/viewer/);
  });
});
