import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export type Load<T> =
  | { kind: "loading" }
  | { kind: "ready"; value: T }
  | { kind: "error"; message: string };

export type UnavailableAgent = {
  name: string;
  agentType: string;
  reason: string;
};

export type DaemonState = {
  relayUrl: string;
  account?: string;
  status: "connecting" | "connected" | "waiting" | "stopped";
  since: number;
  agents: string[];
  unavailableAgents?: UnavailableAgent[];
  message?: string;
};

export type RelayView = {
  relayUrl: string;
  account?: string;
  phase: "running" | "restarting" | "signInRequired" | "elsewhere" | "stopped";
  state: DaemonState | null;
  error: string | null;
  retryAt: number | null;
};

export type ConfigWarning = {
  index?: number;
  message: string;
};

export type AgentConfig = {
  name: string;
  agentType: string;
  envNames: string[];
  command?: string[];
};

export type AgentsSnapshot = {
  agents: AgentConfig[];
  warnings: ConfigWarning[];
};

export type AgentType = {
  id: string;
  name: string;
  description?: string;
  icon?: string;
  ready: boolean;
  reason?: string;
};

export type AgentCheckResult = {
  name: string;
  ok: boolean;
  protocolVersion?: unknown;
  agentName?: string;
  agentVersion?: string;
  executable?: string;
  elapsedMs: number;
  error?: string;
};

export type WorkingDirectory = {
  workingDirectory: string;
  source: "chosen" | "default";
};

export type SignInEvent =
  | {
      event: "code";
      relayUrl: string;
      account?: string;
      verificationUri: string;
      userCode: string;
      expiresAt: number;
    }
  | { event: "signed-in"; relayUrl: string; account?: string }
  | { event: "failed"; relayUrl: string; account?: string; message: string }
  | { event: "ended"; message: string };

export type AddAgentPayload = {
  agentType?: string;
  command?: string[];
  name?: string;
  env: [string, string][];
};

export const api = {
  relays: () => invoke<RelayView[]>("relays"),
  deviceName: () => invoke<string>("device_name"),
  agents: async (): Promise<AgentsSnapshot> => {
    const response = await invoke<{ agents: AgentConfig[]; warnings?: ConfigWarning[] }>("agents");
    return { agents: response.agents, warnings: response.warnings ?? [] };
  },
  agentTypes: async () => (await invoke<{ types: AgentType[] }>("agent_types")).types,
  workingDirectory: () => invoke<WorkingDirectory>("working_directory"),
  setWorkingDirectory: (directory: string) => invoke<void>("set_working_directory", { directory }),
  resetWorkingDirectory: () => invoke<void>("reset_working_directory"),
  addAgent: (agent: AddAgentPayload) => invoke<void>("add_agent", { agent }),
  removeAgent: (name: string) => invoke<void>("remove_agent", { name }),
  checkAgent: (name: string) => invoke<AgentCheckResult>("check_agent", { name }),
  signIn: (relay: string, account?: string) =>
    invoke<void>("sign_in", account ? { relay, account } : { relay }),
  cancelSignIn: () => invoke<void>("cancel_sign_in"),
  signOut: (relay: string, account?: string) =>
    invoke<void>("sign_out", account ? { relay, account } : { relay }),
  startDaemon: (relay: string, account?: string) =>
    invoke<void>("start_daemon", account ? { relay, account } : { relay }),
  openUrl: (url: string) => invoke<void>("open_url", { url }),
  dragWindow: () => invoke<void>("drag_window"),
  onRelays: (handler: (views: RelayView[]) => void): Promise<UnlistenFn> =>
    listen<RelayView[]>("relays-changed", (event) => handler(event.payload)),
  onSignIn: (handler: (event: SignInEvent) => void): Promise<UnlistenFn> =>
    listen<SignInEvent>("sign-in", (event) => handler(event.payload)),
  onConfigChanged: (handler: () => void): Promise<UnlistenFn> =>
    listen<void>("config-changed", () => handler()),
  onAppError: (handler: (message: string) => void): Promise<UnlistenFn> =>
    listen<string>("app-error", (event) => handler(event.payload)),
};

export function errorText(error: unknown): string {
  if (typeof error === "string" && error.trim()) return error.trim();
  if (error instanceof Error) return error.message;
  return "Something went wrong.";
}
