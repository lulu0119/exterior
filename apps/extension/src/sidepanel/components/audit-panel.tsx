import { Button } from "@exterior/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@exterior/ui/empty";
import { Input } from "@exterior/ui/input";
import { cn } from "cn";
import { ScrollTextIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import { useStore } from "zustand";
import type { PermissionGate } from "@/permissions/engine";
import type { AuditEntry } from "@/permissions/types";

type FilterKind = "all" | "writes" | "errors";

const DECISION_META: Record<AuditEntry["decision"], { label: string; dotClass: string; textClass: string }> = {
  auto: { label: "Auto", dotClass: "bg-muted-foreground/60", textClass: "text-muted-foreground" },
  approved: { label: "Approved", dotClass: "bg-emerald-500", textClass: "text-emerald-700 dark:text-emerald-400" },
  edited: { label: "Edited", dotClass: "bg-blue-500", textClass: "text-blue-700 dark:text-blue-400" },
  denied: { label: "Denied", dotClass: "bg-amber-500", textClass: "text-amber-700 dark:text-amber-400" },
  blocked: { label: "Blocked", dotClass: "bg-red-500", textClass: "text-red-700 dark:text-red-400" },
};

export function AuditPanel({ permissions }: { permissions: PermissionGate }) {
  const entries = useStore(permissions.store, (state) => state.auditLog);
  const [filter, setFilter] = useState<FilterKind>("all");
  const [search, setSearch] = useState("");
  const [expandedId, setExpandedId] = useState<string | null>(null);

  if (entries.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center p-4">
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <ScrollTextIcon />
            </EmptyMedia>
            <EmptyTitle>No browser actions yet</EmptyTitle>
            <EmptyDescription>
              Every API request and page interaction the agent performs will be logged here.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    );
  }

  const filtered = entries.filter((entry) => {
    if (
      filter === "writes" &&
      entry.category !== "api_write" &&
      entry.category !== "dom_action" &&
      entry.category !== "evaluate"
    ) {
      return false;
    }
    if (
      filter === "errors" &&
      !entry.error &&
      (entry.statusCode === undefined || entry.statusCode < 400)
    ) {
      return false;
    }
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      return (
        entry.summary.toLowerCase().includes(q) ||
        entry.toolName.toLowerCase().includes(q) ||
        entry.siteName.toLowerCase().includes(q) ||
        (entry.reason?.toLowerCase().includes(q) ?? false)
      );
    }
    return true;
  });

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 p-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          {(["all", "writes", "errors"] as const).map((kind) => (
            <Button
              key={kind}
              size="xs"
              variant={filter === kind ? "secondary" : "ghost"}
              onClick={() => setFilter(kind)}
            >
              {kind === "all" ? "All" : kind === "writes" ? "Writes & DOM" : "Errors"}
            </Button>
          ))}
        </div>
        <Button size="xs" variant="ghost" onClick={() => permissions.clearAuditLog()}>
          <Trash2Icon className="size-3.5" />
          Clear
        </Button>
      </div>

      <Input
        value={search}
        onChange={(event) => setSearch(event.target.value)}
        placeholder="Filter by path, tool, site, or reason…"
        className="h-8 text-xs"
      />

      {filtered.length === 0 ? (
        <p className="py-8 text-center text-xs text-muted-foreground">
          No entries match the current filter.
        </p>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col divide-y overflow-y-auto rounded-xl border bg-background">
          {filtered.map((entry) => (
            <AuditRow
              key={entry.id}
              entry={entry}
              expanded={expandedId === entry.id}
              onToggle={() => setExpandedId((current) => (current === entry.id ? null : entry.id))}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function AuditRow({
  entry,
  expanded,
  onToggle,
}: {
  entry: AuditEntry;
  expanded: boolean;
  onToggle: () => void;
}) {
  const decision = DECISION_META[entry.decision];

  return (
    <div>
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full flex-col gap-1 px-3 py-2.5 text-left transition-colors hover:bg-muted/40"
      >
        <div className="flex items-center justify-between gap-2 text-[11px]">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className={cn("size-1.5 shrink-0 rounded-full", decision.dotClass)} />
            <span className={cn("font-medium", decision.textClass)}>{decision.label}</span>
            <span className="text-muted-foreground">·</span>
            <span className="truncate text-muted-foreground">{entry.siteName}</span>
          </div>
          <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
            {entry.statusCode !== undefined && (
              <span
                className={cn(
                  "mr-1.5 font-medium",
                  entry.statusCode >= 400
                    ? "text-red-600 dark:text-red-400"
                    : "text-emerald-600 dark:text-emerald-400",
                )}
              >
                {entry.statusCode}
              </span>
            )}
            {new Date(entry.timestamp).toLocaleTimeString()}
            {entry.durationMs !== undefined ? ` · ${entry.durationMs}ms` : ""}
          </span>
        </div>
        <p className="truncate font-mono text-xs font-medium text-foreground">{entry.summary}</p>
        {entry.reason && <p className="truncate text-xs text-muted-foreground">{entry.reason}</p>}
        {entry.error && <p className="truncate text-xs text-destructive">{entry.error}</p>}
      </button>

      {expanded && (
        <div className="flex flex-col gap-2 border-t bg-muted/20 px-3 py-2.5 text-xs">
          <p className="text-muted-foreground">
            Tool: <span className="font-mono text-foreground">{entry.toolName}</span>
          </p>
          {entry.url && (
            <p className="break-all font-mono text-[11px] text-muted-foreground">{entry.url}</p>
          )}
          {entry.requestPayload && (
            <div className="flex flex-col gap-1">
              <span className="font-medium text-muted-foreground">Request</span>
              <pre className="max-h-36 overflow-auto rounded-lg border bg-background p-2 font-mono text-[11px]">
                {entry.requestPayload}
              </pre>
            </div>
          )}
          {entry.responsePreview && (
            <div className="flex flex-col gap-1">
              <span className="font-medium text-muted-foreground">Response</span>
              <pre className="max-h-36 overflow-auto rounded-lg border bg-background p-2 font-mono text-[11px]">
                {entry.responsePreview}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
