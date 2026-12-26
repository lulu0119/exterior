import { mkdirSync } from "node:fs";
import { createRegistry } from "@exterioragentprotocol/sdk/relay";
import { serve } from "@hono/node-server";
import { Format, LogLevel, initLogger, useLogg } from "@guiiai/logg";
import Database from "better-sqlite3";
import { createRelayApp } from "./server/app.js";
import { openDeviceStore } from "./server/devices/store.js";
import { openExteriorAuth } from "./server/identity/auth.js";

initLogger(LogLevel.Log, process.env.LOG_FORMAT === "json" ? Format.JSON : Format.Pretty);
const log = useLogg("relay").useGlobalConfig();

const publicUrl = process.env.BETTER_AUTH_URL ?? "http://127.0.0.1:8787";
const secret = process.env.BETTER_AUTH_SECRET;
const githubClientId = process.env.GITHUB_CLIENT_ID ?? "";
const githubClientSecret = process.env.GITHUB_CLIENT_SECRET ?? "";
const port = Number(process.env.PORT ?? (new URL(publicUrl).port || 8787));

if (!secret || secret.length < 32) {
  log.error("Set BETTER_AUTH_SECRET to at least 32 characters. See apps/relay/.env.example.");
  process.exit(1);
}

mkdirSync("data", { recursive: true });
const database = new Database("data/relay.sqlite");
database.pragma("journal_mode = WAL");
database.pragma("busy_timeout = 5000");

const exterior = await openExteriorAuth({
  database,
  secret,
  publicUrl,
  githubClientId,
  githubClientSecret,
});
const devices = openDeviceStore(database);
const registry = createRegistry({ seen: (device) => devices.record(device) });
const { app, websocket } = createRelayApp({
  registry,
  devices,
  exterior,
  githubConfigured: githubClientId.length > 0 && githubClientSecret.length > 0,
  devServerUrl: process.env.WEB_DEV_SERVER_URL,
});

const hostname = process.env.HOST ?? "127.0.0.1";
const server = serve(
  {
    fetch: app.fetch,
    port,
    hostname,
    websocket: { server: websocket },
  },
  (info) => {
    log.withFields({ url: `http://${hostname}:${info.port}`, publicUrl }).log("Exterior listening");
  },
);

let shuttingDown = false;

function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  log.withFields({ signal }).log("Exterior shutting down");
  for (const client of websocket.clients) client.close(1001, "shutting_down");
  websocket.close();
  const forceExit = setTimeout(() => {
    try {
      database.close();
    } catch {}
    process.exit(0);
  }, 5_000);
  forceExit.unref?.();
  server.close(() => {
    clearTimeout(forceExit);
    try {
      database.close();
    } catch {}
    process.exit(0);
  });
}

process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));
