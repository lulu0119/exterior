import WebSocket from "ws";
import { dpopProof, type DeviceKey } from "../dpop.js";
import { heartbeat } from "../heartbeat.js";
import {
  closeReason,
  defaultHeartbeatMs,
  deviceCloseCodes,
  deviceSocketPath,
  parseJson,
  parseRelayMessage,
  relayWebSocketUrl,
  type DeviceCloseReason,
} from "../index.js";
import type { DeviceHost } from "./host.js";

export function dialRelay(url: string, headers: Record<string, string>): WebSocket {
  return new WebSocket(url, { headers, handshakeTimeout: 10_000 });
}

type Refusal = "unauthorized" | "forbidden" | "unsupported_version";
const refusals = new Map<number, Refusal>([
  [401, "unauthorized"],
  [403, "forbidden"],
  [404, "unsupported_version"],
]);

export type DeviceSocketEnd = "failed" | "disconnected" | DeviceCloseReason | Refusal;

export type DeviceSocketEvent =
  | { type: "connected" }
  | { type: "heartbeat_timeout" }
  | { type: "handshake_failed"; statusCode: number | undefined }
  | { type: "error"; error: Error }
  | { type: "disconnected"; code: number; reason: string }
  | { type: "protocol_error"; code: 1003 | 1008; reason: string };

export async function connectDevice(input: {
  relayUrl: string;
  accessToken: string;
  deviceKey: DeviceKey;
  host: Pick<DeviceHost, "attach" | "detach" | "receive">;
  onEvent?: (event: DeviceSocketEvent) => void;
  onConnected?: () => void;
  heartbeatMs?: number;
  signal?: AbortSignal;
}): Promise<DeviceSocketEnd> {
  const url = relayWebSocketUrl(input.relayUrl, deviceSocketPath);
  const proof = await dpopProof(input.deviceKey, "GET", url, input.accessToken);
  if (input.signal?.aborted) return "failed";
  const socket = dialRelay(url, { authorization: `DPoP ${input.accessToken}`, dpop: proof });
  let refused: Refusal | undefined;
  let connected = false;
  const stop = () => socket.terminate();
  return new Promise((resolve) => {
    socket.on("open", () => {
      connected = true;
      heartbeat(socket, input.heartbeatMs ?? defaultHeartbeatMs, () => input.onEvent?.({ type: "heartbeat_timeout" }));
      input.onEvent?.({ type: "connected" });
      input.onConnected?.();
      input.host.attach((message) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
      });
    });
    socket.on("message", (data, isBinary) => {
      if (isBinary) {
        input.onEvent?.({ type: "protocol_error", code: 1003, reason: "binary" });
        socket.close(1003, "binary");
        return;
      }
      const read = parseRelayMessage(parseJson(data.toString()));
      if (read.ok) {
        input.host.receive(read.message);
      } else if (read.reason === "invalid") {
        input.onEvent?.({ type: "protocol_error", code: 1008, reason: "invalid_message" });
        socket.close(1008, "invalid_message");
      }
    });
    socket.on("unexpected-response", (_request, response) => {
      refused = refusals.get(response.statusCode ?? 0);
      input.onEvent?.({ type: "handshake_failed", statusCode: response.statusCode });
      response.resume();
      socket.terminate();
    });
    socket.on("error", (error) => {
      if (!refused && !input.signal?.aborted) input.onEvent?.({ type: "error", error });
    });
    socket.on("close", (code, rawReason) => {
      if (connected) input.host.detach();
      input.signal?.removeEventListener("abort", stop);
      if (!input.signal?.aborted && !refused) input.onEvent?.({ type: "disconnected", code, reason: rawReason.toString("utf8") });
      const reason = closeReason(deviceCloseCodes, code);
      if (refused) resolve(refused);
      else if (reason) resolve(reason);
      else resolve(connected ? "disconnected" : "failed");
    });
    input.signal?.addEventListener("abort", stop, { once: true });
    if (input.signal?.aborted) stop();
  });
}
