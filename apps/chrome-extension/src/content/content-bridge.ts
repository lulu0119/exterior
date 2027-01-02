import { PageController, scrollHorizontally, scrollVertically } from "@page-agent/page-controller";
import {
  executeInPageFetch,
  formatHttpRequestResult,
  hasInPageAuth,
  resolveEffectiveAuth,
} from "@/browser/in-page-fetch";
import type {
  BridgeResponse,
  ConsoleEntry,
  ContentBridgeRequest,
  DetectedAuthHint,
  FrameSnapshot,
  NetworkEntry,
} from "@/browser/protocol";
import { parseFrameRef, prefixPageControllerTree } from "@/browser/snapshot-format";
import { sanitizeRequestHeaders, truncateTextByBytes } from "@/sites/matcher";

const TELEMETRY_REQUEST_EVENT = "exterior:telemetry-request";
const TELEMETRY_RESPONSE_EVENT = "exterior:telemetry-response";
const EVAL_REQUEST_EVENT = "exterior:eval-request";
const EVAL_RESPONSE_EVENT = "exterior:eval-response";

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

function unwrapActionResult(result: { success: boolean; message: string }): string {
  if (!result.success) throw new Error(result.message);
  return result.message;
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
  timeoutMs?: number;
}): Promise<string> {
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 5000, 100), 30_000);
  if (!options.text) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(timeoutMs, 10_000)));
    return `Waited ${timeoutMs}ms.`;
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if ((document.body?.textContent ?? "").includes(options.text)) {
      return "Wait condition matched.";
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  throw new Error(`Timed out after ${timeoutMs}ms waiting for text "${options.text}".`);
}

async function handleRequest(message: ContentBridgeRequest): Promise<unknown> {
  switch (message.type) {
    case "page:info": {
      const telemetry = await requestTelemetry();
      const observedApiPaths = Array.from(
        new Set(telemetry.network.map((item) => item.pathname).filter(Boolean)),
      ).slice(-40);
      const effectiveAuth = resolveEffectiveAuth(message.auth ?? { type: "auto" }, telemetry.detectedAuth);
      return {
        isTopFrame: window === window.top,
        url: window.location.href,
        origin: window.location.origin,
        title: document.title,
        authPresent: hasInPageAuth(effectiveAuth),
        observedApiPaths,
        ...(telemetry.detectedAuth ? { detectedAuth: telemetry.detectedAuth } : {}),
      };
    }
    case "page:snapshot":
      return captureFrameSnapshot(message.framePrefix, message.maxChars);
    case "page:click": {
      const index = parseRefIndex(message.ref);
      const messageText = unwrapActionResult(await pageController.clickElement(index));
      if (message.doubleClick) {
        unwrapActionResult(await pageController.clickElement(index));
      }
      return messageText;
    }
    case "page:type": {
      const messageText = unwrapActionResult(
        await pageController.inputText(parseRefIndex(message.ref), message.text),
      );
      if (message.submit) submitTarget(document.activeElement);
      return messageText;
    }
    case "page:select_option":
      return unwrapActionResult(
        await pageController.selectOption(parseRefIndex(message.ref), message.option),
      );
    case "page:press_key": {
      if (message.ref) {
        unwrapActionResult(await pageController.clickElement(parseRefIndex(message.ref)));
      }
      dispatchKey(document.activeElement ?? document.body, message.key);
      return `Pressed key "${message.key}".`;
    }
    case "page:scroll": {
      const amount = message.amount ?? 500;
      const refIndex = message.ref ? parseRefIndex(message.ref) : undefined;
      if (message.direction === "up" || message.direction === "down") {
        if (refIndex !== undefined) {
          return unwrapActionResult(
            await pageController.scroll({
              down: message.direction === "down",
              numPages: 1,
              pixels: amount,
              index: refIndex,
            }),
          );
        }
        return scrollVertically(message.direction === "down" ? amount : -amount, null);
      }
      if (refIndex !== undefined) {
        return unwrapActionResult(
          await pageController.scrollHorizontally({
            right: message.direction === "right",
            pixels: amount,
            index: refIndex,
          }),
        );
      }
      return scrollHorizontally(message.direction === "right" ? amount : -amount, null);
    }
    case "page:wait":
      return waitForPageCondition({ text: message.text, timeoutMs: message.timeoutMs });
    case "page:http_request": {
      const telemetry = message.auth.type === "auto" ? await requestTelemetry() : undefined;
      const raw = await executeInPageFetch({
        url: message.url,
        method: message.method,
        headers: sanitizeRequestHeaders(message.headers),
        body: message.body,
        auth: resolveEffectiveAuth(message.auth, telemetry?.detectedAuth),
        timeoutMs: message.timeoutMs ?? 25_000,
      });
      return formatHttpRequestResult(
        message.url,
        message.method,
        raw,
        truncateTextByBytes(raw.rawText, message.maxResponseBytes ?? 48_000),
      );
    }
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
