"use client";

import type * as React from "react";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@exterior/ui/collapsible";

export function CollapsibleRoot(props: React.ComponentProps<typeof Collapsible>) {
  return <Collapsible {...props} />;
}

export { CollapsibleTrigger, CollapsibleContent };
