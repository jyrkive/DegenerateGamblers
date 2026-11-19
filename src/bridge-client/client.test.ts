import { createServer, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeClient, BridgeConnectionError, BridgeError, BridgeProtocolError } from "./index.js";

interface FakeRequest {
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

type FakeHandler = (socket: Socket, request: FakeRequest) => void;

interface FakeBridge {
  port: number;
  requests: FakeRequest[];
  close: () => Promise<void>;
}

const HELLO_RESULT = {
  protocolVersion: 1,
  bridgeVersion: "0.1.0",
  gameVersion: "2.0.7",
  godotVersion: "4.6.3.stable",
};

const OBSERVATION = {
  seq: 0,
  settled: false,
  phase: "title",
  decision: null,
  run: null,
  encounter: null,
  dialogue: null,
  realtime: null,
  eventState: null,
};

const openBridges: FakeBridge[] = [];

afterEach(async () => {
  await Promise.all(openBridges.splice(0).map((bridge) => bridge.close()));
});

async function startFakeBridge(handler: FakeHandler): Promise<FakeBridge> {
  const requests: FakeRequest[] = [];
  const sockets: Socket[] = [];
  const server: Server = createServer((socket) => {
    sockets.push(socket);
    socket.setEncoding("utf8");
    socket.on("error", () => {
      socket.destroy();
    });
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        const request = JSON.parse(line) as FakeRequest;
        requests.push(request);
        handler(socket, request);
        newline = buffer.indexOf("\n");
      }
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("fake bridge has no TCP address");
  }
  const bridge: FakeBridge = {
    port: address.port,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) {
          socket.destroy();
        }
        server.close(() => {
          resolve();
        });
      }),
  };
  openBridges.push(bridge);
  return bridge;
}

function encodeResponse(id: number, result: unknown): string {
  return `${JSON.stringify({ id, ok: true, result })}\n`;
}

describe("BridgeClient", () => {
  it("reassembles a line that arrives split across chunks", async () => {
    const bridge = await startFakeBridge((socket, request) => {
      const text = encodeResponse(request.id, HELLO_RESULT);
      const middle = Math.floor(text.length / 2);
      socket.write(text.slice(0, middle));
      setTimeout(() => {
        socket.write(text.slice(middle));
      }, 20);
    });
    const client = await BridgeClient.connect(bridge.port);
    try {
      expect(await client.hello()).toEqual(HELLO_RESULT);
    } finally {
      await client.close();
    }
  });

  it("handles several lines in one chunk and ignores responses to unknown ids", async () => {
    const bridge = await startFakeBridge((socket, request) => {
      socket.write(`${encodeResponse(request.id + 500, {})}${encodeResponse(request.id, OBSERVATION)}`);
    });
    const client = await BridgeClient.connect(bridge.port);
    try {
      expect(await client.observe()).toEqual(OBSERVATION);
      expect(bridge.requests.map((request) => request.id)).toEqual([1]);
    } finally {
      await client.close();
    }
  });

  it("sends incrementing ids and the params of each call", async () => {
    const bridge = await startFakeBridge((socket, request) => {
      const result = request.method === "act" ? { observation: OBSERVATION, log: [] } : OBSERVATION;
      socket.write(encodeResponse(request.id, result));
    });
    const client = await BridgeClient.connect(bridge.port);
    try {
      await client.observe(true);
      await client.act("new_game", 500);
      expect(bridge.requests).toEqual([
        { id: 1, method: "observe", params: { debug: true } },
        { id: 2, method: "act", params: { actionId: "new_game", timeoutMs: 500 } },
      ]);
    } finally {
      await client.close();
    }
  });

  it("rejects with BridgeError carrying code, message and details", async () => {
    const bridge = await startFakeBridge((socket, request) => {
      socket.write(
        `${JSON.stringify({
          id: request.id,
          ok: false,
          error: { code: "illegal_action", message: "not legal now", details: { actionId: "hit" } },
        })}\n`,
      );
    });
    const client = await BridgeClient.connect(bridge.port);
    try {
      const error: unknown = await client.act("hit").catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(BridgeError);
      expect(error).toMatchObject({
        code: "illegal_action",
        message: "not legal now",
        details: { actionId: "hit" },
      });
    } finally {
      await client.close();
    }
  });

  it("rejects the pending request on a malformed line", async () => {
    const bridge = await startFakeBridge((socket) => {
      socket.write("{this is not json\n");
    });
    const client = await BridgeClient.connect(bridge.port);
    try {
      await expect(client.hello()).rejects.toBeInstanceOf(BridgeProtocolError);
    } finally {
      await client.close();
    }
  });

  it("rejects a response whose shape does not match the protocol", async () => {
    const bridge = await startFakeBridge((socket, request) => {
      socket.write(`${JSON.stringify({ id: request.id, ok: "yes" })}\n`);
    });
    const client = await BridgeClient.connect(bridge.port);
    try {
      await expect(client.hello()).rejects.toBeInstanceOf(BridgeProtocolError);
    } finally {
      await client.close();
    }
  });

  it("rejects a result that does not match the method's schema", async () => {
    const bridge = await startFakeBridge((socket, request) => {
      socket.write(encodeResponse(request.id, { protocolVersion: 2 }));
    });
    const client = await BridgeClient.connect(bridge.port);
    try {
      await expect(client.hello()).rejects.toBeInstanceOf(BridgeProtocolError);
    } finally {
      await client.close();
    }
  });

  it("times out a request that gets no response", async () => {
    const bridge = await startFakeBridge(() => undefined);
    const client = await BridgeClient.connect(bridge.port, { requestTimeoutMs: 50 });
    try {
      const error: unknown = await client.hello().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(BridgeError);
      expect(error).toMatchObject({ code: "timeout" });
    } finally {
      await client.close();
    }
  });

  it("rejects pending requests when the socket closes", async () => {
    const bridge = await startFakeBridge((socket) => {
      socket.destroy();
    });
    const client = await BridgeClient.connect(bridge.port);
    await expect(client.hello()).rejects.toBeInstanceOf(BridgeConnectionError);
    await client.close();
  });

  it("refuses requests after close", async () => {
    const bridge = await startFakeBridge(() => undefined);
    const client = await BridgeClient.connect(bridge.port);
    await client.close();
    await expect(client.hello()).rejects.toBeInstanceOf(BridgeConnectionError);
  });

  it("reports a connection failure as BridgeConnectionError", async () => {
    const bridge = await startFakeBridge(() => undefined);
    await bridge.close();
    await expect(BridgeClient.connect(bridge.port)).rejects.toBeInstanceOf(BridgeConnectionError);
  });
});

describe("BridgeClient dev methods", () => {
  it("sends dev_goto_room with the room id and returns the act result", async () => {
    const bridge = await startFakeBridge((socket, request) => {
      socket.write(encodeResponse(request.id, { observation: OBSERVATION, log: [] }));
    });
    const client = await BridgeClient.connect(bridge.port);
    try {
      expect(await client.devGotoRoom("event_sofa_sleeper", 500)).toEqual({ observation: OBSERVATION, log: [] });
      expect(bridge.requests).toEqual([
        { id: 1, method: "dev_goto_room", params: { roomId: "event_sofa_sleeper", timeoutMs: 500 } },
      ]);
    } finally {
      await client.close();
    }
  });

  it("sends dev_set_chips and returns the settled observation", async () => {
    const bridge = await startFakeBridge((socket, request) => {
      socket.write(encodeResponse(request.id, OBSERVATION));
    });
    const client = await BridgeClient.connect(bridge.port);
    try {
      expect(await client.devSetChips(500)).toEqual(OBSERVATION);
      expect(bridge.requests).toEqual([{ id: 1, method: "dev_set_chips", params: { chips: 500 } }]);
    } finally {
      await client.close();
    }
  });

  it("sends dev_add_card with the card id and returns the settled observation", async () => {
    const bridge = await startFakeBridge((socket, request) => {
      socket.write(encodeResponse(request.id, OBSERVATION));
    });
    const client = await BridgeClient.connect(bridge.port);
    try {
      expect(await client.devAddCard("305")).toEqual(OBSERVATION);
      expect(bridge.requests).toEqual([{ id: 1, method: "dev_add_card", params: { id: "305" } }]);
    } finally {
      await client.close();
    }
  });

  it("sends dev_add_card with foil only when the copy is a foil one", async () => {
    const bridge = await startFakeBridge((socket, request) => {
      socket.write(encodeResponse(request.id, OBSERVATION));
    });
    const client = await BridgeClient.connect(bridge.port);
    try {
      expect(await client.devAddCard("305", { foil: true })).toEqual(OBSERVATION);
      expect(await client.devAddCard("305", { foil: false })).toEqual(OBSERVATION);
      expect(bridge.requests).toEqual([
        { id: 1, method: "dev_add_card", params: { id: "305", foil: true } },
        { id: 2, method: "dev_add_card", params: { id: "305" } },
      ]);
    } finally {
      await client.close();
    }
  });

  it("sends dev_add_card with x only when the copy has one", async () => {
    const bridge = await startFakeBridge((socket, request) => {
      socket.write(encodeResponse(request.id, OBSERVATION));
    });
    const client = await BridgeClient.connect(bridge.port);
    try {
      expect(await client.devAddCard("322", { x: 21 })).toEqual(OBSERVATION);
      expect(await client.devAddCard("322")).toEqual(OBSERVATION);
      expect(bridge.requests).toEqual([
        { id: 1, method: "dev_add_card", params: { id: "322", x: 21 } },
        { id: 2, method: "dev_add_card", params: { id: "322" } },
      ]);
    } finally {
      await client.close();
    }
  });

  it("sends dev_add_charm with the charm id and returns the settled observation with skippedEffect", async () => {
    const bridge = await startFakeBridge((socket, request) => {
      socket.write(encodeResponse(request.id, { ...OBSERVATION, skippedEffect: true }));
    });
    const client = await BridgeClient.connect(bridge.port);
    try {
      expect(await client.devAddCharm(2)).toEqual({ ...OBSERVATION, skippedEffect: true });
      expect(bridge.requests).toEqual([{ id: 1, method: "dev_add_charm", params: { id: 2 } }]);
    } finally {
      await client.close();
    }
  });

  it("accepts dev_add_charm without skippedEffect and sends the timeout when one is given", async () => {
    const bridge = await startFakeBridge((socket, request) => {
      socket.write(encodeResponse(request.id, OBSERVATION));
    });
    const client = await BridgeClient.connect(bridge.port);
    try {
      expect(await client.devAddCharm(31, 500)).toEqual(OBSERVATION);
      expect(bridge.requests).toEqual([{ id: 1, method: "dev_add_charm", params: { id: 31, timeoutMs: 500 } }]);
    } finally {
      await client.close();
    }
  });

  it.each([
    ["an unknown id", 999, "unknown charm: 999"],
    ["a non-integral id", 51.5, "id must be a whole number"],
    ["an already-held id", 51, "charm already held: 51"],
  ])("surfaces the bridge's bad_params for %s", async (description, id, message) => {
    const bridge = await startFakeBridge((socket, request) => {
      socket.write(
        `${JSON.stringify({ id: request.id, ok: false, error: { code: "bad_params", message, details: null } })}\n`,
      );
    });
    const client = await BridgeClient.connect(bridge.port);
    try {
      const error: unknown = await client.devAddCharm(id).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(BridgeError);
      expect(error).toMatchObject({ code: "bad_params", message });
      expect(bridge.requests).toEqual([{ id: 1, method: "dev_add_charm", params: { id } }]);
    } finally {
      await client.close();
    }
  });

  it("parses dev_charm_texts and rejects a charm without text", async () => {
    const charms = [{ id: 57, name: "Ladder", text: "Deal 3 more damage." }];
    const bridge = await startFakeBridge((socket, request) => {
      socket.write(encodeResponse(request.id, { charms }));
    });
    const client = await BridgeClient.connect(bridge.port);
    try {
      expect(await client.devCharmTexts()).toEqual({ charms });
      expect(bridge.requests).toEqual([{ id: 1, method: "dev_charm_texts", params: {} }]);
    } finally {
      await client.close();
    }
    const badBridge = await startFakeBridge((socket, request) => {
      socket.write(encodeResponse(request.id, { charms: [{ id: 57, name: "Ladder" }] }));
    });
    const badClient = await BridgeClient.connect(badBridge.port);
    try {
      await expect(badClient.devCharmTexts()).rejects.toBeInstanceOf(BridgeProtocolError);
    } finally {
      await badClient.close();
    }
  });

  it("parses dev_list_rooms and rejects a room with a malformed floor", async () => {
    const rooms = [{ id: "event_card_printer", type: "unique_event", floor: null }];
    const bridge = await startFakeBridge((socket, request) => {
      socket.write(encodeResponse(request.id, { rooms }));
    });
    const client = await BridgeClient.connect(bridge.port);
    try {
      expect(await client.devListRooms()).toEqual({ rooms });
      expect(bridge.requests).toEqual([{ id: 1, method: "dev_list_rooms", params: {} }]);
    } finally {
      await client.close();
    }
    const badBridge = await startFakeBridge((socket, request) => {
      socket.write(encodeResponse(request.id, { rooms: [{ id: "x", type: "y", floor: 1.5 }] }));
    });
    const badClient = await BridgeClient.connect(badBridge.port);
    try {
      await expect(badClient.devListRooms()).rejects.toBeInstanceOf(BridgeProtocolError);
    } finally {
      await badClient.close();
    }
  });

  it("delivers frame_idle events to listeners", async () => {
    const idle = { event: "frame_idle", t: 1_700_000_001_000 };
    const bridge = await startFakeBridge((socket, request) => {
      socket.write(JSON.stringify(idle) + "\n" + encodeResponse(request.id, {}));
    });
    const client = await BridgeClient.connect(bridge.port);
    const received: unknown[] = [];
    const stop = client.onEvent((event) => {
      received.push(event);
    });
    try {
      await client.frames({ fps: 5 });
      expect(received).toEqual([idle]);
    } finally {
      stop();
      await client.close();
    }
  });

  it("sends the frames params and resolves on the empty result", async () => {
    const bridge = await startFakeBridge((socket, request) => {
      socket.write(encodeResponse(request.id, {}));
    });
    const client = await BridgeClient.connect(bridge.port);
    try {
      await client.frames({ fps: 5 });
      expect(bridge.requests).toEqual([
        { id: 1, method: "frames", params: { fps: 5 } },
      ]);
    } finally {
      await client.close();
    }
  });

  it("delivers frame events to listeners, ignores unknown events and keeps the response", async () => {
    const frame = { event: "frame", t: 1_700_000_000_000, width: 960, height: 540, png: "iVBORw==" };
    const bridge = await startFakeBridge((socket, request) => {
      socket.write(
        `${JSON.stringify({ event: "telemetry", value: 1 })}
` +
          `${JSON.stringify(frame)}
` +
          `${JSON.stringify({ event: "frame", t: "soon", width: 1, height: 1, png: "" })}
` +
          encodeResponse(request.id, {}),
      );
    });
    const client = await BridgeClient.connect(bridge.port);
    const received: unknown[] = [];
    const stop = client.onEvent((event) => {
      received.push(event);
    });
    try {
      await client.frames({ fps: 5 });
      expect(received).toEqual([frame]);
    } finally {
      stop();
      await client.close();
    }
  });

  it("stops calling a listener after its unsubscribe function runs", async () => {
    const frame = { event: "frame", t: 1, width: 2, height: 2, png: "iVBORw==" };
    const bridge = await startFakeBridge((socket, request) => {
      socket.write(`${JSON.stringify(frame)}
${encodeResponse(request.id, {})}`);
    });
    const client = await BridgeClient.connect(bridge.port);
    let calls = 0;
    const stop = client.onEvent(() => {
      calls += 1;
    });
    stop();
    try {
      await client.frames({ fps: 0 });
      expect(calls).toBe(0);
    } finally {
      await client.close();
    }
  });

  it("keeps the connection when a listener throws, and still answers later requests", async () => {
    const frame = { event: "frame", t: 1, width: 2, height: 2, png: "iVBORw==" };
    const bridge = await startFakeBridge((socket, request) => {
      socket.write(`${JSON.stringify(frame)}
${encodeResponse(request.id, request.method === "hello" ? HELLO_RESULT : {})}`);
    });
    const client = await BridgeClient.connect(bridge.port);
    const stop = client.onEvent(() => {
      throw new Error("listener failure");
    });
    try {
      await client.frames({ fps: 0 });
      expect(await client.hello()).toEqual(HELLO_RESULT);
    } finally {
      stop();
      await client.close();
    }
  });
});
