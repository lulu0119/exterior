import {
  clickElement,
  inputTextElement,
  PageController,
  scrollHorizontally,
  scrollVertically,
  selectOptionElement,
} from "@page-agent/page-controller";
import type {
  BridgeResponse,
  ConsoleEntry,
  ContentBridgeRequest,
  DetectedAuthHint,
  FrameSnapshot,
  HttpRequestResult,
  NetworkEntry,
} from "@/browser/protocol";
import { parseFrameRef, prefixPageControllerTree } from "@/browser/snapshot-format";
import { sanitizeRequestHeaders, truncateTextByBytes } from "@/sites/matcher";
import type { SiteAuthConfig } from "@/sites/types";

const TELEMETRY_REQUEST_EVENT = "exterior:telemetry-request";
const TELEMETRY_RESPONSE_EVENT = "exterior:telemetry-response";
const EVAL_REQUEST_EVENT = "exterior:eval-request";
const EVAL_RESPONSE_EVENT = "exterior:eval-response";
const SAFE_RESPONSE_HEADERS = new Set([
  "content-type",
  "content-disposition",
  "x-request-id",
  "x-trace-id",
  "cache-control",
]);

declare global {
  interface Window {
    __exteriorContentBridgeInstalled?: boolean;
  }
}

const pageController = new PageController({
  enableMask: false,
  viewportExpansion: 500,
  highlightOpacity: 0,
  highlightLabelOpacity: 0,
});

function readJsonPath(raw: string, jsonPath: string): string | null {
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
}

function readCookieValue(name: string): string | null {
  if (!document.cookie) return null;
  for (const part of document.cookie.split(";")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex <= 0) continue;
    if (part.slice(0, eqIndex).trim() !== name) continue;
    const raw = part.slice(eqIndex + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return null;
}

function resolveEffectiveAuth(
  auth: SiteAuthConfig,
  detected?: DetectedAuthHint,
): Exclude<SiteAuthConfig, { type: "auto" }> {
  if (auth.type !== "auto") return auth;
  if (!detected) return { type: "same-origin-cookies" };
  if (detected.type === "same-origin-cookies") {
    return {
      type: "same-origin-cookies",
      ...(detected.csrfCookieName ? { csrfCookieName: detected.csrfCookieName } : {}),
      ...(detected.csrfHeaderName ? { csrfHeaderName: detected.csrfHeaderName } : {}),
    };
  }
  return {
    type: detected.type,
    storageKey: detected.storageKey,
    ...(detected.jsonPath ? { jsonPath: detected.jsonPath } : {}),
    headerName: detected.headerName,
    prefix: detected.prefix,
  };
}

function readAuthHeader(
  auth: SiteAuthConfig,
  detected?: DetectedAuthHint,
): {
  present: boolean;
  credentials: RequestCredentials;
  header?: [string, string];
} {
  const effective = resolveEffectiveAuth(auth, detected);
  if (effective.type === "same-origin-cookies") {
    const csrfValue = effective.csrfCookieName ? readCookieValue(effective.csrfCookieName) : null;
    return {
      present: Boolean(document.cookie),
      credentials: "include",
      ...(csrfValue && effective.csrfHeaderName
        ? { header: [effective.csrfHeaderName, csrfValue] }
        : {}),
    };
  }
  const storage =
    effective.type === "local-storage-bearer" ? window.localStorage : window.sessionStorage;
  let stored: string | null = null;
  try {
    stored = storage.getItem(effective.storageKey);
  } catch {
    stored = null;
  }
  const token = stored
    ? effective.jsonPath
      ? readJsonPath(stored, effective.jsonPath)
      : stored
    : null;
  if (!token) {
    return { present: false, credentials: "same-origin" };
  }
  const prefix = effective.prefix ?? "Bearer ";
  const headerName = effective.headerName ?? "Authorization";
  return {
    present: true,
    credentials: "same-origin",
    header: [headerName, `${prefix}${token}`],
  };
}

function requestTelemetry(): Promise<{
  console: ConsoleEntry[];
  network: NetworkEntry[];
  detectedAuth?: DetectedAuthHint;
}> {
  return new Promise((resolve) => {
    const id = crypto.randomUUID();
    const timer = window.setTimeout(() => {
      window.removeEventListener(TELEMETRY_RESPONSE_EVENT, onResponse);
      resolve({ console: [], network: [] });
    }, 300);

    const onResponse = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          id: string;
          console: ConsoleEntry[];
          network: NetworkEntry[];
          detectedAuth?: DetectedAuthHint;
        }>
      ).detail;
      if (detail?.id !== id) return;
      window.clearTimeout(timer);
      window.removeEventListener(TELEMETRY_RESPONSE_EVENT, onResponse);
      resolve({
        console: detail.console ?? [],
        network: detail.network ?? [],
        detectedAuth: detail.detectedAuth,
      });
    };

    window.addEventListener(TELEMETRY_RESPONSE_EVENT, onResponse);
    window.dispatchEvent(new CustomEvent(TELEMETRY_REQUEST_EVENT, { detail: { id } }));
  });
}

function requestMainWorldEval(expression: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const timer = window.setTimeout(() => {
      window.removeEventListener(EVAL_RESPONSE_EVENT, onResponse);
      reject(new Error("Page evaluation timed out."));
    }, 10_000);

    const onResponse = (event: Event) => {
      const detail = (
        event as CustomEvent<{ id: string; ok: boolean; value?: string; error?: string }>
      ).detail;
      if (detail?.id !== id) return;
      window.clearTimeout(timer);
      window.removeEventListener(EVAL_RESPONSE_EVENT, onResponse);
      if (detail.ok) resolve(detail.value ?? "undefined");
      else reject(new Error(detail.error ?? "Evaluation failed."));
    };

    window.addEventListener(EVAL_RESPONSE_EVENT, onResponse);
    window.dispatchEvent(new CustomEvent(EVAL_REQUEST_EVENT, { detail: { id, expression } }));
  });
}

async function executeSameOriginHttpRequest(
  request: Extract<ContentBridgeRequest, { type: "page:http_request" }>,
): Promise<HttpRequestResult> {
  const target = new URL(request.url);
  if (target.origin !== window.location.origin) {
    throw new Error(`Blocked cross-origin fetch (${target.origin} !== ${window.location.origin}).`);
  }

  const headers = sanitizeRequestHeaders(request.headers);
  const telemetry = request.auth.type === "auto" ? await requestTelemetry() : undefined;
  const auth = readAuthHeader(request.auth, telemetry?.detectedAuth);
  if (auth.header) {
    headers[auth.header[0]] = auth.header[1];
  }

  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), request.timeoutMs ?? 25_000);
  const started = performance.now();

  try {
    const response = await fetch(target.href, {
      method: request.method,
      headers,
      body: request.body,
      credentials: auth.credentials,
      redirect: "error",
      signal: controller.signal,
    });

    const rawText = await response.text();
    const truncated = truncateTextByBytes(rawText, request.maxResponseBytes ?? 48_000);
    const safeHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      if (SAFE_RESPONSE_HEADERS.has(key.toLowerCase())) {
        safeHeaders[key.toLowerCase()] = value;
      }
    });

    return {
      url: target.href,
      method: request.method,
      status: response.status,
      statusText: response.statusText,
      ok: response.ok,
      durationMs: Math.round(performance.now() - started),
      contentType: response.headers.get("content-type") ?? "",
      headers: safeHeaders,
      body: truncated.text,
      truncated: truncated.truncated,
      totalBytes: truncated.totalBytes,
      shownBytes: truncated.shownBytes,
    };
  } finally {
    window.clearTimeout(timeout);
  }
}

function queryRequiredElement(selector: string): HTMLElement {
  const found = document.querySelector(selector);
  if (!(found instanceof HTMLElement)) {
    throw new Error(`No element matched selector "${selector}".`);
  }
  return found;
}

function dispatchKey(element: Element, key: string): void {
  if (element instanceof HTMLElement) {
    element.focus();
  }
  const init: KeyboardEventInit = { key, bubbles: true, cancelable: true };
  element.dispatchEvent(new KeyboardEvent("keydown", init));
  element.dispatchEvent(new KeyboardEvent("keypress", init));
  element.dispatchEvent(new KeyboardEvent("keyup", init));
}

function submitTarget(element: Element | null): void {
  if (!element) return;
  dispatchKey(element, "Enter");
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
    element.form?.requestSubmit?.();
  }
}

function parseRefIndex(ref: string): number {
  const parsed = parseFrameRef(ref);
  if (!parsed) {
    throw new Error(`Invalid element ref "${ref}". Call browser_snapshot again to refresh refs.`);
  }
  return parsed.index;
}

async function captureFrameSnapshot(
  framePrefix: string,
  maxChars = 12_000,
): Promise<FrameSnapshot> {
  const state = await pageController.getBrowserState();
  await pageController.cleanUpHighlights();
  document.getElementById("playwright-highlight-container")?.remove();

  const prefixed = prefixPageControllerTree(state.content, framePrefix);
  const truncated = prefixed.length > maxChars;
  const tree = truncated ? prefixed.slice(0, maxChars) : prefixed;
  const selection = document.getSelection?.()?.toString().replace(/\s+/g, " ").trim().slice(0, 400);

  return {
    frameId: 0,
    framePrefix,
    isTopFrame: window === window.top,
    url: state.url,
    title: state.title,
    header: state.header,
    tree,
    footer: state.footer,
    ...(selection ? { selection } : {}),
    ...(truncated ? { truncated: true } : {}),
  };
}

async function waitForPageCondition(options: {
  text?: string;
  selector?: string;
  timeoutMs?: number;
}): Promise<string> {
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 5000, 100), 30_000);
  const deadline = Date.now() + timeoutMs;

  if (!options.text && !options.selector) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(timeoutMs, 10_000)));
    return `Waited ${timeoutMs}ms.`;
  }

  while (Date.now() <= deadline) {
    const selectorOk = options.selector ? Boolean(document.querySelector(options.selector)) : true;
    const textOk = options.text ? (document.body?.textContent ?? "").includes(options.text) : true;
    if (selectorOk && textOk) {
      return "Wait condition matched.";
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  throw new Error(`Timed out after ${timeoutMs}ms waiting for page condition.`);
}

async function handleRequest(message: ContentBridgeRequest): Promise<unknown> {
  switch (message.type) {
    case "page:info": {
      const telemetry = await requestTelemetry();
      const observedApiPaths = Array.from(
        new Set(telemetry.network.map((item) => item.pathname).filter(Boolean)),
      ).slice(-40);
      const effectiveAuth = message.auth ?? { type: "auto" };
      const authPresent = readAuthHeader(effectiveAuth, telemetry.detectedAuth).present;
      return {
        isTopFrame: window === window.top,
        url: window.location.href,
        origin: window.location.origin,
        title: document.title,
        authPresent,
        observedApiPaths,
        ...(telemetry.detectedAuth ? { detectedAuth: telemetry.detectedAuth } : {}),
      };
    }
    case "page:snapshot":
      return captureFrameSnapshot(message.framePrefix, message.maxChars);
    case "page:click": {
      if (message.ref) {
        const index = parseRefIndex(message.ref);
        const result = await pageController.clickElement(index);
        if (!result.success) throw new Error(result.message);
        if (message.doubleClick) {
          const second = await pageController.clickElement(index);
          if (!second.success) throw new Error(second.message);
        }
        return result.message;
      }
      if (!message.selector) throw new Error("Either ref or selector is required.");
      const element = queryRequiredElement(message.selector);
      await clickElement(element);
      if (message.doubleClick) {
        await clickElement(element);
        element.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      }
      return `Clicked <${element.tagName.toLowerCase()}>.`;
    }
    case "page:type": {
      if (message.ref) {
        const index = parseRefIndex(message.ref);
        const result = await pageController.inputText(index, message.text);
        if (!result.success) throw new Error(result.message);
        if (message.submit) submitTarget(document.activeElement);
        return result.message;
      }
      if (!message.selector) throw new Error("Either ref or selector is required.");
      const element = queryRequiredElement(message.selector);
      const nextText =
        message.clear === false &&
        (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)
          ? `${element.value}${message.text}`
          : message.text;
      await inputTextElement(element, nextText);
      if (message.submit) submitTarget(element);
      return `Entered ${nextText.length} chars into <${element.tagName.toLowerCase()}>.`;
    }
    case "page:select_option": {
      const optionText = message.label ?? message.value;
      if (!optionText) throw new Error("Option value or label is required.");
      if (message.ref) {
        const result = await pageController.selectOption(parseRefIndex(message.ref), optionText);
        if (!result.success) throw new Error(result.message);
        return result.message;
      }
      if (!message.selector) throw new Error("Either ref or selector is required.");
      const element = queryRequiredElement(message.selector);
      if (!(element instanceof HTMLSelectElement)) {
        throw new Error(`Element <${element.tagName.toLowerCase()}> is not a <select> element.`);
      }
      const matched = Array.from(element.options).find(
        (option) =>
          (message.value !== undefined && option.value === message.value) ||
          (message.label !== undefined && option.textContent?.trim() === message.label.trim()),
      );
      await selectOptionElement(element, matched?.textContent?.trim() || optionText);
      return `Selected "${matched?.textContent?.trim() || optionText}".`;
    }
    case "page:press_key": {
      if (message.ref) {
        const clicked = await pageController.clickElement(parseRefIndex(message.ref));
        if (!clicked.success) throw new Error(clicked.message);
      } else if (message.selector) {
        queryRequiredElement(message.selector).focus();
      }
      const target = document.activeElement ?? document.body;
      dispatchKey(target, message.key);
      return `Pressed key "${message.key}".`;
    }
    case "page:scroll": {
      const amount = message.amount ?? 500;
      const targetEl = message.selector ? queryRequiredElement(message.selector) : null;
      const refIndex = message.ref ? parseRefIndex(message.ref) : undefined;

      if (message.direction === "top" || message.direction === "bottom") {
        const target = targetEl ?? document.scrollingElement ?? document.documentElement;
        target.scrollTop = message.direction === "top" ? 0 : target.scrollHeight;
        return `Scrolled ${message.direction}.`;
      }
      if (message.direction === "up" || message.direction === "down") {
        if (refIndex !== undefined) {
          const result = await pageController.scroll({
            down: message.direction === "down",
            numPages: 1,
            pixels: amount,
            index: refIndex,
          });
          if (!result.success) throw new Error(result.message);
          return result.message;
        }
        return scrollVertically(message.direction === "down" ? amount : -amount, targetEl);
      }
      if (refIndex !== undefined) {
        const result = await pageController.scrollHorizontally({
          right: message.direction === "right",
          pixels: amount,
          index: refIndex,
        });
        if (!result.success) throw new Error(result.message);
        return result.message;
      }
      return scrollHorizontally(message.direction === "right" ? amount : -amount, targetEl);
    }
    case "page:wait":
      return waitForPageCondition({
        text: message.text,
        selector: message.selector,
        timeoutMs: message.timeoutMs,
      });
    case "page:http_request":
      return executeSameOriginHttpRequest(message);
    case "page:telemetry": {
      const telemetry = await requestTelemetry();
      const limit = Math.min(Math.max(message.limit ?? 50, 1), 120);
      if (message.kind === "console") {
        const filtered = message.onlyErrors
          ? telemetry.console.filter((item) => item.level === "error" || item.level === "warn")
          : telemetry.console;
        return filtered.slice(-limit);
      }
      const filtered = message.onlyErrors
        ? telemetry.network.filter((item) => !item.ok || item.status >= 400)
        : telemetry.network;
      return filtered.slice(-limit);
    }
    case "page:evaluate":
      return requestMainWorldEval(message.expression);
  }
}

if (!window.__exteriorContentBridgeInstalled) {
  window.__exteriorContentBridgeInstalled = true;
  chrome.runtime.onMessage.addListener((rawMessage, _sender, sendResponse) => {
    const message = rawMessage as ContentBridgeRequest | undefined;
    if (!message || typeof message.type !== "string" || !message.type.startsWith("page:")) {
      return false;
    }

    void handleRequest(message)
      .then((data) => sendResponse({ ok: true, data } satisfies BridgeResponse))
      .catch((error: unknown) =>
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        } satisfies BridgeResponse),
      );
    return true;
  });
}
