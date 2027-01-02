import type { SiteAccessMode } from "./protocol";

export const ALL_HTTP_ORIGINS = ["http://*/*", "https://*/*"] as const;
const OBSERVER_SCRIPT_ID = "exterior-page-observer";
const BRIDGE_SCRIPT_ID = "exterior-content-bridge";

export type GrantedSiteAccess = {
  allSites: boolean;
  origins: string[];
};

export function toOriginPattern(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return `${parsed.origin}/*`;
  } catch {
    return null;
  }
}

export function isAllSitesPattern(pattern: string): boolean {
  const normalized = pattern.trim().toLowerCase();
  return (
    normalized === "<all_urls>" ||
    normalized === "*://*/*" ||
    normalized === "http://*/*" ||
    normalized === "https://*/*"
  );
}

export function originPatternLabel(pattern: string): string {
  try {
    const normalized = pattern.replace(/\/\*$/, "");
    return new URL(normalized).host;
  } catch {
    return pattern;
  }
}

function hasChromePermissions(): boolean {
  return (
    typeof chrome !== "undefined" &&
    typeof chrome.permissions?.getAll === "function" &&
    typeof chrome.permissions?.contains === "function"
  );
}

export async function getGrantedSiteAccess(): Promise<GrantedSiteAccess> {
  if (!hasChromePermissions()) {
    return { allSites: false, origins: [] };
  }
  const perms = await chrome.permissions.getAll();
  const rawOrigins = perms.origins ?? [];
  const hasHttp = rawOrigins.includes("http://*/*") || rawOrigins.includes("<all_urls>");
  const hasHttps = rawOrigins.includes("https://*/*") || rawOrigins.includes("<all_urls>");
  const allSites = hasHttp && hasHttps;
  const specificOrigins = rawOrigins
    .filter((origin) => !isAllSitesPattern(origin))
    .sort((a, b) => a.localeCompare(b));
  return { allSites, origins: specificOrigins };
}

export async function hasOriginPermission(url: string): Promise<boolean> {
  const pattern = toOriginPattern(url);
  if (!pattern) return false;
  if (!hasChromePermissions()) return true;
  return chrome.permissions.contains({ origins: [pattern] });
}

export async function requestSiteOrigin(url: string): Promise<boolean> {
  const pattern = toOriginPattern(url);
  if (!pattern) return false;
  if (typeof chrome === "undefined" || typeof chrome.permissions?.request !== "function") {
    return false;
  }
  return chrome.permissions.request({ origins: [pattern] });
}

export async function requestAllSitesAccess(): Promise<boolean> {
  if (typeof chrome === "undefined" || typeof chrome.permissions?.request !== "function") {
    return false;
  }
  return chrome.permissions.request({ origins: [...ALL_HTTP_ORIGINS] });
}

export async function revokeSiteOrigin(originPattern: string): Promise<boolean> {
  if (typeof chrome === "undefined" || typeof chrome.permissions?.remove !== "function") {
    return false;
  }
  return chrome.permissions.remove({ origins: [originPattern] });
}

export async function revokeAllSitesAccess(): Promise<boolean> {
  if (typeof chrome === "undefined" || typeof chrome.permissions?.remove !== "function") {
    return false;
  }
  const perms = await chrome.permissions.getAll();
  const wildcards = (perms.origins ?? []).filter(isAllSitesPattern);
  if (wildcards.length === 0) return true;
  return chrome.permissions.remove({ origins: wildcards });
}

export async function syncDynamicContentScripts(mode: SiteAccessMode): Promise<void> {
  if (
    typeof chrome === "undefined" ||
    typeof chrome.scripting?.registerContentScripts !== "function" ||
    typeof chrome.scripting?.unregisterContentScripts !== "function"
  ) {
    return;
  }

  await chrome.scripting
    .unregisterContentScripts({ ids: [OBSERVER_SCRIPT_ID, BRIDGE_SCRIPT_ID] })
    .catch(() => undefined);

  if (mode === "active-tab") {
    return;
  }

  const granted = await getGrantedSiteAccess();
  const matches = granted.allSites ? [...ALL_HTTP_ORIGINS] : granted.origins;

  if (matches.length === 0) {
    return;
  }

  await chrome.scripting.registerContentScripts([
    {
      id: OBSERVER_SCRIPT_ID,
      matches,
      js: ["page-observer.js"],
      runAt: "document_start",
      allFrames: true,
      world: "MAIN",
    },
    {
      id: BRIDGE_SCRIPT_ID,
      matches,
      js: ["content-bridge.js"],
      runAt: "document_idle",
      allFrames: true,
    },
  ]);
}
