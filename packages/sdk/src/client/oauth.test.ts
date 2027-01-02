import assert from "node:assert/strict";
import { createServer, type Server, type ServerResponse } from "node:http";
import { once } from "node:events";
import { test } from "vitest";
import { beginDeviceAuthorization, pollDeviceAuthorization } from "../device/authorization.js";
import { generateDeviceKey } from "../dpop.js";
import { discover, refreshAccessToken, revokeRefreshToken } from "../oauth.js";
import {
  beginBrowserSignIn,
  browserStorageKeys,
  clearBrowserSignIn,
  finishBrowserSignIn,
  listDevices,
  openConnection,
  relayError,
  type BrowserStore,
} from "./oauth.js";

test("a known client uses a fixed callback and keeps the page to open after sign-in", async () => {
  const relay = await fakeRelay();
  const store = memoryStore();
  const redirectUri = `${relay.origin}/oauth/callback?app=studio`;
  const config = { relayUrl: relay.origin, clientId: "example-client", redirectUri, store };
  const keys = browserStorageKeys(config);
  try {
    const url = new URL(await beginBrowserSignIn({ ...config, returnTo: "/studio/project/42?view=agent#latest" }));
    assert.equal(url.origin + url.pathname, `${relay.origin}/api/auth/oauth2/authorize`);
    assert.equal(url.searchParams.get("client_id"), "example-client");
    assert.equal(url.searchParams.get("scope"), "eap:client offline_access");
    assert.equal(url.searchParams.get("resource"), relay.origin);
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.ok(url.searchParams.get("code_challenge"));
    assert.equal(url.searchParams.get("redirect_uri"), redirectUri);
    const callback = new URL(redirectUri);
    callback.searchParams.set("code", "code-1");
    callback.searchParams.set("state", url.searchParams.get("state")!);
    callback.searchParams.set("iss", `${relay.origin}/api/auth`);
    const tokens = await finishBrowserSignIn({ ...config, callbackUrl: callback.href });
    assert.equal(tokens.accessToken, "access-1");
    assert.equal(tokens.returnTo, `${relay.origin}/studio/project/42?view=agent#latest`);
    assert.equal(store.getItem(keys.accessToken), "access-1");
    await assert.rejects(finishBrowserSignIn({ ...config, callbackUrl: callback.href }), /Start sign-in again in this tab/);
  } finally {
    relay.close();
  }
});

test("browser storage keys are isolated per relayUrl and clientId", () => {
  const store = memoryStore();
  const scopeA = { relayUrl: "https://relay-a.example", clientId: "client-a" };
  const scopeB = { relayUrl: "https://relay-b.example", clientId: "client-a" };
  const keysA = browserStorageKeys(scopeA);
  const keysB = browserStorageKeys(scopeB);
  assert.notEqual(keysA.accessToken, keysB.accessToken);
  store.setItem(keysA.accessToken, "token-a");
  store.setItem(keysB.accessToken, "token-b");
  clearBrowserSignIn(store, scopeA);
  assert.equal(store.getItem(keysA.accessToken), null);
  assert.equal(store.getItem(keysB.accessToken), "token-b");
});

test("OAuth requests omit browser cookies on discovery and token exchange", async () => {
  const relay = await fakeRelay();
  const store = memoryStore();
  const redirectUri = "https://extension.chromiumapp.org/callback";
  const config = { relayUrl: relay.origin, clientId: "ext-client", redirectUri, store };
  const originalFetch = globalThis.fetch;
  const seenCredentials: (RequestCredentials | undefined)[] = [];
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    seenCredentials.push(init?.credentials);
    return originalFetch(input, init);
  }) as typeof fetch;
  try {
    const authUrl = new URL(await beginBrowserSignIn(config));
    const callback = new URL(redirectUri);
    callback.searchParams.set("code", "code-1");
    callback.searchParams.set("state", authUrl.searchParams.get("state")!);
    callback.searchParams.set("iss", `${relay.origin}/api/auth`);
    await finishBrowserSignIn({ ...config, callbackUrl: callback.href });
    assert.ok(seenCredentials.length >= 3);
    assert.ok(seenCredentials.every((credentials) => credentials === "omit"));
  } finally {
    globalThis.fetch = originalFetch;
    relay.close();
  }
});

test("device sign-in waits until the code is approved, proving the device key on every poll", async () => {
  const relay = await fakeRelay();
  try {
    const pending = await beginDeviceAuthorization({ relayUrl: relay.origin, clientId: "https://exterior.example/device-client.json" });
    assert.equal(pending.userCode, "ABCD-EFGH");
    const tokens = await pollDeviceAuthorization(pending, await generateDeviceKey());
    assert.equal(tokens.refreshToken, "refresh-1");
    assert.equal(relay.deviceProofs.length, 2);
    assert.ok(relay.deviceProofs.every((proof) => proof.split(".").length === 3));
  } finally {
    relay.close();
  }
});

test("refreshAccessToken retries once on DPoP use_dpop_nonce error", async () => {
  const relay = await fakeRelay({ requireRefreshNonce: true });
  try {
    const tokens = await refreshAccessToken({
      relayUrl: relay.origin,
      clientId: "device-client",
      refreshToken: "refresh-1",
      deviceKey: await generateDeviceKey(),
    });
    assert.equal(tokens.accessToken, "access-1");
    assert.equal(relay.tokenPosts, 2);
  } finally {
    relay.close();
  }
});

test("discover preserves error causes when unreachable", async () => {
  await assert.rejects(
    discover("http://127.0.0.1:1"),
    (error: unknown) => error instanceof Error && error.cause !== undefined,
  );
});

test("listing devices tolerates unknown platforms and opening a connection uses the access token", async () => {
  const relay = await fakeRelay();
  try {
    assert.deepEqual(await listDevices(relay.origin, "access-1"), [
      { id: "device-studio-1", hostname: "studio", workingDirectory: "/home/ada/work", agents: [{ name: "work", agentType: "opencode" }], platform: "linux" },
      { id: "device-bsd-1", hostname: "bsd-box", workingDirectory: "/usr/home/ada", agents: [], platform: "freebsd" },
    ]);
    const opened = await openConnection(relay.origin, "access-1", { deviceId: "device-studio-1", agentName: "work" });
    assert.match(opened.url, /ticket=once/);
    await assert.rejects(openConnection(relay.origin, "access-1", { deviceId: "device-studio-1", agentName: "gone" }), {
      name: "RelayError",
      code: "target_not_found",
      status: 404,
    });
  } finally {
    relay.close();
  }
});

test("relayError maps non-JSON 403 to insufficient_scope and unknown JSON codes to server_error", () => {
  assert.equal(relayError(403, undefined, "Forbidden").code, "insufficient_scope");
  assert.equal(relayError(401, undefined, "Unauthorized").code, "unauthorized");
  assert.equal(relayError(403, { code: "future_error", message: "Nope" }, "Forbidden").code, "server_error");
  assert.equal(relayError(500, undefined, "Error").code, "server_error");
});

test("revoking a refresh token names it as one", async () => {
  const relay = await fakeRelay();
  try {
    await revokeRefreshToken({ relayUrl: relay.origin, clientId: "device-client", refreshToken: "refresh-1" });
    assert.deepEqual(relay.revoked, [{ token: "refresh-1", hint: "refresh_token", clientId: "device-client" }]);
  } finally {
    relay.close();
  }
});

test("a dismissed connection form can cancel device listing and agent opening", async () => {
  const relay = await fakeRelay();
  const signal = AbortSignal.abort();
  try {
    await assert.rejects(listDevices(relay.origin, "access-1", signal), { name: "AbortError" });
    await assert.rejects(openConnection(relay.origin, "access-1", { deviceId: "device-studio-1", agentName: "work" }, signal), { name: "AbortError" });
  } finally {
    relay.close();
  }
});

test("a web app signs in with its metadata document's address", async () => {
  const relay = await fakeRelay();
  const store = memoryStore();
  const clientId = "https://app.example.test/oauth-client.json";
  try {
    const redirectUri = `${relay.origin}/oauth/callback`;
    const url = new URL(await beginBrowserSignIn({ relayUrl: relay.origin, redirectUri, store, clientId }));
    assert.equal(url.searchParams.get("client_id"), clientId);
    assert.equal(url.searchParams.get("scope"), "eap:client offline_access");
    assert.equal(url.searchParams.get("resource"), relay.origin);
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    const callback = new URL("/oauth/callback", relay.origin);
    callback.searchParams.set("code", "code-1");
    callback.searchParams.set("state", url.searchParams.get("state")!);
    callback.searchParams.set("iss", `${relay.origin}/api/auth`);
    const tokens = await finishBrowserSignIn({ relayUrl: relay.origin, redirectUri, callbackUrl: callback.href, store, clientId });
    assert.equal(tokens.accessToken, "access-1");
  } finally {
    relay.close();
  }
});

test("two racing callback exchanges share one code redemption", async () => {
  const relay = await fakeRelay();
  const store = memoryStore();
  const redirectUri = `${relay.origin}/oauth/callback`;
  try {
    const config = { relayUrl: relay.origin, clientId: "example-client", redirectUri, store };
    const url = new URL(await beginBrowserSignIn(config));
    const callback = new URL("/oauth/callback", relay.origin);
    callback.searchParams.set("code", "code-1");
    callback.searchParams.set("state", url.searchParams.get("state")!);
    callback.searchParams.set("iss", `${relay.origin}/api/auth`);
    const input = {
      relayUrl: relay.origin,
      clientId: "example-client",
      redirectUri,
      callbackUrl: callback.href,
      store,
    };
    const [first, second] = await Promise.all([finishBrowserSignIn(input), finishBrowserSignIn(input)]);
    assert.equal(first.accessToken, "access-1");
    assert.equal(second.accessToken, "access-1");
    assert.equal(relay.tokenPosts, 1);
  } finally {
    relay.close();
  }
});

test("a sign-in continuation cannot take the browser to another site", async () => {
  await assert.rejects(
    beginBrowserSignIn({
      relayUrl: "http://localhost:8787",
      clientId: "example-client",
      redirectUri: "http://localhost:5173/studio/",
      returnTo: "//other.example.test/",
      store: memoryStore(),
    }),
    /must be on the same site/,
  );
});

function memoryStore(): BrowserStore {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
}

async function fakeRelay(options: { requireRefreshNonce?: boolean } = {}): Promise<{
  origin: string;
  tokenPosts: number;
  revoked: { token: string | null; hint: string | null; clientId: string | null }[];
  deviceProofs: string[];
  close: () => void;
}> {
  const deviceProofs: string[] = [];
  let devicePolls = 0;
  let tokenPosts = 0;
  let refreshNonceIssued = false;
  const revoked: { token: string | null; hint: string | null; clientId: string | null }[] = [];
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks).toString();
      const proof = request.headers.dpop;
      if (typeof proof === "string" && new URLSearchParams(raw).get("grant_type") === "urn:ietf:params:oauth:grant-type:device_code") {
        deviceProofs.push(proof);
      }
      respond(url, new URLSearchParams(raw), raw, response);
    });
  });
  function respond(url: URL, params: URLSearchParams, raw: string, response: ServerResponse): void {
    const address = server.address();
    const port = address && typeof address !== "string" ? address.port : 0;
    const origin = `http://127.0.0.1:${port}`;
    const issuer = `${origin}/api/auth`;
    if (url.pathname === "/.well-known/oauth-protected-resource") {
      return json(response, { resource: origin, authorization_servers: [issuer] });
    }
    if (url.pathname === "/api/auth/.well-known/openid-configuration") {
      return json(response, {
        issuer,
        authorization_endpoint: `${issuer}/oauth2/authorize`,
        token_endpoint: `${issuer}/oauth2/token`,
        revocation_endpoint: `${issuer}/oauth2/revoke`,
        device_authorization_endpoint: `${issuer}/device/code`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:device_code"],
        code_challenge_methods_supported: ["S256"],
        authorization_response_iss_parameter_supported: true,
        token_endpoint_auth_methods_supported: ["none"],
      });
    }
    if (url.pathname === "/api/auth/device/code") {
      return json(response, {
        device_code: "device-code-1",
        user_code: "ABCD-EFGH",
        verification_uri: `${origin}/device`,
        expires_in: 30,
        interval: 0.05,
      });
    }
    if (url.pathname === "/api/auth/oauth2/token") {
      tokenPosts += 1;
      if (options.requireRefreshNonce && params.get("grant_type") === "refresh_token" && !refreshNonceIssued) {
        refreshNonceIssued = true;
        response.writeHead(400, { "content-type": "application/json", "dpop-nonce": "nonce-1" });
        response.end(JSON.stringify({ error: "use_dpop_nonce" }));
        return;
      }
      if (params.get("grant_type") === "urn:ietf:params:oauth:grant-type:device_code") {
        devicePolls += 1;
        if (devicePolls === 1) return json(response, { error: "authorization_pending", error_description: "wait" }, 400);
      }
      return json(response, { access_token: "access-1", token_type: "bearer", expires_in: 3600, refresh_token: "refresh-1" });
    }
    if (url.pathname === "/api/auth/oauth2/revoke") {
      revoked.push({ token: params.get("token"), hint: params.get("token_type_hint"), clientId: params.get("client_id") });
      response.writeHead(200);
      response.end();
      return;
    }
    if (url.pathname === "/eap/v1/devices") {
      return json(response, {
        devices: [
          { id: "device-studio-1", hostname: "studio", workingDirectory: "/home/ada/work", agents: [{ name: "work", agentType: "opencode" }], platform: "linux" },
          { id: "device-bsd-1", hostname: "bsd-box", workingDirectory: "/usr/home/ada", agents: [], platform: "freebsd" },
        ],
      });
    }
    if (url.pathname === "/eap/v1/connections") {
      if (JSON.parse(raw).agentName !== "work") return json(response, { code: "target_not_found", message: "That device is not online." }, 404);
      return json(response, { url: `${origin.replace("http", "ws")}/eap/v1/attach?ticket=once` }, 201);
    }
    response.writeHead(404);
    response.end();
  }
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The fake relay did not bind.");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    get tokenPosts() {
      return tokenPosts;
    },
    revoked,
    deviceProofs,
    close: () => server.close(),
  };
}

function json(response: ServerResponse, body: unknown, status = 200): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}
