import { expect, test } from "vitest";
import { resizeSidebarWidth, sidebarDragResizes, sidebarMaxWidth } from "./sidebar-width.js";

test("dragging the left edge widens and narrows within the pane limits", () => {
  expect(resizeSidebarWidth(256, 120, "left", sidebarMaxWidth(1440))).toBe(376);
  expect(resizeSidebarWidth(256, -120, "left", sidebarMaxWidth(1440))).toBe(192);
  expect(resizeSidebarWidth(600, 80, "left", sidebarMaxWidth(1440))).toBe(640);
});

test("dragging the right edge moves the opposite way", () => {
  expect(resizeSidebarWidth(256, -80, "right", sidebarMaxWidth(1440))).toBe(336);
});

test("a narrow window keeps room for the main pane", () => {
  expect(sidebarMaxWidth(800)).toBe(480);
  expect(sidebarMaxWidth(400)).toBe(192);
});

test("a click-sized movement is not a resize", () => {
  expect(sidebarDragResizes(3)).toBe(false);
  expect(sidebarDragResizes(-3)).toBe(false);
  expect(sidebarDragResizes(4)).toBe(true);
});
