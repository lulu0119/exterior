import {
  clientScope,
  deviceScope,
  mcpFrameBytes,
  protectedResourcePath,
  ProtectedResourceMetadataSchema,
} from "@exterioragentprotocol/sdk";
import type { Registry } from "@exterioragentprotocol/sdk/relay";
import { serveStatic } from "@hono/node-server/serve-static";
import { useLogg } from "@guiiai/logg";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { WebSocketServer } from "ws";
import type { AccountPage } from "../shared/account-web.js";
import { createAgentCatalog, type AgentCatalog } from "./agents/catalog.js";
import type { DeviceStore } from "./devices/store.js";
import { errorBody, publicRequest, type ReadAccess, type RelayEnv } from "./http.js";
import type { ExteriorAuth } from "./identity/auth.js";
import { isBrowserAuthorizeRequest, readBrowserAuthorizeError } from "./identity/authorize-error.js";
import { guardAuthRequest } from "./identity/clients.js";
import { hasGrant } from "./identity/grants.js";
import { readAccess } from "./identity/session.js";
import { createMcpEndpoints } from "./mcp/endpoints.js";
import { readWebAssets } from "./rendering/assets.js";
import { createPageRenderer } from "./rendering/render-page.js";
import { createSetupGuide } from "./rendering/setup-guide.js";
import { mountAccountPages } from "./routes/account.js";
import { mountClients } from "./routes/clients.js";
import { mountConnections, type IsGranted } from "./routes/connections.js";
import { mountDashboard } from "./routes/dashboard.js";
import { mountMcp } from "./routes/mcp.js";
import { mountSockets, type DeviceSignedIn } from "./routes/sockets.js";

const log = useLogg("relay").useGlobalConfig();

export function createRelayWebSocketServer(): WebSocketServer {
  return new WebSocketServer({ noServer: true, maxPayload: mcpFrameBytes });
}

export function createRelayApp(input: {
  exterior: ExteriorAuth;
  registry: Registry;
  devices: DeviceStore;
  githubConfigured: boolean;
  publicDir?: string;
  devServerUrl?: string;
  readAccess?: ReadAccess;
  isGranted?: IsGranted;
  deviceSignedIn?: DeviceSignedIn;
  heartbeatMs?: number;
  catalog?: AgentCatalog;
}) {
  const app = new Hono<RelayEnv>();
  const websocket = createRelayWebSocketServer();
  const publicDir = input.publicDir ?? "dist/public";
  const render = createPageRenderer(readWebAssets(publicDir, input.devServerUrl));
  const readAccessAccount = input.readAccess ?? ((request: Request) => readAccess(request, input.exterior));
  const resourceMetadataUrl = input.exterior.resourceMetadataUrl;
  const isGranted: IsGranted = input.isGranted ?? ((userId, clientId) => hasGrant(input.exterior, userId, clientId));

  function errorPage(page: AccountPage, response: Response): Response {
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    headers.set("Content-Type", "text/html; charset=UTF-8");
    headers.set("Cache-Control", "no-store");
    headers.set("X-Frame-Options", "DENY");
    headers.set("Content-Security-Policy", "frame-ancestors 'none'");
    headers.set("Referrer-Policy", "no-referrer");
    headers.append("Vary", "Accept");
    return new Response(render.account(page), { status: response.status, headers });
  }

  app.onError((error, c) => {
    log.withError(error).withFields({ method: c.req.method, path: c.req.path }).error("Request failed");
    if (c.req.path.startsWith("/eap/")) return c.json(errorBody("server_error", "Exterior hit an error. Try again."), 500);
    if (c.req.path.startsWith("/api/") && !isBrowserAuthorizeRequest(c.req.raw)) {
      return c.json(errorBody("server_error", "Exterior hit an error. Try again."), 500);
    }
    return errorPage(
      {
        kind: "message",
        tone: "error",
        title: "Something went wrong",
        message: c.req.method === "GET"
          ? "Exterior could not finish this step. Try again; if it keeps failing, start over from the app or your device."
          : "Exterior could not finish this step. Start again from the app or your device.",
        action: c.req.method === "GET" ? { label: "Try again", href: c.req.url } : undefined,
      },
      new Response(null, { status: 500 }),
    );
  });

  app.use("*", async (c, next) => {
    await next();
    if (!c.res.headers.get("content-type")?.startsWith("text/html")) return;
    c.header("X-Frame-Options", "DENY");
    c.header("Content-Security-Policy", "frame-ancestors 'none'");
  });

  for (const path of ["/eap/*", "/.well-known/*", "/api/auth/*"]) {
    app.use(
      path,
      cors({
        origin: "*",
        allowHeaders: ["Authorization", "Content-Type", "DPoP", "Mcp-Session-Id"],
        allowMethods: ["GET", "POST", "DELETE", "OPTIONS"],
        exposeHeaders: ["WWW-Authenticate", "Mcp-Session-Id"],
      }),
    );
  }

  app.get("/health", (c) => c.json({ status: "ok" }));
  app.get(protectedResourcePath, async (c) => {
    const metadata = await input.exterior.resourceClient.getProtectedResourceMetadata({
      resource: input.exterior.resource,
      authorization_servers: [input.exterior.issuer],
      scopes_supported: [clientScope, deviceScope, "offline_access"],
      bearer_methods_supported: ["header"],
    });
    return c.json(ProtectedResourceMetadataSchema.parse(metadata));
  });

  const guide = createSetupGuide(input.exterior.publicUrl);
  mountAccountPages(app, input.exterior, input.githubConfigured, render, guide);
  const catalog = input.catalog ?? createAgentCatalog();
  mountDashboard(app, { exterior: input.exterior, registry: input.registry, devices: input.devices, render, catalog, guide });
  const endpoints = createMcpEndpoints();
  mountClients(
    app,
    input.exterior,
    (client) => {
      input.registry.revokeClient(client);
      endpoints.revokeClient(client);
    },
    render,
  );
  mountConnections(app, {
    registry: input.registry,
    readAccess: readAccessAccount,
    resourceMetadataUrl,
    isGranted,
    publicUrl: input.exterior.publicUrl,
  });
  mountSockets(app, {
    exterior: input.exterior,
    deviceSignedIn: input.deviceSignedIn ?? input.exterior.deviceSignIns.isSignedIn,
    registry: input.registry,
    readAccess: readAccessAccount,
    resourceMetadataUrl,
    heartbeatMs: input.heartbeatMs,
  });
  mountMcp(app, {
    endpoints,
    readAccess: readAccessAccount,
    resourceMetadataUrl,
    isGranted,
    publicUrl: input.exterior.publicUrl,
    heartbeatMs: input.heartbeatMs,
  });
  app.use("/assets/*", serveStatic({ root: publicDir }));
  app.all("/api/auth/*", async (c) => {
    const addressed = publicRequest(c.req.raw, input.exterior.publicUrl);
    const guarded = await guardAuthRequest(input.exterior, addressed);
    const response = guarded instanceof Response ? guarded : await input.exterior.auth.handler(guarded);
    const page = await readBrowserAuthorizeError(c.req.raw, response);
    if (!page) return response;
    return errorPage(page, response);
  });

  return { app, websocket };
}
