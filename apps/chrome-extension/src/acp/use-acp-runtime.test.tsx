import {
  agent,
  PROTOCOL_VERSION,
  type AnyMessage,
  type Stream,
} from "@agentclientprotocol/sdk";
import { AssistantRuntimeProvider } from "@assistant-ui/react";
import { TooltipProvider } from "@exterior/ui/tooltip";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { Thread } from "@/components/assistant-ui/elements/thread.aui";
import {
  appendMessageToBlocks,
  createAcpAttachmentAdapter,
  createAcpClient,
  useAcpRuntime,
  type AcpClient,
} from "./use-acp-runtime";

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
});

afterEach(() => {
  cleanup();
});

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

function ThreadHarness({ acp }: { acp: AcpClient }) {
  const runtime = useAcpRuntime(acp);
  return (
    <TooltipProvider>
      <AssistantRuntimeProvider runtime={runtime}>
        <Thread />
      </AssistantRuntimeProvider>
    </TooltipProvider>
  );
}

describe("ACP runtime history replay and tool/reasoning rendering", () => {
  it("merges multi-step assistant thinking and tool calls across messageIds into one turn and expands cleanly", async () => {
    const pair = createStreamPair();
    const server = agent({ name: "mock-antigravity" })
      .onRequest("initialize", () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: true },
          sessionCapabilities: { list: {} },
        },
      }))
      .onRequest("session/list", () => ({
        sessions: [{ sessionId: "s-1", cwd: "/repo", title: "Ticket audit" }],
      }))
      .onRequest("session/load", async ({ params, client: agentClient }) => {
        await agentClient.notify("session/update", {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "user_message_chunk",
            messageId: "u-1",
            content: { type: "text", text: "Check ticket #1" },
          },
        });
        await agentClient.notify("session/update", {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_thought_chunk",
            messageId: "a-thought-1",
            content: { type: "text", text: "First inspect the current page and balance." },
          },
        });
        await agentClient.notify("session/update", {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-1",
            title: "browser_snapshot",
            status: "in_progress",
            rawInput: {},
          },
        });
        await agentClient.notify("session/update", {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-1",
            status: "completed",
            rawOutput: "Ticket #1 snapshot",
          },
        });
        await agentClient.notify("session/update", {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "a-sep-1",
            content: { type: "text", text: "\n" },
          },
        });
        await agentClient.notify("session/update", {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-2",
            title: "browser_http_request",
            status: "completed",
            rawInput: { method: "GET", path: "affiliate/partners/50003" },
            rawOutput: { balance: "468.52" },
          },
        });
        await agentClient.notify("session/update", {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_thought_chunk",
            messageId: "a-thought-2",
            content: { type: "text", text: "Balance discrepancy matches refund clawbacks." },
          },
        });
        await agentClient.notify("session/update", {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "a-final",
            content: { type: "text", text: "Investigation complete." },
          },
        });
        return {};
      })
      .connect(pair.agentStream);

    const acp = createAcpClient({
      defaultCwd: "/repo",
      openStream: async () => pair.clientStream,
    });

    await acp.connect();
    await acp.selectSession("s-1");

    const messages = acp.store.getState().messages;
    expect(messages).toHaveLength(2);
    expect(messages[0]!.role).toBe("user");
    expect(messages[1]!.role).toBe("assistant");
    expect(messages[1]!.content.map((part) => part.type)).toEqual([
      "reasoning",
      "tool-call",
      "tool-call",
      "reasoning",
      "text",
    ]);

    render(<ThreadHarness acp={acp} />);

    expect(screen.getByText("Investigation complete.")).toBeTruthy();
    const toolGroupButton = screen.getByRole("button", { name: /2 tool calls/i });
    await act(async () => {
      fireEvent.click(toolGroupButton);
    });
    await waitFor(() => {
      expect(screen.getByText("browser_snapshot")).toBeTruthy();
      expect(screen.getByText("browser_http_request")).toBeTruthy();
    });

    const reasoningButtons = screen.getAllByRole("button", { name: /Reasoning/i });
    expect(reasoningButtons.length).toBeGreaterThanOrEqual(1);
    await act(async () => {
      fireEvent.click(reasoningButtons[0]!);
    });
    await waitFor(() => {
      expect(screen.getByText(/First inspect the current page and balance\./)).toBeTruthy();
    });

    acp.disconnect();
    server.close();
  });

  it("renders a single tool call directly with its name and preserves tool content when rawOutput is empty", async () => {
    const pair = createStreamPair();
    const server = agent({ name: "mock-single-tool-agent" })
      .onRequest("initialize", () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { list: {} },
        },
      }))
      .onRequest("session/list", () => ({
        sessions: [{ sessionId: "s-2", cwd: "/repo", title: "Network replay" }],
      }))
      .onRequest("session/load", async ({ params, client: agentClient }) => {
        await agentClient.notify("session/update", {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "user_message_chunk",
            messageId: "u-2",
            content: { type: "text", text: "Inspect logs" },
          },
        });
        await agentClient.notify("session/update", {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_thought_chunk",
            messageId: "t-2",
            content: { type: "text", text: "Check browser network log first." },
          },
        });
        await agentClient.notify("session/update", {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-only",
            title: "browser_network_log",
            status: "in_progress",
            rawInput: { limit: 20 },
          },
        });
        await agentClient.notify("session/update", {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-only",
            title: "",
            status: "completed",
            rawOutput: "",
            content: [
              {
                type: "content",
                content: { type: "text", text: "GET /api/tickets 200 OK" },
              },
            ],
          },
        });
        await agentClient.notify("session/update", {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "a-2",
            content: { type: "text", text: "All requests succeeded." },
          },
        });
        return {};
      })
      .connect(pair.agentStream);

    const acp = createAcpClient({
      defaultCwd: "/repo",
      openStream: async () => pair.clientStream,
    });

    await acp.connect();
    await acp.selectSession("s-2");

    render(<ThreadHarness acp={acp} />);

    expect(screen.queryByRole("button", { name: /1 tool call/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Refresh/i })).toBeNull();
    expect(screen.getByRole("button", { name: /Add Attachment/i })).toBeTruthy();
    const directToolTrigger = screen.getByRole("button", { name: /browser_network_log/i });
    await act(async () => {
      fireEvent.click(directToolTrigger);
    });
    await waitFor(() => {
      expect(screen.getByText(/GET \/api\/tickets 200 OK/)).toBeTruthy();
    });

    acp.disconnect();
    server.close();
  });

  it("converts image, text, and binary attachments into ACP ContentBlocks", async () => {
    const adapter = createAcpAttachmentAdapter();

    const imageFile = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", {
      type: "image/png",
    });
    const pendingImage = await adapter.add({ file: imageFile });
    expect(pendingImage.type).toBe("image");
    const sentImage = await adapter.send(pendingImage);

    const logFile = new File(["error: timeout on line 42"], "app.log", {
      type: "text/plain",
    });
    const pendingLog = await adapter.add({ file: logFile });
    expect(pendingLog.type).toBe("document");
    const sentLog = await adapter.send(pendingLog);

    const pdfFile = new File([new Uint8Array([37, 80, 68, 70])], "invoice.pdf", {
      type: "application/pdf",
    });
    const pendingPdf = await adapter.add({ file: pdfFile });
    expect(pendingPdf.type).toBe("file");
    const sentPdf = await adapter.send(pendingPdf);

    const blocks = appendMessageToBlocks({
      role: "user",
      content: [{ type: "text", text: "Please inspect these files." }],
      attachments: [sentImage, sentLog, sentPdf],
      metadata: { custom: {} },
      createdAt: new Date(),
      runConfig: undefined,
      sourceId: null,
      parentId: null,
      startRun: true,
    });

    expect(blocks[0]).toEqual({ type: "text", text: "Please inspect these files." });
    expect(blocks[1]).toMatchObject({ type: "image", mimeType: "image/png" });
    expect(blocks[2]).toEqual({
      type: "text",
      text: '<attachment name="app.log">\nerror: timeout on line 42\n</attachment>',
    });
    expect(blocks[3]).toMatchObject({
      type: "resource",
      resource: {
        uri: "attachment://invoice.pdf",
        mimeType: "application/pdf",
      },
    });
  });
});
