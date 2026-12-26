import {
  clientScope,
  defaultHeartbeatMs,
  mcpEndpointsPath,
  mcpFrameBytes,
  mcpSocketCloseCodes,
  relayWebSocketUrl,
} from "@exterioragentprotocol/sdk";
import { heartbeat } from "@exterioragentprotocol/sdk/relay";
import { upgradeWebSocket } from "@hono/node-server";
import type { Hono } from "hono";
import { accessAccount, errorBody, type ReadAccess, type RelayEnv } from "../http.js";
import type { McpEndpoints, McpSocketLink } from "../mcp/endpoints.js";
import type { IsGranted } from "./connections.js";
import { asNodeSocket } from "./sockets.js";

const mcpSocketPath = `${mcpEndpointsPath}/socket`;
const mcpPath = "/eap/v1/mcp";

export function mountMcp(app: Hono<RelayEnv>, input: {
  endpoints: McpEndpoints;
  readAccess: ReadAccess;
  resourceMetadataUrl: string;
  isGranted: IsGranted;
  publicUrl: string;
  heartbeatMs?: number;
}): void {
  const heartbeatMs = input.heartbeatMs ?? defaultHeartbeatMs;
  app.post(mcpEndpointsPath, accessAccount(input, clientScope), async (c) => {
    if (!(await input.isGranted(c.get("userId"), c.get("clientId")))) {
      return c.json(errorBody("target_not_found", "This app is no longer allowed to serve tools."), 404);
    }
    const { ticket, token } = input.endpoints.open({ userId: c.get("userId"), clientId: c.get("clientId") });
    const socket = new URL(relayWebSocketUrl(input.publicUrl, mcpSocketPath));
    socket.searchParams.set("ticket", ticket);
    return c.json({ url: socket.href, mcpUrl: new URL(mcpPath, input.publicUrl).href, token }, 201);
  });

  app.get(
    mcpSocketPath,
    upgradeWebSocket((c) => {
      const ticket = c.req.query("ticket") ?? "";
      let link: McpSocketLink | undefined;
      return {
        onOpen(_event, ws) {
          const raw = asNodeSocket(ws.raw);
          link = input.endpoints.acceptSocket(ticket, {
            send: (frame) => ws.send(frame),
            close: (reason) => ws.close(reason === "invalid_message" ? 1008 : mcpSocketCloseCodes[reason], reason),
          });
          if (!link) {
            ws.close(mcpSocketCloseCodes.ticket_rejected, "ticket_rejected");
            return;
          }
          if (raw) heartbeat(raw, heartbeatMs);
        },
        onMessage(event, ws) {
          if (typeof event.data !== "string") ws.close(1003, "binary");
          else if (Buffer.byteLength(event.data) > mcpFrameBytes) ws.close(1009, "frame_too_large");
          else link?.frame(event.data);
        },
        onClose() {
          link?.closed();
        },
      };
    }),
  );

  app.all(mcpPath, (c) => {
    const token = /^Bearer (.+)$/.exec(c.req.header("authorization") ?? "")?.[1] ?? "";
    return input.endpoints.handle(token, c.req.raw);
  });
}
