export function resolveTargetElement(
  doc: Document,
  refRegistry: Map<string, WeakRef<Element>>,
  ref?: string,
  selector?: string,
): Element {
  if (ref) {
    const cleanRef = ref.replace(/^@/, "");
    const found = refRegistry.get(cleanRef)?.deref();
    if (found && found.isConnected) return found;
    throw new Error(
      `Element ref "${ref}" is missing or stale. Call browser_snapshot again to refresh refs.`,
    );
  }
  if (selector) {
    const found = doc.querySelector(selector);
    if (found) return found;
    throw new Error(`No element matched selector "${selector}".`);
  }
  throw new Error("Either ref or selector is required.");
}

function focusElement(element: Element): void {
  if (element instanceof HTMLElement) {
    element.scrollIntoView?.({ block: "center", inline: "center", behavior: "instant" });
    element.focus?.();
  }
}

export function clickElement(element: Element, options?: { doubleClick?: boolean }): string {
  focusElement(element);
  const init: MouseEventInit = { bubbles: true, cancelable: true };
  element.dispatchEvent(new MouseEvent("mousedown", init));
  element.dispatchEvent(new MouseEvent("mouseup", init));
  if (element instanceof HTMLElement) {
    element.click();
  } else {
    element.dispatchEvent(new MouseEvent("click", init));
  }
  if (options?.doubleClick) {
    element.dispatchEvent(new MouseEvent("dblclick", init));
  }
  return `Clicked <${element.tagName.toLowerCase()}>.`;
}

function setNativeValue(element: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const prototype =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
  if (descriptor?.set) {
    descriptor.set.call(element, value);
  } else {
    element.value = value;
  }
}

export function typeIntoElement(
  element: Element,
  options: { text: string; clear?: boolean; submit?: boolean },
): string {
  focusElement(element);
  const clear = options.clear ?? true;

  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
    const nextValue = clear ? options.text : `${element.value}${options.text}`;
    setNativeValue(element, nextValue);
    element.dispatchEvent(new Event("input", { bubbles: true, cancelable: true }));
    element.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
    if (options.submit) {
      pressKeyOnElement(element, "Enter");
      element.form?.requestSubmit?.();
    }
    return `Updated <${element.tagName.toLowerCase()}> (${nextValue.length} chars).`;
  }

  if (
    element instanceof HTMLElement &&
    (element.isContentEditable || element.getAttribute("contenteditable") === "true")
  ) {
    const nextText = clear ? options.text : `${element.textContent ?? ""}${options.text}`;
    element.textContent = nextText;
    element.dispatchEvent(new Event("input", { bubbles: true, cancelable: true }));
    element.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
    if (options.submit) {
      pressKeyOnElement(element, "Enter");
    }
    return `Updated editable element (${nextText.length} chars).`;
  }

  throw new Error(
    `Element <${element.tagName.toLowerCase()}> is not a text input, textarea, or contenteditable field.`,
  );
}

export function selectElementOption(
  element: Element,
  options: { value?: string; label?: string },
): string {
  if (!(element instanceof HTMLSelectElement)) {
    throw new Error(`Element <${element.tagName.toLowerCase()}> is not a <select> element.`);
  }
  focusElement(element);

  const match = Array.from(element.options).find((option) => {
    if (options.value !== undefined && option.value === options.value) return true;
    if (options.label !== undefined && option.textContent?.trim() === options.label.trim()) return true;
    return false;
  });

  if (!match) {
    throw new Error("No matching option found in <select>.");
  }

  element.value = match.value;
  element.dispatchEvent(new Event("input", { bubbles: true }));
  element.dispatchEvent(new Event("change", { bubbles: true }));
  return `Selected "${match.textContent?.trim() || match.value}".`;
}

export function pressKeyOnElement(element: Element, key: string): string {
  focusElement(element);
  const init: KeyboardEventInit = { key, bubbles: true, cancelable: true };
  element.dispatchEvent(new KeyboardEvent("keydown", init));
  element.dispatchEvent(new KeyboardEvent("keypress", init));
  element.dispatchEvent(new KeyboardEvent("keyup", init));
  return `Pressed key "${key}".`;
}

export function scrollTarget(
  doc: Document,
  element: Element | undefined,
  direction: "up" | "down" | "left" | "right" | "top" | "bottom",
  amount = 500,
): string {
  const win = doc.defaultView;
  if (element) {
    if (direction === "top") element.scrollTop = 0;
    else if (direction === "bottom") element.scrollTop = element.scrollHeight;
    else if (direction === "up") element.scrollTop -= amount;
    else if (direction === "down") element.scrollTop += amount;
    else if (direction === "left") element.scrollLeft -= amount;
    else if (direction === "right") element.scrollLeft += amount;
    return `Scrolled <${element.tagName.toLowerCase()}> ${direction}.`;
  }

  if (win) {
    if (direction === "top") win.scrollTo({ top: 0 });
    else if (direction === "bottom") win.scrollTo({ top: doc.documentElement.scrollHeight });
    else if (direction === "up") win.scrollBy({ top: -amount });
    else if (direction === "down") win.scrollBy({ top: amount });
    else if (direction === "left") win.scrollBy({ left: -amount });
    else if (direction === "right") win.scrollBy({ left: amount });
  }
  return `Scrolled window ${direction}.`;
}

export async function waitForPageCondition(
  doc: Document,
  options: { text?: string; selector?: string; timeoutMs?: number },
): Promise<string> {
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 5000, 100), 30_000);
  const deadline = Date.now() + timeoutMs;

  if (!options.text && !options.selector) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(timeoutMs, 10_000)));
    return `Waited ${timeoutMs}ms.`;
  }

  while (Date.now() <= deadline) {
    const selectorOk = options.selector ? Boolean(doc.querySelector(options.selector)) : true;
    const textOk = options.text ? (doc.body?.textContent ?? "").includes(options.text) : true;
    if (selectorOk && textOk) {
      return "Wait condition matched.";
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  throw new Error(`Timed out after ${timeoutMs}ms waiting for page condition.`);
}
