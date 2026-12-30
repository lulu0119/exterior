import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { test } from "vitest";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import { mcpFrameBytes } from "../index.js";
import { serveMcp, type McpTransport } from "./mcp.js";

test("serveMcp exchanges session frames and rejects outgoing frames over mcpFrameBytes", async () => {
  const relay = await fakeMcpRelay();
  try {
    const transports: McpTransport[] = [];
    const received: object[] = [];
    const served = await serveMcp(relay.origin, "access-1", (transport) => {
      transports.push(transport);
      transport.onmessage = (message) => received.push(message);
      void transport.start();
    });
    assert.equal(served.url, `${relay.origin}/eap/v1/mcp`);
    assert.deepEqual(served.headers, [{ name: "Authorization", value: "Bearer endpoint-secret" }]);

    const serverSocket = await relay.socket();
    serverSocket.send(JSON.stringify({ session: "s-1", message: { jsonrpc: "2.0", id: 1, method: "initialize" } }));
    await waitFor(() => received.length === 1);
    assert.deepEqual(received[0], { jsonrpc: "2.0", id: 1, method: "initialize" });

    const replyPromise = once(serverSocket, "message");
    await transports[0]!.send({ jsonrpc: "2.0", id: 1, result: {} });
    const [replyRaw] = (await replyPromise) as [Buffer];
    assert.deepEqual(JSON.parse(replyRaw.toString()), { session: "s-1", message: { jsonrpc: "2.0", id: 1, result: {} } });

    await assert.rejects(
      transports[0]!.send({ payload: "x".repeat(mcpFrameBytes) }),
      /exceeds/,
    );

    served.close();
    await served.closed;
  } finally {
    relay.close();
  }
});

test("serveMcp aborts while waiting for WebSocket open when signal aborts", async () => {
  const relay = await fakeMcpRelay({ stallUpgrade: true });
  try {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(
      serveMcp(relay.origin, "access-1", () => undefined, controller.signal),
      { name: "AbortError" },
    );
  } finally {
    relay.close();
  }
});

async function fakeMcpRelay(options: { stallUpgrade?: boolean } = {}) {
  let latestSocket: WsSocket | undefined;
  const socketWaiters: ((socket: WsSocket) => void)[] = [];
  const wss = new WebSocketServer({ noServer: true });
  wss.on("connection", (socket) => {
    latestSocket = socket;
    const waiter = socketWaiters.shift();
    if (waiter) waiter(socket);
  });

  const server: Server = createServer((request, response) => {
    const address = server.address() as AddressInfo;
    const origin = `http://127.0.0.1:${address.port}`;
    if (request.method === "POST" && request.url === "/eap/v1/mcp-endpoints") {
      response.writeHead(201, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          url: `ws://127.0.0.1:${address.port}/eap/v1/mcp-endpoints/socket?ticket=t-1`,
          mcpUrl: `${origin}/eap/v1/mcp`,
          token: "endpoint-secret",
        }),
      );
      return;
    }
    response.writeHead(404);
    response.end();
  });

  server.on("upgrade", (request, socket, head) => {
    if (options.stallUpgrade) return;
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit("connection", ws, request);
    });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${address.port}`,
    socket: () => (latestSocket ? Promise.resolve(latestSocket) : new Promise<WsSocket>((resolve) => socketWaiters.push(resolve))),
    close: () => {
      for (const client of wss.clients) client.terminate();
      wss.close();
      server.close();
    },
  };
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let tries = 0; tries < 200 && !condition(); tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(condition());
}
