import { describe, expect, it } from "vitest";
import {
  exportSingleSiteProfileJson,
  importSiteProfilesJson,
  mergeSiteProfiles,
} from "./storage";
import type { SiteProfile } from "@/sites/types";

describe("site profile import and merge", () => {
  it("accepts a single site object, an array, or a wrapped object and fills defaults", () => {
    const single = importSiteProfilesJson(
      JSON.stringify({
        name: "Acme Console",
        urlPatterns: ["*://console.acme.test/*"],
      }),
    );
    expect(single).toHaveLength(1);
    expect(single[0]!.id).toMatch(/^site-/);
    expect(single[0]!.auth).toEqual({ type: "auto" });
    expect(single[0]!.apiBase).toEqual({ type: "auto", fallbackPath: "" });
    expect(single[0]!.approveReads).toBe("inherit");

    const wrapped = importSiteProfilesJson(
      JSON.stringify({
        siteProfiles: [
          { name: "Site A", urlPatterns: ["*://a.test/*"] },
          { name: "Site B", urlPatterns: ["*://b.test/*"] },
        ],
      }),
    );
    expect(wrapped).toHaveLength(2);

    const exportedSingle = exportSingleSiteProfileJson(single[0]!);
    expect(importSiteProfilesJson(exportedSingle)[0]!.name).toBe("Acme Console");
  });

  it("merges incoming profiles by id or urlPatterns while preserving unrelated sites", () => {
    const existing: SiteProfile[] = [
      {
        id: "existing-1",
        name: "Local App",
        urlPatterns: ["*://127.0.0.1:3000/*"],
        auth: { type: "auto" },
        apiBase: { type: "auto", fallbackPath: "" },
        readOnlyPostPaths: [],
        defaultLocalPolicy: "approval",
        defaultBrowserPolicy: "approval",
        approveReads: "inherit",
        defaultCwd: "",
        promptPresets: [],
      },
      {
        id: "existing-2",
        name: "Keep Me",
        urlPatterns: ["*://keep.example.test/*"],
        auth: { type: "auto" },
        apiBase: { type: "auto", fallbackPath: "" },
        readOnlyPostPaths: [],
        defaultLocalPolicy: "approval",
        defaultBrowserPolicy: "approval",
        approveReads: "inherit",
        defaultCwd: "",
        promptPresets: [],
      },
    ];

    const incoming = importSiteProfilesJson(
      JSON.stringify([
        {
          name: "Local App Updated",
          urlPatterns: ["*://127.0.0.1:3000/*"],
          defaultLocalPolicy: "full-access",
        },
        {
          name: "Main App",
          urlPatterns: ["*://main.example.test/*"],
          approveReads: "always",
        },
      ]),
    );

    const preview = mergeSiteProfiles(existing, incoming);
    expect(preview.added).toHaveLength(1);
    expect(preview.updated).toHaveLength(1);
    expect(preview.merged).toHaveLength(3);
    expect(preview.updated[0]!.id).toBe("existing-1");
    expect(preview.updated[0]!.defaultLocalPolicy).toBe("full-access");
    expect(preview.entries.map((entry) => entry.action)).toEqual(["update", "add"]);
  });

  it("returns readable errors for invalid JSON or empty files", () => {
    expect(() => importSiteProfilesJson("{bad")).toThrow(/Could not read JSON/);
    expect(() => importSiteProfilesJson("[]")).toThrow(/no site configurations/);
    expect(() => importSiteProfilesJson(JSON.stringify({ name: "Missing URL" }))).toThrow(
      /Invalid site file/,
    );
  });
});
