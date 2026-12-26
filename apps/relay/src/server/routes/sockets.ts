import {
  attachCloseCodes,
  defaultHeartbeatMs,
  deviceCloseCodes,
  deviceScope,
  deviceSocketPath,
  frameBytes,
  parseDeviceMessage,
  parseJson,
} from "@exterioragentprotocol/sdk";
import { heartbeat, type AgentLink, type AttachLink, type FrameSocket, type Registry } from "@exterioragentprotocol/sdk/relay";
import { upgradeWebSocket, type WebSocketLike } from "@hono/node-server";
import { verifyDpopProof } from "better-auth/oauth2";
import type { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import type { WSContext } from "hono/ws";
import type { WebSocket } from "ws";
import { accessAccount, errorBody, type ReadAccess, type RelayEnv } from "../http.js";
import type { ExteriorAuth } from "../identity/auth.js";
import { attachPath } from "./connections.js";

export type DeviceSignedIn = (input: { userId: string; deviceId: string }) => Promise<boolean>;

export function mountSockets(app: Hono<RelayEnv>, input: {
  exterior: ExteriorAuth;
  deviceSignedIn: DeviceSignedIn;
  registry: Registry;
  readAccess: ReadAccess;
  resourceMetadataUrl: string;
  heartbeatMs?: number;
}): void {
  const heartbeatMs = input.heartbeatMs ?? defaultHeartbeatMs;
  const startHeartbeat = (ws: WSContext<WebSocketLike>) => {
    const raw = asNodeSocket(ws.raw);
    if (raw) heartbeat(raw, heartbeatMs);
  };

  app.get(
    deviceSocketPath,
    accessAccount(input, deviceScope),
    createMiddleware<RelayEnv>(async (c, next) => {
      const deviceId = c.get("deviceId");
      if (!deviceId) return c.json(errorBody("unauthorized", "A device's token must be bound to its key (DPoP)."), 401);
      c.set("signedIn", await input.deviceSignedIn({ userId: c.get("userId"), deviceId }));
      await next();
    }),
    upgradeWebSocket((c) => {
      let device: ReturnType<Registry["connectDevice"]> | undefined;
      const deviceId = c.get("deviceId") ?? "";
      return {
        onOpen(_event, ws) {
          if (!c.get("signedIn")) {
            ws.close(deviceCloseCodes.revoked, "revoked");
            return;
          }
          device = input.registry.connectDevice({
            userId: c.get("userId"),
            deviceId,
            send(message) {
              ws.send(JSON.stringify(message));
            },
            close(reason) {
              ws.close(reason === "invalid_message" ? 1008 : deviceCloseCodes[reason], reason);
            },
          });
          startHeartbeat(ws);
        },
        onMessage(event, ws) {
          if (typeof event.data !== "string") {
            ws.close(1003, "binary");
            return;
          }
          if (Buffer.byteLength(event.data) > frameBytes) {
            ws.close(1009, "frame_too_large");
            return;
          }
          const read = parseDeviceMessage(parseJson(event.data));
          if (!read.ok && read.reason === "unknown") return;
          if (!read.ok || !device) {
            ws.close(1008, "invalid_message");
            return;
          }
          device.receive(read.message);
        },
        onClose() {
          device?.close();
        },
      };
    }),
  );

  app.get(
    `${deviceSocketPath}/connections/:connectionId`,
    createMiddleware<RelayEnv>(async (c, next) => {
      const proofJwt = c.req.header("dpop");
      if (!proofJwt) return c.json(errorBody("unauthorized", "Prove the device key (DPoP)."), 401);
      const connectionId = c.req.param("connectionId") ?? "";
      const expectedDeviceId = input.registry.openingDeviceId(connectionId);
      if (!expectedDeviceId) return c.json(errorBody("target_not_found", "Unknown connection."), 404);
      const url = new URL(c.req.path, input.exterior.publicUrl).href;
      const proof = await verifyDpopProof({
        proofJwt,
        method: "GET",
        url,
        expectedJkt: expectedDeviceId,
        replayStore: input.exterior.replayStore,
      }).catch(() => undefined);
      if (!proof) return c.json(errorBody("unauthorized", "Prove the device key (DPoP)."), 401);
      c.set("deviceId", proof.jkt);
      await next();
    }),
    upgradeWebSocket((c) => {
      const connection = { connectionId: c.req.param("connectionId") ?? "", deviceId: c.get("deviceId") ?? "" };
      let link: AgentLink | undefined;
      return {
        onOpen(_event, ws) {
          const raw = asNodeSocket(ws.raw);
          link = raw && input.registry.acceptAgent(connection, { ...frameSocket(raw), close: () => ws.close(1000, "ended") });
          if (!link) {
            ws.close(1008, "unknown_connection");
            return;
          }
          startHeartbeat(ws);
        },
        onMessage(event, ws) {
          const frame = readFrame(event.data, ws);
          if (frame !== undefined) link?.frame(frame);
        },
        onClose(event) {
          if (event.code === attachCloseCodes.frame_too_large) return link?.closed("frame_too_large");
          link?.closed(event.code === 1000 ? "agent_exited" : "device_gone");
        },
      };
    }),
  );

  app.get(
    attachPath,
    upgradeWebSocket((c) => {
      const ticket = c.req.query("ticket") ?? "";
      let link: AttachLink | undefined;
      return {
        onOpen(_event, ws) {
          const raw = asNodeSocket(ws.raw);
          link = raw && input.registry.acceptClient(ticket, { ...frameSocket(raw), close: (reason) => ws.close(attachCloseCodes[reason], reason) });
          if (!link) {
            ws.close(attachCloseCodes.ticket_rejected, "ticket_rejected");
            return;
          }
          startHeartbeat(ws);
        },
        onMessage(event, ws) {
          const frame = readFrame(event.data, ws);
          if (frame !== undefined) link?.frame(frame);
        },
        onClose() {
          link?.closed();
        },
      };
    }),
  );
}

export function asNodeSocket(raw: WebSocketLike | undefined): WebSocket | undefined {
  return raw as unknown as WebSocket | undefined;
}

function frameSocket(socket: WebSocket): FrameSocket {
  return {
    send(frame, flushed) {
      socket.send(frame, (error) => {
        if (!error) flushed();
      });
    },
    unsent: () => socket.bufferedAmount,
    pause: () => socket.pause(),
    resume: () => socket.resume(),
  };
}

function readFrame(data: unknown, ws: WSContext<WebSocketLike>): string | undefined {
  if (typeof data !== "string") {
    ws.close(1003, "binary");
    return undefined;
  }
  if (Buffer.byteLength(data) > frameBytes) {
    ws.close(attachCloseCodes.frame_too_large, "frame_too_large");
    return undefined;
  }
  return data;
}
