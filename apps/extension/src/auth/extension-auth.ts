import {
  beginBrowserSignIn,
  clearBrowserSignIn,
  finishBrowserSignIn,
  listDevices,
  openConnection,
  RelayError,
  revokeRefreshToken,
  storedAccessToken,
  storedRefreshToken,
  type BrowserStore,
  type Device,
} from "@exterioragentprotocol/sdk/client";
import { normalizeRelayUrl } from "@/settings/storage";

export const DEFAULT_APP_CLIENT_NAME = "Browser Sidepanel";

export function extensionRedirectUri(): string {
  if (typeof chrome !== "undefined" && typeof chrome.identity?.getRedirectURL === "function") {
    return chrome.identity.getRedirectURL("callback");
  }
  if (typeof window !== "undefined") {
    return new URL("/callback", window.location.origin).href;
  }
  return "https://localhost.invalid/callback";
}

function getTokenStore(): BrowserStore {
  return window.localStorage;
}

export function formatAuthError(error: unknown, fallback = "Sign-in failed."): string {
  if (error instanceof RelayError) {
    if (error.code === "unauthorized") {
      return "Your Exterior session expired or was revoked. Sign in again to continue.";
    }
    return error.message;
  }
  if (error instanceof Error) {
    const cause = "cause" in error ? error.cause : undefined;
    if (error.message === "Sign in again." && cause && typeof cause === "object") {
      const oauthCode = "error" in cause && typeof cause.error === "string" ? cause.error : undefined;
      const oauthDesc =
        "error_description" in cause && typeof cause.error_description === "string"
          ? cause.error_description
          : undefined;
      const causeMsg = cause instanceof Error ? cause.message : undefined;
      if (oauthCode && oauthDesc) return `${oauthDesc} (${oauthCode}).`;
      if (oauthCode) return `Relay rejected sign-in (${oauthCode}).`;
      if (causeMsg && causeMsg !== error.message) return causeMsg;
    }
    if (error.message) return error.message;
  }
  return fallback;
}

export function isUnauthorizedRelayError(error: unknown): boolean {
  return error instanceof RelayError && error.code === "unauthorized";
}

export function clearLocalExteriorSession(config: { relayUrl: string; clientId: string }): void {
  if (!config.clientId.trim()) return;
  clearBrowserSignIn(getTokenStore(), {
    relayUrl: normalizeRelayUrl(config.relayUrl),
    clientId: config.clientId.trim(),
  });
}

export async function signInWithExterior(config: {
  relayUrl: string;
  clientId: string;
}): Promise<string> {
  if (!config.clientId.trim()) {
    throw new Error("Register this extension with your relay first.");
  }
  const relayUrl = normalizeRelayUrl(config.relayUrl);
  const redirectUri = extensionRedirectUri();
  const store = getTokenStore();

  try {
    const authUrl = await beginBrowserSignIn({
      relayUrl,
      clientId: config.clientId.trim(),
      redirectUri,
      store,
    });

    if (typeof chrome === "undefined" || typeof chrome.identity?.launchWebAuthFlow !== "function") {
      throw new Error("Browser sign-in is only available inside the installed extension.");
    }

    const callbackUrl = await chrome.identity.launchWebAuthFlow({
      url: authUrl,
      interactive: true,
    });

    if (!callbackUrl) {
      throw new Error("Sign-in was cancelled before completing.");
    }

    const result = await finishBrowserSignIn({
      relayUrl,
      clientId: config.clientId.trim(),
      redirectUri,
      callbackUrl,
      store,
    });

    return result.accessToken;
  } catch (error) {
    throw new Error(formatAuthError(error, "Sign-in did not complete."), { cause: error });
  }
}

export async function getValidExteriorToken(
  config: { relayUrl: string; clientId: string },
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (!config.clientId.trim()) return undefined;
  return storedAccessToken({
    relayUrl: normalizeRelayUrl(config.relayUrl),
    clientId: config.clientId.trim(),
    store: getTokenStore(),
    signal,
  });
}

export async function signOutExterior(config: { relayUrl: string; clientId: string }): Promise<void> {
  if (!config.clientId.trim()) return;
  const scope = {
    relayUrl: normalizeRelayUrl(config.relayUrl),
    clientId: config.clientId.trim(),
  };
  const store = getTokenStore();
  const refreshToken = storedRefreshToken(store, scope);
  clearBrowserSignIn(store, scope);
  if (refreshToken) {
    await revokeRefreshToken({ ...scope, refreshToken }).catch(() => undefined);
  }
}

export async function fetchExteriorDevices(
  config: { relayUrl: string; clientId: string },
  signal?: AbortSignal,
): Promise<Device[]> {
  const token = await getValidExteriorToken(config, signal);
  if (!token) throw new RelayError("unauthorized", 401, "Sign in again.");
  return listDevices(normalizeRelayUrl(config.relayUrl), token, signal);
}

export async function openExteriorAgent(
  config: { relayUrl: string; clientId: string },
  input: { deviceId: string; agentName: string },
  signal?: AbortSignal,
): Promise<{ url: string; accessToken: string }> {
  const token = await getValidExteriorToken(config, signal);
  if (!token) throw new RelayError("unauthorized", 401, "Sign in again.");
  const opened = await openConnection(normalizeRelayUrl(config.relayUrl), token, input, signal);
  return { url: opened.url, accessToken: token };
}

function randomSetupId(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function registerExtensionWithRelay(
  rawRelayUrl: string,
  options?: { clientName?: string; signal?: AbortSignal },
): Promise<{ relayUrl: string; clientId: string; redirectUri: string }> {
  const relayUrl = normalizeRelayUrl(rawRelayUrl);
  const redirectUri = extensionRedirectUri();
  const clientName = options?.clientName?.trim() || DEFAULT_APP_CLIENT_NAME;
  const setupId = randomSetupId();

  const registerUrl = new URL("/apps/register", relayUrl);
  registerUrl.searchParams.set("setup_id", setupId);
  registerUrl.searchParams.set("client_name", clientName);
  registerUrl.searchParams.set("redirect_uri", redirectUri);

  if (typeof chrome !== "undefined" && typeof chrome.tabs?.create === "function") {
    await chrome.tabs.create({ url: registerUrl.href });
  } else {
    window.open(registerUrl.href, "_blank", "noopener,noreferrer");
  }

  const pollUrl = new URL(`/api/clients/setup/${encodeURIComponent(setupId)}`, relayUrl).href;
  const deadline = Date.now() + 5 * 60_000;

  while (Date.now() < deadline) {
    if (options?.signal?.aborted) {
      throw new DOMException("Registration cancelled.", "AbortError");
    }

    const response = await fetch(pollUrl, {
      credentials: "omit",
      signal: options?.signal,
    });

    if (response.status === 202) {
      await delay(2000, options?.signal);
      continue;
    }

    const payload = (await response.json().catch(() => undefined)) as
      | {
          status?: string;
          config?: { relayUrl?: string; clientId?: string; redirectUri?: string };
          message?: string;
        }
      | undefined;

    if (response.ok && payload?.status === "registered" && payload.config?.clientId) {
      return {
        relayUrl: payload.config.relayUrl ?? relayUrl,
        clientId: payload.config.clientId,
        redirectUri: payload.config.redirectUri ?? redirectUri,
      };
    }

    if (payload?.status === "denied") {
      throw new Error("App registration was cancelled on the relay.");
    }
    if (payload?.status === "failed") {
      throw new Error(payload.message ?? "App registration failed on the relay.");
    }
    throw new Error(`Unexpected relay response (${response.status}) during app registration.`);
  }

  throw new Error("Timed out waiting for app registration approval on the relay.");
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted.", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
