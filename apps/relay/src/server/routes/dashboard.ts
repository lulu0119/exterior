import type { Registry } from "@exterioragentprotocol/sdk/relay";
import { sValidator } from "@hono/standard-validator";
import type { Hono } from "hono";
import { z } from "zod";
import type { DashboardData, DeviceView } from "../../shared/account-web.js";
import type { AgentCatalog } from "../agents/catalog.js";
import type { DeviceStore } from "../devices/store.js";
import { errorBody, type RelayEnv } from "../http.js";
import type { ExteriorAuth } from "../identity/auth.js";
import { listGrantedApps } from "../identity/grants.js";
import { readAccount, type Account } from "../identity/session.js";
import type { PageRenderer } from "../rendering/render-page.js";
import type { SetupGuideRenderer } from "../rendering/setup-guide.js";

const RemoveDeviceSchema = z.object({
  deviceId: z.string().min(1),
});

export function mountDashboard(app: Hono<RelayEnv>, input: {
  exterior: ExteriorAuth;
  registry: Registry;
  devices: DeviceStore;
  render: PageRenderer;
  catalog: AgentCatalog;
  guide: SetupGuideRenderer;
}): void {
  app.get("/", async (c) => {
    const account = await readAccount(c.req.raw, input.exterior);
    if (!account) return c.redirect("/sign-in?next=%2F");
    return c.html(input.render.dashboard(await readDashboard(account, input), input.guide(c.req.header("user-agent"))));
  });

  app.get("/api/dashboard", async (c) => {
    const account = await readAccount(c.req.raw, input.exterior);
    if (!account) return c.json(errorBody("unauthorized", "Sign in again."), 401);
    return c.json(await readDashboard(account, input));
  });

  app.post(
    "/api/devices/remove",
    sValidator("json", RemoveDeviceSchema, (result, c) => {
      if (!result.success) return c.json(errorBody("invalid_request", "Choose a device."), 400);
    }),
    async (c) => {
      const account = await readAccount(c.req.raw, input.exterior);
      if (!account) return c.json(errorBody("unauthorized", "Sign in again."), 401);
      const { deviceId } = c.req.valid("json");
      if (!input.devices.remove({ userId: account.userId, deviceId })) {
        return c.json(errorBody("target_not_found", "That device is not on this account."), 404);
      }
      await input.exterior.deviceSignIns.signOut({ userId: account.userId, deviceId });
      input.registry.removeDevice({ userId: account.userId, deviceId });
      return c.json({ removed: true });
    },
  );
}

export async function readDashboard(
  account: Account,
  input: { exterior: ExteriorAuth; registry: Registry; devices: DeviceStore; catalog: AgentCatalog },
): Promise<DashboardData> {
  const online = new Map(input.registry.listDevices(account.userId).map((device) => [device.id, device]));
  const devices: DeviceView[] = input.devices.list(account.userId).map((device) => {
    const live = online.get(device.id);
    return live
      ? { id: device.id, hostname: live.hostname, platform: live.platform, online: true, agents: live.agents, lastSeenAt: device.lastSeenAt }
      : { id: device.id, hostname: device.hostname, platform: device.platform, online: false, agents: [], lastSeenAt: device.lastSeenAt };
  });
  const sessions = input.registry.listConnections(account.userId);
  const [known, grants] = await Promise.all([input.catalog.icons(), listGrantedApps(input.exterior, account)]);
  const agentIcons: Record<string, string> = {};
  for (const agentType of [...devices.flatMap((device) => device.agents.map((agent) => agent.agentType)), ...sessions.map((session) => session.agentType)]) {
    const icon = known.get(agentType);
    if (icon) agentIcons[agentType] = icon;
  }
  return { userName: account.userName, userImage: account.userImage, devices, sessions, grants, agentIcons };
}
