import type { SerializedAXNode } from "puppeteer-core/lib/puppeteer/puppeteer-core-browser.js";
import type { BrowserMode, FrameSnapshot } from "./protocol";

const INTERACTIVE_AX_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "slider",
  "spinbutton",
  "treeitem",
]);

const SKIPPED_AX_ROLES = new Set(["generic", "none", "presentation", "InlineTextBox"]);

export type ParsedFrameRef = {
  framePrefix: string;
  index: number;
};

export function parseFrameRef(ref: string): ParsedFrameRef | null {
  const match = /^@?(f\d+)e(\d+)$/i.exec(ref.trim());
  if (!match) return null;
  return {
    framePrefix: match[1]!.toLowerCase(),
    index: Number(match[2]!),
  };
}

export function prefixPageControllerTree(content: string, framePrefix: string): string {
  const prefix = framePrefix.toLowerCase();
  return content.replace(/^(\s*\*?)\[(\d+)\]/gm, `$1[@${prefix}e$2]`);
}

function formatScalar(value: string | number, maxLength = 160): string {
  const collapsed = String(value).replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLength) return collapsed;
  return `${collapsed.slice(0, maxLength - 1)}…`;
}

export function formatPuppeteerAXTree(
  root: SerializedAXNode | null,
  framePrefix: string,
  registerRef: (ref: string, node: SerializedAXNode) => void,
  maxChars = 12_000,
): { tree: string; truncated: boolean } {
  if (!root) return { tree: "", truncated: false };

  const prefix = framePrefix.toLowerCase();
  const lines: string[] = [];
  let refCounter = 0;
  let charCount = 0;
  let truncated = false;

  const visit = (node: SerializedAXNode, depth: number) => {
    if (truncated) return;

    const role = node.role || "unknown";
    const children = node.children ?? [];
    const name = node.name ? formatScalar(node.name, 140) : "";
    const interactive = INTERACTIVE_AX_ROLES.has(role.toLowerCase());

    if (role === "RootWebArea" || role === "WebArea") {
      for (const child of children) visit(child, depth);
      return;
    }

    if (SKIPPED_AX_ROLES.has(role) && !name && !interactive) {
      for (const child of children) visit(child, depth);
      return;
    }

    const indent = "  ".repeat(Math.min(depth, 10));
    let line: string;

    if (role === "StaticText" || role === "text") {
      if (!name) return;
      line = `${indent}${name}`;
    } else {
      const attrs: string[] = [];
      if (interactive) {
        refCounter += 1;
        const ref = `${prefix}e${refCounter}`;
        registerRef(ref, node);
        attrs.push(`ref=@${ref}`);
      }
      if (node.level !== undefined) attrs.push(`level=${node.level}`);
      if (node.value !== undefined && node.value !== "") {
        attrs.push(`value=${JSON.stringify(formatScalar(node.value, 160))}`);
      }
      if (node.checked !== undefined) attrs.push(`checked=${String(node.checked)}`);
      if (node.selected) attrs.push("selected");
      if (node.disabled) attrs.push("disabled");
      if (node.expanded !== undefined) attrs.push(`expanded=${String(node.expanded)}`);
      if (node.focused) attrs.push("focused");
      if (node.url) attrs.push(`url=${JSON.stringify(formatScalar(node.url, 140))}`);

      const label = name ? ` ${JSON.stringify(name)}` : "";
      const suffix = attrs.length > 0 ? ` [${attrs.join(", ")}]` : "";
      line = `${indent}- ${role}${label}${suffix}`;
    }

    if (charCount + line.length + 1 > maxChars) {
      truncated = true;
      return;
    }
    lines.push(line);
    charCount += line.length + 1;

    for (const child of children) {
      visit(child, depth + 1);
      if (truncated) return;
    }
  };

  visit(root, 0);
  return { tree: lines.join("\n"), truncated };
}

export function formatSnapshotForAgent(
  frames: readonly FrameSnapshot[],
  meta: {
    siteName: string;
    mode: BrowserMode;
    apiBasePath: string;
    authType: string;
    authPresent: boolean;
  },
): string {
  const lines: string[] = [
    `Site: ${meta.siteName}`,
    `Mode: ${meta.mode === "enhanced" ? "Enhanced (Puppeteer)" : "Standard (Page Controller)"}`,
    `Resolved API Base: ${meta.apiBasePath || "(origin root)"}`,
    `Auth: ${meta.authType} (${meta.authPresent ? "credential present" : "no credential detected"})`,
    `Frames captured: ${frames.length}`,
  ];

  for (const frame of frames) {
    lines.push("");
    lines.push(
      `=== Frame ${frame.framePrefix} (${frame.isTopFrame ? "top" : "iframe"}, frameId=${frame.frameId}) ===`,
    );
    lines.push(`URL: ${frame.url}`);
    if (frame.title) lines.push(`Title: ${frame.title}`);
    if (frame.selection) lines.push(`Selection: ${frame.selection}`);
    if (frame.header) lines.push(frame.header);
    lines.push(frame.tree || "(empty page)");
    if (frame.footer) lines.push(frame.footer);
    if (frame.truncated) {
      lines.push("[Snapshot truncated to fit context budget; scroll or increase maxCharsPerFrame]");
    }
  }

  return lines.join("\n");
}
