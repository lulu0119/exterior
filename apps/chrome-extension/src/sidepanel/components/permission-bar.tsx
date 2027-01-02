import { Badge } from "@exterior/ui/badge";
import { Button } from "@exterior/ui/button";
import { Item, ItemActions, ItemContent } from "@exterior/ui/item";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@exterior/ui/select";
import {
  BookmarkPlusIcon,
  GlobeIcon,
  HardDriveIcon,
  LockIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  UnlockIcon,
  XIcon,
} from "lucide-react";
import type { BrowserMode, TabSummary } from "@/browser/protocol";
import type { BrowserPermissionPolicy, LocalPermissionPolicy } from "@/sites/types";

export type McpStatus = "disconnected" | "connecting" | "ready" | "unsupported" | "error";

const LOCAL_POLICY_OPTIONS: {
  value: LocalPermissionPolicy;
  label: string;
  description: string;
}[] = [
  { value: "read-only", label: "Read-Only", description: "Allow read/search requests; deny all changes" },
  { value: "approval", label: "Approval", description: "Ask you on every agent permission request" },
  { value: "full-access", label: "Full Access", description: "Auto-approve all agent permission requests" },
];

const BROWSER_POLICY_OPTIONS: {
  value: BrowserPermissionPolicy;
  label: string;
  description: string;
}[] = [
  { value: "read-only", label: "Read-Only", description: "Observe & read APIs; block writes & actions" },
  { value: "approval", label: "Approval", description: "Ask before page actions & API writes" },
  { value: "full-access", label: "Full Access", description: "Auto-allow all page actions & API requests" },
];

function shortTabLabel(url: string): string {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${parsed.host}${path}`;
  } catch {
    return url;
  }
}

function shortHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export function PermissionBar({
  boundTab,
  activeTab,
  isCustomProfile,
  locked,
  mcpStatus,
  browserMode,
  enhancedAttached,
  needsSiteGrant,
  grantBusy,
  localPolicy,
  browserPolicy,
  sessionAllowCount,
  onToggleLock,
  onBindActiveTab,
  onGrantCurrentSite,
  onDetachEnhanced,
  onLocalPolicyChange,
  onBrowserPolicyChange,
  onClearSessionAllows,
  onSaveCurrentSite,
  onRefreshTab,
}: {
  boundTab: TabSummary | null;
  activeTab: TabSummary | null;
  isCustomProfile: boolean;
  locked: boolean;
  mcpStatus: McpStatus;
  browserMode: BrowserMode;
  enhancedAttached: boolean;
  needsSiteGrant: boolean;
  grantBusy: boolean;
  localPolicy: LocalPermissionPolicy;
  browserPolicy: BrowserPermissionPolicy;
  sessionAllowCount: number;
  onToggleLock: () => void;
  onBindActiveTab: () => void;
  onGrantCurrentSite: () => void;
  onDetachEnhanced: () => void;
  onLocalPolicyChange: (policy: LocalPermissionPolicy) => void;
  onBrowserPolicyChange: (policy: BrowserPermissionPolicy) => void;
  onClearSessionAllows: () => void;
  onSaveCurrentSite: () => void;
  onRefreshTab: () => void;
}) {
  const tabMismatch =
    locked && boundTab && activeTab && boundTab.tabId !== activeTab.tabId;

  return (
    <div className="flex shrink-0 flex-col gap-1.5 border-b bg-muted/20 px-3 py-1.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <GlobeIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate font-mono text-xs text-foreground">
            {boundTab ? shortTabLabel(boundTab.url) : "No web page active"}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {browserMode === "enhanced" && enhancedAttached && (
            <Button
              variant="outline"
              size="xs"
              className="h-6 gap-1 border-amber-500/40 bg-amber-500/10 px-2 text-[10px] text-amber-700 hover:bg-amber-500/20 dark:text-amber-400"
              title="Release enhanced control and hide Chrome's debugging banner"
              onClick={onDetachEnhanced}
            >
              Enhanced
              <XIcon className="size-3" />
            </Button>
          )}
          {mcpStatus === "unsupported" && (
            <Badge variant="outline" className="border-amber-500/40 bg-amber-500/10 text-[10px] text-amber-700 dark:text-amber-400">
              No HTTP MCP
            </Badge>
          )}
          {mcpStatus === "error" && (
            <Badge variant="outline" className="border-red-500/40 bg-red-500/10 text-[10px] text-red-700 dark:text-red-400">
              MCP offline
            </Badge>
          )}
          {boundTab && !isCustomProfile && (
            <Button
              variant="ghost"
              size="xs"
              className="h-7 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground"
              title="Save site permissions and default project"
              onClick={onSaveCurrentSite}
            >
              <BookmarkPlusIcon className="size-3.5" />
              Save site
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon"
            className="size-7"
            title={locked ? "Unlock tab binding (follow active tab)" : "Lock conversation to this tab"}
            onClick={onToggleLock}
            disabled={!boundTab}
          >
            {locked ? <LockIcon className="size-3.5" /> : <UnlockIcon className="size-3.5 text-muted-foreground" />}
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="size-7"
            title="Refresh active tab"
            onClick={onRefreshTab}
          >
            <RefreshCwIcon className="size-3.5 text-muted-foreground" />
          </Button>
        </div>
      </div>

      {needsSiteGrant && boundTab && (
        <Item variant="muted" size="xs" className="flex-nowrap border-border px-3">
          <ItemContent className="min-w-0">
            <span className="truncate text-xs text-muted-foreground">
              Access not allowed for {shortHost(boundTab.url)}
            </span>
          </ItemContent>
          <ItemActions>
            <Button size="xs" variant="outline" disabled={grantBusy} onClick={onGrantCurrentSite}>
              {grantBusy ? "Allowing..." : "Allow"}
            </Button>
          </ItemActions>
        </Item>
      )}

      {tabMismatch && activeTab && (
        <Item
          variant="outline"
          size="xs"
          className="flex-nowrap border-amber-500/30 bg-amber-500/10 px-3"
        >
          <ItemContent className="min-w-0">
            <span className="truncate text-xs text-amber-800 dark:text-amber-300">
              Locked · Active tab: {shortTabLabel(activeTab.url)}
            </span>
          </ItemContent>
          <ItemActions>
            <Button size="xs" variant="outline" onClick={onBindActiveTab}>
              Switch
            </Button>
          </ItemActions>
        </Item>
      )}

      <div className="grid grid-cols-2 gap-2">
        <Select
          items={LOCAL_POLICY_OPTIONS}
          value={localPolicy}
          onValueChange={(next) => {
            if (next) onLocalPolicyChange(next as LocalPermissionPolicy);
          }}
        >
          <SelectTrigger
            size="sm"
            className="h-7 w-full gap-1.5 text-xs"
            title="How Exterior responds to local agent permission requests (files, shell, git, tools)"
          >
            <HardDriveIcon className="size-3 shrink-0 text-muted-foreground" />
            <span className="text-muted-foreground">Local</span>
            <SelectValue className="ml-auto font-medium" />
          </SelectTrigger>
          <SelectContent>
            {LOCAL_POLICY_OPTIONS.map((item) => (
              <SelectItem key={item.value} value={item.value}>
                <div className="flex flex-col">
                  <span>{item.label}</span>
                  <span className="text-[11px] text-muted-foreground">{item.description}</span>
                </div>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select
          items={BROWSER_POLICY_OPTIONS}
          value={browserPolicy}
          onValueChange={(next) => {
            if (next) onBrowserPolicyChange(next as BrowserPermissionPolicy);
          }}
        >
          <SelectTrigger
            size="sm"
            title="Controls page interactions and authenticated site API requests"
            className="h-7 w-full gap-1.5 text-xs"
          >
            <GlobeIcon className="size-3 shrink-0 text-muted-foreground" />
            <span className="text-muted-foreground">Browser</span>
            <SelectValue className="ml-auto font-medium" />
          </SelectTrigger>
          <SelectContent>
            {BROWSER_POLICY_OPTIONS.map((item) => (
              <SelectItem key={item.value} value={item.value}>
                <div className="flex flex-col">
                  <span>{item.label}</span>
                  <span className="text-[11px] text-muted-foreground">{item.description}</span>
                </div>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {sessionAllowCount > 0 && (
        <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
          <span className="flex items-center gap-1">
            <ShieldCheckIcon className="size-3 shrink-0" />
            {sessionAllowCount} remembered permission{sessionAllowCount === 1 ? "" : "s"} in this session
          </span>
          <button
            type="button"
            className="inline-flex items-center gap-0.5 text-muted-foreground hover:text-foreground"
            onClick={onClearSessionAllows}
          >
            Revoke
            <XIcon className="size-3" />
          </button>
        </div>
      )}
    </div>
  );
}
