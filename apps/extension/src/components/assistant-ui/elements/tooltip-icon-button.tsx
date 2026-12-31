"use client";

import type { ComponentPropsWithRef } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@exterior/ui/tooltip";
import { Button } from "@exterior/ui/button";
import { cn } from "cn";

export type TooltipIconButtonProps = ComponentPropsWithRef<typeof Button> & {
  tooltip: string;
  side?: "top" | "bottom" | "left" | "right";
};

export function TooltipIconButton({
  children,
  tooltip,
  side = "bottom",
  className,
  ...rest
}: TooltipIconButtonProps) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="outline"
            size="icon"
            {...rest}
            className={cn("aui-button-icon size-6 p-1 active:scale-90", className)}
          />
        }
      >
        {children}
        <span className="aui-sr-only sr-only">{tooltip}</span>
      </TooltipTrigger>
      <TooltipContent side={side}>{tooltip}</TooltipContent>
    </Tooltip>
  );
}
