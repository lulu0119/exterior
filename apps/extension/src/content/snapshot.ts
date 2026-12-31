import type { FrameSnapshot, SnapshotElement } from "@/browser/protocol";

const INTERACTIVE_TAGS = new Set(["a", "button", "input", "textarea", "select", "summary"]);
const INTERACTIVE_ROLES = new Set([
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
]);

function normalizeText(value: string | null | undefined, maxLength = 160): string {
  const collapsed = (value ?? "").replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLength) return collapsed;
  return `${collapsed.slice(0, maxLength - 1)}…`;
}

export function isElementVisible(element: Element): boolean {
  if (element.hasAttribute("hidden")) return false;
  if (element.getAttribute("aria-hidden") === "true") return false;
  if (element instanceof HTMLInputElement && element.type.toLowerCase() === "hidden") return false;

  const view = element.ownerDocument.defaultView;
  if (view && typeof view.getComputedStyle === "function") {
    const style = view.getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return false;
    }
  }

  if (typeof element.getBoundingClientRect === "function") {
    const rect = element.getBoundingClientRect();
    const hasLayout = rect.width > 0 || rect.height > 0;
    const isJsdomZeroBox =
      rect.width === 0 &&
      rect.height === 0 &&
      rect.top === 0 &&
      rect.left === 0 &&
      rect.right === 0 &&
      rect.bottom === 0;
    if (!hasLayout && !isJsdomZeroBox) return false;
  }

  return true;
}

export function isInteractiveElement(element: Element): boolean {
  const tag = element.tagName.toLowerCase();
  if (tag === "a") return element.hasAttribute("href") || element.getAttribute("role") === "button";
  if (INTERACTIVE_TAGS.has(tag)) return true;

  const role = element.getAttribute("role")?.toLowerCase();
  if (role && INTERACTIVE_ROLES.has(role)) return true;

  if (element instanceof HTMLElement && element.isContentEditable) return true;
  if (element.getAttribute("contenteditable") === "true") return true;

  const tabIndex = element.getAttribute("tabindex");
  if (tabIndex !== null && tabIndex !== "-1" && !Number.isNaN(Number(tabIndex))) return true;

  return element.hasAttribute("onclick");
}

function resolveRole(element: Element): string {
  const explicit = element.getAttribute("role")?.trim().toLowerCase();
  if (explicit) return explicit;

  const tag = element.tagName.toLowerCase();
  if (tag === "a") return "link";
  if (tag === "button") return "button";
  if (tag === "textarea") return "textbox";
  if (tag === "select") return "combobox";
  if (tag === "summary") return "button";
  if (tag === "input") {
    const type = (element.getAttribute("type") ?? "text").toLowerCase();
    if (type === "checkbox") return "checkbox";
    if (type === "radio") return "radio";
    if (type === "submit" || type === "button" || type === "reset") return "button";
    if (type === "search") return "searchbox";
    return "textbox";
  }
  if (element.getAttribute("contenteditable") === "true") return "textbox";
  return tag;
}

function resolveLabelledByText(element: Element): string {
  const ids = element.getAttribute("aria-labelledby");
  if (!ids) return "";
  const doc = element.ownerDocument;
  const parts = ids
    .split(/\s+/)
    .map((id) => doc.getElementById(id)?.textContent ?? "")
    .map((text) => normalizeText(text, 80))
    .filter(Boolean);
  return parts.join(" ");
}

function resolveAssociatedLabel(element: Element): string {
  const id = element.getAttribute("id");
  if (id) {
    const escaped = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(id) : id.replace(/"/g, '\\"');
    const explicit = element.ownerDocument.querySelector(`label[for="${escaped}"]`);
    if (explicit?.textContent) return normalizeText(explicit.textContent, 120);
  }
  const wrapping = element.closest("label");
  if (wrapping?.textContent) return normalizeText(wrapping.textContent, 120);
  return "";
}

export function resolveAccessibleName(element: Element): string {
  const labelledBy = resolveLabelledByText(element);
  if (labelledBy) return labelledBy;

  const ariaLabel = normalizeText(element.getAttribute("aria-label"), 120);
  if (ariaLabel) return ariaLabel;

  const associatedLabel = resolveAssociatedLabel(element);
  if (associatedLabel) return associatedLabel;

  const placeholder = normalizeText(element.getAttribute("placeholder"), 120);
  if (placeholder) return placeholder;

  const title = normalizeText(element.getAttribute("title"), 120);
  if (title) return title;

  const alt = normalizeText(element.getAttribute("alt"), 120);
  if (alt) return alt;

  if (element instanceof HTMLInputElement) {
    const type = element.type.toLowerCase();
    if (type === "button" || type === "submit" || type === "reset") {
      return normalizeText(element.value, 120);
    }
    return normalizeText(element.name, 80);
  }

  return normalizeText(element.textContent, 120);
}

function extractElementValue(element: Element): string | undefined {
  if (element instanceof HTMLInputElement) {
    const type = element.type.toLowerCase();
    if (type === "password") return element.value ? "••••••" : "";
    if (type === "checkbox" || type === "radio" || type === "button" || type === "submit") {
      return undefined;
    }
    return normalizeText(element.value, 160);
  }
  if (element instanceof HTMLTextAreaElement) {
    return normalizeText(element.value, 200);
  }
  if (element instanceof HTMLSelectElement) {
    const selected = element.selectedOptions[0];
    return selected ? normalizeText(selected.textContent || selected.value, 120) : element.value;
  }
  if (element.getAttribute("contenteditable") === "true") {
    return normalizeText(element.textContent, 200);
  }
  return undefined;
}

function extractVisibleText(doc: Document, maxChars: number): {
  textExcerpt: string;
  textTruncated: boolean;
  totalTextChars: number;
} {
  const root = doc.querySelector("main, [role='main'], #app, #root") ?? doc.body;
  if (!root) {
    return { textExcerpt: "", textTruncated: false, totalTextChars: 0 };
  }

  const lines: string[] = [];
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    const parent = node.parentElement;
    if (parent) {
      const tag = parent.tagName.toLowerCase();
      if (tag !== "script" && tag !== "style" && tag !== "noscript" && isElementVisible(parent)) {
        const cleaned = (node.textContent ?? "").replace(/\s+/g, " ").trim();
        if (cleaned) lines.push(cleaned);
      }
    }
    node = walker.nextNode();
  }

  const joined = lines.join("\n");
  const totalTextChars = joined.length;
  if (totalTextChars <= maxChars) {
    return { textExcerpt: joined, textTruncated: false, totalTextChars };
  }
  return {
    textExcerpt: joined.slice(0, maxChars),
    textTruncated: true,
    totalTextChars,
  };
}

export function buildFrameSnapshot(
  doc: Document,
  options: {
    frameId: number;
    framePrefix: string;
    isTopFrame: boolean;
    url: string;
    refRegistry: Map<string, WeakRef<Element>>;
    maxElements?: number;
    maxTextChars?: number;
  },
): FrameSnapshot {
  const maxElements = options.maxElements ?? 120;
  const maxTextChars = options.maxTextChars ?? 6000;
  options.refRegistry.clear();

  const headings: string[] = [];
  for (const heading of doc.querySelectorAll("h1, h2, h3, [role='heading']")) {
    if (!isElementVisible(heading)) continue;
    const text = normalizeText(heading.textContent, 120);
    if (text && headings.length < 20) headings.push(text);
  }

  const elements: SnapshotElement[] = [];
  let totalInteractiveCount = 0;

  if (doc.body) {
    const allElements = doc.body.querySelectorAll("*");
    for (const element of allElements) {
      if (!isInteractiveElement(element) || !isElementVisible(element)) continue;
      totalInteractiveCount += 1;
      if (elements.length >= maxElements) continue;

      const ref = `${options.framePrefix}e${elements.length + 1}`;
      options.refRegistry.set(ref, new WeakRef(element));

      const role = resolveRole(element);
      const name = resolveAccessibleName(element);
      const value = extractElementValue(element);
      const placeholder = normalizeText(element.getAttribute("placeholder"), 80) || undefined;
      const href =
        element instanceof HTMLAnchorElement && element.getAttribute("href")
          ? normalizeText(element.getAttribute("href"), 140)
          : undefined;

      const checked =
        element instanceof HTMLInputElement && (element.type === "checkbox" || element.type === "radio")
          ? element.checked
          : element.getAttribute("aria-checked") === "true"
            ? true
            : element.getAttribute("aria-checked") === "false"
              ? false
              : undefined;

      const disabled =
        ("disabled" in element && Boolean((element as HTMLButtonElement).disabled)) ||
        element.getAttribute("aria-disabled") === "true"
          ? true
          : undefined;

      const expandedAttr = element.getAttribute("aria-expanded");
      const expanded = expandedAttr === "true" ? true : expandedAttr === "false" ? false : undefined;

      elements.push({
        ref,
        role,
        tag: element.tagName.toLowerCase(),
        name,
        ...(value !== undefined ? { value } : {}),
        ...(checked !== undefined ? { checked } : {}),
        ...(disabled ? { disabled } : {}),
        ...(expanded !== undefined ? { expanded } : {}),
        ...(placeholder && placeholder !== name ? { placeholder } : {}),
        ...(href ? { href } : {}),
      });
    }
  }

  const { textExcerpt, textTruncated, totalTextChars } = extractVisibleText(doc, maxTextChars);
  const selection = normalizeText(doc.getSelection?.()?.toString(), 400) || undefined;

  return {
    frameId: options.frameId,
    framePrefix: options.framePrefix,
    isTopFrame: options.isTopFrame,
    url: options.url,
    title: doc.title ?? "",
    headings,
    elements,
    totalInteractiveCount,
    textExcerpt,
    textTruncated,
    totalTextChars,
    ...(selection ? { selection } : {}),
  };
}

export function formatSnapshotForAgent(
  frames: readonly FrameSnapshot[],
  meta: {
    siteName: string;
    apiBasePath: string;
    authType: string;
    authPresent: boolean;
  },
): string {
  const lines: string[] = [
    `Site: ${meta.siteName}`,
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
    if (frame.headings.length > 0) lines.push(`Headings: ${frame.headings.join(" | ")}`);
    if (frame.selection) lines.push(`Selection: ${frame.selection}`);

    lines.push(
      `Interactive elements (${frame.elements.length}/${frame.totalInteractiveCount}):`,
    );
    for (const el of frame.elements) {
      const attrs: string[] = [];
      if (el.value !== undefined) attrs.push(`value=${JSON.stringify(el.value)}`);
      if (el.checked !== undefined) attrs.push(`checked=${el.checked}`);
      if (el.disabled) attrs.push("disabled");
      if (el.expanded !== undefined) attrs.push(`expanded=${el.expanded}`);
      if (el.placeholder) attrs.push(`placeholder=${JSON.stringify(el.placeholder)}`);
      if (el.href) attrs.push(`href=${JSON.stringify(el.href)}`);
      const label = el.name ? ` ${JSON.stringify(el.name)}` : "";
      const suffix = attrs.length > 0 ? ` [${attrs.join(", ")}]` : "";
      lines.push(`  @${el.ref} ${el.role}${label}${suffix}`);
    }
    if (frame.totalInteractiveCount > frame.elements.length) {
      lines.push(
        `  ... +${frame.totalInteractiveCount - frame.elements.length} more interactive elements omitted`,
      );
    }

    if (frame.textExcerpt) {
      lines.push("Visible text:");
      lines.push(frame.textExcerpt);
      if (frame.textTruncated) {
        lines.push(
          `[Truncated visible text: showing ${frame.textExcerpt.length} of ${frame.totalTextChars} chars]`,
        );
      }
    }
  }

  return lines.join("\n");
}
