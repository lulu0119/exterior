import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, test } from "vitest";
import { browserStorageKeys } from "./oauth.js";
import { useAccount } from "./react.js";

const redirectUri = new URL("/studio/", window.location.origin).href;
const pendingSignIn = JSON.stringify({ codeVerifier: "verifier-1", state: "state-1" });

afterEach(() => {
  window.sessionStorage.clear();
});

test("the app's entry URL redeems the code once and clears only OAuth parameters", async () => {
  const relay = await fakeTokenRelay();
  try {
    const config = { relayUrl: relay.origin, clientId: "example-client", redirectUri };
    const keys = browserStorageKeys(config);
    window.sessionStorage.setItem(keys.signIn, pendingSignIn);
    const callback = new URL(redirectUri);
    callback.searchParams.set("workspace", "agent");
    callback.searchParams.set("code", "code-1");
    callback.searchParams.set("state", "state-1");
    callback.searchParams.set("iss", `${relay.origin}/api/auth`);
    act(() => {
      window.history.replaceState({}, "", `${callback.pathname}${callback.search}`);
    });
    const { result } = renderHook(() => useAccount(config), { reactStrictMode: true });
    await waitFor(() => assert.equal(result.current.account.phase, "signed-in"));
    assert.equal(window.location.pathname, "/studio/");
    assert.equal(window.location.search, "?workspace=agent");
    assert.equal(relay.redemptions(), 1);
    assert.equal(window.sessionStorage.getItem(keys.accessToken), "access-1");
  } finally {
    relay.close();
  }
});

test("opening the entry URL normally does not attempt OAuth redemption", async () => {
  const relay = await fakeTokenRelay();
  try {
    act(() => window.history.replaceState({}, "", "/studio/?code=example&state=draft"));
    const { result } = renderHook(() => useAccount({ relayUrl: relay.origin, clientId: "example-client", redirectUri }));
    await waitFor(() => assert.equal(result.current.account.phase, "signed-out"));
    assert.equal(result.current.error, "");
    assert.equal(window.location.search, "?code=example&state=draft");
    assert.equal(relay.redemptions(), 0);
  } finally {
    relay.close();
  }
});

test.each([
  { name: "the browser rewrites the callback path", uri: "/studio", startsHere: true, response: "code-and-state", message: /Expected .*\/studio\// },
  { name: "the login attempt is missing from the tab", uri: "/studio/", startsHere: false, response: "code-and-state", message: /Start sign-in again in this tab/ },
  { name: "the response has no state", uri: "/studio/", startsHere: true, response: "code-only", message: /missing its state/ },
  { name: "the response has no code or error", uri: "/studio/", startsHere: true, response: "state-only", message: /no authorization code or error/ },
])("shows a sign-in error when $name", async ({ uri, startsHere, response, message }) => {
  const relay = await fakeTokenRelay();
  const config = { relayUrl: relay.origin, clientId: "example-client", redirectUri };
  const keys = browserStorageKeys(config);
  try {
    if (startsHere) window.sessionStorage.setItem(keys.signIn, pendingSignIn);
    const params = new URLSearchParams({ iss: `${relay.origin}/api/auth` });
    if (response !== "state-only") params.set("code", "code-1");
    if (response !== "code-only") params.set("state", "state-1");
    act(() => window.history.replaceState({}, "", `${uri}?${params}`));
    const { result } = renderHook(() => useAccount(config));
    await waitFor(() => assert.match(result.current.error, message));
    assert.equal(result.current.account.phase, "signed-out");
    assert.equal(relay.redemptions(), 0);
  } finally {
    relay.close();
  }
});

test("an access token about to expire is refreshed once for callers that race", async () => {
  const relay = await fakeTokenRelay();
  const config = { relayUrl: relay.origin, clientId: "example-client", redirectUri };
  const keys = browserStorageKeys(config);
  try {
    window.sessionStorage.setItem(keys.accessToken, "access-1");
    window.sessionStorage.setItem(keys.refreshToken, "refresh-1");
    window.sessionStorage.setItem(keys.expiresAt, String(Date.now() + 3_600_000));
    const { result } = renderHook(() => useAccount(config));
    await waitFor(() => assert.equal(result.current.account.phase, "signed-in"));
    assert.equal(await result.current.accessToken(), "access-1");
    window.sessionStorage.setItem(keys.expiresAt, String(Date.now() + 30_000));
    assert.deepEqual(await Promise.all([result.current.accessToken(), result.current.accessToken()]), ["access-2", "access-2"]);
    assert.equal(relay.refreshes(), 1);
  } finally {
    relay.close();
  }
});

test("account operations obtain a live token and share a refresh before listing devices and opening an agent", async () => {
  const relay = await fakeTokenRelay();
  const config = { relayUrl: relay.origin, clientId: "example-client", redirectUri };
  const keys = browserStorageKeys(config);
  try {
    window.sessionStorage.setItem(keys.accessToken, "access-1");
    window.sessionStorage.setItem(keys.refreshToken, "refresh-1");
    window.sessionStorage.setItem(keys.expiresAt, String(Date.now() + 3_600_000));
    const { result } = renderHook(() => useAccount(config));
    await waitFor(() => assert.equal(result.current.account.phase, "signed-in"));
    window.sessionStorage.setItem(keys.expiresAt, String(Date.now() + 30_000));
    const [devices, connection] = await Promise.all([
      result.current.listDevices(),
      result.current.openConnection({ deviceId: "studio", agentName: "work" }),
    ]);
    assert.deepEqual(devices, []);
    assert.equal(connection.url, "wss://relay.example/attach?ticket=one-use");
    assert.equal(relay.refreshes(), 1);
    assert.deepEqual(relay.requests().sort(), ["/eap/v1/connections Bearer access-2", "/eap/v1/devices Bearer access-2"]);
  } finally {
    relay.close();
  }
});

test("a sign-in the relay no longer honors signs the account out when a token is asked for", async () => {
  const relay = await fakeTokenRelay({ refusesRefresh: true });
  const config = { relayUrl: relay.origin, clientId: "example-client", redirectUri };
  const keys = browserStorageKeys(config);
  try {
    window.sessionStorage.setItem(keys.accessToken, "access-1");
    window.sessionStorage.setItem(keys.refreshToken, "refresh-1");
    window.sessionStorage.setItem(keys.expiresAt, String(Date.now() + 3_600_000));
    const { result } = renderHook(() => useAccount(config));
    await waitFor(() => assert.equal(result.current.account.phase, "signed-in"));
    window.sessionStorage.setItem(keys.expiresAt, String(Date.now()));
    await act(() => assert.rejects(result.current.accessToken(), { message: "Sign in again." }));
    assert.equal(result.current.account.phase, "signed-out");
    assert.equal(window.sessionStorage.getItem(keys.refreshToken), null);
  } finally {
    relay.close();
  }
});

test("signOut clears stored tokens and revokes refresh token best-effort", async () => {
  const relay = await fakeTokenRelay();
  const config = { relayUrl: relay.origin, clientId: "example-client", redirectUri };
  const keys = browserStorageKeys(config);
  try {
    window.sessionStorage.setItem(keys.accessToken, "access-1");
    window.sessionStorage.setItem(keys.refreshToken, "refresh-1");
    window.sessionStorage.setItem(keys.expiresAt, String(Date.now() + 3_600_000));
    const { result } = renderHook(() => useAccount(config));
    await waitFor(() => assert.equal(result.current.account.phase, "signed-in"));
    act(() => {
      result.current.signOut();
    });
    assert.equal(result.current.account.phase, "signed-out");
    assert.equal(window.sessionStorage.getItem(keys.refreshToken), null);
    await waitFor(() => assert.deepEqual(relay.revoked(), ["refresh-1"]));
  } finally {
    relay.close();
  }
});

test("listDevices and openConnection transition to signed-out when relay returns unauthorized", async () => {
  const relay = await fakeTokenRelay({ unauthorizedApi: true });
  const config = { relayUrl: relay.origin, clientId: "example-client", redirectUri };
  const keys = browserStorageKeys(config);
  try {
    window.sessionStorage.setItem(keys.accessToken, "access-1");
    window.sessionStorage.setItem(keys.refreshToken, "refresh-1");
    window.sessionStorage.setItem(keys.expiresAt, String(Date.now() + 3_600_000));
    const { result } = renderHook(() => useAccount(config));
    await waitFor(() => assert.equal(result.current.account.phase, "signed-in"));
    await act(() => assert.rejects(result.current.listDevices(), { name: "RelayError", code: "unauthorized" }));
    assert.equal(result.current.account.phase, "signed-out");
    assert.equal(window.sessionStorage.getItem(keys.accessToken), null);
  } finally {
    relay.close();
  }
});

async function fakeTokenRelay(options: { refusesRefresh?: boolean; unauthorizedApi?: boolean } = {}) {
  let redemptions = 0;
  let refreshes = 0;
  const requests: string[] = [];
  const revoked: string[] = [];
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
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
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          authorization_response_iss_parameter_supported: true,
          token_endpoint_auth_methods_supported: ["none"],
        });
      }
      if (url.pathname === "/api/auth/oauth2/token") {
        if (new URLSearchParams(Buffer.concat(chunks).toString()).get("grant_type") !== "refresh_token") {
          redemptions += 1;
          return json(response, { access_token: "access-1", token_type: "bearer", expires_in: 3600 });
        }
        refreshes += 1;
        if (options.refusesRefresh) return json(response, { error: "invalid_grant" }, 400);
        return json(response, { access_token: "access-2", token_type: "bearer", expires_in: 3600, refresh_token: "refresh-2" });
      }
      if (url.pathname === "/api/auth/oauth2/revoke") {
        const token = new URLSearchParams(Buffer.concat(chunks).toString()).get("token");
        if (token) revoked.push(token);
        response.writeHead(200);
        response.end();
        return;
      }
      if (url.pathname.startsWith("/eap/v1/")) {
        requests.push(`${url.pathname} ${request.headers.authorization}`);
        if (options.unauthorizedApi) return json(response, { code: "unauthorized", message: "Revoked." }, 401);
        return json(
          response,
          url.pathname.endsWith("/devices") ? { devices: [] } : { url: "wss://relay.example/attach?ticket=one-use" },
        );
      }
      response.writeHead(404);
      response.end();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The fake relay did not bind.");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => server.close(),
    redemptions: () => redemptions,
    refreshes: () => refreshes,
    requests: () => requests,
    revoked: () => revoked,
  };
}

function json(response: import("node:http").ServerResponse, body: unknown, status = 200): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}
