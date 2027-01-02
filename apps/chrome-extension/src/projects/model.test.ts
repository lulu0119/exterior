import { describe, expect, it } from "vitest";
import {
  findProjectByCwd,
  normalizeProjectPath,
  projectNameFromPath,
  resolveProjectGroups,
} from "./model";

describe("project model", () => {
  it("normalizes Windows and POSIX paths consistently", () => {
    expect(normalizeProjectPath("C:\\Users\\Dev\\Project\\")).toBe("c:/users/dev/project");
    expect(normalizeProjectPath("c:/users/dev/project/")).toBe("c:/users/dev/project");
    expect(normalizeProjectPath("/workspace/api/")).toBe("/workspace/api");
  });

  it("extracts readable project names from paths", () => {
    expect(projectNameFromPath("C:\\Users\\Dev\\acme-api\\")).toBe("acme-api");
    expect(projectNameFromPath("/workspace/web-app")).toBe("web-app");
    expect(projectNameFromPath("")).toBe("Workspace");
  });

  it("groups ACP sessions under saved, default, and discovered projects", () => {
    const saved = [
      { id: "p1", name: "Backend", cwd: "C:\\Repos\\backend" },
      { id: "p2", name: "Frontend", cwd: "C:\\Repos\\frontend" },
    ];
    const sessions = [
      { sessionId: "s1", cwd: "c:/repos/backend/", title: "Fix billing" },
      { sessionId: "s2", cwd: "C:\\Repos\\other-tool", title: "CLI update" },
    ];

    const groups = resolveProjectGroups(saved, sessions, "C:\\Repos\\default-ws");

    expect(groups.map((g) => g.name)).toEqual(["Backend", "Frontend", "default-ws", "other-tool"]);
    expect(groups[0]!.isSaved).toBe(true);
    expect(groups[0]!.sessions.map((s) => s.sessionId)).toEqual(["s1"]);
    expect(groups[1]!.sessions).toEqual([]);
    expect(groups[2]!.isDeviceDefault).toBe(true);
    expect(groups[2]!.isSaved).toBe(false);
    expect(groups[3]!.sessions.map((s) => s.sessionId)).toEqual(["s2"]);
    expect(findProjectByCwd(saved, "c:/repos/backend")?.id).toBe("p1");
  });
});
