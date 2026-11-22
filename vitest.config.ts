import { defineConfig } from "vitest/config";

// isolated-vm needs --no-node-snapshot on Node 22, so the test workers are started with it (see docs §5.17).
export default defineConfig({
  test: {
    pool: "forks",
    execArgv: ["--no-node-snapshot"],
  },
});
