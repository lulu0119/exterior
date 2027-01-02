import { createWebSocketStream } from "@agentclientprotocol/sdk/experimental/ws-client";
import type { Device } from "@exterioragentprotocol/sdk/client";
import { serveMcp, type ServedMcp } from "@exterioragentprotocol/sdk/client/mcp";
import { Button } from "@exterior/ui/button";
import { ExteriorMark } from "@exterior/ui/exterior-mark";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@exterior/ui/tooltip";
import { cn } from "cn";
import { ArrowLeftIcon, MessageSquareIcon, ScrollTextIcon, SettingsIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import { createAcpClient, type AcpClient } from "@/acp/use-acp-runtime";
import {
  clearLocalExteriorSession,
  fetchExteriorDevices,
  formatAuthError,
  getValidExteriorToken,
  isUnauthorizedRelayError,
  openExteriorAgent,
  signInWithExterior,
  signOutExterior,
} from "@/auth/extension-auth";
import { createChromeBrowserController } from "@/browser/client";
import type { TabSummary } from "@/browser/protocol";
import { hasOriginPermission, requestSiteOrigin } from "@/browser/site-permissions";
import { attachBrowserMcpTransport } from "@/mcp/browser-mcp-server";
import { createPermissionGate } from "@/permissions/engine";
import { removeProject, upsertProject, type ProjectConfig } from "@/projects/model";
import {
  defaultExtensionSettings,
  loadExtensionSettings,
  saveExtensionSettings,
  type ExtensionSettings,
} from "@/settings/storage";
import { resolveSiteProfile } from "@/sites/matcher";
import { genericFallbackProfile } from "@/sites/presets";
import type { BrowserPermissionPolicy, LocalPermissionPolicy } from "@/sites/types";
import { AuditPanel } from "./components/audit-panel";
import { ChatPane } from "./components/chat-pane";
import { ConnectView } from "./components/connect-view";
import { PermissionBar, type McpStatus } from "./components/permission-bar";
import { SettingsPanel } from "./components/settings-panel";

type PanelView = "chat" | "audit" | "settings";

type ActiveConnection = {
  acp: AcpClient;
  label: string;
  deviceId: string;
  agentName: string;
  workingDirectory: string;
};

export function App() {
  const browser = useMemo(() => createChromeBrowserController(), []);
  const permissions = useMemo(() => createPermissionGate(), []);

  const [settings, setSettings] = useState<ExtensionSettings>(() => defaultExtensionSettings());
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [view, setView] = useState<PanelView>("chat");
  const [addSiteTrigger, setAddSiteTrigger] = useState(0);

  const [authPhase, setAuthPhase] = useState<"checking" | "signed-out" | "signed-in">("checking");
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState("");

  const [devices, setDevices] = useState<Device[]>([]);
  const [devicesPhase, setDevicesPhase] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [devicesError, setDevicesError] = useState("");

  const [activeTab, setActiveTab] = useState<TabSummary | null>(null);
  const [lockedTab, setLockedTab] = useState<TabSummary | null>(null);
  const [siteAccessGranted, setSiteAccessGranted] = useState<boolean>(true);
  const [grantBusy, setGrantBusy] = useState(false);
  const [attachedTabId, setAttachedTabId] = useState<number | null>(null);

  const [connection, setConnection] = useState<ActiveConnection | null>(null);
  const [connectBusy, setConnectBusy] = useState(false);
  const [connectError, setConnectError] = useState("");
  const [mcpStatus, setMcpStatus] = useState<McpStatus>("disconnected");

  const servedMcpRef = useRef<ServedMcp | null>(null);
  const connectionRef = useRef<ActiveConnection | null>(null);
  const settingsRef = useRef(settings);
  const boundTabRef = useRef<TabSummary | null>(null);

  const boundTab = lockedTab ?? activeTab;
  const matchedProfile = useMemo(
    () => resolveSiteProfile(boundTab?.url ?? "", settings.siteProfiles),
    [boundTab?.url, settings.siteProfiles],
  );
  const isCustomProfile = matchedProfile.id !== genericFallbackProfile.id;

  const localPolicy = useStore(permissions.store, (state) => state.localPolicy);
  const browserPolicy = useStore(permissions.store, (state) => state.browserPolicy);
  const sessionAllowCount = useStore(permissions.store, (state) => state.sessionAllowKeys.length);
  const auditCount = useStore(permissions.store, (state) => state.auditLog.length);
  const pendingBrowserCount = useStore(
    permissions.store,
    (state) => state.pendingBrowserApprovals.length,
  );

  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  useEffect(() => {
    boundTabRef.current = boundTab;
  }, [boundTab]);

  useEffect(() => {
    connectionRef.current = connection;
  }, [connection]);

  useEffect(() => {
    void loadExtensionSettings().then((loaded) => {
      setSettings(loaded);
      permissions.setLocalPolicy(loaded.localPolicy);
      permissions.setBrowserPolicy(loaded.browserPolicy);
      permissions.setApproveReads(loaded.approveReads);
      setSettingsLoaded(true);
    });
  }, [permissions]);

  const refreshActiveTab = useCallback(async () => {
    try {
      const tab = await browser.getActiveTab();
      setActiveTab(tab);
      setLockedTab((current) => {
        if (!current) return null;
        return tab && tab.tabId === current.tabId ? tab : current;
      });
    } catch {
      setActiveTab(null);
    }
  }, [browser]);

  const refreshDebuggerStatus = useCallback(async () => {
    try {
      const status = await browser.getDebuggerStatus();
      setAttachedTabId(status.attachedTabId);
    } catch {
      setAttachedTabId(null);
    }
  }, [browser]);

  const refreshSiteAccess = useCallback(async () => {
    const targetUrl = boundTabRef.current?.url;
    if (!targetUrl || settingsRef.current.siteAccessMode !== "allowed-sites") {
      setSiteAccessGranted(true);
      return;
    }
    try {
      const granted = await hasOriginPermission(targetUrl);
      setSiteAccessGranted(granted);
    } catch {
      setSiteAccessGranted(true);
    }
  }, []);

  const previousProfileIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!settingsLoaded) return;
    const previousId = previousProfileIdRef.current;
    previousProfileIdRef.current = matchedProfile.id;
    if (previousId === matchedProfile.id) return;

    if (isCustomProfile) {
      permissions.setLocalPolicy(matchedProfile.defaultLocalPolicy);
      permissions.setBrowserPolicy(matchedProfile.defaultBrowserPolicy);
      connectionRef.current?.acp.reapplyLocalPolicy(matchedProfile.defaultLocalPolicy);
    } else if (previousId !== null) {
      permissions.setLocalPolicy(settingsRef.current.localPolicy);
      permissions.setBrowserPolicy(settingsRef.current.browserPolicy);
      connectionRef.current?.acp.reapplyLocalPolicy(settingsRef.current.localPolicy);
    }
  }, [
    settingsLoaded,
    isCustomProfile,
    matchedProfile.id,
    matchedProfile.defaultLocalPolicy,
    matchedProfile.defaultBrowserPolicy,
    permissions,
  ]);

  useEffect(() => {
    if (!settingsLoaded) return;
    void refreshSiteAccess();
    void refreshDebuggerStatus();
  }, [settingsLoaded, boundTab?.url, boundTab?.tabId, settings.siteAccessMode, settings.browserMode, auditCount, refreshSiteAccess, refreshDebuggerStatus]);

  useEffect(() => {
    if (typeof chrome === "undefined") return;
    const onPermsChange = () => void refreshSiteAccess();
    const onDetach = () => void refreshDebuggerStatus();
    chrome.permissions?.onAdded?.addListener(onPermsChange);
    chrome.permissions?.onRemoved?.addListener(onPermsChange);
    chrome.debugger?.onDetach?.addListener(onDetach);
    return () => {
      chrome.permissions?.onAdded?.removeListener(onPermsChange);
      chrome.permissions?.onRemoved?.removeListener(onPermsChange);
      chrome.debugger?.onDetach?.removeListener(onDetach);
    };
  }, [refreshSiteAccess, refreshDebuggerStatus]);

  useEffect(() => {
    void refreshActiveTab();
    if (typeof chrome === "undefined" || !chrome.tabs) return;
    const onTabChange = () => void refreshActiveTab();
    const onTabRemoved = (tabId: number) => {
      setLockedTab((current) => (current?.tabId === tabId ? null : current));
      void refreshActiveTab();
    };
    chrome.tabs.onActivated.addListener(onTabChange);
    chrome.tabs.onUpdated.addListener(onTabChange);
    chrome.tabs.onRemoved.addListener(onTabRemoved);
    return () => {
      chrome.tabs.onActivated.removeListener(onTabChange);
      chrome.tabs.onUpdated.removeListener(onTabChange);
      chrome.tabs.onRemoved.removeListener(onTabRemoved);
    };
  }, [refreshActiveTab]);

  const refreshAuth = useCallback(async (cfg: ExtensionSettings) => {
    if (!cfg.clientId.trim()) {
      setAuthPhase("signed-out");
      setAuthError("");
      return;
    }
    setAuthPhase("checking");
    setAuthError("");
    try {
      const token = await getValidExteriorToken({
        relayUrl: cfg.relayUrl,
        clientId: cfg.clientId,
      });
      setAuthPhase(token ? "signed-in" : "signed-out");
    } catch {
      setAuthPhase("signed-out");
    }
  }, []);

  useEffect(() => {
    if (!settingsLoaded) return;
    void refreshAuth(settings);
  }, [settingsLoaded, settings.relayUrl, settings.clientId, refreshAuth]);

  const handleUnauthorized = useCallback((error: unknown) => {
    clearLocalExteriorSession({
      relayUrl: settingsRef.current.relayUrl,
      clientId: settingsRef.current.clientId,
    });
    setDevices([]);
    setDevicesPhase("idle");
    setDevicesError("");
    setAuthPhase("signed-out");
    setAuthError(formatAuthError(error));
  }, []);

  const refreshDevices = useCallback(async () => {
    if (authPhase !== "signed-in") return;
    setDevicesPhase("loading");
    setDevicesError("");
    try {
      const list = await fetchExteriorDevices(
        { relayUrl: settingsRef.current.relayUrl, clientId: settingsRef.current.clientId },
        AbortSignal.timeout(15_000),
      );
      setDevices(list);
      setDevicesPhase("ready");
    } catch (error) {
      if (isUnauthorizedRelayError(error)) {
        handleUnauthorized(error);
        return;
      }
      setDevicesPhase("error");
      setDevicesError(formatAuthError(error, "Could not load your devices."));
    }
  }, [authPhase, handleUnauthorized]);

  useEffect(() => {
    if (authPhase === "signed-in") {
      void refreshDevices();
    } else {
      setDevices([]);
      setDevicesPhase("idle");
      setDevicesError("");
    }
  }, [authPhase, refreshDevices]);

  const teardownMcp = useCallback(() => {
    servedMcpRef.current?.close();
    servedMcpRef.current = null;
    setMcpStatus("disconnected");
  }, []);

  useEffect(() => {
    return () => {
      permissions.cancelPendingApprovals();
      teardownMcp();
      connectionRef.current?.acp.disconnect();
    };
  }, [permissions, teardownMcp]);

  const getTargetTab = useCallback(async () => {
    const current = boundTabRef.current ?? (await browser.getActiveTab());
    if (!current) {
      throw new Error("No inspectable HTTP/HTTPS tab is active.");
    }
    const profile = resolveSiteProfile(current.url, settingsRef.current.siteProfiles);
    return { tab: current, profile };
  }, [browser]);

  const openBrowserMcpEndpoint = useCallback(
    async (accessToken: string, signal?: AbortSignal) => {
      teardownMcp();
      setMcpStatus("connecting");
      try {
        const served = await serveMcp(
          settingsRef.current.relayUrl,
          accessToken,
          (transport) => {
            attachBrowserMcpTransport(
              {
                browser,
                permissions,
                getTargetTab,
                getSiteProfiles: () => settingsRef.current.siteProfiles,
                getBrowserMode: () => settingsRef.current.browserMode,
              },
              transport,
            );
          },
          signal,
        );
        servedMcpRef.current = served;
        setMcpStatus("ready");
        void served.closed.then(() => {
          if (servedMcpRef.current === served) {
            servedMcpRef.current = null;
            setMcpStatus("disconnected");
          }
        });
        return served;
      } catch (error) {
        setMcpStatus("error");
        throw error;
      }
    },
    [browser, permissions, getTargetTab, teardownMcp],
  );

  const releaseEnhanced = useCallback(async () => {
    await browser.detachDebugger().catch(() => undefined);
    setAttachedTabId(null);
  }, [browser]);

  const handleSaveSettings = useCallback(
    async (next: ExtensionSettings) => {
      const prevMode = settingsRef.current.browserMode;
      const prevSiteAccess = settingsRef.current.siteAccessMode;
      setSettings(next);
      await saveExtensionSettings(next);
      if (prevMode === "enhanced" && next.browserMode !== "enhanced") {
        await releaseEnhanced();
      }
      if (prevSiteAccess !== next.siteAccessMode) {
        await browser.syncSiteAccess(next.siteAccessMode).catch(() => undefined);
        await refreshSiteAccess();
      }
    },
    [browser, refreshSiteAccess, releaseEnhanced],
  );

  const handleGrantCurrentSite = useCallback(async () => {
    const targetUrl = boundTabRef.current?.url;
    if (!targetUrl) return;
    setGrantBusy(true);
    try {
      const granted = await requestSiteOrigin(targetUrl);
      if (granted) {
        await browser.syncSiteAccess(settingsRef.current.siteAccessMode).catch(() => undefined);
      }
      await refreshSiteAccess();
    } finally {
      setGrantBusy(false);
    }
  }, [browser, refreshSiteAccess]);

  const handleSaveRelay = useCallback(
    async (relayUrl: string, clientId: string) => {
      setAuthError("");
      setConnectError("");
      await handleSaveSettings({
        ...settingsRef.current,
        relayUrl,
        clientId,
      });
    },
    [handleSaveSettings],
  );

  const handleLocalPolicyChange = useCallback(
    (policy: LocalPermissionPolicy) => {
      permissions.setLocalPolicy(policy);
      connectionRef.current?.acp.reapplyLocalPolicy(policy);
      void handleSaveSettings({ ...settingsRef.current, localPolicy: policy });
    },
    [permissions, handleSaveSettings],
  );

  const handleBrowserPolicyChange = useCallback(
    (policy: BrowserPermissionPolicy) => {
      permissions.setBrowserPolicy(policy);
      if (policy === "read-only" && settingsRef.current.browserMode === "enhanced") {
        void releaseEnhanced();
      }
      void handleSaveSettings({ ...settingsRef.current, browserPolicy: policy });
    },
    [permissions, handleSaveSettings, releaseEnhanced],
  );

  const handleDisconnect = useCallback(() => {
    permissions.cancelPendingApprovals();
    teardownMcp();
    void releaseEnhanced();
    connectionRef.current?.acp.disconnect();
    setConnection(null);
    setView("chat");
  }, [permissions, teardownMcp, releaseEnhanced]);

  const handleSignIn = useCallback(async () => {
    setAuthBusy(true);
    setAuthError("");
    try {
      await signInWithExterior({
        relayUrl: settingsRef.current.relayUrl,
        clientId: settingsRef.current.clientId,
      });
      setAuthPhase("signed-in");
    } catch (error) {
      setAuthError(formatAuthError(error, "Sign-in failed."));
    } finally {
      setAuthBusy(false);
    }
  }, []);

  const handleSignOut = useCallback(async () => {
    permissions.cancelPendingApprovals();
    teardownMcp();
    void releaseEnhanced();
    connectionRef.current?.acp.disconnect();
    setConnection(null);
    setAuthError("");
    setConnectError("");
    await signOutExterior({
      relayUrl: settingsRef.current.relayUrl,
      clientId: settingsRef.current.clientId,
    });
    setAuthPhase("signed-out");
    setView("chat");
  }, [permissions, teardownMcp]);

  const handleAddProject = useCallback(
    async (project: ProjectConfig) => {
      const next = upsertProject(settingsRef.current.projects, project);
      await handleSaveSettings({
        ...settingsRef.current,
        projects: next.projects,
        activeProjectId: next.activeProjectId,
      });
    },
    [handleSaveSettings],
  );

  const handleDeleteProject = useCallback(
    async (projectId: string) => {
      const next = removeProject(
        settingsRef.current.projects,
        projectId,
        settingsRef.current.activeProjectId,
      );
      await handleSaveSettings({
        ...settingsRef.current,
        projects: next.projects,
        activeProjectId: next.activeProjectId,
      });
    },
    [handleSaveSettings],
  );

  const handleConnectAgent = useCallback(
    async (device: Device, agentName: string) => {
      setConnectBusy(true);
      setConnectError("");
      try {
        connectionRef.current?.acp.disconnect();
        teardownMcp();

        const opened = await openExteriorAgent(
          { relayUrl: settingsRef.current.relayUrl, clientId: settingsRef.current.clientId },
          { deviceId: device.id, agentName },
          AbortSignal.timeout(20_000),
        );

        await openBrowserMcpEndpoint(opened.accessToken, AbortSignal.timeout(15_000));

        let initialUrl: string | undefined = opened.url;
        const activeProject = settingsRef.current.projects.find(
          (project) => project.id === settingsRef.current.activeProjectId,
        );
        const targetCwd =
          matchedProfile.defaultCwd.trim() || activeProject?.cwd || device.workingDirectory;

        const acp = createAcpClient({
          defaultCwd: targetCwd,
          getLocalPolicy: () => permissions.store.getState().localPolicy,
          getMcpServers: () => {
            const served = servedMcpRef.current;
            if (!served) return [];
            return [
              {
                type: "http",
                name: "browser",
                url: served.url,
                headers: served.headers,
              },
            ];
          },
          transformOutgoingPrompt: async (blocks) => {
            const current = boundTabRef.current;
            if (!current) return blocks;
            const site = resolveSiteProfile(current.url, settingsRef.current.siteProfiles);
            const contextHeader = [
              "[Browser Context]",
              `Site: ${site.name}`,
              `URL: ${current.url}`,
              `Title: ${current.title}`,
              "Use the browser MCP tools (browser_snapshot, browser_http_request, etc.) when inspecting or acting on this page.",
            ].join("\n");
            return [{ type: "text", text: contextHeader }, ...blocks];
          },
          openStream: async (signal) => {
            if (initialUrl) {
              const url = initialUrl;
              initialUrl = undefined;
              return createWebSocketStream(url);
            }
            const next = await openExteriorAgent(
              { relayUrl: settingsRef.current.relayUrl, clientId: settingsRef.current.clientId },
              { deviceId: device.id, agentName },
              AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
            );
            if (!servedMcpRef.current) {
              await openBrowserMcpEndpoint(next.accessToken, signal).catch(() => undefined);
            }
            return createWebSocketStream(next.url);
          },
        });

        await acp.connect();
        if (!acp.store.getState().httpMcpSupported) {
          setMcpStatus("unsupported");
        }

        const nextConnection: ActiveConnection = {
          acp,
          label: `${agentName} · ${device.hostname}`,
          deviceId: device.id,
          agentName,
          workingDirectory: device.workingDirectory,
        };
        setConnection(nextConnection);

        await handleSaveSettings({
          ...settingsRef.current,
          lastDeviceId: device.id,
          lastAgentName: agentName,
        });

        await acp.createSession(targetCwd);
        setView("chat");
      } catch (error) {
        if (isUnauthorizedRelayError(error)) {
          handleUnauthorized(error);
          return;
        }
        setConnectError(formatAuthError(error, "Could not connect to agent."));
      } finally {
        setConnectBusy(false);
      }
    },
    [
      teardownMcp,
      openBrowserMcpEndpoint,
      permissions,
      handleSaveSettings,
      handleUnauthorized,
      matchedProfile.defaultCwd,
    ],
  );

  return (
    <TooltipProvider>
      <div className="flex h-dvh min-h-0 flex-col bg-background text-foreground">
        <header className="flex h-11 shrink-0 items-center justify-between gap-2 border-b px-3">
          <div className="flex min-w-0 items-center gap-2">
            {!connection && view === "settings" ? (
              <Button size="xs" variant="ghost" onClick={() => setView("chat")}>
                <ArrowLeftIcon className="size-3.5" />
                Back
              </Button>
            ) : (
              <>
                <ExteriorMark className="size-5 shrink-0" />
                <span className="truncate text-sm font-semibold">Exterior</span>
              </>
            )}
          </div>

          {connection ? (
            <nav className="flex shrink-0 items-center gap-0.5">
              <NavButton
                active={view === "chat"}
                label={pendingBrowserCount > 0 ? `Chat (${pendingBrowserCount} pending)` : "Chat"}
                badge={pendingBrowserCount > 0 ? pendingBrowserCount : undefined}
                badgeTone="warning"
                onClick={() => setView("chat")}
              >
                <MessageSquareIcon className="size-3.5" />
              </NavButton>
              <NavButton
                active={view === "audit"}
                label={auditCount > 0 ? `Audit (${auditCount})` : "Audit"}
                badge={auditCount > 0 ? auditCount : undefined}
                onClick={() => setView("audit")}
              >
                <ScrollTextIcon className="size-3.5" />
              </NavButton>
              <NavButton
                active={view === "settings"}
                label="Settings"
                onClick={() => setView("settings")}
              >
                <SettingsIcon className="size-3.5" />
              </NavButton>
            </nav>
          ) : (
            view !== "settings" && (
              <Button
                size="xs"
                variant="ghost"
                className="text-muted-foreground"
                onClick={() => setView("settings")}
              >
                <SettingsIcon className="size-3.5" />
                Settings
              </Button>
            )
          )}
        </header>

        {connection && view === "chat" && (
          <PermissionBar
            boundTab={boundTab}
            activeTab={activeTab}
            isCustomProfile={isCustomProfile}
            locked={lockedTab !== null}
            mcpStatus={mcpStatus}
            browserMode={settings.browserMode}
            enhancedAttached={Boolean(boundTab && attachedTabId === boundTab.tabId)}
            needsSiteGrant={
              settings.browserMode === "standard" &&
              settings.siteAccessMode === "allowed-sites" &&
              Boolean(boundTab) &&
              !siteAccessGranted
            }
            grantBusy={grantBusy}
            localPolicy={localPolicy}
            browserPolicy={browserPolicy}
            sessionAllowCount={sessionAllowCount}
            onToggleLock={() => setLockedTab((current) => (current ? null : activeTab))}
            onBindActiveTab={() => setLockedTab(activeTab)}
            onGrantCurrentSite={() => void handleGrantCurrentSite()}
            onDetachEnhanced={() => void releaseEnhanced()}
            onLocalPolicyChange={handleLocalPolicyChange}
            onBrowserPolicyChange={handleBrowserPolicyChange}
            onClearSessionAllows={() => permissions.clearSessionAllows()}
            onSaveCurrentSite={() => {
              setAddSiteTrigger((count) => count + 1);
              setView("settings");
            }}
            onRefreshTab={() => void refreshActiveTab()}
          />
        )}

        {view === "settings" ? (
          <SettingsPanel
            settings={settings}
            activeTab={boundTab}
            browser={browser}
            addSiteTrigger={addSiteTrigger}
            connectedLabel={connection?.label ?? null}
            authPhase={authPhase}
            permissions={permissions}
            onSaveSettings={handleSaveSettings}
            onDisconnect={handleDisconnect}
            onSignOut={handleSignOut}
          />
        ) : !connection ? (
          <ConnectView
            settings={settings}
            authPhase={authPhase}
            authBusy={authBusy}
            authError={authError}
            devices={devices}
            devicesPhase={devicesPhase}
            devicesError={devicesError}
            connectBusy={connectBusy}
            connectError={connectError}
            onSaveRelay={handleSaveRelay}
            onSignIn={handleSignIn}
            onSignOut={handleSignOut}
            onRefreshDevices={() => void refreshDevices()}
            onConnectAgent={handleConnectAgent}
          />
        ) : view === "audit" ? (
          <AuditPanel permissions={permissions} />
        ) : (
          <ChatPane
            acp={connection.acp}
            agentLabel={connection.label}
            defaultCwd={connection.workingDirectory}
            projects={settings.projects}
            profile={matchedProfile}
            currentUrl={boundTab?.url ?? ""}
            permissions={permissions}
            onAddProject={handleAddProject}
            onDeleteProject={handleDeleteProject}
          />
        )}
      </div>
    </TooltipProvider>
  );
}

function NavButton({
  active,
  label,
  badge,
  badgeTone = "neutral",
  onClick,
  children,
}: {
  active: boolean;
  label: string;
  badge?: number;
  badgeTone?: "neutral" | "warning";
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="xs"
            variant={active ? "secondary" : "ghost"}
            aria-label={label}
            className={cn(
              "h-7 gap-1 px-2 text-xs",
              !active && "text-muted-foreground hover:text-foreground",
            )}
            onClick={onClick}
          />
        }
      >
        {children}
        {badge !== undefined && (
          <span
            className={cn(
              "rounded-full px-1 font-mono text-[10px] leading-4",
              badgeTone === "warning"
                ? "bg-amber-500/15 text-amber-700 dark:text-amber-400"
                : "bg-muted text-muted-foreground",
            )}
          >
            {badge > 99 ? "99+" : badge}
          </span>
        )}
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}
