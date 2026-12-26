import { agent, PROTOCOL_VERSION, RequestError, type AgentCapabilities, type AnyMessage, type SessionConfigOption, type SessionInfo, type Stream } from "@agentclientprotocol/sdk";
import { AssistantRuntimeProvider, useAui, useAuiState } from "@assistant-ui/react";
import { act, render, screen } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { createAcpClient, useAcpRuntime, type AcpClient } from "./use-acp-runtime";

function createStreamPair() {
  let cCtrl: ReadableStreamDefaultController<AnyMessage> | null = null;
  let aCtrl: ReadableStreamDefaultController<AnyMessage> | null = null;
  let closed = false;
  const drop = () => {
    if (closed) return;
    closed = true;
    try { cCtrl?.close(); } catch {}
    try { aCtrl?.close(); } catch {}
  };
  const make = (push: (m: AnyMessage) => void, onStart: (c: ReadableStreamDefaultController<AnyMessage>) => void): Stream => ({
    readable: new ReadableStream({ start: onStart }),
    writable: new WritableStream({ write: (m) => { if (!closed) push(m); }, close: drop, abort: drop }),
  });
  return { clientStream: make((m) => aCtrl?.enqueue(m), (c) => { cCtrl = c; }), agentStream: make((m) => cCtrl?.enqueue(m), (c) => { aCtrl = c; }), drop };
}

function createHarness(options?: { capabilities?: AgentCapabilities; requireAuth?: boolean; initialSessions?: SessionInfo[] }) {
  const sessions: SessionInfo[] = [...(options?.initialSessions ?? [])];
  const createdCwds: string[] = [];
  const loaded: Array<{ sessionId: string; cwd: string }> = [];
  const resumed: Array<{ sessionId: string; cwd: string }> = [];
  let authenticated = !options?.requireAuth;
  let activeDrop: (() => void) | undefined;
  let configOptions: SessionConfigOption[] = [
    { id: "model", name: "Model", category: "model", type: "select", currentValue: "sonnet", options: [{ value: "sonnet", name: "Sonnet" }, { value: "opus", name: "Opus" }] },
    { id: "compact", name: "Compact", type: "boolean", currentValue: false },
  ];

  const app = agent({ name: "test-agent" })
    .onRequest("initialize", () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: options?.capabilities ?? { loadSession: true, sessionCapabilities: { list: {}, delete: {}, resume: {} } },
      authMethods: options?.requireAuth ? [{ id: "oauth", name: "Sign in", type: "agent" as const }] : [],
    }))
    .onRequest("authenticate", () => { authenticated = true; return {}; })
    .onRequest("session/list", () => { if (!authenticated) throw RequestError.authRequired(); return { sessions: [...sessions] }; })
    .onRequest("session/new", ({ params }) => {
      createdCwds.push(params.cwd);
      const sessionId = `session-${sessions.length + 1}`;
      sessions.unshift({ sessionId, cwd: params.cwd, title: `Session ${sessions.length + 1}` });
      return { sessionId, modes: { currentModeId: "code", availableModes: [{ id: "code", name: "Code" }, { id: "plan", name: "Plan" }] }, configOptions };
    })
    .onRequest("session/load", async ({ params, client: c }) => {
      loaded.push({ sessionId: params.sessionId, cwd: params.cwd });
      await c.notify("session/update", { sessionId: params.sessionId, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Hi" } } });
      await c.notify("session/update", { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } } });
      return { configOptions };
    })
    .onRequest("session/resume", ({ params }) => { resumed.push({ sessionId: params.sessionId, cwd: params.cwd }); return { configOptions }; })
    .onRequest("session/delete", ({ params }) => { const idx = sessions.findIndex((s) => s.sessionId === params.sessionId); if (idx !== -1) sessions.splice(idx, 1); return {}; })
    .onRequest("session/set_mode", () => ({}))
    .onRequest("session/set_config_option", ({ params }) => {
      configOptions = configOptions.map((o) =>
        o.id !== params.configId ? o : o.type === "boolean" && "type" in params && params.type === "boolean" ? { ...o, currentValue: params.value } : o.type === "select" && typeof params.value === "string" ? { ...o, currentValue: params.value } : o,
      );
      return { configOptions };
    })
    .onRequest("session/prompt", async ({ params, client: c }) => {
      const text = params.prompt.filter((b) => b.type === "text").map((b) => b.text).join("");
      await c.notify("session/update", { sessionId: params.sessionId, update: { sessionUpdate: "plan", entries: [{ content: "Check", priority: "high", status: "in_progress" }] } });
      await c.notify("session/update", { sessionId: params.sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking" } } });
      await c.notify("session/update", { sessionId: params.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read", status: "in_progress", rawInput: { path: "a.ts" } } });
      const perm = await c.request("session/request_permission", { sessionId: params.sessionId, toolCall: { toolCallId: "t1", title: "Read" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] });
      await c.notify("session/update", { sessionId: params.sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: perm.outcome } });
      await c.notify("session/update", { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Reply: ${text}` } } });
      return { stopReason: "end_turn" };
    });

  const acp = createAcpClient({
    defaultCwd: "/workspace/default",
    openStream: async () => { const pair = createStreamPair(); activeDrop = pair.drop; app.connect(pair.agentStream); return pair.clientStream; },
  });
  return { acp, createdCwds, loaded, resumed, drop: () => activeDrop?.() };
}

function Probe({ acp }: { acp: AcpClient }) {
  return <AssistantRuntimeProvider runtime={useAcpRuntime(acp)}><InnerProbe /></AssistantRuntimeProvider>;
}

function InnerProbe() {
  const aui = useAui();
  const messages = useAuiState((s) => s.thread.messages);
  return (
    <div>
      <span data-testid="count">{messages.length}</span>
      <span data-testid="last">{messages.at(-1)?.content.filter((p) => p.type === "text").map((p) => p.text).join("") ?? ""}</span>
      <button type="button" onClick={() => { aui.composer().setText("Hello ACP"); aui.composer().send(); }}>Send</button>
    </div>
  );
}

describe("createAcpClient & useAcpRuntime", () => {
  test("creates sessions with per-session cwd, loads history, and falls back to resume", async () => {
    const h = createHarness({ initialSessions: [{ sessionId: "saved-1", cwd: "/repo/a", title: "Alpha" }] });
    await h.acp.connect();
    await h.acp.selectSession("saved-1");
    expect(h.loaded).toEqual([{ sessionId: "saved-1", cwd: "/repo/a" }]);
    expect(h.acp.store.getState().messages).toHaveLength(2);
    await h.acp.createSession();
    await h.acp.createSession("/repo/b");
    expect(h.createdCwds).toEqual(["/workspace/default", "/repo/b"]);
    h.acp.disconnect();

    const r = createHarness({ capabilities: { loadSession: false, sessionCapabilities: { list: {}, resume: {} } }, initialSessions: [{ sessionId: "r1", cwd: "/repo/r" }] });
    await r.acp.connect();
    await r.acp.selectSession("r1");
    expect(r.resumed).toEqual([{ sessionId: "r1", cwd: "/repo/r" }]);
    r.acp.disconnect();
  });

  test("bridges prompts, tool calls, permissions, plans, controls, auth, and reconnect", async () => {
    const h = createHarness({ requireAuth: true });
    await h.acp.connect();
    expect(h.acp.store.getState().status).toBe("auth-required");
    await h.acp.authenticate("oauth");
    const sessionId = await h.acp.createSession("/repo/app");

    render(<Probe acp={h.acp} />);
    await act(async () => { screen.getByRole("button", { name: "Send" }).click(); await new Promise((r) => setTimeout(r, 20)); });
    expect(h.acp.store.getState().pendingPermissions).toHaveLength(1);
    await act(async () => { h.acp.replyPermission("t1", "allow"); await new Promise((r) => setTimeout(r, 20)); });
    expect(screen.getByTestId("count").textContent).toBe("2");
    expect(screen.getByTestId("last").textContent).toBe("Reply: Hello ACP");
    expect(h.acp.store.getState().plan).toHaveLength(1);

    await h.acp.setMode("plan");
    await h.acp.setConfigOption("model", "opus");
    await h.acp.setConfigOption("compact", true);
    expect(h.acp.store.getState().modes?.currentModeId).toBe("plan");
    expect(h.acp.store.getState().configOptions.find((o) => o.id === "model")?.currentValue).toBe("opus");
    expect(h.acp.store.getState().configOptions.find((o) => o.id === "compact")?.currentValue).toBe(true);

    h.drop();
    await new Promise((r) => setTimeout(r, 20));
    expect(h.acp.store.getState().status).toBe("closed");

    await h.acp.connect();
    expect(h.loaded).toEqual([{ sessionId, cwd: "/repo/app" }]);
    await h.acp.deleteSession(sessionId);
    expect(h.acp.store.getState().activeSessionId).toBeUndefined();
    h.acp.disconnect();
  });
});
