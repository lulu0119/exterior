import * as oauth from "oauth4webapi";
import type { DeviceKey } from "./dpop.js";
import { isRecord } from "./index.js";

export type Tokens = {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
};

export class RefreshTokenRejectedError extends Error {
  constructor() {
    super("Sign in again.");
    this.name = "RefreshTokenRejectedError";
  }
}

export async function refreshAccessToken(input: {
  relayUrl: string;
  clientId: string;
  refreshToken: string;
  deviceKey?: DeviceKey;
  signal?: AbortSignal;
}): Promise<Tokens> {
  const server = await discover(input.relayUrl, input.signal);
  const client = publicClient(input.clientId);
  const dpop = input.deviceKey ? oauth.DPoP(client, input.deviceKey) : undefined;
  const maxAttempts = dpop ? 2 : 1;

  for (let attempt = 0; ; attempt += 1) {
    try {
      const response = await oauth.refreshTokenGrantRequest(server, client, oauth.None(), input.refreshToken, {
        ...requestOptions(input.relayUrl, originOf(input.relayUrl)),
        ...(dpop ? { DPoP: dpop } : {}),
        signal: input.signal,
      });
      return toTokens(await oauth.processRefreshTokenResponse(server, client, response), input.refreshToken);
    } catch (error) {
      if (dpop && oauth.isDPoPNonceError(error) && attempt + 1 < maxAttempts) continue;
      if (
        error instanceof oauth.ResponseBodyError &&
        ["invalid_grant", "invalid_client", "unauthorized_client", "access_denied"].includes(error.error)
      ) {
        throw new RefreshTokenRejectedError();
      }
      throw new Error(oauthMessage(error, "Sign in again."), { cause: error });
    }
  }
}

export async function revokeRefreshToken(input: {
  relayUrl: string;
  clientId: string;
  refreshToken: string;
  signal?: AbortSignal;
}): Promise<void> {
  const server = await discover(input.relayUrl, input.signal);
  const response = await oauth.revocationRequest(server, publicClient(input.clientId), oauth.None(), input.refreshToken, {
    ...httpOptions(input.relayUrl),
    additionalParameters: { token_type_hint: "refresh_token" },
    signal: input.signal,
  });
  await oauth.processRevocationResponse(response).catch((error: unknown) => {
    throw new Error(oauthMessage(error, "The relay did not revoke the sign-in."), { cause: error });
  });
}

export async function discover(relayUrl: string, signal?: AbortSignal): Promise<oauth.AuthorizationServer> {
  const origin = originOf(relayUrl);
  const unreachable = (cause?: unknown) => new Error(`The relay did not answer at ${origin}.`, cause === undefined ? undefined : { cause });
  let issuer: URL;
  try {
    const resource = await oauth.processResourceDiscoveryResponse(
      new URL(origin),
      await oauth.resourceDiscoveryRequest(new URL(origin), { ...httpOptions(relayUrl), signal }),
    );
    const named = resource.authorization_servers?.[0];
    if (!named) throw unreachable();
    issuer = new URL(named);
  } catch (error) {
    throw unreachable(error);
  }
  let lastError: unknown;
  for (const algorithm of ["oauth2", "oidc"] as const) {
    try {
      const response = await oauth.discoveryRequest(issuer, { ...httpOptions(relayUrl), algorithm, signal });
      return await oauth.processDiscoveryResponse(issuer, response);
    } catch (error) {
      lastError = error;
      if (signal?.aborted) break;
    }
  }
  throw unreachable(lastError);
}

export function publicClient(clientId: string): oauth.Client {
  return { client_id: clientId, token_endpoint_auth_method: "none" };
}

export function requestOptions(relayUrl: string, resource: string): oauth.TokenEndpointRequestOptions {
  return { ...httpOptions(relayUrl), additionalParameters: { resource } };
}

const omitCredentialsFetch: typeof fetch = (url, init) => fetch(url, { ...init, credentials: "omit" });

export function httpOptions(relayUrl: string): {
  [oauth.customFetch]: typeof fetch;
  [oauth.allowInsecureRequests]?: true;
} {
  return {
    [oauth.customFetch]: omitCredentialsFetch,
    ...(new URL(originOf(relayUrl)).protocol === "http:" ? { [oauth.allowInsecureRequests]: true } : {}),
  };
}

export function toTokens(tokens: oauth.TokenEndpointResponse, previousRefresh?: string): Tokens {
  return {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token ?? previousRefresh,
    expiresAt: Date.now() + (tokens.expires_in ?? 3600) * 1000,
  };
}

export function originOf(relayUrl: string): string {
  return new URL(relayUrl).origin;
}

export function oauthMessage(error: unknown, fallback: string): string {
  if (error instanceof oauth.ResponseBodyError && error.error_description) return error.error_description;
  if (error instanceof oauth.AuthorizationResponseError && error.error_description) return error.error_description;
  return fallback;
}

export { isRecord };
