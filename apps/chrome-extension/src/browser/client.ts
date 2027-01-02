import type { SiteAuthConfig } from "@/sites/types";
import type {
  BackgroundRequest,
  BridgeResponse,
  BrowserMode,
  ConsoleEntry,
  ContentBridgeRequest,
  DebuggerStatus,
  FrameInfo,
  HttpRequestResult,
  NetworkEntry,
  SiteAccessMode,
  TabSnapshot,
  TabSummary,
} from "./protocol";

async function callBackground<T>(request: BackgroundRequest): Promise<T> {
  if (typeof chrome === "undefined" || typeof chrome.runtime?.sendMessage !== "function") {
    throw new Error("Browser extension APIs are only available inside the Chrome extension.");
  }
  const response = (await chrome.runtime.sendMessage(request)) as BridgeResponse<T> | undefined;
  if (!response) throw new Error("Extension background service did not respond.");
  if (!response.ok) throw new Error(response.error);
  return response.data;
}

export type BrowserController = {
  listTabs(): Promise<TabSummary[]>;
  getActiveTab(): Promise<TabSummary | null>;
  getTabFrames(tabId: number, auth: SiteAuthConfig | undefined, mode: BrowserMode): Promise<FrameInfo[]>;
  snapshotTab(
    tabId: number,
    options: {
      mode: BrowserMode;
      auth?: SiteAuthConfig;
      maxCharsPerFrame?: number;
    },
  ): Promise<TabSnapshot>;
  sendFrameCommand<T>(
    tabId: number,
    frameId: number,
    command: ContentBridgeRequest,
    mode: BrowserMode,
  ): Promise<T>;
  captureScreenshot(
    tabId: number,
    mode: BrowserMode,
  ): Promise<{ dataUrl: string; mimeType: string }>;
  navigateTab(
    tabId: number,
    action: "goto" | "back" | "forward" | "reload",
    url?: string,
  ): Promise<string>;
  detachDebugger(tabId?: number): Promise<void>;
  getDebuggerStatus(): Promise<DebuggerStatus>;
  syncSiteAccess(siteAccessMode: SiteAccessMode): Promise<void>;
};

export function createChromeBrowserController(): BrowserController {
  return {
    listTabs: () => callBackground<TabSummary[]>({ type: "bg:list_tabs" }),
    getActiveTab: () => callBackground<TabSummary | null>({ type: "bg:get_active_tab" }),
    getTabFrames: (tabId, auth, mode) =>
      callBackground<FrameInfo[]>({ type: "bg:get_tab_frames", tabId, auth, mode }),
    snapshotTab: (tabId, options) =>
      callBackground<TabSnapshot>({
        type: "bg:snapshot_tab",
        tabId,
        mode: options.mode,
        auth: options.auth,
        maxCharsPerFrame: options.maxCharsPerFrame,
      }),
    sendFrameCommand: <T,>(
      tabId: number,
      frameId: number,
      command: ContentBridgeRequest,
      mode: BrowserMode,
    ) => callBackground<T>({ type: "bg:frame_command", tabId, frameId, mode, command }),
    captureScreenshot: (tabId, mode) =>
      callBackground<{ dataUrl: string; mimeType: string }>({
        type: "bg:capture_screenshot",
        tabId,
        mode,
      }),
    navigateTab: (tabId, action, url) =>
      callBackground<string>({ type: "bg:navigate_tab", tabId, action, url }),
    detachDebugger: (tabId) => callBackground<void>({ type: "bg:detach_debugger", tabId }),
    getDebuggerStatus: () => callBackground<DebuggerStatus>({ type: "bg:get_debugger_status" }),
    syncSiteAccess: (siteAccessMode) =>
      callBackground<void>({ type: "bg:sync_site_access", siteAccessMode }),
  };
}

export type TelemetryPayload = {
  console: ConsoleEntry[];
  network: NetworkEntry[];
};

export type HttpExecutionResult = HttpRequestResult;
