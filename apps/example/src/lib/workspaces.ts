import { useCallback, useRef, useSyncExternalStore } from "react";

export function isAbsolutePath(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");
}

export function folderName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  if (trimmed === "") return path;
  const parts = trimmed.split(/[\\/]/);
  return parts.at(-1) || path;
}

export function addWorkspace(list: readonly string[], path: string): string[] {
  const trimmed = path.trim();
  if (!isAbsolutePath(trimmed) || list.includes(trimmed)) return [...list];
  return [...list, trimmed];
}

export function removeWorkspace(list: readonly string[], path: string): string[] {
  return list.filter((item) => item !== path);
}

function storageKey(deviceId: string, agentName: string): string {
  return `exterior.workspaces.${deviceId}.${agentName}`;
}

function readRawWorkspaces(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function parseStoredWorkspaces(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string" && isAbsolutePath(item))
      : [];
  } catch {
    return [];
  }
}

const listeners = new Set<() => void>();

function subscribeWorkspaces(onStoreChange: () => void): () => void {
  listeners.add(onStoreChange);
  window.addEventListener("storage", onStoreChange);
  return () => {
    listeners.delete(onStoreChange);
    window.removeEventListener("storage", onStoreChange);
  };
}

function writeStoredWorkspaces(key: string, workspaces: readonly string[]): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(workspaces));
  } catch {}
  for (const listener of listeners) {
    listener();
  }
}

export function useWorkspaces(
  deviceId: string,
  agentName: string,
): {
  workspaces: string[];
  add(path: string): void;
  remove(path: string): void;
} {
  const key = storageKey(deviceId, agentName);
  const snapshotRef = useRef<{ key: string; raw: string | null; workspaces: string[] } | null>(
    null,
  );

  const getSnapshot = useCallback(() => {
    const raw = readRawWorkspaces(key);
    const cached = snapshotRef.current;
    if (cached && cached.key === key && cached.raw === raw) {
      return cached.workspaces;
    }
    const workspaces = parseStoredWorkspaces(raw);
    snapshotRef.current = { key, raw, workspaces };
    return workspaces;
  }, [key]);

  const workspaces = useSyncExternalStore(subscribeWorkspaces, getSnapshot);

  const add = useCallback(
    (path: string) => {
      const current = parseStoredWorkspaces(readRawWorkspaces(key));
      writeStoredWorkspaces(key, addWorkspace(current, path));
    },
    [key],
  );

  const remove = useCallback(
    (path: string) => {
      const current = parseStoredWorkspaces(readRawWorkspaces(key));
      writeStoredWorkspaces(key, removeWorkspace(current, path));
    },
    [key],
  );

  return { workspaces, add, remove };
}
