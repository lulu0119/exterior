import { AssistantRuntimeProvider, AuiIf, useAui } from "@assistant-ui/react";
import { useRef, useState } from "react";
import {
  ArrowRightIcon,
  BotIcon,
  CircleAlertIcon,
  Code2Icon,
  FolderSearchIcon,
  GitPullRequestIcon,
  LoaderCircleIcon,
  PlusIcon,
} from "lucide-react";
import { useAcpRuntime, useAcpState, type AcpClient } from "@/acp/use-acp-runtime";
import { AgentPlan } from "@/components/assistant-ui/elements/agent-plan";
import { ApprovalCard } from "@/components/assistant-ui/elements/approval-card";
import { EmptyState, EmptyStateGreeting } from "@/components/assistant-ui/elements/empty-state";
import { Thread } from "@/components/assistant-ui/elements/thread.aui";
import { Button } from "@exterior/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@exterior/ui/empty";
import { Skeleton } from "@exterior/ui/skeleton";
import { SidebarTrigger } from "@exterior/ui/sidebar";
import { requestError, type ConnectedAgent } from "./connect-form";
import { SessionControls } from "./session-controls";

export type ManagedConnection = ConnectedAgent & {
  id: string;
  acp: AcpClient;
};

export function ConnectionPane({
  connection,
  active,
}: {
  connection: ManagedConnection;
  active: boolean;
}) {
  const runtime = useAcpRuntime(connection.acp);

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <section className={active ? "flex h-dvh min-h-0 flex-col" : "hidden"}>
        <PaneHeader acp={connection.acp} />
        <PaneBody connection={connection} />
      </section>
    </AssistantRuntimeProvider>
  );
}

function PaneHeader({ acp }: { acp: AcpClient }) {
  const activeSessionId = useAcpState(acp, (state) => state.activeSessionId);
  const title = useAcpState(acp, (state) =>
    state.sessions.find((session) => session.sessionId === state.activeSessionId)?.title,
  );
  return (
    <header className="flex h-14 shrink-0 items-center gap-3 border-b p-4">
      <SidebarTrigger />
      {activeSessionId && (
        <p className="min-w-0 truncate text-sm font-medium">{title ?? "Untitled conversation"}</p>
      )}
    </header>
  );
}

function PaneBody({ connection }: { connection: ManagedConnection }) {
  const { acp } = connection;
  const status = useAcpState(acp, (state) => state.status);
  const activeSessionId = useAcpState(acp, (state) => state.activeSessionId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function retry() {
    setBusy(true);
    setError("");
    try {
      await acp.connect();
    } catch (caught) {
      setError(requestError(caught, "Could not reconnect."));
    } finally {
      setBusy(false);
    }
  }

  if (status === "auth-required") return <AuthPanel acp={acp} />;
  if (status === "error" || status === "closed") {
    return (
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <CircleAlertIcon />
          </EmptyMedia>
          <EmptyTitle role={error ? "alert" : undefined}>{error || "Disconnected from the agent"}</EmptyTitle>
          <EmptyDescription>
            {error ? "Still disconnected from the agent." : "Trying again reconnects to the agent."}
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button variant="outline" disabled={busy} onClick={() => void retry()}>
            {busy && <LoaderCircleIcon className="animate-spin motion-reduce:animate-none" />}
            {busy ? "Reconnecting…" : "Try again"}
          </Button>
        </EmptyContent>
      </Empty>
    );
  }
  if (status !== "ready") {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6">
        <Skeleton className="h-4 w-40" />
        <Skeleton className="h-4 w-64" />
      </div>
    );
  }
  if (activeSessionId === undefined) {
    return (
      <EmptyState className="m-auto p-6">
        <div className="flex size-12 items-center justify-center rounded-xl border bg-muted/50">
          <BotIcon className="size-6" strokeWidth={1.5} aria-hidden />
        </div>
        <EmptyStateGreeting>Your agent is ready</EmptyStateGreeting>
        <StartConversationButton connection={connection} />
      </EmptyState>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PlanPanel acp={acp} />
      <ApprovalList acp={acp} />
      <div className="min-h-0 flex-1">
        <Thread components={chatComponents} composerControls={<SessionControls acp={acp} />} />
      </div>
    </div>
  );
}

function StartConversationButton({ connection }: { connection: ManagedConnection }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const creating = useRef(false);

  async function create() {
    if (creating.current) return;
    creating.current = true;
    setBusy(true);
    setError("");
    try {
      await connection.acp.createSession(connection.workingDirectory);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not start a conversation. Try again.");
    } finally {
      creating.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col items-start gap-2">
      <Button disabled={busy} onClick={() => void create()}>
        {busy ? <LoaderCircleIcon className="animate-spin motion-reduce:animate-none" /> : <PlusIcon />}
        {busy ? "Starting…" : "Start a conversation"}
      </Button>
      {error && (
        <p role="alert" className="max-w-sm text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

const starters = [
  {
    icon: FolderSearchIcon,
    title: "Explore this project",
    prompt: "Explore the project in the current directory. Summarize its purpose, structure, and how to get started.",
  },
  {
    icon: GitPullRequestIcon,
    title: "Review recent changes",
    prompt: "Review the recent changes in this project. Look for bugs and explain any important findings.",
  },
  {
    icon: Code2Icon,
    title: "Build something small",
    prompt: "Help me build a small improvement in this project. First explore the code and suggest a useful change.",
  },
];

function ChatWelcome() {
  const aui = useAui();
  return (
    <div className="mb-6 flex flex-col gap-6">
      <div className="flex size-12 items-center justify-center rounded-xl border bg-muted/50">
        <BotIcon className="size-6" strokeWidth={1.5} aria-hidden />
      </div>
      <h1 className="text-3xl font-semibold tracking-tight">What shall we work on?</h1>
      <AuiIf condition={(s) => s.composer.isEmpty}>
        <div className="grid gap-2 sm:grid-cols-3">
          {starters.map(({ icon: Icon, title, prompt }) => (
            <button
              type="button"
              key={title}
              className="flex flex-col items-start gap-3 rounded-xl border p-4 text-left text-sm transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
              onClick={(event) => {
                aui.composer().setText(prompt);
                event.currentTarget.closest(".aui-thread-root")?.querySelector("textarea")?.focus();
              }}
            >
              <Icon className="size-4 text-muted-foreground" aria-hidden />
              <span className="flex w-full items-center justify-between gap-2">
                {title}
                <ArrowRightIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
              </span>
            </button>
          ))}
        </div>
      </AuiIf>
    </div>
  );
}

const chatComponents = { Welcome: ChatWelcome };

function AuthPanel({ acp }: { acp: AcpClient }) {
  const methods = useAcpState(acp, (state) => state.authMethods);
  return (
    <div className="flex flex-1 flex-wrap items-center justify-center gap-2 p-6">
      {methods.map((method) => (
        <Button key={method.id} variant="outline" onClick={() => void acp.authenticate(method.id)}>
          {method.name}
        </Button>
      ))}
    </div>
  );
}

function PlanPanel({ acp }: { acp: AcpClient }) {
  const entries = useAcpState(acp, (state) => state.plan);
  if (entries.length === 0) return null;
  const firstOpenIndex = entries.findIndex((entry) => entry.status !== "completed");
  return (
    <div className="px-4 pt-3">
      <AgentPlan
        title="Plan"
        steps={entries.map((entry) => entry.content)}
        activeIndex={firstOpenIndex === -1 ? entries.length : firstOpenIndex}
      />
    </div>
  );
}

function ApprovalList({ acp }: { acp: AcpClient }) {
  const pending = useAcpState(acp, (state) => state.pendingPermissions);
  if (pending.length === 0) return null;
  return (
    <div className="flex flex-col gap-2 px-4 pt-3">
      {pending.map((request) => {
        const { toolCallId } = request.toolCall;
        const allowOnce = request.options.find((option) => option.kind === "allow_once");
        const allowAlways = request.options.find((option) => option.kind === "allow_always");
        const reject =
          request.options.find((option) => option.kind === "reject_once") ??
          request.options.find((option) => option.kind === "reject_always");
        return (
          <ApprovalCard
            key={toolCallId}
            state="request"
            title={request.toolCall.title ?? "Tool call"}
            subtitle="Needs your confirmation"
            allowOnceLabel="Allow"
            alwaysAllowLabel="Always allow"
            denyLabel="Deny"
            onAllowOnce={allowOnce ? () => acp.replyPermission(toolCallId, allowOnce.optionId) : undefined}
            onAlwaysAllow={allowAlways ? () => acp.replyPermission(toolCallId, allowAlways.optionId) : undefined}
            onDeny={() => acp.replyPermission(toolCallId, reject?.optionId)}
          />
        );
      })}
    </div>
  );
}
