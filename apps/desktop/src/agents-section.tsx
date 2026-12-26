import { AgentIcon } from "@exterior/ui/agent-icon";
import { Badge } from "@exterior/ui/badge";
import { Button } from "@exterior/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@exterior/ui/dialog";
import { useState } from "react";
import { AddAgentDialog } from "./add-agent-dialog";
import { errorText, type AgentConfig, type AgentType } from "./api";
import { useDesktopState, type AgentCheckState } from "./desktop-store";
import { InsetGroup, InsetRow, SectionIntro } from "./inset-group";

export function AgentsSection() {
  const { agents, agentTypes, typeById, checks, checkAgent, addAgent, removeAgent } = useDesktopState();
  const [adding, setAdding] = useState(false);

  const list = agents.kind === "ready" ? agents.value.agents : [];
  const warnings = agents.kind === "ready" ? agents.value.warnings : [];
  const addButton = <Button onClick={() => setAdding(true)}>Add agent</Button>;

  return (
    <section aria-labelledby="section-title" className="flex flex-col gap-4">
      <SectionIntro title="Agents">What web apps can open on this device. Changes reach the relays at once.</SectionIntro>
      {warnings.length > 0 ? (
        <div role="status" className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
          {warnings.map((warning, idx) => (
            <p key={idx}>{warning.message}</p>
          ))}
        </div>
      ) : null}
      {list.length > 0 ? <div className="flex justify-end">{addButton}</div> : null}
      {agents.kind === "loading" ? <p className="py-6 text-sm text-muted-foreground">Reading agent configurations…</p> : null}
      {agents.kind === "error" ? (
        <p className="selectable text-sm text-danger-600 dark:text-danger-400">Could not read agent configurations: {agents.message}</p>
      ) : null}
      {agents.kind === "ready" && list.length === 0 ? (
        <InsetGroup>
          <InsetRow title="No agents yet" detail="Add an agent from the ACP Registry, or any command that speaks ACP over stdio.">
            <Button onClick={() => setAdding(true)}>Add agent</Button>
          </InsetRow>
        </InsetGroup>
      ) : null}
      {list.length > 0 ? (
        <InsetGroup>
          {list.map((agent) => (
            <AgentRow
              key={agent.name}
              agent={agent}
              type={typeById.get(agent.agentType)}
              check={checks[agent.name]}
              onCheck={() => void checkAgent(agent.name)}
              onRemove={() => removeAgent(agent.name)}
            />
          ))}
        </InsetGroup>
      ) : null}
      {agentTypes.kind === "error" && list.length > 0 ? (
        <p className="text-xs text-muted-foreground">Could not load the ACP Registry, so agent types show by id. {agentTypes.message}</p>
      ) : null}
      <AddAgentDialog
        open={adding}
        onOpenChange={setAdding}
        types={agentTypes}
        takenNames={list.map((agent) => agent.name)}
        onSubmit={addAgent}
        onAdded={() => setAdding(false)}
      />
    </section>
  );
}

function AgentRow({
  agent,
  type,
  check,
  onCheck,
  onRemove,
}: {
  agent: AgentConfig;
  type?: AgentType;
  check?: AgentCheckState;
  onCheck: () => void;
  onRemove: () => Promise<void>;
}) {
  const custom = agent.command !== undefined;
  const checking = check?.status === "checking";

  return (
    <div className="flex items-start gap-3 p-4">
      <AgentIcon iconUrl={custom ? undefined : type?.icon} className="mt-1 size-5" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="selectable truncate text-sm leading-6 font-medium">{agent.name}</span>
          {!custom ? <span className="truncate text-xs text-muted-foreground">{type?.name ?? agent.agentType}</span> : null}
        </div>
        {custom ? <p className="selectable truncate font-mono text-xs leading-5 text-muted-foreground">{agent.command?.join(" ")}</p> : null}
        {type && !type.ready ? <p className="text-xs leading-5 text-amber-700 dark:text-amber-400">Cannot start here: {type.reason}</p> : null}
        {check?.status === "done" ? (
          check.result.ok ? (
            <p className="text-xs leading-5 text-success-700 dark:text-success-400">
              ACP ready
              {check.result.agentName ? ` (${check.result.agentName}${check.result.agentVersion ? ` ${check.result.agentVersion}` : ""})` : ""}
              {` · ${check.result.elapsedMs}ms`}
            </p>
          ) : (
            <p className="selectable text-xs leading-5 text-danger-600 dark:text-danger-400">
              Check failed: {check.result.error ?? "unknown error"}
            </p>
          )
        ) : null}
        {agent.envNames.length > 0 ? (
          <div className="mt-1 flex flex-wrap gap-1">
            {agent.envNames.map((name) => (
              <Badge key={name} variant="secondary" className="font-mono font-normal">{name}</Badge>
            ))}
          </div>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <Button size="sm" variant="outline" loading={checking} onClick={onCheck}>
          Check
        </Button>
        <RemoveButton name={agent.name} onRemove={onRemove} />
      </div>
    </div>
  );
}

function RemoveButton({ name, onRemove }: { name: string; onRemove: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const confirm = async () => {
    setPending(true);
    setError(undefined);
    try {
      await onRemove();
      setOpen(false);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setPending(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Button size="sm" variant="outline" className="shrink-0" onClick={() => setOpen(true)}>Remove</Button>
      <DialogContent className="max-w-md">
        <DialogHeader className="gap-1 pr-8">
          <DialogTitle className="font-display text-xl font-bold">{`Remove ${name}?`}</DialogTitle>
          <DialogDescription>
            Web apps can no longer open it. Sessions already open keep running until they end.
          </DialogDescription>
        </DialogHeader>
        {error ? <p className="selectable text-sm text-danger-600 dark:text-danger-400">{error}</p> : null}
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={() => setOpen(false)}>Cancel</Button>
          <Button variant="destructive" loading={pending} onClick={() => void confirm()}>Remove</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
