import { genericFallbackProfile } from "./presets";
import type { ApiBaseResolver, SiteProfile } from "./types";

const STATIC_ASSET_EXTENSION =
  /\.(js|mjs|cjs|css|map|png|jpe?g|gif|svg|ico|webp|avif|woff2?|ttf|eot|html?|xml|txt)$/i;
const FORBIDDEN_REQUEST_HEADERS = new Set([
  "authorization",
  "cookie",
  "host",
  "origin",
  "referer",
  "proxy-authorization",
]);

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globToRegex(pattern: string): RegExp {
  const parts = pattern.split("*").map(escapeRegex);
  return new RegExp(`^${parts.join(".*")}$`, "i");
}

export function matchUrlPattern(url: string, rawPattern: string): number {
  const pattern = rawPattern.trim();
  if (!pattern) return 0;

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 0;
  }

  const normalizedPattern = pattern.includes("://") ? pattern : `*://${pattern}`;
  const regex = globToRegex(normalizedPattern);
  const candidate = `${parsed.protocol}//${parsed.host}${parsed.pathname}${parsed.search}`;
  if (!regex.test(candidate) && !regex.test(`${parsed.protocol}//${parsed.host}${parsed.pathname}`)) {
    return 0;
  }

  const literalLength = normalizedPattern.replace(/\*/g, "").length;
  const hasExplicitHost = !normalizedPattern.startsWith("*://*");
  return literalLength + (hasExplicitHost ? 100 : 0);
}

export function resolveSiteProfile(url: string, profiles: readonly SiteProfile[]): SiteProfile {
  let bestProfile: SiteProfile | undefined;
  let bestScore = 0;

  for (const profile of profiles) {
    for (const pattern of profile.urlPatterns) {
      const score = matchUrlPattern(url, pattern);
      if (score > bestScore) {
        bestScore = score;
        bestProfile = profile;
      }
    }
  }

  return bestProfile ?? genericFallbackProfile;
}

export function matchesPathPattern(pathname: string, pattern: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed) return false;
  if (trimmed.includes("*")) {
    return globToRegex(trimmed).test(pathname);
  }
  return pathname.includes(trimmed);
}

function normalizeSlashPath(value: string): string {
  const trimmed = value.trim().replace(/^\/+|\/+$/g, "");
  return trimmed ? `/${trimmed}` : "";
}

export function inferApiBaseFromObservedPaths(observedPaths: readonly string[]): string {
  const apiPaths = observedPaths
    .map((raw) => (raw.split("?")[0] ?? "").trim())
    .filter((pathname) => pathname.startsWith("/") && !STATIC_ASSET_EXTENSION.test(pathname));

  if (apiPaths.length === 0) return "";

  const uniquePaths = Array.from(new Set(apiPaths));
  if (uniquePaths.every((pathname) => /\/graphql$/i.test(pathname))) {
    return normalizeSlashPath(uniquePaths[0]!);
  }

  const segmentLists = uniquePaths
    .map((pathname) => pathname.split("/").filter(Boolean))
    .filter((segments) => segments.length > 0);

  if (segmentLists.length === 0) return "";

  if (segmentLists.length === 1) {
    const segments = segmentLists[0]!;
    if (segments.length <= 1) return "";
    const prefix = segments
      .slice(0, Math.min(2, segments.length - 1))
      .filter((segment) => !/^\d+$/.test(segment));
    return prefix.length > 0 ? `/${prefix.join("/")}` : "";
  }

  const prefix: string[] = [];
  const maxDepth = Math.min(3, ...segmentLists.map((segments) => segments.length - 1));
  for (let index = 0; index < maxDepth; index += 1) {
    const candidate = segmentLists[0]![index]!;
    if (/^\d+$/.test(candidate)) break;
    if (segmentLists.every((segments) => segments[index] === candidate)) {
      prefix.push(candidate);
    } else {
      break;
    }
  }

  return prefix.length > 0 ? `/${prefix.join("/")}` : "";
}

export function resolveApiBasePath(
  resolver: ApiBaseResolver,
  context: {
    pageUrl: string;
    frameUrls?: readonly string[];
    observedApiPaths?: readonly string[];
  },
): string {
  if (resolver.type === "static") {
    return normalizeSlashPath(resolver.path);
  }
  const inferred = inferApiBaseFromObservedPaths(context.observedApiPaths ?? []);
  return inferred || normalizeSlashPath(resolver.fallbackPath);
}

export type QueryParamValue = string | number | boolean | readonly (string | number | boolean)[];

export function resolveSafeSameOriginUrl(
  origin: string,
  apiBasePath: string,
  path: string,
  query?: Record<string, QueryParamValue>,
): URL {
  const baseOrigin = new URL(origin);
  if (baseOrigin.protocol !== "http:" && baseOrigin.protocol !== "https:") {
    throw new Error(`Unsupported target origin protocol: ${baseOrigin.protocol}`);
  }

  const trimmed = path.trim();
  if (!trimmed) {
    throw new Error("Request path must not be empty.");
  }
  if (trimmed.startsWith("//")) {
    throw new Error("Protocol-relative URLs are not allowed.");
  }

  let resolved: URL;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    resolved = new URL(trimmed);
  } else if (trimmed.startsWith("/")) {
    resolved = new URL(trimmed, baseOrigin.origin);
  } else {
    const cleanBase = normalizeSlashPath(apiBasePath);
    const joined = cleanBase ? `${cleanBase}/${trimmed}` : `/${trimmed}`;
    resolved = new URL(joined, baseOrigin.origin);
  }

  if (resolved.origin !== baseOrigin.origin) {
    throw new Error(`Cross-origin requests are blocked (${resolved.origin} !== ${baseOrigin.origin}).`);
  }
  if (resolved.username || resolved.password) {
    throw new Error("Credentialed URLs are not allowed.");
  }

  if (query) {
    for (const [key, rawValue] of Object.entries(query)) {
      if (Array.isArray(rawValue)) {
        const arrayKey = key.endsWith("[]") ? key : `${key}[]`;
        for (const item of rawValue) {
          resolved.searchParams.append(arrayKey, String(item));
        }
      } else {
        resolved.searchParams.append(key, String(rawValue));
      }
    }
  }

  return resolved;
}

export function sanitizeRequestHeaders(headers?: Record<string, string>): Record<string, string> {
  const sanitized: Record<string, string> = {};
  if (!headers) return sanitized;
  for (const [key, value] of Object.entries(headers)) {
    const normalized = key.trim().toLowerCase();
    if (!normalized || FORBIDDEN_REQUEST_HEADERS.has(normalized)) continue;
    sanitized[key.trim()] = value;
  }
  return sanitized;
}

export function classifyGraphqlOperation(
  query: string,
): "query" | "mutation" | "subscription" | "unknown" {
  let index = 0;
  const length = query.length;
  while (index < length) {
    const ch = query[index]!;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === ",") {
      index += 1;
      continue;
    }
    if (ch === "#") {
      while (index < length && query[index] !== "\n") index += 1;
      continue;
    }
    break;
  }

  const remaining = query.slice(index);
  if (remaining.startsWith("{")) return "query";
  const match = /^(query|mutation|subscription)\b/i.exec(remaining);
  if (!match) return "unknown";
  return match[1]!.toLowerCase() as "query" | "mutation" | "subscription";
}

export function classifyHttpOperation(input: {
  method: string;
  pathname: string;
  graphqlQuery?: string;
  readOnlyPostPaths?: readonly string[];
}): "read" | "write" {
  const method = input.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return "read";
  }
  if (input.graphqlQuery !== undefined) {
    return classifyGraphqlOperation(input.graphqlQuery) === "query" ? "read" : "write";
  }
  if (method === "POST" && input.readOnlyPostPaths?.length) {
    if (input.readOnlyPostPaths.some((pattern) => matchesPathPattern(input.pathname, pattern))) {
      return "read";
    }
  }
  return "write";
}

const textEncoder = new TextEncoder();

export function truncateTextByBytes(
  text: string,
  maxBytes = 48_000,
): { text: string; truncated: boolean; totalBytes: number; shownBytes: number } {
  const totalBytes = textEncoder.encode(text).byteLength;
  if (totalBytes <= maxBytes) {
    return { text, truncated: false, totalBytes, shownBytes: totalBytes };
  }

  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (textEncoder.encode(text.slice(0, mid)).byteLength <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }

  const sliced = text.slice(0, low);
  const shownBytes = textEncoder.encode(sliced).byteLength;
  return { text: sliced, truncated: true, totalBytes, shownBytes };
}
