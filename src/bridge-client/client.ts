import { connect as connectSocket, type Socket } from "node:net";
import type { z } from "zod";
import {
  actResultSchema,
  bridgeEventSchema,
  configureResultSchema,
  devAddCharmResultSchema,
  devCharmTextsResultSchema,
  devListRoomsResultSchema,
  framesResultSchema,
  helloResultSchema,
  observeResultSchema,
  responseSchema,
  waitResultSchema,
  type ActParams,
  type ActResult,
  type BridgeEvent,
  type ConfigureParams,
  type ConfigureResult,
  type DevAddCardParams,
  type DevAddCharmParams,
  type DevAddCharmResult,
  type DevCharmTextsResult,
  type DevGotoRoomParams,
  type DevListRoomsResult,
  type DevSetChipsParams,
  type FramesParams,
  type HelloResult,
  type Observation,
  type ObserveParams,
  type WaitParams,
} from "../protocol/index.js";
import { BridgeConnectionError, BridgeError, BridgeProtocolError } from "./errors.js";
import { splitNdjson } from "./framing.js";

export const DEFAULT_BRIDGE_TIMEOUT_MS = 60_000;
const CLIENT_TIMEOUT_MARGIN_MS = 5_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const BRIDGE_HOST = "127.0.0.1";

export interface ConnectOptions {
  requestTimeoutMs?: number;
}

export type BridgeEventListener = (event: BridgeEvent) => void;

interface PendingRequest {
  timer: NodeJS.Timeout;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
}

export class BridgeClient {
  private readonly socket: Socket;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly listeners = new Set<BridgeEventListener>();
  private readonly closedPromise: Promise<void>;
  private readonly requestTimeoutMs: number;
  private nextId = 1;
  private buffer = "";
  private closed = false;

  private constructor(socket: Socket, requestTimeoutMs: number) {
    this.socket = socket;
    this.requestTimeoutMs = requestTimeoutMs;
    this.closedPromise = new Promise((resolve) => {
      socket.once("close", () => {
        resolve();
      });
    });
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.handleData(chunk);
    });
    socket.on("error", (error: Error) => {
      this.failAll(new BridgeConnectionError(`bridge socket error: ${error.message}`));
    });
    socket.on("close", () => {
      this.closed = true;
      this.failAll(new BridgeConnectionError("bridge connection closed"));
    });
  }

  static connect(port: number, options: ConnectOptions = {}): Promise<BridgeClient> {
    const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      const socket = connectSocket({ host: BRIDGE_HOST, port });
      const onError = (error: Error): void => {
        socket.destroy();
        reject(new BridgeConnectionError(`could not connect to bridge on port ${String(port)}: ${error.message}`));
      };
      socket.once("error", onError);
      socket.once("connect", () => {
        socket.off("error", onError);
        resolve(new BridgeClient(socket, requestTimeoutMs));
      });
    });
  }

  hello(): Promise<HelloResult> {
    return this.request("hello", helloResultSchema, {}, this.requestTimeoutMs);
  }

  observe(debug?: boolean): Promise<Observation> {
    const params: ObserveParams = debug === undefined ? {} : { debug };
    return this.request("observe", observeResultSchema, params, this.requestTimeoutMs);
  }

  wait(timeoutMs?: number): Promise<Observation> {
    const params: WaitParams = timeoutMs === undefined ? {} : { timeoutMs };
    return this.request(
      "wait",
      waitResultSchema,
      params,
      (timeoutMs ?? DEFAULT_BRIDGE_TIMEOUT_MS) + CLIENT_TIMEOUT_MARGIN_MS,
    );
  }

  act(actionId: string, timeoutMs?: number): Promise<ActResult> {
    const params: ActParams = timeoutMs === undefined ? { actionId } : { actionId, timeoutMs };
    return this.request(
      "act",
      actResultSchema,
      params,
      (timeoutMs ?? DEFAULT_BRIDGE_TIMEOUT_MS) + CLIENT_TIMEOUT_MARGIN_MS,
    );
  }

  configure(options: ConfigureParams): Promise<ConfigureResult> {
    return this.request("configure", configureResultSchema, options, this.requestTimeoutMs);
  }

  // Starts the frame stream at fps frames per second, or stops it with fps 0.
  async frames(params: FramesParams): Promise<void> {
    await this.request("frames", framesResultSchema, params, this.requestTimeoutMs);
  }

  // Registers a listener for unsolicited bridge events. Returns the function that removes it.
  onEvent(listener: BridgeEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // Dev methods: only answered when the game runs with --harness-dev.
  devGotoRoom(roomId: string, timeoutMs?: number): Promise<ActResult> {
    const params: DevGotoRoomParams = timeoutMs === undefined ? { roomId } : { roomId, timeoutMs };
    return this.request(
      "dev_goto_room",
      actResultSchema,
      params,
      (timeoutMs ?? DEFAULT_BRIDGE_TIMEOUT_MS) + CLIENT_TIMEOUT_MARGIN_MS,
    );
  }

  devSetChips(chips: number, timeoutMs?: number): Promise<Observation> {
    const params: DevSetChipsParams = timeoutMs === undefined ? { chips } : { chips, timeoutMs };
    return this.request(
      "dev_set_chips",
      waitResultSchema,
      params,
      (timeoutMs ?? DEFAULT_BRIDGE_TIMEOUT_MS) + CLIENT_TIMEOUT_MARGIN_MS,
    );
  }

  // Adds a card to the run deck by its id, as the game's own logical add does. With foil, the copy is a foil one. With
  // x, the copy's x value is set before the add. Outside encounters only.
  devAddCard(id: string, options: { foil?: boolean; x?: number; timeoutMs?: number } = {}): Promise<Observation> {
    const { foil, x, timeoutMs } = options;
    const params: DevAddCardParams = {
      id,
      ...(foil === true ? { foil: true } : {}),
      ...(x === undefined ? {} : { x }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    };
    return this.request(
      "dev_add_card",
      waitResultSchema,
      params,
      (timeoutMs ?? DEFAULT_BRIDGE_TIMEOUT_MS) + CLIENT_TIMEOUT_MARGIN_MS,
    );
  }

  // Gives the player a lucky charm by its id, as the game's debug charm picker does. Outside encounters only.
  devAddCharm(id: number, timeoutMs?: number): Promise<DevAddCharmResult> {
    const params: DevAddCharmParams = timeoutMs === undefined ? { id } : { id, timeoutMs };
    return this.request(
      "dev_add_charm",
      devAddCharmResultSchema,
      params,
      (timeoutMs ?? DEFAULT_BRIDGE_TIMEOUT_MS) + CLIENT_TIMEOUT_MARGIN_MS,
    );
  }

  devListRooms(): Promise<DevListRoomsResult> {
    return this.request("dev_list_rooms", devListRoomsResultSchema, {}, this.requestTimeoutMs);
  }

  // Testing only: makes the game log one runtime script error. The bridge answers as usual.
  devScriptError(timeoutMs?: number): Promise<Observation> {
    return this.request(
      "dev_script_error",
      waitResultSchema,
      {},
      (timeoutMs ?? DEFAULT_BRIDGE_TIMEOUT_MS) + CLIENT_TIMEOUT_MARGIN_MS,
    );
  }

  devCharmTexts(): Promise<DevCharmTextsResult> {
    return this.request("dev_charm_texts", devCharmTextsResultSchema, {}, this.requestTimeoutMs);
  }

  async close(): Promise<void> {
    if (!this.closed) {
      this.socket.destroy();
    }
    await this.closedPromise;
  }

  private async request<S extends z.ZodType>(
    method: string,
    schema: S,
    params: object,
    timeoutMs: number,
  ): Promise<z.output<S>> {
    const raw = await this.send(method, params, timeoutMs);
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw new BridgeProtocolError(`invalid result for ${method}: ${parsed.error.message}`);
    }
    return parsed.data;
  }

  private send(method: string, params: object, timeoutMs: number): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new BridgeConnectionError("bridge connection is closed"));
    }
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BridgeError("timeout", `no response to ${method} within ${String(timeoutMs)} ms`));
      }, timeoutMs);
      this.pending.set(id, { timer, resolve, reject });
      this.socket.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  private handleData(chunk: string): void {
    const { lines, rest } = splitNdjson(this.buffer + chunk);
    this.buffer = rest;
    for (const line of lines) {
      this.handleLine(line);
    }
  }

  private handleLine(line: string): void {
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      this.failAll(new BridgeProtocolError(`malformed line from bridge: ${line}`));
      return;
    }
    if (isEventLine(json)) {
      this.emitEvent(json);
      return;
    }
    const parsed = responseSchema.safeParse(json);
    if (!parsed.success) {
      const id = typeof json === "object" && json !== null && "id" in json ? json.id : undefined;
      const error = new BridgeProtocolError(`invalid response from bridge: ${parsed.error.message}`);
      if (typeof id === "number" && this.pending.has(id)) {
        this.settle(id, { error });
      } else {
        this.failAll(error);
      }
      return;
    }
    const response = parsed.data;
    if (!response.ok) {
      const { code, message, details } = response.error;
      this.settle(response.id, {
        error: new BridgeError(code, message, details),
      });
      return;
    }
    this.settle(response.id, { result: response.result });
  }

  // Unknown and malformed events are dropped: an event never fails a pending request or closes the connection.
  private emitEvent(json: unknown): void {
    const parsed = bridgeEventSchema.safeParse(json);
    if (!parsed.success) {
      return;
    }
    for (const listener of this.listeners) {
      try {
        listener(parsed.data);
      } catch {
        // A listener cannot be allowed to break the bridge connection; the listener reports its own failures.
      }
    }
  }

  private settle(id: number, outcome: { result: unknown } | { error: Error }): void {
    const entry = this.pending.get(id);
    if (entry === undefined) {
      return;
    }
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if ("error" in outcome) {
      entry.reject(outcome.error);
    } else {
      entry.resolve(outcome.result);
    }
  }

  private failAll(error: Error): void {
    for (const id of [...this.pending.keys()]) {
      this.settle(id, { error });
    }
  }
}

// Event lines carry an event field and no id. Responses always carry an id.
function isEventLine(json: unknown): boolean {
  return typeof json === "object" && json !== null && "event" in json && !("id" in json);
}
