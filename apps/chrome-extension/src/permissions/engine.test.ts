import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { describe, expect, it } from "vitest";
import { createPermissionGate, evaluateLocalPermission } from "./engine";

function makeAcpPermission(kind: "read" | "edit" | "execute"): RequestPermissionRequest {
  return {
    sessionId: "s-1",
    toolCall: {
      toolCallId: `tc-${kind}`,
      title: `Run ${kind}`,
      kind,
    },
    options: [
      { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
      { optionId: "allow-always", name: "Always allow", kind: "allow_always" },
      { optionId: "reject-once", name: "Deny", kind: "reject_once" },
    ],
  };
}

describe("local agent permission evaluation", () => {
  it("auto-allows edits and git commands in full-access mode", () => {
    expect(evaluateLocalPermission("full-access", makeAcpPermission("edit"))).toEqual({
      action: "auto-allow",
      optionId: "allow-always",
    });
    expect(evaluateLocalPermission("full-access", makeAcpPermission("execute"))).toEqual({
      action: "auto-allow",
      optionId: "allow-always",
    });
  });

  it("allows reads and denies mutations in read-only mode", () => {
    expect(evaluateLocalPermission("read-only", makeAcpPermission("read"))).toEqual({
      action: "auto-allow",
      optionId: "allow-once",
    });
    expect(evaluateLocalPermission("read-only", makeAcpPermission("edit"))).toEqual({
      action: "auto-deny",
      optionId: "reject-once",
    });
  });

  it("prompts for confirmation in approval mode", () => {
    expect(evaluateLocalPermission("approval", makeAcpPermission("edit"))).toEqual({
      action: "ask",
    });
  });
});

describe("browser permission gate", () => {
  const writeRequest = {
    toolName: "browser_http_request",
    category: "api_write" as const,
    siteName: "Console",
    tabId: 1,
    summary: "POST /admin/v1/ticket/reply",
    reason: "Send reply to customer",
    sessionAllowKey: "browser_http_request:POST:/admin/v1/ticket/reply",
    body: { content: "hello" },
    editableBody: true,
    details: [],
  };

  it("keeps local and browser policies independent", async () => {
    const gate = createPermissionGate({
      localPolicy: "full-access",
      browserPolicy: "read-only",
    });

    const readResult = await gate.authorizeBrowserAction({
      ...writeRequest,
      category: "api_read",
      summary: "GET /admin/v1/ticket/1",
    });
    expect(readResult).toEqual({ allowed: true, mode: "auto" });

    const writeResult = await gate.authorizeBrowserAction(writeRequest);
    expect(writeResult.allowed).toBe(false);
    if (!writeResult.allowed) {
      expect(writeResult.mode).toBe("blocked");
    }
  });

  it("supports inline approval with edited body, session allow, and deny with reason", async () => {
    const gate = createPermissionGate({ browserPolicy: "approval" });

    const pendingPromise = gate.authorizeBrowserAction(writeRequest);
    const pending = gate.store.getState().pendingBrowserApprovals[0]!;
    expect(pending.summary).toBe("POST /admin/v1/ticket/reply");

    gate.resolveBrowserApproval(pending.id, {
      approved: true,
      scope: "session",
      editedBody: { content: "edited reply" },
    });

    const approved = await pendingPromise;
    expect(approved).toEqual({
      allowed: true,
      mode: "edited",
      editedBody: { content: "edited reply" },
    });

    const second = await gate.authorizeBrowserAction(writeRequest);
    expect(second).toEqual({ allowed: true, mode: "auto" });

    gate.clearSessionAllows();
    const deniedPromise = gate.authorizeBrowserAction(writeRequest);
    const nextPending = gate.store.getState().pendingBrowserApprovals[0]!;
    gate.resolveBrowserApproval(nextPending.id, {
      approved: false,
      reason: "Let me review the wording first",
    });

    const denied = await deniedPromise;
    expect(denied).toEqual({
      allowed: false,
      mode: "denied",
      message: "User denied browser_http_request: Let me review the wording first",
    });
  });

  it("cancels pending approvals when AbortSignal fires", async () => {
    const gate = createPermissionGate({ browserPolicy: "approval" });
    const controller = new AbortController();
    const pendingPromise = gate.authorizeBrowserAction(writeRequest, controller.signal);
    expect(gate.store.getState().pendingBrowserApprovals).toHaveLength(1);

    controller.abort();
    const outcome = await pendingPromise;
    expect(outcome.allowed).toBe(false);
    expect(gate.store.getState().pendingBrowserApprovals).toHaveLength(0);
  });

  it("honors per-site read approval overrides over the global setting", async () => {
    const gate = createPermissionGate({ browserPolicy: "approval", approveReads: false });
    const readRequest = {
      ...writeRequest,
      category: "api_read" as const,
      summary: "GET /api/secrets",
      siteApproveReads: "always" as const,
    };

    const pendingPromise = gate.authorizeBrowserAction(readRequest);
    const pending = gate.store.getState().pendingBrowserApprovals[0]!;
    expect(pending.summary).toBe("GET /api/secrets");
    gate.resolveBrowserApproval(pending.id, { approved: true, scope: "once" });
    expect(await pendingPromise).toEqual({ allowed: true, mode: "approved" });

    gate.setApproveReads(true);
    const autoAllowed = await gate.authorizeBrowserAction({
      ...readRequest,
      siteApproveReads: "never",
    });
    expect(autoAllowed).toEqual({ allowed: true, mode: "auto" });
  });
});
