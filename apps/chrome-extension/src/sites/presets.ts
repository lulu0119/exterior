import type { SiteProfile } from "./types";

export const genericFallbackProfile: SiteProfile = {
  id: "generic-fallback",
  name: "General Web Page",
  urlPatterns: ["*://*/*"],
  auth: { type: "auto" },
  apiBase: { type: "auto", fallbackPath: "" },
  readOnlyPostPaths: [],
  defaultLocalPolicy: "approval",
  defaultBrowserPolicy: "approval",
  approveReads: "inherit",
  defaultCwd: "",
  promptPresets: [
    {
      id: "summarize-page",
      title: "Inspect current page",
      prompt:
        "Take a browser_snapshot of the current page, summarize what is displayed, and wait for my next instruction.",
    },
    {
      id: "check-errors",
      title: "Check console & network",
      prompt:
        "Inspect browser_console_messages and browser_network_requests on the current page and report any warnings or failed requests.",
    },
  ],
};
