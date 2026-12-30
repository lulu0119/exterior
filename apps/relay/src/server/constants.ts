export const defaultRelayUrl = "https://relay.apps.superpowerlulu.win";

export const clientRegistryPath = "/api/clients/register";
export const appSetupPath = "/apps/register";
export const appSetupResultPath = "/api/clients/setup";
export const grantsPath = "/api/grants";

export const acpRegistryUrl = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";

export function registryIconUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

export const exteriorDeviceClient = {
  client_id: "https://lulu0119.github.io/exterior/device-client.json",
  client_name: "Exterior",
  client_uri: "https://lulu0119.github.io/exterior/",
  grant_types: ["urn:ietf:params:oauth:grant-type:device_code", "refresh_token"],
  response_types: [],
  token_endpoint_auth_method: "none",
  dpop_bound_access_tokens: true,
} as const;

export const exampleClient = {
  client_id: "https://lulu0119.github.io/exterior/oauth-client.json",
  client_name: "Example",
  client_uri: "https://lulu0119.github.io/exterior/",
  logo_uri: "https://lulu0119.github.io/exterior/oauth-client-logo.png",
  redirect_uris: ["https://lulu0119.github.io/exterior/", "http://127.0.0.1:47100/", "http://localhost:5173/"],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
} as const;
