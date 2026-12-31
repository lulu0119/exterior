import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { createStore } from "zustand/vanilla";
import type { BrowserPermissionPolicy, LocalPermissionPolicy } from "@/sites/types";
import type {
  AuditEntry,
  BrowserApprovalDecision,
  BrowserAuthorizationOutcome,
  BrowserAuthorizationRequest,
  PendingBrowserApproval,
} from "./types";

const LOCAL_READ_ONLY_KINDS = new Set(["read", "search", "think"]);
const MAX_AUDIT_ENTRIES = 200;

export type LocalPermissionResolution =
  | { action: "ask" }
  | { action: "auto-allow"; optionId: string }
  | { action: "auto-deny"; optionId?: string };

export function evaluateLocalPermission(
  policy: LocalPermissionPolicy,
  request: RequestPermissionRequest,
): LocalPermissionResolution {
  const allowAlways = request.options.find((option) => option.kind === "allow_always");
  const allowOnce = request.options.find((option) => option.kind === "allow_once");
  const rejectOnce = request.options.find((option) => option.kind === "reject_once");
  const rejectAlways = request.options.find((option) => option.kind === "reject_always");

  if (policy === "full-access") {
    const option = allowAlways ?? allowOnce;
    return option ? { action: "auto-allow", optionId: option.optionId } : { action: "ask" };
  }

  if (policy === "read-only") {
    const kind = request.toolCall.kind ?? "other";
    if (LOCAL_READ_ONLY_KINDS.has(kind)) {
      const option = allowOnce ?? allowAlways;
      return option ? { action: "auto-allow", optionId: option.optionId } : { action: "ask" };
    }
    return { action: "auto-deny", optionId: (rejectOnce ?? rejectAlways)?.optionId };
  }

  return { action: "ask" };
}

export type PermissionGateState = {
  localPolicy: LocalPermissionPolicy;
  browserPolicy: BrowserPermissionPolicy;
  approveReads: boolean;
  sessionAllowKeys: readonly string[];
  pendingBrowserApprovals: readonly PendingBrowserApproval[];
  auditLog: readonly AuditEntry[];
};

export function createPermissionGate(initial?: {
  localPolicy?: LocalPermissionPolicy;
  browserPolicy?: BrowserPermissionPolicy;
  approveReads?: boolean;
}) {
  const store = createStore<PermissionGateState>(() => ({
    localPolicy: initial?.localPolicy ?? "approval",
    browserPolicy: initial?.browserPolicy ?? "approval",
    approveReads: initial?.approveReads ?? false,
    sessionAllowKeys: [],
    pendingBrowserApprovals: [],
    auditLog: [],
  }));

  const resolvers = new Map<string, (decision: BrowserApprovalDecision) => void>();

  function setLocalPolicy(policy: LocalPermissionPolicy): void {
    store.setState({ localPolicy: policy });
  }

  function setBrowserPolicy(policy: BrowserPermissionPolicy): void {
    store.setState({ browserPolicy: policy });
  }

  function setApproveReads(approveReads: boolean): void {
    store.setState({ approveReads });
  }

  function clearSessionAllows(): void {
    store.setState({ sessionAllowKeys: [] });
  }

  function recordAudit(entry: Omit<AuditEntry, "id" | "timestamp">): string {
    const id = crypto.randomUUID();
    const fullEntry: AuditEntry = {
      ...entry,
      id,
      timestamp: Date.now(),
    };
    store.setState((current) => ({
      auditLog: [fullEntry, ...current.auditLog].slice(0, MAX_AUDIT_ENTRIES),
    }));
    return id;
  }

  function updateAudit(id: string, patch: Partial<AuditEntry>): void {
    store.setState((current) => ({
      auditLog: current.auditLog.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    }));
  }

  function clearAuditLog(): void {
    store.setState({ auditLog: [] });
  }

  function cancelPendingApprovals(reason = "Session ended."): void {
    for (const resolve of resolvers.values()) {
      resolve({ approved: false, reason });
    }
    resolvers.clear();
    store.setState({ pendingBrowserApprovals: [] });
  }

  function resolveBrowserApproval(id: string, decision: BrowserApprovalDecision): void {
    const resolve = resolvers.get(id);
    if (!resolve) return;
    resolvers.delete(id);
    const pending = store.getState().pendingBrowserApprovals.find((item) => item.id === id);
    store.setState((current) => ({
      pendingBrowserApprovals: current.pendingBrowserApprovals.filter((item) => item.id !== id),
      ...(decision.approved && decision.scope === "session" && pending
        ? {
            sessionAllowKeys: current.sessionAllowKeys.includes(pending.sessionAllowKey)
              ? current.sessionAllowKeys
              : [...current.sessionAllowKeys, pending.sessionAllowKey],
          }
        : {}),
    }));
    resolve(decision);
  }

  async function authorizeBrowserAction(
    request: BrowserAuthorizationRequest,
    signal?: AbortSignal,
  ): Promise<BrowserAuthorizationOutcome> {
    if (signal?.aborted) {
      return { allowed: false, mode: "denied", message: "Request was cancelled." };
    }

    const { browserPolicy, approveReads, sessionAllowKeys } = store.getState();

    if (browserPolicy === "full-access") {
      return { allowed: true, mode: "auto" };
    }

    const isReadOnlyCategory = request.category === "observe" || request.category === "api_read";

    if (browserPolicy === "read-only") {
      if (isReadOnlyCategory) {
        return { allowed: true, mode: "auto" };
      }
      return {
        allowed: false,
        mode: "blocked",
        message: `Blocked by Browser Read-Only policy (${request.toolName}: ${request.summary}). Ask the user to switch Browser permissions to Approval or Full Access, or propose the action for them to execute.`,
      };
    }

    if (request.category === "observe") {
      return { allowed: true, mode: "auto" };
    }
    const mustApproveRead =
      request.siteApproveReads === "always"
        ? true
        : request.siteApproveReads === "never"
          ? false
          : approveReads;
    if (request.category === "api_read" && !mustApproveRead) {
      return { allowed: true, mode: "auto" };
    }
    if (sessionAllowKeys.includes(request.sessionAllowKey)) {
      return { allowed: true, mode: "auto" };
    }

    const approvalId = crypto.randomUUID();
    const pendingItem: PendingBrowserApproval = {
      ...request,
      id: approvalId,
      createdAt: Date.now(),
    };

    const decision = await new Promise<BrowserApprovalDecision>((resolve) => {
      const finish = (result: BrowserApprovalDecision) => {
        resolvers.delete(approvalId);
        store.setState((current) => ({
          pendingBrowserApprovals: current.pendingBrowserApprovals.filter(
            (item) => item.id !== approvalId,
          ),
        }));
        resolve(result);
      };

      resolvers.set(approvalId, finish);
      store.setState((current) => ({
        pendingBrowserApprovals: [...current.pendingBrowserApprovals, pendingItem],
      }));

      signal?.addEventListener(
        "abort",
        () => finish({ approved: false, reason: "Cancelled by agent or user." }),
        { once: true },
      );
    });

    if (!decision.approved) {
      const detail = decision.reason?.trim()
        ? `User denied ${request.toolName}: ${decision.reason.trim()}`
        : `User denied ${request.toolName} (${request.summary}).`;
      return { allowed: false, mode: "denied", message: detail };
    }

    if (decision.editedBody !== undefined) {
      return { allowed: true, mode: "edited", editedBody: decision.editedBody };
    }
    return { allowed: true, mode: "approved" };
  }

  return {
    store,
    setLocalPolicy,
    setBrowserPolicy,
    setApproveReads,
    clearSessionAllows,
    recordAudit,
    updateAudit,
    clearAuditLog,
    cancelPendingApprovals,
    resolveBrowserApproval,
    authorizeBrowserAction,
  };
}

export type PermissionGate = ReturnType<typeof createPermissionGate>;
