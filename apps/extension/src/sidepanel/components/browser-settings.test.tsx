import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserController } from "@/browser/client";
import { createPermissionGate } from "@/permissions/engine";
import { defaultExtensionSettings, type ExtensionSettings } from "@/settings/storage";
import { PermissionBar } from "./permission-bar";
import { SettingsPanel } from "./settings-panel";

function makeBrowserMock(): BrowserController {
  return {
    listTabs: vi.fn(async () => []),
    getActiveTab: vi.fn(async () => null),
    getTabFrames: vi.fn(async () => []),
    snapshotTab: vi.fn(async () => {
      throw new Error("unused");
    }),
    sendFrameCommand: vi.fn(async () => undefined as never),
    captureScreenshot: vi.fn(async () => ({ dataUrl: "", mimeType: "image/jpeg" })),
    navigateTab: vi.fn(async () => ""),
    detachDebugger: vi.fn(async () => undefined),
    getDebuggerStatus: vi.fn(async () => ({ attachedTabId: null })),
    syncSiteAccess: vi.fn(async () => undefined),
  };
}

describe("Browser settings and PermissionBar controls", () => {
  const originalChrome = globalThis.chrome;

  afterEach(() => {
    cleanup();
    if (originalChrome === undefined) {
      delete (globalThis as { chrome?: unknown }).chrome;
    } else {
      globalThis.chrome = originalChrome;
    }
  });

  it("lets the user switch between Standard and Enhanced modes and manage allowed websites", async () => {
    const requestMock = vi.fn(async (_req: chrome.permissions.Permissions) => true);
    const removeMock = vi.fn(async (_req: chrome.permissions.Permissions) => true);
    let grantedOrigins = ["https://existing.example.test/*"];

    globalThis.chrome = {
      permissions: {
        getAll: vi.fn(async () => ({ origins: grantedOrigins })),
        contains: vi.fn(async () => false),
        request: vi.fn(async (req: chrome.permissions.Permissions) => {
          const ok = await requestMock(req);
          if (ok && req.origins) grantedOrigins = [...grantedOrigins, ...req.origins];
          return ok;
        }),
        remove: vi.fn(async (req: chrome.permissions.Permissions) => {
          const ok = await removeMock(req);
          if (ok && req.origins) {
            grantedOrigins = grantedOrigins.filter((item) => !req.origins?.includes(item));
          }
          return ok;
        }),
        onAdded: { addListener: vi.fn(), removeListener: vi.fn() },
        onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    } as unknown as typeof chrome;

    const saved: ExtensionSettings[] = [];
    const onSaveSettings = vi.fn(async (next: ExtensionSettings) => {
      saved.push(next);
    });

    const settings = defaultExtensionSettings();
    render(
      <SettingsPanel
        settings={settings}
        activeTab={{
          tabId: 1,
          windowId: 1,
          active: true,
          url: "https://admin.example.test/tickets",
          title: "Tickets",
        }}
        browser={makeBrowserMock()}
        connectedLabel={null}
        authPhase="signed-out"
        permissions={createPermissionGate()}
        onSaveSettings={onSaveSettings}
        onDisconnect={vi.fn()}
        onSignOut={vi.fn(async () => undefined)}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "Browser" }));

    await waitFor(() => {
      expect(screen.getByText("existing.example.test")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Allow admin.example.test" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Allow admin.example.test" }));
    await waitFor(() => {
      expect(requestMock).toHaveBeenCalledWith({ origins: ["https://admin.example.test/*"] });
      expect(screen.getByText("admin.example.test")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("radio", { name: /Enhanced/i }));
    await waitFor(() => {
      expect(saved.at(-1)?.browserMode).toBe("enhanced");
    });

    fireEvent.click(screen.getByRole("radio", { name: /Current tab only/i }));
    await waitFor(() => {
      expect(saved.at(-1)?.siteAccessMode).toBe("active-tab");
    });
  });

  it("shows one-click Allow banner and Enhanced detach control in PermissionBar", () => {
    const onGrant = vi.fn();
    const onDetach = vi.fn();

    render(
      <PermissionBar
        boundTab={{
          tabId: 3,
          windowId: 1,
          active: true,
          url: "https://console.example.test/orders",
          title: "Orders",
        }}
        activeTab={null}
        isCustomProfile={false}
        locked={false}
        mcpStatus="ready"
        browserMode="enhanced"
        enhancedAttached={true}
        needsSiteGrant={true}
        grantBusy={false}
        localPolicy="approval"
        browserPolicy="approval"
        sessionAllowCount={0}
        onToggleLock={vi.fn()}
        onBindActiveTab={vi.fn()}
        onGrantCurrentSite={onGrant}
        onDetachEnhanced={onDetach}
        onLocalPolicyChange={vi.fn()}
        onBrowserPolicyChange={vi.fn()}
        onClearSessionAllows={vi.fn()}
        onSaveCurrentSite={vi.fn()}
        onRefreshTab={vi.fn()}
      />,
    );

    expect(screen.getByText("Access not allowed for console.example.test")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect(onGrant).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /Enhanced/i }));
    expect(onDetach).toHaveBeenCalledTimes(1);
  });
});
