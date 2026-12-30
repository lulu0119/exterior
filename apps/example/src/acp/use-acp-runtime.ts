import {
  client,
  PROTOCOL_VERSION,
  RequestError,
  type AgentCapabilities,
  type AuthMethod,
  type ClientConnection,
  type ContentBlock,
  type PlanEntry,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionInfo,
  type SessionModeState,
  type SessionUpdate,
  type Stream,
  type ToolCall,
  type ToolCallUpdate,
} from "@agentclientprotocol/sdk";
import {
  useExternalStoreRuntime,
  type AppendMessage,
  type AssistantRuntime,
  type MessageStatus,
  type ThreadMessageLike,
} from "@assistant-ui/react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { createStore } from "zustand/vanilla";

export type AcpConnectionStatus =
  | "idle"
  | "connecting"
  | "auth-required"
  | "ready"
  | "error"
  | "closed";

type LikePart = Exclude<ThreadMessageLike["content"], string>[number];
type ToolCallPart = Extract<LikePart, { readonly type: "tool-call" }>;
type JsonObject = NonNullable<ToolCallPart["args"]>;

type AcpMessage = {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly content: readonly LikePart[];
  readonly status?: MessageStatus;
  readonly createdAt: Date;
};

const AUTH_REQUIRED_CODE = -32000;
const COMPLETE: MessageStatus = { type: "complete", reason: "stop" };
const RUNNING: MessageStatus = { type: "running" };
const CANCELLED: MessageStatus = { type: "incomplete", reason: "cancelled" };

const STOP_STATUS: Partial<Record<string, MessageStatus>> = {
  cancelled: CANCELLED,
  max_tokens: { type: "incomplete", reason: "length" },
  refusal: { type: "incomplete", reason: "content-filter" },
};

const EMPTY_ACTIVE = {
  loading: false,
  running: false,
  messages: [] as readonly AcpMessage[],
  modes: null as SessionModeState | null,
  configOptions: [] as readonly SessionConfigOption[],
  plan: [] as readonly PlanEntry[],
};

const INITIAL_STATE = {
  status: "idle" as AcpConnectionStatus,
  capabilities: null as AgentCapabilities | null,
  authMethods: [] as readonly AuthMethod[],
  sessions: [] as readonly SessionInfo[],
  activeSessionId: undefined as string | undefined,
  pendingPermissions: [] as readonly RequestPermissionRequest[],
  ...EMPTY_ACTIVE,
};

export type AcpState = typeof INITIAL_STATE;

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function completeMessages(
  messages: readonly AcpMessage[],
  status: MessageStatus = COMPLETE,
): readonly AcpMessage[] {
  const hasRunning = messages.some(
    (message) => message.role === "assistant" && message.status?.type === "running",
  );
  if (!hasRunning) return messages;
  return messages.map((message) =>
    message.role === "assistant" && message.status?.type === "running"
      ? { ...message, status }
      : message,
  );
}

function extractToolContentText(content: ToolCall["content"] | ToolCallUpdate["content"]): string | undefined {
  if (!content) return undefined;
  const lines: string[] = [];
  for (const item of content) {
    if (item.type === "content" && item.content.type === "text" && item.content.text) {
      lines.push(item.content.text);
    } else if (item.type === "diff" && item.newText) {
      lines.push(item.newText);
    } else if (item.type === "terminal") {
      lines.push(`Terminal ${item.terminalId}`);
    }
  }
  return lines.length > 0 ? lines.join("\n") : undefined;
}

function formatToolArgsText(rawInput: unknown, fallback: string): string {
  if (rawInput === undefined) return fallback;
  if (rawInput === null) return "";
  if (typeof rawInput === "string") return rawInput;
  return JSON.stringify(rawInput, null, 2);
}

function resolveToolResult(
  incoming: ToolCall | ToolCallUpdate,
  existing: ToolCallPart | undefined,
): unknown {
  if (incoming.rawOutput !== undefined) return incoming.rawOutput;
  const text = extractToolContentText(incoming.content);
  if (text !== undefined) return text;
  if (existing?.result !== undefined) return existing.result;
  if (incoming.status === "failed") return "Tool failed";
  if (incoming.status === "completed") return "";
  return undefined;
}

function mergeToolCall(
  existing: ToolCallPart | undefined,
  incoming: ToolCall | ToolCallUpdate,
): ToolCallPart {
  const args = isJsonObject(incoming.rawInput) ? incoming.rawInput : (existing?.args ?? {});
  const argsText = formatToolArgsText(incoming.rawInput, existing?.argsText ?? "");
  const result = resolveToolResult(incoming, existing);
  const isError =
    incoming.status !== undefined
      ? incoming.status === "failed"
      : existing?.isError;

  return {
    type: "tool-call",
    toolCallId: incoming.toolCallId,
    toolName: incoming.title ?? incoming.name ?? existing?.toolName ?? "Tool",
    args,
    argsText,
    ...(result !== undefined ? { result } : {}),
    ...(isError !== undefined ? { isError } : {}),
  };
}

function blockToPart(block: ContentBlock): LikePart | null {
  if (block.type === "text") {
    return { type: "text", text: block.text };
  }
  if (block.type === "image") {
    return {
      type: "image",
      image: block.uri ?? `data:${block.mimeType};base64,${block.data}`,
    };
  }
  if (block.type === "resource") {
    if ("text" in block.resource) {
      return { type: "text", text: block.resource.text };
    }
    return {
      type: "file",
      data: block.resource.blob,
      mimeType: block.resource.mimeType ?? "application/octet-stream",
      filename: block.resource.uri,
    };
  }
  if (block.type === "resource_link") {
    return { type: "text", text: block.title ?? block.name ?? block.uri };
  }
  return null;
}

function appendPart(
  state: AcpState,
  role: "user" | "assistant",
  part: LikePart,
  messageId?: string | null,
): readonly AcpMessage[] {
  const messages = role === "user" ? completeMessages(state.messages) : state.messages;
  const last = messages.at(-1);
  const canAppendToLast =
    last !== undefined &&
    last.role === role &&
    (role === "user" || last.status?.type === "running") &&
    (!messageId || last.id === messageId);

  if (canAppendToLast) {
    const tail = last.content.at(-1);
    const shouldMergeText =
      (part.type === "text" && tail?.type === "text") ||
      (part.type === "reasoning" && tail?.type === "reasoning");
    const content = shouldMergeText
      ? [...last.content.slice(0, -1), { type: part.type, text: tail.text + part.text }]
      : [...last.content, part];
    return [...messages.slice(0, -1), { ...last, content }];
  }

  return [
    ...messages,
    {
      id: messageId ?? crypto.randomUUID(),
      role,
      content: [part],
      ...(role === "assistant"
        ? { status: state.running || state.loading ? RUNNING : COMPLETE }
        : {}),
      createdAt: new Date(),
    },
  ];
}

function updateExistingToolCall(
  messages: readonly AcpMessage[],
  incoming: ToolCall | ToolCallUpdate,
): readonly AcpMessage[] | undefined {
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
    const message = messages[messageIndex];
    if (message.role !== "assistant") continue;
    let found = false;
    const content = message.content.map((part) => {
      if (part.type === "tool-call" && part.toolCallId === incoming.toolCallId) {
        found = true;
        return mergeToolCall(part, incoming);
      }
      return part;
    });
    if (found) {
      return messages.map((item, index) =>
        index === messageIndex ? { ...message, content } : item,
      );
    }
  }
  return undefined;
}

function applyUpdate(
  state: AcpState,
  sessionId: string,
  update: SessionUpdate,
): Partial<AcpState> {
  if (update.sessionUpdate === "session_info_update" && update.title !== undefined) {
    const { title } = update;
    return {
      sessions: state.sessions.map((item) =>
        item.sessionId === sessionId ? { ...item, title } : item,
      ),
    };
  }
  if (state.activeSessionId !== sessionId) return {};

  switch (update.sessionUpdate) {
    case "user_message_chunk":
    case "agent_message_chunk": {
      const part = blockToPart(update.content);
      if (!part) return {};
      const role = update.sessionUpdate === "user_message_chunk" ? "user" : "assistant";
      return { messages: appendPart(state, role, part, update.messageId) };
    }
    case "agent_thought_chunk": {
      if (update.content.type !== "text") return {};
      return {
        messages: appendPart(
          state,
          "assistant",
          { type: "reasoning", text: update.content.text },
          update.messageId,
        ),
      };
    }
    case "tool_call":
    case "tool_call_update": {
      const updated = updateExistingToolCall(state.messages, update);
      if (updated) return { messages: updated };
      return { messages: appendPart(state, "assistant", mergeToolCall(undefined, update)) };
    }
    case "plan":
      return { plan: update.entries };
    case "plan_update":
      return update.plan.type === "items" ? { plan: update.plan.entries } : {};
    case "plan_removed":
      return { plan: [] };
    case "current_mode_update":
      return state.modes ? { modes: { ...state.modes, currentModeId: update.currentModeId } } : {};
    case "config_option_update":
      return { configOptions: update.configOptions };
    default:
      return {};
  }
}

function appendMessageToBlocks(message: AppendMessage): ContentBlock[] {
  const parts = [
    ...message.content,
    ...(message.attachments ?? []).flatMap((attachment) => attachment.content),
  ];
  return parts.flatMap((part): ContentBlock[] => {
    if (part.type === "text" && part.text) {
      return [{ type: "text", text: part.text }];
    }
    if (part.type === "image") {
      const match = /^data:([^;,]+);base64,(.+)$/i.exec(part.image);
      if (match) {
        return [{ type: "image", mimeType: match[1], data: match[2] }];
      }
    }
    return [];
  });
}

export function createAcpClient(options: {
  openStream: (signal: AbortSignal) => Promise<Stream>;
  defaultCwd: string;
}) {
  const store = createStore<AcpState>(() => INITIAL_STATE);
  const resolvers = new Map<string, (response: RequestPermissionResponse) => void>();
  let connection: ClientConnection | null = null;
  let activeConnect: AbortController | null = null;

  function requireReady(): ClientConnection {
    if (!connection || store.getState().status !== "ready") {
      throw new Error("The agent connection is not ready.");
    }
    return connection;
  }

  function close(status: AcpConnectionStatus): void {
    activeConnect?.abort();
    activeConnect = null;
    connection?.close();
    connection = null;
    for (const resolve of resolvers.values()) {
      resolve({ outcome: { outcome: "cancelled" } });
    }
    resolvers.clear();
    store.setState((current) => ({
      status,
      running: false,
      loading: false,
      pendingPermissions: [],
      messages: completeMessages(current.messages, CANCELLED),
    }));
  }

  async function syncSessions(conn: ClientConnection): Promise<void> {
    if (store.getState().capabilities?.sessionCapabilities?.list == null) return;
    const { sessions: listed } = await conn.agent.request("session/list", {});
    store.setState((current) => {
      const active = current.sessions.find((item) => item.sessionId === current.activeSessionId);
      const keepActive = active && !listed.some((item) => item.sessionId === active.sessionId);
      return { sessions: keepActive ? [active, ...listed] : [...listed] };
    });
  }

  async function hydrate(conn: ClientConnection, sessionId: string, cwd: string): Promise<void> {
    const capabilities = store.getState().capabilities;
    const method = capabilities?.loadSession
      ? "session/load"
      : capabilities?.sessionCapabilities?.resume != null
        ? "session/resume"
        : null;
    if (!method) {
      store.setState({ loading: false });
      return;
    }
    store.setState({
      loading: true,
      ...(method === "session/load" ? { messages: [] } : {}),
    });
    try {
      const res = await conn.agent.request(method, { sessionId, cwd, mcpServers: [] });
      store.setState((current) => {
        if (current.activeSessionId !== sessionId) return current;
        return {
          loading: false,
          messages: completeMessages(current.messages),
          modes: res?.modes ?? current.modes,
          configOptions: res?.configOptions ?? current.configOptions,
        };
      });
    } catch (error) {
      store.setState({ loading: false });
      throw error;
    }
  }

  async function connect(): Promise<void> {
    const previousActiveId = store.getState().activeSessionId;
    close("connecting");
    const current = new AbortController();
    activeConnect = current;
    const stale = () => activeConnect !== current;

    try {
      const stream = await options.openStream(current.signal);
      if (stale()) return;

      const conn = client({ name: "exterior-example" })
        .onNotification("session/update", ({ params }) => {
          if (stale()) return;
          store.setState((state) => applyUpdate(state, params.sessionId, params.update));
        })
        .onRequest("session/request_permission", ({ params, signal }) => {
          if (stale()) return Promise.resolve({ outcome: { outcome: "cancelled" as const } });
          const { toolCallId } = params.toolCall;
          return new Promise<RequestPermissionResponse>((resolve) => {
            const finish = (response: RequestPermissionResponse) => {
              if (!resolvers.delete(toolCallId)) return;
              store.setState((state) => ({
                pendingPermissions: state.pendingPermissions.filter(
                  (request) => request.toolCall.toolCallId !== toolCallId,
                ),
              }));
              resolve(response);
            };
            resolvers.set(toolCallId, finish);
            store.setState((state) => ({
              pendingPermissions: [
                ...state.pendingPermissions.filter(
                  (request) => request.toolCall.toolCallId !== toolCallId,
                ),
                params,
              ],
            }));
            signal.addEventListener(
              "abort",
              () => finish({ outcome: { outcome: "cancelled" } }),
              { once: true },
            );
          });
        })
        .connect(stream);

      connection = conn;
      void conn.closed.then(() => {
        if (connection !== conn) return;
        const currentStatus = store.getState().status;
        close(currentStatus === "ready" || currentStatus === "auth-required" ? "closed" : "error");
      });

      const init = await conn.agent.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: "exterior-example", version: "0.0.0" },
        clientCapabilities: { session: { configOptions: { boolean: {} } }, plan: {} },
      });
      if (stale()) return;

      store.setState({
        capabilities: init.agentCapabilities ?? {},
        authMethods: init.authMethods ?? [],
      });
      await syncSessions(conn);
      if (stale()) return;

      store.setState({ status: "ready" });
      if (previousActiveId) {
        const previousCwd =
          store.getState().sessions.find((item) => item.sessionId === previousActiveId)?.cwd ??
          options.defaultCwd;
        try {
          await hydrate(conn, previousActiveId, previousCwd);
        } catch {
          if (!stale()) {
            store.setState({ ...EMPTY_ACTIVE, activeSessionId: undefined });
          }
        }
      }
    } catch (error) {
      if (stale()) return;
      if (error instanceof RequestError && error.code === AUTH_REQUIRED_CODE) {
        store.setState({ status: "auth-required" });
        return;
      }
      close("error");
      throw error;
    }
  }

  return {
    store,
    connect,
    disconnect: () => close("closed"),
    async authenticate(methodId: string) {
      if (!connection) throw new Error("The agent connection is closed.");
      await connection.agent.request("authenticate", { methodId });
      await syncSessions(connection);
      store.setState({ status: "ready" });
    },
    refreshSessions: () => syncSessions(requireReady()),
    async createSession(cwd?: string) {
      const conn = requireReady();
      const targetCwd = cwd ?? options.defaultCwd;
      const res = await conn.agent.request("session/new", { cwd: targetCwd, mcpServers: [] });
      store.setState((current) => ({
        ...EMPTY_ACTIVE,
        activeSessionId: res.sessionId,
        sessions: [
          { sessionId: res.sessionId, cwd: targetCwd, title: null },
          ...current.sessions.filter((item) => item.sessionId !== res.sessionId),
        ],
        modes: res.modes ?? null,
        configOptions: res.configOptions ?? [],
      }));
      await syncSessions(conn);
      return res.sessionId;
    },
    async selectSession(sessionId: string) {
      const conn = requireReady();
      if (store.getState().activeSessionId === sessionId) return;
      const cwd =
        store.getState().sessions.find((item) => item.sessionId === sessionId)?.cwd ??
        options.defaultCwd;
      store.setState({ ...EMPTY_ACTIVE, activeSessionId: sessionId });
      await hydrate(conn, sessionId, cwd);
    },
    async deleteSession(sessionId: string) {
      await requireReady().agent.request("session/delete", { sessionId });
      store.setState((current) => ({
        sessions: current.sessions.filter((item) => item.sessionId !== sessionId),
        ...(current.activeSessionId === sessionId
          ? { ...EMPTY_ACTIVE, activeSessionId: undefined }
          : {}),
      }));
    },
    async sendPrompt(blocks: readonly ContentBlock[]) {
      const conn = requireReady();
      const sessionId = store.getState().activeSessionId;
      if (!sessionId) throw new Error("No active session.");
      const parts = blocks.map(blockToPart).filter((part): part is LikePart => part !== null);
      store.setState((current) => ({
        running: true,
        messages: [
          ...current.messages,
          {
            id: crypto.randomUUID(),
            role: "user",
            content: parts.length > 0 ? parts : [{ type: "text", text: "" }],
            createdAt: new Date(),
          },
        ],
      }));
      try {
        const res = await conn.agent.request("session/prompt", { sessionId, prompt: [...blocks] });
        store.setState((current) => ({
          running: false,
          messages: completeMessages(current.messages, STOP_STATUS[res.stopReason] ?? COMPLETE),
        }));
      } catch (error) {
        const errorMessage =
          error instanceof Error && error.message
            ? error.message
            : "The agent stopped unexpectedly.";
        store.setState((current) => ({
          running: false,
          messages: completeMessages(current.messages, {
            type: "incomplete",
            reason: "error",
            error: errorMessage,
          }),
        }));
        throw error;
      }
    },
    async cancelPrompt() {
      const sessionId = store.getState().activeSessionId;
      if (connection && sessionId) {
        await connection.agent.notify("session/cancel", { sessionId });
      }
    },
    async setMode(modeId: string) {
      const sessionId = store.getState().activeSessionId;
      if (!sessionId) return;
      await requireReady().agent.request("session/set_mode", { sessionId, modeId });
      store.setState((current) =>
        current.modes ? { modes: { ...current.modes, currentModeId: modeId } } : current,
      );
    },
    async setConfigOption(configId: string, value: string | boolean) {
      const sessionId = store.getState().activeSessionId;
      if (!sessionId) return;
      const res = await requireReady().agent.request(
        "session/set_config_option",
        typeof value === "boolean"
          ? { sessionId, configId, type: "boolean", value }
          : { sessionId, configId, value },
      );
      store.setState({ configOptions: res.configOptions });
    },
    replyPermission(toolCallId: string, optionId?: string) {
      const outcome = optionId
        ? { outcome: "selected" as const, optionId }
        : { outcome: "cancelled" as const };
      resolvers.get(toolCallId)?.({ outcome });
    },
  };
}

export type AcpClient = ReturnType<typeof createAcpClient>;

export function useAcpState<T>(acp: AcpClient, selector: (state: AcpState) => T): T {
  return useStore(acp.store, selector);
}

export function useAcpRuntime(acp: AcpClient): AssistantRuntime {
  const { messages, running, loading, status, activeSessionId } = useStore(
    acp.store,
    useShallow((state) => ({
      messages: state.messages,
      running: state.running,
      loading: state.loading,
      status: state.status,
      activeSessionId: state.activeSessionId,
    })),
  );

  return useExternalStoreRuntime({
    messages,
    isRunning: running,
    isLoading: loading,
    isDisabled: status !== "ready" || !activeSessionId,
    convertMessage: (message) => message,
    onNew: async (message) => acp.sendPrompt(appendMessageToBlocks(message)),
    onCancel: async () => acp.cancelPrompt(),
  });
}
