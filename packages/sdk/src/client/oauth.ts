import * as oauth from "oauth4webapi";
import {
  clientScope,
  connectionsPath,
  DeviceListResponseSchema,
  devicesPath,
  errorCodes,
  isRecord,
  OpenConnectionResponseSchema,
  parseJson,
  refreshWindowMs,
  type Device,
  type ErrorCode,
} from "../index.js";
import {
  discover,
  oauthMessage,
  originOf,
  publicClient,
  refreshAccessToken,
  RefreshTokenRejectedError,
  requestOptions,
  toTokens,
  type Tokens,
} from "../oauth.js";

const signInScope = `${clientScope} offline_access`;

export type BrowserSessionScope = {
  relayUrl: string;
  clientId: string;
};

export type BrowserClientConfig = BrowserSessionScope & {
  redirectUri: string;
};

export type BrowserStorageKeys = {
  signIn: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
};

function scopeNamespace(scope: BrowserSessionScope): string {
  return `${encodeURIComponent(originOf(scope.relayUrl))}:${encodeURIComponent(scope.clientId)}`;
}

export function browserStorageKeys(scope: BrowserSessionScope): BrowserStorageKeys {
  const namespace = scopeNamespace(scope);
  return {
    signIn: `exterior.${namespace}.signIn`,
    accessToken: `exterior.${namespace}.accessToken`,
    refreshToken: `exterior.${namespace}.refreshToken`,
    expiresAt: `exterior.${namespace}.expiresAt`,
  };
}

async function createAuthorizationRequest(input: BrowserClientConfig): Promise<{ url: string; codeVerifier: string; state: string }> {
  const server = await discover(input.relayUrl);
  if (!server.authorization_endpoint) throw new Error("The relay did not publish a sign-in address.");
  const codeVerifier = oauth.generateRandomCodeVerifier();
  const state = oauth.generateRandomState();
  const url = new URL(server.authorization_endpoint);
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", signInScope);
  url.searchParams.set("code_challenge", await oauth.calculatePKCECodeChallenge(codeVerifier));
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", state);
  url.searchParams.set("resource", originOf(input.relayUrl));
  return { url: url.href, codeVerifier, state };
}

async function exchangeAuthorizationCode(
  input: BrowserClientConfig & { callback: URL; codeVerifier: string; state: string; signal?: AbortSignal },
): Promise<Tokens> {
  const server = await discover(input.relayUrl, input.signal);
  const client = publicClient(input.clientId);
  let params: URLSearchParams;
  try {
    params = oauth.validateAuthResponse(server, client, input.callback, input.state);
  } catch (error) {
    throw new Error(oauthMessage(error, "Sign in again."), { cause: error });
  }
  const response = await oauth.authorizationCodeGrantRequest(
    server,
    client,
    oauth.None(),
    params,
    input.redirectUri,
    input.codeVerifier,
    { ...requestOptions(input.relayUrl, originOf(input.relayUrl)), signal: input.signal },
  );
  const tokens = await oauth.processAuthorizationCodeResponse(server, client, response).catch((error: unknown) => {
    throw new Error(oauthMessage(error, "Sign in again."), { cause: error });
  });
  return toTokens(tokens);
}

export class RelayError extends Error {
  constructor(readonly code: ErrorCode, readonly status: number, message: string) {
    super(message);
    this.name = "RelayError";
  }
}

export type OpenedAgent = { url: string };

export async function listDevices(relayUrl: string, accessToken: string, signal?: AbortSignal): Promise<Device[]> {
  const response = await fetch(new URL(devicesPath, originOf(relayUrl)), {
    headers: { authorization: `Bearer ${accessToken}` },
    credentials: "omit",
    signal,
  });
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) throw relayError(response.status, body, "The relay did not list devices.");
  const parsed = DeviceListResponseSchema.safeParse(body);
  if (!parsed.success) throw new RelayError("server_error", response.status, "The relay did not list devices.");
  return parsed.data.devices;
}

export async function openConnection(
  relayUrl: string,
  accessToken: string,
  input: { deviceId: string; agentName: string },
  signal?: AbortSignal,
): Promise<OpenedAgent> {
  const response = await fetch(new URL(connectionsPath, originOf(relayUrl)), {
    method: "POST",
    credentials: "omit",
    headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
    body: JSON.stringify(input),
    signal,
  });
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) throw relayError(response.status, body, "The relay did not open the agent.");
  const parsed = OpenConnectionResponseSchema.safeParse(body);
  if (!parsed.success) throw new RelayError("server_error", response.status, "The relay did not open the agent.");
  return { url: parsed.data.url };
}

export function relayError(status: number, body: unknown, fallback: string): RelayError {
  const hasCode = isRecord(body) && typeof body.code === "string";
  const named = hasCode ? errorCodes.find((code) => code === body.code) : undefined;
  const message = isRecord(body) && typeof body.message === "string" ? body.message : fallback;
  if (hasCode) return new RelayError(named ?? "server_error", status, message);
  const inferred: ErrorCode = status === 401 ? "unauthorized" : status === 403 ? "insufficient_scope" : "server_error";
  return new RelayError(inferred, status, message);
}

export type BrowserStore = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

export function isBrowserSignInResponse(url: URL, store: BrowserStore, scope: BrowserSessionScope): boolean {
  const params = url.searchParams;
  const hasResult = params.has("code") || params.has("error");
  const hasState = params.has("state");
  return params.has("iss")
    ? hasResult || hasState
    : hasResult && hasState && store.getItem(browserStorageKeys(scope).signIn) !== null;
}

export async function beginBrowserSignIn(input: BrowserClientConfig & { store: BrowserStore; returnTo?: string }): Promise<string> {
  const returnTo = sameOriginReturnAddress(input.returnTo, new URL(input.redirectUri).origin);
  const { url, codeVerifier, state } = await createAuthorizationRequest(input);
  input.store.setItem(browserStorageKeys(input).signIn, JSON.stringify({ codeVerifier, state, returnTo }));
  return url;
}

export async function finishBrowserSignIn({
  callbackUrl,
  store,
  signal,
  ...config
}: BrowserClientConfig & { callbackUrl: string; store: BrowserStore; signal?: AbortSignal }): Promise<BrowserSignInResult> {
  const redirect = new URL(config.redirectUri);
  const callback = new URL(callbackUrl);
  validateCallbackAddress(callback, redirect);
  const keys = browserStorageKeys(config);
  const stored = store.getItem(keys.signIn);
  const attempt = parseJson(stored ?? "");
  if (!isRecord(attempt) || typeof attempt.codeVerifier !== "string" || typeof attempt.state !== "string") {
    throw new Error("Sign-in was started in another tab or its session ended. Start sign-in again in this tab.");
  }
  if (!callback.searchParams.has("state")) throw new Error("The sign-in response is missing its state. Start sign-in again.");
  if (!callback.searchParams.has("code") && !callback.searchParams.has("error")) {
    throw new Error("The sign-in response has no authorization code or error. Start sign-in again.");
  }
  const returnTo = sameOriginReturnAddress(typeof attempt.returnTo === "string" ? attempt.returnTo : undefined, redirect.origin);
  const { codeVerifier, state } = attempt;
  const key = `${scopeNamespace(config)}\n${config.redirectUri}\n${state}\n${callback.search}`;
  const racing = pendingCallbackExchanges.get(key);
  if (racing) return racing;
  const run = exchangeAuthorizationCode({ ...config, callback, codeVerifier, state, signal })
    .then((tokens) => {
      writeBrowserTokens(store, keys, tokens);
      return { ...tokens, returnTo };
    })
    .finally(() => {
      pendingCallbackExchanges.delete(key);
      if (callback.searchParams.get("state") === state && store.getItem(keys.signIn) === stored) {
        store.removeItem(keys.signIn);
      }
    });
  pendingCallbackExchanges.set(key, run);
  return run;
}

type BrowserSignInResult = Tokens & { returnTo?: string };

const pendingCallbackExchanges = new Map<string, Promise<BrowserSignInResult>>();
const pendingRefreshes = new Map<string, Promise<Tokens>>();

function sameOriginReturnAddress(value: string | undefined, origin: string): string | undefined {
  if (value === undefined) return undefined;
  const destination = new URL(value, origin);
  if (destination.origin !== origin || (destination.protocol !== "https:" && destination.protocol !== "http:")) {
    throw new Error("The page to open after sign-in must be on the same site as the callback.");
  }
  return destination.href;
}

function validateCallbackAddress(callback: URL, redirect: URL): void {
  if (callback.origin !== redirect.origin || callback.pathname !== redirect.pathname) {
    throw new Error(`Sign-in returned to ${callback.origin}${callback.pathname}. Expected ${redirect.origin}${redirect.pathname}.`);
  }
  for (const key of new Set(redirect.searchParams.keys())) {
    const expected = redirect.searchParams.getAll(key);
    const received = callback.searchParams.getAll(key);
    if (expected.length !== received.length || expected.some((value, index) => value !== received[index])) {
      throw new Error("The sign-in response does not match the configured callback query.");
    }
  }
}

export async function storedAccessToken(input: BrowserSessionScope & { store: BrowserStore; signal?: AbortSignal }): Promise<string | undefined> {
  const keys = browserStorageKeys(input);
  const accessToken = input.store.getItem(keys.accessToken);
  const expiresAt = Number(input.store.getItem(keys.expiresAt));
  if (accessToken && Number.isFinite(expiresAt) && expiresAt - Date.now() > refreshWindowMs) return accessToken;
  const refreshToken = input.store.getItem(keys.refreshToken);
  if (!refreshToken) return undefined;
  const refreshKey = `${scopeNamespace(input)}\n${refreshToken}`;
  let refreshing = pendingRefreshes.get(refreshKey);
  if (!refreshing) {
    refreshing = refreshAccessToken({ relayUrl: input.relayUrl, clientId: input.clientId, refreshToken, signal: input.signal })
      .then((tokens) => {
        writeBrowserTokens(input.store, keys, tokens);
        return tokens;
      })
      .finally(() => pendingRefreshes.delete(refreshKey));
    pendingRefreshes.set(refreshKey, refreshing);
  }
  try {
    return (await refreshing).accessToken;
  } catch (error) {
    if (!(error instanceof RefreshTokenRejectedError)) throw error;
    clearBrowserSignIn(input.store, input);
    return undefined;
  }
}

export function storedRefreshToken(store: BrowserStore, scope: BrowserSessionScope): string | undefined {
  return store.getItem(browserStorageKeys(scope).refreshToken) ?? undefined;
}

function writeBrowserTokens(store: BrowserStore, keys: BrowserStorageKeys, tokens: Tokens): void {
  store.setItem(keys.accessToken, tokens.accessToken);
  store.setItem(keys.expiresAt, String(tokens.expiresAt));
  if (tokens.refreshToken) store.setItem(keys.refreshToken, tokens.refreshToken);
}

export function clearBrowserSignIn(store: BrowserStore, scope: BrowserSessionScope): void {
  const keys = browserStorageKeys(scope);
  store.removeItem(keys.signIn);
  store.removeItem(keys.accessToken);
  store.removeItem(keys.refreshToken);
  store.removeItem(keys.expiresAt);
}
