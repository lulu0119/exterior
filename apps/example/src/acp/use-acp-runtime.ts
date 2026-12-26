import {
  client, PROTOCOL_VERSION, RequestError,
  type AgentCapabilities, type AuthMethod, type ClientConnection, type ContentBlock,
  type PlanEntry, type RequestPermissionRequest, type RequestPermissionResponse,
  type SessionConfigOption, type SessionInfo, type SessionModeState, type SessionUpdate,
  type Stream, type ToolCall, type ToolCallUpdate,
} from "@agentclientprotocol/sdk";
import { useExternalStoreRuntime, type AppendMessage, type AssistantRuntime, type MessageStatus, type ThreadMessageLike } from "@assistant-ui/react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";

export type AcpConnectionStatus = "idle" | "connecting" | "auth-required" | "ready" | "error" | "closed";

type LikePart = Exclude<ThreadMessageLike["content"], string>[number];
type ToolCallPart = Extract<LikePart, { readonly type: "tool-call" }>;
type JsonObject = NonNullable<ToolCallPart["args"]>;
type AcpMessage = { readonly id: string; readonly role: "user" | "assistant"; readonly content: readonly LikePart[]; readonly status?: MessageStatus; readonly createdAt: Date };

const COMPLETE: MessageStatus = { type: "complete", reason: "stop" };
const RUNNING: MessageStatus = { type: "running" };
const CANCELLED: MessageStatus = { type: "incomplete", reason: "cancelled" };
const STOP_STATUS: Partial<Record<string, MessageStatus>> = { cancelled: CANCELLED, max_tokens: { type: "incomplete", reason: "length" }, refusal: { type: "incomplete", reason: "content-filter" } };
const EMPTY_ACTIVE = { loading: false, running: false, messages: [] as readonly AcpMessage[], modes: null as SessionModeState | null, configOptions: [] as readonly SessionConfigOption[], plan: [] as readonly PlanEntry[] };
const INITIAL_STATE = { status: "idle" as AcpConnectionStatus, capabilities: null as AgentCapabilities | null, authMethods: [] as readonly AuthMethod[], sessions: [] as readonly SessionInfo[], activeSessionId: undefined as string | undefined, pendingPermissions: [] as readonly RequestPermissionRequest[], ...EMPTY_ACTIVE };

export type AcpState = typeof INITIAL_STATE;

const completeMessages = (messages: readonly AcpMessage[], status: MessageStatus = COMPLETE): readonly AcpMessage[] =>
  messages.some((m) => m.role === "assistant" && m.status?.type === "running")
    ? messages.map((m) => (m.role === "assistant" && m.status?.type === "running" ? { ...m, status } : m))
    : messages;

function mergeToolCall(existing: ToolCallPart | undefined, incoming: ToolCall | ToolCallUpdate): ToolCallPart {
  const { rawInput, rawOutput, status } = incoming;
  const isObj = typeof rawInput === "object" && rawInput !== null && !Array.isArray(rawInput);
  const texts = incoming.content
    ?.map((i) => (i.type === "content" ? (i.content.type === "text" ? i.content.text : undefined) : i.type === "diff" ? i.newText : i.type === "terminal" ? `Terminal ${i.terminalId}` : undefined))
    .filter((t): t is string => Boolean(t));
  const result = rawOutput ?? (texts?.length ? texts.join("\n") : existing?.result ?? (status === "failed" ? "Tool failed" : status === "completed" ? "" : undefined));
  return {
    type: "tool-call",
    toolCallId: incoming.toolCallId,
    toolName: incoming.title ?? incoming.name ?? existing?.toolName ?? "Tool",
    args: rawInput !== undefined ? (isObj ? (rawInput as JsonObject) : existing?.args ?? {}) : (existing?.args ?? {}),
    argsText: rawInput === undefined ? (existing?.argsText ?? "") : rawInput === null ? "" : typeof rawInput === "string" ? rawInput : JSON.stringify(rawInput, null, 2),
    ...(result !== undefined ? { result } : {}),
    ...(status === "failed" || existing?.isError ? { isError: status ? status === "failed" : existing?.isError } : {}),
  };
}

function blockToPart(block: ContentBlock): LikePart | null {
  if (block.type === "text") return { type: "text", text: block.text };
  if (block.type === "image") return { type: "image", image: block.uri ?? `data:${block.mimeType};base64,${block.data}` };
  if (block.type === "resource") {
    return "text" in block.resource
      ? { type: "text", text: block.resource.text }
      : { type: "file", data: block.resource.blob, mimeType: block.resource.mimeType ?? "application/octet-stream", filename: block.resource.uri };
  }
  return block.type === "resource_link" ? { type: "text", text: block.title ?? block.name ?? block.uri } : null;
}

function appendPart(state: AcpState, role: "user" | "assistant", part: LikePart, messageId?: string | null): readonly AcpMessage[] {
  const messages = role === "user" ? completeMessages(state.messages) : state.messages;
  const last = messages.at(-1);
  if (last && last.role === role && (role === "user" || last.status?.type === "running") && (!messageId || last.id === messageId)) {
    const tail = last.content.at(-1);
    const content =
      (part.type === "text" && tail?.type === "text") || (part.type === "reasoning" && tail?.type === "reasoning")
        ? [...last.content.slice(0, -1), { type: part.type, text: tail.text + part.text }]
        : [...last.content, part];
    return [...messages.slice(0, -1), { ...last, content }];
  }
  return [
    ...messages,
    { id: messageId ?? crypto.randomUUID(), role, content: [part], ...(role === "assistant" ? { status: state.running || state.loading ? RUNNING : COMPLETE } : {}), createdAt: new Date() },
  ];
}

function applyUpdate(state: AcpState, sessionId: string, update: SessionUpdate): Partial<AcpState> {
  if (update.sessionUpdate === "session_info_update" && update.title !== undefined) {
    const title = update.title;
    return { sessions: state.sessions.map((item) => (item.sessionId === sessionId ? { ...item, title } : item)) };
  }
  if (state.activeSessionId !== sessionId) return {};
  switch (update.sessionUpdate) {
    case "user_message_chunk":
    case "agent_message_chunk": {
      const part = blockToPart(update.content);
      return part ? { messages: appendPart(state, update.sessionUpdate === "user_message_chunk" ? "user" : "assistant", part, update.messageId) } : {};
    }
    case "agent_thought_chunk":
      return update.content.type === "text" ? { messages: appendPart(state, "assistant", { type: "reasoning", text: update.content.text }, update.messageId) } : {};
    case "tool_call":
    case "tool_call_update": {
      for (let i = state.messages.length - 1; i >= 0; i--) {
        const msg = state.messages[i];
        const idx = msg.role === "assistant" ? msg.content.findIndex((p) => p.type === "tool-call" && p.toolCallId === update.toolCallId) : -1;
        if (idx === -1) continue;
        const content = msg.content.map((p, j) => (j === idx ? mergeToolCall(p as ToolCallPart, update) : p));
        return { messages: state.messages.map((m, j) => (j === i ? { ...msg, content } : m)) };
      }
      return { messages: appendPart(state, "assistant", mergeToolCall(undefined, update)) };
    }
    case "plan": return { plan: update.entries };
    case "plan_update": return update.plan.type === "items" ? { plan: update.plan.entries } : {};
    case "plan_removed": return { plan: [] };
    case "current_mode_update": return state.modes ? { modes: { ...state.modes, currentModeId: update.currentModeId } } : {};
    case "config_option_update": return { configOptions: update.configOptions };
    default: return {};
  }
}

const appendMessageToBlocks = (message: AppendMessage): ContentBlock[] =>
  [...message.content, ...(message.attachments ?? []).flatMap((a) => a.content)].flatMap((part): ContentBlock[] => {
    if (part.type === "text" && part.text) return [{ type: "text", text: part.text }];
    if (part.type === "image") {
      const match = /^data:([^;,]+);base64,(.+)$/i.exec(part.image);
      if (match) return [{ type: "image", mimeType: match[1], data: match[2] }];
    }
    return [];
  });

export function createAcpClient(options: { openStream: (signal: AbortSignal) => Promise<Stream>; defaultCwd: string }) {
  const store = createStore<AcpState>(() => INITIAL_STATE);
  const resolvers = new Map<string, (response: RequestPermissionResponse) => void>();
  let connection: ClientConnection | null = null;
  let activeConnect: AbortController | null = null;

  const requireReady = () => {
    if (!connection || store.getState().status !== "ready") throw new Error("The agent connection is not ready.");
    return connection;
  };
  const close = (status: AcpConnectionStatus) => {
    activeConnect?.abort();
    activeConnect = null;
    connection?.close();
    connection = null;
    for (const resolve of resolvers.values()) resolve({ outcome: { outcome: "cancelled" } });
    resolvers.clear();
    store.setState((s) => ({ status, running: false, loading: false, pendingPermissions: [], messages: completeMessages(s.messages, CANCELLED) }));
  };
  const syncSessions = async (conn: ClientConnection) => {
    if (store.getState().capabilities?.sessionCapabilities?.list == null) return;
    const { sessions: listed } = await conn.agent.request("session/list", {});
    store.setState((s) => {
      const active = s.sessions.find((item) => item.sessionId === s.activeSessionId);
      return { sessions: active && !listed.some((item) => item.sessionId === active.sessionId) ? [active, ...listed] : [...listed] };
    });
  };
  const hydrate = async (conn: ClientConnection, sessionId: string, cwd: string) => {
    const caps = store.getState().capabilities;
    const method = caps?.loadSession ? "session/load" : caps?.sessionCapabilities?.resume != null ? "session/resume" : null;
    if (!method) return store.setState({ loading: false });
    store.setState({ loading: true, ...(method === "session/load" ? { messages: [] } : {}) });
    try {
      const res = await conn.agent.request(method, { sessionId, cwd, mcpServers: [] });
      store.setState((s) => (s.activeSessionId === sessionId ? { loading: false, messages: completeMessages(s.messages), modes: res?.modes ?? s.modes, configOptions: res?.configOptions ?? s.configOptions } : s));
    } catch (error) {
      store.setState({ loading: false });
      throw error;
    }
  };

  async function connect() {
    const previousActiveId = store.getState().activeSessionId;
    close("connecting");
    const current = new AbortController();
    activeConnect = current;
    const stale = () => activeConnect !== current;
    try {
      const stream = await options.openStream(current.signal);
      if (stale()) return;
      const conn = client({ name: "exterior-example" })
        .onNotification("session/update", ({ params }) => { if (!stale()) store.setState((s) => applyUpdate(s, params.sessionId, params.update)); })
        .onRequest("session/request_permission", ({ params, signal }) => {
          if (stale()) return Promise.resolve({ outcome: { outcome: "cancelled" as const } });
          const { toolCallId } = params.toolCall;
          return new Promise<RequestPermissionResponse>((resolve) => {
            const finish = (response: RequestPermissionResponse) => {
              if (!resolvers.delete(toolCallId)) return;
              store.setState((s) => ({ pendingPermissions: s.pendingPermissions.filter((r) => r.toolCall.toolCallId !== toolCallId) }));
              resolve(response);
            };
            resolvers.set(toolCallId, finish);
            store.setState((s) => ({ pendingPermissions: [...s.pendingPermissions.filter((r) => r.toolCall.toolCallId !== toolCallId), params] }));
            signal.addEventListener("abort", () => finish({ outcome: { outcome: "cancelled" } }), { once: true });
          });
        })
        .connect(stream);
      connection = conn;
      void conn.closed.then(() => { if (connection === conn) close(store.getState().status === "ready" || store.getState().status === "auth-required" ? "closed" : "error"); });
      const init = await conn.agent.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientInfo: { name: "exterior-example", version: "0.0.0" }, clientCapabilities: { session: { configOptions: { boolean: {} } }, plan: {} } });
      if (stale()) return;
      store.setState({ capabilities: init.agentCapabilities ?? {}, authMethods: init.authMethods ?? [] });
      await syncSessions(conn);
      if (stale()) return;
      store.setState({ status: "ready" });
      if (previousActiveId) await hydrate(conn, previousActiveId, store.getState().sessions.find((s) => s.sessionId === previousActiveId)?.cwd ?? options.defaultCwd);
    } catch (error) {
      if (stale()) return;
      if (error instanceof RequestError && error.code === -32000) return store.setState({ status: "auth-required" });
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
      store.setState((s) => ({ ...EMPTY_ACTIVE, activeSessionId: res.sessionId, sessions: [{ sessionId: res.sessionId, cwd: targetCwd, title: null }, ...s.sessions.filter((i) => i.sessionId !== res.sessionId)], modes: res.modes ?? null, configOptions: res.configOptions ?? [] }));
      await syncSessions(conn);
      return res.sessionId;
    },
    async selectSession(sessionId: string) {
      const conn = requireReady();
      if (store.getState().activeSessionId === sessionId) return;
      const cwd = store.getState().sessions.find((item) => item.sessionId === sessionId)?.cwd ?? options.defaultCwd;
      store.setState({ ...EMPTY_ACTIVE, activeSessionId: sessionId });
      await hydrate(conn, sessionId, cwd);
    },
    async deleteSession(sessionId: string) {
      await requireReady().agent.request("session/delete", { sessionId });
      store.setState((s) => ({ sessions: s.sessions.filter((i) => i.sessionId !== sessionId), ...(s.activeSessionId === sessionId ? { ...EMPTY_ACTIVE, activeSessionId: undefined } : {}) }));
    },
    async sendPrompt(blocks: readonly ContentBlock[]) {
      const conn = requireReady();
      const sessionId = store.getState().activeSessionId;
      if (!sessionId) throw new Error("No active session.");
      const parts = blocks.map(blockToPart).filter((p): p is LikePart => p !== null);
      store.setState((s) => ({ running: true, messages: [...s.messages, { id: crypto.randomUUID(), role: "user", content: parts.length ? parts : [{ type: "text", text: "" }], createdAt: new Date() }] }));
      try {
        const res = await conn.agent.request("session/prompt", { sessionId, prompt: [...blocks] });
        store.setState((s) => ({ running: false, messages: completeMessages(s.messages, STOP_STATUS[res.stopReason] ?? COMPLETE) }));
      } catch (error) {
        store.setState((s) => ({ running: false, messages: completeMessages(s.messages, { type: "incomplete", reason: "error", error: error instanceof Error && error.message ? error.message : "The agent stopped unexpectedly." }) }));
        throw error;
      }
    },
    async cancelPrompt() {
      const sessionId = store.getState().activeSessionId;
      if (connection && sessionId) await connection.agent.notify("session/cancel", { sessionId });
    },
    async setMode(modeId: string) {
      const sessionId = store.getState().activeSessionId;
      if (!sessionId) return;
      await requireReady().agent.request("session/set_mode", { sessionId, modeId });
      store.setState((s) => (s.modes ? { modes: { ...s.modes, currentModeId: modeId } } : s));
    },
    async setConfigOption(configId: string, value: string | boolean) {
      const sessionId = store.getState().activeSessionId;
      if (!sessionId) return;
      const res = await requireReady().agent.request("session/set_config_option", typeof value === "boolean" ? { sessionId, configId, type: "boolean", value } : { sessionId, configId, value });
      store.setState({ configOptions: res.configOptions });
    },
    replyPermission(toolCallId: string, optionId?: string) {
      resolvers.get(toolCallId)?.({ outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } });
    },
  };
}

export type AcpClient = ReturnType<typeof createAcpClient>;
export const useAcpState = <T,>(acp: AcpClient, selector: (state: AcpState) => T): T => useStore(acp.store, selector);

export function useAcpRuntime(acp: AcpClient): AssistantRuntime {
  const state = useStore(acp.store);
  return useExternalStoreRuntime({
    messages: state.messages,
    isRunning: state.running,
    isLoading: state.loading,
    isDisabled: state.status !== "ready" || !state.activeSessionId,
    convertMessage: (message) => message,
    onNew: async (message) => acp.sendPrompt(appendMessageToBlocks(message)),
    onCancel: async () => acp.cancelPrompt(),
  });
}
