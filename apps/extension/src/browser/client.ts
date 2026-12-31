import type { SiteAuthConfig } from "@/sites/types";
import type {
  BackgroundRequest,
  BridgeResponse,
  ConsoleEntry,
  ContentBridgeRequest,
  FrameInfo,
  HttpRequestResult,
  NetworkEntry,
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
  getTabFrames(tabId: number, auth?: SiteAuthConfig): Promise<FrameInfo[]>;
  snapshotTab(
    tabId: number,
    options?: {
      auth?: SiteAuthConfig;
      maxElementsPerFrame?: number;
      maxTextCharsPerFrame?: number;
    },
  ): Promise<TabSnapshot>;
  sendFrameCommand<T>(tabId: number, frameId: number, command: ContentBridgeRequest): Promise<T>;
  captureScreenshot(tabId: number): Promise<{ dataUrl: string; mimeType: string }>;
  navigateTab(
    tabId: number,
    action: "goto" | "back" | "forward" | "reload",
    url?: string,
  ): Promise<string>;
};

export function createChromeBrowserController(): BrowserController {
  return {
    listTabs: () => callBackground<TabSummary[]>({ type: "bg:list_tabs" }),
    getActiveTab: () => callBackground<TabSummary | null>({ type: "bg:get_active_tab" }),
    getTabFrames: (tabId, auth) =>
      callBackground<FrameInfo[]>({ type: "bg:get_tab_frames", tabId, auth }),
    snapshotTab: (tabId, options) =>
      callBackground<TabSnapshot>({
        type: "bg:snapshot_tab",
        tabId,
        auth: options?.auth,
        maxElementsPerFrame: options?.maxElementsPerFrame,
        maxTextCharsPerFrame: options?.maxTextCharsPerFrame,
      }),
    sendFrameCommand: <T,>(tabId: number, frameId: number, command: ContentBridgeRequest) =>
      callBackground<T>({ type: "bg:frame_command", tabId, frameId, command }),
    captureScreenshot: (tabId) =>
      callBackground<{ dataUrl: string; mimeType: string }>({
        type: "bg:capture_screenshot",
        tabId,
      }),
    navigateTab: (tabId, action, url) =>
      callBackground<string>({ type: "bg:navigate_tab", tabId, action, url }),
  };
}

export type TelemetryPayload = {
  console: ConsoleEntry[];
  network: NetworkEntry[];
};

export type HttpExecutionResult = HttpRequestResult;
