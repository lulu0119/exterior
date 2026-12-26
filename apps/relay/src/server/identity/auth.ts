import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import { oauthDeviceAuthorization, oauthProvider, type ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import { oauthProviderResourceClient } from "@better-auth/oauth-provider/resource-client";
import { clientScope, deviceScope } from "@exterioragentprotocol/sdk";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { createDpopReplayStore } from "better-auth/oauth2";
import { bearer, jwt } from "better-auth/plugins";
import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { exampleClient, exteriorDeviceClient } from "../constants.js";
import { openDeviceSignIns } from "./device-sign-ins.js";

export type ExteriorAuthConfig = {
  database: Database.Database;
  secret: string;
  publicUrl: string;
  githubClientId: string;
  githubClientSecret: string;
  fetchClientMetadataResource?: ClientMetadataResourceFetch;
};

export async function openExteriorAuth(config: ExteriorAuthConfig) {
  const built = buildExteriorAuth(config);
  await migrateAuth(built.options);
  const deviceSignIns = await openDeviceSignIns(config.database);
  const auth = betterAuth(built.options);
  const context = await auth.$context;
  const replayStore = createDpopReplayStore(context);
  const resourceClient = oauthProviderResourceClient(auth).getActions();
  return {
    ...built,
    database: config.database,
    auth,
    deviceSignIns,
    replayStore,
    resourceClient,
  };
}

function buildExteriorAuth(config: ExteriorAuthConfig) {
  const publicUrl = new URL(config.publicUrl).origin;
  const options = {
    appName: "Exterior",
    baseURL: publicUrl,
    secret: config.secret,
    database: config.database,
    socialProviders: {
      github: {
        clientId: config.githubClientId,
        clientSecret: config.githubClientSecret,
      },
    },
    disabledPaths: ["/token"],
    plugins: [
      bearer(),
      jwt(),
      oauthProvider({
        loginPage: "/sign-in",
        consentPage: "/consent",
        scopes: ["openid", "profile", "email", "offline_access", clientScope, deviceScope],
        resources: [{ identifier: publicUrl, name: "Exterior", allowedScopes: [clientScope, deviceScope, "offline_access", "openid", "profile", "email"] }],
        clientRegistrationDefaultScopes: [clientScope, "offline_access"],
        clientRegistrationAllowedScopes: [deviceScope],
        clientRegistrationDefaultResources: [publicUrl],
        storeTokens: { hash: hashToken },
        storeClientSecret: { hash: hashToken },
      }),
      oauthDeviceAuthorization({
        verificationUri: "/device",
      }),
      cimd({
        fetchClientMetadataResource: withExteriorDocuments(config.fetchClientMetadataResource ?? fetchClientMetadataResource),
        maxCacheEntries: 500,
        metadataFetchPolicy: {
          minimumFetchInterval: 1,
          maximumConcurrentFetches: 16,
          maximumConcurrentFetchesPerOrigin: 4,
          maximumFetchesPerMinute: 120,
          maximumFetchesPerOriginPerMinute: 30,
        },
      }),
    ],
  };
  return {
    options,
    publicUrl,
    resource: publicUrl,
    issuer: `${publicUrl}/api/auth`,
    jwksUrl: `${publicUrl}/api/auth/jwks`,
    resourceMetadataUrl: `${publicUrl}/.well-known/oauth-protected-resource`,
  };
}

const exteriorDocuments = new Map<string, object>([exteriorDeviceClient, exampleClient].map((document) => [document.client_id, document]));

function withExteriorDocuments(fetch: ClientMetadataResourceFetch): ClientMetadataResourceFetch {
  return (input, init) => {
    const known = exteriorDocuments.get(input instanceof Request ? input.url : String(input));
    if (!known) return fetch(input, init);
    return new Response(JSON.stringify(known), { headers: { "content-type": "application/json" } });
  };
}

async function migrateAuth(options: Parameters<typeof getMigrations>[0]): Promise<void> {
  const plan = await getMigrations(options);
  await plan.runMigrations();
}

export type ExteriorAuth = Awaited<ReturnType<typeof openExteriorAuth>>;

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}
