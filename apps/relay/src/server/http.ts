import type { ErrorBody, ErrorCode } from "@exterioragentprotocol/sdk";
import { createMiddleware } from "hono/factory";

export type RelayEnv = { Variables: { userId: string; clientId: string; deviceId: string | undefined; signedIn: boolean } };

export function errorBody(code: ErrorCode, message: string): ErrorBody {
  return { code, message };
}

export function publicRequest(request: Request, publicUrl: string): Request {
  const url = new URL(request.url);
  const canonical = new URL(publicUrl);
  if (url.origin === canonical.origin) return request;
  url.protocol = canonical.protocol;
  url.hostname = canonical.hostname;
  url.port = canonical.port;
  return new Request(url, request);
}

export type Access = { userId: string; clientId: string; scopes: readonly string[]; deviceId?: string };
export type ReadAccess = (request: Request) => Promise<Access | undefined>;

export function accessAccount(input: { readAccess: ReadAccess; resourceMetadataUrl: string }, scope: string) {
  return createMiddleware<RelayEnv>(async (c, next) => {
    const access = await input.readAccess(c.req.raw);
    if (!access) {
      c.header("WWW-Authenticate", `Bearer resource_metadata="${input.resourceMetadataUrl}"`);
      return c.json(errorBody("unauthorized", "Sign in again."), 401);
    }
    if (!access.scopes.includes(scope)) {
      c.header("WWW-Authenticate", `Bearer error="insufficient_scope", scope="${scope}", resource_metadata="${input.resourceMetadataUrl}"`);
      return c.json(errorBody("insufficient_scope", "This token cannot use this address."), 403);
    }
    c.set("userId", access.userId);
    c.set("clientId", access.clientId);
    c.set("deviceId", access.deviceId);
    await next();
  });
}
