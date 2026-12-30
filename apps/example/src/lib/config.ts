export const defaultRelayUrl = "https://relay.apps.superpowerlulu.win";

export const exampleClientId = "https://lulu0119.github.io/exterior/oauth-client.json";

export function exteriorRelayUrl(): string {
  const configured = import.meta.env.VITE_EXTERIOR_URL;
  if (!configured) return defaultRelayUrl;
  try {
    return new URL(configured).origin;
  } catch {
    return defaultRelayUrl;
  }
}
