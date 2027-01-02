import { z } from "zod";
import type { BrowserMode, SiteAccessMode } from "@/browser/protocol";
import { ProjectConfigListSchema } from "@/projects/model";
import {
  BrowserPermissionPolicySchema,
  LocalPermissionPolicySchema,
  SiteProfileListSchema,
  SiteProfileSchema,
  type SiteProfile,
} from "@/sites/types";

export const BrowserModeSchema = z.enum(["standard", "enhanced"]);
export const SiteAccessModeSchema = z.enum(["active-tab", "allowed-sites", "all-sites"]);

export const DEFAULT_RELAY_URL = "https://relay.apps.superpowerlulu.win";
export const SETTINGS_STORAGE_KEY = "exterior.extension.settings.v1";

export const ExtensionSettingsSchema = z.object({
  relayUrl: z.string().url().default(DEFAULT_RELAY_URL),
  clientId: z.string().default(""),
  projects: ProjectConfigListSchema.default([]),
  activeProjectId: z.string().default(""),
  siteProfiles: SiteProfileListSchema.default([]),
  localPolicy: LocalPermissionPolicySchema.default("approval"),
  browserPolicy: BrowserPermissionPolicySchema.default("approval"),
  browserMode: BrowserModeSchema.default("standard"),
  siteAccessMode: SiteAccessModeSchema.default("allowed-sites"),
  approveReads: z.boolean().default(false),
  lastDeviceId: z.string().default(""),
  lastAgentName: z.string().default(""),
});

export type ExtensionSettings = z.infer<typeof ExtensionSettingsSchema>;
export type { BrowserMode, SiteAccessMode };

export function defaultExtensionSettings(): ExtensionSettings {
  return {
    relayUrl: DEFAULT_RELAY_URL,
    clientId: "",
    projects: [],
    activeProjectId: "",
    siteProfiles: [],
    localPolicy: "approval",
    browserPolicy: "approval",
    browserMode: "standard",
    siteAccessMode: "allowed-sites",
    approveReads: false,
    lastDeviceId: "",
    lastAgentName: "",
  };
}

function hasChromeStorage(): boolean {
  return typeof chrome !== "undefined" && typeof chrome.storage?.local?.get === "function";
}

export async function loadExtensionSettings(): Promise<ExtensionSettings> {
  const defaults = defaultExtensionSettings();
  let raw: unknown;

  if (hasChromeStorage()) {
    const result = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
    raw = result[SETTINGS_STORAGE_KEY];
  } else if (typeof localStorage !== "undefined") {
    const stored = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (stored) {
      try {
        raw = JSON.parse(stored);
      } catch {
        raw = undefined;
      }
    }
  }

  if (!raw || typeof raw !== "object") {
    return defaults;
  }

  const parsed = ExtensionSettingsSchema.safeParse(raw);
  if (!parsed.success) {
    return defaults;
  }

  return parsed.data;
}

export async function saveExtensionSettings(settings: ExtensionSettings): Promise<void> {
  const normalized = ExtensionSettingsSchema.parse(settings);
  if (hasChromeStorage()) {
    await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: normalized });
    return;
  }
  if (typeof localStorage !== "undefined") {
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(normalized));
  }
}

export function normalizeRelayUrl(raw: string): string {
  const parsed = new URL(raw.trim());
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Relay URL must use https:// or http://.");
  }
  return parsed.origin;
}

export function exportSiteProfilesJson(profiles: readonly SiteProfile[]): string {
  return JSON.stringify(profiles, null, 2);
}

function normalizeImportCandidate(item: unknown): unknown {
  if (!item || typeof item !== "object" || Array.isArray(item)) return item;
  const record = item as Record<string, unknown>;
  const id =
    typeof record.id === "string" && record.id.trim()
      ? record.id.trim()
      : `site-${crypto.randomUUID().slice(0, 8)}`;
  return { ...record, id };
}

export function importSiteProfilesJson(raw: string): SiteProfile[] {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    throw new Error("Could not read JSON. Select a valid .json file exported from Exterior.");
  }

  let items: unknown[];
  if (Array.isArray(parsedJson)) {
    items = parsedJson;
  } else if (
    parsedJson &&
    typeof parsedJson === "object" &&
    "siteProfiles" in parsedJson &&
    Array.isArray((parsedJson as { siteProfiles: unknown }).siteProfiles)
  ) {
    items = (parsedJson as { siteProfiles: unknown[] }).siteProfiles;
  } else if (parsedJson && typeof parsedJson === "object") {
    items = [parsedJson];
  } else {
    throw new Error("Expected a site object or a list of site objects.");
  }

  if (items.length === 0) {
    throw new Error("This file contains no site configurations.");
  }

  const parsed = SiteProfileListSchema.safeParse(items.map(normalizeImportCandidate));
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    const field = firstIssue?.path.length ? firstIssue.path.join(".") : "configuration";
    throw new Error(`Invalid site file (${field}): ${firstIssue?.message ?? "unexpected format"}.`);
  }

  return parsed.data;
}

function patternSignature(patterns: readonly string[]): string {
  return patterns
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
    .sort()
    .join("|");
}

export type SiteMergePreview = {
  merged: SiteProfile[];
  added: SiteProfile[];
  updated: SiteProfile[];
  entries: { site: SiteProfile; action: "add" | "update" }[];
};

export function mergeSiteProfiles(
  existing: readonly SiteProfile[],
  incoming: readonly SiteProfile[],
): SiteMergePreview {
  const merged = [...existing];
  const added: SiteProfile[] = [];
  const updated: SiteProfile[] = [];
  const entries: { site: SiteProfile; action: "add" | "update" }[] = [];

  for (const candidate of incoming) {
    const candidateSig = patternSignature(candidate.urlPatterns);
    const matchIndex = merged.findIndex(
      (item) =>
        item.id === candidate.id ||
        (candidateSig !== "" && patternSignature(item.urlPatterns) === candidateSig),
    );
    if (matchIndex >= 0) {
      const preservedId = merged[matchIndex]!.id;
      const next = { ...candidate, id: preservedId };
      merged[matchIndex] = next;
      updated.push(next);
      entries.push({ site: next, action: "update" });
    } else {
      merged.push(candidate);
      added.push(candidate);
      entries.push({ site: candidate, action: "add" });
    }
  }

  return { merged, added, updated, entries };
}

export function exportSingleSiteProfileJson(profile: SiteProfile): string {
  return JSON.stringify(SiteProfileSchema.parse(profile), null, 2);
}
