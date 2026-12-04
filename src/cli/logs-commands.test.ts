import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { configuredSecrets } from "./logs-commands.js";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

// Test-only variable names. Their values are fakes; the real keys are never read by these tests.
const KEY_ONE = "DNDG_HARNESS_TEST_SECRET_ONE";
const KEY_TWO = "DNDG_HARNESS_TEST_SECRET_TWO";
const KEY_EMPTY = "DNDG_HARNESS_TEST_SECRET_EMPTY";
const KEY_UNSET = "DNDG_HARNESS_TEST_SECRET_UNSET";

let dir = "";
// The values the environment had before the test, so the test can put them back.
const savedEnv = new Map<string, string | undefined>();

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dndg-logs-commands-"));
  savedEnv.clear();
});

afterEach(async () => {
  for (const [name, value] of savedEnv) {
    if (value === undefined) {
      Reflect.deleteProperty(process.env, name);
    } else {
      process.env[name] = value;
    }
  }
  savedEnv.clear();
  await rm(dir, { recursive: true, force: true });
});

function setEnv(name: string, value: string): void {
  if (!savedEnv.has(name)) {
    savedEnv.set(name, process.env[name]);
  }
  process.env[name] = value;
}

function unsetEnv(name: string): void {
  if (!savedEnv.has(name)) {
    savedEnv.set(name, process.env[name]);
  }
  Reflect.deleteProperty(process.env, name);
}

// Writes a copy of the committed default config with the given fields changed. Its envFile names a file that does not
// exist, so the real .env of the repo is never read.
async function writeConfig(name: string, fields: Record<string, unknown>): Promise<string> {
  const original = JSON.parse(await readFile(join(REPO_ROOT, "config", "agent.json"), "utf8")) as Record<string, unknown>;
  const path = join(dir, name);
  await writeFile(path, JSON.stringify({ ...original, envFile: "no-such-env-file.env", ...fields }));
  return path;
}

describe("configuredSecrets", () => {
  it("collects the key of every agent config in the folder", async () => {
    await writeConfig("agent.one.json", { apiKeyEnv: KEY_ONE });
    await writeConfig("agent.two.json", { apiKeyEnv: KEY_TWO });
    setEnv(KEY_ONE, "test-key-one");
    setEnv(KEY_TWO, "test-key-two");

    const secrets = await configuredSecrets(dir);

    expect(secrets).toContain("test-key-one");
    expect(secrets).toContain("test-key-two");
    expect(secrets).toHaveLength(2);
  });

  it("ignores a file that is not an agent config and still returns the key of the one that is", async () => {
    await writeConfig("agent.json", { apiKeyEnv: KEY_ONE });
    await writeFile(join(dir, "not-a-config.json"), JSON.stringify({ hello: "world" }));
    setEnv(KEY_ONE, "test-key-one");

    const secrets = await configuredSecrets(dir);

    expect(secrets).toEqual(["test-key-one"]);
  });

  it("adds no key for a variable that is unset or empty", async () => {
    await writeConfig("agent.empty.json", { apiKeyEnv: KEY_EMPTY });
    await writeConfig("agent.unset.json", { apiKeyEnv: KEY_UNSET });
    setEnv(KEY_EMPTY, "");
    unsetEnv(KEY_UNSET);

    const secrets = await configuredSecrets(dir);

    expect(secrets).toEqual([]);
  });

  it("adds no key for a config with a null apiKeyEnv, and still returns the keys of the others", async () => {
    await writeConfig("agent.strata.json", { backend: "strata", apiKeyEnv: null });
    await writeConfig("agent.one.json", { apiKeyEnv: KEY_ONE });
    setEnv(KEY_ONE, "test-key-one");

    const secrets = await configuredSecrets(dir);

    expect(secrets).toEqual(["test-key-one"]);
  });
});
