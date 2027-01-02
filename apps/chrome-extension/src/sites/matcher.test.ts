import { describe, expect, it } from "vitest";
import {
  classifyGraphqlOperation,
  classifyHttpOperation,
  inferApiBaseFromObservedPaths,
  matchUrlPattern,
  resolveApiBasePath,
  resolveSafeSameOriginUrl,
  resolveSiteProfile,
  sanitizeRequestHeaders,
  truncateTextByBytes,
} from "./matcher";
import { genericFallbackProfile } from "./presets";
import type { SiteProfile } from "./types";

const sampleProfiles: SiteProfile[] = [
  {
    id: "admin-staging",
    name: "Console Staging",
    urlPatterns: ["*://staging.example.test/*"],
    auth: {
      type: "local-storage-bearer",
      storageKey: "adminToken",
      headerName: "Authorization",
      prefix: "Bearer ",
    },
    apiBase: { type: "auto", fallbackPath: "/admin/v1" },
    readOnlyPostPaths: [],
    defaultLocalPolicy: "approval",
    defaultBrowserPolicy: "approval",
    approveReads: "inherit",
    defaultCwd: "",
    promptPresets: [],
  },
  {
    id: "admin-main",
    name: "Console Main",
    urlPatterns: ["*://*.example.test/*"],
    auth: {
      type: "local-storage-bearer",
      storageKey: "adminToken",
      headerName: "Authorization",
      prefix: "Bearer ",
    },
    apiBase: { type: "static", path: "/api/v1" },
    readOnlyPostPaths: [],
    defaultLocalPolicy: "approval",
    defaultBrowserPolicy: "read-only",
    approveReads: "inherit",
    defaultCwd: "",
    promptPresets: [],
  },
];

describe("site profile matching", () => {
  it("picks the most specific matching profile over broader wildcards", () => {
    const staging = resolveSiteProfile("https://staging.example.test/admin/ticket/12", sampleProfiles);
    const main = resolveSiteProfile("https://admin.example.test/myadmin/ticket/12", sampleProfiles);
    const other = resolveSiteProfile("https://other.invalid/dashboard", sampleProfiles);

    expect(staging.id).toBe("admin-staging");
    expect(main.id).toBe("admin-main");
    expect(other.id).toBe(genericFallbackProfile.id);
  });

  it("scores host-explicit patterns higher than catch-all patterns", () => {
    const broad = matchUrlPattern("https://app.example.test/a", "*://*/*");
    const specific = matchUrlPattern("https://app.example.test/a", "*://app.example.test/*");
    expect(specific).toBeGreaterThan(broad);
  });
});

describe("resolveApiBasePath", () => {
  it("infers common API prefixes automatically from observed network paths and supports static overrides", () => {
    expect(
      inferApiBaseFromObservedPaths([
        "/assets/app.js",
        "/tenant-a/v1/tickets/1",
        "/tenant-a/v1/users?page=1",
      ]),
    ).toBe("/tenant-a/v1");

    expect(inferApiBaseFromObservedPaths(["/graphql", "/static/logo.png"])).toBe("/graphql");
    expect(inferApiBaseFromObservedPaths(["/orders/1", "/users/2"])).toBe("");

    expect(
      resolveApiBasePath(
        { type: "auto", fallbackPath: "/api" },
        {
          pageUrl: "https://app.example.test/dashboard",
          observedApiPaths: ["/api/v2/items", "/api/v2/orders/4"],
        },
      ),
    ).toBe("/api/v2");

    expect(
      resolveApiBasePath(
        { type: "auto", fallbackPath: "/api" },
        { pageUrl: "https://app.example.test/dashboard", observedApiPaths: [] },
      ),
    ).toBe("/api");

    expect(
      resolveApiBasePath(
        { type: "static", path: "/custom/v3/" },
        { pageUrl: "https://app.example.test/dashboard", observedApiPaths: ["/api/v2/items"] },
      ),
    ).toBe("/custom/v3");
  });
});

describe("URL safety, classification, and truncation", () => {
  it("resolves relative paths against API base and rejects cross-origin targets", () => {
    const resolved = resolveSafeSameOriginUrl(
      "https://admin.example.test",
      "/manage/v1",
      "ticket/1024",
      { page: 1, status: ["open", "pending"] },
    );
    expect(resolved.href).toBe(
      "https://admin.example.test/manage/v1/ticket/1024?page=1&status%5B%5D=open&status%5B%5D=pending",
    );

    expect(() =>
      resolveSafeSameOriginUrl("https://admin.example.test", "/manage/v1", "https://evil.test/x"),
    ).toThrow(/Cross-origin/);
    expect(() =>
      resolveSafeSameOriginUrl("https://admin.example.test", "/manage/v1", "//evil.test/x"),
    ).toThrow(/Protocol-relative/);
  });

  it("classifies GraphQL queries vs mutations with comments", () => {
    expect(classifyGraphqlOperation("# fetch ticket\nquery GetTicket { ticket { id } }")).toBe("query");
    expect(classifyGraphqlOperation("{ viewer { id } }")).toBe("query");
    expect(classifyGraphqlOperation("# reply\nmutation ReplyTicket { reply }")).toBe("mutation");
  });

  it("classifies HTTP reads and writes including allowlisted read-only POST paths", () => {
    expect(classifyHttpOperation({ method: "GET", pathname: "/admin/v1/ticket" })).toBe("read");
    expect(classifyHttpOperation({ method: "POST", pathname: "/admin/v1/ticket/reply" })).toBe("write");
    expect(
      classifyHttpOperation({
        method: "POST",
        pathname: "/admin/v1/graphql",
        graphqlQuery: "query ListItems { items { id } }",
      }),
    ).toBe("read");
    expect(
      classifyHttpOperation({
        method: "POST",
        pathname: "/admin/v1/graphql",
        graphqlQuery: "mutation DeleteItem { deleteItem }",
      }),
    ).toBe("write");
    expect(
      classifyHttpOperation({
        method: "POST",
        pathname: "/admin/v1/logs/search",
        readOnlyPostPaths: ["*/logs/search"],
      }),
    ).toBe("read");
  });

  it("strips forbidden auth headers and truncates oversized text accurately", () => {
    expect(
      sanitizeRequestHeaders({
        Authorization: "Bearer spoof",
        Cookie: "a=b",
        "X-Trace": "123",
      }),
    ).toEqual({ "X-Trace": "123" });

    const truncated = truncateTextByBytes("你好世界".repeat(10), 20);
    expect(truncated.truncated).toBe(true);
    expect(truncated.shownBytes).toBeLessThanOrEqual(20);
    expect(truncated.totalBytes).toBe(120);
  });
});
