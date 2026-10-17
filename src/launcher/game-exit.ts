import type { EventEmitter } from "node:events";

// How the game process ended. beforeDispose is true when the game exited on its own, before the launcher closed it.
export interface GameExit {
  readonly code: number | null;
  readonly signal: string | null;
  readonly beforeDispose: boolean;
}

export interface ExitWatch {
  readonly status: () => GameExit | undefined;
  // Called before the launcher kills the game, so the exit that follows is not counted as a crash.
  readonly markDispose: () => void;
}

// Records how the child process exits. Attach it right after spawning, before any exit can be missed.
export function watchGameExit(child: EventEmitter): ExitWatch {
  let exit: GameExit | undefined;
  let disposing = false;
  child.once("exit", (code: number | null, signal: string | null) => {
    exit = { code, signal, beforeDispose: !disposing };
  });
  return {
    status: () => exit,
    markDispose: () => {
      disposing = true;
    },
  };
}

export function describeGameExit(exit: GameExit | undefined): string {
  if (exit === undefined) {
    return "exit not seen";
  }
  const how = exit.signal !== null ? `signal ${exit.signal}` : describeCode(exit.code);
  const when = exit.beforeDispose ? "before the launcher closed it" : "after the launcher closed it";
  return `${how}, ${when}`;
}

// Windows reports a crash as an NTSTATUS value (for example 0xC0000005, an access violation), so large codes also get hex.
function describeCode(code: number | null): string {
  if (code === null) {
    return "no code";
  }
  return code > 0xff ? `code ${String(code)} (0x${(code >>> 0).toString(16).toUpperCase()})` : `code ${String(code)}`;
}
