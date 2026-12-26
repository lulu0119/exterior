import { spawn } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  agentSocketPath,
  clientScope,
  connectionsPath,
  deviceSocketPath,
  relayWebSocketUrl,
  type AgentSlot,
  type DeviceMessage,
  type DevicePlatform,
} from "@exterioragentprotocol/sdk";
import {
  beginDeviceAuthorization,
  deviceIdOf,
  dpopProof,
  generateDeviceKey,
  pollDeviceAuthorization,
  type DeviceKey,
} from "@exterioragentprotocol/sdk/device";
import Database from "better-sqlite3";
import { chromium, type Browser, type Page } from "playwright";
import WebSocket from "ws";
import { appSetupPath, appSetupResultPath, exampleClient, exteriorDeviceClient } from "../dist/server/constants.js";
import { openDeviceStore } from "../dist/server/devices/store.js";
import { openExteriorAuth, type ExteriorAuth } from "../dist/server/identity/auth.js";
import { registerClient } from "../dist/server/identity/clients.js";

const relayRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repositoryRoot = resolve(relayRoot, "../..");
const seedSecret = "exterior-capture-secret-exterior-capture-secret";
const settledTimeoutMs = 10_000;

type Surface = {
  name: string;
  path: string;
  ready: (page: Page) => Promise<unknown>;
};

const surfaces: Surface[] = [
  { name: "app-registration", path: "/", ready: showAppRegistration },
  { name: "app-registered", path: "/", ready: verifyAppSetup },
  {
    name: "app-sign-in",
    path: "/",
    ready: async (page) => {
      await showAppRegistration(page);
      const cookies = await page.context().cookies();
      await page.context().clearCookies();
      await page.getByRole("button", { name: "Register app", exact: true }).click();
      await page.getByRole("heading", { name: "Sign in to Exterior" }).waitFor();
      const next = new URL(page.url()).searchParams.get("next") ?? "";
      if (!next.startsWith(appSetupPath) || !next.includes("setup_id=")) throw new Error("Signing in lost the pending app setup.");
      await page.context().addCookies(cookies);
      const resumed = await page.context().newPage();
      try {
        await resumed.goto(page.url());
        await resumed.getByRole("button", { name: "Register app", exact: true }).waitFor();
      } finally {
        await resumed.close();
      }
    },
  },
  {
    name: "app-denied",
    path: "/",
    ready: async (page) => {
      await showAppRegistration(page);
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      await page.getByRole("heading", { name: "App setup cancelled" }).waitFor();
    },
  },
  {
    name: "app-expired",
    path: "/",
    ready: async (page) => {
      await showAppRegistration(page);
      await page.locator('input[name="approval"]').evaluateAll((inputs) => inputs.forEach((input) => { (input as HTMLInputElement).value = "expired"; }));
      await page.getByRole("button", { name: "Register app", exact: true }).click();
      await page.getByRole("heading", { name: "This setup link expired" }).waitFor();
    },
  },
  {
    name: "dashboard",
    path: "/",
    ready: async (page) => {
      await page.waitForSelector("#devices-heading");
      await page.getByText("studio-mac", { exact: true }).waitFor();
    },
  },
  {
    name: "setup-dialog",
    path: "/",
    ready: async (page) => {
      await page.getByRole("button", { name: "More ways to add a device" }).click();
      await page.getByRole("menuitem", { name: /Set up a new device/ }).click();
      await page.waitForSelector("[role=dialog] [role=tablist]");
    },
  },
  {
    name: "remove-device-dialog",
    path: "/",
    ready: async (page) => {
      await page.getByRole("button", { name: "Remove laptop" }).click();
      await page.getByRole("button", { name: "Remove device" }).waitFor();
    },
  },
  {
    name: "authorized-apps",
    path: "/",
    ready: async (page) => {
      await page.waitForFunction(() => document.querySelectorAll("[aria-labelledby=apps-heading] [role=listitem]").length > 0);
      await page.evaluate(() => document.querySelector("#apps-heading")?.scrollIntoView({ block: "start" }));
    },
  },
  {
    name: "register-app-dialog",
    path: "/",
    ready: async (page) => {
      await fillRegisterApp(page);
      await page.route("**/api/clients/register", () => new Promise(() => undefined));
      await page.getByRole("dialog").getByRole("button", { name: "Register app" }).click();
      await page.getByRole("button", { name: "Registering" }).waitFor();
      const busy = await page.evaluate(() => document.querySelector("[role=dialog] [type=submit]")?.getAttribute("aria-busy") === "true"
        && [...document.querySelectorAll("[role=dialog] button")].some((button) => button.textContent === "Cancel" && (button as HTMLButtonElement).disabled));
      if (!busy) throw new Error("Register app did not show its pending state.");
    },
  },
  {
    name: "register-app-done",
    path: "/",
    ready: async (page) => {
      await fillRegisterApp(page);
      await page.getByRole("dialog").getByRole("button", { name: "Register app" }).click();
      await page.getByRole("heading", { name: "Studio Dev registered" }).waitFor();
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
      const button = page.getByRole("button", { name: "Copy configuration" });
      await button.click();
      await page.getByRole("button", { name: "Copied" }).waitFor();
      const { relayUrl, clientId, redirectUri } = JSON.parse(await page.evaluate(() => navigator.clipboard.readText())) as {
        relayUrl?: string;
        clientId?: string;
        redirectUri?: string;
      };
      if (relayUrl !== new URL(page.url()).origin || !clientId || redirectUri !== "http://localhost:5173/") {
        throw new Error("The dashboard did not copy the registered application's SDK configuration.");
      }
      await button.waitFor();
    },
  },
  {
    name: "consent",
    path: "/",
    ready: async (page) => {
      const origin = new URL(page.url()).origin;
      await page.goto(authorizeUrl(origin, exampleClient.client_id, "http://localhost:5173/"));
      await page.waitForSelector("text=wants to use agents on your devices");
    },
  },
  { name: "sign-in", path: "/sign-in", ready: async (page) => await page.waitForSelector("form") },
  { name: "device-code", path: "/device", ready: async (page) => await page.waitForSelector("form") },
  {
    name: "device-approval",
    path: "/",
    ready: async (page) => {
      const origin = new URL(page.url()).origin;
      const pending = await beginDeviceAuthorization({ relayUrl: origin, clientId: exteriorDeviceClient.client_id });
      await page.goto(`${origin}/device?user_code=${encodeURIComponent(pending.userCode)}`);
      await page.waitForSelector("text=Connect this device?");
    },
  },
];

async function fillRegisterApp(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Register app" }).click();
  await page.getByLabel("Name").fill("Studio Dev");
  await page.getByLabel("App URL").fill("http://localhost:5173/");
}

async function showAppRegistration(page: Page, setupId: string = randomUUID()): Promise<void> {
  const url = new URL(appSetupPath, page.url());
  url.search = new URLSearchParams({
    setup_id: setupId,
    client_name: "Studio Dev",
    redirect_uri: "http://localhost:5173/studio/",
  }).toString();
  await page.goto(url.href);
  await page.getByRole("button", { name: "Register app", exact: true }).waitFor();
}

async function verifyAppSetup(page: Page): Promise<void> {
  const setupId = randomUUID();
  const result = new URL(`${appSetupResultPath}/${setupId}`, page.url());
  const poll = async () => {
    const response = await fetch(result);
    return { status: response.status, body: (await response.json()) as { status?: string; config?: { relayUrl: string; clientId: string; redirectUri: string } } };
  };
  if ((await poll()).status !== 202) throw new Error("A setup nobody approved yet did not read as pending.");
  await showAppRegistration(page, setupId);
  const button = page.getByRole("button", { name: "Register app", exact: true });
  let release!: () => void;
  const held = new Promise<void>((done) => { release = done; });
  await page.route("**/api/clients/register", async (route) => { await held; await route.continue(); });
  try {
    const clicked = button.click({ noWaitAfter: true });
    await page.waitForFunction(() => document.querySelector('[data-submitter="register"]')?.getAttribute("aria-busy") === "true"
      && document.querySelector('[data-submitter="deny"]')?.hasAttribute("disabled"));
    release();
    await clicked;
  } finally {
    release();
  }
  await page.getByRole("heading", { name: "Studio Dev registered" }).waitFor();
  const outcome = await poll();
  if (outcome.status !== 200 || outcome.body.status !== "registered" || !outcome.body.config?.clientId) {
    throw new Error(`The assistant did not receive the approved configuration: ${JSON.stringify(outcome)}`);
  }
}

const fixtureLogo = `data:image/png;base64,${(await readFile(join(repositoryRoot, "apps/example/public/oauth-client-logo.png"))).toString("base64")}`;

const fixtureDevices: { id?: string; hostname: string; platform?: DevicePlatform; agents: AgentSlot[]; lastSeenMinutesAgo: number }[] = [
  {
    hostname: "studio-mac",
    platform: "macos",
    agents: [{ name: "work", agentType: "claude-acp" }, { name: "research", agentType: "codex-acp" }, { name: "opencode", agentType: "opencode" }],
    lastSeenMinutesAgo: 0,
  },
  { hostname: "laptop", platform: "windows", agents: [{ name: "work", agentType: "gemini" }], lastSeenMinutesAgo: 0 },
  { id: "device-server", hostname: "build-server", platform: "linux", agents: [], lastSeenMinutesAgo: 43 },
  { id: "device-old", hostname: "old-laptop", agents: [], lastSeenMinutesAgo: 60 * 24 * 9 },
];

const fixtureApps: { clientName: string; redirectUris: string[]; logoUri?: string }[] = [
  {
    clientName: "Example",
    redirectUris: ["https://studio.example.test/"],
    logoUri: fixtureLogo,
  },
  { clientName: "Notes", redirectUris: ["https://notes.example.test/callback"] },
];

function authorizeUrl(publicUrl: string, clientId: string, redirectUri: string): string {
  const url = new URL("/api/auth/oauth2/authorize", publicUrl);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", `${clientScope} offline_access`);
  url.searchParams.set("state", randomUUID());
  url.searchParams.set("code_challenge", "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("resource", publicUrl);
  return url.href;
}

const codeVerifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";

async function authorizeApps(input: { publicUrl: string; sessionCookie: string; clientIds: Map<string, string> }): Promise<Map<string, string>> {
  const headers = { cookie: input.sessionCookie };
  const tokens = new Map<string, string>();
  for (const fixture of fixtureApps) {
    const clientId = input.clientIds.get(fixture.clientName) ?? "";
    const url = authorizeUrl(input.publicUrl, clientId, fixture.redirectUris[0] ?? "");
    const prompted = await fetch(url, { headers });
    const redirect = ((await prompted.json().catch(() => ({}))) as { url?: string }).url ?? "";
    const consent = new URL(redirect, input.publicUrl);
    if (consent.pathname !== "/consent") throw new Error(`Authorizing ${fixture.clientName} did not reach the consent page (HTTP ${prompted.status}).`);
    const approved = await fetch(`${input.publicUrl}/consent`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ accept: "yes", query: consent.search.slice(1) }),
      redirect: "manual",
    });
    if (approved.status !== 302) throw new Error(`Authorizing ${fixture.clientName} failed (HTTP ${approved.status}).`);
    const code = new URL(approved.headers.get("location") ?? "", input.publicUrl).searchParams.get("code") ?? "";
    const exchanged = await fetch(`${input.publicUrl}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: fixture.redirectUris[0] ?? "",
        client_id: clientId,
        code_verifier: codeVerifier,
        resource: input.publicUrl,
      }),
    });
    if (!exchanged.ok) throw new Error(`Redeeming ${fixture.clientName}'s code failed (HTTP ${exchanged.status}).`);
    tokens.set(fixture.clientName, ((await exchanged.json()) as { access_token: string }).access_token);
  }
  return tokens;
}

const fixtureSessions: { app: string; hostname: string; agentName: string }[] = [
  { app: "Example", hostname: "studio-mac", agentName: "work" },
  { app: "Notes", hostname: "studio-mac", agentName: "research" },
  { app: "Example", hostname: "laptop", agentName: "work" },
];

async function openFixtureSessions(input: { publicUrl: string; tokens: Map<string, string>; deviceIds: Map<string, string> }): Promise<void> {
  for (const fixture of fixtureSessions) {
    const opened = await fetch(new URL(connectionsPath, input.publicUrl), {
      method: "POST",
      headers: { authorization: `Bearer ${input.tokens.get(fixture.app) ?? ""}`, "content-type": "application/json" },
      body: JSON.stringify({ deviceId: input.deviceIds.get(fixture.hostname), agentName: fixture.agentName }),
    });
    if (!opened.ok) throw new Error(`${fixture.app} could not open ${fixture.agentName} (HTTP ${opened.status}).`);
  }
}

type Options = {
  label: string;
  port: number;
  viewport: string;
  outDir: string;
  surfaces: string[];
};

const usage = "Usage: capture.ts --label <before|after> --surface <name> [--surface <name>] [--port 8799] [--viewport 1440x900] [--out <dir>]\n";

const placeholderGithub = { clientId: "capture-client-id", clientSecret: "capture-client-secret" };

function parseOptions(argv: string[]): Options {
  const options: Options = { label: "", port: 8799, viewport: "1440x900", outDir: join(repositoryRoot, ".captures"), surfaces: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--label") {
      options.label = argv[++index] ?? "";
      continue;
    }
    if (argument === "--port") {
      options.port = Number(argv[++index]);
      continue;
    }
    if (argument === "--viewport") {
      options.viewport = argv[++index] ?? "";
      continue;
    }
    if (argument === "--out") {
      options.outDir = resolve(argv[++index] ?? "");
      continue;
    }
    if (argument === "--surface") {
      const name = argv[++index] ?? "";
      if (!name) throw new Error(`--surface needs a page name. ${usage}`);
      options.surfaces.push(name);
      continue;
    }
    if (argument === "--help" || argument === "-h") {
      process.stdout.write(usage);
      process.exit(0);
    }
    throw new Error(`Unknown option: ${argument}\n${usage}`);
  }
  if (options.label !== "before" && options.label !== "after") {
    throw new Error(`Pass --label before or --label after. ${usage}`);
  }
  if (!Number.isInteger(options.port) || options.port <= 0) throw new Error(`--port must be a port number, got ${options.port}`);
  if (!/^\d+x\d+$/.test(options.viewport)) throw new Error(`--viewport must look like 1440x900, got ${options.viewport}`);
  const known = surfaces.map((surface) => surface.name);
  if (options.surfaces.length === 0) throw new Error(`Pass --surface for each page this change affects. Known: ${known.join(", ")}. ${usage}`);
  const unknown = options.surfaces.filter((name) => !known.includes(name));
  if (unknown.length > 0) throw new Error(`Unknown page: ${unknown.join(", ")}. Known: ${known.join(", ")}.`);
  return options;
}

function signSessionToken(token: string): string {
  const signature = createHmac("sha256", seedSecret).update(token).digest("base64");
  return `${token}.${signature}`;
}

async function seedAccount(input: { databasePath: string; publicUrl: string }): Promise<{ value: string; cookie: string; clientIds: Map<string, string> }> {
  const database = new Database(input.databasePath);
  const exterior: ExteriorAuth = await openExteriorAuth({
    database,
    secret: seedSecret,
    publicUrl: input.publicUrl,
    githubClientId: placeholderGithub.clientId,
    githubClientSecret: placeholderGithub.clientSecret,
  });
  const context = await exterior.auth.$context;
  const user = await context.internalAdapter.createUser(
    { name: "Ada Lovelace", email: "ada@example.test", emailVerified: true },
    { method: "capture" },
  );
  const session = await context.internalAdapter.createSession(user.id);
  const clientIds = new Map<string, string>();
  for (const fixture of fixtureApps) clientIds.set(fixture.clientName, (await registerClient(exterior, user.id, { ...fixture, confidential: false })).clientId);
  const devices = openDeviceStore(database);
  for (const fixture of fixtureDevices) {
    if (!fixture.id) continue;
    const seen = { userId: user.id, deviceId: fixture.id, hostname: fixture.hostname, now: Date.now() - fixture.lastSeenMinutesAgo * 60 * 1000 };
    devices.record({ ...seen, platform: fixture.platform });
  }
  database.close();
  const value = signSessionToken(session.token);
  return { value, cookie: `better-auth.session_token=${value}`, clientIds };
}

async function startRelay(input: { cwd: string; publicUrl: string; port: number }): Promise<{ stop: () => Promise<void> }> {
  await link(join(relayRoot, "dist"), join(input.cwd, "dist"));
  await link(join(relayRoot, "node_modules"), join(input.cwd, "node_modules"));

  const relay = spawn(process.execPath, [join(input.cwd, "dist", "main.js")], {
    cwd: input.cwd,
    env: {
      ...process.env,
      BETTER_AUTH_URL: input.publicUrl,
      BETTER_AUTH_SECRET: seedSecret,
      GITHUB_CLIENT_ID: placeholderGithub.clientId,
      GITHUB_CLIENT_SECRET: placeholderGithub.clientSecret,
      HOST: "127.0.0.1",
      PORT: String(input.port),
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
  let spawnFailure: Error | undefined;
  relay.once("error", (error) => {
    spawnFailure = error;
  });

  const stop = async () => {
    if (relay.exitCode !== null) return;
    relay.kill();
    await new Promise((done) => relay.once("exit", done));
  };

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (spawnFailure) throw spawnFailure;
    if (relay.exitCode !== null) {
      throw new Error(
        `The relay exited with code ${relay.exitCode}. Build it first (\`pnpm build\` from the repository root), and check that port ${input.port} is free.`,
      );
    }
    if (await isThisRelay(input.publicUrl)) return { stop };
    await new Promise((done) => setTimeout(done, 200));
  }
  await stop();
  throw new Error(`${input.publicUrl} did not start answering as an Exterior relay within 30s. Is port ${input.port} taken by another process?`);
}

async function isThisRelay(publicUrl: string): Promise<boolean> {
  try {
    const response = await fetch(`${publicUrl}/api/auth/.well-known/openid-configuration`, { signal: AbortSignal.timeout(1000) });
    if (!response.ok) return false;
    const body: unknown = await response.json().catch(() => undefined);
    return typeof body === "object" && body !== null && "device_authorization_endpoint" in body;
  } catch {
    return false;
  }
}

async function link(target: string, path: string): Promise<void> {
  await symlink(target, path, process.platform === "win32" ? "junction" : "dir");
}

async function removeRunDir(runDir: string): Promise<void> {
  for (const name of ["dist", "node_modules"]) {
    await unlink(join(runDir, name)).catch(() => undefined);
  }
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rm(runDir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt >= 5) {
        process.stderr.write(`Could not remove the scratch directory ${runDir}: ${String(error)}\n`);
        return;
      }
      await new Promise((done) => setTimeout(done, 200 * (attempt + 1)));
    }
  }
}

async function capture(input: { browser: Browser; publicUrl: string; sessionValue: string; options: Options }): Promise<string[]> {
  const written: string[] = [];

  const context = await input.browser.newContext({
    deviceScaleFactor: 2,
    viewport: {
      width: Number(input.options.viewport.split("x")[0]),
      height: Number(input.options.viewport.split("x")[1]),
    },
    reducedMotion: "reduce",
  });
  await context.addCookies([{ name: "better-auth.session_token", value: input.sessionValue, domain: "127.0.0.1", path: "/" }]);
  try {
    const selected = surfaces.filter((surface) => input.options.surfaces.includes(surface.name));
    for (const surface of selected) {
      const page = await context.newPage();
      const response = await page.goto(`${input.publicUrl}${surface.path}`, { waitUntil: "domcontentloaded" });
      if (!response?.ok()) throw new Error(`${surface.path} answered ${response?.status() ?? "no response"}`);
      await surface.ready(page);
      await page.evaluate(async () => {
        await document.fonts.ready;
        await Promise.all([...document.images].map((img) => (img.complete ? undefined : img.decode().catch(() => undefined))));
      });
      await page.mouse.move(0, 0);
      if (surface.name.startsWith("app-")) {
        const probe = await page.evaluate(() => ({
          overflow: document.documentElement.scrollWidth > innerWidth,
          indistinctActions: [...document.querySelectorAll("button, a[href]")].filter((element) => getComputedStyle(element).cursor !== "pointer").length,
        }));
        if (probe.overflow || probe.indistinctActions) throw new Error(`${surface.name} failed the layout/affordance probe: ${JSON.stringify(probe)}`);
      }
      const file = join(input.options.outDir, input.options.label, `${surface.name}-${input.options.viewport}.png`);
      await page.screenshot({ path: file, animations: "disabled", timeout: settledTimeoutMs });
      written.push(file);
      await page.close();
    }
  } finally {
    await context.close();
  }
  return written;
}

async function signInDevice(input: { publicUrl: string; sessionCookie: string }): Promise<{ deviceId: string; deviceKey: DeviceKey; accessToken: string }> {
  const deviceKey = await generateDeviceKey();
  const pending = await beginDeviceAuthorization({ relayUrl: input.publicUrl, clientId: exteriorDeviceClient.client_id });
  const headers = { cookie: input.sessionCookie };
  const claimed = await fetch(`${input.publicUrl}/device?user_code=${encodeURIComponent(pending.userCode)}`, { headers });
  if (!claimed.ok) throw new Error(`Opening the approval page for the capture device failed (HTTP ${claimed.status}).`);
  const approval = await fetch(`${input.publicUrl}/device`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams({ userCode: pending.userCode, decision: "approve" }),
    redirect: "manual",
  });
  if (approval.status === 302) throw new Error("The seeded session was not accepted; the approval page redirected to sign-in.");
  if (!approval.ok) throw new Error(`Approving the capture device failed (HTTP ${approval.status}).`);
  const tokens = await pollDeviceAuthorization(pending, deviceKey);
  return { deviceId: await deviceIdOf(deviceKey), deviceKey, accessToken: tokens.accessToken };
}

async function connectDevice(input: { publicUrl: string; deviceKey: DeviceKey; accessToken: string; hostname: string; platform: DevicePlatform; agents: AgentSlot[] }): Promise<{ close: () => void }> {
  const url = relayWebSocketUrl(input.publicUrl, deviceSocketPath);
  const socket = new WebSocket(url, {
    headers: { authorization: `DPoP ${input.accessToken}`, dpop: await dpopProof(input.deviceKey, "GET", url, input.accessToken) },
  });
  await new Promise<void>((ready, failed) => {
    socket.once("open", () => ready());
    socket.once("error", (error: Error) => failed(error));
  });
  const hello: DeviceMessage = {
    type: "hello",
    hostname: input.hostname,
    workingDirectory: "/home/ada/.local/share/exterior/workspace",
    agents: input.agents,
    platform: input.platform,
  };
  socket.send(JSON.stringify(hello));
  const agents: WebSocket[] = [];
  socket.on("message", (data: Buffer) => {
    const message = JSON.parse(data.toString()) as { type: string; connectionId?: string };
    if (message.type !== "open" || !message.connectionId) return;
    const agentUrl = relayWebSocketUrl(input.publicUrl, agentSocketPath(message.connectionId));
    void dpopProof(input.deviceKey, "GET", agentUrl).then((proof) => agents.push(new WebSocket(agentUrl, { headers: { dpop: proof } })));
  });
  return {
    close: () => {
      for (const agent of agents) agent.close();
      socket.close();
    },
  };
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));
  const publicUrl = `http://127.0.0.1:${options.port}`;
  const runDir = join(tmpdir(), `exterior-capture-${randomUUID()}`);
  await mkdir(join(runDir, "data"), { recursive: true });

  const session = await seedAccount({ databasePath: join(runDir, "data", "relay.sqlite"), publicUrl });
  const relay = await startRelay({ cwd: runDir, publicUrl, port: options.port });
  const online: { close: () => void }[] = [];
  const browser = await chromium.launch();
  try {
    const tokens = await authorizeApps({ publicUrl, sessionCookie: session.cookie, clientIds: session.clientIds });
    const deviceIds = new Map<string, string>();
    for (const fixture of fixtureDevices) {
      if (fixture.id) continue;
      if (!fixture.platform) throw new Error(`${fixture.hostname} is online without a platform.`);
      const { deviceId, deviceKey, accessToken } = await signInDevice({ publicUrl, sessionCookie: session.cookie });
      deviceIds.set(fixture.hostname, deviceId);
      online.push(await connectDevice({ publicUrl, deviceKey, accessToken, hostname: fixture.hostname, platform: fixture.platform, agents: fixture.agents }));
    }
    await openFixtureSessions({ publicUrl, tokens, deviceIds });
    for (const file of await capture({ browser, publicUrl, sessionValue: session.value, options })) process.stdout.write(`${file}\n`);
  } finally {
    for (const device of online) device.close();
    await browser.close();
    await relay.stop();
    await removeRunDir(runDir);
  }
}

try {
  await main();
} catch (error: unknown) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
