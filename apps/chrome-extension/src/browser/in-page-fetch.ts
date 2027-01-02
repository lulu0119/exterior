import type { DetectedAuthHint, HttpRequestResult } from "./protocol";
import type { SiteAuthConfig } from "@/sites/types";

export type InPageFetchRequest = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
  auth: SiteAuthConfig;
  timeoutMs: number;
};

export type RawInPageFetchResult = {
  status: number;
  statusText: string;
  ok: boolean;
  durationMs: number;
  contentType: string;
  headers: Record<string, string>;
  rawText: string;
};

export function resolveEffectiveAuth(
  configured: SiteAuthConfig,
  detected?: DetectedAuthHint,
): Exclude<SiteAuthConfig, { type: "auto" }> {
  if (configured.type !== "auto") return configured;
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

/**
 * Self-contained so both content-bridge (direct call) and cdp-driver
 * (`frame.evaluate(hasInPageAuth, auth)`) can run the same function.
 */
export function hasInPageAuth(auth: SiteAuthConfig): boolean {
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

/**
 * Self-contained same-origin fetch with in-page credential resolution so it
 * can be called directly in a content script or serialized via `frame.evaluate`.
 */
export function executeInPageFetch(request: InPageFetchRequest): Promise<RawInPageFetchResult> {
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
    const storage =
      auth.type === "local-storage-bearer" ? window.localStorage : window.sessionStorage;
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

export function formatHttpRequestResult(
  url: string,
  method: string,
  raw: RawInPageFetchResult,
  truncated: { text: string; truncated: boolean; totalBytes: number; shownBytes: number },
): HttpRequestResult {
  return {
    url,
    method,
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
}
