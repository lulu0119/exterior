"use client";

import {
  type PropsWithChildren,
  useState,
  type FC,
  isValidElement,
} from "react";
import {
  XIcon,
  PlusIcon,
  FileTextIcon,
  Loader2Icon,
  AlertCircleIcon,
} from "lucide-react";
import {
  AttachmentPrimitive,
  ComposerPrimitive,
  MessagePrimitive,
  useAuiState,
  useAui,
} from "@assistant-ui/react";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@exterior/ui/tooltip";
import {
  Dialog,
  DialogTitle,
  DialogContent,
  DialogTrigger,
} from "@exterior/ui/dialog";
import { TooltipIconButton } from "@/components/assistant-ui/elements/tooltip-icon-button";
import { useAttachmentSrc } from "@/hooks/use-attachment-src";
import { cn } from "cn";

type AttachmentPreviewProps = {
  src: string;
  name: string;
};

const AttachmentPreview: FC<AttachmentPreviewProps> = ({ src, name }) => {
  const [isLoaded, setIsLoaded] = useState(false);
  return (
    <img
      src={src}
      alt={`Preview of ${name}`}
      className={cn(
        "block h-auto max-h-[80vh] w-auto max-w-full rounded-sm object-contain transition-opacity duration-300 motion-reduce:transition-none",
        isLoaded
          ? "aui-attachment-preview-image-loaded opacity-100"
          : "aui-attachment-preview-image-loading opacity-0",
      )}
      onLoad={() => setIsLoaded(true)}
    />
  );
};

type AttachmentPreviewDialogProps = PropsWithChildren<{
  src: string | undefined;
  name: string;
}>;

const AttachmentPreviewDialog: FC<AttachmentPreviewDialogProps> = ({
  children,
  src,
  name,
}) => {
  if (!src) return children;

  return (
    <Dialog>
      <DialogTrigger className="aui-attachment-preview-trigger cursor-zoom-in">
        {isValidElement(children) ? (
          children
        ) : (
          <button type="button">{children}</button>
        )}
      </DialogTrigger>
      <DialogContent className="aui-attachment-preview-dialog-content [&>button]:bg-foreground/60 [&>button]:hover:bg-foreground/80 [&_svg]:text-background p-2 sm:max-w-3xl [&>button]:rounded-full [&>button]:p-1 [&>button]:opacity-100 [&>button]:ring-0!">
        <DialogTitle className="aui-sr-only sr-only">
          Preview {name}
        </DialogTitle>
        <div className="aui-attachment-preview bg-background relative mx-auto flex max-h-[80dvh] w-full items-center justify-center overflow-hidden rounded-sm">
          <AttachmentPreview src={src} name={name} />
        </div>
      </DialogContent>
    </Dialog>
  );
};

const AttachmentUI: FC = () => {
  const aui = useAui();
  const isComposer = aui.attachment.source !== "message";
  const src = useAttachmentSrc();

  const isImage = useAuiState((s) => s.attachment.type === "image");
  const name = useAuiState((s) => s.attachment.name);
  const uploadState = useAuiState((s) =>
    s.attachment.status.type === "incomplete" &&
    s.attachment.status.reason === "error"
      ? "error"
      : s.attachment.status.type === "running" ||
          (s.optional.message?.submission !== undefined &&
            s.attachment.status.type !== "complete")
        ? "uploading"
        : undefined,
  );
  const isUploading = uploadState === "uploading";
  const isError = uploadState === "error";

  const errorMessage = useAuiState((s) =>
    s.attachment.status.type === "incomplete" &&
    s.attachment.status.reason === "error"
      ? (s.attachment.status.message ?? "Upload failed")
      : undefined,
  );

  if (isImage && src) {
    return (
      <TooltipProvider>
        <Tooltip>
          <AttachmentPrimitive.Root
            className={cn(
              "aui-attachment-root relative shrink-0",
              isComposer &&
                "animate-in fade-in-0 zoom-in-95 duration-200 motion-reduce:animate-none",
              !isComposer && "aui-attachment-root-message only:*:first:size-24",
            )}
          >
            <AttachmentPreviewDialog src={src} name={name}>
              <TooltipTrigger
                render={
                  <div
                    className={cn(
                      "aui-attachment-tile bg-muted relative size-14 cursor-zoom-in overflow-hidden rounded-lg border border-border/80 transition-transform outline-none focus-visible:ring-1 focus-visible:ring-ring/50 active:scale-[0.97] motion-reduce:transition-none",
                      isError && "border-destructive/60",
                    )}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        e.currentTarget.click();
                      } else if (e.key === " ") {
                        e.preventDefault();
                      }
                    }}
                    onKeyUp={(e) => {
                      if (e.key === " ") e.currentTarget.click();
                    }}
                    aria-label={`Preview ${name}${isError ? ", upload failed" : isUploading ? ", uploading" : ""}`}
                  />
                }
              >
                <img
                  src={src}
                  alt={name}
                  className="size-full object-cover"
                />
                {isUploading && (
                  <div
                    aria-hidden="true"
                    className="bg-background/60 absolute inset-0 flex items-center justify-center backdrop-blur-[2px]"
                  >
                    <Loader2Icon className="text-muted-foreground size-4 animate-spin" />
                  </div>
                )}
                {isError && (
                  <div
                    aria-hidden="true"
                    className="bg-background/70 absolute inset-0 flex items-center justify-center backdrop-blur-[2px]"
                  >
                    <AlertCircleIcon className="text-destructive size-4" />
                  </div>
                )}
              </TooltipTrigger>
            </AttachmentPreviewDialog>
            {isComposer && <AttachmentRemoveOverlay name={name} />}
          </AttachmentPrimitive.Root>
          <TooltipContent side="top">
            <AttachmentPrimitive.Name />
            {errorMessage && (
              <p className="aui-attachment-error-message">{errorMessage}</p>
            )}
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    );
  }

  return (
    <TooltipProvider>
      <Tooltip>
        <AttachmentPrimitive.Root
          className={cn(
            "aui-attachment-root relative shrink-0",
            isComposer &&
              "animate-in fade-in-0 zoom-in-95 duration-200 motion-reduce:animate-none",
          )}
        >
          <TooltipTrigger
            render={
              <div
                className={cn(
                  "flex h-9 max-w-48 items-center gap-2 rounded-lg border bg-background px-2.5 text-xs shadow-2xs",
                  isError && "border-destructive/60",
                )}
              />
            }
          >
            {isUploading ? (
              <Loader2Icon className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
            ) : isError ? (
              <AlertCircleIcon className="size-3.5 shrink-0 text-destructive" />
            ) : (
              <FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" />
            )}
            <span className="min-w-0 flex-1 truncate font-medium text-foreground">
              {name}
            </span>
            {isComposer && (
              <AttachmentPrimitive.Remove
                render={
                  <button
                    type="button"
                    aria-label={`Remove ${name}`}
                    className="flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  />
                }
              >
                <XIcon className="size-3" />
              </AttachmentPrimitive.Remove>
            )}
          </TooltipTrigger>
          <TooltipContent side="top">
            <AttachmentPrimitive.Name />
            {errorMessage && (
              <p className="aui-attachment-error-message">{errorMessage}</p>
            )}
          </TooltipContent>
        </AttachmentPrimitive.Root>
      </Tooltip>
    </TooltipProvider>
  );
};

const AttachmentRemoveOverlay: FC<{ name: string }> = ({ name }) => {
  return (
    <AttachmentPrimitive.Remove
      render={
        <TooltipIconButton
          tooltip={`Remove ${name}`}
          className="aui-attachment-tile-remove absolute end-1 top-1 size-5 rounded-full bg-black/60! text-white hover:bg-black/80! hover:text-white! active:scale-[0.96] motion-reduce:transition-none"
          side="top"
        />
      }
    >
      <XIcon className="aui-attachment-remove-icon size-3 stroke-[2.5]" />
    </AttachmentPrimitive.Remove>
  );
};

export const UserMessageAttachments: FC = () => {
  return (
    <div className="aui-user-message-attachments-end col-span-full col-start-1 row-start-1 flex w-full flex-row justify-end gap-2 empty:hidden">
      <MessagePrimitive.Attachments>
        {() => <AttachmentUI />}
      </MessagePrimitive.Attachments>
    </div>
  );
};

export const ComposerAttachments: FC = () => {
  return (
    <div className="aui-composer-attachments flex w-full flex-row items-center gap-2 overflow-x-auto empty:hidden">
      <ComposerPrimitive.Attachments>
        {() => <AttachmentUI />}
      </ComposerPrimitive.Attachments>
    </div>
  );
};

export const ComposerAddAttachment: FC = () => {
  return (
    <ComposerPrimitive.AddAttachment
      render={
        <TooltipIconButton
          tooltip="Add Attachment"
          side="bottom"
          variant="outline"
          size="icon"
          className="aui-composer-add-attachment text-muted-foreground hover:text-foreground hover:bg-muted-foreground/15 dark:border-muted-foreground/15 dark:hover:bg-muted-foreground/30 size-7 rounded-full active:scale-[0.96] motion-reduce:transition-none"
          aria-label="Add Attachment"
        />
      }
    >
      <PlusIcon className="aui-attachment-add-icon size-4" />
    </ComposerPrimitive.AddAttachment>
  );
};
