import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadEnvFileIfPresent } from "./env.js";

// Test-only variable names. The real .env is never read by these tests.
const NEW_KEY = "DNDG_HARNESS_TEST_ENV_NEW";
const EXISTING_KEY = "DNDG_HARNESS_TEST_ENV_EXISTING";

let dir = "";

function unset(name: string): void {
  Reflect.deleteProperty(process.env, name);
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dndg-agent-env-"));
  unset(NEW_KEY);
  process.env[EXISTING_KEY] = "from-environment";
});

afterEach(async () => {
  unset(NEW_KEY);
  unset(EXISTING_KEY);
  await rm(dir, { recursive: true, force: true });
});

describe("loadEnvFileIfPresent", () => {
  it("loads variables from the file and keeps variables already in the environment", async () => {
    const path = join(dir, "test.env");
    await writeFile(path, `${NEW_KEY}=from-file\n${EXISTING_KEY}=from-file\n`);
    expect(loadEnvFileIfPresent(path)).toBe(true);
    expect(process.env[NEW_KEY]).toBe("from-file");
    expect(process.env[EXISTING_KEY]).toBe("from-environment");
  });

  it("does nothing and reports false when the file does not exist", () => {
    expect(loadEnvFileIfPresent(join(dir, "missing.env"))).toBe(false);
    expect(process.env[NEW_KEY]).toBeUndefined();
  });
});
