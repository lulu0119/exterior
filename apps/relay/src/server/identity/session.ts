import { getConfirmationJkt, requestToResourceInput } from "better-auth/oauth2";
import type { Access } from "../http.js";
import type { ExteriorAuth } from "./auth.js";

export type Account = { userId: string; userName: string; userImage?: string };

export async function readAccount(request: Request, exterior: ExteriorAuth): Promise<Account | undefined> {
  const session = await exterior.auth.api.getSession({ headers: request.headers });
  if (!session) return undefined;
  return { userId: session.session.userId, userName: session.user.name ?? "", userImage: session.user.image ?? undefined };
}

export async function readAccess(request: Request, exterior: ExteriorAuth): Promise<Access | undefined> {
  if (!request.headers.get("authorization")) return undefined;
  try {
    const url = new URL(request.url);
    const payload = await exterior.resourceClient.verifyAccessTokenRequest(
      { ...requestToResourceInput(request), url: new URL(url.pathname, exterior.publicUrl).href },
      {
        verifyOptions: { issuer: exterior.issuer, audience: exterior.resource },
        dpop: { replayStore: exterior.replayStore },
      },
    );
    if (typeof payload.sub !== "string" || typeof payload.azp !== "string") return undefined;
    const scopes = typeof payload.scope === "string" ? payload.scope.split(" ").filter((scope) => scope.length > 0) : [];
    return { userId: payload.sub, clientId: payload.azp, scopes, deviceId: getConfirmationJkt(payload.cnf) };
  } catch {
    return undefined;
  }
}
