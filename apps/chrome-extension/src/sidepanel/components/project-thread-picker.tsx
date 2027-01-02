import type { SessionInfo } from "@agentclientprotocol/sdk";
import { Button } from "@exterior/ui/button";
import { Input } from "@exterior/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@exterior/ui/popover";
import { cn } from "cn";
import {
  CheckIcon,
  ChevronDownIcon,
  FolderIcon,
  FolderPlusIcon,
  PinIcon,
  PlusIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";
import {
  createProjectConfig,
  projectNameFromPath,
  type ProjectConfig,
  type ProjectGroup,
} from "@/projects/model";

function threadLabel(session: SessionInfo, index: number): string {
  const trimmed = session.title?.trim();
  if (trimmed) return trimmed;
  return index === 0 ? "New thread" : `Thread ${index + 1}`;
}

export function ProjectThreadPicker({
  groups,
  activeProject,
  activeSessionId,
  activeThreadTitle,
  busy,
  onSelectSession,
  onNewThreadInProject,
  onAddProject,
  onDeleteProject,
}: {
  groups: readonly ProjectGroup[];
  activeProject: ProjectGroup | undefined;
  activeSessionId: string | undefined;
  activeThreadTitle: string;
  busy: boolean;
  onSelectSession: (sessionId: string) => void;
  onNewThreadInProject: (cwd: string) => void;
  onAddProject: (project: ProjectConfig) => Promise<void>;
  onDeleteProject: (projectId: string) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [cwdDraft, setCwdDraft] = useState("");
  const [nameDraft, setNameDraft] = useState("");

  async function submitNewProject() {
    const cwd = cwdDraft.trim();
    if (!cwd) return;
    const project = createProjectConfig(cwd, nameDraft.trim() || undefined);
    await onAddProject(project);
    setCwdDraft("");
    setNameDraft("");
    setAdding(false);
    setOpen(false);
    onNewThreadInProject(project.cwd);
  }

  return (
    <div className="flex h-8 shrink-0 items-center justify-between gap-1 px-2 pt-1">
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) {
            setAdding(false);
            setCwdDraft("");
            setNameDraft("");
          }
        }}
      >
        <PopoverTrigger
          render={
            <button
              type="button"
              className="flex h-7 min-w-0 max-w-[calc(100%-2.25rem)] items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
            />
          }
        >
          <FolderIcon className="size-3.5 shrink-0" />
          <span className="shrink-0 font-medium text-foreground">
            {activeProject?.name ?? "Workspace"}
          </span>
          <span aria-hidden className="text-border">
            /
          </span>
          <span className="min-w-0 truncate">{activeThreadTitle}</span>
          <ChevronDownIcon className="size-3 shrink-0 opacity-70" />
        </PopoverTrigger>

        <PopoverContent
          align="start"
          sideOffset={4}
          className="flex w-[calc(100vw-1rem)] max-w-96 flex-col gap-2 p-2"
        >
          <div className="flex items-center justify-between gap-2 px-1.5 py-0.5">
            <span className="text-[11px] font-medium text-muted-foreground">
              Projects &amp; threads
            </span>
            <Button
              size="xs"
              variant="ghost"
              className="h-6 gap-1 px-1.5 text-[11px]"
              onClick={() => setAdding((current) => !current)}
            >
              <FolderPlusIcon className="size-3" />
              Add project
            </Button>
          </div>

          {adding && (
            <div className="flex flex-col gap-2 rounded-lg border bg-muted/30 p-2.5">
              <Input
                value={cwdDraft}
                onChange={(event) => setCwdDraft(event.target.value)}
                placeholder="Directory path (e.g. /workspace/my-app)"
                className="h-7 font-mono text-xs"
                autoFocus
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void submitNewProject();
                  }
                }}
              />
              <Input
                value={nameDraft}
                onChange={(event) => setNameDraft(event.target.value)}
                placeholder={cwdDraft.trim() ? projectNameFromPath(cwdDraft) : "Project name (optional)"}
                className="h-7 text-xs"
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void submitNewProject();
                  }
                }}
              />
              <div className="flex justify-end gap-1.5">
                <Button size="xs" variant="ghost" onClick={() => setAdding(false)}>
                  Cancel
                </Button>
                <Button size="xs" disabled={!cwdDraft.trim()} onClick={() => void submitNewProject()}>
                  Add &amp; open
                </Button>
              </div>
            </div>
          )}

          <div className="flex max-h-72 flex-col gap-2 overflow-y-auto">
            {groups.map((group) => (
              <div key={group.id} className="flex flex-col gap-0.5">
                <div className="group flex items-center justify-between gap-1.5 rounded-md px-1.5 py-1 hover:bg-muted/50">
                  <div className="flex min-w-0 flex-1 items-center gap-1.5">
                    <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs font-medium text-foreground">{group.name}</p>
                      {group.cwd && (
                        <p className="truncate font-mono text-[10px] text-muted-foreground">
                          {group.cwd}
                        </p>
                      )}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    {!group.isSaved && group.cwd && (
                      <Button
                        size="icon"
                        variant="ghost"
                        className="size-6 text-muted-foreground hover:text-foreground"
                        title="Save as project"
                        onClick={() => void onAddProject(createProjectConfig(group.cwd, group.name))}
                      >
                        <PinIcon className="size-3" />
                      </Button>
                    )}
                    {group.isSaved && (
                      <Button
                        size="icon"
                        variant="ghost"
                        className="size-6 text-muted-foreground hover:text-destructive"
                        title="Remove project"
                        onClick={() => void onDeleteProject(group.id)}
                      >
                        <Trash2Icon className="size-3" />
                      </Button>
                    )}
                    <Button
                      size="icon"
                      variant="ghost"
                      className="size-6 text-muted-foreground hover:text-foreground"
                      title={`New thread in ${group.name}`}
                      disabled={busy}
                      onClick={() => {
                        setOpen(false);
                        onNewThreadInProject(group.cwd);
                      }}
                    >
                      <PlusIcon className="size-3.5" />
                    </Button>
                  </div>
                </div>

                {group.sessions.length === 0 ? (
                  <p className="pl-6 py-0.5 text-[11px] text-muted-foreground/70">No threads yet</p>
                ) : (
                  <div className="flex flex-col gap-0.5 pl-4">
                    {group.sessions.map((session, index) => {
                      const isActive = session.sessionId === activeSessionId;
                      return (
                        <button
                          key={session.sessionId}
                          type="button"
                          onClick={() => {
                            setOpen(false);
                            onSelectSession(session.sessionId);
                          }}
                          className={cn(
                            "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-muted/60",
                            isActive ? "bg-muted/80 font-medium text-foreground" : "text-muted-foreground",
                          )}
                        >
                          <span className="min-w-0 flex-1 truncate">
                            {isActive ? activeThreadTitle : threadLabel(session, index)}
                          </span>
                          {isActive && <CheckIcon className="size-3 shrink-0 text-foreground" />}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            ))}
          </div>
        </PopoverContent>
      </Popover>

      <Button
        size="icon"
        variant="ghost"
        className="size-7 shrink-0 text-muted-foreground hover:text-foreground"
        title={activeProject ? `New thread in ${activeProject.name}` : "New thread"}
        disabled={busy}
        onClick={() => onNewThreadInProject(activeProject?.cwd ?? "")}
      >
        <PlusIcon className="size-3.5" />
      </Button>
    </div>
  );
}
