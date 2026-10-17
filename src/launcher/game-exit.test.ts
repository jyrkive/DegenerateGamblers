import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { describeGameExit, watchGameExit } from "./game-exit.js";

describe("watchGameExit", () => {
  it("reports no exit while the game runs", () => {
    const watch = watchGameExit(new EventEmitter());
    expect(watch.status()).toBeUndefined();
  });

  it("records a game that exits on its own as exited before dispose", () => {
    const child = new EventEmitter();
    const watch = watchGameExit(child);
    child.emit("exit", 3221226505, null);
    expect(watch.status()).toEqual({ code: 3221226505, signal: null, beforeDispose: true });
  });

  it("records an exit after markDispose as the launcher's own kill", () => {
    const child = new EventEmitter();
    const watch = watchGameExit(child);
    watch.markDispose();
    child.emit("exit", 1, null);
    expect(watch.status()).toEqual({ code: 1, signal: null, beforeDispose: false });
  });

  it("keeps the first exit", () => {
    const child = new EventEmitter();
    const watch = watchGameExit(child);
    child.emit("exit", 0, null);
    child.emit("exit", 1, null);
    expect(watch.status()?.code).toBe(0);
  });
});

describe("describeGameExit", () => {
  it("says when no exit was seen", () => {
    expect(describeGameExit(undefined)).toBe("exit not seen");
  });

  it("names a signal when there is one, otherwise the code", () => {
    expect(describeGameExit({ code: null, signal: "SIGKILL", beforeDispose: true })).toBe(
      "signal SIGKILL, before the launcher closed it",
    );
    expect(describeGameExit({ code: 1, signal: null, beforeDispose: false })).toBe(
      "code 1, after the launcher closed it",
    );
    expect(describeGameExit({ code: 0xc0000005, signal: null, beforeDispose: true })).toBe(
      "code 3221225477 (0xC0000005), before the launcher closed it",
    );
  });
});
