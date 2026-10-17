// Side-effect only: main.ts imports this module first, and the modules that load node:sqlite are imported after it
// (dynamically, see main.ts). Node announces node:sqlite as experimental when it is loaded, and the log database is
// the only user of it, so that one notice is dropped rather than printed on every command.
const SQLITE_WARNING = "SQLite is an experimental feature";
const EXPERIMENTAL_WARNING = "ExperimentalWarning";

const emitWarning = process.emitWarning.bind(process);
process.emitWarning = (warning: string | Error, ...rest: unknown[]): void => {
  const text = typeof warning === "string" ? warning : warning.message;
  if (text.includes(SQLITE_WARNING) && rest[0] === EXPERIMENTAL_WARNING) {
    return;
  }
  Reflect.apply(emitWarning, process, [warning, ...rest]);
};

export {};
