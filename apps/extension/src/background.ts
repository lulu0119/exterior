import { createCdpDriver } from "./browser/cdp-driver";
import type {
  BackgroundRequest,
  BridgeResponse,
  ContentBridgeRequest,
  FrameInfo,
  FrameSnapshot,
  SiteAccessMode,
  TabSnapshot,
  TabSummary,
} from "./browser/protocol";
import { syncDynamicContentScripts } from "./browser/site-permissions";
import { loadExtensionSettings } from "./settings/storage";

const cdpDriver = createCdpDriver();

if (chrome.sidePanel?.setPanelBehavior) {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => undefined);
}

function isInspectableUrl(url: string | undefined): url is string {
  return Boolean(url && (url.startsWith("http://") || url.startsWith("https://")));
}

function formatScriptingAccessError(error: unknown, url?: string): Error {
  const raw = error instanceof Error ? error.message : String(error);
  const isPermissionError =
    raw.includes("Cannot access contents of") ||
    raw.includes("Cannot access a chrome://") ||
    raw.includes("must request permission") ||
    raw.includes("The extensions gallery cannot be scripted");
  if (!isPermissionError) {
    return error instanceof Error ? error : new Error(raw);
  }
  let host = "this site";
  if (url) {
    try {
      host = new URL(url).host;
    } catch {
      host = "this site";
    }
  }
  return new Error(
    `Access is not allowed for ${host}. Click "Allow" in Exterior or update Website access in Settings.`,
  );
}

async function ensureContentScriptsInjected(tabId: number, tabUrl?: string): Promise<void> {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ["page-observer.js"],
      world: "MAIN",
    });
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ["content-bridge.js"],
    });
  } catch (error) {
    throw formatScriptingAccessError(error, tabUrl);
  }
}

async function sendToFrame<T>(
  tabId: number,
  frameId: number,
  command: ContentBridgeRequest,
  tabUrl?: string,
): Promise<T> {
  const sendOnce = async () => {
    const response = (await chrome.tabs.sendMessage(tabId, command, {
      frameId,
    })) as BridgeResponse<T> | undefined;
    if (!response) throw new Error("The page did not respond.");
    if (!response.ok) throw new Error(response.error);
    return response.data;
  };

  try {
    return await sendOnce();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (
      message.includes("Receiving end does not exist") ||
      message.includes("Could not establish connection")
    ) {
      await ensureContentScriptsInjected(tabId, tabUrl);
      return await sendOnce();
    }
    throw error;
  }
}

async function discoverSameOriginFrames(
  tabId: number,
): Promise<{ frameId: number; url: string; origin: string; isTop: boolean }[]> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  let results: chrome.scripting.InjectionResult<{ url: string; origin: string; isTop: boolean }>[];
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => ({
        url: window.location.href,
        origin: window.location.origin,
        isTop: window === window.top,
      }),
    });
  } catch (error) {
    throw formatScriptingAccessError(error, tab?.url);
  }

  const frames = results
    .flatMap((item) => {
      if (!item.result) return [];
      return [
        {
          frameId: item.frameId,
          url: item.result.url,
          origin: item.result.origin,
          isTop: item.result.isTop,
        },
      ];
    })
    .filter((frame) => isInspectableUrl(frame.url));

  const topFrame = frames.find((frame) => frame.isTop) ?? frames[0];
  if (!topFrame) return [];

  return frames
    .filter((frame) => frame.origin === topFrame.origin)
    .sort((a, b) => (a.isTop === b.isTop ? a.frameId - b.frameId : a.isTop ? -1 : 1));
}

async function listTabs(): Promise<TabSummary[]> {
  const tabs = await chrome.tabs.query({});
  return tabs
    .filter((tab): tab is chrome.tabs.Tab & { id: number; url: string } =>
      typeof tab.id === "number" && isInspectableUrl(tab.url),
    )
    .map((tab) => ({
      tabId: tab.id,
      windowId: tab.windowId,
      active: Boolean(tab.active),
      url: tab.url,
      title: tab.title ?? tab.url,
    }));
}

async function getActiveTab(): Promise<TabSummary | null> {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab || typeof tab.id !== "number" || !isInspectableUrl(tab.url)) return null;
  return {
    tabId: tab.id,
    windowId: tab.windowId,
    active: true,
    url: tab.url,
    title: tab.title ?? tab.url,
  };
}

async function getStandardTabFrames(
  tabId: number,
  auth?: Extract<BackgroundRequest, { type: "bg:get_tab_frames" }>["auth"],
): Promise<FrameInfo[]> {
  const discovered = await discoverSameOriginFrames(tabId);
  const infos: FrameInfo[] = [];

  for (const frame of discovered) {
    try {
      const info = await sendToFrame<Omit<FrameInfo, "frameId">>(
        tabId,
        frame.frameId,
        { type: "page:info", auth },
        frame.url,
      );
      infos.push({ ...info, frameId: frame.frameId });
    } catch {
      infos.push({
        frameId: frame.frameId,
        isTopFrame: frame.isTop,
        url: frame.url,
        origin: frame.origin,
        title: "",
        authPresent: false,
        observedApiPaths: [],
      });
    }
  }
  return infos;
}

async function snapshotStandardTab(
  request: Extract<BackgroundRequest, { type: "bg:snapshot_tab" }>,
): Promise<TabSnapshot> {
  const discovered = await discoverSameOriginFrames(request.tabId);
  if (discovered.length === 0) {
    throw new Error("The selected tab does not contain an inspectable HTTP/HTTPS page.");
  }

  const frames: FrameSnapshot[] = [];
  const observedPaths = new Set<string>();
  let authPresent = false;
  let detectedAuth: FrameInfo["detectedAuth"];

  for (let index = 0; index < discovered.length; index += 1) {
    const frame = discovered[index]!;
    const framePrefix = `f${index}`;
    try {
      const [info, snapshot] = await Promise.all([
        sendToFrame<Omit<FrameInfo, "frameId">>(
          request.tabId,
          frame.frameId,
          { type: "page:info", auth: request.auth },
          frame.url,
        ),
        sendToFrame<FrameSnapshot>(
          request.tabId,
          frame.frameId,
          {
            type: "page:snapshot",
            framePrefix,
            maxChars: request.maxCharsPerFrame,
          },
          frame.url,
        ),
      ]);
      if (info.authPresent) authPresent = true;
      if (!detectedAuth && info.detectedAuth) detectedAuth = info.detectedAuth;
      for (const path of info.observedApiPaths) observedPaths.add(path);
      frames.push({ ...snapshot, frameId: frame.frameId, isTopFrame: frame.isTop });
    } catch {
      continue;
    }
  }

  const top = frames[0] ?? {
    url: discovered[0]!.url,
    title: "",
  };

  return {
    tabId: request.tabId,
    mode: "standard",
    url: top.url,
    origin: discovered[0]!.origin,
    title: top.title,
    frames,
    observedApiPaths: Array.from(observedPaths),
    authPresent,
    ...(detectedAuth ? { detectedAuth } : {}),
  };
}

async function navigateTab(
  request: Extract<BackgroundRequest, { type: "bg:navigate_tab" }>,
): Promise<string> {
  switch (request.action) {
    case "goto":
      if (!request.url) throw new Error("Navigation URL is required.");
      await chrome.tabs.update(request.tabId, { url: request.url });
      return `Navigated tab to ${request.url}.`;
    case "back":
      await chrome.tabs.goBack(request.tabId);
      return "Navigated back.";
    case "forward":
      await chrome.tabs.goForward(request.tabId);
      return "Navigated forward.";
    case "reload":
      await chrome.tabs.reload(request.tabId);
      return "Reloaded tab.";
  }
}

async function captureStandardScreenshot(
  tabId: number,
): Promise<{ dataUrl: string; mimeType: string }> {
  const tab = await chrome.tabs.get(tabId);
  if (!tab.active) {
    await chrome.tabs.update(tabId, { active: true });
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
    format: "jpeg",
    quality: 80,
  });
  return { dataUrl, mimeType: "image/jpeg" };
}

async function syncScriptsFromStoredSettings(overrideMode?: SiteAccessMode): Promise<void> {
  const mode = overrideMode ?? (await loadExtensionSettings()).siteAccessMode;
  await syncDynamicContentScripts(mode);
}

void syncScriptsFromStoredSettings().catch(() => undefined);

if (chrome.permissions?.onAdded) {
  chrome.permissions.onAdded.addListener(() => {
    void syncScriptsFromStoredSettings().catch(() => undefined);
  });
}
if (chrome.permissions?.onRemoved) {
  chrome.permissions.onRemoved.addListener(() => {
    void syncScriptsFromStoredSettings().catch(() => undefined);
  });
}
if (chrome.tabs?.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    void cdpDriver.detach(tabId);
  });
}

async function handleBackgroundRequest(request: BackgroundRequest): Promise<unknown> {
  switch (request.type) {
    case "bg:list_tabs":
      return listTabs();
    case "bg:get_active_tab":
      return getActiveTab();
    case "bg:get_tab_frames":
      if (request.mode === "enhanced") {
        return cdpDriver.getTabFrames(request.tabId, request.auth);
      }
      return getStandardTabFrames(request.tabId, request.auth);
    case "bg:snapshot_tab":
      if (request.mode === "enhanced") {
        return cdpDriver.snapshotTab(request.tabId, {
          auth: request.auth,
          maxCharsPerFrame: request.maxCharsPerFrame,
        });
      }
      return snapshotStandardTab(request);
    case "bg:frame_command":
      if (request.mode === "enhanced") {
        return cdpDriver.executeFrameCommand(request.tabId, request.frameId ?? 0, request.command);
      }
      return sendToFrame(request.tabId, request.frameId ?? 0, request.command);
    case "bg:capture_screenshot":
      if (request.mode === "enhanced") {
        return cdpDriver.captureScreenshot(request.tabId);
      }
      return captureStandardScreenshot(request.tabId);
    case "bg:navigate_tab":
      return navigateTab(request);
    case "bg:detach_debugger":
      await cdpDriver.detach(request.tabId);
      return null;
    case "bg:get_debugger_status":
      return { attachedTabId: cdpDriver.getAttachedTabId() };
    case "bg:sync_site_access":
      await syncScriptsFromStoredSettings(request.siteAccessMode);
      return null;
  }
}

chrome.runtime.onMessage.addListener((rawMessage, _sender, sendResponse) => {
  const message = rawMessage as BackgroundRequest | undefined;
  if (!message || typeof message.type !== "string" || !message.type.startsWith("bg:")) {
    return false;
  }

  void handleBackgroundRequest(message)
    .then((data) => sendResponse({ ok: true, data } satisfies BridgeResponse))
    .catch((error: unknown) =>
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      } satisfies BridgeResponse),
    );
  return true;
});
