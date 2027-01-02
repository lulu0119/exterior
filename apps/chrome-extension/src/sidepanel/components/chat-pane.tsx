import { AssistantRuntimeProvider, AuiIf, useAui } from "@assistant-ui/react";
import { Button } from "@exterior/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@exterior/ui/empty";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@exterior/ui/select";
import { Skeleton } from "@exterior/ui/skeleton";
import {
  ArrowRightIcon,
  BotIcon,
  CircleAlertIcon,
  LoaderCircleIcon,
  PlusIcon,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { useAcpRuntime, useAcpState, type AcpClient } from "@/acp/use-acp-runtime";
import { AgentPlan } from "@/components/assistant-ui/elements/agent-plan";
import { EmptyState, EmptyStateGreeting } from "@/components/assistant-ui/elements/empty-state";
import { Thread } from "@/components/assistant-ui/elements/thread.aui";
import type { PermissionGate } from "@/permissions/engine";
import {
  normalizeProjectPath,
  resolveProjectGroups,
  type ProjectConfig,
} from "@/projects/model";
import { matchesPathPattern } from "@/sites/matcher";
import type { PromptPreset, SiteProfile } from "@/sites/types";
import { ApprovalQueue } from "./approval-queue";
import { ProjectThreadPicker } from "./project-thread-picker";
import { SessionControls } from "./session-controls";

function hostFromUrl(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

export function ChatPane({
  acp,
  agentLabel,
  defaultCwd,
  projects,
  profile,
  currentUrl,
  permissions,
  onAddProject,
  onDeleteProject,
}: {
  acp: AcpClient;
  agentLabel: string;
  defaultCwd: string;
  projects: readonly ProjectConfig[];
  profile: SiteProfile;
  currentUrl: string;
  permissions: PermissionGate;
  onAddProject: (project: ProjectConfig) => Promise<void>;
  onDeleteProject: (projectId: string) => Promise<void>;
}) {
  const runtime = useAcpRuntime(acp);
  const status = useAcpState(acp, (state) => state.status);
  const sessions = useAcpState(acp, (state) => state.sessions);
  const activeSessionId = useAcpState(acp, (state) => state.activeSessionId);
  const messages = useAcpState(acp, (state) => state.messages);
  const authMethods = useAcpState(acp, (state) => state.authMethods);
  const plan = useAcpState(acp, (state) => state.plan);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const creatingRef = useRef(false);

  const firstUserText = useMemo(() => {
    const firstUser = messages.find((message) => message.role === "user");
    const textPart = firstUser?.content.find((part) => part.type === "text");
    const text = textPart && "text" in textPart ? textPart.text.trim() : "";
    if (!text) return undefined;
    return text.length > 42 ? `${text.slice(0, 42)}…` : text;
  }, [messages]);

  const projectGroups = useMemo(
    () => resolveProjectGroups(projects, sessions, defaultCwd),
    [projects, sessions, defaultCwd],
  );

  const activeSession = useMemo(
    () => sessions.find((session) => session.sessionId === activeSessionId),
    [sessions, activeSessionId],
  );

  const activeProject = useMemo(() => {
    const activeCwd = activeSession?.cwd || profile.defaultCwd.trim() || defaultCwd;
    const norm = normalizeProjectPath(activeCwd);
    return (
      projectGroups.find((group) => normalizeProjectPath(group.cwd) === norm) ?? projectGroups[0]
    );
  }, [activeSession?.cwd, profile.defaultCwd, defaultCwd, projectGroups]);

  const activeThreadTitle = useMemo(() => {
    const trimmed = activeSession?.title?.trim();
    if (trimmed) return trimmed;
    if (firstUserText) return firstUserText;
    return "New thread";
  }, [activeSession?.title, firstUserText]);

  const sessionItems = useMemo(
    () =>
      sessions.map((session, index) => ({
        value: session.sessionId,
        label: session.title?.trim() || (index === 0 ? "New thread" : `Thread ${index + 1}`),
      })),
    [sessions],
  );

  const presets = useMemo(() => {
    let pathname = "";
    try {
      pathname = new URL(currentUrl).pathname;
    } catch {
      pathname = "";
    }
    return profile.promptPresets.filter(
      (preset) => !preset.pathPattern || matchesPathPattern(pathname, preset.pathPattern),
    );
  }, [profile.promptPresets, currentUrl]);

  async function startSession(cwdOverride?: string) {
    if (creatingRef.current) return;
    creatingRef.current = true;
    setBusy(true);
    setError("");
    try {
      const targetCwd =
        cwdOverride?.trim() || activeProject?.cwd || profile.defaultCwd.trim() || defaultCwd;
      await acp.createSession(targetCwd);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not start a thread.");
    } finally {
      creatingRef.current = false;
      setBusy(false);
    }
  }

  async function reconnect() {
    setBusy(true);
    setError("");
    try {
      await acp.connect();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not reconnect.");
    } finally {
      setBusy(false);
    }
  }

  const pageHost = hostFromUrl(currentUrl);
  const chatComponents = useMemo(
    () => ({
      Welcome: () => <SidepanelWelcome presets={presets} pageHost={pageHost} />,
    }),
    [presets, pageHost],
  );

  if (status === "auth-required") {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6">
        <p className="text-sm font-medium">Agent authentication required</p>
        <div className="flex flex-wrap justify-center gap-2">
          {authMethods.map((method) => (
            <Button key={method.id} variant="outline" onClick={() => void acp.authenticate(method.id)}>
              {method.name}
            </Button>
          ))}
        </div>
      </div>
    );
  }

  if (status === "error" || status === "closed") {
    return (
      <div className="flex flex-1 flex-col items-center justify-center p-6">
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <CircleAlertIcon />
            </EmptyMedia>
            <EmptyTitle>{error || "Disconnected from agent"}</EmptyTitle>
            <EmptyDescription>Reconnect to continue working with {agentLabel}.</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button variant="outline" disabled={busy} onClick={() => void reconnect()}>
              {busy && <LoaderCircleIcon className="animate-spin" />}
              {busy ? "Reconnecting…" : "Reconnect"}
            </Button>
          </EmptyContent>
        </Empty>
      </div>
    );
  }

  if (status !== "ready") {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6">
        <Skeleton className="h-4 w-40" />
        <Skeleton className="h-4 w-56" />
      </div>
    );
  }

  if (!activeSessionId) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center p-6">
        <EmptyState className="m-auto">
          <div className="flex size-10 items-center justify-center rounded-xl border bg-muted/50">
            <BotIcon className="size-5" strokeWidth={1.5} />
          </div>
          <EmptyStateGreeting>{agentLabel} is ready</EmptyStateGreeting>
          <div className="flex flex-col items-start gap-2">
            <Button disabled={busy} onClick={() => void startSession()}>
              {busy ? <LoaderCircleIcon className="animate-spin" /> : <PlusIcon />}
              {busy ? "Starting…" : "New thread"}
            </Button>
            {sessionItems.length > 0 && (
              <Select
                items={sessionItems}
                onValueChange={(id) => {
                  if (typeof id === "string" && id) void acp.selectSession(id);
                }}
              >
                <SelectTrigger size="sm" className="w-60 text-xs">
                  <SelectValue placeholder="Or resume a previous thread…" />
                </SelectTrigger>
                <SelectContent>
                  {sessionItems.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            {error && (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            )}
          </div>
        </EmptyState>
      </div>
    );
  }

  const firstOpenStep = plan.findIndex((entry) => entry.status !== "completed");

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <div className="flex min-h-0 flex-1 flex-col">
        <ProjectThreadPicker
          groups={projectGroups}
          activeProject={activeProject}
          activeSessionId={activeSessionId}
          activeThreadTitle={activeThreadTitle}
          busy={busy}
          onSelectSession={(id) => void acp.selectSession(id)}
          onNewThreadInProject={(cwd) => void startSession(cwd)}
          onAddProject={onAddProject}
          onDeleteProject={onDeleteProject}
        />

        {plan.length > 0 && (
          <div className="shrink-0 px-3 pt-1.5">
            <AgentPlan
              title="Plan"
              steps={plan.map((entry) => entry.content)}
              activeIndex={firstOpenStep === -1 ? plan.length : firstOpenStep}
            />
          </div>
        )}

        <ApprovalQueue acp={acp} permissions={permissions} />

        <div className="min-h-0 flex-1">
          <Thread
            components={chatComponents}
            composerControls={<SessionControls acp={acp} />}
          />
        </div>
      </div>
    </AssistantRuntimeProvider>
  );
}

function SidepanelWelcome({
  presets,
  pageHost,
}: {
  presets: readonly PromptPreset[];
  pageHost: string;
}) {
  const aui = useAui();
  return (
    <div className="mb-3 flex flex-col gap-3 px-1">
      <div>
        <h1 className="text-base font-semibold tracking-tight">Ask about this page</h1>
        {pageHost && (
          <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">{pageHost}</p>
        )}
      </div>
      {presets.length > 0 && (
        <AuiIf condition={(state) => state.composer.isEmpty}>
          <div className="flex flex-col gap-1.5">
            {presets.map((preset) => (
              <button
                type="button"
                key={preset.id}
                className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-xs transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
                onClick={(event) => {
                  aui.composer().setText(preset.prompt);
                  event.currentTarget.closest(".aui-thread-root")?.querySelector("textarea")?.focus();
                }}
              >
                <span className="font-medium">{preset.title}</span>
                <ArrowRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
              </button>
            ))}
          </div>
        </AuiIf>
      )}
    </div>
  );
}
