import {
  connect,
  ExtensionTransport,
  type Browser,
  type ConsoleMessage,
  type ElementHandle,
  type Frame,
  type HTTPRequest,
  type KeyInput,
  type Page,
  type SerializedAXNode,
} from "puppeteer-core/lib/puppeteer/puppeteer-core-browser.js";
import { sanitizeRequestHeaders, truncateTextByBytes } from "@/sites/matcher";
import type { SiteAuthConfig } from "@/sites/types";
import type {
  ConsoleEntry,
  ContentBridgeRequest,
  FrameInfo,
  FrameSnapshot,
  HttpRequestResult,
  NetworkEntry,
  TabSnapshot,
} from "./protocol";
import { formatPuppeteerAXTree } from "./snapshot-format";

const MAX_TELEMETRY_ENTRIES = 120;
const IDLE_DETACH_MS = 90_000;

type RefTarget = {
  frame: Frame;
  node: SerializedAXNode;
};

type AttachedSession = {
  tabId: number;
  browser: Browser;
  page: Page;
  refs: Map<string, RefTarget>;
  frameIds: Map<number, Frame>;
  consoleLog: ConsoleEntry[];
  networkLog: NetworkEntry[];
  requestStarts: WeakMap<HTTPRequest, number>;
  idleTimer: ReturnType<typeof setTimeout> | null;
};

function isInspectableUrl(url: string): boolean {
  return url.startsWith("http://") || url.startsWith("https://");
}

function mapConsoleLevel(type: string): ConsoleEntry["level"] {
  if (type === "error") return "error";
  if (type === "warning" || type === "warn") return "warn";
  if (type === "info") return "info";
  return "log";
}

function safeOrigin(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function getSameOriginFrames(page: Page): Frame[] {
  const mainFrame = page.mainFrame();
  const topOrigin = safeOrigin(mainFrame.url());
  if (!topOrigin) return [];
  return page.frames().filter((frame) => {
    const url = frame.url();
    return isInspectableUrl(url) && safeOrigin(url) === topOrigin;
  });
}

function readInPageAuthAndFetch(
  request: {
    url: string;
    method: string;
    headers: Record<string, string>;
    body?: string;
    auth: SiteAuthConfig;
    timeoutMs: number;
  },
): Promise<{
  status: number;
  statusText: string;
  ok: boolean;
  durationMs: number;
  contentType: string;
  headers: Record<string, string>;
  rawText: string;
}> {
  const safeResponseHeaders = new Set([
    "content-type",
    "content-disposition",
    "x-request-id",
    "x-trace-id",
    "cache-control",
  ]);

  const readJsonPath = (raw: string, jsonPath: string): string | null => {
    try {
      let current: unknown = JSON.parse(raw);
      for (const segment of jsonPath.split(".").filter(Boolean)) {
        if (!current || typeof current !== "object" || !(segment in current)) return null;
        current = (current as Record<string, unknown>)[segment];
      }
      return typeof current === "string" && current ? current : null;
    } catch {
      return null;
    }
  };

  const readCookieValue = (name: string): string | null => {
    if (!document.cookie) return null;
    for (const part of document.cookie.split(";")) {
      const eq = part.indexOf("=");
      if (eq <= 0) continue;
      if (part.slice(0, eq).trim() !== name) continue;
      const raw = part.slice(eq + 1).trim();
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
    return null;
  };

  const target = new URL(request.url);
  if (target.origin !== window.location.origin) {
    throw new Error(`Blocked cross-origin fetch (${target.origin} !== ${window.location.origin}).`);
  }

  const headers = { ...request.headers };
  let credentials: RequestCredentials = "include";
  const auth = request.auth;

  if (auth.type === "same-origin-cookies") {
    const csrfValue = auth.csrfCookieName ? readCookieValue(auth.csrfCookieName) : null;
    if (csrfValue && auth.csrfHeaderName) {
      headers[auth.csrfHeaderName] = csrfValue;
    }
  } else if (auth.type === "local-storage-bearer" || auth.type === "session-storage-bearer") {
    credentials = "same-origin";
    const storage = auth.type === "local-storage-bearer" ? window.localStorage : window.sessionStorage;
    let stored: string | null = null;
    try {
      stored = storage.getItem(auth.storageKey);
    } catch {
      stored = null;
    }
    const token = stored ? (auth.jsonPath ? readJsonPath(stored, auth.jsonPath) : stored) : null;
    if (token) {
      headers[auth.headerName ?? "Authorization"] = `${auth.prefix ?? "Bearer "}${token}`;
    }
  }

  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), request.timeoutMs);
  const started = performance.now();

  return fetch(target.href, {
    method: request.method,
    headers,
    body: request.body,
    credentials,
    redirect: "error",
    signal: controller.signal,
  })
    .then(async (response) => {
      const rawText = await response.text();
      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        if (safeResponseHeaders.has(key.toLowerCase())) {
          responseHeaders[key.toLowerCase()] = value;
        }
      });
      return {
        status: response.status,
        statusText: response.statusText,
        ok: response.ok,
        durationMs: Math.round(performance.now() - started),
        contentType: response.headers.get("content-type") ?? "",
        headers: responseHeaders,
        rawText,
      };
    })
    .finally(() => {
      window.clearTimeout(timer);
    });
}

function checkAuthPresenceInPage(auth: SiteAuthConfig): boolean {
  if (auth.type === "auto" || auth.type === "same-origin-cookies") {
    return Boolean(document.cookie);
  }
  const storage = auth.type === "local-storage-bearer" ? window.localStorage : window.sessionStorage;
  try {
    return Boolean(storage.getItem(auth.storageKey));
  } catch {
    return false;
  }
}

export function createCdpDriver() {
  let activeSession: AttachedSession | null = null;
  let attachPromise: Promise<AttachedSession> | null = null;

  function clearIdleTimer(session: AttachedSession): void {
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
  }

  function touchSession(session: AttachedSession): void {
    clearIdleTimer(session);
    session.idleTimer = setTimeout(() => {
      if (activeSession === session) {
        void detach(session.tabId);
      }
    }, IDLE_DETACH_MS);
  }

  function cleanupSession(session: AttachedSession, detachDebugger: boolean): void {
    clearIdleTimer(session);
    if (activeSession === session) {
      activeSession = null;
    }
    if (detachDebugger) {
      void session.browser.disconnect().catch(() => undefined);
    }
  }

  if (typeof chrome !== "undefined" && chrome.debugger?.onDetach) {
    chrome.debugger.onDetach.addListener((source) => {
      if (activeSession && source.tabId === activeSession.tabId) {
        cleanupSession(activeSession, false);
      }
    });
  }

  async function detach(tabId?: number): Promise<void> {
    if (!activeSession) return;
    if (tabId !== undefined && activeSession.tabId !== tabId) return;
    const session = activeSession;
    cleanupSession(session, true);
  }

  function getAttachedTabId(): number | null {
    return activeSession?.tabId ?? null;
  }

  async function ensureSession(tabId: number): Promise<AttachedSession> {
    if (activeSession && activeSession.tabId === tabId) {
      touchSession(activeSession);
      return activeSession;
    }
    if (activeSession && activeSession.tabId !== tabId) {
      await detach();
    }
    if (attachPromise) {
      const pending = await attachPromise;
      if (pending.tabId === tabId) {
        touchSession(pending);
        return pending;
      }
      await detach();
    }

    attachPromise = (async () => {
      const transport = await ExtensionTransport.connectTab(tabId);
      const browser = await connect({ transport });
      const [page] = await browser.pages();
      if (!page) {
        await browser.disconnect().catch(() => undefined);
        throw new Error("Enhanced mode could not attach to the selected tab.");
      }

      const session: AttachedSession = {
        tabId,
        browser,
        page,
        refs: new Map(),
        frameIds: new Map([[0, page.mainFrame()]]),
        consoleLog: [],
        networkLog: [],
        requestStarts: new WeakMap(),
        idleTimer: null,
      };

      const pushConsole = (level: ConsoleEntry["level"], text: string) => {
        session.consoleLog.push({
          timestamp: Date.now(),
          level,
          text: text.slice(0, 1500),
        });
        if (session.consoleLog.length > MAX_TELEMETRY_ENTRIES) session.consoleLog.shift();
      };

      const pushNetwork = (entry: NetworkEntry) => {
        session.networkLog.push(entry);
        if (session.networkLog.length > MAX_TELEMETRY_ENTRIES) session.networkLog.shift();
      };

      page.on("console", (msg: ConsoleMessage) => {
        pushConsole(mapConsoleLevel(msg.type()), msg.text());
      });
      page.on("pageerror", (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        pushConsole("error", message);
      });
      page.on("request", (req: HTTPRequest) => {
        session.requestStarts.set(req, Date.now());
      });
      const recordNetworkRequest = (req: HTTPRequest, status: number, error?: string) => {
        const type = req.resourceType();
        if (type !== "fetch" && type !== "xhr") return;
        const url = req.url();
        const topOrigin = safeOrigin(page.mainFrame().url());
        if (!topOrigin || safeOrigin(url) !== topOrigin) return;
        const started = session.requestStarts.get(req) ?? Date.now();
        const parsed = new URL(url);
        pushNetwork({
          timestamp: Date.now(),
          method: req.method(),
          url: `${parsed.origin}${parsed.pathname}`,
          pathname: parsed.pathname,
          status,
          ok: status >= 200 && status < 400,
          durationMs: Math.max(0, Date.now() - started),
          ...(error ? { error } : {}),
        });
      };

      page.on("requestfinished", (req: HTTPRequest) => {
        recordNetworkRequest(req, req.response()?.status() ?? 0);
      });
      page.on("requestfailed", (req: HTTPRequest) => {
        recordNetworkRequest(req, 0, req.failure()?.errorText ?? "Network error");
      });

      activeSession = session;
      touchSession(session);
      return session;
    })();

    try {
      return await attachPromise;
    } finally {
      attachPromise = null;
    }
  }

  function resolveFrame(session: AttachedSession, frameId = 0): Frame {
    const mapped = session.frameIds.get(frameId);
    if (mapped && !mapped.detached) return mapped;
    return session.page.mainFrame();
  }

  async function resolveHandle(
    session: AttachedSession,
    frameId: number,
    ref?: string,
    selector?: string,
  ): Promise<{ frame: Frame; handle: ElementHandle<Element> }> {
    if (ref) {
      const cleanRef = ref.replace(/^@/, "").toLowerCase();
      const target = session.refs.get(cleanRef);
      if (!target || target.frame.detached) {
        throw new Error(
          `Element ref "${ref}" is missing or stale. Call browser_snapshot again to refresh refs.`,
        );
      }
      const handle = (await target.node.elementHandle()) as ElementHandle<Element> | null;
      if (!handle) {
        throw new Error(
          `Element ref "${ref}" is no longer attached. Call browser_snapshot again to refresh refs.`,
        );
      }
      return { frame: target.frame, handle };
    }
    if (selector) {
      const frame = resolveFrame(session, frameId);
      const handle = await frame.$(selector);
      if (!handle) {
        throw new Error(`No element matched selector "${selector}".`);
      }
      return { frame, handle };
    }
    throw new Error("Either ref or selector is required.");
  }

  async function getTabFrames(tabId: number, auth?: SiteAuthConfig): Promise<FrameInfo[]> {
    const session = await ensureSession(tabId);
    const sameOriginFrames = getSameOriginFrames(session.page);
    const observedApiPaths = Array.from(
      new Set(session.networkLog.map((item) => item.pathname).filter(Boolean)),
    ).slice(-40);
    const effectiveAuth = auth ?? { type: "auto" };

    session.frameIds.clear();
    const infos: FrameInfo[] = [];

    for (let index = 0; index < sameOriginFrames.length; index += 1) {
      const frame = sameOriginFrames[index]!;
      session.frameIds.set(index, frame);
      const url = frame.url();
      const origin = safeOrigin(url) ?? "";
      let title = "";
      let authPresent = false;
      try {
        title = await frame.title();
        authPresent = await frame.evaluate(checkAuthPresenceInPage, effectiveAuth);
      } catch {}
      infos.push({
        frameId: index,
        isTopFrame: frame === session.page.mainFrame(),
        url,
        origin,
        title,
        authPresent,
        observedApiPaths: index === 0 ? observedApiPaths : [],
      });
    }
    return infos;
  }

  async function snapshotTab(
    tabId: number,
    options?: { auth?: SiteAuthConfig; maxCharsPerFrame?: number },
  ): Promise<TabSnapshot> {
    const session = await ensureSession(tabId);
    const sameOriginFrames = getSameOriginFrames(session.page);
    if (sameOriginFrames.length === 0) {
      throw new Error("The selected tab does not contain an inspectable HTTP/HTTPS page.");
    }

    session.refs.clear();
    session.frameIds.clear();
    const frames: FrameSnapshot[] = [];
    const effectiveAuth = options?.auth ?? { type: "auto" };
    let authPresent = false;

    for (let index = 0; index < sameOriginFrames.length; index += 1) {
      const frame = sameOriginFrames[index]!;
      const framePrefix = `f${index}`;
      session.frameIds.set(index, frame);

      try {
        const [axRoot, title, selection, frameHasAuth] = await Promise.all([
          frame.accessibility.snapshot({ interestingOnly: true, includeIframes: false }),
          frame.title().catch(() => ""),
          frame
            .evaluate(() => window.getSelection?.()?.toString()?.trim().slice(0, 400) || "")
            .catch(() => ""),
          frame.evaluate(checkAuthPresenceInPage, effectiveAuth).catch(() => false),
        ]);

        if (frameHasAuth) authPresent = true;

        const formatted = formatPuppeteerAXTree(
          axRoot,
          framePrefix,
          (ref, node) => {
            session.refs.set(ref, { frame, node });
          },
          options?.maxCharsPerFrame ?? 12_000,
        );

        frames.push({
          frameId: index,
          framePrefix,
          isTopFrame: frame === session.page.mainFrame(),
          url: frame.url(),
          title,
          tree: formatted.tree,
          ...(selection ? { selection } : {}),
          ...(formatted.truncated ? { truncated: true } : {}),
        });
      } catch {
        continue;
      }
    }

    const topUrl = sameOriginFrames[0]!.url();
    const observedApiPaths = Array.from(
      new Set(session.networkLog.map((item) => item.pathname).filter(Boolean)),
    ).slice(-40);

    return {
      tabId,
      mode: "enhanced",
      url: topUrl,
      origin: safeOrigin(topUrl) ?? "",
      title: frames[0]?.title ?? "",
      frames,
      observedApiPaths,
      authPresent,
    };
  }

  async function captureScreenshot(tabId: number): Promise<{ dataUrl: string; mimeType: string }> {
    const session = await ensureSession(tabId);
    const base64 = await session.page.screenshot({
      type: "jpeg",
      quality: 80,
      encoding: "base64",
    });
    return {
      dataUrl: `data:image/jpeg;base64,${base64}`,
      mimeType: "image/jpeg",
    };
  }

  async function executeFrameCommand(
    tabId: number,
    frameId: number,
    command: ContentBridgeRequest,
  ): Promise<unknown> {
    const session = await ensureSession(tabId);

    switch (command.type) {
      case "page:click": {
        const { handle } = await resolveHandle(session, frameId, command.ref, command.selector);
        try {
          await handle.scrollIntoView();
          await handle.click({ count: command.doubleClick ? 2 : 1 });
          return `Clicked ${command.ref ?? command.selector ?? "element"}.`;
        } finally {
          await handle.dispose();
        }
      }
      case "page:type": {
        const { handle } = await resolveHandle(session, frameId, command.ref, command.selector);
        try {
          await handle.scrollIntoView();
          await handle.click();
          if (command.clear ?? true) {
            await handle.evaluate((el) => {
              if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
                el.select();
              } else if (el instanceof HTMLElement && el.isContentEditable) {
                const range = document.createRange();
                range.selectNodeContents(el);
                const sel = window.getSelection();
                sel?.removeAllRanges();
                sel?.addRange(range);
              }
            });
            await session.page.keyboard.press("Backspace");
          }
          if (command.text) {
            await session.page.keyboard.sendCharacter(command.text);
          }
          if (command.submit) {
            await session.page.keyboard.press("Enter");
          }
          return `Entered ${command.text.length} chars into ${command.ref ?? command.selector ?? "element"}.`;
        } finally {
          await handle.dispose();
        }
      }
      case "page:select_option": {
        const { handle } = await resolveHandle(session, frameId, command.ref, command.selector);
        try {
          const targetValue = await handle.evaluate(
            (el, opts: { value?: string; label?: string }) => {
              if (!(el instanceof HTMLSelectElement)) {
                throw new Error(`Element <${el.tagName.toLowerCase()}> is not a <select> element.`);
              }
              const match = Array.from(el.options).find((option) => {
                if (opts.value !== undefined && option.value === opts.value) return true;
                if (opts.label !== undefined && option.textContent?.trim() === opts.label.trim()) {
                  return true;
                }
                return false;
              });
              if (!match) throw new Error("No matching option found in <select>.");
              return { value: match.value, label: match.textContent?.trim() || match.value };
            },
            { value: command.value, label: command.label },
          );
          await handle.select(targetValue.value);
          return `Selected "${targetValue.label}".`;
        } finally {
          await handle.dispose();
        }
      }
      case "page:press_key": {
        if (command.ref || command.selector) {
          const { handle } = await resolveHandle(session, frameId, command.ref, command.selector);
          try {
            await handle.focus();
          } finally {
            await handle.dispose();
          }
        }
        await session.page.keyboard.press(command.key as KeyInput);
        return `Pressed key "${command.key}".`;
      }
      case "page:scroll": {
        const amount = command.amount ?? 500;
        if (command.ref || command.selector) {
          const { handle } = await resolveHandle(session, frameId, command.ref, command.selector);
          try {
            await handle.evaluate(
              (el, dir: typeof command.direction, px: number) => {
                if (dir === "top") el.scrollTop = 0;
                else if (dir === "bottom") el.scrollTop = el.scrollHeight;
                else if (dir === "up") el.scrollTop -= px;
                else if (dir === "down") el.scrollTop += px;
                else if (dir === "left") el.scrollLeft -= px;
                else if (dir === "right") el.scrollLeft += px;
              },
              command.direction,
              amount,
            );
            return `Scrolled ${command.ref ?? command.selector} ${command.direction}.`;
          } finally {
            await handle.dispose();
          }
        }
        if (command.direction === "top" || command.direction === "bottom") {
          const frame = resolveFrame(session, frameId);
          await frame.evaluate((dir) => {
            window.scrollTo({ top: dir === "top" ? 0 : document.documentElement.scrollHeight });
          }, command.direction);
        } else {
          const deltaX =
            command.direction === "left" ? -amount : command.direction === "right" ? amount : 0;
          const deltaY =
            command.direction === "up" ? -amount : command.direction === "down" ? amount : 0;
          await session.page.mouse.wheel({ deltaX, deltaY });
        }
        return `Scrolled window ${command.direction}.`;
      }
      case "page:wait": {
        const timeout = Math.min(Math.max(command.timeoutMs ?? 5000, 100), 30_000);
        if (!command.text && !command.selector) {
          await new Promise((resolve) => setTimeout(resolve, Math.min(timeout, 10_000)));
          return `Waited ${timeout}ms.`;
        }
        const frame = resolveFrame(session, frameId);
        await frame.waitForFunction(
          (text?: string, selector?: string) => {
            const selectorOk = selector ? Boolean(document.querySelector(selector)) : true;
            const textOk = text ? (document.body?.textContent ?? "").includes(text) : true;
            return selectorOk && textOk;
          },
          { timeout },
          command.text,
          command.selector,
        );
        return "Wait condition matched.";
      }
      case "page:telemetry": {
        const limit = Math.min(Math.max(command.limit ?? 50, 1), 120);
        if (command.kind === "console") {
          const filtered = command.onlyErrors
            ? session.consoleLog.filter((item) => item.level === "error" || item.level === "warn")
            : session.consoleLog;
          return filtered.slice(-limit);
        }
        const filtered = command.onlyErrors
          ? session.networkLog.filter((item) => !item.ok || item.status >= 400)
          : session.networkLog;
        return filtered.slice(-limit);
      }
      case "page:evaluate": {
        const frame = resolveFrame(session, frameId);
        const raw: unknown = await frame.evaluate(`(async () => (${command.expression}))()`);
        if (raw === undefined) return "undefined";
        if (typeof raw === "string") return raw;
        try {
          return JSON.stringify(raw);
        } catch {
          return String(raw);
        }
      }
      case "page:http_request": {
        const frame = resolveFrame(session, 0);
        const headers = sanitizeRequestHeaders(command.headers);
        const raw = await frame.evaluate(readInPageAuthAndFetch, {
          url: command.url,
          method: command.method,
          headers,
          body: command.body,
          auth: command.auth,
          timeoutMs: command.timeoutMs ?? 25_000,
        });
        const truncated = truncateTextByBytes(raw.rawText, command.maxResponseBytes ?? 48_000);
        const result: HttpRequestResult = {
          url: command.url,
          method: command.method,
          status: raw.status,
          statusText: raw.statusText,
          ok: raw.ok,
          durationMs: raw.durationMs,
          contentType: raw.contentType,
          headers: raw.headers,
          body: truncated.text,
          truncated: truncated.truncated,
          totalBytes: truncated.totalBytes,
          shownBytes: truncated.shownBytes,
        };
        return result;
      }
      default:
        throw new Error(`Unsupported command in Enhanced mode: ${command.type}`);
    }
  }

  return {
    getTabFrames,
    snapshotTab,
    captureScreenshot,
    executeFrameCommand,
    detach,
    getAttachedTabId,
  };
}
