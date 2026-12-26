import {
  clientScope,
  connectionsPath,
  devicesPath,
  OpenConnectionRequestSchema,
  relayWebSocketUrl,
} from "@exterioragentprotocol/sdk";
import type { Registry } from "@exterioragentprotocol/sdk/relay";
import { sValidator } from "@hono/standard-validator";
import type { Hono } from "hono";
import { accessAccount, errorBody, type ReadAccess, type RelayEnv } from "../http.js";

export type IsGranted = (userId: string, clientId: string) => Promise<boolean>;

export function mountConnections(app: Hono<RelayEnv>, input: {
  registry: Registry;
  readAccess: ReadAccess;
  resourceMetadataUrl: string;
  isGranted: IsGranted;
  publicUrl: string;
}): void {
  const client = accessAccount(input, clientScope);

  app.get(devicesPath, client, async (c) => {
    if (!(await input.isGranted(c.get("userId"), c.get("clientId")))) return c.json({ devices: [] });
    const devices = input.registry
      .listDevices(c.get("userId"))
      .map(({ id, hostname, workingDirectory, agents, platform }) => ({ id, hostname, workingDirectory, agents, platform }));
    return c.json({ devices });
  });

  app.post(
    connectionsPath,
    client,
    sValidator("json", OpenConnectionRequestSchema, (result, c) => {
      if (!result.success) return c.json(errorBody("invalid_request", "Choose a device and an agent."), 400);
    }),
    async (c) => {
      const { deviceId, agentName } = c.req.valid("json");
      const userId = c.get("userId");
      const clientId = c.get("clientId");
      if (!(await input.isGranted(userId, clientId))) {
        return c.json(errorBody("target_not_found", "That device is not online, or does not offer that agent."), 404);
      }
      let result;
      try {
        result = await input.registry.openConnection({
          userId,
          clientId,
          deviceId,
          agentName,
          signal: c.req.raw.signal,
        });
      } catch (error) {
        if (c.req.raw.signal.aborted) return new Response(null, { status: 499 });
        throw error;
      }
      if (!result.ok) return c.json(errorBody(result.code, result.message), result.status);
      return c.json({ url: attachUrl(input.publicUrl, result.ticket) }, 201);
    },
  );
}

export const attachPath = "/eap/v1/attach";

function attachUrl(publicUrl: string, ticket: string): string {
  const socket = new URL(relayWebSocketUrl(publicUrl, attachPath));
  socket.search = "";
  socket.searchParams.set("ticket", ticket);
  return socket.toString();
}
