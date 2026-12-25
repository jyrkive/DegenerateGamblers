// The guest prelude (architecture.md section 5.17): the globals a script reads and calls, installed in each isolate before
// its first script runs. It is plain TypeScript with no imports or exports, compiled to a script by src/repl/prelude.ts.
// The whole file is one IIFE, so its locals stay inside it and only the globals it defines are visible to a script.
(() => {
  "use strict";

  type Via = "direct" | "on_choice";
  type Mixin = "play" | "exploit" | "activate";
  type Dict = Record<string, unknown>;
  type Choice = object | number | null | undefined;
  type OnChoice = (picker: Dict) => Choice | Promise<Choice>;
  type Argument = number | string | { list: string; index: number };
  type EnvKind = "data" | "function" | "class";

  interface Request {
    readonly family?: string;
    readonly id?: string;
    readonly arg?: Argument;
  }

  interface Family {
    readonly key: string;
    readonly fn: string | null;
    readonly arg: string;
    readonly mixin: Mixin | null;
    readonly list: string | null;
  }

  interface Capabilities {
    readonly maxOutputChars: number;
    readonly state: readonly string[];
    readonly lazy: readonly string[];
    readonly exploitable: readonly string[];
    readonly relics: readonly string[];
    readonly charms: readonly number[];
    readonly families: readonly Family[];
  }

  interface StateReply {
    readonly seq: number;
    readonly state: Dict;
  }

  interface Invoked {
    readonly log: string[];
    readonly label: string;
    readonly seq: number;
    readonly picker: Dict | null;
    readonly capped: boolean;
  }

  interface Binding {
    readonly seq: number;
    readonly list: string | null;
    readonly index: number;
  }

  interface Picked {
    readonly view: Dict;
    readonly options: object[];
  }

  // The host's port, which the bootstrap defines on the global object before this script runs.
  interface GuestHost {
    callSync(name: string, ...args: unknown[]): unknown;
    callAsync(name: string, ...args: unknown[]): Promise<unknown>;
  }
  const hostPort = Reflect.get(globalThis, "__host") as GuestHost;

  // Errors the host names come back as these classes, so instanceof works on them.
  class ActionUnavailable extends Error {
    constructor(message: string) {
      super(message);
      this.name = "ActionUnavailable";
    }
  }

  class StaleState extends Error {
    constructor(message: string) {
      super(message);
      this.name = "StaleState";
    }
  }

  class RunOver extends Error {
    constructor(message: string) {
      super(message);
      this.name = "RunOver";
    }
  }

  class RunStopped extends Error {
    constructor(message: string) {
      super(message);
      this.name = "RunStopped";
    }
  }

  const guestErrors = new Map<string, new (message: string) => Error>([
    ["ActionUnavailable", ActionUnavailable],
    ["StaleState", StaleState],
    ["RunOver", RunOver],
    ["RunStopped", RunStopped],
  ]);

  // The host's error envelopes arrive as plain errors named after the class; this turns them into the class.
  function fromHost(error: unknown): Error {
    if (!(error instanceof Error)) {
      return new Error(String(error));
    }
    const errorClass = guestErrors.get(error.name);
    if (errorClass !== undefined) {
      return new errorClass(error.message);
    }
    return error;
  }

  function callSync(name: string, ...args: unknown[]): unknown {
    try {
      return hostPort.callSync(name, ...args);
    } catch (error: unknown) {
      throw fromHost(error);
    }
  }

  async function callAsync(name: string, ...args: unknown[]): Promise<unknown> {
    try {
      return await hostPort.callAsync(name, ...args);
    } catch (error: unknown) {
      throw fromHost(error);
    }
  }

  const caps = callSync("capabilities") as Capabilities;
  const bindings = new WeakMap<object, Binding>();
  // Objects that came from the game state: the state globals, pickers, observe() results and the items in them. The
  // environment never stores a value that reaches one.
  const brand = new WeakSet();
  // The global names present when the prelude finished, and what the environment has committed so far.
  const baseline = new Set<string>();
  const committed = new Map<string, { kind: EnvKind; source: string }>();
  const reported = new Map<string, unknown>();
  const unrestored = new Set<string>();
  const evaluate = Reflect.get(globalThis, "eval") as (code: string) => unknown;
  let busy = false;

  // The state the globals show: the seq it is for, the snapshot, and the objects built from it so far.
  let cachedSeq: number | null = null;
  let cachedState: Dict = {};
  let cachedValues = new Map<string, unknown>();

  // The seq of the state the script reads. The state is pulled only when the host's seq has moved on.
  function currentSeq(): number {
    const reply = callSync("state", cachedSeq) as StateReply | null;
    if (reply !== null) {
      cachedSeq = reply.seq;
      cachedState = reply.state;
      cachedValues = new Map<string, unknown>();
    }
    if (cachedSeq === null) {
      throw new Error("the game state is not available");
    }
    return cachedSeq;
  }

  function stateValue(name: string): unknown {
    const seq = currentSeq();
    if (!cachedValues.has(name)) {
      cachedValues.set(name, buildValue(name, seq));
    }
    return cachedValues.get(name);
  }

  function buildValue(name: string, seq: number): unknown {
    const raw: unknown = caps.lazy.includes(name) ? callSync(name) : cachedState[name];
    if (raw === null || raw === undefined) {
      return null;
    }
    bindValue(raw, name, seq);
    if (typeof raw === "object") {
      brand.add(raw);
    }
    return deepFreeze(raw);
  }

  // Binds a list (an array) or a single object. Each element is bound to its list and its index.
  function bindValue(value: unknown, list: string | null, seq: number): void {
    if (Array.isArray(value)) {
      (value as unknown[]).forEach((item, index) => {
        bindItem(item, list, index, seq);
      });
    } else {
      bindItem(value, list, 0, seq);
    }
  }

  // Hidden cards carry no binding and no methods. Cards inside a block (a shown-cards block, an option with cards) are bound
  // to no list, so an action cannot pick them.
  function bindItem(item: unknown, list: string | null, index: number, seq: number): void {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return;
    }
    const record = item as Dict;
    if (record.hidden === true) {
      return;
    }
    bindings.set(record, { seq, list, index });
    brand.add(record);
    attachMethods(record, list);
    if (Array.isArray(record.cards)) {
      bindValue(record.cards, null, seq);
    }
  }

  // The mixin methods are not enumerable, so JSON, spread and console output leave them out.
  function attachMethods(record: Dict, list: string | null): void {
    const id = record.id;
    const textId = typeof id === "string" ? id : "";
    const numberId = typeof id === "number" ? id : -1;
    if (record.hidden === false && list === "hand") {
      define(record, "play", (onChoice?: unknown) => invokeMixin(record, "play", onChoice, "play() works on a card in your hand"));
    }
    if (record.hidden === false && caps.exploitable.includes(textId)) {
      define(record, "exploit", (onChoice?: unknown) => invokeMixin(record, "exploit", onChoice, "exploit() works on a card in a play pile"));
    }
    if ((list === "relics" && caps.relics.includes(textId)) || (list === "charms" && caps.charms.includes(numberId))) {
      define(record, "activate", (onChoice?: unknown) => invokeMixin(record, "activate", onChoice, "activate() works on a relic or a charm"));
    }
  }

  function define(item: object, key: string, method: (onChoice?: unknown) => Promise<string[]>): void {
    Object.defineProperty(item, key, { value: method, enumerable: false, writable: false, configurable: false });
  }

  // The action id family a mixin performs on an object in the given list, or undefined when there is none.
  function mixinKey(mixin: Mixin, list: string | null): string | undefined {
    return caps.families.find(family => family.mixin === mixin && family.list === list)?.key;
  }

  async function invokeMixin(item: object, mixin: Mixin, onChoice: unknown, unavailable: string): Promise<string[]> {
    const binding = liveBinding(item);
    const key = mixinKey(mixin, binding.list);
    if (key === undefined) {
      throw new ActionUnavailable(unavailable);
    }
    const log = await perform({ family: key, arg: binding.index }, callbackOf(onChoice));
    return log;
  }

  // The binding of an object the script reads now. An object from an earlier state throws, without a host action.
  function liveBinding(item: object): Binding {
    const binding = bindings.get(item);
    if (binding === undefined) {
      throw new StaleState("this object is not part of the current state");
    }
    const seq = currentSeq();
    if (binding.seq !== seq) {
      throw new StaleState("this object is from state " + String(binding.seq) + "; the state is now " + String(seq));
    }
    return binding;
  }

  // What an action function gets for an argument: a number or a string as given, or the list and index of an object from
  // the globals. A copy of an object is refused.
  function argumentOf(value: unknown): Argument | undefined {
    if (value === undefined || typeof value === "number" || typeof value === "string") {
      return value;
    }
    if (typeof value !== "object" || value === null) {
      throw new TypeError("an action takes an object from the globals, an index or a value");
    }
    const binding = bindings.get(value);
    if (binding === undefined || binding.list === null) {
      throw new ActionUnavailable("pass an object from the globals or an index");
    }
    const seq = currentSeq();
    if (binding.seq !== seq) {
      throw new StaleState("this object is from state " + String(binding.seq) + "; the state is now " + String(seq));
    }
    return { list: binding.list, index: binding.index };
  }

  function callbackOf(value: unknown): OnChoice | undefined {
    return typeof value === "function" ? (value as OnChoice) : undefined;
  }

  // The position of the option a callback returned: a number is a position already, an option object is looked up.
  function positionOf(choice: object | number, options: readonly object[]): number {
    if (typeof choice === "number") {
      return choice;
    }
    const position = options.indexOf(choice);
    if (position < 0) {
      throw new ActionUnavailable("on_choice must return an option of the picker, a number, null or undefined");
    }
    return position;
  }

  // Binds the options of a picker to its seq and freezes the picker. The picker's options are the state's own objects.
  function bindPicker(raw: Dict, seq: number): Picked {
    bindValue(raw.options, "options", seq);
    bindValue(raw.shown_cards, null, seq);
    brand.add(raw);
    const options = Array.isArray(raw.options) ? (raw.options as object[]) : [];
    return { view: deepFreeze(raw) as Dict, options };
  }

  // Runs one action and then the picks its on_choice callback makes, until a picker is closed, the callback leaves it open,
  // or the chain reaches its cap. The action resolves to the log lines of the act and of its picks.
  async function perform(request: Request, onChoice: OnChoice | undefined): Promise<string[]> {
    if (busy) {
      throw new Error("an action is already running; await it");
    }
    busy = true;
    try {
      const log: string[] = [];
      let reply = await invoke(request, "direct", onChoice !== undefined);
      log.push(...reply.log);
      while (reply.picker !== null && onChoice !== undefined && !reply.capped) {
        const picked = bindPicker(reply.picker, reply.seq);
        const choice = await onChoice(picked.view);
        if (choice === undefined) {
          break;
        }
        reply = choice === null
          ? await invoke({ family: "back" }, "on_choice", true)
          : await invoke({ family: "choose", arg: positionOf(choice, picked.options) }, "on_choice", true);
        log.push(...reply.log);
      }
      return log;
    } finally {
      busy = false;
    }
  }

  // callback says whether the action was given an on_choice callback, so the host can say when it did not get to call it.
  async function invoke(request: Request, via: Via, callback: boolean): Promise<Invoked> {
    const reply = await callAsync("invoke", { ...request, via, callback });
    return reply as Invoked;
  }

  // An action function: a family's global. The family with no argument takes its callback first.
  function actionFor(family: Family): (...args: unknown[]) => Promise<string[]> {
    const takesArgument = family.arg !== "none";
    return async (...args: unknown[]): Promise<string[]> => {
      const first = args[0];
      const second = args[1];
      const log = takesArgument
        ? await perform({ family: family.key, arg: argumentOf(first) }, callbackOf(second))
        : await perform({ family: family.key }, callbackOf(first));
      return log;
    };
  }

  async function act(id: unknown, onChoice?: unknown): Promise<string[]> {
    const log = await perform({ id: typeof id === "string" ? id : "" }, callbackOf(onChoice));
    return log;
  }

  async function observe(): Promise<unknown> {
    const reply = await callAsync("observe");
    if (typeof reply === "object" && reply !== null) {
      brand.add(reply);
    }
    return reply;
  }

  async function sleep(ms: unknown): Promise<void> {
    await callAsync("sleep", typeof ms === "number" ? ms : 0);
  }

  async function speak(text: unknown, emotion: unknown): Promise<void> {
    await callAsync("speak", typeof text === "string" ? text : "", typeof emotion === "string" ? emotion : "");
  }

  function memoryOp(op: string, args: unknown[]): unknown {
    return callSync("memory", op, ...args);
  }

  const memory = Object.freeze({
    save: (path: string, title: string, text: string, conditions?: unknown[]): void => {
      memoryOp("save", [path, title, text, conditions ?? []]);
    },
    edit: (path: string, oldText: string, newText: string): void => {
      memoryOp("edit", [path, oldText, newText]);
    },
    conditions: (path: string, change: unknown): void => {
      memoryOp("conditions", [path, change]);
    },
    delete: (path: string): void => {
      memoryOp("delete", [path]);
    },
    load: (path: string): unknown => memoryOp("load", [path]),
    list: (path: string, pattern?: string): unknown => memoryOp("list", [path, pattern ?? null]),
    link: (path: string, target: string): void => {
      memoryOp("link", [path, target]);
    },
  });

  // A value as a console line: strings raw, errors as name and message, functions by name, other values as text to a depth.
  function show(value: unknown, depth: number): string {
    if (typeof value === "string") {
      return value;
    }
    if (value instanceof Error) {
      return value.name + ": " + value.message;
    }
    if (typeof value === "function") {
      return "[function " + (value.name === "" ? "anonymous" : value.name) + "]";
    }
    if (typeof value !== "object" || value === null) {
      return String(value);
    }
    if (depth <= 0) {
      return Array.isArray(value) ? "[...]" : "{...}";
    }
    if (Array.isArray(value)) {
      return "[" + (value as unknown[]).map(item => show(item, depth - 1)).join(", ") + "]";
    }
    const pairs = Object.entries(value as Dict).map(([key, item]) => key + ": " + show(item, depth - 1));
    return "{" + pairs.join(", ") + "}";
  }

  function writeLine(level: string, values: unknown[]): void {
    const text = values.map(value => show(value, 3)).join(" ");
    const limit = caps.maxOutputChars;
    callSync("console", level, text.length > limit ? text.slice(0, limit) + "..." : text);
  }

  const consoleObject = Object.freeze({
    log: (...values: unknown[]): void => {
      writeLine("log", values);
    },
    info: (...values: unknown[]): void => {
      writeLine("info", values);
    },
    warn: (...values: unknown[]): void => {
      writeLine("warn", values);
    },
    error: (...values: unknown[]): void => {
      writeLine("error", values);
    },
    debug: (...values: unknown[]): void => {
      writeLine("debug", values);
    },
  });

  function deepFreeze(value: unknown): unknown {
    if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
      Object.freeze(value);
      for (const item of Object.values(value as Dict)) {
        deepFreeze(item);
      }
    }
    return value;
  }

  function defineGlobal(name: string, value: unknown): void {
    Object.defineProperty(globalThis, name, { value, enumerable: true, writable: false, configurable: false });
  }

  // The persistent environment (architecture.md section 5.17). The names a script leaves on the global object are diffed
  // against the baseline, and the changed ones go to the host in one sync call. The restore rebuilds them at the start of
  // each isolate, in three steps: data, then functions and classes in passes, then the data that needed a class.
  // Thrown for a value that is never stored. Its message is the reason the output gives.
  class Unstorable extends Error {
    constructor(reason: string) {
      super(reason);
      this.name = "Unstorable";
    }
  }

  interface Stored {
    readonly kind: EnvKind;
    readonly source: string;
  }

  interface StoredEntry {
    readonly name: string;
    readonly kind: EnvKind;
    readonly source: string;
    readonly broken: boolean;
  }

  function tagged(tag: string, value: unknown): Dict {
    return { $t: tag, v: value };
  }

  // The tagged JSON tree of a value. A value that is never stored throws Unstorable.
  function encode(value: unknown, ancestors: Set<object>): unknown {
    if (value === undefined) {
      return tagged("undefined", null);
    }
    if (typeof value === "number") {
      return encodeNumber(value);
    }
    if (typeof value === "bigint") {
      return tagged("bigint", value.toString());
    }
    if (typeof value === "symbol") {
      throw new Unstorable("a symbol");
    }
    if (typeof value === "function") {
      return tagged("function", sourceOf(value));
    }
    if (typeof value === "object" && value !== null) {
      return encodeObject(value, ancestors);
    }
    return value;
  }

  function encodeNumber(value: number): unknown {
    if (Number.isNaN(value)) {
      return tagged("nan", null);
    }
    if (value === Infinity) {
      return tagged("inf", null);
    }
    if (value === -Infinity) {
      return tagged("-inf", null);
    }
    if (Object.is(value, -0)) {
      return tagged("-0", null);
    }
    return value;
  }

  function encodeObject(value: object, ancestors: Set<object>): unknown {
    if (brand.has(value)) {
      throw new Unstorable("reaches a game object");
    }
    if (value instanceof Promise) {
      throw new Unstorable("a promise");
    }
    if (ancestors.has(value)) {
      throw new Unstorable("a cycle");
    }
    ancestors.add(value);
    try {
      return encodeContents(value, ancestors);
    } finally {
      ancestors.delete(value);
    }
  }

  function encodeContents(value: object, ancestors: Set<object>): unknown {
    if (Array.isArray(value)) {
      return Array.from(value as unknown[], (item: unknown): unknown => encode(item, ancestors));
    }
    if (value instanceof Date) {
      const time = value.getTime();
      return tagged("date", Number.isNaN(time) ? null : time);
    }
    if (value instanceof Map) {
      const pairs = Array.from(value as Map<unknown, unknown>, ([key, item]): unknown[] => [encode(key, ancestors), encode(item, ancestors)]);
      return tagged("map", pairs);
    }
    if (value instanceof Set) {
      return tagged("set", Array.from(value as Set<unknown>, (item: unknown): unknown => encode(item, ancestors)));
    }
    const prototype = Object.getPrototypeOf(value) as unknown;
    if (prototype === null || prototype === Object.prototype) {
      const fields = encodeFields(value, ancestors);
      return Object.hasOwn(value, "$t") ? tagged("object", fields) : fields;
    }
    const ctor: unknown = Reflect.get(prototype as object, "constructor");
    const ctorName = typeof ctor === "function" ? ctor.name : "";
    if (typeof ctor !== "function" || ctorName === "" || baseline.has(ctorName) || Reflect.get(globalThis, ctorName) !== ctor) {
      throw new Unstorable(baseline.has(ctorName) ? "a built-in " + ctorName : "an instance of a class that is not a global");
    }
    return tagged("instance", { class: ctorName, fields: encodeFields(value, ancestors) });
  }

  function encodeFields(value: object, ancestors: Set<object>): Dict {
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new Unstorable("a symbol key");
    }
    const fields: Dict = {};
    for (const key of Object.keys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined) {
        continue;
      }
      if ("get" in descriptor || "set" in descriptor) {
        throw new Unstorable("an accessor");
      }
      Object.defineProperty(fields, key, { value: encode(descriptor.value, ancestors), enumerable: true, writable: true, configurable: true });
    }
    return fields;
  }

  // The source of a function. A built-in one has none to store.
  function sourceOf(fn: unknown): string {
    const text = Function.prototype.toString.call(fn);
    if (/\{\s*\[native code\]\s*\}\s*$/.test(text)) {
      throw new Unstorable("a built-in function");
    }
    return text;
  }

  // The kind and the source a top-level value is stored as.
  function classify(value: unknown): Stored {
    if (typeof value === "function") {
      const source = sourceOf(value);
      return { kind: /^class[\s{]/.test(source) ? "class" : "function", source };
    }
    return { kind: "data", source: JSON.stringify(encode(value, new Set<object>())) };
  }

  function asArray(value: unknown): unknown[] {
    if (!Array.isArray(value)) {
      throw new TypeError("the stored environment is malformed");
    }
    return value as unknown[];
  }

  function asDict(value: unknown): Dict {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new TypeError("the stored environment is malformed");
    }
    return value as Dict;
  }

  // The value of a tagged JSON tree. A plain object is decoded field by field.
  function decode(node: unknown): unknown {
    if (Array.isArray(node)) {
      return node.map((item: unknown): unknown => decode(item));
    }
    if (typeof node !== "object" || node === null) {
      return node;
    }
    const record = node as Dict;
    if (typeof record.$t !== "string") {
      return decodeFields(record);
    }
    const payload = record.v;
    switch (record.$t) {
      case "undefined":
        return undefined;
      case "nan":
        return NaN;
      case "inf":
        return Infinity;
      case "-inf":
        return -Infinity;
      case "-0":
        return -0;
      case "bigint":
        return BigInt(String(payload));
      case "date":
        return new Date(typeof payload === "number" ? payload : NaN);
      case "map": {
        const map = new Map<unknown, unknown>();
        for (const pair of asArray(payload)) {
          const [key, item] = asArray(pair);
          map.set(decode(key), decode(item));
        }
        return map;
      }
      case "set":
        return new Set(asArray(payload).map((item: unknown): unknown => decode(item)));
      case "function":
        return restoreFunction(String(payload));
      case "instance":
        return restoreInstance(payload);
      case "object":
        return decodeFields(asDict(payload));
      default:
        throw new TypeError("unknown tag " + record.$t);
    }
  }

  function decodeFields(fields: Dict): Dict {
    const target: Dict = {};
    defineFields(target, fields);
    return target;
  }

  function defineFields(target: object, fields: Dict): void {
    for (const key of Object.keys(fields)) {
      Object.defineProperty(target, key, { value: decode(fields[key]), enumerable: true, writable: true, configurable: true });
    }
  }

  // A function or a class from its source. The expression form is tried first; a method shorthand is a syntax error there.
  function restoreFunction(source: string): unknown {
    try {
      return evaluate("(" + source + ")");
    } catch (error: unknown) {
      if (!(error instanceof SyntaxError)) {
        throw error;
      }
      const holder = asDict(evaluate("({" + source + "})"));
      return Object.values(holder)[0];
    }
  }

  // An instance of a restored class: its prototype with its own fields. The constructor does not run.
  function restoreInstance(payload: unknown): object {
    const record = asDict(payload);
    const className = record.class;
    if (typeof className !== "string") {
      throw new TypeError("the stored environment is malformed");
    }
    const ctor: unknown = Reflect.get(globalThis, className);
    if (typeof ctor !== "function") {
      throw new ReferenceError(className + " is not defined");
    }
    const prototype: unknown = Reflect.get(ctor, "prototype");
    if (typeof prototype !== "object" || prototype === null) {
      throw new TypeError(className + " has no prototype");
    }
    const instance = Object.create(prototype) as object;
    defineFields(instance, asDict(record.fields));
    return instance;
  }

  function restoreEntry(entry: StoredEntry): void {
    if (baseline.has(entry.name)) {
      throw new Error("a built-in name");
    }
    const value = entry.kind === "data" ? decode(JSON.parse(entry.source)) : restoreFunction(entry.source);
    Object.defineProperty(globalThis, entry.name, { value, enumerable: true, writable: true, configurable: true });
  }

  // Restores each entry that is not yet restored. Returns the ones that failed, and records each failure's message.
  function attemptAll(entries: readonly StoredEntry[], restored: Set<string>, failures: Map<string, string>): StoredEntry[] {
    const waiting: StoredEntry[] = [];
    for (const entry of entries) {
      try {
        restoreEntry(entry);
        restored.add(entry.name);
        failures.delete(entry.name);
      } catch (error: unknown) {
        waiting.push(entry);
        failures.set(entry.name, error instanceof Error ? error.message : String(error));
      }
    }
    return waiting;
  }

  // Runs in the isolate's first script (through the restore body). A failed entry is reported to the host as broken and is
  // not deleted by the diff, so the stored text is kept.
  function restore(): void {
    const stored = callSync("env", "entries") as StoredEntry[];
    const restored = new Set<string>();
    const failures = new Map<string, string>();
    const deferred = attemptAll(stored.filter(entry => entry.kind === "data"), restored, failures);
    let functions = stored.filter(entry => entry.kind !== "data");
    let progress = true;
    while (functions.length > 0 && progress) {
      const next = attemptAll(functions, restored, failures);
      progress = next.length < functions.length;
      functions = next;
    }
    attemptAll(deferred.concat(functions), restored, failures);
    for (const entry of stored) {
      committed.set(entry.name, { kind: entry.kind, source: entry.source });
      if (restored.has(entry.name)) {
        if (entry.broken) {
          callSync("env", "broken", entry.name, null);
        }
        continue;
      }
      unrestored.add(entry.name);
      callSync("env", "broken", entry.name, failures.get(entry.name) ?? "unknown error");
    }
  }

  // Diffs the global object against the baseline and sends the changes in one commit. A name whose value is never stored
  // is reported once per value.
  function sync(): void {
    const writes: Dict[] = [];
    const notSaved: Dict[] = [];
    const present = new Set<string>();
    for (const name of Object.getOwnPropertyNames(globalThis)) {
      if (baseline.has(name)) {
        continue;
      }
      present.add(name);
      unrestored.delete(name);
      const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
      if (descriptor === undefined) {
        continue;
      }
      try {
        if ("get" in descriptor || "set" in descriptor) {
          throw new Unstorable("an accessor");
        }
        const stored = classify(descriptor.value);
        const previous = committed.get(name);
        if (previous?.kind === stored.kind && previous.source === stored.source) {
          continue;
        }
        writes.push({ name, kind: stored.kind, source: stored.source });
        committed.set(name, stored);
        reported.delete(name);
      } catch (error: unknown) {
        if (!(error instanceof Unstorable)) {
          throw error;
        }
        if (!reported.has(name) || reported.get(name) !== descriptor.value) {
          notSaved.push({ name, reason: error.message });
          reported.set(name, descriptor.value);
        }
      }
    }
    const deletes: string[] = [];
    for (const name of [...committed.keys()]) {
      if (!present.has(name) && !unrestored.has(name)) {
        deletes.push(name);
        committed.delete(name);
      }
    }
    if (writes.length === 0 && deletes.length === 0 && notSaved.length === 0) {
      return;
    }
    callSync("env", "commit", { writes, deletes, notSaved });
  }

  // Removes a name the script declared: its global and its stored entry. True when either was there.
  function forget(name: unknown): boolean {
    if (typeof name !== "string") {
      throw new TypeError("env.forget takes a name");
    }
    if (baseline.has(name)) {
      throw new TypeError(name + " is a built-in name; env.forget cannot remove it");
    }
    const hadGlobal = Object.prototype.hasOwnProperty.call(globalThis, name) && Reflect.deleteProperty(globalThis, name);
    unrestored.delete(name);
    committed.delete(name);
    const hadStored = callSync("env", "forget", name) as boolean;
    return hadGlobal || hadStored;
  }

  const env = Object.freeze({
    list: (): unknown => callSync("env", "list"),
    forget: (name: unknown): boolean => forget(name),
  });

  Object.defineProperty(globalThis, "__repl_env", {
    value: Object.freeze({ sync, restore }),
    enumerable: false,
    writable: false,
    configurable: false,
  });

  for (const name of caps.state) {
    Object.defineProperty(globalThis, name, { get: () => stateValue(name), enumerable: true, configurable: false });
  }
  for (const family of caps.families) {
    if (family.mixin === null) {
      defineGlobal(family.fn ?? family.key, actionFor(family));
    }
  }
  defineGlobal("act", act);
  defineGlobal("observe", observe);
  defineGlobal("sleep", sleep);
  defineGlobal("speak", speak);
  defineGlobal("console", consoleObject);
  defineGlobal("memory", memory);
  defineGlobal("env", env);
  defineGlobal("ActionUnavailable", ActionUnavailable);
  defineGlobal("StaleState", StaleState);
  defineGlobal("RunOver", RunOver);
  defineGlobal("RunStopped", RunStopped);
  for (const name of Object.getOwnPropertyNames(globalThis)) {
    baseline.add(name);
  }
})();
