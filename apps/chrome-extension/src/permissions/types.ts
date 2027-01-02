import type {
  BrowserPermissionPolicy,
  LocalPermissionPolicy,
  ReadApprovalOverride,
} from "@/sites/types";

export type BrowserToolCategory = "observe" | "api_read" | "api_write" | "dom_action" | "evaluate";

export type BrowserAuthorizationRequest = {
  toolName: string;
  category: BrowserToolCategory;
  siteName: string;
  tabId: number;
  summary: string;
  reason?: string;
  sessionAllowKey: string;
  method?: string;
  url?: string;
  body?: unknown;
  editableBody?: boolean;
  siteApproveReads?: ReadApprovalOverride;
  details: readonly { label: string; value: string }[];
};

export type PendingBrowserApproval = BrowserAuthorizationRequest & {
  id: string;
  createdAt: number;
};

export type BrowserApprovalDecision =
  | { approved: true; scope: "once" | "session"; editedBody?: unknown }
  | { approved: false; reason?: string };

export type BrowserAuthorizationOutcome =
  | { allowed: true; mode: "auto" | "approved" | "edited"; editedBody?: unknown }
  | { allowed: false; mode: "blocked" | "denied"; message: string };

export type AuditEntry = {
  id: string;
  timestamp: number;
  tabId: number;
  siteName: string;
  toolName: string;
  category: BrowserToolCategory;
  summary: string;
  reason?: string;
  method?: string;
  url?: string;
  requestPayload?: string;
  decision: "auto" | "approved" | "edited" | "denied" | "blocked";
  statusCode?: number;
  durationMs?: number;
  responsePreview?: string;
  error?: string;
};

export type PermissionPolicySnapshot = {
  localPolicy: LocalPermissionPolicy;
  browserPolicy: BrowserPermissionPolicy;
  approveReads: boolean;
};
