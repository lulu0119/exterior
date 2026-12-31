import type { Device } from "@exterioragentprotocol/sdk/client";
import { Button } from "@exterior/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@exterior/ui/collapsible";
import { CopyButton } from "@exterior/ui/copy-button";
import { Input } from "@exterior/ui/input";
import { Label } from "@exterior/ui/label";
import { cn } from "cn";
import {
  ArrowRightIcon,
  ArrowUpRightIcon,
  CheckIcon,
  ChevronRightIcon,
  LaptopIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  extensionRedirectUri,
  registerExtensionWithRelay,
} from "@/auth/extension-auth";
import { normalizeRelayUrl, type ExtensionSettings } from "@/settings/storage";

function relayHostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function pairOf(deviceId: string, agentName: string): string {
  return JSON.stringify([deviceId, agentName]);
}

export function ConnectView({
  settings,
  authPhase,
  authBusy,
  authError,
  devices,
  devicesPhase,
  devicesError,
  connectBusy,
  connectError,
  onSaveRelay,
  onSignIn,
  onSignOut,
  onRefreshDevices,
  onConnectAgent,
}: {
  settings: ExtensionSettings;
  authPhase: "checking" | "signed-out" | "signed-in";
  authBusy: boolean;
  authError: string;
  devices: readonly Device[];
  devicesPhase: "idle" | "loading" | "ready" | "error";
  devicesError: string;
  connectBusy: boolean;
  connectError: string;
  onSaveRelay: (relayUrl: string, clientId: string) => Promise<void>;
  onSignIn: () => Promise<void>;
  onSignOut: () => Promise<void>;
  onRefreshDevices: () => void;
  onConnectAgent: (device: Device, agentName: string) => Promise<void>;
}) {
  const [editingRelay, setEditingRelay] = useState(false);
  const [relayDraft, setRelayDraft] = useState(settings.relayUrl);
  const [clientIdDraft, setClientIdDraft] = useState(settings.clientId);
  const [relayError, setRelayError] = useState("");
  const [registering, setRegistering] = useState(false);
  const registerAbort = useRef<AbortController | null>(null);

  const [selection, setSelection] = useState("");

  const hasClientId = settings.clientId.trim().length > 0;
  const signedIn = authPhase === "signed-in";
  const hasAgents = devices.some((device) => device.agents.length > 0);
  const redirectUri = extensionRedirectUri();

  useEffect(() => {
    setRelayDraft(settings.relayUrl);
    setClientIdDraft(settings.clientId);
  }, [settings.relayUrl, settings.clientId]);

  useEffect(() => {
    if (devices.length === 0) return;
    setSelection((current) => {
      if (
        current &&
        devices.some((device) =>
          device.agents.some((agent) => pairOf(device.id, agent.name) === current),
        )
      ) {
        return current;
      }
      if (settings.lastDeviceId && settings.lastAgentName) {
        const remembered = pairOf(settings.lastDeviceId, settings.lastAgentName);
        if (
          devices.some((device) =>
            device.agents.some((agent) => pairOf(device.id, agent.name) === remembered),
          )
        ) {
          return remembered;
        }
      }
      const first = devices.find((device) => device.agents.length > 0);
      return first ? pairOf(first.id, first.agents[0]!.name) : "";
    });
  }, [devices, settings.lastDeviceId, settings.lastAgentName]);

  useEffect(() => () => registerAbort.current?.abort(), []);

  async function saveRelayDraft() {
    setRelayError("");
    try {
      const normalized = normalizeRelayUrl(relayDraft);
      const relayChanged = normalized !== settings.relayUrl;
      const nextClientId =
        relayChanged && clientIdDraft.trim() === settings.clientId.trim()
          ? ""
          : clientIdDraft.trim();
      await onSaveRelay(normalized, nextClientId);
      setRelayDraft(normalized);
      setClientIdDraft(nextClientId);
      setEditingRelay(false);
    } catch (error) {
      setRelayError(error instanceof Error ? error.message : "Enter a valid http:// or https:// URL.");
    }
  }

  async function startRegistration() {
    setRelayError("");
    let normalized: string;
    try {
      normalized = normalizeRelayUrl(relayDraft);
    } catch (error) {
      setRelayError(error instanceof Error ? error.message : "Enter a valid relay URL first.");
      return;
    }

    const controller = new AbortController();
    registerAbort.current = controller;
    setRegistering(true);
    try {
      const registered = await registerExtensionWithRelay(normalized, { signal: controller.signal });
      setRelayDraft(registered.relayUrl);
      setClientIdDraft(registered.clientId);
      await onSaveRelay(registered.relayUrl, registered.clientId);
      setEditingRelay(false);
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) {
        setRelayError(error instanceof Error ? error.message : "Could not register with relay.");
      }
    } finally {
      registerAbort.current = null;
      setRegistering(false);
    }
  }

  async function handleConnect() {
    const chosen = devices
      .flatMap((device) => device.agents.map((agent) => ({ device, agent })))
      .find(({ device, agent }) => pairOf(device.id, agent.name) === selection);
    if (!chosen) return;
    await onConnectAgent(chosen.device, chosen.agent.name);
  }

  const activeStep = !hasClientId ? 0 : 1;
  const steps = [
    { label: "Register", done: hasClientId },
    { label: "Sign in", done: signedIn },
    { label: "Pick agent", done: false },
  ];

  return (
    <main className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-4">
      <div className="flex flex-col gap-1">
        <h1 className="text-lg font-semibold tracking-tight">
          {signedIn ? "Choose your agent" : "Connect to Exterior"}
        </h1>
        <p className="text-xs leading-5 text-muted-foreground">
          {signedIn
            ? "Pick a local coding agent to inspect and work alongside the active browser tab."
            : "Pair this browser panel with a local coding agent on your computer."}
        </p>
      </div>

      {!signedIn && (
        <ol aria-label="Setup steps" className="flex items-center gap-2 text-xs">
          {steps.map((step, index) => (
            <li key={step.label} className="flex items-center gap-1.5">
              <span
                className={cn(
                  "flex size-5 shrink-0 items-center justify-center rounded-full border text-[11px] font-medium",
                  step.done
                    ? "border-foreground bg-foreground text-background"
                    : index === activeStep
                      ? "border-foreground text-foreground"
                      : "border-border text-muted-foreground",
                )}
              >
                {step.done ? <CheckIcon className="size-3" /> : index + 1}
              </span>
              <span
                className={cn(
                  index === activeStep ? "font-medium text-foreground" : "text-muted-foreground",
                )}
              >
                {step.label}
              </span>
              {index < steps.length - 1 && (
                <span aria-hidden className="text-border">
                  /
                </span>
              )}
            </li>
          ))}
        </ol>
      )}

      {editingRelay ? (
        <section className="flex flex-col gap-3 rounded-xl border p-3.5">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="connect-relay-url" className="text-xs">
              Relay URL
            </Label>
            <Input
              id="connect-relay-url"
              value={relayDraft}
              onChange={(event) => setRelayDraft(event.target.value)}
              placeholder="https://relay.example.com"
              className="h-8 font-mono text-xs"
            />
          </div>

          <Collapsible>
            <CollapsibleTrigger className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
              <ChevronRightIcon className="size-3.5 transition-transform in-data-open:rotate-90" />
              Advanced OAuth (manual Client ID)
            </CollapsibleTrigger>
            <CollapsibleContent className="mt-2.5 flex flex-col gap-2.5">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="connect-client-id" className="text-xs">
                  Client ID or Metadata Document URL
                </Label>
                <Input
                  id="connect-client-id"
                  value={clientIdDraft}
                  onChange={(event) => setClientIdDraft(event.target.value)}
                  placeholder="Optional — filled automatically by registration"
                  className="h-8 font-mono text-xs"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <span className="text-xs text-muted-foreground">Redirect URI</span>
                <div className="flex items-center gap-2 rounded-lg border bg-muted/40 px-2.5 py-1.5">
                  <code className="min-w-0 flex-1 truncate font-mono text-[11px]">{redirectUri}</code>
                  <CopyButton text={redirectUri} label="Copy redirect URI" iconOnly />
                </div>
              </div>
            </CollapsibleContent>
          </Collapsible>

          {relayError && (
            <p role="alert" className="text-xs text-destructive">
              {relayError}
            </p>
          )}

          <div className="flex justify-end gap-2">
            <Button size="sm" variant="secondary" onClick={() => setEditingRelay(false)}>
              Cancel
            </Button>
            <Button size="sm" onClick={() => void saveRelayDraft()}>
              Save relay
            </Button>
          </div>
        </section>
      ) : (
        <div className="flex items-center justify-between gap-2 rounded-lg border bg-muted/30 px-3 py-2 text-xs">
          <div className="flex min-w-0 items-center gap-2">
            <span className="text-muted-foreground">Relay</span>
            <span className="truncate font-mono text-foreground">{relayHostOf(settings.relayUrl)}</span>
          </div>
          <Button variant="ghost" size="xs" onClick={() => setEditingRelay(true)}>
            Change
          </Button>
        </div>
      )}

      {!hasClientId && (
        <section className="flex flex-col gap-3.5 rounded-xl border p-4">
          <div className="flex flex-col gap-1">
            <h2 className="text-sm font-medium">Register this browser extension</h2>
            <p className="text-xs leading-5 text-muted-foreground">
              Opens your relay in a new tab so you can approve this extension once. No manual client ID needed.
            </p>
          </div>

          {registering ? (
            <div className="flex flex-col gap-3">
              <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
                <LoaderCircleIcon className="size-4 animate-spin" />
                Waiting for approval in the tab that opened…
              </p>
              <Button size="sm" variant="secondary" onClick={() => registerAbort.current?.abort()}>
                Cancel
              </Button>
            </div>
          ) : (
            <Button className="w-full" onClick={() => void startRegistration()}>
              Register on {relayHostOf(settings.relayUrl)}
              <ArrowRightIcon />
            </Button>
          )}

          {relayError && !editingRelay && (
            <p role="alert" className="text-xs text-destructive">
              {relayError}
            </p>
          )}
        </section>
      )}

      {hasClientId && authPhase === "checking" && (
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <LoaderCircleIcon className="size-4 animate-spin" />
          Checking your sign-in…
        </p>
      )}

      {hasClientId && authPhase === "signed-out" && (
        <section className="flex flex-col gap-3.5 rounded-xl border p-4">
          <div className="flex flex-col gap-1">
            <h2 className="text-sm font-medium">Sign in with Exterior</h2>
            <p className="text-xs leading-5 text-muted-foreground">
              Authorize this extension to list your online devices and open local agents.
            </p>
          </div>

          {authError && (
            <div
              role="alert"
              className="rounded-lg border border-destructive/20 bg-destructive/5 p-3 text-xs text-destructive"
            >
              {authError}
            </div>
          )}

          <Button className="w-full" disabled={authBusy} onClick={() => void onSignIn()}>
            {authBusy ? (
              <>
                <LoaderCircleIcon className="animate-spin" />
                Waiting for sign-in…
              </>
            ) : (
              <>
                Sign in with Exterior
                <ArrowRightIcon />
              </>
            )}
          </Button>
        </section>
      )}

      {signedIn && (
        <section className="flex flex-col gap-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">
              {devicesPhase === "ready" && hasAgents
                ? `${devices.reduce((count, device) => count + device.agents.length, 0)} agents · ${devices.length} device${devices.length === 1 ? "" : "s"} online`
                : "Online devices"}
            </span>
            <Button
              variant="outline"
              size="xs"
              disabled={devicesPhase === "loading" || connectBusy}
              onClick={onRefreshDevices}
            >
              <RefreshCwIcon className={devicesPhase === "loading" ? "size-3 animate-spin" : "size-3"} />
              Refresh
            </Button>
          </div>

          {devicesPhase === "loading" && devices.length === 0 && (
            <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
              <LoaderCircleIcon className="size-4 animate-spin" />
              Looking for your devices…
            </p>
          )}

          {devicesPhase === "error" && (
            <div
              role="alert"
              className="flex flex-col gap-3 rounded-xl border border-destructive/20 bg-destructive/5 p-4 text-xs"
            >
              <p className="text-destructive">{devicesError}</p>
              {devices.length > 0 && (
                <p className="text-muted-foreground">Showing the last loaded devices.</p>
              )}
              <div className="flex gap-2">
                <Button size="xs" variant="outline" onClick={onRefreshDevices}>
                  Try again
                </Button>
              </div>
            </div>
          )}

          {devices.length > 0 && (
            <div role="radiogroup" aria-label="Choose an agent" className="flex flex-col gap-4">
              {devices.map((device) => (
                <div key={device.id} className="flex flex-col gap-2">
                  <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
                    <LaptopIcon className="size-3.5 shrink-0" />
                    <span className="truncate">{device.hostname}</span>
                  </div>
                  {device.agents.length === 0 ? (
                    <p className="rounded-lg border border-dashed p-3 text-xs text-muted-foreground">
                      No agents configured on this device. Add one in the Exterior desktop app, then refresh.
                    </p>
                  ) : (
                    device.agents.map((agent) => {
                      const value = pairOf(device.id, agent.name);
                      const selected = selection === value;
                      return (
                        <button
                          key={value}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          disabled={connectBusy}
                          onClick={() => setSelection(value)}
                          className={cn(
                            "flex w-full cursor-pointer items-center justify-between gap-3 rounded-xl border px-3 py-2.5 text-left transition-colors hover:bg-muted/50 disabled:cursor-not-allowed disabled:opacity-50",
                            selected && "border-foreground/60 bg-muted/40",
                          )}
                        >
                          <div className="flex min-w-0 flex-col">
                            <span className="truncate text-sm font-medium">{agent.name}</span>
                            <span className="truncate text-xs text-muted-foreground">
                              {agent.agentType} · {device.workingDirectory}
                            </span>
                          </div>
                          <span
                            className={cn(
                              "flex size-5 shrink-0 items-center justify-center rounded-full border transition-colors",
                              selected
                                ? "border-foreground bg-foreground text-background"
                                : "border-border",
                            )}
                          >
                            {selected && <CheckIcon className="size-3" />}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              ))}
            </div>
          )}

          {devicesPhase === "ready" && !hasAgents && (
            <div className="flex flex-col gap-2 rounded-xl border border-dashed p-4">
              <h2 className="text-sm font-medium">
                {devices.length === 0 ? "No devices online yet" : "Add an agent on your computer"}
              </h2>
              <p className="text-xs leading-5 text-muted-foreground">
                {devices.length === 0
                  ? "Open the Exterior desktop app or run `exterior daemon` on your computer, then click Refresh."
                  : "Open the Exterior desktop app, add an ACP agent under Agents, then click Refresh."}
              </p>
            </div>
          )}

          {hasAgents && (
            <div className="flex flex-col gap-3">
              {connectError && (
                <p role="alert" className="text-xs text-destructive">
                  {connectError}
                </p>
              )}

              <Button
                className="w-full"
                disabled={connectBusy || !selection}
                onClick={() => void handleConnect()}
              >
                {connectBusy ? (
                  <>
                    <LoaderCircleIcon className="animate-spin" />
                    Connecting…
                  </>
                ) : (
                  <>
                    Connect agent
                    <ArrowRightIcon />
                  </>
                )}
              </Button>
            </div>
          )}

          <div className="flex items-center justify-between gap-2 border-t pt-4 text-xs text-muted-foreground">
            <a
              href={settings.relayUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 hover:text-foreground"
            >
              Manage devices &amp; agents
              <ArrowUpRightIcon className="size-3" />
            </a>
            <Button variant="ghost" size="xs" disabled={connectBusy} onClick={() => void onSignOut()}>
              Sign out
            </Button>
          </div>
        </section>
      )}
    </main>
  );
}
