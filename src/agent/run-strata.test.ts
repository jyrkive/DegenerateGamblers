import { describe, expect, it } from "vitest";
import { fakeFetch, json } from "../chat/client-test-support.js";
import { checkStrataStartup } from "./run.js";

// The model list of a running server, with the context size the preset reports.
function servingModel(contextTokens: number): Response {
  // The wire name is snake_case, so the entry is built from pairs.
  const model = Object.fromEntries<unknown>([
    ["id", "qwen4-35b-a3b-compact"],
    ["max_model_len", contextTokens],
  ]);
  return json({ object: "list", data: [model] });
}

describe("checkStrataStartup", () => {
  it("returns the line to log with the model ids and the context when the server answers", async () => {
    const { fn } = fakeFetch([servingModel(229376)]);
    const line = await checkStrataStartup(196608, fn);
    expect(line).toBe("strata at http://127.0.0.1:8080: models qwen4-35b-a3b-compact, context 229376 tokens");
  });

  it("says the context is unknown and no model is listed when the server lists none", async () => {
    const { fn } = fakeFetch([json({ object: "list", data: [] })]);
    const line = await checkStrataStartup(196608, fn);
    expect(line).toBe("strata at http://127.0.0.1:8080: models none listed, context unknown");
  });

  it("stops the run, with the reason in parentheses, when nothing answers", async () => {
    const { fn } = fakeFetch([new TypeError("fetch failed")]);
    await expect(checkStrataStartup(196608, fn)).rejects.toThrow(
      'nothing answers at http://127.0.0.1:8080; start Strata (strata launch --preset "Qwen4-35B-A3B") and run again (Strata did not answer: fetch failed)',
    );
  });

  it("stops the run, with the status in parentheses, when the answer is not a 200", async () => {
    const { fn } = fakeFetch([json({ error: "loading" }, 503)]);
    await expect(checkStrataStartup(196608, fn)).rejects.toThrow(
      'start Strata (strata launch --preset "Qwen4-35B-A3B") and run again (Strata returned HTTP 503)',
    );
  });

  it("stops the run when summarizeAtTokens is not below the server's context, naming both numbers", async () => {
    const { fn } = fakeFetch([servingModel(196608)]);
    await expect(checkStrataStartup(196608, fn)).rejects.toThrow(
      "summarizeAtTokens is 196608, which is not below the Strata server's context of 196608 tokens",
    );
  });
});
