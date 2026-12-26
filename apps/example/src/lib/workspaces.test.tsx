import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, test } from "vitest";
import { useWorkspaces } from "./workspaces";

describe("useWorkspaces", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  test("reloads storage key on device or agent change without overwriting the next key", () => {
    window.localStorage.setItem(
      "exterior.workspaces.device-a.claude",
      JSON.stringify(["/repo/alpha"]),
    );
    window.localStorage.setItem(
      "exterior.workspaces.device-b.codex",
      JSON.stringify(["/repo/beta"]),
    );

    const { result, rerender } = renderHook(
      ({ deviceId, agentName }) => useWorkspaces(deviceId, agentName),
      { initialProps: { deviceId: "device-a", agentName: "claude" } },
    );

    expect(result.current.workspaces).toEqual(["/repo/alpha"]);

    rerender({ deviceId: "device-b", agentName: "codex" });
    expect(result.current.workspaces).toEqual(["/repo/beta"]);
    expect(
      JSON.parse(window.localStorage.getItem("exterior.workspaces.device-b.codex") ?? "[]"),
    ).toEqual(["/repo/beta"]);

    act(() => {
      result.current.add("/repo/gamma");
    });

    expect(result.current.workspaces).toEqual(["/repo/beta", "/repo/gamma"]);
    expect(
      JSON.parse(window.localStorage.getItem("exterior.workspaces.device-a.claude") ?? "[]"),
    ).toEqual(["/repo/alpha"]);
    expect(
      JSON.parse(window.localStorage.getItem("exterior.workspaces.device-b.codex") ?? "[]"),
    ).toEqual(["/repo/beta", "/repo/gamma"]);
  });
});
