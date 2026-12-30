import {
  agent,
  PROTOCOL_VERSION,
  RequestError,
  type AgentCapabilities,
  type AnyMessage,
  type SessionConfigOption,
  type SessionInfo,
  type Stream,
} from "@agentclientprotocol/sdk";
import { AssistantRuntimeProvider, useAui, useAuiState } from "@assistant-ui/react";
import { act, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { createAcpClient, useAcpRuntime, type AcpClient } from "./use-acp-runtime";

function createStreamPair() {
  let clientController: ReadableStreamDefaultController<AnyMessage> | null = null;
  let agentController: ReadableStreamDefaultController<AnyMessage> | null = null;
  let closed = false;

  function drop() {
    if (closed) return;
    closed = true;
    try {
      clientController?.close();
    } catch {}
    try {
      agentController?.close();
    } catch {}
  }

  function createEndpoint(
    push: (message: AnyMessage) => void,
    onStart: (controller: ReadableStreamDefaultController<AnyMessage>) => void,
  ): Stream {
    return {
      readable: new ReadableStream({ start: onStart }),
      writable: new WritableStream({
        write(message) {
          if (!closed) push(message);
        },
        close: drop,
        abort: drop,
      }),
    };
  }

  return {
    clientStream: createEndpoint(
      (message) => agentController?.enqueue(message),
      (controller) => {
        clientController = controller;
      },
    ),
    agentStream: createEndpoint(
      (message) => clientController?.enqueue(message),
      (controller) => {
        agentController = controller;
      },
    ),
    drop,
  };
}

function createHarness(options?: {
  capabilities?: AgentCapabilities;
  requireAuth?: boolean;
  initialSessions?: SessionInfo[];
  failLoad?: boolean;
}) {
  const sessions: SessionInfo[] = [...(options?.initialSessions ?? [])];
  const createdCwds: string[] = [];
  const loaded: Array<{ sessionId: string; cwd: string }> = [];
  const resumed: Array<{ sessionId: string; cwd: string }> = [];
  let authenticated = !options?.requireAuth;
  let activeDrop: (() => void) | undefined;
  let failLoad = Boolean(options?.failLoad);
  let configOptions: SessionConfigOption[] = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "sonnet",
      options: [
        { value: "sonnet", name: "Sonnet" },
        { value: "opus", name: "Opus" },
      ],
    },
    { id: "compact", name: "Compact", type: "boolean", currentValue: false },
  ];

  const app = agent({ name: "test-agent" })
    .onRequest("initialize", () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: options?.capabilities ?? {
        loadSession: true,
        sessionCapabilities: { list: {}, delete: {}, resume: {} },
      },
      authMethods: options?.requireAuth
        ? [{ id: "oauth", name: "Sign in", type: "agent" as const }]
        : [],
    }))
    .onRequest("authenticate", () => {
      authenticated = true;
      return {};
    })
    .onRequest("session/list", () => {
      if (!authenticated) throw RequestError.authRequired();
      return { sessions: [...sessions] };
    })
    .onRequest("session/new", ({ params }) => {
      createdCwds.push(params.cwd);
      const sessionId = `session-${sessions.length + 1}`;
      sessions.unshift({ sessionId, cwd: params.cwd, title: `Session ${sessions.length + 1}` });
      return {
        sessionId,
        modes: {
          currentModeId: "code",
          availableModes: [
            { id: "code", name: "Code" },
            { id: "plan", name: "Plan" },
          ],
        },
        configOptions,
      };
    })
    .onRequest("session/load", async ({ params, client: agentClient }) => {
      if (failLoad) throw new Error("Session no longer exists.");
      loaded.push({ sessionId: params.sessionId, cwd: params.cwd });
      await agentClient.notify("session/update", {
        sessionId: params.sessionId,
        update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Hi" } },
      });
      await agentClient.notify("session/update", {
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } },
      });
      return { configOptions };
    })
    .onRequest("session/resume", ({ params }) => {
      resumed.push({ sessionId: params.sessionId, cwd: params.cwd });
      return { configOptions };
    })
    .onRequest("session/delete", ({ params }) => {
      const index = sessions.findIndex((session) => session.sessionId === params.sessionId);
      if (index !== -1) sessions.splice(index, 1);
      return {};
    })
    .onRequest("session/set_mode", () => ({}))
    .onRequest("session/set_config_option", ({ params }) => {
      configOptions = configOptions.map((option) => {
        if (option.id !== params.configId) return option;
        if (option.type === "boolean" && "type" in params && params.type === "boolean") {
          return { ...option, currentValue: params.value };
        }
        if (option.type === "select" && typeof params.value === "string") {
          return { ...option, currentValue: params.value };
        }
        return option;
      });
      return { configOptions };
    })
    .onRequest("session/prompt", async ({ params, client: agentClient }) => {
      const text = params.prompt
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("");
      await agentClient.notify("session/update", {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "plan",
          entries: [{ content: "Check", priority: "high", status: "in_progress" }],
        },
      });
      await agentClient.notify("session/update", {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Thinking" },
        },
      });
      await agentClient.notify("session/update", {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "t1",
          title: "Read",
          status: "in_progress",
          rawInput: { path: "a.ts" },
        },
      });
      const permission = await agentClient.request("session/request_permission", {
        sessionId: params.sessionId,
        toolCall: { toolCallId: "t1", title: "Read" },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      });
      await agentClient.notify("session/update", {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "t1",
          status: "completed",
          rawOutput: permission.outcome,
        },
      });
      await agentClient.notify("session/update", {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `Reply: ${text}` },
        },
      });
      return { stopReason: "end_turn" };
    });

  const acp = createAcpClient({
    defaultCwd: "/workspace/default",
    openStream: async () => {
      const pair = createStreamPair();
      activeDrop = pair.drop;
      app.connect(pair.agentStream);
      return pair.clientStream;
    },
  });

  return {
    acp,
    createdCwds,
    loaded,
    resumed,
    setFailLoad(value: boolean) {
      failLoad = value;
    },
    drop: () => activeDrop?.(),
  };
}

function Probe({ acp }: { acp: AcpClient }) {
  return (
    <AssistantRuntimeProvider runtime={useAcpRuntime(acp)}>
      <InnerProbe />
    </AssistantRuntimeProvider>
  );
}

function InnerProbe() {
  const aui = useAui();
  const messages = useAuiState((state) => state.thread.messages);
  const lastText =
    messages
      .at(-1)
      ?.content.filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("") ?? "";

  return (
    <div>
      <span data-testid="count">{messages.length}</span>
      <span data-testid="last">{lastText}</span>
      <button
        type="button"
        onClick={() => {
          aui.composer().setText("Hello ACP");
          aui.composer().send();
        }}
      >
        Send
      </button>
    </div>
  );
}

describe("createAcpClient & useAcpRuntime", () => {
  test("creates sessions with per-session cwd, loads history, and falls back to resume", async () => {
    const harness = createHarness({
      initialSessions: [{ sessionId: "saved-1", cwd: "/repo/a", title: "Alpha" }],
    });
    await harness.acp.connect();
    await harness.acp.selectSession("saved-1");
    expect(harness.loaded).toEqual([{ sessionId: "saved-1", cwd: "/repo/a" }]);
    expect(harness.acp.store.getState().messages).toHaveLength(2);
    await harness.acp.createSession();
    await harness.acp.createSession("/repo/b");
    expect(harness.createdCwds).toEqual(["/workspace/default", "/repo/b"]);
    harness.acp.disconnect();

    const resumeHarness = createHarness({
      capabilities: { loadSession: false, sessionCapabilities: { list: {}, resume: {} } },
      initialSessions: [{ sessionId: "r1", cwd: "/repo/r" }],
    });
    await resumeHarness.acp.connect();
    await resumeHarness.acp.selectSession("r1");
    expect(resumeHarness.resumed).toEqual([{ sessionId: "r1", cwd: "/repo/r" }]);
    resumeHarness.acp.disconnect();
  });

  test("bridges prompts, tool calls, permissions, plans, controls, auth, and reconnect", async () => {
    const harness = createHarness({ requireAuth: true });
    await harness.acp.connect();
    expect(harness.acp.store.getState().status).toBe("auth-required");
    await harness.acp.authenticate("oauth");
    const sessionId = await harness.acp.createSession("/repo/app");

    render(<Probe acp={harness.acp} />);
    act(() => {
      screen.getByRole("button", { name: "Send" }).click();
    });
    await waitFor(() => {
      expect(harness.acp.store.getState().pendingPermissions).toHaveLength(1);
    });

    act(() => {
      harness.acp.replyPermission("t1", "allow");
    });
    await waitFor(() => {
      expect(screen.getByTestId("count").textContent).toBe("2");
      expect(screen.getByTestId("last").textContent).toBe("Reply: Hello ACP");
    });
    expect(harness.acp.store.getState().plan).toHaveLength(1);

    await harness.acp.setMode("plan");
    await harness.acp.setConfigOption("model", "opus");
    await harness.acp.setConfigOption("compact", true);
    expect(harness.acp.store.getState().modes?.currentModeId).toBe("plan");
    expect(
      harness.acp.store.getState().configOptions.find((option) => option.id === "model")
        ?.currentValue,
    ).toBe("opus");
    expect(
      harness.acp.store.getState().configOptions.find((option) => option.id === "compact")
        ?.currentValue,
    ).toBe(true);

    harness.drop();
    await waitFor(() => {
      expect(harness.acp.store.getState().status).toBe("closed");
    });

    await harness.acp.connect();
    expect(harness.loaded).toEqual([{ sessionId, cwd: "/repo/app" }]);
    await harness.acp.deleteSession(sessionId);
    expect(harness.acp.store.getState().activeSessionId).toBeUndefined();
    harness.acp.disconnect();
  });

  test("keeps the connection ready when restoring the previous session fails on reconnect", async () => {
    const harness = createHarness();
    await harness.acp.connect();
    await harness.acp.createSession("/repo/app");

    harness.drop();
    await waitFor(() => {
      expect(harness.acp.store.getState().status).toBe("closed");
    });

    harness.setFailLoad(true);
    await harness.acp.connect();
    expect(harness.acp.store.getState().status).toBe("ready");
    expect(harness.acp.store.getState().activeSessionId).toBeUndefined();
    harness.acp.disconnect();
  });
});
