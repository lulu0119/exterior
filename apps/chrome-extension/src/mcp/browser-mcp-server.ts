import type { McpTransport } from "@exterioragentprotocol/sdk/client/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { z } from "zod";
import type { BrowserController } from "@/browser/client";
import type {
  BrowserMode,
  ConsoleEntry,
  DetectedAuthHint,
  HttpRequestResult,
  NetworkEntry,
  TabSummary,
} from "@/browser/protocol";
import { formatSnapshotForAgent, parseFrameRef } from "@/browser/snapshot-format";
import type { PermissionGate } from "@/permissions/engine";
import {
  classifyHttpOperation,
  resolveApiBasePath,
  resolveSafeSameOriginUrl,
  resolveSiteProfile,
  sanitizeRequestHeaders,
  type QueryParamValue,
} from "@/sites/matcher";
import type { SiteAuthConfig, SiteProfile } from "@/sites/types";

function resolveAuthForExecution(
  configured: SiteAuthConfig,
  detected?: DetectedAuthHint,
): SiteAuthConfig {
  if (configured.type !== "auto") return configured;
  if (!detected) return { type: "auto" };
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

export type BoundTabContext = {
  tab: TabSummary;
  profile: SiteProfile;
};

export type BrowserMcpDeps = {
  browser: BrowserController;
  permissions: PermissionGate;
  getTargetTab(): Promise<BoundTabContext>;
  getSiteProfiles(): readonly SiteProfile[];
  getBrowserMode?: () => BrowserMode;
};

type FrameRouteMap = Map<number, Map<string, number>>;

function resolveFrameIdFromRef(
  frameRoutes: FrameRouteMap,
  tabId: number,
  ref?: string,
  explicitFrameId?: number,
): number {
  if (explicitFrameId !== undefined) return explicitFrameId;
  if (!ref) return 0;
  const parsed = parseFrameRef(ref);
  if (!parsed) return 0;
  return frameRoutes.get(tabId)?.get(parsed.framePrefix) ?? 0;
}

function toolText(text: string, isError = false) {
  return {
    content: [{ type: "text" as const, text }],
    ...(isError ? { isError: true } : {}),
  };
}

function formatJsonPreview(value: unknown, maxChars = 1200): string | undefined {
  if (value === undefined) return undefined;
  const raw = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, maxChars)}\n... (${raw.length - maxChars} more chars)`;
}

function buildHttpRequestBody(
  body: unknown,
  graphql?: { query: string; variables?: Record<string, unknown>; operationName?: string },
): { serialized?: string; defaultContentType?: string } {
  if (graphql) {
    return {
      serialized: JSON.stringify({
        query: graphql.query,
        ...(graphql.variables ? { variables: graphql.variables } : {}),
        ...(graphql.operationName ? { operationName: graphql.operationName } : {}),
      }),
      defaultContentType: "application/json",
    };
  }
  if (body === undefined || body === null) return {};
  if (typeof body === "string") return { serialized: body };
  return {
    serialized: JSON.stringify(body),
    defaultContentType: "application/json",
  };
}

export function createBrowserMcpServer(deps: BrowserMcpDeps): McpServer {
  const server = new McpServer({
    name: "exterior-browser",
    version: "0.1.0",
  });
  const frameRoutes: FrameRouteMap = new Map();
  const currentMode = (): BrowserMode => deps.getBrowserMode?.() ?? "standard";

  server.registerTool(
    "browser_list_tabs",
    {
      description:
        "List open HTTP/HTTPS browser tabs with their matched site profile and whether each tab is currently bound to this sidepanel session.",
      inputSchema: {},
    },
    async (_args, { signal }) => {
      const bound = await deps.getTargetTab().catch(() => undefined);
      const auth = await deps.permissions.authorizeBrowserAction(
        {
          toolName: "browser_list_tabs",
          category: "observe",
          siteName: bound?.profile.name ?? "Browser",
          tabId: bound?.tab.tabId ?? -1,
          summary: "List open browser tabs",
          sessionAllowKey: "browser_list_tabs",
          details: [],
        },
        signal,
      );
      if (!auth.allowed) return toolText(auth.message, true);

      const tabs = await deps.browser.listTabs();
      const profiles = deps.getSiteProfiles();
      const lines = tabs.map((tab) => {
        const profile = resolveSiteProfile(tab.url, profiles);
        const markers: string[] = [];
        if (bound?.tab.tabId === tab.tabId) markers.push("BOUND");
        if (tab.active) markers.push("ACTIVE");
        const prefix = markers.length ? `[${markers.join(",")}] ` : "";
        return `${prefix}tabId=${tab.tabId} | ${profile.name} | ${tab.title} | ${tab.url}`;
      });
      return toolText(lines.length > 0 ? lines.join("\n") : "No inspectable HTTP/HTTPS tabs are open.");
    },
  );

  server.registerTool(
    "browser_snapshot",
    {
      description:
        "Capture a structured interactive tree snapshot of the bound browser tab and all accessible same-origin iframes. Returns short element refs (@f0e0, @f1e1, ...) for use with browser_click, browser_type, and browser_select_option.",
      inputSchema: {
        maxCharsPerFrame: z.number().int().min(1000).max(40000).optional(),
      },
    },
    async ({ maxCharsPerFrame }, { signal }) => {
      const { tab, profile } = await deps.getTargetTab();
      const auth = await deps.permissions.authorizeBrowserAction(
        {
          toolName: "browser_snapshot",
          category: "observe",
          siteName: profile.name,
          tabId: tab.tabId,
          summary: `Snapshot ${tab.url}`,
          sessionAllowKey: "browser_snapshot",
          details: [{ label: "URL", value: tab.url }],
        },
        signal,
      );
      if (!auth.allowed) return toolText(auth.message, true);

      const mode = currentMode();
      const snapshot = await deps.browser.snapshotTab(tab.tabId, {
        mode,
        auth: profile.auth,
        maxCharsPerFrame,
      });

      const tabFrames = new Map<string, number>();
      for (const frame of snapshot.frames) {
        tabFrames.set(frame.framePrefix.toLowerCase(), frame.frameId);
      }
      frameRoutes.set(tab.tabId, tabFrames);

      const apiBasePath = resolveApiBasePath(profile.apiBase, {
        pageUrl: snapshot.url,
        frameUrls: snapshot.frames.map((frame) => frame.url),
        observedApiPaths: snapshot.observedApiPaths,
      });

      const detectedAuth = snapshot.detectedAuth;
      const effectiveAuthType =
        profile.auth.type === "auto"
          ? detectedAuth
            ? `auto (${detectedAuth.type})`
            : "auto (same-origin-cookies)"
          : profile.auth.type;

      return toolText(
        formatSnapshotForAgent(snapshot.frames, {
          siteName: profile.name,
          mode: snapshot.mode,
          apiBasePath,
          authType: effectiveAuthType,
          authPresent: snapshot.authPresent,
        }),
      );
    },
  );

  server.registerTool(
    "browser_screenshot",
    {
      description:
        "Capture a visual screenshot of the bound browser tab when layout or visual details cannot be determined from browser_snapshot.",
      inputSchema: {},
    },
    async (_args, { signal }) => {
      const { tab, profile } = await deps.getTargetTab();
      const auth = await deps.permissions.authorizeBrowserAction(
        {
          toolName: "browser_screenshot",
          category: "observe",
          siteName: profile.name,
          tabId: tab.tabId,
          summary: `Screenshot ${tab.url}`,
          sessionAllowKey: "browser_screenshot",
          details: [{ label: "URL", value: tab.url }],
        },
        signal,
      );
      if (!auth.allowed) return toolText(auth.message, true);

      const captured = await deps.browser.captureScreenshot(tab.tabId, currentMode());
      const base64 = captured.dataUrl.replace(/^data:[^;]+;base64,/, "");
      return {
        content: [
          { type: "image" as const, data: base64, mimeType: captured.mimeType },
          { type: "text" as const, text: `Captured screenshot of ${tab.url}` },
        ],
      };
    },
  );

  server.registerTool(
    "browser_console_messages",
    {
      description:
        "Read recent browser console logs, warnings, and uncaught errors captured on the bound tab and its same-origin iframes.",
      inputSchema: {
        limit: z.number().int().min(1).max(120).optional(),
        onlyErrors: z.boolean().optional(),
      },
    },
    async ({ limit, onlyErrors }, { signal }) => {
      const { tab, profile } = await deps.getTargetTab();
      const auth = await deps.permissions.authorizeBrowserAction(
        {
          toolName: "browser_console_messages",
          category: "observe",
          siteName: profile.name,
          tabId: tab.tabId,
          summary: "Read browser console messages",
          sessionAllowKey: "browser_console_messages",
          details: [{ label: "URL", value: tab.url }],
        },
        signal,
      );
      if (!auth.allowed) return toolText(auth.message, true);

      const mode = currentMode();
      const frames = await deps.browser.getTabFrames(tab.tabId, profile.auth, mode);
      const entries: string[] = [];
      for (const frame of frames) {
        try {
          const logs = await deps.browser.sendFrameCommand<ConsoleEntry[]>(
            tab.tabId,
            frame.frameId,
            {
              type: "page:telemetry",
              kind: "console",
              limit,
              onlyErrors,
            },
            mode,
          );
          for (const item of logs) {
            const time = new Date(item.timestamp).toISOString();
            entries.push(
              `[${time}] [${item.level.toUpperCase()}] [frame:${frame.frameId}] ${item.text}`,
            );
          }
        } catch {
          continue;
        }
      }

      return toolText(
        entries.length > 0 ? entries.slice(-(limit ?? 50)).join("\n") : "No console messages captured.",
      );
    },
  );

  server.registerTool(
    "browser_network_requests",
    {
      description:
        "Inspect recent same-page fetch/XHR network requests (method, URL, status, duration) captured on the bound tab and its same-origin iframes. Credentials and bodies are never recorded.",
      inputSchema: {
        limit: z.number().int().min(1).max(120).optional(),
        onlyErrors: z.boolean().optional(),
      },
    },
    async ({ limit, onlyErrors }, { signal }) => {
      const { tab, profile } = await deps.getTargetTab();
      const auth = await deps.permissions.authorizeBrowserAction(
        {
          toolName: "browser_network_requests",
          category: "observe",
          siteName: profile.name,
          tabId: tab.tabId,
          summary: "Read browser network telemetry",
          sessionAllowKey: "browser_network_requests",
          details: [{ label: "URL", value: tab.url }],
        },
        signal,
      );
      if (!auth.allowed) return toolText(auth.message, true);

      const mode = currentMode();
      const frames = await deps.browser.getTabFrames(tab.tabId, profile.auth, mode);
      const entries: string[] = [];
      for (const frame of frames) {
        try {
          const requests = await deps.browser.sendFrameCommand<NetworkEntry[]>(
            tab.tabId,
            frame.frameId,
            {
              type: "page:telemetry",
              kind: "network",
              limit,
              onlyErrors,
            },
            mode,
          );
          for (const item of requests) {
            const time = new Date(item.timestamp).toISOString();
            const err = item.error ? ` error=${item.error}` : "";
            entries.push(
              `[${time}] ${item.method} ${item.status} ${item.pathname} (${item.durationMs}ms)${err}`,
            );
          }
        } catch {
          continue;
        }
      }

      return toolText(
        entries.length > 0 ? entries.slice(-(limit ?? 50)).join("\n") : "No network requests captured.",
      );
    },
  );

  server.registerTool(
    "browser_http_request",
    {
      description:
        "Send a same-origin HTTP or GraphQL request through the bound browser tab using the current logged-in session/token defined by the site profile. Relative paths resolve against the site's resolved API base path. Never exposes raw tokens.",
      inputSchema: {
        method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]).default("GET"),
        path: z.string().min(1),
        query: z
          .record(
            z.string(),
            z.union([
              z.string(),
              z.number(),
              z.boolean(),
              z.array(z.union([z.string(), z.number(), z.boolean()])),
            ]),
          )
          .optional(),
        headers: z.record(z.string(), z.string()).optional(),
        body: z.unknown().optional(),
        graphql: z
          .object({
            query: z.string().min(1),
            variables: z.record(z.string(), z.unknown()).optional(),
            operationName: z.string().optional(),
          })
          .optional(),
        reason: z.string().min(1),
        timeoutMs: z.number().int().min(1000).max(60000).optional(),
        maxResponseBytes: z.number().int().min(1024).max(200000).optional(),
      },
    },
    async (input, { signal }) => {
      const { tab, profile } = await deps.getTargetTab();
      const mode = currentMode();
      const frames = await deps.browser.getTabFrames(tab.tabId, profile.auth, mode);
      const topOrigin = new URL(tab.url).origin;
      const observedApiPaths = Array.from(new Set(frames.flatMap((frame) => frame.observedApiPaths)));
      const detectedAuth = frames.find((frame) => frame.detectedAuth)?.detectedAuth;
      const executionAuth = resolveAuthForExecution(profile.auth, detectedAuth);
      const apiBasePath = resolveApiBasePath(profile.apiBase, {
        pageUrl: tab.url,
        frameUrls: frames.map((frame) => frame.url),
        observedApiPaths,
      });

      const method = input.graphql ? "POST" : input.method.toUpperCase();
      const resolvedUrl = resolveSafeSameOriginUrl(
        topOrigin,
        apiBasePath,
        input.path,
        input.query as Record<string, QueryParamValue> | undefined,
      );

      const operation = classifyHttpOperation({
        method,
        pathname: resolvedUrl.pathname,
        graphqlQuery: input.graphql?.query,
        readOnlyPostPaths: profile.readOnlyPostPaths,
      });
      const category = operation === "read" ? "api_read" : "api_write";
      const sanitizedHeaders = sanitizeRequestHeaders(input.headers);
      const effectiveBody = input.graphql
        ? {
            query: input.graphql.query,
            ...(input.graphql.variables ? { variables: input.graphql.variables } : {}),
            ...(input.graphql.operationName ? { operationName: input.graphql.operationName } : {}),
          }
        : input.body;

      const auth = await deps.permissions.authorizeBrowserAction(
        {
          toolName: "browser_http_request",
          category,
          siteName: profile.name,
          tabId: tab.tabId,
          summary: `${method} ${resolvedUrl.pathname}${resolvedUrl.search}`,
          reason: input.reason,
          sessionAllowKey: `browser_http_request:${method}:${resolvedUrl.pathname}`,
          method,
          url: resolvedUrl.href,
          body: effectiveBody,
          editableBody: effectiveBody !== undefined,
          siteApproveReads: profile.approveReads,
          details: [
            { label: "Site", value: profile.name },
            { label: "Request", value: `${method} ${resolvedUrl.pathname}${resolvedUrl.search}` },
            { label: "Classification", value: operation === "read" ? "Read" : "Write" },
            { label: "Reason", value: input.reason },
          ],
        },
        signal,
      );

      const finalBodyValue = auth.allowed && auth.editedBody !== undefined ? auth.editedBody : effectiveBody;
      const auditId = deps.permissions.recordAudit({
        tabId: tab.tabId,
        siteName: profile.name,
        toolName: "browser_http_request",
        category,
        summary: `${method} ${resolvedUrl.pathname}${resolvedUrl.search}`,
        reason: input.reason,
        method,
        url: resolvedUrl.href,
        requestPayload: formatJsonPreview(finalBodyValue, 4000),
        decision: auth.mode,
        ...(auth.allowed ? {} : { error: auth.message }),
      });

      if (!auth.allowed) {
        return toolText(auth.message, true);
      }

      const payload =
        auth.editedBody !== undefined
          ? buildHttpRequestBody(auth.editedBody)
          : buildHttpRequestBody(input.body, input.graphql);
      const headers = { ...sanitizedHeaders };
      const hasContentType = Object.keys(headers).some((key) => key.toLowerCase() === "content-type");
      if (!hasContentType && payload.defaultContentType) {
        headers["Content-Type"] = payload.defaultContentType;
      }

      try {
        const result = await deps.browser.sendFrameCommand<HttpRequestResult>(
          tab.tabId,
          0,
          {
            type: "page:http_request",
            url: resolvedUrl.href,
            method,
            headers,
            body: payload.serialized,
            auth: executionAuth,
            timeoutMs: input.timeoutMs,
            maxResponseBytes: input.maxResponseBytes,
          },
          mode,
        );

        deps.permissions.updateAudit(auditId, {
          statusCode: result.status,
          durationMs: result.durationMs,
          responsePreview: formatJsonPreview(result.body, 2000),
          ...(result.ok ? {} : { error: `HTTP ${result.status} ${result.statusText}` }),
        });

        const lines = [
          `${result.method} ${resolvedUrl.pathname}${resolvedUrl.search} -> HTTP ${result.status} ${result.statusText} (${result.durationMs}ms)`,
          `Content-Type: ${result.contentType || "unknown"}`,
        ];
        if (result.truncated) {
          lines.push(
            `[Truncated response: showing ${result.shownBytes} of ${result.totalBytes} bytes; add filters or pagination]`,
          );
        }
        lines.push("", result.body);
        return toolText(lines.join("\n"), !result.ok);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        deps.permissions.updateAudit(auditId, { error: message });
        return toolText(`Request failed: ${message}`, true);
      }
    },
  );

  server.registerTool(
    "browser_click",
    {
      description:
        "Click an interactive element in the bound tab or one of its same-origin iframes using a ref from browser_snapshot or a CSS selector.",
      inputSchema: {
        ref: z.string().optional(),
        selector: z.string().optional(),
        frameId: z.number().int().optional(),
        doubleClick: z.boolean().optional(),
        reason: z.string().min(1),
      },
    },
    async ({ ref, selector, frameId, doubleClick, reason }, { signal }) => {
      const { tab, profile } = await deps.getTargetTab();
      const targetFrameId = resolveFrameIdFromRef(frameRoutes, tab.tabId, ref, frameId);
      const targetDesc = ref ?? selector ?? "(missing target)";
      const auth = await deps.permissions.authorizeBrowserAction(
        {
          toolName: "browser_click",
          category: "dom_action",
          siteName: profile.name,
          tabId: tab.tabId,
          summary: `Click ${targetDesc}`,
          reason,
          sessionAllowKey: `browser_click:${targetFrameId}`,
          details: [
            { label: "Target", value: targetDesc },
            { label: "Frame", value: String(targetFrameId) },
            { label: "Reason", value: reason },
          ],
        },
        signal,
      );

      const auditId = deps.permissions.recordAudit({
        tabId: tab.tabId,
        siteName: profile.name,
        toolName: "browser_click",
        category: "dom_action",
        summary: `Click ${targetDesc}`,
        reason,
        decision: auth.mode,
        ...(auth.allowed ? {} : { error: auth.message }),
      });

      if (!auth.allowed) return toolText(auth.message, true);

      try {
        const result = await deps.browser.sendFrameCommand<string>(
          tab.tabId,
          targetFrameId,
          {
            type: "page:click",
            ref,
            selector,
            doubleClick,
          },
          currentMode(),
        );
        deps.permissions.updateAudit(auditId, { responsePreview: result });
        return toolText(result);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        deps.permissions.updateAudit(auditId, { error: message });
        return toolText(message, true);
      }
    },
  );

  server.registerTool(
    "browser_type",
    {
      description:
        "Type or fill text into an input, textarea, or rich-text contenteditable editor by ref or selector. Does not submit unless submit=true.",
      inputSchema: {
        ref: z.string().optional(),
        selector: z.string().optional(),
        frameId: z.number().int().optional(),
        text: z.string(),
        clear: z.boolean().default(true),
        submit: z.boolean().default(false),
        reason: z.string().min(1),
      },
    },
    async ({ ref, selector, frameId, text, clear, submit, reason }, { signal }) => {
      const { tab, profile } = await deps.getTargetTab();
      const targetFrameId = resolveFrameIdFromRef(frameRoutes, tab.tabId, ref, frameId);
      const targetDesc = ref ?? selector ?? "(missing target)";
      const auth = await deps.permissions.authorizeBrowserAction(
        {
          toolName: "browser_type",
          category: "dom_action",
          siteName: profile.name,
          tabId: tab.tabId,
          summary: `Fill ${targetDesc}${submit ? " + submit" : ""}`,
          reason,
          sessionAllowKey: `browser_type:${targetFrameId}:${submit ? "submit" : "draft"}`,
          body: text,
          details: [
            { label: "Target", value: targetDesc },
            { label: "Submit", value: submit ? "Yes" : "No (draft only)" },
            { label: "Reason", value: reason },
          ],
        },
        signal,
      );

      const auditId = deps.permissions.recordAudit({
        tabId: tab.tabId,
        siteName: profile.name,
        toolName: "browser_type",
        category: "dom_action",
        summary: `Fill ${targetDesc}`,
        reason,
        requestPayload: formatJsonPreview(text, 1000),
        decision: auth.mode,
        ...(auth.allowed ? {} : { error: auth.message }),
      });

      if (!auth.allowed) return toolText(auth.message, true);

      try {
        const result = await deps.browser.sendFrameCommand<string>(
          tab.tabId,
          targetFrameId,
          {
            type: "page:type",
            ref,
            selector,
            text,
            clear,
            submit,
          },
          currentMode(),
        );
        deps.permissions.updateAudit(auditId, { responsePreview: result });
        return toolText(result);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        deps.permissions.updateAudit(auditId, { error: message });
        return toolText(message, true);
      }
    },
  );

  server.registerTool(
    "browser_select_option",
    {
      description: "Select an option in a <select> element by value or visible label.",
      inputSchema: {
        ref: z.string().optional(),
        selector: z.string().optional(),
        frameId: z.number().int().optional(),
        value: z.string().optional(),
        label: z.string().optional(),
        reason: z.string().min(1),
      },
    },
    async ({ ref, selector, frameId, value, label, reason }, { signal }) => {
      const { tab, profile } = await deps.getTargetTab();
      const targetFrameId = resolveFrameIdFromRef(frameRoutes, tab.tabId, ref, frameId);
      const targetDesc = ref ?? selector ?? "(missing target)";
      const auth = await deps.permissions.authorizeBrowserAction(
        {
          toolName: "browser_select_option",
          category: "dom_action",
          siteName: profile.name,
          tabId: tab.tabId,
          summary: `Select "${label ?? value ?? ""}" on ${targetDesc}`,
          reason,
          sessionAllowKey: `browser_select_option:${targetFrameId}`,
          details: [
            { label: "Target", value: targetDesc },
            { label: "Option", value: label ?? value ?? "" },
            { label: "Reason", value: reason },
          ],
        },
        signal,
      );
      if (!auth.allowed) return toolText(auth.message, true);

      const result = await deps.browser.sendFrameCommand<string>(
        tab.tabId,
        targetFrameId,
        {
          type: "page:select_option",
          ref,
          selector,
          value,
          label,
        },
        currentMode(),
      );
      return toolText(result);
    },
  );

  server.registerTool(
    "browser_press_key",
    {
      description: "Press a keyboard key (such as Enter, Escape, or Tab) on an element or the currently focused control.",
      inputSchema: {
        key: z.string().min(1),
        ref: z.string().optional(),
        selector: z.string().optional(),
        frameId: z.number().int().optional(),
        reason: z.string().min(1),
      },
    },
    async ({ key, ref, selector, frameId, reason }, { signal }) => {
      const { tab, profile } = await deps.getTargetTab();
      const targetFrameId = resolveFrameIdFromRef(frameRoutes, tab.tabId, ref, frameId);
      const auth = await deps.permissions.authorizeBrowserAction(
        {
          toolName: "browser_press_key",
          category: "dom_action",
          siteName: profile.name,
          tabId: tab.tabId,
          summary: `Press key "${key}"`,
          reason,
          sessionAllowKey: `browser_press_key:${key}`,
          details: [
            { label: "Key", value: key },
            { label: "Reason", value: reason },
          ],
        },
        signal,
      );
      if (!auth.allowed) return toolText(auth.message, true);

      const result = await deps.browser.sendFrameCommand<string>(
        tab.tabId,
        targetFrameId,
        {
          type: "page:press_key",
          key,
          ref,
          selector,
        },
        currentMode(),
      );
      return toolText(result);
    },
  );

  server.registerTool(
    "browser_scroll",
    {
      description: "Scroll the page or a scrollable container inside the bound tab.",
      inputSchema: {
        direction: z.enum(["up", "down", "left", "right", "top", "bottom"]),
        amount: z.number().int().min(50).max(5000).optional(),
        ref: z.string().optional(),
        selector: z.string().optional(),
        frameId: z.number().int().optional(),
      },
    },
    async ({ direction, amount, ref, selector, frameId }, { signal }) => {
      const { tab, profile } = await deps.getTargetTab();
      const targetFrameId = resolveFrameIdFromRef(frameRoutes, tab.tabId, ref, frameId);
      const auth = await deps.permissions.authorizeBrowserAction(
        {
          toolName: "browser_scroll",
          category: "observe",
          siteName: profile.name,
          tabId: tab.tabId,
          summary: `Scroll ${direction}`,
          sessionAllowKey: "browser_scroll",
          details: [{ label: "Direction", value: direction }],
        },
        signal,
      );
      if (!auth.allowed) return toolText(auth.message, true);

      const result = await deps.browser.sendFrameCommand<string>(
        tab.tabId,
        targetFrameId,
        {
          type: "page:scroll",
          direction,
          amount,
          ref,
          selector,
        },
        currentMode(),
      );
      return toolText(result);
    },
  );

  server.registerTool(
    "browser_navigate",
    {
      description: "Navigate the bound browser tab to an HTTP/HTTPS URL, or go back, forward, or reload.",
      inputSchema: {
        action: z.enum(["goto", "back", "forward", "reload"]).default("goto"),
        url: z.string().optional(),
        reason: z.string().min(1),
      },
    },
    async ({ action, url, reason }, { signal }) => {
      const { tab, profile } = await deps.getTargetTab();
      let targetUrl = url;
      if (action === "goto") {
        if (!url) return toolText("url is required when action is goto.", true);
        const parsed = new URL(url, tab.url);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          return toolText(`Unsupported navigation protocol: ${parsed.protocol}`, true);
        }
        targetUrl = parsed.href;
      }

      const summary = action === "goto" ? `Navigate to ${targetUrl}` : `Navigate ${action}`;
      const auth = await deps.permissions.authorizeBrowserAction(
        {
          toolName: "browser_navigate",
          category: "dom_action",
          siteName: profile.name,
          tabId: tab.tabId,
          summary,
          reason,
          sessionAllowKey: `browser_navigate:${action}`,
          url: targetUrl,
          details: [
            { label: "Action", value: summary },
            { label: "Reason", value: reason },
          ],
        },
        signal,
      );

      const auditId = deps.permissions.recordAudit({
        tabId: tab.tabId,
        siteName: profile.name,
        toolName: "browser_navigate",
        category: "dom_action",
        summary,
        reason,
        url: targetUrl,
        decision: auth.mode,
        ...(auth.allowed ? {} : { error: auth.message }),
      });

      if (!auth.allowed) return toolText(auth.message, true);

      const result = await deps.browser.navigateTab(tab.tabId, action, targetUrl);
      deps.permissions.updateAudit(auditId, { responsePreview: result });
      return toolText(result);
    },
  );

  server.registerTool(
    "browser_wait",
    {
      description: "Wait for text or a CSS selector to appear on the bound tab, or wait for a short delay.",
      inputSchema: {
        text: z.string().optional(),
        selector: z.string().optional(),
        frameId: z.number().int().optional(),
        timeoutMs: z.number().int().min(100).max(30000).optional(),
      },
    },
    async ({ text, selector, frameId, timeoutMs }, { signal }) => {
      const { tab, profile } = await deps.getTargetTab();
      const auth = await deps.permissions.authorizeBrowserAction(
        {
          toolName: "browser_wait",
          category: "observe",
          siteName: profile.name,
          tabId: tab.tabId,
          summary: `Wait for ${text ?? selector ?? `${timeoutMs ?? 1000}ms`}`,
          sessionAllowKey: "browser_wait",
          details: [],
        },
        signal,
      );
      if (!auth.allowed) return toolText(auth.message, true);

      const result = await deps.browser.sendFrameCommand<string>(
        tab.tabId,
        frameId ?? 0,
        {
          type: "page:wait",
          text,
          selector,
          timeoutMs,
        },
        currentMode(),
      );
      return toolText(result);
    },
  );

  server.registerTool(
    "browser_evaluate",
    {
      description:
        "Evaluate a JavaScript expression in the bound page's MAIN world as an escape hatch when browser_snapshot and browser_http_request are insufficient. Always blocked in Read-Only mode and requires explicit approval in Approval mode.",
      inputSchema: {
        expression: z.string().min(1),
        frameId: z.number().int().optional(),
        reason: z.string().min(1),
      },
    },
    async ({ expression, frameId, reason }, { signal }) => {
      const { tab, profile } = await deps.getTargetTab();
      const auth = await deps.permissions.authorizeBrowserAction(
        {
          toolName: "browser_evaluate",
          category: "evaluate",
          siteName: profile.name,
          tabId: tab.tabId,
          summary: "Evaluate JavaScript in page",
          reason,
          sessionAllowKey: "browser_evaluate",
          body: expression,
          details: [
            { label: "Frame", value: String(frameId ?? 0) },
            { label: "Reason", value: reason },
          ],
        },
        signal,
      );

      const auditId = deps.permissions.recordAudit({
        tabId: tab.tabId,
        siteName: profile.name,
        toolName: "browser_evaluate",
        category: "evaluate",
        summary: "Evaluate JavaScript in page",
        reason,
        requestPayload: formatJsonPreview(expression, 1500),
        decision: auth.mode,
        ...(auth.allowed ? {} : { error: auth.message }),
      });

      if (!auth.allowed) return toolText(auth.message, true);

      try {
        const result = await deps.browser.sendFrameCommand<string>(
          tab.tabId,
          frameId ?? 0,
          {
            type: "page:evaluate",
            expression,
          },
          currentMode(),
        );
        deps.permissions.updateAudit(auditId, { responsePreview: formatJsonPreview(result, 1500) });
        return toolText(result);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        deps.permissions.updateAudit(auditId, { error: message });
        return toolText(message, true);
      }
    },
  );

  return server;
}

export function attachBrowserMcpTransport(deps: BrowserMcpDeps, transport: McpTransport): McpServer {
  const server = createBrowserMcpServer(deps);
  void server.connect(transport as unknown as Transport);
  return server;
}
