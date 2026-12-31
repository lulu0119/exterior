import type { SiteAuthConfig } from "@/sites/types";

export type ConsoleEntry = {
  timestamp: number;
  level: "log" | "info" | "warn" | "error";
  text: string;
};

export type NetworkEntry = {
  timestamp: number;
  method: string;
  url: string;
  pathname: string;
  status: number;
  ok: boolean;
  durationMs: number;
  error?: string;
};

export type SnapshotElement = {
  ref: string;
  role: string;
  tag: string;
  name: string;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  expanded?: boolean;
  placeholder?: string;
  href?: string;
};

export type FrameSnapshot = {
  frameId: number;
  framePrefix: string;
  isTopFrame: boolean;
  url: string;
  title: string;
  headings: string[];
  elements: SnapshotElement[];
  totalInteractiveCount: number;
  textExcerpt: string;
  textTruncated: boolean;
  totalTextChars: number;
  selection?: string;
};

export type DetectedAuthHint =
  | {
      type: "local-storage-bearer" | "session-storage-bearer";
      storageKey: string;
      jsonPath?: string;
      headerName: string;
      prefix: string;
      verifiedFromTraffic: boolean;
    }
  | {
      type: "same-origin-cookies";
      csrfCookieName?: string;
      csrfHeaderName?: string;
      verifiedFromTraffic: boolean;
    };

export type FrameInfo = {
  frameId: number;
  isTopFrame: boolean;
  url: string;
  origin: string;
  title: string;
  authPresent: boolean;
  observedApiPaths: string[];
  detectedAuth?: DetectedAuthHint;
};

export type TabSummary = {
  tabId: number;
  windowId: number;
  active: boolean;
  url: string;
  title: string;
};

export type TabSnapshot = {
  tabId: number;
  url: string;
  origin: string;
  title: string;
  frames: FrameSnapshot[];
  observedApiPaths: string[];
  authPresent: boolean;
  detectedAuth?: DetectedAuthHint;
};

export type HttpRequestResult = {
  url: string;
  method: string;
  status: number;
  statusText: string;
  ok: boolean;
  durationMs: number;
  contentType: string;
  headers: Record<string, string>;
  body: string;
  truncated: boolean;
  totalBytes: number;
  shownBytes: number;
};

export type ContentBridgeRequest =
  | { type: "page:info"; auth?: SiteAuthConfig }
  | {
      type: "page:snapshot";
      framePrefix: string;
      maxElements?: number;
      maxTextChars?: number;
    }
  | { type: "page:click"; ref?: string; selector?: string; doubleClick?: boolean }
  | {
      type: "page:type";
      ref?: string;
      selector?: string;
      text: string;
      clear?: boolean;
      submit?: boolean;
    }
  | { type: "page:select_option"; ref?: string; selector?: string; value?: string; label?: string }
  | { type: "page:press_key"; key: string; ref?: string; selector?: string }
  | {
      type: "page:scroll";
      direction: "up" | "down" | "left" | "right" | "top" | "bottom";
      amount?: number;
      ref?: string;
      selector?: string;
    }
  | { type: "page:wait"; text?: string; selector?: string; timeoutMs?: number }
  | {
      type: "page:http_request";
      url: string;
      method: string;
      headers: Record<string, string>;
      body?: string;
      auth: SiteAuthConfig;
      timeoutMs?: number;
      maxResponseBytes?: number;
    }
  | { type: "page:telemetry"; kind: "console" | "network"; limit?: number; onlyErrors?: boolean }
  | { type: "page:evaluate"; expression: string };

export type BackgroundRequest =
  | { type: "bg:list_tabs" }
  | { type: "bg:get_active_tab" }
  | { type: "bg:get_tab_frames"; tabId: number; auth?: SiteAuthConfig }
  | {
      type: "bg:snapshot_tab";
      tabId: number;
      auth?: SiteAuthConfig;
      maxElementsPerFrame?: number;
      maxTextCharsPerFrame?: number;
    }
  | {
      type: "bg:frame_command";
      tabId: number;
      frameId?: number;
      command: ContentBridgeRequest;
    }
  | { type: "bg:capture_screenshot"; tabId: number }
  | {
      type: "bg:navigate_tab";
      tabId: number;
      action: "goto" | "back" | "forward" | "reload";
      url?: string;
    };

export type BridgeResponse<T = unknown> = { ok: true; data: T } | { ok: false; error: string };
