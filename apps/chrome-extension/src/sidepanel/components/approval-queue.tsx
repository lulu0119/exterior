import { Badge } from "@exterior/ui/badge";
import { Button } from "@exterior/ui/button";
import { Input } from "@exterior/ui/input";
import { Textarea } from "@exterior/ui/textarea";
import { cn } from "cn";
import { GlobeIcon, HardDriveIcon, MessageSquarePlusIcon } from "lucide-react";
import { useState } from "react";
import { useStore } from "zustand";
import { useAcpState, type AcpClient } from "@/acp/use-acp-runtime";
import type { PermissionGate } from "@/permissions/engine";
import type { PendingBrowserApproval } from "@/permissions/types";

export function ApprovalQueue({
  acp,
  permissions,
}: {
  acp: AcpClient | null;
  permissions: PermissionGate;
}) {
  const pendingBrowser = useStore(permissions.store, (state) => state.pendingBrowserApprovals);
  if (acp) {
    return (
      <ApprovalQueueWithLocal
        acp={acp}
        pendingBrowser={pendingBrowser}
        permissions={permissions}
      />
    );
  }
  if (pendingBrowser.length === 0) return null;
  return (
    <ApprovalQueueShell total={pendingBrowser.length}>
      {pendingBrowser.map((item) => (
        <BrowserApprovalCard key={item.id} item={item} permissions={permissions} />
      ))}
    </ApprovalQueueShell>
  );
}

function ApprovalQueueShell({
  total,
  children,
}: {
  total: number;
  children: React.ReactNode;
}) {
  return (
    <div className="flex max-h-[45dvh] shrink-0 flex-col gap-2 overflow-y-auto border-b bg-muted/25 px-3 py-2.5">
      {total > 1 && (
        <p className="text-[11px] font-medium text-muted-foreground">
          {total} approvals waiting
        </p>
      )}
      {children}
    </div>
  );
}

function ApprovalQueueWithLocal({
  acp,
  pendingBrowser,
  permissions,
}: {
  acp: AcpClient;
  pendingBrowser: readonly PendingBrowserApproval[];
  permissions: PermissionGate;
}) {
  const pendingLocal = useAcpState(acp, (state) => state.pendingPermissions);
  const total = pendingBrowser.length + pendingLocal.length;
  if (total === 0) return null;

  return (
    <ApprovalQueueShell total={total}>
      {pendingBrowser.map((item) => (
        <BrowserApprovalCard key={item.id} item={item} permissions={permissions} />
      ))}
      {pendingLocal.map((request) => {
        const { toolCallId } = request.toolCall;
        const allowOnce = request.options.find((option) => option.kind === "allow_once");
        const allowAlways = request.options.find((option) => option.kind === "allow_always");
        const reject =
          request.options.find((option) => option.kind === "reject_once") ??
          request.options.find((option) => option.kind === "reject_always");
        return (
          <div
            key={toolCallId}
            role="group"
            className="flex flex-col gap-2.5 rounded-xl border bg-background p-3 shadow-xs"
          >
            <div className="flex items-start gap-2.5">
              <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                <HardDriveIcon className="size-3.5" />
              </span>
              <div className="min-w-0 flex-1">
                <span className="text-[11px] font-medium text-muted-foreground">
                  Local Agent · {request.toolCall.kind ?? "tool"}
                </span>
                <p className="mt-0.5 truncate font-mono text-xs font-medium text-foreground">
                  {request.toolCall.title ?? "Local agent action"}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              <Button
                size="xs"
                variant="ghost"
                onClick={() => acp.replyPermission(toolCallId, reject?.optionId)}
              >
                Deny
              </Button>
              {allowAlways && (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => acp.replyPermission(toolCallId, allowAlways.optionId)}
                >
                  Always allow
                </Button>
              )}
              {allowOnce && (
                <Button
                  size="xs"
                  onClick={() => acp.replyPermission(toolCallId, allowOnce.optionId)}
                >
                  Allow once
                </Button>
              )}
            </div>
          </div>
        );
      })}
    </ApprovalQueueShell>
  );
}

function categoryScopeLabel(category: PendingBrowserApproval["category"]): string {
  if (category === "api_write" || category === "api_read") return "Browser API";
  if (category === "evaluate") return "Page Script";
  return "Page Action";
}

function methodBadgeClass(method: string): string {
  const upper = method.toUpperCase();
  if (upper === "DELETE") return "border-red-500/40 bg-red-500/10 text-red-700 dark:text-red-400";
  if (upper === "POST" || upper === "PUT" || upper === "PATCH") {
    return "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400";
  }
  return "border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-400";
}

function BrowserApprovalCard({
  item,
  permissions,
}: {
  item: PendingBrowserApproval;
  permissions: PermissionGate;
}) {
  const initialBody =
    item.body === undefined
      ? ""
      : typeof item.body === "string"
        ? item.body
        : JSON.stringify(item.body, null, 2);
  const [bodyDraft, setBodyDraft] = useState(initialBody);
  const [bodyError, setBodyError] = useState("");
  const [showDenyNote, setShowDenyNote] = useState(false);
  const [denyReason, setDenyReason] = useState("");

  function parseEditedBody(): { ok: true; value: unknown } | { ok: false } {
    if (!item.editableBody || bodyDraft === initialBody) {
      return { ok: true, value: undefined };
    }
    if (typeof item.body === "string") {
      return { ok: true, value: bodyDraft };
    }
    try {
      return { ok: true, value: JSON.parse(bodyDraft) };
    } catch (error) {
      setBodyError(error instanceof Error ? error.message : "Invalid JSON");
      return { ok: false };
    }
  }

  function approve(scope: "once" | "session") {
    setBodyError("");
    const parsed = parseEditedBody();
    if (!parsed.ok) return;
    permissions.resolveBrowserApproval(item.id, {
      approved: true,
      scope,
      ...(parsed.value !== undefined ? { editedBody: parsed.value } : {}),
    });
  }

  function deny() {
    permissions.resolveBrowserApproval(item.id, {
      approved: false,
      reason: denyReason.trim() || undefined,
    });
  }

  const displaySummary =
    item.method && item.summary.startsWith(`${item.method} `)
      ? item.summary.slice(item.method.length + 1)
      : item.summary;

  return (
    <div
      role="group"
      className="flex flex-col gap-2.5 rounded-xl border bg-background p-3 shadow-xs"
    >
      <div className="flex items-start gap-2.5">
        <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
          <GlobeIcon className="size-3.5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate text-[11px] font-medium text-muted-foreground">
              {categoryScopeLabel(item.category)} · {item.siteName}
            </span>
            {item.method && (
              <Badge
                variant="outline"
                className={cn("h-4 px-1 font-mono text-[10px]", methodBadgeClass(item.method))}
              >
                {item.method}
              </Badge>
            )}
          </div>
          <p className="mt-0.5 truncate font-mono text-xs font-medium text-foreground">
            {displaySummary}
          </p>
        </div>
      </div>

      {item.reason && <p className="text-xs leading-5 text-muted-foreground">{item.reason}</p>}

      {item.body !== undefined && (
        <div className="flex flex-col gap-1">
          <span className="text-[11px] font-medium text-muted-foreground">
            {item.editableBody ? "Payload (editable)" : "Payload"}
          </span>
          <Textarea
            value={bodyDraft}
            readOnly={!item.editableBody}
            onChange={(event) => {
              setBodyDraft(event.target.value);
              setBodyError("");
            }}
            className="max-h-28 min-h-14 font-mono text-[11px]"
          />
          {bodyError && (
            <p role="alert" className="text-[11px] text-destructive">
              {bodyError}
            </p>
          )}
        </div>
      )}

      {showDenyNote && (
        <Input
          value={denyReason}
          onChange={(event) => setDenyReason(event.target.value)}
          placeholder="Optional note sent back to the agent if denied…"
          className="h-7 text-xs"
          autoFocus
        />
      )}

      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <button
          type="button"
          className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
          onClick={() => setShowDenyNote((open) => !open)}
        >
          <MessageSquarePlusIcon className="size-3" />
          {showDenyNote ? "Hide note" : "Deny note"}
        </button>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button size="xs" variant="ghost" onClick={deny}>
            Deny
          </Button>
          <Button size="xs" variant="outline" onClick={() => approve("session")}>
            Allow in session
          </Button>
          <Button size="xs" onClick={() => approve("once")}>
            {item.editableBody && bodyDraft !== initialBody ? "Save & Allow" : "Allow once"}
          </Button>
        </div>
      </div>
    </div>
  );
}
