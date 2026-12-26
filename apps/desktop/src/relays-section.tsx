import { AgentIcon } from "@exterior/ui/agent-icon";
import { Badge } from "@exterior/ui/badge";
import { Button } from "@exterior/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@exterior/ui/dialog";
import { Input } from "@exterior/ui/input";
import { cn } from "cn";
import { useEffect, useState } from "react";
import { api, errorText, type RelayView } from "./api";
import { useDesktopState, type SignInStage } from "./desktop-store";
import { InsetGroup, InsetRow, SectionIntro } from "./inset-group";
import { relayHost, relayStatus, type Tone } from "./relay-status";

export function RelaysSection() {
  const {
    relays: load,
    agentIcons,
    signIn,
    openSignInForm,
    updateSignInRelay,
    startSignIn,
    cancelSignIn,
    signOut,
    startDaemon,
  } = useDesktopState();
  const now = useClock(load.kind === "ready" && load.value.some((relay) => relay.phase === "restarting"));

  const relays = load.kind === "ready" ? load.value : [];
  return (
    <section aria-labelledby="section-title" className="flex flex-col gap-4">
      <SectionIntro title="Relays">Web apps reach this device's agents through the relays it is signed in to.</SectionIntro>
      {relays.length > 0 && signIn.stage === "closed" ? (
        <div className="flex justify-end">
          <Button onClick={openSignInForm}>Sign in to a relay</Button>
        </div>
      ) : null}
      {signIn.stage !== "closed" ? (
        <SignInPanel
          signIn={signIn}
          onStart={(relay) => void startSignIn(relay)}
          onCancel={cancelSignIn}
          onChange={updateSignInRelay}
        />
      ) : null}
      {load.kind === "loading" ? <p className="py-6 text-sm text-muted-foreground">Checking sign-ins…</p> : null}
      {load.kind === "error" ? (
        <p className="text-sm text-danger-600 dark:text-danger-400">Could not read this device's sign-ins: {load.message}</p>
      ) : null}
      {load.kind === "ready" && relays.length === 0 && signIn.stage === "closed" ? (
        <InsetGroup>
          <InsetRow
            title="This device is not signed in"
            detail="Sign in to a relay with your Exterior account, and web apps you allow can open this device's agents."
          >
            <Button onClick={openSignInForm}>Sign in to a relay</Button>
          </InsetRow>
        </InsetGroup>
      ) : null}
      {relays.length > 0 ? (
        <InsetGroup>
          {relays.map((relay) => (
            <RelayRow
              key={`${relay.relayUrl}::${relay.account ?? "default"}`}
              relay={relay}
              now={now}
              icons={agentIcons}
              onSignIn={() => void startSignIn(relay.relayUrl, relay.account)}
              onStart={() => startDaemon(relay.relayUrl, relay.account)}
              onSignOut={() => signOut(relay.relayUrl, relay.account)}
            />
          ))}
        </InsetGroup>
      ) : null}
    </section>
  );
}

function RelayRow({
  relay,
  now,
  icons,
  onSignIn,
  onStart,
  onSignOut,
}: {
  relay: RelayView;
  now: number;
  icons: Map<string, string | undefined>;
  onSignIn: () => void;
  onStart: () => Promise<void>;
  onSignOut: () => Promise<void>;
}) {
  const status = relayStatus(relay, now);
  const [starting, setStarting] = useState(false);
  const unavailable = relay.state?.unavailableAgents ?? [];
  const showAccount = Boolean(relay.account && relay.account !== "default");

  return (
    <div className="flex items-start gap-4 p-4">
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex items-center gap-2">
          <span className="selectable truncate text-sm leading-6 font-medium">{relayHost(relay.relayUrl)}</span>
          {showAccount ? <Badge variant="secondary">{relay.account}</Badge> : null}
          <StatusLabel tone={status.tone}>{status.label}</StatusLabel>
        </div>
        {status.agents?.length ? (
          <AgentMarks names={status.agents} icons={icons} />
        ) : (
          <p className="selectable text-sm leading-5 text-muted-foreground">{status.detail}</p>
        )}
        {unavailable.length > 0 ? (
          <p className="text-xs leading-5 text-amber-700 dark:text-amber-400">
            Unavailable: {unavailable.map((item) => `${item.name} (${item.reason})`).join(", ")}
          </p>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {status.action === "sign-in" ? <Button size="sm" onClick={onSignIn}>Sign in again</Button> : null}
        {status.action === "start" ? (
          <Button
            size="sm"
            loading={starting}
            onClick={() => {
              setStarting(true);
              void onStart().finally(() => setStarting(false));
            }}
          >
            Start
          </Button>
        ) : null}
        <SignOutButton relayUrl={relay.relayUrl} onSignOut={onSignOut} />
      </div>
    </div>
  );
}

const stackLimit = 5;

function AgentMarks({ names, icons }: { names: string[]; icons: Map<string, string | undefined> }) {
  const summary = names.length === 1 ? names[0] : `${names.length} agents`;
  const hidden = names.length - stackLimit;
  return (
    <div className="flex min-w-0 items-center gap-3">
      <ul className="flex shrink-0 -space-x-2" aria-label={summary}>
        {names.slice(0, stackLimit).map((name) => (
          <li key={name} className="flex size-8 items-center justify-center rounded-full border border-border bg-card ring-2 ring-card" title={name}>
            <AgentIcon iconUrl={icons.get(name)} className="size-4" />
          </li>
        ))}
        {hidden > 0 ? (
          <li className="flex size-8 items-center justify-center rounded-full border border-border bg-muted text-[11px] font-semibold text-muted-foreground ring-2 ring-card">
            +{hidden}<span className="sr-only"> more agents</span>
          </li>
        ) : null}
      </ul>
      <p className="min-w-0 flex-1 truncate text-sm text-muted-foreground" title={names.join(", ")} aria-hidden>{summary}</p>
    </div>
  );
}

function StatusLabel({ tone, children }: { tone: Tone; children: string }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-2 text-xs leading-5 font-medium",
        tone === "ok" && "text-success-700 dark:text-success-400",
        tone === "busy" && "text-muted-foreground",
        tone === "attention" && "text-amber-700 dark:text-amber-400",
        tone === "off" && "text-muted-foreground",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "size-1.5 rounded-full",
          tone === "ok" && "bg-success-500",
          tone === "busy" && "animate-pulse bg-muted-foreground",
          tone === "attention" && "bg-amber-500",
          tone === "off" && "bg-muted-foreground/40",
        )}
      />
      {children}
    </span>
  );
}

function SignOutButton({ relayUrl, onSignOut }: { relayUrl: string; onSignOut: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const host = relayHost(relayUrl);
  const confirm = async () => {
    setPending(true);
    setError(undefined);
    try {
      await onSignOut();
      setOpen(false);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setPending(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>Sign out</Button>
      <DialogContent className="max-w-md">
        <DialogHeader className="gap-1 pr-8">
          <DialogTitle className="font-display text-xl font-bold">{`Sign out of ${host}?`}</DialogTitle>
          <DialogDescription>
            Web apps can no longer reach this device through this relay. Signing in again needs a new approval.
          </DialogDescription>
        </DialogHeader>
        {error ? <p className="text-sm text-danger-600 dark:text-danger-400">{error}</p> : null}
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={() => setOpen(false)}>Cancel</Button>
          <Button variant="destructive" loading={pending} onClick={() => void confirm()}>Sign out</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function SignInPanel({
  signIn,
  onStart,
  onCancel,
  onChange,
}: {
  signIn: Exclude<SignInStage, { stage: "closed" }>;
  onStart: (relay: string) => void;
  onCancel: () => void;
  onChange: (relay: string) => void;
}) {
  const now = useClock(signIn.stage === "waiting");
  if (signIn.stage === "waiting") {
    const expired = now > signIn.expiresAt;
    return (
      <div className="flex flex-col gap-4 rounded-lg border border-border bg-card p-4">
        <div className="flex flex-col gap-1">
          <p className="text-sm font-medium">Approve this device on {relayHost(signIn.relay)}</p>
          <p className="text-sm text-muted-foreground">
            {expired
              ? "This code expired. Start again for a new one."
              : "Your browser opened the approval page. Check that it shows this code, then approve."}
          </p>
        </div>
        <p className="selectable font-mono text-2xl leading-8 font-semibold tracking-[0.2em]" aria-label="Code to approve">
          {signIn.code}
        </p>
        <div className="flex gap-2">
          {expired ? (
            <Button onClick={() => onStart(signIn.relay)}>Get a new code</Button>
          ) : (
            <Button onClick={() => void api.openUrl(signIn.url)}>Open the page again</Button>
          )}
          <Button variant="secondary" onClick={onCancel}>Cancel</Button>
        </div>
      </div>
    );
  }
  const starting = signIn.stage === "starting";
  return (
    <form
      className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (signIn.relay.trim()) onStart(signIn.relay.trim());
      }}
    >
      <label htmlFor="relay-address" className="text-sm font-medium">Relay address</label>
      <div className="flex gap-2">
        <Input
          id="relay-address"
          autoFocus
          spellCheck={false}
          placeholder="relay.example.com"
          value={signIn.relay}
          disabled={starting}
          onChange={(event) => onChange(event.target.value)}
          className="bg-background font-mono"
        />
        <Button type="submit" loading={starting} disabled={!signIn.relay.trim()}>Continue</Button>
        <Button type="button" variant="secondary" onClick={onCancel}>Cancel</Button>
      </div>
      {signIn.stage === "form" && signIn.error ? (
        <p className="selectable text-sm text-danger-600 dark:text-danger-400">{signIn.error}</p>
      ) : null}
    </form>
  );
}

function useClock(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  return now;
}
