import type { ConsoleEntry, DetectedAuthHint, NetworkEntry } from "@/browser/protocol";

const MAX_ENTRIES = 120;
const TELEMETRY_REQUEST_EVENT = "exterior:telemetry-request";
const TELEMETRY_RESPONSE_EVENT = "exterior:telemetry-response";
const EVAL_REQUEST_EVENT = "exterior:eval-request";
const EVAL_RESPONSE_EVENT = "exterior:eval-response";
const IGNORED_AUTH_HEADERS = new Set([
  "accept",
  "accept-language",
  "cache-control",
  "content-type",
  "if-modified-since",
  "if-none-match",
  "origin",
  "pragma",
  "referer",
  "x-requested-with",
]);
const COMMON_TOKEN_PREFIXES = ["Bearer ", "Token ", "JWT ", "Basic "];
const MIN_TOKEN_LENGTH = 8;

declare global {
  interface Window {
    __exteriorObserverInstalled?: boolean;
  }
}

function safeFormatArg(arg: unknown): string {
  if (typeof arg === "string") return arg;
  if (arg instanceof Error) return arg.stack ?? `${arg.name}: ${arg.message}`;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

function parseUrlInfo(rawUrl: string): { fullUrl: string; pathname: string; sameOrigin: boolean } {
  try {
    const parsed = new URL(rawUrl, window.location.href);
    return {
      fullUrl: `${parsed.origin}${parsed.pathname}`,
      pathname: parsed.pathname,
      sameOrigin: parsed.origin === window.location.origin,
    };
  } catch {
    return { fullUrl: rawUrl, pathname: rawUrl, sameOrigin: false };
  }
}

function extractHeadersFromInit(
  input: RequestInfo | URL,
  init?: RequestInit,
): [string, string][] {
  const result: [string, string][] = [];
  const collect = (source: HeadersInit | undefined) => {
    if (!source) return;
    if (source instanceof Headers) {
      source.forEach((value, key) => result.push([key, value]));
    } else if (Array.isArray(source)) {
      for (const entry of source) {
        if (entry.length >= 2) result.push([entry[0], entry[1]]);
      }
    } else {
      for (const [key, value] of Object.entries(source)) {
        result.push([key, value]);
      }
    }
  };
  if (input instanceof Request) collect(input.headers);
  collect(init?.headers);
  return result;
}

function findMatchingJsonPath(value: unknown, target: string, depth = 0): string | undefined {
  if (depth > 4 || value === null || value === undefined) return undefined;
  if (typeof value === "string") return value === target ? "" : undefined;
  if (typeof value !== "object" || Array.isArray(value)) return undefined;
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (nested === target) return key;
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      const sub = findMatchingJsonPath(nested, target, depth + 1);
      if (sub !== undefined) return sub ? `${key}.${sub}` : key;
    }
  }
  return undefined;
}

function matchTokenInStorage(
  storage: Storage,
  storageType: "local-storage-bearer" | "session-storage-bearer",
  headerName: string,
  rawHeaderValue: string,
): DetectedAuthHint | undefined {
  const trimmed = rawHeaderValue.trim();
  if (trimmed.length < MIN_TOKEN_LENGTH) return undefined;

  const candidates: { prefix: string; token: string }[] = [{ prefix: "", token: trimmed }];
  for (const prefix of COMMON_TOKEN_PREFIXES) {
    if (trimmed.toLowerCase().startsWith(prefix.toLowerCase())) {
      const stripped = trimmed.slice(prefix.length).trim();
      if (stripped.length >= MIN_TOKEN_LENGTH) {
        candidates.unshift({ prefix: trimmed.slice(0, prefix.length), token: stripped });
      }
    }
  }

  let length = 0;
  try {
    length = storage.length;
  } catch {
    return undefined;
  }

  for (let index = 0; index < length; index += 1) {
    let key: string | null = null;
    let stored: string | null = null;
    try {
      key = storage.key(index);
      if (!key) continue;
      stored = storage.getItem(key);
    } catch {
      continue;
    }
    if (!stored || stored.length < MIN_TOKEN_LENGTH) continue;

    for (const candidate of candidates) {
      if (stored === candidate.token) {
        return {
          type: storageType,
          storageKey: key,
          headerName,
          prefix: candidate.prefix,
          verifiedFromTraffic: true,
        };
      }
    }

    if (stored.startsWith("{") && stored.endsWith("}")) {
      try {
        const parsed: unknown = JSON.parse(stored);
        for (const candidate of candidates) {
          const jsonPath = findMatchingJsonPath(parsed, candidate.token);
          if (jsonPath) {
            return {
              type: storageType,
              storageKey: key,
              jsonPath,
              headerName,
              prefix: candidate.prefix,
              verifiedFromTraffic: true,
            };
          }
        }
      } catch {
        continue;
      }
    }
  }
  return undefined;
}

function matchCsrfCookie(headerName: string, rawHeaderValue: string): DetectedAuthHint | undefined {
  const trimmed = rawHeaderValue.trim();
  if (trimmed.length < MIN_TOKEN_LENGTH || !document.cookie) return undefined;
  for (const part of document.cookie.split(";")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex <= 0) continue;
    const cookieName = part.slice(0, eqIndex).trim();
    const rawCookieValue = part.slice(eqIndex + 1).trim();
    let decoded = rawCookieValue;
    try {
      decoded = decodeURIComponent(rawCookieValue);
    } catch {
      decoded = rawCookieValue;
    }
    if (rawCookieValue === trimmed || decoded === trimmed) {
      return {
        type: "same-origin-cookies",
        csrfCookieName: cookieName,
        csrfHeaderName: headerName,
        verifiedFromTraffic: true,
      };
    }
  }
  return undefined;
}

function inspectSameOriginHeaders(headers: readonly [string, string][]): DetectedAuthHint | undefined {
  for (const [headerName, headerValue] of headers) {
    const lower = headerName.trim().toLowerCase();
    if (!lower || IGNORED_AUTH_HEADERS.has(lower) || lower.startsWith("sec-")) continue;

    const fromLocal = matchTokenInStorage(
      window.localStorage,
      "local-storage-bearer",
      headerName.trim(),
      headerValue,
    );
    if (fromLocal) return fromLocal;

    const fromSession = matchTokenInStorage(
      window.sessionStorage,
      "session-storage-bearer",
      headerName.trim(),
      headerValue,
    );
    if (fromSession) return fromSession;

    const fromCookie = matchCsrfCookie(headerName.trim(), headerValue);
    if (fromCookie) return fromCookie;
  }
  return undefined;
}

if (!window.__exteriorObserverInstalled) {
  window.__exteriorObserverInstalled = true;

  const consoleBuffer: ConsoleEntry[] = [];
  const networkBuffer: NetworkEntry[] = [];
  let detectedAuth: DetectedAuthHint | undefined;

  const pushConsole = (level: ConsoleEntry["level"], text: string) => {
    consoleBuffer.push({ timestamp: Date.now(), level, text: text.slice(0, 1500) });
    if (consoleBuffer.length > MAX_ENTRIES) consoleBuffer.shift();
  };

  const pushNetwork = (entry: NetworkEntry) => {
    networkBuffer.push(entry);
    if (networkBuffer.length > MAX_ENTRIES) networkBuffer.shift();
  };

  const observeAuthHeaders = (sameOrigin: boolean, headers: readonly [string, string][]) => {
    if (!sameOrigin || headers.length === 0) return;
    const matched = inspectSameOriginHeaders(headers);
    if (matched) {
      detectedAuth = matched;
    }
  };

  for (const level of ["log", "info", "warn", "error"] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      pushConsole(level, args.map(safeFormatArg).join(" "));
      original(...args);
    };
  }

  window.addEventListener("error", (event) => {
    pushConsole("error", event.message || "Uncaught error");
  });

  window.addEventListener("unhandledrejection", (event) => {
    pushConsole("error", `Unhandled rejection: ${safeFormatArg(event.reason)}`);
  });

  const nativeFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const started = performance.now();
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const { fullUrl, pathname, sameOrigin } = parseUrlInfo(rawUrl);
    observeAuthHeaders(sameOrigin, extractHeadersFromInit(input, init));

    try {
      const response = await nativeFetch(input, init);
      pushNetwork({
        timestamp: Date.now(),
        method,
        url: fullUrl,
        pathname,
        status: response.status,
        ok: response.ok,
        durationMs: Math.round(performance.now() - started),
      });
      return response;
    } catch (error) {
      pushNetwork({
        timestamp: Date.now(),
        method,
        url: fullUrl,
        pathname,
        status: 0,
        ok: false,
        durationMs: Math.round(performance.now() - started),
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  };

  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSetRequestHeader = XMLHttpRequest.prototype.setRequestHeader;
  const originalSend = XMLHttpRequest.prototype.send;
  const xhrMeta = new WeakMap<
    XMLHttpRequest,
    { method: string; url: string; started: number; headers: [string, string][] }
  >();

  XMLHttpRequest.prototype.open = function open(
    method: string,
    url: string | URL,
    async?: boolean,
    username?: string | null,
    password?: string | null,
  ) {
    xhrMeta.set(this, {
      method: method.toUpperCase(),
      url: typeof url === "string" ? url : url.href,
      started: 0,
      headers: [],
    });
    return originalOpen.call(this, method, url, async ?? true, username ?? null, password ?? null);
  };

  XMLHttpRequest.prototype.setRequestHeader = function setRequestHeader(
    name: string,
    value: string,
  ) {
    const meta = xhrMeta.get(this);
    if (meta) meta.headers.push([name, value]);
    return originalSetRequestHeader.call(this, name, value);
  };

  XMLHttpRequest.prototype.send = function send(body?: Document | XMLHttpRequestBodyInit | null) {
    const meta = xhrMeta.get(this);
    if (meta) {
      meta.started = performance.now();
      const { fullUrl, pathname, sameOrigin } = parseUrlInfo(meta.url);
      observeAuthHeaders(sameOrigin, meta.headers);
      const record = (error?: string) => {
        pushNetwork({
          timestamp: Date.now(),
          method: meta.method,
          url: fullUrl,
          pathname,
          status: this.status,
          ok: this.status >= 200 && this.status < 400,
          durationMs: Math.round(performance.now() - meta.started),
          ...(error ? { error } : {}),
        });
      };
      this.addEventListener("load", () => record(), { once: true });
      this.addEventListener("error", () => record("Network error"), { once: true });
      this.addEventListener("timeout", () => record("Timeout"), { once: true });
    }
    return originalSend.call(this, body);
  };

  window.addEventListener(TELEMETRY_REQUEST_EVENT, (event) => {
    const detail = (event as CustomEvent<{ id: string }>).detail;
    if (!detail?.id) return;
    window.dispatchEvent(
      new CustomEvent(TELEMETRY_RESPONSE_EVENT, {
        detail: {
          id: detail.id,
          console: [...consoleBuffer],
          network: [...networkBuffer],
          detectedAuth,
        },
      }),
    );
  });

  window.addEventListener(EVAL_REQUEST_EVENT, (event) => {
    const detail = (event as CustomEvent<{ id: string; expression: string }>).detail;
    if (!detail?.id) return;
    void (async () => {
      try {
        const fn = new Function(`return (async () => { return (${detail.expression}); })()`);
        const value: unknown = await fn();
        window.dispatchEvent(
          new CustomEvent(EVAL_RESPONSE_EVENT, {
            detail: { id: detail.id, ok: true, value: safeFormatArg(value) },
          }),
        );
      } catch (error) {
        window.dispatchEvent(
          new CustomEvent(EVAL_RESPONSE_EVENT, {
            detail: {
              id: detail.id,
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            },
          }),
        );
      }
    })();
  });
}
