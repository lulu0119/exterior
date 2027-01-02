import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getGrantedSiteAccess,
  isAllSitesPattern,
  originPatternLabel,
  syncDynamicContentScripts,
  toOriginPattern,
} from "./site-permissions";

describe("site permission helpers", () => {
  const originalChrome = globalThis.chrome;

  afterEach(() => {
    if (originalChrome === undefined) {
      delete (globalThis as { chrome?: unknown }).chrome;
    } else {
      globalThis.chrome = originalChrome;
    }
  });

  it("normalizes HTTP/HTTPS URLs to Chrome origin patterns and ignores internal schemes", () => {
    expect(toOriginPattern("https://app.example.com:8443/orders/1?x=1")).toBe(
      "https://app.example.com:8443/*",
    );
    expect(toOriginPattern("chrome://extensions")).toBeNull();
    expect(originPatternLabel("https://app.example.com/*")).toBe("app.example.com");
    expect(isAllSitesPattern("https://*/*")).toBe(true);
    expect(isAllSitesPattern("https://app.example.com/*")).toBe(false);
  });

  it("registers dynamic content scripts only for granted origins and clears them in active-tab mode", async () => {
    const unregisterContentScripts = vi.fn(async () => undefined);
    const registerContentScripts = vi.fn(async () => undefined);
    const getAll = vi.fn(async () => ({
      origins: ["https://b.example.test/*", "https://a.example.test/*"],
    }));

    globalThis.chrome = {
      permissions: {
        getAll,
        contains: vi.fn(async () => true),
      },
      scripting: {
        unregisterContentScripts,
        registerContentScripts,
      },
    } as unknown as typeof chrome;

    const granted = await getGrantedSiteAccess();
    expect(granted).toEqual({
      allSites: false,
      origins: ["https://a.example.test/*", "https://b.example.test/*"],
    });

    await syncDynamicContentScripts("allowed-sites");
    expect(unregisterContentScripts).toHaveBeenCalledTimes(1);
    expect(registerContentScripts).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          id: "exterior-page-observer",
          matches: ["https://a.example.test/*", "https://b.example.test/*"],
          world: "MAIN",
        }),
        expect.objectContaining({
          id: "exterior-content-bridge",
          matches: ["https://a.example.test/*", "https://b.example.test/*"],
        }),
      ]),
    );

    registerContentScripts.mockClear();
    await syncDynamicContentScripts("active-tab");
    expect(registerContentScripts).not.toHaveBeenCalled();
  });
});
