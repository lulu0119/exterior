import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { App } from "./app";

type EventHandler = (event: { payload: unknown }) => void;

const listeners = new Map<string, EventHandler[]>();
const invokeMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (eventName: string, handler: EventHandler) => {
    listeners.set(eventName, [...(listeners.get(eventName) ?? []), handler]);
    return () => {
      listeners.set(eventName, (listeners.get(eventName) ?? []).filter((fn) => fn !== handler));
    };
  }),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

const defaultResponses: Record<string, unknown> = {
  device_name: "studio-box",
  relays: [
    {
      relayUrl: "https://relay.example.com",
      account: "default",
      phase: "running",
      state: { relayUrl: "https://relay.example.com", account: "default", status: "connected", since: 1000, agents: ["claude"] },
      error: null,
      retryAt: null,
    },
  ],
  agents: {
    agents: [{ name: "claude", agentType: "claude-acp", envNames: ["ANTHROPIC_API_KEY"] }],
    warnings: [{ index: 1, message: 'agents[1] has unknown agent type "Bad".' }],
  },
  agent_types: {
    types: [{ id: "claude-acp", name: "Claude Agent", icon: "https://cdn.agentclientprotocol.com/registry/v1/latest/claude-acp.svg", ready: true }],
  },
  working_directory: { workingDirectory: "/workspace", source: "default" },
  check_agent: { name: "claude", ok: true, protocolVersion: 1, agentName: "claude-acp", agentVersion: "0.9.0", elapsedMs: 42 },
};

beforeEach(() => {
  listeners.clear();
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (command: string) => defaultResponses[command]);
});

afterEach(cleanup);

describe("DesktopProvider", () => {
  test("hydrates each Tauri command once on mount", async () => {
    render(<App />);
    await waitFor(() => expect(screen.getByText("studio-box")).toBeTruthy());
    await waitFor(() => expect(screen.getByText("relay.example.com")).toBeTruthy());

    const calls = invokeMock.mock.calls.map(([cmd]) => cmd);
    for (const cmd of ["device_name", "relays", "agents", "agent_types", "working_directory"]) {
      expect(calls.filter((c) => c === cmd)).toHaveLength(1);
    }
  });

  test("renders and dismisses app-error events", async () => {
    render(<App />);
    await waitFor(() => expect(listeners.has("app-error")).toBe(true));

    act(() => {
      for (const handler of listeners.get("app-error") ?? []) handler({ payload: "Failed to read sign-ins." });
    });

    expect((await screen.findByRole("alert")).textContent).toContain("Failed to read sign-ins.");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss error" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test("displays config warnings and ACP initialize check results", async () => {
    render(<App />);
    await waitFor(() => expect(screen.getByText("studio-box")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Agents" }));
    expect(screen.getByText('agents[1] has unknown agent type "Bad".')).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    await waitFor(() => expect(screen.getByText("ACP ready (claude-acp 0.9.0) · 42ms")).toBeTruthy());
    expect(invokeMock).toHaveBeenCalledWith("check_agent", { name: "claude" });
  });
});
