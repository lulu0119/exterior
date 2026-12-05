import type { CodemodeResult } from "@earendil-works/pi-codemode/portable";
import type { CodeModeRequest } from "./mcp.js";

export type CodeModeSessionOptions = {
  /** Execute one script with the session's current JSON store and combined abort signal. */
  run(request: CodeModeRequest & { store: Record<string, unknown> }): Promise<CodemodeResult>;
};

export type CodeModeSession = {
  /** Run one script in this session. Rejects if another execution is already running. */
  run(request: CodeModeRequest): Promise<CodemodeResult>;
  /** Abort the active execution without clearing the session store. */
  cancel(): void;
  /** Abort the active execution and clear the session store. */
  reset(): void;
  /** Read a shallow copy of the committed JSON store. */
  store(): Record<string, unknown>;
};

/**
 * Manages single-flight execution, cancellation race handling, and committed
 * `store/load` JSON state across Code Mode calls in one conversation or context.
 */
export function createCodeModeSession(options: CodeModeSessionOptions): CodeModeSession {
  let active: AbortController | undefined;
  let state: Record<string, unknown> = {};
  let generation = 0;

  async function run(request: CodeModeRequest): Promise<CodemodeResult> {
    if (active) throw new Error("Another execution is running.");
    const current = new AbortController();
    const runGeneration = generation;
    active = current;
    const signal = AbortSignal.any([current.signal, request.signal]);
    try {
      const completed = await options.run({ ...request, signal, store: { ...state } });
      const result: CodemodeResult = completed.ok && (signal.aborted || runGeneration !== generation)
        ? { calls: completed.calls, error: { kind: "aborted", message: "Script canceled." }, ok: false, output: completed.output }
        : completed;
      if (!result.ok) return result;
      const next = { ...state, ...result.storeWrites.set };
      for (const key of result.storeWrites.delete) delete next[key];
      state = next;
      return result;
    } finally {
      if (active === current) active = undefined;
    }
  }

  return {
    run,
    cancel() {
      active?.abort();
    },
    reset() {
      generation++;
      active?.abort();
      state = {};
    },
    store() {
      return { ...state };
    },
  };
}
