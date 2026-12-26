import { useCallback, useEffect, useRef, useState } from "react";
import type { Device } from "../index.js";
import { revokeRefreshToken } from "../oauth.js";
import {
  beginBrowserSignIn, clearBrowserSignIn, finishBrowserSignIn, isBrowserSignInResponse, listDevices, openConnection,
  RelayError, storedAccessToken, storedRefreshToken, type BrowserClientConfig, type OpenedAgent,
} from "./oauth.js";

export type Account = { phase: "checking" } | { phase: "signed-out" } | { phase: "signed-in" };

export type AccountConfig = BrowserClientConfig & { returnTo?: string };

export type AccountSession = {
  account: Account;
  busy: boolean;
  error: string;
  signIn: () => void;
  signOut: () => void;
  accessToken: (signal?: AbortSignal) => Promise<string>;
  listDevices: (signal?: AbortSignal) => Promise<Device[]>;
  openConnection: (input: { deviceId: string; agentName: string }, signal?: AbortSignal) => Promise<OpenedAgent>;
};

export function useAccount({ relayUrl, clientId, redirectUri, returnTo }: AccountConfig): AccountSession {
  const [account, setAccount] = useState<Account>({ phase: "checking" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const redemption = useRef<Promise<string> | undefined>(undefined);

  useEffect(() => {
    const store = window.sessionStorage;
    const scope = { relayUrl, clientId };
    const current = new URL(window.location.href);
    if (isBrowserSignInResponse(current, store, scope)) {
      const callbackUrl = current.href;
      for (const parameter of ["code", "state", "iss", "error", "error_description", "error_uri"]) {
        current.searchParams.delete(parameter);
      }
      window.history.replaceState(window.history.state, "", current);
      redemption.current = finishBrowserSignIn({ relayUrl, redirectUri, callbackUrl, store, clientId })
        .then(({ accessToken, returnTo: destination }) => {
          if (destination && destination !== window.location.href) window.location.replace(destination);
          return accessToken;
        })
        .finally(() => { redemption.current = undefined; });
    }
    const token = redemption.current ?? storedAccessToken({ relayUrl, store, clientId });
    let cancelled = false;
    void token
      .then((value) => { if (!cancelled) setAccount(value ? { phase: "signed-in" } : { phase: "signed-out" }); })
      .catch((caught: unknown) => {
        if (cancelled) return;
        setAccount({ phase: "signed-out" });
        setError(caught instanceof Error ? caught.message : "Sign in again.");
      });
    return () => { cancelled = true; };
  }, [relayUrl, clientId, redirectUri]);

  const signIn = useCallback(() => {
    setBusy(true);
    setError("");
    void beginBrowserSignIn({ relayUrl, redirectUri, store: window.sessionStorage, clientId, returnTo: returnTo ?? window.location.href })
      .then((url) => window.location.assign(url))
      .catch((caught: unknown) => {
        setError(caught instanceof Error ? caught.message : "The relay did not answer.");
        setBusy(false);
      });
  }, [relayUrl, redirectUri, clientId, returnTo]);

  const signOut = useCallback(() => {
    const scope = { relayUrl, clientId };
    const refreshToken = storedRefreshToken(window.sessionStorage, scope);
    if (refreshToken) void revokeRefreshToken({ relayUrl, clientId, refreshToken }).catch(() => undefined);
    clearBrowserSignIn(window.sessionStorage, scope);
    setAccount({ phase: "signed-out" });
    setError("");
  }, [relayUrl, clientId]);

  const accessToken = useCallback(async (signal?: AbortSignal) => {
    const current = await storedAccessToken({ relayUrl, store: window.sessionStorage, clientId, signal });
    if (current) return current;
    setAccount({ phase: "signed-out" });
    throw new Error("Sign in again.");
  }, [relayUrl, clientId]);

  const handleUnauthorized = useCallback((caught: unknown): never => {
    if (caught instanceof RelayError && caught.code === "unauthorized") {
      clearBrowserSignIn(window.sessionStorage, { relayUrl, clientId });
      setAccount({ phase: "signed-out" });
    }
    throw caught;
  }, [relayUrl, clientId]);

  const accountDevices = useCallback(
    async (signal?: AbortSignal) => listDevices(relayUrl, await accessToken(signal), signal).catch(handleUnauthorized),
    [relayUrl, accessToken, handleUnauthorized],
  );

  const accountConnection = useCallback(
    async (input: { deviceId: string; agentName: string }, signal?: AbortSignal) =>
      openConnection(relayUrl, await accessToken(signal), input, signal).catch(handleUnauthorized),
    [relayUrl, accessToken, handleUnauthorized],
  );

  return { account, busy, error, signIn, signOut, accessToken, listDevices: accountDevices, openConnection: accountConnection };
}
