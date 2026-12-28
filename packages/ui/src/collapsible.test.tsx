import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./collapsible.js";

afterEach(() => {
  cleanup();
});

describe("Collapsible", () => {
  it("toggles content visibility when clicking the trigger", () => {
    render(
      <Collapsible>
        <CollapsibleTrigger>Toggle details</CollapsibleTrigger>
        <CollapsibleContent>Hidden details</CollapsibleContent>
      </Collapsible>
    );

    const trigger = screen.getByRole("button", { name: "Toggle details" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Hidden details")).toBeNull();

    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Hidden details")).toBeTruthy();

    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Hidden details")).toBeNull();
  });

  it("supports defaultOpen and controlled open state", () => {
    const onOpenChange = vi.fn();

    const { rerender } = render(
      <Collapsible open={true} onOpenChange={onOpenChange}>
        <CollapsibleTrigger>Reasoning</CollapsibleTrigger>
        <CollapsibleContent>Step-by-step output</CollapsibleContent>
      </Collapsible>
    );

    expect(screen.getByText("Step-by-step output")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Reasoning" }));
    expect(onOpenChange).toHaveBeenCalledTimes(1);
    expect(onOpenChange.mock.calls[0]?.[0]).toBe(false);

    rerender(
      <Collapsible open={false} onOpenChange={onOpenChange}>
        <CollapsibleTrigger>Reasoning</CollapsibleTrigger>
        <CollapsibleContent>Step-by-step output</CollapsibleContent>
      </Collapsible>
    );

    expect(screen.queryByText("Step-by-step output")).toBeNull();
  });
});
