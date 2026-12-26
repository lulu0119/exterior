import {
  closeReason,
  mcpEndpointsPath,
  mcpFrameBytes,
  mcpSocketCloseCodes,
  OpenMcpEndpointResponseSchema,
  parseJson,
  parseMcpFrame,
  type McpFrame,
  type McpSocketCloseReason,
} from "../index.js";
import { originOf } from "../oauth.js";
import { relayError, RelayError } from "./oauth.js";

export type McpTransport = {
  sessionId: string;
  start(): Promise<void>;
  send(message: object, options?: { relatedRequestId?: string | number }): Promise<void>;
  close(): Promise<void>;
  onmessage?: (message: object) => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;
};

export type ServedMcp = {
  url: string;
  headers: { name: string; value: string }[];
  closed: Promise<McpSocketCloseReason | undefined>;
  close(): void;
};

const utf8Encoder = new TextEncoder();

function abortReason(signal: AbortSignal): unknown {
  return signal.reason !== undefined ? signal.reason : new DOMException("The operation was aborted.", "AbortError");
}

export async function serveMcp(
  relayUrl: string,
  accessToken: string,
  connect: (transport: McpTransport) => void,
  signal?: AbortSignal,
): Promise<ServedMcp> {
  const response = await fetch(new URL(mcpEndpointsPath, originOf(relayUrl)), {
    method: "POST",
    credentials: "omit",
    headers: { authorization: `Bearer ${accessToken}` },
    signal,
  });
  const body = parseJson(await response.text());
  if (!response.ok) throw relayError(response.status, body, "The relay did not open the MCP endpoint.");
  const parsed = OpenMcpEndpointResponseSchema.safeParse(body);
  if (!parsed.success) {
    throw new RelayError("server_error", response.status, "The relay did not open the MCP endpoint.");
  }
  if (signal?.aborted) throw abortReason(signal);

  const socket = new WebSocket(parsed.data.url);
  const sessions = new Map<string, ReturnType<typeof createTransport>>();
  const closed = new Promise<McpSocketCloseReason | undefined>((resolve) => {
    socket.addEventListener("close", (event) => {
      for (const session of sessions.values()) session.end();
      sessions.clear();
      resolve(closeReason(mcpSocketCloseCodes, event.code));
    });
  });

  socket.addEventListener("message", (event) => {
    const frame = typeof event.data === "string" ? parseMcpFrame(parseJson(event.data)) : undefined;
    if (!frame) return;
    if ("closed" in frame) {
      sessions.get(frame.session)?.end();
      sessions.delete(frame.session);
      return;
    }
    let session = sessions.get(frame.session);
    if (!session) {
      session = createTransport(frame.session, (payload) => {
        if (socket.readyState !== WebSocket.OPEN) throw new Error("The MCP socket is not open.");
        socket.send(payload);
      });
      sessions.set(frame.session, session);
      connect(session.transport);
    }
    session.receive(frame.message);
  });

  await new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      socket.close(1000);
      reject(abortReason(signal));
      return;
    }
    let settled = false;
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.close(1000);
      reject(abortReason(signal!));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.addEventListener(
      "open",
      () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      },
      { once: true },
    );
    void closed.then(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("The relay closed the MCP socket."));
    });
  });

  return {
    url: parsed.data.mcpUrl,
    headers: [{ name: "Authorization", value: `Bearer ${parsed.data.token}` }],
    closed,
    close: () => socket.close(1000),
  };
}

function createTransport(sessionId: string, send: (payload: string) => void) {
  let started = false;
  let ended = false;
  const waiting: object[] = [];
  const transport: McpTransport = {
    sessionId,
    async start() {
      started = true;
      for (const message of waiting.splice(0)) transport.onmessage?.(message);
    },
    async send(message, options) {
      if (ended) throw new Error("The MCP session ended.");
      const frame: McpFrame = {
        session: sessionId,
        message,
        ...(options?.relatedRequestId === undefined ? {} : { relatedRequestId: options.relatedRequestId }),
      };
      const payload = JSON.stringify(frame);
      if (utf8Encoder.encode(payload).byteLength > mcpFrameBytes) {
        throw new Error(`MCP frame exceeds ${mcpFrameBytes} bytes.`);
      }
      send(payload);
    },
    async close() {
      end();
    },
  };
  function end(): void {
    if (ended) return;
    ended = true;
    transport.onclose?.();
  }
  return {
    transport,
    receive(message: object) {
      if (ended) return;
      if (started) transport.onmessage?.(message);
      else waiting.push(message);
    },
    end,
  };
}
