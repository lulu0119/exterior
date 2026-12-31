import { describe, expect, it } from "vitest";
import {
  clickElement,
  resolveTargetElement,
  selectElementOption,
  typeIntoElement,
} from "./actions";
import { buildFrameSnapshot, formatSnapshotForAgent } from "./snapshot";

describe("accessibility snapshot and DOM actions", () => {
  it("builds refs for visible interactive elements, hides invisible nodes, and masks passwords", () => {
    document.title = "Ticket #1024";
    document.body.innerHTML = `
      <main>
        <h1>Ticket #1024</h1>
        <label for="reply-box">Reply Message</label>
        <textarea id="reply-box"></textarea>
        <input type="password" aria-label="Secret" value="supersecret" />
        <button id="send-btn">Send Reply</button>
        <button style="display: none">Hidden Action</button>
        <select aria-label="Status">
          <option value="open">Open</option>
          <option value="closed">Closed</option>
        </select>
        <div id="rich" contenteditable="true" aria-label="Rich Editor"></div>
      </main>
    `;

    const refs = new Map<string, WeakRef<Element>>();
    const snap = buildFrameSnapshot(document, {
      frameId: 0,
      framePrefix: "f0",
      isTopFrame: true,
      url: "https://admin.example.test/admin/ticket/1024",
      refRegistry: refs,
    });

    expect(snap.headings).toEqual(["Ticket #1024"]);
    expect(snap.elements.map((el) => `${el.ref}:${el.role}:${el.name}`)).toEqual([
      "f0e1:textbox:Reply Message",
      "f0e2:textbox:Secret",
      "f0e3:button:Send Reply",
      "f0e4:combobox:Status",
      "f0e5:textbox:Rich Editor",
    ]);
    expect(snap.elements[1]!.value).toBe("••••••");

    const textarea = resolveTargetElement(document, refs, "@f0e1") as HTMLTextAreaElement;
    let inputFired = false;
    textarea.addEventListener("input", () => {
      inputFired = true;
    });
    typeIntoElement(textarea, { text: "Issue traced to firewall rule.", clear: true, submit: false });
    expect(textarea.value).toBe("Issue traced to firewall rule.");
    expect(inputFired).toBe(true);

    const rich = resolveTargetElement(document, refs, "f0e5") as HTMLElement;
    typeIntoElement(rich, { text: "Draft note", clear: true });
    expect(rich.textContent).toBe("Draft note");

    const select = resolveTargetElement(document, refs, "f0e4") as HTMLSelectElement;
    selectElementOption(select, { label: "Closed" });
    expect(select.value).toBe("closed");

    let clicked = false;
    const button = resolveTargetElement(document, refs, "f0e3");
    button.addEventListener("click", () => {
      clicked = true;
    });
    clickElement(button);
    expect(clicked).toBe(true);

    const formatted = formatSnapshotForAgent([snap], {
      siteName: "Console Staging",
      apiBasePath: "/admin/v1",
      authType: "local-storage-bearer",
      authPresent: true,
    });
    expect(formatted).toContain("@f0e1 textbox \"Reply Message\"");
    expect(formatted).toContain("credential present");
  });
});
