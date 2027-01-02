import type { SessionInfo } from "@agentclientprotocol/sdk";
import { z } from "zod";

export const ProjectConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  cwd: z.string().min(1),
});

export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;

export const ProjectConfigListSchema = z.array(ProjectConfigSchema);

export type ProjectGroup = {
  id: string;
  name: string;
  cwd: string;
  isSaved: boolean;
  isDeviceDefault: boolean;
  sessions: SessionInfo[];
};

export function normalizeProjectPath(cwd: string): string {
  const trimmed = cwd.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (!trimmed) return "";
  if (/^[a-z]:/i.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  return trimmed;
}

export function projectNameFromPath(cwd: string): string {
  const normalized = cwd.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized) return "Workspace";
  const segments = normalized.split("/").filter(Boolean);
  return segments.at(-1) ?? normalized;
}

export function createProjectConfig(cwd: string, name?: string): ProjectConfig {
  const trimmedCwd = cwd.trim();
  return {
    id: `proj-${crypto.randomUUID().slice(0, 8)}`,
    name: name?.trim() || projectNameFromPath(trimmedCwd),
    cwd: trimmedCwd,
  };
}

export function findProjectByCwd(
  projects: readonly ProjectConfig[],
  cwd: string,
): ProjectConfig | undefined {
  const target = normalizeProjectPath(cwd);
  if (!target) return undefined;
  return projects.find((project) => normalizeProjectPath(project.cwd) === target);
}

export function upsertProject(
  projects: readonly ProjectConfig[],
  project: ProjectConfig,
): { projects: ProjectConfig[]; activeProjectId: string } {
  const existing = findProjectByCwd(projects, project.cwd);
  if (existing) {
    return {
      projects: projects.map((item) =>
        item.id === existing.id ? { ...existing, name: project.name } : item,
      ),
      activeProjectId: existing.id,
    };
  }
  return {
    projects: [...projects, project],
    activeProjectId: project.id,
  };
}

export function removeProject(
  projects: readonly ProjectConfig[],
  projectId: string,
  activeProjectId: string,
): { projects: ProjectConfig[]; activeProjectId: string } {
  const nextProjects = projects.filter((item) => item.id !== projectId);
  return {
    projects: nextProjects,
    activeProjectId: activeProjectId === projectId ? (nextProjects[0]?.id ?? "") : activeProjectId,
  };
}

export function resolveProjectGroups(
  projects: readonly ProjectConfig[],
  sessions: readonly SessionInfo[],
  deviceDefaultCwd?: string,
): ProjectGroup[] {
  const byPath = new Map<string, ProjectGroup>();
  const groups: ProjectGroup[] = [];
  const defaultNorm = normalizeProjectPath(deviceDefaultCwd ?? "");

  for (const project of projects) {
    const key = normalizeProjectPath(project.cwd);
    if (!key || byPath.has(key)) continue;
    const group: ProjectGroup = {
      id: project.id,
      name: project.name,
      cwd: project.cwd,
      isSaved: true,
      isDeviceDefault: key === defaultNorm,
      sessions: [],
    };
    byPath.set(key, group);
    groups.push(group);
  }

  if (deviceDefaultCwd?.trim() && defaultNorm && !byPath.has(defaultNorm)) {
    const group: ProjectGroup = {
      id: `discovered:${defaultNorm}`,
      name: projectNameFromPath(deviceDefaultCwd),
      cwd: deviceDefaultCwd.trim(),
      isSaved: false,
      isDeviceDefault: true,
      sessions: [],
    };
    byPath.set(defaultNorm, group);
    groups.push(group);
  }

  for (const session of sessions) {
    const rawCwd = session.cwd?.trim() || deviceDefaultCwd?.trim() || "";
    const key = normalizeProjectPath(rawCwd) || "__default__";
    let group = byPath.get(key);
    if (!group) {
      group = {
        id: `discovered:${key}`,
        name: projectNameFromPath(rawCwd),
        cwd: rawCwd,
        isSaved: false,
        isDeviceDefault: false,
        sessions: [],
      };
      byPath.set(key, group);
      groups.push(group);
    }
    group.sessions.push(session);
  }

  return groups;
}
