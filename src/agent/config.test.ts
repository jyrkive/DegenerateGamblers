import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_REPL_CONFIG, loadAgentConfig, loadManualViewerConfig, REASONING_EFFORTS, replLimits } from "./config.js";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dndg-agent-config-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

// The committed config/agent.json as an object.
async function committedConfig(): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(REPO_ROOT, "config", "agent.json"), "utf8")) as Record<string, unknown>;
}

// A copy of the committed config with the given fields set (or removed, for undefined), written to the temp dir.
async function configWith(fields: Record<string, unknown>): Promise<string> {
  const path = join(dir, "agent.json");
  await writeFile(path, JSON.stringify({ ...(await committedConfig()), ...fields }));
  return path;
}

const KEY_ENV_BY_BACKEND: Record<"openrouter" | "deepseek" | "ollama" | "strata", string | null> = {
  openrouter: "OPENROUTER_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  ollama: "OLLAMA_API_KEY",
  strata: null,
};

describe("loadAgentConfig", () => {
  // The user changes the model of the default config often, so this test only checks what does not change with it.
  it("loads the committed config/agent.json with a backend that matches its key", async () => {
    const config = await loadAgentConfig(join(REPO_ROOT, "config", "agent.json"));
    expect(["openrouter", "deepseek", "ollama", "strata"]).toContain(config.backend);
    expect(config.apiKeyEnv).toBe(KEY_ENV_BY_BACKEND[config.backend]);
    expect(config.model.length).toBeGreaterThan(0);
    expect(REASONING_EFFORTS).toContain(config.reasoningEffort);
  });

  it("loads the other committed configs with a backend that matches its key", async () => {
    for (const name of ["agent.openrouter.json", "agent.memtest.json", "agent.strata.json"]) {
      const config = await loadAgentConfig(join(REPO_ROOT, "config", name));
      expect(config.apiKeyEnv).toBe(KEY_ENV_BY_BACKEND[config.backend]);
    }
  });

  it("rejects an unknown or missing backend", async () => {
    const original = await committedConfig();
    const path = join(dir, "agent.json");
    await writeFile(path, JSON.stringify({ ...original, backend: "gemini" }));
    await expect(loadAgentConfig(path)).rejects.toThrow(/backend/);
    const withoutBackend: Record<string, unknown> = { ...original };
    delete withoutBackend.backend;
    await writeFile(path, JSON.stringify(withoutBackend));
    await expect(loadAgentConfig(path)).rejects.toThrow(/backend/);
  });

  it("accepts stream as true or false and requires it to be a boolean", async () => {
    const original = await committedConfig();
    const path = join(dir, "agent.json");
    for (const stream of [true, false]) {
      await writeFile(path, JSON.stringify({ ...original, stream }));
      expect((await loadAgentConfig(path)).stream).toBe(stream);
    }
    await writeFile(path, JSON.stringify({ ...original, stream: "yes" }));
    await expect(loadAgentConfig(path)).rejects.toThrow(/stream/);
  });

  it("accepts finalTurnPromptFile as a path or null and rejects an empty string", async () => {
    const original = await committedConfig();
    const path = join(dir, "agent.json");
    await writeFile(path, JSON.stringify({ ...original, finalTurnPromptFile: null }));
    expect((await loadAgentConfig(path)).finalTurnPromptFile).toBeNull();
    await writeFile(path, JSON.stringify({ ...original, finalTurnPromptFile: "" }));
    await expect(loadAgentConfig(path)).rejects.toThrow(/finalTurnPromptFile/);
  });

  it("requires summaryMemoryPromptFile to be a non-empty path", async () => {
    const original = await committedConfig();
    const path = join(dir, "agent.json");
    const withoutField: Record<string, unknown> = { ...original };
    delete withoutField.summaryMemoryPromptFile;
    await writeFile(path, JSON.stringify(withoutField));
    await expect(loadAgentConfig(path)).rejects.toThrow(/summaryMemoryPromptFile/);
    await writeFile(path, JSON.stringify({ ...original, summaryMemoryPromptFile: "" }));
    await expect(loadAgentConfig(path)).rejects.toThrow(/summaryMemoryPromptFile/);
  });

  it("rejects unknown keys, including the removed history and notes keys", async () => {
    const original = await committedConfig();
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

describe("loadAgentConfig removed JSON answer format", () => {
  it("rejects the answerFormat and structuredOutput keys as unknown", async () => {
    await expect(loadAgentConfig(await configWith({ answerFormat: "tool" }))).rejects.toThrow(/answerFormat/);
    await expect(loadAgentConfig(await configWith({ answerFormat: "json" }))).rejects.toThrow(/answerFormat/);
    await expect(loadAgentConfig(await configWith({ structuredOutput: true }))).rejects.toThrow(/structuredOutput/);
    await expect(loadAgentConfig(await configWith({ structuredOutput: "auto" }))).rejects.toThrow(/structuredOutput/);
  });

  it("requires the reasoning passback with the DeepSeek backend", async () => {
    const refused = await configWith({ backend: "deepseek", model: "deepseek-flash", apiKeyEnv: "DEEPSEEK_API_KEY", includeReasoningInHistory: false });
    await expect(loadAgentConfig(refused)).rejects.toThrow(/includeReasoningInHistory/);
    await expect(loadAgentConfig(refused)).rejects.toThrow(/must be true with the DeepSeek backend/);
    const accepted = await configWith({ backend: "deepseek", model: "deepseek-flash", apiKeyEnv: "DEEPSEEK_API_KEY", includeReasoningInHistory: true });
    expect((await loadAgentConfig(accepted)).includeReasoningInHistory).toBe(true);
  });

  it("does not require the reasoning passback with the other backends", async () => {
    const path = await configWith({ backend: "openrouter", apiKeyEnv: "OPENROUTER_API_KEY", includeReasoningInHistory: false });
    expect((await loadAgentConfig(path)).includeReasoningInHistory).toBe(false);
  });
});

describe("loadAgentConfig apiKeyEnv", () => {
  it("refuses a null apiKeyEnv for the cloud backends, which need a key", async () => {
    for (const backend of ["openrouter", "deepseek", "ollama"]) {
      const path = await configWith({ backend, apiKeyEnv: null });
      await expect(loadAgentConfig(path)).rejects.toThrow(/apiKeyEnv: may be null only with the strata backend/);
    }
  });

  it("accepts a null apiKeyEnv with the strata backend, and a variable name with it too", async () => {
    expect((await loadAgentConfig(await configWith({ backend: "strata", apiKeyEnv: null }))).apiKeyEnv).toBeNull();
    expect((await loadAgentConfig(await configWith({ backend: "strata", apiKeyEnv: "STRATA_KEY" }))).apiKeyEnv).toBe(
      "STRATA_KEY",
    );
  });

  it("rejects a variable name that is not a valid identifier, with either backend", async () => {
    await expect(loadAgentConfig(await configWith({ backend: "strata", apiKeyEnv: "not a name" }))).rejects.toThrow(/apiKeyEnv/);
    await expect(loadAgentConfig(await configWith({ apiKeyEnv: "" }))).rejects.toThrow(/apiKeyEnv/);
  });
});

describe("loadAgentConfig direction", () => {
  it("rejects a config without a direction block", async () => {
    const original = await committedConfig();
    const path = join(dir, "agent.json");
    const withoutField: Record<string, unknown> = { ...original };
    delete withoutField.direction;
    await writeFile(path, JSON.stringify(withoutField));
    await expect(loadAgentConfig(path)).rejects.toThrow(/direction/);
  });

  it("rejects a direction block with a bad field, an unknown key or a missing one", async () => {
    const original = await committedConfig();
    const path = join(dir, "agent.json");
    const direction = { ...(original.direction as Record<string, unknown>) };
    const bad: Record<string, unknown>[] = [
      { ...direction, enabled: "yes" },
      { ...direction, promptFiles: [] },
      { ...direction, auditPromptFiles: [""] },
      { ...direction, auditLogChars: 0 },
      { ...direction, auditLogChars: 1.5 },
      { ...direction, decisionLogChars: 0 },
      { ...direction, decisionLogChars: 1.5 },
      { ...direction, sleeveLogChars: 0 },
      { ...direction, sleeveLogChars: 1.5 },
      { ...direction, reviewPromptFiles: ["prompts/direction-review.md"] },
      { ...direction, reviewSectionMaxChars: 4000 },
      { ...direction, searchPromptFile: "" },
      { ...direction, thresholds: [0] },
      { ...direction, thresholds: [1.5] },
      { ...direction, thresholds: [0.6, 0.5] },
      { ...direction, thresholds: [0.5, 0.5] },
      { ...direction, maxOutputTokens: 0 },
      { ...direction, maxToolRounds: 1.5 },
      { ...direction, searchChunkChars: -1 },
      { ...direction, searchSampleChars: 0 },
      { ...direction, searchSampleChars: 1.5 },
      { ...direction, searchReasoningEffort: "extreme" },
      { ...direction, searchReasoningEffort: null },
      { ...direction, digestRounds: 0 },
      { ...direction, model: "" },
      { ...direction, reasoningEffort: "extreme" },
      { ...direction, auditModel: "" },
      { ...direction, auditReasoningEffort: "extreme" },
      { ...direction, searchModel: 3 },
      { ...direction, quota: 1 },
    ];
    for (const block of bad) {
      await writeFile(path, JSON.stringify({ ...original, direction: block }));
      await expect(loadAgentConfig(path)).rejects.toThrow(/direction/);
    }
    for (const key of [
      "digestRounds",
      "searchSampleChars",
      "searchReasoningEffort",
      "auditPromptFiles",
      "auditLogChars",
      "decisionLogChars",
      "sleeveLogChars",
      "model",
      "reasoningEffort",
      "auditModel",
      "auditReasoningEffort",
      "searchModel",
    ]) {
      const withoutKey: Record<string, unknown> = Object.fromEntries(Object.entries(direction).filter(([name]) => name !== key));
      await writeFile(path, JSON.stringify({ ...original, direction: withoutKey }));
      await expect(loadAgentConfig(path)).rejects.toThrow(new RegExp(key));
    }
  });

  it("accepts every reasoning effort for the memory search, as it does for the player", async () => {
    const original = await committedConfig();
    const path = join(dir, "agent.json");
    const direction = { ...(original.direction as Record<string, unknown>) };
    for (const effort of REASONING_EFFORTS) {
      await writeFile(path, JSON.stringify({ ...original, direction: { ...direction, searchReasoningEffort: effort } }));
      expect((await loadAgentConfig(path)).direction.searchReasoningEffort).toBe(effort);
    }
  });

  it("accepts null or a model and effort for each per-role setting of the director, the memory auditor and the search", async () => {
    const original = await committedConfig();
    const path = join(dir, "agent.json");
    const direction = { ...(original.direction as Record<string, unknown>) };
    const roles = { model: "director/model", auditModel: "auditor/model", searchModel: "search/model" };
    await writeFile(path, JSON.stringify({ ...original, direction: { ...direction, ...roles } }));
    expect((await loadAgentConfig(path)).direction).toMatchObject(roles);
    for (const effort of REASONING_EFFORTS) {
      const keyed = { ...direction, reasoningEffort: effort, auditReasoningEffort: effort };
      await writeFile(path, JSON.stringify({ ...original, direction: keyed }));
      expect((await loadAgentConfig(path)).direction).toMatchObject({ reasoningEffort: effort, auditReasoningEffort: effort });
    }
    const unset = { ...direction, model: null, reasoningEffort: null, auditModel: null, auditReasoningEffort: null, searchModel: null };
    await writeFile(path, JSON.stringify({ ...original, direction: unset }));
    expect((await loadAgentConfig(path)).direction).toMatchObject({
      model: null,
      reasoningEffort: null,
      auditModel: null,
      auditReasoningEffort: null,
      searchModel: null,
    });
  });

  it("accepts thresholds up to 1 and an empty list, and a disabled block", async () => {
    const original = await committedConfig();
    const path = join(dir, "agent.json");
    const direction = { ...(original.direction as Record<string, unknown>) };
    await writeFile(path, JSON.stringify({ ...original, direction: { ...direction, thresholds: [0.5, 1] } }));
    expect((await loadAgentConfig(path)).direction.thresholds).toEqual([0.5, 1]);
    await writeFile(path, JSON.stringify({ ...original, direction: { ...direction, thresholds: [], enabled: false } }));
    expect((await loadAgentConfig(path)).direction).toMatchObject({ enabled: false, thresholds: [] });
    await writeFile(path, JSON.stringify({ ...original, direction: { ...direction, auditPromptFiles: [], enabled: false } }));
    expect((await loadAgentConfig(path)).direction).toMatchObject({ enabled: false, auditPromptFiles: [] });
  });
});

describe("loadAgentConfig pricing", () => {
  it("loads the committed config with a price table whose entries are all nonnegative", async () => {
    // The committed prices change with the model, so this checks only the shape: every entry is a nonnegative price.
    const config = await loadAgentConfig(join(REPO_ROOT, "config", "agent.json"));
    for (const price of Object.values(config.pricing)) {
      expect(price.inputUsdPerMTok).toBeGreaterThanOrEqual(0);
      expect(price.cachedInputUsdPerMTok).toBeGreaterThanOrEqual(0);
      expect(price.outputUsdPerMTok).toBeGreaterThanOrEqual(0);
    }
  });

  it("accepts a price per model with nonnegative token prices", async () => {
    const pricing = Object.fromEntries([
      ["deepseek-flash", { inputUsdPerMTok: 0.14, cachedInputUsdPerMTok: 0.0028, outputUsdPerMTok: 0.28 }],
      ["free/model", { inputUsdPerMTok: 0, cachedInputUsdPerMTok: 0, outputUsdPerMTok: 0 }],
    ]);
    expect((await loadAgentConfig(await configWith({ pricing }))).pricing).toEqual(pricing);
  });

  it("rejects a negative price, a missing or unknown price field, an unknown key, and a missing table", async () => {
    const price = { inputUsdPerMTok: 1, cachedInputUsdPerMTok: 0.1, outputUsdPerMTok: 2 };
    for (const bad of [
      { ...price, inputUsdPerMTok: -1 },
      { ...price, outputUsdPerMTok: "2" },
      { inputUsdPerMTok: 1, outputUsdPerMTok: 2 },
      { ...price, currency: "EUR" },
    ]) {
      const table = Object.fromEntries([["some/model", bad]]);
      await expect(loadAgentConfig(await configWith({ pricing: table }))).rejects.toThrow(/pricing/);
    }
    await expect(loadAgentConfig(await configWith({ pricing: undefined }))).rejects.toThrow(/pricing/);
  });
});

describe("loadAgentConfig viewer", () => {
  it("loads the viewer block with its defaults from config/agent.json", async () => {
    const config = await loadAgentConfig(join(REPO_ROOT, "config", "agent.json"));
    expect(config.viewer).toEqual({ enabled: true, port: 47800, fps: 60, saveDecisionFrames: true });
  });

  it("rejects a port outside 1..65535 and an fps above 60", async () => {
    const original = await committedConfig();
    const path = join(dir, "agent.json");
    const viewer = { enabled: true, port: 47800, fps: 5, saveDecisionFrames: true };
    for (const bad of [{ ...viewer, port: 0 }, { ...viewer, port: 65536 }, { ...viewer, port: 1.5 }, { ...viewer, fps: 61 }]) {
      await writeFile(path, JSON.stringify({ ...original, viewer: bad }));
      await expect(loadAgentConfig(path)).rejects.toThrow(/viewer/);
    }
  });

  it("rejects unknown keys inside the viewer block", async () => {
    const original = await committedConfig();
    const path = join(dir, "agent.json");
    await writeFile(path, JSON.stringify({ ...original, viewer: { enabled: true, port: 47800, fps: 5, saveDecisionFrames: true, quality: 80 } }));
    await expect(loadAgentConfig(path)).rejects.toThrow(/quality/);
  });

  it("loads the memory block from config/agent.json", async () => {
    const config = await loadAgentConfig(join(REPO_ROOT, "config", "agent.json"));
    expect(config.memory).toEqual({ enabled: true, database: "data/memory.sqlite", maxTextChars: 2000 });
  });

  it("rejects a memory block with a bad text limit, an empty database path or unknown keys, and one that is missing", async () => {
    const original = await committedConfig();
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

describe("loadAgentConfig repetitionRetries", () => {
  it("loads the committed configs with 3 re-sends, and accepts null (off) and a nonnegative integer", async () => {
    expect((await loadAgentConfig(join(REPO_ROOT, "config", "agent.json"))).repetitionRetries).toBe(3);
    expect((await loadAgentConfig(await configWith({ repetitionRetries: null }))).repetitionRetries).toBeNull();
    expect((await loadAgentConfig(await configWith({ repetitionRetries: 0 }))).repetitionRetries).toBe(0);
    expect((await loadAgentConfig(await configWith({ repetitionRetries: 5 }))).repetitionRetries).toBe(5);
  });

  it("rejects a negative or fractional number, a string, and a config without the key", async () => {
    for (const value of [-1, 1.5, "3"]) {
      await expect(loadAgentConfig(await configWith({ repetitionRetries: value }))).rejects.toThrow(/repetitionRetries/);
    }
    await expect(loadAgentConfig(await configWith({ repetitionRetries: undefined }))).rejects.toThrow(/repetitionRetries/);
  });
});

describe("loadAgentConfig stopAfterFloors", () => {
  it("accepts null (off) and a positive integer", async () => {
    expect((await loadAgentConfig(await configWith({ stopAfterFloors: null }))).stopAfterFloors).toBeNull();
    expect((await loadAgentConfig(await configWith({ stopAfterFloors: 1 }))).stopAfterFloors).toBe(1);
    expect((await loadAgentConfig(await configWith({ stopAfterFloors: 5 }))).stopAfterFloors).toBe(5);
  });

  it("rejects zero, a negative or fractional number, a string, and a config without the key", async () => {
    for (const value of [0, -1, 1.5, "3", ""]) {
      await expect(loadAgentConfig(await configWith({ stopAfterFloors: value }))).rejects.toThrow(/stopAfterFloors/);
    }
    await expect(loadAgentConfig(await configWith({ stopAfterFloors: undefined }))).rejects.toThrow(/stopAfterFloors/);
  });

  it("rejects the old stopAfterFloor key, which is no longer in the schema", async () => {
    await expect(loadAgentConfig(await configWith({ stopAfterFloor: "tavern" }))).rejects.toThrow(
      /Unrecognized key: "stopAfterFloor"/,
    );
  });
});

describe("loadAgentConfig split", () => {
  // The fields a split run needs: the split on, and the limits and the fresh profile it must not have.
  const SPLIT_ON = {
    split: { enabled: true, graceTokens: 1000 },
    maxDecisions: null,
    maxCostUsdPerRun: null,
    stopAfterFloors: null,
    freshProfile: false,
  };

  it("accepts the split block with a boolean enabled and a positive integer graceTokens", async () => {
    const config = await loadAgentConfig(await configWith(SPLIT_ON));
    expect(config.split).toEqual({ enabled: true, graceTokens: 1000 });
    const off = await loadAgentConfig(await configWith({ split: { enabled: false, graceTokens: 32768 } }));
    expect(off.split.enabled).toBe(false);
  });

  it("requires the split block, its keys, and a valid enabled and graceTokens", async () => {
    await expect(loadAgentConfig(await configWith({ split: undefined }))).rejects.toThrow(/split/);
    await expect(loadAgentConfig(await configWith({ split: { enabled: "yes", graceTokens: 1 } }))).rejects.toThrow(/enabled/);
    for (const graceTokens of [0, -1, 1.5, "3"]) {
      await expect(loadAgentConfig(await configWith({ split: { enabled: true, graceTokens } }))).rejects.toThrow(/graceTokens/);
    }
    await expect(loadAgentConfig(await configWith({ split: { enabled: true, graceTokens: 1, extra: 1 } }))).rejects.toThrow(
      /Unrecognized key: "extra"/,
    );
  });

  it("accepts the limits and a fresh profile with the split off", async () => {
    const config = await loadAgentConfig(
      await configWith({
        split: { enabled: false, graceTokens: 32768 },
        maxDecisions: 50,
        maxCostUsdPerRun: 1,
        stopAfterFloors: 2,
        freshProfile: true,
      }),
    );
    expect(config.maxDecisions).toBe(50);
    expect(config.maxCostUsdPerRun).toBe(1);
    expect(config.freshProfile).toBe(true);
  });

  it("accepts null maxDecisions and maxCostUsdPerRun, which mean no limit", async () => {
    const config = await loadAgentConfig(await configWith({ ...SPLIT_ON, split: { enabled: false, graceTokens: 32768 }, maxDecisions: null, maxCostUsdPerRun: null }));
    expect(config.maxDecisions).toBeNull();
    expect(config.maxCostUsdPerRun).toBeNull();
  });

  it("rejects a split run with a decision, cost or floor limit, or with a fresh profile", async () => {
    for (const field of [{ maxDecisions: 5 }, { maxCostUsdPerRun: 1 }, { stopAfterFloors: 2 }]) {
      await expect(loadAgentConfig(await configWith({ ...SPLIT_ON, ...field }))).rejects.toThrow(/split\.enabled is true/);
    }
    await expect(loadAgentConfig(await configWith({ ...SPLIT_ON, freshProfile: true }))).rejects.toThrow(
      /freshProfile.*split\.enabled is true/,
    );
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

describe("the repl block", () => {
  it("is required", async () => {
    await expect(loadAgentConfig(await configWith({ repl: undefined }))).rejects.toThrow(/repl/);
  });

  it("rejects an unknown key and a limit below its minimum", async () => {
    await expect(loadAgentConfig(await configWith({ repl: { ...DEFAULT_REPL_CONFIG, extra: 1 } }))).rejects.toThrow(/repl/);
    await expect(
      loadAgentConfig(await configWith({ repl: { ...DEFAULT_REPL_CONFIG, maxScriptsPerReply: 0 } })),
    ).rejects.toThrow(/repl\.maxScriptsPerReply/);
  });

  it("accepts null for maxActsPerScript, and rejects a total cap below the entry cap", async () => {
    const unlimited = await loadAgentConfig(await configWith({ repl: { ...DEFAULT_REPL_CONFIG, maxActsPerScript: null } }));
    expect(unlimited.repl.maxActsPerScript).toBeNull();
    await expect(
      loadAgentConfig(
        await configWith({ repl: { ...DEFAULT_REPL_CONFIG, envMaxEntryBytes: 2048, envMaxTotalBytes: 1024 } }),
      ),
    ).rejects.toThrow(/envMaxTotalBytes/);
  });

  it("gives the sandbox limits of the block to replLimits", () => {
    expect(replLimits(DEFAULT_REPL_CONFIG)).toEqual({
      memoryLimitMb: DEFAULT_REPL_CONFIG.memoryLimitMb,
      scriptCpuMs: DEFAULT_REPL_CONFIG.scriptCpuMs,
      scriptWallMs: DEFAULT_REPL_CONFIG.scriptWallMs,
      maxActsPerScript: DEFAULT_REPL_CONFIG.maxActsPerScript,
      maxPickerChain: DEFAULT_REPL_CONFIG.maxPickerChain,
      maxOutputChars: DEFAULT_REPL_CONFIG.maxOutputChars,
      maxConsoleEntries: DEFAULT_REPL_CONFIG.maxConsoleEntries,
      sleepMaxMs: DEFAULT_REPL_CONFIG.sleepMaxMs,
    });
  });
});
