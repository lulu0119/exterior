import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  api,
  errorText,
  type AddAgentPayload,
  type AgentCheckResult,
  type AgentsSnapshot,
  type AgentType,
  type Load,
  type RelayView,
  type SignInEvent,
  type WorkingDirectory,
} from "./api";

export type SignInStage =
  | { stage: "closed" }
  | { stage: "form"; relay: string; error?: string }
  | { stage: "starting"; relay: string }
  | { stage: "waiting"; relay: string; code: string; url: string; expiresAt: number };

export type AgentCheckState =
  | { status: "checking" }
  | { status: "done"; result: AgentCheckResult };

function loadInto<T>(promise: Promise<T>, set: (next: Load<T>) => void) {
  void promise.then(
    (value) => set({ kind: "ready", value }),
    (error: unknown) => set({ kind: "error", message: errorText(error) }),
  );
}

function reduceSignIn(current: SignInStage, event: SignInEvent): SignInStage {
  if (current.stage === "closed") return current;
  if (event.event === "code") {
    return { stage: "waiting", relay: event.relayUrl, code: event.userCode, url: event.verificationUri, expiresAt: event.expiresAt };
  }
  if (event.event === "signed-in") return { stage: "closed" };
  return { stage: "form", relay: current.relay, error: event.message || "Sign-in stopped." };
}

function useDesktopStoreValue() {
  const [deviceName, setDeviceName] = useState("");
  const [relays, setRelays] = useState<Load<RelayView[]>>({ kind: "loading" });
  const [agents, setAgents] = useState<Load<AgentsSnapshot>>({ kind: "loading" });
  const [agentTypes, setAgentTypes] = useState<Load<AgentType[]>>({ kind: "loading" });
  const [workingDirectory, setWorkingDirectoryState] = useState<Load<WorkingDirectory>>({ kind: "loading" });
  const [checks, setChecks] = useState<Record<string, AgentCheckState>>({});
  const [signIn, setSignIn] = useState<SignInStage>({ stage: "closed" });
  const [appError, setAppError] = useState<string | null>(null);

  const loadConfig = useCallback(() => {
    loadInto(api.agents(), setAgents);
    loadInto(api.workingDirectory(), setWorkingDirectoryState);
  }, []);

  useEffect(() => {
    void api.deviceName().then(setDeviceName, () => undefined);
    loadInto(api.relays(), setRelays);
    loadInto(api.agentTypes(), setAgentTypes);
    loadConfig();
    const stops = [
      api.onRelays((value) => setRelays({ kind: "ready", value })),
      api.onConfigChanged(loadConfig),
      api.onAppError(setAppError),
      api.onSignIn((event) => setSignIn((cur) => reduceSignIn(cur, event))),
    ];
    window.addEventListener("focus", loadConfig);
    return () => {
      window.removeEventListener("focus", loadConfig);
      for (const stop of stops) void stop.then((unlisten) => unlisten());
    };
  }, [loadConfig]);

  const typeById = useMemo(
    () => new Map(agentTypes.kind === "ready" ? agentTypes.value.map((t) => [t.id, t]) : []),
    [agentTypes],
  );
  const agentIcons = useMemo(
    () => new Map(agents.kind === "ready" ? agents.value.agents.map((a) => [a.name, a.command ? undefined : typeById.get(a.agentType)?.icon]) : []),
    [agents, typeById],
  );
  const mutateConfig = async (action: Promise<void>) => {
    await action;
    loadConfig();
  };

  return {
    deviceName, relays, agents, agentTypes, workingDirectory, typeById, agentIcons, checks, signIn, appError,
    dismissAppError: () => setAppError(null),
    openSignInForm: () => setSignIn({ stage: "form", relay: "" }),
    updateSignInRelay: (relay: string) => setSignIn({ stage: "form", relay }),
    startSignIn: async (relay: string, account?: string) => {
      setSignIn({ stage: "starting", relay });
      try { await api.signIn(relay, account); } catch (e) { setSignIn({ stage: "form", relay, error: errorText(e) }); }
    },
    cancelSignIn: () => { void api.cancelSignIn(); setSignIn({ stage: "closed" }); },
    signOut: api.signOut,
    startDaemon: api.startDaemon,
    addAgent: (payload: AddAgentPayload) => mutateConfig(api.addAgent(payload)),
    removeAgent: async (name: string) => {
      await api.removeAgent(name);
      setChecks(({ [name]: _, ...rest }) => rest);
      loadConfig();
    },
    checkAgent: async (name: string) => {
      setChecks((cur) => ({ ...cur, [name]: { status: "checking" } }));
      const result = await api.checkAgent(name).catch(
        (e: unknown): AgentCheckResult => ({ name, ok: false, elapsedMs: 0, error: errorText(e) }),
      );
      setChecks((cur) => ({ ...cur, [name]: { status: "done", result } }));
      return result;
    },
    setWorkingDirectory: (directory: string) => mutateConfig(api.setWorkingDirectory(directory)),
    resetWorkingDirectory: () => mutateConfig(api.resetWorkingDirectory()),
  };
}

export type DesktopState = ReturnType<typeof useDesktopStoreValue>;

const DesktopStateContext = createContext<DesktopState | null>(null);

export function DesktopProvider({ children }: { children: ReactNode }) {
  return <DesktopStateContext.Provider value={useDesktopStoreValue()}>{children}</DesktopStateContext.Provider>;
}

export function useDesktopState(): DesktopState {
  const context = useContext(DesktopStateContext);
  if (!context) throw new Error("useDesktopState must be used inside DesktopProvider.");
  return context;
}
