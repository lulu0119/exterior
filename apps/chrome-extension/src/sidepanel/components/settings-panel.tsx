import { Badge } from "@exterior/ui/badge";
import { Button } from "@exterior/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@exterior/ui/collapsible";
import { CopyButton } from "@exterior/ui/copy-button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@exterior/ui/dialog";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
  FieldLegend,
  FieldSet,
  FieldTitle,
} from "@exterior/ui/field";
import { Input } from "@exterior/ui/input";
import { Item, ItemActions, ItemContent, ItemGroup, ItemTitle } from "@exterior/ui/item";
import { Label } from "@exterior/ui/label";
import { RadioGroup, RadioGroupItem } from "@exterior/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@exterior/ui/select";
import { Separator } from "@exterior/ui/separator";
import { Switch } from "@exterior/ui/switch";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@exterior/ui/tabs";
import { Textarea } from "@exterior/ui/textarea";
import { cn } from "cn";
import {
  ArrowLeftIcon,
  CheckCircle2Icon,
  ChevronRightIcon,
  DownloadIcon,
  FileJsonIcon,
  FolderIcon,
  FolderPlusIcon,
  GlobeIcon,
  LoaderCircleIcon,
  LogOutIcon,
  PlusIcon,
  RefreshCwIcon,
  Share2Icon,
  Trash2Icon,
  UnplugIcon,
  UploadIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import { extensionRedirectUri, registerExtensionWithRelay } from "@/auth/extension-auth";
import type { BrowserController } from "@/browser/client";
import type { BrowserMode, DetectedAuthHint, SiteAccessMode, TabSummary } from "@/browser/protocol";
import {
  getGrantedSiteAccess,
  originPatternLabel,
  requestAllSitesAccess,
  requestSiteOrigin,
  revokeAllSitesAccess,
  revokeSiteOrigin,
  toOriginPattern,
  type GrantedSiteAccess,
} from "@/browser/site-permissions";
import type { PermissionGate } from "@/permissions/engine";
import {
  createProjectConfig,
  findProjectByCwd,
  projectNameFromPath,
  removeProject,
  upsertProject,
  type ProjectConfig,
} from "@/projects/model";
import {
  exportSingleSiteProfileJson,
  exportSiteProfilesJson,
  importSiteProfilesJson,
  mergeSiteProfiles,
  normalizeRelayUrl,
  type ExtensionSettings,
} from "@/settings/storage";
import {
  inferApiBaseFromObservedPaths,
  resolveSiteProfile,
} from "@/sites/matcher";
import { genericFallbackProfile } from "@/sites/presets";
import type {
  BrowserPermissionPolicy,
  LocalPermissionPolicy,
  ReadApprovalOverride,
  SiteProfile,
} from "@/sites/types";

type TabProbeResult = {
  detectedAuth?: DetectedAuthHint;
  detectedApiBase: string;
  observedRequestCount: number;
};

const SITE_ACCESS_OPTIONS: {
  value: SiteAccessMode;
  label: string;
  description: string;
}[] = [
  {
    value: "active-tab",
    label: "Current tab only",
    description:
      "Only accesses the tab you open Exterior on. Ends when you switch tabs or leave the page.",
  },
  {
    value: "allowed-sites",
    label: "Allowed sites only",
    description: "Only accesses websites you allow below. Other tabs stay isolated.",
  },
  {
    value: "all-sites",
    label: "All websites",
    description: "Works automatically on any website you visit.",
  },
];

const BROWSER_MODE_OPTIONS: {
  value: BrowserMode;
  label: string;
  badge?: string;
  description: string;
}[] = [
  {
    value: "standard",
    label: "Standard",
    badge: "Default",
    description: "Quiet background control with no browser banner. Works alongside DevTools.",
  },
  {
    value: "enhanced",
    label: "Enhanced",
    description:
      "Stronger input and page inspection for complex web apps. Shows Chrome's debugging banner while active and pauses DevTools until released.",
  },
];

function describeDetectedAuth(hint?: DetectedAuthHint): string {
  if (!hint) return "Same-origin cookies";
  if (hint.type === "same-origin-cookies") {
    return hint.csrfHeaderName
      ? `Cookies + CSRF (${hint.csrfHeaderName})`
      : "Same-origin cookies";
  }
  const storeName = hint.type === "local-storage-bearer" ? "localStorage" : "sessionStorage";
  const location = hint.jsonPath
    ? `${storeName}["${hint.storageKey}"].${hint.jsonPath}`
    : `${storeName}["${hint.storageKey}"]`;
  return `${location} → ${hint.headerName}`;
}

function describeConfiguredAuth(auth: SiteProfile["auth"]): string {
  if (auth.type === "auto") return "Auto";
  if (auth.type === "same-origin-cookies") {
    return auth.csrfHeaderName ? `Cookies + ${auth.csrfHeaderName}` : "Cookies";
  }
  const storeName = auth.type === "local-storage-bearer" ? "localStorage" : "sessionStorage";
  return auth.jsonPath
    ? `${storeName}["${auth.storageKey}"].${auth.jsonPath}`
    : `${storeName}["${auth.storageKey}"]`;
}

function policyShortLabel(policy: LocalPermissionPolicy | BrowserPermissionPolicy): string {
  if (policy === "read-only") return "Read-Only";
  if (policy === "full-access") return "Full Access";
  return "Approval";
}

function downloadJsonFile(filename: string, content: string): void {
  const blob = new Blob([content], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function slugFilename(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `exterior-site-${slug || "config"}.json`;
}

async function probeTabCapabilities(
  browser: BrowserController,
  tab: TabSummary,
  mode: BrowserMode,
): Promise<TabProbeResult> {
  try {
    const frames = await browser.getTabFrames(tab.tabId, { type: "auto" }, mode);
    const observedPaths = Array.from(new Set(frames.flatMap((frame) => frame.observedApiPaths)));
    const detectedAuth = frames.find((frame) => frame.detectedAuth)?.detectedAuth;
    return {
      detectedAuth,
      detectedApiBase: inferApiBaseFromObservedPaths(observedPaths),
      observedRequestCount: observedPaths.length,
    };
  } catch {
    return { detectedApiBase: "", observedRequestCount: 0 };
  }
}

function buildDraftProfile(fromTab?: TabSummary | null): SiteProfile {
  let host = "example.com";
  let name = "New Site";
  if (fromTab) {
    try {
      const parsed = new URL(fromTab.url);
      host = parsed.host;
      name = parsed.hostname;
    } catch {
      host = "example.com";
    }
  }
  return {
    id: `site-${crypto.randomUUID().slice(0, 8)}`,
    name,
    urlPatterns: [`*://${host}/*`],
    auth: { type: "auto" },
    apiBase: { type: "auto", fallbackPath: "" },
    readOnlyPostPaths: [],
    defaultLocalPolicy: "approval",
    defaultBrowserPolicy: "approval",
    approveReads: "inherit",
    defaultCwd: "",
    promptPresets: [],
  };
}

export function SettingsPanel({
  settings,
  activeTab,
  browser,
  addSiteTrigger = 0,
  connectedLabel,
  authPhase,
  permissions,
  onSaveSettings,
  onDisconnect,
  onSignOut,
}: {
  settings: ExtensionSettings;
  activeTab: TabSummary | null;
  browser: BrowserController;
  addSiteTrigger?: number;
  connectedLabel: string | null;
  authPhase: "checking" | "signed-out" | "signed-in";
  permissions: PermissionGate;
  onSaveSettings: (next: ExtensionSettings) => Promise<void>;
  onDisconnect: () => void;
  onSignOut: () => Promise<void>;
}) {
  const [relayDraft, setRelayDraft] = useState(settings.relayUrl);
  const [clientIdDraft, setClientIdDraft] = useState(settings.clientId);
  const [advancedOAuthOpen, setAdvancedOAuthOpen] = useState(false);
  const [relayError, setRelayError] = useState("");
  const [relayMessage, setRelayMessage] = useState("");
  const [registering, setRegistering] = useState(false);
  const registerAbort = useRef<AbortController | null>(null);

  const [editingDraft, setEditingDraft] = useState<SiteProfile | null>(null);
  const [probe, setProbe] = useState<TabProbeResult | null>(null);
  const [probing, setProbing] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [profileMessage, setProfileMessage] = useState("");
  const [projectCwdDraft, setProjectCwdDraft] = useState("");
  const [projectNameDraft, setProjectNameDraft] = useState("");
  const [projectMessage, setProjectMessage] = useState("");
  const [grantedAccess, setGrantedAccess] = useState<GrantedSiteAccess | null>(null);
  const [accessLoadError, setAccessLoadError] = useState("");
  const [accessBusy, setAccessBusy] = useState(false);
  const [accessMessage, setAccessMessage] = useState("");

  const refreshGrantedAccess = useCallback(async () => {
    try {
      setAccessLoadError("");
      setGrantedAccess(await getGrantedSiteAccess());
    } catch (error) {
      setGrantedAccess(null);
      setAccessLoadError(
        error instanceof Error ? error.message : "Could not read browser permissions.",
      );
    }
  }, []);

  useEffect(() => {
    void refreshGrantedAccess();
    if (typeof chrome === "undefined" || !chrome.permissions) return;
    const onChange = () => void refreshGrantedAccess();
    chrome.permissions.onAdded?.addListener(onChange);
    chrome.permissions.onRemoved?.addListener(onChange);
    return () => {
      chrome.permissions.onAdded?.removeListener(onChange);
      chrome.permissions.onRemoved?.removeListener(onChange);
    };
  }, [refreshGrantedAccess]);

  const sessionAllowKeys = useStore(permissions.store, (state) => state.sessionAllowKeys);
  const redirectUri = extensionRedirectUri();

  const activeTabProfile = useMemo(() => {
    if (!activeTab) return null;
    const matched = resolveSiteProfile(activeTab.url, settings.siteProfiles);
    return matched.id === genericFallbackProfile.id ? null : matched;
  }, [activeTab, settings.siteProfiles]);

  useEffect(() => {
    setRelayDraft(settings.relayUrl);
    setClientIdDraft(settings.clientId);
  }, [settings.relayUrl, settings.clientId]);

  useEffect(() => () => registerAbort.current?.abort(), []);

  const runProbe = useCallback(
    async (tab: TabSummary | null) => {
      if (!tab) {
        setProbe(null);
        return;
      }
      setProbing(true);
      try {
        setProbe(await probeTabCapabilities(browser, tab, settings.browserMode));
      } finally {
        setProbing(false);
      }
    },
    [browser, settings.browserMode],
  );

  const openEditorForCurrentTab = useCallback(() => {
    setProfileMessage("");
    setEditingDraft(activeTabProfile ?? buildDraftProfile(activeTab));
    void runProbe(activeTab);
  }, [activeTab, activeTabProfile, runProbe]);

  const lastAddTriggerRef = useRef(addSiteTrigger);
  useEffect(() => {
    if (addSiteTrigger > 0 && addSiteTrigger !== lastAddTriggerRef.current) {
      lastAddTriggerRef.current = addSiteTrigger;
      openEditorForCurrentTab();
    }
  }, [addSiteTrigger, openEditorForCurrentTab]);

  async function saveRelayConfig() {
    setRelayError("");
    setRelayMessage("");
    try {
      const normalized = normalizeRelayUrl(relayDraft);
      await onSaveSettings({
        ...settings,
        relayUrl: normalized,
        clientId: clientIdDraft.trim(),
      });
      setRelayDraft(normalized);
      setRelayMessage("Relay configuration saved.");
    } catch (error) {
      setRelayError(error instanceof Error ? error.message : "Enter a valid relay URL.");
    }
  }

  async function handleRegisterWithRelay() {
    setRelayError("");
    setRelayMessage("");
    let normalized: string;
    try {
      normalized = normalizeRelayUrl(relayDraft);
    } catch (error) {
      setRelayError(error instanceof Error ? error.message : "Enter a valid relay URL.");
      return;
    }
    const controller = new AbortController();
    registerAbort.current = controller;
    setRegistering(true);
    try {
      const registered = await registerExtensionWithRelay(normalized, { signal: controller.signal });
      setRelayDraft(registered.relayUrl);
      setClientIdDraft(registered.clientId);
      await onSaveSettings({
        ...settings,
        relayUrl: registered.relayUrl,
        clientId: registered.clientId,
      });
      setRelayMessage("Saved and registered with relay.");
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) {
        setRelayError(error instanceof Error ? error.message : "Could not register with relay.");
      }
    } finally {
      registerAbort.current = null;
      setRegistering(false);
    }
  }

  async function upsertProfile(updated: SiteProfile) {
    const exists = settings.siteProfiles.some((item) => item.id === updated.id);
    const nextProfiles = exists
      ? settings.siteProfiles.map((item) => (item.id === updated.id ? updated : item))
      : [...settings.siteProfiles, updated];
    await onSaveSettings({ ...settings, siteProfiles: nextProfiles });
    setEditingDraft(null);
    setProbe(null);
    setProfileMessage(`Saved "${updated.name}".`);
  }

  async function deleteProfile(id: string) {
    await onSaveSettings({
      ...settings,
      siteProfiles: settings.siteProfiles.filter((item) => item.id !== id),
    });
    if (editingDraft?.id === id) {
      setEditingDraft(null);
      setProbe(null);
    }
  }

  async function addProject() {
    const cwd = projectCwdDraft.trim();
    if (!cwd) return;
    const project = createProjectConfig(cwd, projectNameDraft.trim() || undefined);
    const next = upsertProject(settings.projects, project);
    await onSaveSettings({
      ...settings,
      projects: next.projects,
      activeProjectId: next.activeProjectId,
    });
    setProjectCwdDraft("");
    setProjectNameDraft("");
    setProjectMessage(`Saved project "${project.name}".`);
  }

  async function deleteProject(id: string) {
    const next = removeProject(settings.projects, id, settings.activeProjectId);
    await onSaveSettings({
      ...settings,
      projects: next.projects,
      activeProjectId: next.activeProjectId,
    });
  }

  async function handleSiteAccessModeChange(nextMode: SiteAccessMode) {
    if (accessBusy || nextMode === settings.siteAccessMode) return;
    setAccessBusy(true);
    setAccessMessage("");
    try {
      if (nextMode === "all-sites") {
        const granted = await requestAllSitesAccess();
        if (!granted) {
          setAccessMessage("Chrome did not grant access to all websites.");
          return;
        }
      } else if (settings.siteAccessMode === "all-sites") {
        await revokeAllSitesAccess();
      }
      await onSaveSettings({ ...settings, siteAccessMode: nextMode });
      await refreshGrantedAccess();
    } catch (error) {
      setAccessMessage(
        error instanceof Error ? error.message : "Could not update website access.",
      );
    } finally {
      setAccessBusy(false);
    }
  }

  async function handleGrantCurrentSite() {
    if (!activeTab || accessBusy) return;
    setAccessBusy(true);
    setAccessMessage("");
    try {
      const granted = await requestSiteOrigin(activeTab.url);
      if (!granted) {
        setAccessMessage("Site access was not granted.");
        return;
      }
      await browser.syncSiteAccess(settings.siteAccessMode).catch(() => undefined);
      await refreshGrantedAccess();
    } catch (error) {
      setAccessMessage(error instanceof Error ? error.message : "Could not allow this website.");
    } finally {
      setAccessBusy(false);
    }
  }

  async function handleRevokeOrigin(originPattern: string) {
    if (accessBusy) return;
    setAccessBusy(true);
    setAccessMessage("");
    try {
      await revokeSiteOrigin(originPattern);
      await browser.syncSiteAccess(settings.siteAccessMode).catch(() => undefined);
      await refreshGrantedAccess();
    } catch (error) {
      setAccessMessage(error instanceof Error ? error.message : "Could not remove this website.");
    } finally {
      setAccessBusy(false);
    }
  }

  const currentTabOriginPattern = activeTab ? toOriginPattern(activeTab.url) : null;
  const currentTabAlreadyGranted =
    Boolean(grantedAccess?.allSites) ||
    Boolean(currentTabOriginPattern && grantedAccess?.origins.includes(currentTabOriginPattern));

  const relayDirty = relayDraft.trim() !== settings.relayUrl.trim();
  const clientIdDirty = clientIdDraft.trim() !== settings.clientId.trim();

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-3">
      <Tabs defaultValue="sites" className="flex flex-col gap-3">
        <TabsList className="grid w-full grid-cols-4">
          <TabsTab value="sites">Sites</TabsTab>
          <TabsTab value="projects">Projects</TabsTab>
          <TabsTab value="connection">Relay</TabsTab>
          <TabsTab value="browser">Browser</TabsTab>
        </TabsList>

        <TabsPanel value="sites" className="flex flex-col gap-3">
          {editingDraft ? (
            <SiteProfileEditor
              key={editingDraft.id}
              profile={editingDraft}
              projects={settings.projects}
              activeTab={activeTab}
              probe={probe}
              probing={probing}
              onReprobe={() => void runProbe(activeTab)}
              onCancel={() => {
                setEditingDraft(null);
                setProbe(null);
              }}
              onSave={(next) => void upsertProfile(next)}
            />
          ) : (
            <>
              <div className="flex items-center justify-between gap-1.5">
                <div className="flex items-center gap-1.5">
                  {activeTab && !activeTabProfile ? (
                    <Button size="xs" onClick={openEditorForCurrentTab}>
                      <GlobeIcon className="size-3" />
                      Add current site
                    </Button>
                  ) : (
                    <Button
                      size="xs"
                      onClick={() => {
                        setProfileMessage("");
                        setProbe(null);
                        setEditingDraft(buildDraftProfile());
                      }}
                    >
                      <PlusIcon className="size-3" />
                      New site
                    </Button>
                  )}
                  {activeTab && !activeTabProfile && (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => {
                        setProfileMessage("");
                        setProbe(null);
                        setEditingDraft(buildDraftProfile());
                      }}
                    >
                      <PlusIcon className="size-3" />
                      New
                    </Button>
                  )}
                </div>

                <div className="flex items-center gap-1">
                  <Button size="xs" variant="outline" onClick={() => setImportOpen(true)}>
                    <UploadIcon className="size-3" />
                    Import
                  </Button>
                  {settings.siteProfiles.length > 0 && (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => {
                        downloadJsonFile(
                          "exterior-sites.json",
                          exportSiteProfilesJson(settings.siteProfiles),
                        );
                        setProfileMessage("Downloaded exterior-sites.json.");
                      }}
                    >
                      <DownloadIcon className="size-3" />
                      Export
                    </Button>
                  )}
                </div>
              </div>

              {profileMessage && (
                <p className="text-xs text-emerald-600 dark:text-emerald-400">{profileMessage}</p>
              )}

              {settings.siteProfiles.length === 0 ? (
                <div className="flex flex-col gap-1.5 rounded-xl border border-dashed p-4">
                  <p className="text-sm font-medium">Works automatically on any site</p>
                  <p className="text-xs leading-5 text-muted-foreground">
                    Auth and API paths are detected automatically from the active page. Save a site
                    here to set per-site permission defaults or bind a default project.
                  </p>
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  {settings.siteProfiles.map((profile) => {
                    const isCurrentSite = activeTabProfile?.id === profile.id;
                    const metaParts = [
                      `Local ${policyShortLabel(profile.defaultLocalPolicy)}`,
                      `Browser ${policyShortLabel(profile.defaultBrowserPolicy)}`,
                    ];
                    if (profile.auth.type !== "auto") {
                      metaParts.push(describeConfiguredAuth(profile.auth));
                    }
                    if (profile.approveReads === "always") {
                      metaParts.push("Approve reads");
                    } else if (profile.approveReads === "never") {
                      metaParts.push("Auto-allow reads");
                    }
                    return (
                      <div
                        key={profile.id}
                        className="flex items-start justify-between gap-2 rounded-xl border p-3"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <p className="truncate text-sm font-medium">{profile.name}</p>
                            {isCurrentSite && (
                              <span className="shrink-0 text-[10px] font-medium text-muted-foreground">
                                · Active tab
                              </span>
                            )}
                          </div>
                          <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
                            {profile.urlPatterns.join(", ")}
                          </p>
                          <p className="mt-1 truncate text-[11px] text-muted-foreground">
                            {metaParts.join(" · ")}
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-0.5">
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() => {
                              setProfileMessage("");
                              setEditingDraft(profile);
                              void runProbe(activeTab);
                            }}
                          >
                            Edit
                          </Button>
                          <Button
                            size="icon"
                            variant="ghost"
                            className="size-7 text-muted-foreground hover:text-foreground"
                            title="Export this site as a shareable .json file"
                            onClick={() => {
                              downloadJsonFile(
                                slugFilename(profile.name),
                                exportSingleSiteProfileJson(profile),
                              );
                              setProfileMessage(`Exported "${profile.name}".`);
                            }}
                          >
                            <Share2Icon className="size-3.5" />
                          </Button>
                          <Button
                            size="icon"
                            variant="ghost"
                            className="size-7 text-muted-foreground hover:text-destructive"
                            title="Delete site"
                            onClick={() => void deleteProfile(profile.id)}
                          >
                            <Trash2Icon className="size-3.5" />
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </TabsPanel>

        <TabsPanel value="projects" className="flex flex-col gap-3">
          <section className="flex flex-col gap-2.5 rounded-xl border p-3.5">
            <p className="text-xs font-medium">Add local project</p>
            <Input
              value={projectCwdDraft}
              onChange={(event) => setProjectCwdDraft(event.target.value)}
              placeholder="Directory path (e.g. /workspace/my-app)"
              className="h-8 font-mono text-xs"
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void addProject();
                }
              }}
            />
            <div className="flex items-center gap-2">
              <Input
                value={projectNameDraft}
                onChange={(event) => setProjectNameDraft(event.target.value)}
                placeholder={
                  projectCwdDraft.trim()
                    ? projectNameFromPath(projectCwdDraft)
                    : "Project name (optional)"
                }
                className="h-8 flex-1 text-xs"
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void addProject();
                  }
                }}
              />
              <Button size="sm" disabled={!projectCwdDraft.trim()} onClick={() => void addProject()}>
                <FolderPlusIcon className="size-3.5" />
                Add
              </Button>
            </div>
            {projectMessage && (
              <p className="text-xs text-emerald-600 dark:text-emerald-400">{projectMessage}</p>
            )}
          </section>

          {settings.projects.length === 0 ? (
            <div className="flex flex-col gap-1.5 rounded-xl border border-dashed p-4">
              <p className="text-sm font-medium">No saved projects yet</p>
              <p className="text-xs leading-5 text-muted-foreground">
                Add local codebases here or from the thread picker in Chat. Threads are grouped by
                project, and sites can bind a default project.
              </p>
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              {settings.projects.map((project) => (
                <div
                  key={project.id}
                  className="flex items-center justify-between gap-2 rounded-xl border p-3"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium">{project.name}</p>
                      <p className="truncate font-mono text-xs text-muted-foreground">
                        {project.cwd}
                      </p>
                    </div>
                  </div>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="size-7 shrink-0 text-muted-foreground hover:text-destructive"
                    title="Remove project"
                    onClick={() => void deleteProject(project.id)}
                  >
                    <Trash2Icon className="size-3.5" />
                  </Button>
                </div>
              ))}
            </div>
          )}
        </TabsPanel>

        <TabsPanel value="connection" className="flex flex-col gap-3">
          {connectedLabel && (
            <section className="flex items-center justify-between gap-3 rounded-xl border p-3.5">
              <div className="min-w-0">
                <p className="text-xs text-muted-foreground">Connected agent</p>
                <p className="truncate text-sm font-medium">{connectedLabel}</p>
              </div>
              <Button size="xs" variant="outline" onClick={onDisconnect}>
                <UnplugIcon className="size-3" />
                Switch agent
              </Button>
            </section>
          )}

          <section className="flex flex-col gap-3.5 rounded-xl border p-3.5">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="settings-relay-url" className="text-xs">
                Relay URL
              </Label>
              <Input
                id="settings-relay-url"
                value={relayDraft}
                onChange={(event) => setRelayDraft(event.target.value)}
                placeholder="https://relay.example.com"
                className="h-8 font-mono text-xs"
              />
            </div>

            <Collapsible open={advancedOAuthOpen} onOpenChange={setAdvancedOAuthOpen}>
              <CollapsibleTrigger className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
                <ChevronRightIcon className="size-3.5 transition-transform in-data-open:rotate-90" />
                Advanced OAuth
              </CollapsibleTrigger>
              <CollapsibleContent className="mt-2.5 flex flex-col gap-2.5">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="settings-client-id" className="text-xs">
                    Client ID or Metadata Document URL
                  </Label>
                  <Input
                    id="settings-client-id"
                    value={clientIdDraft}
                    onChange={(event) => setClientIdDraft(event.target.value)}
                    placeholder="Filled automatically on registration"
                    className="h-8 font-mono text-xs"
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <span className="text-xs text-muted-foreground">Redirect URI</span>
                  <div className="flex items-center gap-2 rounded-lg border bg-muted/40 px-2.5 py-1.5">
                    <code className="min-w-0 flex-1 truncate font-mono text-[11px]">{redirectUri}</code>
                    <CopyButton text={redirectUri} label="Copy redirect URI" iconOnly />
                  </div>
                </div>
              </CollapsibleContent>
            </Collapsible>

            <div className="flex flex-wrap items-center gap-2">
              {registering ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => registerAbort.current?.abort()}
                >
                  <LoaderCircleIcon className="size-3.5 animate-spin" />
                  Cancel registration
                </Button>
              ) : (
                <Button size="sm" onClick={() => void handleRegisterWithRelay()}>
                  {relayDirty || !settings.clientId.trim()
                    ? "Save & register"
                    : "Re-register with relay"}
                </Button>
              )}
              {(advancedOAuthOpen || clientIdDirty) && (
                <Button size="sm" variant="outline" onClick={() => void saveRelayConfig()}>
                  Save manual ID
                </Button>
              )}
            </div>

            {relayError && (
              <p role="alert" className="text-xs text-destructive">
                {relayError}
              </p>
            )}
            {relayMessage && (
              <p className="text-xs text-emerald-600 dark:text-emerald-400">{relayMessage}</p>
            )}
          </section>

          {authPhase === "signed-in" && (
            <div className="flex justify-end">
              <Button size="sm" variant="destructive" onClick={() => void onSignOut()}>
                <LogOutIcon className="size-3.5" />
                Sign out of Exterior
              </Button>
            </div>
          )}
        </TabsPanel>

        <TabsPanel value="browser" className="flex flex-col gap-4">
          <div className="rounded-xl border p-4">
            <FieldSet className="gap-3">
              <div className="flex flex-col gap-1">
                <FieldLegend variant="label" className="mb-0">
                  Website access
                </FieldLegend>
                <FieldDescription className="text-xs">
                  Choose which websites Exterior is allowed to read.
                </FieldDescription>
              </div>

              <RadioGroup
                aria-label="Website access"
                value={settings.siteAccessMode}
                disabled={accessBusy}
                onValueChange={(value) => void handleSiteAccessModeChange(value)}
              >
                {SITE_ACCESS_OPTIONS.map((option) => (
                  <FieldLabel
                    key={option.value}
                    htmlFor={`site-access-${option.value}`}
                    className="cursor-pointer"
                  >
                    <Field orientation="horizontal">
                      <FieldContent>
                        <FieldTitle className="text-xs">{option.label}</FieldTitle>
                        <FieldDescription className="text-xs">
                          {option.description}
                        </FieldDescription>
                      </FieldContent>
                      <RadioGroupItem
                        id={`site-access-${option.value}`}
                        value={option.value}
                        variant="check"
                      />
                    </Field>
                  </FieldLabel>
                ))}
              </RadioGroup>

              {accessMessage && <FieldError className="text-xs">{accessMessage}</FieldError>}

              {settings.siteAccessMode === "allowed-sites" && (
                <>
                  <Separator />
                  <div className="flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-foreground">Allowed websites</span>
                      {activeTab && currentTabOriginPattern && !currentTabAlreadyGranted && (
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={accessBusy}
                          onClick={() => void handleGrantCurrentSite()}
                        >
                          Allow {originPatternLabel(currentTabOriginPattern)}
                        </Button>
                      )}
                    </div>

                    {accessLoadError ? (
                      <FieldError className="text-xs">{accessLoadError}</FieldError>
                    ) : grantedAccess === null ? (
                      <p className="text-xs text-muted-foreground">
                        Checking browser permissions...
                      </p>
                    ) : grantedAccess.origins.length === 0 ? (
                      <p className="text-xs text-muted-foreground">
                        No websites allowed yet. Open a site and click Allow to grant access.
                      </p>
                    ) : (
                      <ItemGroup className="gap-2">
                        {grantedAccess.origins.map((origin) => (
                          <Item key={origin} variant="outline" size="xs" className="px-3">
                            <ItemContent>
                              <ItemTitle className="font-mono text-xs font-normal">
                                {originPatternLabel(origin)}
                              </ItemTitle>
                            </ItemContent>
                            <ItemActions>
                              <Button
                                size="xs"
                                variant="outline"
                                disabled={accessBusy}
                                onClick={() => void handleRevokeOrigin(origin)}
                              >
                                Remove
                              </Button>
                            </ItemActions>
                          </Item>
                        ))}
                      </ItemGroup>
                    )}
                  </div>
                </>
              )}
            </FieldSet>
          </div>

          <div className="rounded-xl border p-4">
            <FieldSet className="gap-3">
              <div className="flex flex-col gap-1">
                <FieldLegend variant="label" className="mb-0">
                  Page control mode
                </FieldLegend>
                <FieldDescription className="text-xs">
                  Switch to Enhanced if a complex editor or button does not respond in Standard mode.
                </FieldDescription>
              </div>

              <RadioGroup
                aria-label="Page control mode"
                value={settings.browserMode}
                onValueChange={(value) => {
                  if (value !== settings.browserMode) {
                    void onSaveSettings({ ...settings, browserMode: value });
                  }
                }}
              >
                {BROWSER_MODE_OPTIONS.map((option) => (
                  <FieldLabel
                    key={option.value}
                    htmlFor={`browser-mode-${option.value}`}
                    className="cursor-pointer"
                  >
                    <Field orientation="horizontal">
                      <FieldContent>
                        <FieldTitle className="text-xs">
                          <span>{option.label}</span>
                          {option.badge && (
                            <Badge variant="secondary" className="text-[10px]">
                              {option.badge}
                            </Badge>
                          )}
                        </FieldTitle>
                        <FieldDescription className="text-xs">
                          {option.description}
                        </FieldDescription>
                      </FieldContent>
                      <RadioGroupItem
                        id={`browser-mode-${option.value}`}
                        value={option.value}
                        variant="check"
                      />
                    </Field>
                  </FieldLabel>
                ))}
              </RadioGroup>
            </FieldSet>
          </div>

          <FieldLabel htmlFor="settings-approve-reads" className="cursor-pointer">
            <Field orientation="horizontal" className="p-4!">
              <FieldContent>
                <FieldTitle>Approve read-only API requests</FieldTitle>
                <FieldDescription className="text-xs">
                  Ask before read-only requests when Browser policy is set to Approval. Individual
                  sites can override this.
                </FieldDescription>
              </FieldContent>
              <Switch
                id="settings-approve-reads"
                checked={settings.approveReads}
                onCheckedChange={(checked) => {
                  permissions.setApproveReads(checked);
                  void onSaveSettings({ ...settings, approveReads: checked });
                }}
              />
            </Field>
          </FieldLabel>

          <Item variant="outline" className="flex-col items-stretch rounded-xl">
            <div className="flex items-center justify-between gap-4">
              <ItemContent>
                <ItemTitle>Remembered session approvals</ItemTitle>
                <p className="text-xs text-muted-foreground">
                  {sessionAllowKeys.length === 0
                    ? "No rules remembered in this session."
                    : `${sessionAllowKeys.length} remembered rule${sessionAllowKeys.length === 1 ? "" : "s"} active until revoked or closed.`}
                </p>
              </ItemContent>
              {sessionAllowKeys.length > 0 && (
                <ItemActions>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => permissions.clearSessionAllows()}
                  >
                    Revoke all
                  </Button>
                </ItemActions>
              )}
            </div>
            {sessionAllowKeys.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {sessionAllowKeys.map((key) => (
                  <Badge key={key} variant="secondary" className="font-mono text-[10px]">
                    {key}
                  </Badge>
                ))}
              </div>
            )}
          </Item>
        </TabsPanel>
      </Tabs>

      <ImportSitesDialog
        open={importOpen}
        existingProfiles={settings.siteProfiles}
        onOpenChange={setImportOpen}
        onApply={async (nextProfiles, summaryText) => {
          await onSaveSettings({ ...settings, siteProfiles: nextProfiles });
          setProfileMessage(summaryText);
        }}
      />
    </div>
  );
}

function ImportSitesDialog({
  open,
  existingProfiles,
  onOpenChange,
  onApply,
}: {
  open: boolean;
  existingProfiles: readonly SiteProfile[];
  onOpenChange: (open: boolean) => void;
  onApply: (nextProfiles: SiteProfile[], summaryText: string) => Promise<void>;
}) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [rawText, setRawText] = useState("");
  const [fileName, setFileName] = useState("");
  const [showPaste, setShowPaste] = useState(false);
  const [replaceAll, setReplaceAll] = useState(false);
  const [dragging, setDragging] = useState(false);

  const reset = () => {
    setRawText("");
    setFileName("");
    setShowPaste(false);
    setReplaceAll(false);
    setDragging(false);
  };

  const parsedResult = useMemo(() => {
    if (!rawText.trim()) return null;
    try {
      const incoming = importSiteProfilesJson(rawText);
      const preview = mergeSiteProfiles(existingProfiles, incoming);
      return { ok: true as const, incoming, preview };
    } catch (error) {
      return {
        ok: false as const,
        error: error instanceof Error ? error.message : "Could not read site configuration.",
      };
    }
  }, [rawText, existingProfiles]);

  async function readFile(file: File) {
    const content = await file.text();
    setFileName(file.name);
    setRawText(content);
  }

  async function handleConfirm() {
    if (!parsedResult?.ok) return;
    const nextProfiles = replaceAll ? parsedResult.incoming : parsedResult.preview.merged;
    const summaryText = replaceAll
      ? `Replaced site list with ${parsedResult.incoming.length} site${parsedResult.incoming.length === 1 ? "" : "s"}.`
      : `Imported ${parsedResult.preview.added.length} new, updated ${parsedResult.preview.updated.length}.`;
    await onApply(nextProfiles, summaryText);
    reset();
    onOpenChange(false);
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset();
        onOpenChange(next);
      }}
    >
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col gap-3 overflow-hidden p-5">
        <DialogHeader className="shrink-0">
          <DialogTitle>Import shared site config</DialogTitle>
          <DialogDescription>
            Choose a <code className="font-mono text-[11px]">.json</code> file exported from
            Exterior to reuse a teammate&apos;s site setup or restore a backup.
          </DialogDescription>
        </DialogHeader>

        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-0.5">
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) void readFile(file);
              event.target.value = "";
            }}
          />

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            onDragOver={(event) => {
              event.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(event) => {
              event.preventDefault();
              setDragging(false);
              const file = event.dataTransfer.files?.[0];
              if (file) void readFile(file);
            }}
            className={cn(
              "flex shrink-0 flex-col items-center justify-center gap-1 rounded-xl border border-dashed px-4 py-4 text-center transition-colors hover:bg-muted/40",
              dragging && "border-ring bg-muted/60",
            )}
          >
            <FileJsonIcon className="size-5 text-muted-foreground" />
            <span className="text-xs font-medium">
              {fileName ? fileName : "Choose or drop a .json file"}
            </span>
            <span className="text-[11px] text-muted-foreground">
              Supports single-site exports or full site lists
            </span>
          </button>

          <button
            type="button"
            className="self-start text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            onClick={() => setShowPaste((current) => !current)}
          >
            {showPaste ? "Hide raw JSON input" : "Or paste JSON text instead"}
          </button>

          {showPaste && (
            <Textarea
              value={rawText}
              onChange={(event) => {
                setFileName("");
                setRawText(event.target.value);
              }}
              placeholder="Paste exported site JSON here…"
              className="max-h-32 min-h-20 font-mono text-xs"
            />
          )}

          {parsedResult && !parsedResult.ok && (
            <p role="alert" className="text-xs text-destructive">
              {parsedResult.error}
            </p>
          )}

          {parsedResult?.ok && (
            <div className="flex flex-col gap-2 rounded-xl border bg-muted/20 p-3">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-medium">
                  {parsedResult.incoming.length} site
                  {parsedResult.incoming.length === 1 ? "" : "s"} ready to import
                </span>
                {!replaceAll && (
                  <span className="text-[11px] text-muted-foreground">
                    +{parsedResult.preview.added.length} new · {parsedResult.preview.updated.length}{" "}
                    updated
                  </span>
                )}
              </div>

              <div className="flex max-h-36 flex-col gap-1.5 overflow-y-auto">
                {parsedResult.preview.entries.map(({ site, action }) => {
                  const isUpdate = !replaceAll && action === "update";
                  return (
                    <div
                      key={`${site.id}-${action}`}
                      className="flex items-center justify-between gap-2 rounded-lg border bg-background px-2.5 py-2"
                    >
                      <div className="min-w-0">
                        <span className="block truncate text-xs font-medium">{site.name}</span>
                        <p className="truncate font-mono text-[11px] text-muted-foreground">
                          {site.urlPatterns[0]}
                          {site.auth.type !== "auto" ? ` · ${describeConfiguredAuth(site.auth)}` : ""}
                        </p>
                      </div>
                      <Badge
                        variant="outline"
                        className={cn(
                          "shrink-0 text-[10px]",
                          isUpdate
                            ? "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400"
                            : "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
                        )}
                      >
                        {replaceAll ? "Replace" : isUpdate ? "Update" : "New"}
                      </Badge>
                    </div>
                  );
                })}
              </div>

              {existingProfiles.length > 0 && (
                <label className="mt-1 flex items-center justify-between gap-2 border-t pt-2 text-xs text-muted-foreground">
                  <span>Replace existing sites instead of merging</span>
                  <Switch checked={replaceAll} onCheckedChange={setReplaceAll} />
                </label>
              )}
            </div>
          )}
        </div>

        <DialogFooter className="-mx-5 -mb-5 shrink-0 flex-row items-center justify-end gap-2 px-5 py-3">
          <Button size="sm" variant="secondary" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button size="sm" disabled={!parsedResult?.ok} onClick={() => void handleConfirm()}>
            {parsedResult?.ok
              ? replaceAll
                ? `Replace with ${parsedResult.incoming.length}`
                : `Import ${parsedResult.incoming.length} site${parsedResult.incoming.length === 1 ? "" : "s"}`
              : "Import"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const POLICY_ITEMS = [
  { value: "read-only", label: "Read-Only" },
  { value: "approval", label: "Approval" },
  { value: "full-access", label: "Full Access" },
];

const READ_APPROVAL_ITEMS = [
  { value: "inherit", label: "Use global Browser setting" },
  { value: "always", label: "Always ask for approval" },
  { value: "never", label: "Auto-allow reads on this site" },
];

const AUTH_TYPE_ITEMS = [
  { value: "auto", label: "Auto-detect from page (recommended)" },
  { value: "same-origin-cookies", label: "Same-origin Cookies" },
  { value: "local-storage-bearer", label: "localStorage Token" },
  { value: "session-storage-bearer", label: "sessionStorage Token" },
];

const API_BASE_ITEMS = [
  { value: "auto", label: "Auto-detect from page traffic" },
  { value: "static", label: "Fixed prefix" },
];

function SiteProfileEditor({
  profile,
  projects,
  activeTab,
  probe,
  probing,
  onReprobe,
  onCancel,
  onSave,
}: {
  profile: SiteProfile;
  projects: readonly ProjectConfig[];
  activeTab: TabSummary | null;
  probe: TabProbeResult | null;
  probing: boolean;
  onReprobe: () => void;
  onCancel: () => void;
  onSave: (profile: SiteProfile) => void;
}) {
  const [name, setName] = useState(profile.name);
  const [patterns, setPatterns] = useState(profile.urlPatterns.join("\n"));
  const [defaultLocalPolicy, setDefaultLocalPolicy] = useState<LocalPermissionPolicy>(
    profile.defaultLocalPolicy,
  );
  const [defaultBrowserPolicy, setDefaultBrowserPolicy] = useState<BrowserPermissionPolicy>(
    profile.defaultBrowserPolicy,
  );
  const [approveReads, setApproveReads] = useState<ReadApprovalOverride>(profile.approveReads);
  const [defaultCwd, setDefaultCwd] = useState(profile.defaultCwd);
  const [customProjectMode, setCustomProjectMode] = useState(
    () => Boolean(profile.defaultCwd.trim() && !findProjectByCwd(projects, profile.defaultCwd)),
  );

  const [authType, setAuthType] = useState<SiteProfile["auth"]["type"]>(profile.auth.type);
  const [storageKey, setStorageKey] = useState(
    profile.auth.type === "local-storage-bearer" || profile.auth.type === "session-storage-bearer"
      ? profile.auth.storageKey
      : "",
  );
  const [jsonPath, setJsonPath] = useState(
    profile.auth.type === "local-storage-bearer" || profile.auth.type === "session-storage-bearer"
      ? (profile.auth.jsonPath ?? "")
      : "",
  );
  const [headerName, setHeaderName] = useState(
    profile.auth.type === "local-storage-bearer" || profile.auth.type === "session-storage-bearer"
      ? profile.auth.headerName
      : "Authorization",
  );
  const [prefix, setPrefix] = useState(
    profile.auth.type === "local-storage-bearer" || profile.auth.type === "session-storage-bearer"
      ? profile.auth.prefix
      : "Bearer ",
  );
  const [csrfCookieName, setCsrfCookieName] = useState(
    profile.auth.type === "same-origin-cookies" ? (profile.auth.csrfCookieName ?? "") : "",
  );
  const [csrfHeaderName, setCsrfHeaderName] = useState(
    profile.auth.type === "same-origin-cookies" ? (profile.auth.csrfHeaderName ?? "") : "",
  );

  const [apiBaseMode, setApiBaseMode] = useState<"auto" | "static">(
    profile.apiBase.type === "static" ? "static" : "auto",
  );
  const [staticPath, setStaticPath] = useState(
    profile.apiBase.type === "static"
      ? profile.apiBase.path
      : profile.apiBase.fallbackPath,
  );
  const [readOnlyPosts, setReadOnlyPosts] = useState(profile.readOnlyPostPaths.join("\n"));

  const hasAdvancedOverrides =
    profile.auth.type !== "auto" ||
    profile.apiBase.type === "static" ||
    profile.readOnlyPostPaths.length > 0;

  const matchedProject = customProjectMode
    ? undefined
    : findProjectByCwd(projects, defaultCwd);
  const projectSelectValue = customProjectMode
    ? "__custom__"
    : matchedProject
      ? matchedProject.id
      : "__none__";
  const projectSelectItems = [
    { value: "__none__", label: "Use active project" },
    ...projects.map((project) => ({ value: project.id, label: project.name })),
    { value: "__custom__", label: "Custom directory path…" },
  ];

  function submit() {
    const urlPatterns = patterns
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    if (!name.trim() || urlPatterns.length === 0) return;

    const auth: SiteProfile["auth"] =
      authType === "auto"
        ? { type: "auto" }
        : authType === "same-origin-cookies"
          ? {
              type: "same-origin-cookies",
              ...(csrfCookieName.trim() ? { csrfCookieName: csrfCookieName.trim() } : {}),
              ...(csrfHeaderName.trim() ? { csrfHeaderName: csrfHeaderName.trim() } : {}),
            }
          : {
              type: authType,
              storageKey: storageKey.trim() || "token",
              ...(jsonPath.trim() ? { jsonPath: jsonPath.trim() } : {}),
              headerName: headerName.trim() || "Authorization",
              prefix,
            };

    const apiBase: SiteProfile["apiBase"] =
      apiBaseMode === "static"
        ? { type: "static", path: staticPath.trim() }
        : { type: "auto", fallbackPath: staticPath.trim() };

    onSave({
      ...profile,
      name: name.trim(),
      urlPatterns,
      auth,
      apiBase,
      readOnlyPostPaths: readOnlyPosts
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
      defaultLocalPolicy,
      defaultBrowserPolicy,
      approveReads,
      defaultCwd: defaultCwd.trim(),
    });
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
          onClick={onCancel}
        >
          <ArrowLeftIcon className="size-3.5" />
          Back to sites
        </button>
        <span className="text-xs font-semibold">Site configuration</span>
      </div>

      {activeTab && (
        <div className="flex flex-col gap-1 rounded-lg bg-muted/40 px-3 py-2.5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 font-medium">
              {probing ? (
                <LoaderCircleIcon className="size-3.5 animate-spin text-muted-foreground" />
              ) : (
                <CheckCircle2Icon className="size-3.5 text-emerald-600 dark:text-emerald-400" />
              )}
              {probing ? "Inspecting active tab…" : "Detected on active tab"}
            </span>
            <Button
              size="xs"
              variant="ghost"
              className="h-6 shrink-0 px-1.5 text-[11px]"
              disabled={probing}
              onClick={onReprobe}
            >
              <RefreshCwIcon className="size-3" />
              Re-detect
            </Button>
          </div>
          {!probing && probe && (
            <div className="flex flex-col gap-0.5 text-[11px] text-muted-foreground">
              <span className="wrap-break-word">
                Auth:{" "}
                <span className="font-mono text-foreground">
                  {describeDetectedAuth(probe.detectedAuth)}
                </span>
              </span>
              <span>
                API prefix:{" "}
                <span className="font-mono text-foreground">
                  {probe.detectedApiBase || "/ (root)"}
                </span>
              </span>
              {probe.observedRequestCount === 0 && !probe.detectedAuth && (
                <span>
                  No API traffic observed yet. Interact with the page once and re-detect.
                </span>
              )}
            </div>
          )}
        </div>
      )}

      <div className="flex flex-col gap-1.5">
        <Label className="text-xs">Name</Label>
        <Input value={name} onChange={(e) => setName(e.target.value)} className="h-8 text-xs" />
      </div>

      <div className="flex flex-col gap-1.5">
        <Label className="text-xs">URL match (one per line)</Label>
        <Textarea
          value={patterns}
          onChange={(e) => setPatterns(e.target.value)}
          className="min-h-14 font-mono text-xs"
        />
      </div>

      <div className="flex flex-col gap-3 border-t pt-3">
        <p className="text-xs font-medium">Permission defaults</p>
        <div className="grid grid-cols-2 gap-2.5">
          <div className="flex flex-col gap-1">
            <Label className="text-[11px] text-muted-foreground">Local agent</Label>
            <Select
              items={POLICY_ITEMS}
              value={defaultLocalPolicy}
              onValueChange={(v) => v && setDefaultLocalPolicy(v as LocalPermissionPolicy)}
            >
              <SelectTrigger size="sm" className="h-8 w-full text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {POLICY_ITEMS.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex flex-col gap-1">
            <Label className="text-[11px] text-muted-foreground">Browser &amp; API</Label>
            <Select
              items={POLICY_ITEMS}
              value={defaultBrowserPolicy}
              onValueChange={(v) => v && setDefaultBrowserPolicy(v as BrowserPermissionPolicy)}
            >
              <SelectTrigger size="sm" className="h-8 w-full text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {POLICY_ITEMS.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
        <div className="flex flex-col gap-1">
          <Label className="text-[11px] text-muted-foreground">
            Read-only API calls (GET / GraphQL query)
          </Label>
          <Select
            items={READ_APPROVAL_ITEMS}
            value={approveReads}
            onValueChange={(v) => v && setApproveReads(v as ReadApprovalOverride)}
          >
            <SelectTrigger size="sm" className="h-8 w-full text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {READ_APPROVAL_ITEMS.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      <div className="flex flex-col gap-1.5 border-t pt-3">
        <Label className="text-xs">Default project</Label>
        <Select
          items={projectSelectItems}
          value={projectSelectValue}
          onValueChange={(value) => {
            if (!value || value === "__none__") {
              setCustomProjectMode(false);
              setDefaultCwd("");
              return;
            }
            if (value === "__custom__") {
              setCustomProjectMode(true);
              return;
            }
            const chosen = projects.find((project) => project.id === value);
            if (chosen) {
              setCustomProjectMode(false);
              setDefaultCwd(chosen.cwd);
            }
          }}
        >
          <SelectTrigger size="sm" className="h-8 w-full text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {projectSelectItems.map((item) => (
              <SelectItem key={item.value} value={item.value}>
                {item.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {customProjectMode && (
          <Input
            value={defaultCwd}
            onChange={(e) => setDefaultCwd(e.target.value)}
            placeholder="Directory path (e.g. /workspace/my-app)"
            className="h-8 font-mono text-xs"
          />
        )}
        {matchedProject && (
          <span className="truncate font-mono text-[11px] text-muted-foreground">
            {matchedProject.cwd}
          </span>
        )}
      </div>

      <Collapsible defaultOpen={hasAdvancedOverrides}>
        <CollapsibleTrigger className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
          <ChevronRightIcon className="size-3.5 transition-transform in-data-open:rotate-90" />
          Advanced auth &amp; API overrides
        </CollapsibleTrigger>
        <CollapsibleContent className="mt-3 flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <Label className="text-xs">Authentication</Label>
            <Select
              items={AUTH_TYPE_ITEMS}
              value={authType}
              onValueChange={(v) => v && setAuthType(v as SiteProfile["auth"]["type"])}
            >
              <SelectTrigger size="sm" className="h-8 w-full text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {AUTH_TYPE_ITEMS.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {authType === "same-origin-cookies" && (
            <div className="grid grid-cols-2 gap-2">
              <div className="flex flex-col gap-1">
                <Label className="text-[11px]">CSRF Cookie (optional)</Label>
                <Input
                  value={csrfCookieName}
                  onChange={(e) => setCsrfCookieName(e.target.value)}
                  placeholder="XSRF-TOKEN"
                  className="h-8 font-mono text-xs"
                />
              </div>
              <div className="flex flex-col gap-1">
                <Label className="text-[11px]">CSRF Header (optional)</Label>
                <Input
                  value={csrfHeaderName}
                  onChange={(e) => setCsrfHeaderName(e.target.value)}
                  placeholder="X-XSRF-TOKEN"
                  className="h-8 font-mono text-xs"
                />
              </div>
            </div>
          )}

          {(authType === "local-storage-bearer" || authType === "session-storage-bearer") && (
            <div className="grid grid-cols-2 gap-2">
              <div className="flex flex-col gap-1">
                <Label className="text-[11px]">Storage Key</Label>
                <Input
                  value={storageKey}
                  onChange={(e) => setStorageKey(e.target.value)}
                  placeholder="token"
                  className="h-8 font-mono text-xs"
                />
              </div>
              <div className="flex flex-col gap-1">
                <Label className="text-[11px]">JSON Path (optional)</Label>
                <Input
                  value={jsonPath}
                  onChange={(e) => setJsonPath(e.target.value)}
                  placeholder="session.access_token"
                  className="h-8 font-mono text-xs"
                />
              </div>
              <div className="flex flex-col gap-1">
                <Label className="text-[11px]">Header</Label>
                <Input
                  value={headerName}
                  onChange={(e) => setHeaderName(e.target.value)}
                  className="h-8 font-mono text-xs"
                />
              </div>
              <div className="flex flex-col gap-1">
                <Label className="text-[11px]">Prefix</Label>
                <Input
                  value={prefix}
                  onChange={(e) => setPrefix(e.target.value)}
                  className="h-8 font-mono text-xs"
                />
              </div>
            </div>
          )}

          <div className="flex flex-col gap-2">
            <Label className="text-xs">API base path</Label>
            <Select
              items={API_BASE_ITEMS}
              value={apiBaseMode}
              onValueChange={(v) => v && setApiBaseMode(v as "auto" | "static")}
            >
              <SelectTrigger size="sm" className="h-8 w-full text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {API_BASE_ITEMS.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {apiBaseMode === "static" && (
              <Input
                value={staticPath}
                onChange={(e) => setStaticPath(e.target.value)}
                placeholder="/api/v1"
                className="h-8 font-mono text-xs"
              />
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <Label className="text-xs">Read-only POST path patterns (optional, one per line)</Label>
            <Textarea
              value={readOnlyPosts}
              onChange={(e) => setReadOnlyPosts(e.target.value)}
              placeholder="/api/*/search"
              className="min-h-14 font-mono text-xs"
            />
          </div>
        </CollapsibleContent>
      </Collapsible>

      <div className="flex justify-end gap-2 border-t pt-3">
        <Button size="sm" variant="secondary" onClick={onCancel}>
          Cancel
        </Button>
        <Button size="sm" onClick={submit}>
          Save site
        </Button>
      </div>
    </div>
  );
}
