import { useState, type FormEvent } from "react";
import { Button } from "@exterior/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@exterior/ui/dialog";
import { Input } from "@exterior/ui/input";
import { isAbsolutePath } from "@/lib/workspaces";

export function AddWorkspaceDialog({
  open,
  onOpenChange,
  onAdd,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdd: (path: string) => void;
}) {
  const [draft, setDraft] = useState("");
  const [invalid, setInvalid] = useState(false);
  const trimmed = draft.trim();

  function submit(path: string) {
    if (!isAbsolutePath(path)) {
      setInvalid(true);
      return;
    }
    onAdd(path);
    setDraft("");
    setInvalid(false);
    onOpenChange(false);
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    submit(trimmed);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md grid-cols-[minmax(0,1fr)]">
        <DialogHeader>
          <DialogTitle>Add a working directory</DialogTitle>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="flex flex-col gap-3">
          <Input
            autoFocus
            spellCheck={false}
            value={draft}
            placeholder="/Users/you/project"
            aria-invalid={invalid || undefined}
            onChange={(event) => {
              setDraft(event.currentTarget.value);
              setInvalid(false);
            }}
          />
          <div className="flex justify-end">
            <Button type="submit" disabled={trimmed === ""}>
              Add
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
