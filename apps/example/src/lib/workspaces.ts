import { useCallback, useState } from "react";

export function isAbsolutePath(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");
}

export function folderName(path: string): string {
  const segments = path.split(/[\\/]/).filter(Boolean);
  return segments.at(-1) ?? path;
}

export function addWorkspace(workspaces: readonly string[], path: string): string[] {
  return workspaces.includes(path) ? [...workspaces] : [...workspaces, path];
}

export function removeWorkspace(workspaces: readonly string[], path: string): string[] {
  return workspaces.filter((workspace) => workspace !== path);
}

function storageKey(deviceId: string, agentName: string): string {
  return `exterior.workspaces.${deviceId}.${agentName}`;
}

function readStoredWorkspaces(key: string): string[] {
  try {
    const stored = window.localStorage.getItem(key);
    const parsed: unknown = stored ? JSON.parse(stored) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && isAbsolutePath(item));
  } catch {
    return [];
  }
}

function writeStoredWorkspaces(key: string, workspaces: readonly string[]): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(workspaces));
  } catch {}
}

export function useWorkspaces(
  deviceId: string,
  agentName: string,
): {
  workspaces: readonly string[];
  add(path: string): void;
  remove(path: string): void;
} {
  const key = storageKey(deviceId, agentName);
  const [state, setState] = useState(() => ({
    key,
    workspaces: readStoredWorkspaces(key),
  }));

  if (state.key !== key) {
    setState({ key, workspaces: readStoredWorkspaces(key) });
  }

  const workspaces = state.key === key ? state.workspaces : readStoredWorkspaces(key);

  const add = useCallback(
    (path: string) => {
      setState((current) => {
        const base = current.key === key ? current.workspaces : readStoredWorkspaces(key);
        const next = addWorkspace(base, path);
        writeStoredWorkspaces(key, next);
        return { key, workspaces: next };
      });
    },
    [key],
  );

  const remove = useCallback(
    (path: string) => {
      setState((current) => {
        const base = current.key === key ? current.workspaces : readStoredWorkspaces(key);
        const next = removeWorkspace(base, path);
        writeStoredWorkspaces(key, next);
        return { key, workspaces: next };
      });
    },
    [key],
  );

  return { workspaces, add, remove };
}
