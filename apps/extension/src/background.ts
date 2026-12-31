import type {
  BackgroundRequest,
  BridgeResponse,
  ContentBridgeRequest,
  FrameInfo,
  FrameSnapshot,
  TabSnapshot,
  TabSummary,
} from "./browser/protocol";

if (chrome.sidePanel?.setPanelBehavior) {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => undefined);
}

function isInspectableUrl(url: string | undefined): url is string {
  return Boolean(url && (url.startsWith("http://") || url.startsWith("https://")));
}

async function ensureContentBridge(tabId: number): Promise<void> {
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    files: ["content-bridge.js"],
  });
}

async function sendToFrame<T>(
  tabId: number,
  frameId: number,
  command: ContentBridgeRequest,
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
    if (message.includes("Receiving end does not exist") || message.includes("Could not establish connection")) {
      await ensureContentBridge(tabId);
      return await sendOnce();
    }
    throw error;
  }
}

async function discoverSameOriginFrames(tabId: number): Promise<{ frameId: number; url: string; origin: string; isTop: boolean }[]> {
  const results = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: () => ({
      url: window.location.href,
      origin: window.location.origin,
      isTop: window === window.top,
    }),
  });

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

async function getTabFrames(tabId: number, auth?: Extract<BackgroundRequest, { type: "bg:get_tab_frames" }>["auth"]): Promise<FrameInfo[]> {
  const discovered = await discoverSameOriginFrames(tabId);
  const infos: FrameInfo[] = [];

  for (const frame of discovered) {
    try {
      const info = await sendToFrame<Omit<FrameInfo, "frameId">>(tabId, frame.frameId, {
        type: "page:info",
        auth,
      });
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

async function snapshotTab(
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
        sendToFrame<Omit<FrameInfo, "frameId">>(request.tabId, frame.frameId, {
          type: "page:info",
          auth: request.auth,
        }),
        sendToFrame<FrameSnapshot>(request.tabId, frame.frameId, {
          type: "page:snapshot",
          framePrefix,
          maxElements: request.maxElementsPerFrame,
          maxTextChars: request.maxTextCharsPerFrame,
        }),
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
    url: top.url,
    origin: discovered[0]!.origin,
    title: top.title,
    frames,
    observedApiPaths: Array.from(observedPaths),
    authPresent,
    ...(detectedAuth ? { detectedAuth } : {}),
  };
}

async function navigateTab(request: Extract<BackgroundRequest, { type: "bg:navigate_tab" }>): Promise<string> {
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

async function captureScreenshot(tabId: number): Promise<{ dataUrl: string; mimeType: string }> {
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

async function handleBackgroundRequest(request: BackgroundRequest): Promise<unknown> {
  switch (request.type) {
    case "bg:list_tabs":
      return listTabs();
    case "bg:get_active_tab":
      return getActiveTab();
    case "bg:get_tab_frames":
      return getTabFrames(request.tabId, request.auth);
    case "bg:snapshot_tab":
      return snapshotTab(request);
    case "bg:frame_command":
      return sendToFrame(request.tabId, request.frameId ?? 0, request.command);
    case "bg:capture_screenshot":
      return captureScreenshot(request.tabId);
    case "bg:navigate_tab":
      return navigateTab(request);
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
