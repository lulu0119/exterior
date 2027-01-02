import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import type { BrowserController } from "@/browser/client";
import type {
  BrowserMode,
  ContentBridgeRequest,
  HttpRequestResult,
  TabSnapshot,
} from "@/browser/protocol";
import { createPermissionGate } from "@/permissions/engine";
import type { SiteProfile } from "@/sites/types";
import { createBrowserMcpServer } from "./browser-mcp-server";

const consoleProfile: SiteProfile = {
  id: "console-main",
  name: "Console",
  urlPatterns: ["*://admin.example.test/*"],
  auth: {
    type: "local-storage-bearer",
    storageKey: "adminToken",
    headerName: "Authorization",
    prefix: "Bearer ",
  },
  apiBase: {
    type: "auto",
    fallbackPath: "/admin/v1",
  },
  readOnlyPostPaths: [],
  defaultLocalPolicy: "approval",
  defaultBrowserPolicy: "approval",
  approveReads: "inherit",
  defaultCwd: "",
  promptPresets: [],
};

describe("browser MCP server", () => {
  it("routes iframe refs from browser_snapshot and enforces browser permissions on HTTP writes", async () => {
    const profiles = [consoleProfile];
    const permissions = createPermissionGate({
      localPolicy: "full-access",
      browserPolicy: "approval",
    });

    let currentMode: BrowserMode = "standard";
    const sendFrameCommand = vi.fn(
      async (
        _tabId: number,
        frameId: number,
        command: ContentBridgeRequest,
        mode?: BrowserMode,
      ) => {
        if (command.type === "page:click") {
          return `Clicked in frame ${frameId} (${command.ref}, mode=${mode ?? "standard"})`;
        }
        if (command.type === "page:http_request") {
          const result: HttpRequestResult = {
            url: command.url,
            method: command.method,
            status: 200,
            statusText: "OK",
            ok: true,
            durationMs: 18,
            contentType: "application/json",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ echoedBody: command.body }),
            truncated: false,
            totalBytes: 32,
            shownBytes: 32,
          };
          return result;
        }
        return "ok";
      },
    );

    const browser: BrowserController = {
      listTabs: async () => [
        {
          tabId: 7,
          windowId: 1,
          active: true,
          url: "https://admin.example.test/panel/plugin/billing",
          title: "Billing Console",
        },
      ],
      getActiveTab: async () => ({
        tabId: 7,
        windowId: 1,
        active: true,
        url: "https://admin.example.test/panel/plugin/billing",
        title: "Billing Console",
      }),
      getTabFrames: async () => [
        {
          frameId: 0,
          isTopFrame: true,
          url: "https://admin.example.test/panel/plugin/billing",
          origin: "https://admin.example.test",
          title: "Admin",
          authPresent: true,
          observedApiPaths: ["/secretdir/v1/payouts", "/secretdir/v1/ticket/1024"],
        },
        {
          frameId: 42,
          isTopFrame: false,
          url: "https://admin.example.test/plugin/billing/index.html",
          origin: "https://admin.example.test",
          title: "Billing Plugin",
          authPresent: true,
          observedApiPaths: [],
        },
      ],
      snapshotTab: async (_tabId, options): Promise<TabSnapshot> => ({
        tabId: 7,
        mode: options?.mode ?? "standard",
        url: "https://admin.example.test/panel/plugin/billing",
        origin: "https://admin.example.test",
        title: "Admin",
        observedApiPaths: ["/secretdir/v1/payouts", "/secretdir/v1/ticket/1024"],
        authPresent: true,
        frames: [
          {
            frameId: 0,
            framePrefix: "f0",
            isTopFrame: true,
            url: "https://admin.example.test/panel/plugin/billing",
            title: "Admin",
            tree: "Admin",
          },
          {
            frameId: 42,
            framePrefix: "f1",
            isTopFrame: false,
            url: "https://admin.example.test/plugin/billing/index.html?api_prefix=secretdir",
            title: "Billing Plugin",
            tree: "[@f1e1]<button>Approve />\nPending payout #88",
          },
        ],
      }),
      sendFrameCommand: sendFrameCommand as BrowserController["sendFrameCommand"],
      captureScreenshot: async () => ({
        dataUrl: "data:image/jpeg;base64,ZmFrZQ==",
        mimeType: "image/jpeg",
      }),
      navigateTab: async () => "Navigated",
      detachDebugger: async () => undefined,
      getDebuggerStatus: async () => ({ attachedTabId: null }),
      syncSiteAccess: async () => undefined,
    };

    const server = createBrowserMcpServer({
      browser,
      permissions,
      getTargetTab: async () => ({
        tab: {
          tabId: 7,
          windowId: 1,
          active: true,
          url: "https://admin.example.test/panel/plugin/billing",
          title: "Billing Console",
        },
        profile: consoleProfile,
      }),
      getSiteProfiles: () => profiles,
      getBrowserMode: () => currentMode,
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "test-agent", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);

    const snapshotResult = await mcpClient.callTool({ name: "browser_snapshot", arguments: {} });
    const snapshotText = (snapshotResult.content as { type: string; text: string }[])[0]!.text;
    expect(snapshotText).toContain("Resolved API Base: /secretdir/v1");
    expect(snapshotText).toContain("[@f1e1]<button>Approve />");

    const getResult = await mcpClient.callTool({
      name: "browser_http_request",
      arguments: {
        method: "GET",
        path: "ticket/1024",
        reason: "Inspect ticket details",
      },
    });
    expect(getResult.isError).toBeFalsy();
    expect(sendFrameCommand).toHaveBeenCalledWith(
      7,
      0,
      expect.objectContaining({
        type: "page:http_request",
        url: "https://admin.example.test/secretdir/v1/ticket/1024",
        method: "GET",
      }),
      "standard",
    );

    currentMode = "enhanced";
    const clickCall = mcpClient.callTool({
      name: "browser_click",
      arguments: { ref: "@f1e1", reason: "Approve payout" },
    });
    await vi.waitFor(() =>
      expect(permissions.store.getState().pendingBrowserApprovals).toHaveLength(1),
    );
    permissions.resolveBrowserApproval(
      permissions.store.getState().pendingBrowserApprovals[0]!.id,
      { approved: true, scope: "once" },
    );
    const clickResult = await clickCall;
    expect((clickResult.content as { type: string; text: string }[])[0]!.text).toBe(
      "Clicked in frame 42 (@f1e1, mode=enhanced)",
    );

    const postCall = mcpClient.callTool({
      name: "browser_http_request",
      arguments: {
        method: "POST",
        path: "ticket/1024/reply",
        body: { content: "initial draft" },
        reason: "Send ticket reply",
      },
    });
    await vi.waitFor(() =>
      expect(permissions.store.getState().pendingBrowserApprovals).toHaveLength(1),
    );
    permissions.resolveBrowserApproval(
      permissions.store.getState().pendingBrowserApprovals[0]!.id,
      { approved: true, scope: "once", editedBody: { content: "human reviewed draft" } },
    );
    const postResult = await postCall;
    expect(postResult.isError).toBeFalsy();
    expect(sendFrameCommand).toHaveBeenLastCalledWith(
      7,
      0,
      expect.objectContaining({
        type: "page:http_request",
        body: JSON.stringify({ content: "human reviewed draft" }),
      }),
      "enhanced",
    );

    permissions.setBrowserPolicy("read-only");
    const blockedEval = await mcpClient.callTool({
      name: "browser_evaluate",
      arguments: { expression: "1 + 1", reason: "Check value" },
    });
    expect(blockedEval.isError).toBe(true);
    expect(permissions.store.getState().auditLog.length).toBeGreaterThanOrEqual(4);

    await mcpClient.close();
    await server.close();
  });
});
