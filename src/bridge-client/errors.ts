import type { ErrorCode } from "../protocol/index.js";

export class BridgeError extends Error {
  readonly code: ErrorCode;
  readonly details: unknown;

  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "BridgeError";
    this.code = code;
    this.details = details;
  }
}

export class BridgeProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BridgeProtocolError";
  }
}

export class BridgeConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BridgeConnectionError";
  }
}
