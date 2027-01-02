import type { SerializedAXNode } from "puppeteer-core/lib/puppeteer/puppeteer-core-browser.js";
import { describe, expect, it } from "vitest";
import {
  formatPuppeteerAXTree,
  formatSnapshotForAgent,
  parseFrameRef,
  prefixPageControllerTree,
} from "./snapshot-format";

function makeNode(partial: Partial<SerializedAXNode> & { role: string }): SerializedAXNode {
  return {
    loaderId: "loader-1",
    elementHandle: async () => null,
    ...partial,
  };
}

describe("snapshot formatting and ref routing", () => {
  it("parses frame-scoped element refs cleanly", () => {
    expect(parseFrameRef("@f0e12")).toEqual({ framePrefix: "f0", index: 12 });
    expect(parseFrameRef("F2e0")).toEqual({ framePrefix: "f2", index: 0 });
    expect(parseFrameRef("bad-ref")).toBeNull();
  });

  it("prefixes PageController interactive tree indices per frame while preserving indentation", () => {
    const raw = [
      "[0]<a href=/orders>Orders />",
      "  Order #1024",
      "  *[1]<button>Approve />",
      "  [2]<input placeholder=Note />",
    ].join("\n");

    expect(prefixPageControllerTree(raw, "f1")).toBe(
      [
        "[@f1e0]<a href=/orders>Orders />",
        "  Order #1024",
        "  *[@f1e1]<button>Approve />",
        "  [@f1e2]<input placeholder=Note />",
      ].join("\n"),
    );
  });

  it("formats Puppeteer AXTree hierarchically and registers refs for interactive nodes", () => {
    const registered = new Map<string, SerializedAXNode>();
    const root = makeNode({
      role: "RootWebArea",
      name: "Billing",
      children: [
        makeNode({ role: "heading", name: "Payouts", level: 1 }),
        makeNode({
          role: "row",
          name: "Payout #88",
          children: [
            makeNode({ role: "StaticText", name: "$468.52" }),
            makeNode({ role: "button", name: "Approve" }),
            makeNode({ role: "textbox", name: "Note", value: "Verified" }),
          ],
        }),
      ],
    });

    const formatted = formatPuppeteerAXTree(root, "f0", (ref, node) => {
      registered.set(ref, node);
    });

    expect(formatted.truncated).toBe(false);
    expect(formatted.tree).toContain('- heading "Payouts" [level=1]');
    expect(formatted.tree).toContain('- row "Payout #88"');
    expect(formatted.tree).toContain('  $468.52');
    expect(formatted.tree).toContain('  - button "Approve" [ref=@f0e1]');
    expect(formatted.tree).toContain('  - textbox "Note" [ref=@f0e2, value="Verified"]');
    expect(Array.from(registered.keys())).toEqual(["f0e1", "f0e2"]);
  });

  it("formats multi-frame snapshots with site metadata and mode label", () => {
    const output = formatSnapshotForAgent(
      [
        {
          frameId: 0,
          framePrefix: "f0",
          isTopFrame: true,
          url: "https://admin.example.test/tickets/1",
          title: "Ticket #1",
          tree: "[@f0e0]<button>Reply />",
        },
      ],
      {
        siteName: "Console",
        mode: "standard",
        apiBasePath: "/admin/v1",
        authType: "auto (same-origin-cookies)",
        authPresent: true,
      },
    );

    expect(output).toContain("Mode: Standard (Page Controller)");
    expect(output).toContain("Resolved API Base: /admin/v1");
    expect(output).toContain("[@f0e0]<button>Reply />");
  });
});
