import type { CodemodeTool } from "@earendil-works/pi-codemode/portable";

const TIMER_GLOBAL = "__exterior_timer";

const TIMER_SETUP = `(() => {
  const active = new Map();
  let nextId = 0;
  function normalizeDelay(delay) {
    const ms = Number(delay);
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  }
  Object.assign(globalThis, {
    setTimeout(callback, delay = 0, ...args) {
      if (typeof callback !== "function") throw new TypeError("setTimeout requires a callback function.");
      const id = ++nextId;
      active.set(id, () => callback(...args));
      void globalThis.${TIMER_GLOBAL}({ op: "set", id, delay: normalizeDelay(delay) }).then(
        (fired) => {
          const fn = active.get(id);
          active.delete(id);
          if (fired && fn) fn();
        },
        () => {
          active.delete(id);
        },
      );
      return id;
    },
    clearTimeout(id) {
      if (active.delete(id)) {
        void globalThis.${TIMER_GLOBAL}({ op: "clear", id }).catch(() => {});
      }
    },
  });
})();`;

export type SandboxTimerRuntime = {
  globals: CodemodeTool[];
  setup: string;
  close(): void;
};

/**
 * Host-backed `setTimeout` and `clearTimeout` for a QuickJS Code Mode run.
 * Clearing a timer settles its pending host wait immediately so Pi's stalled
 * check stays accurate and no host timers leak.
 */
export function createSandboxTimers(runSignal?: AbortSignal): SandboxTimerRuntime {
  const lifetime = new AbortController();
  const timers = new Map<number, () => void>();

  const tool: CodemodeTool = {
    name: TIMER_GLOBAL,
    execute(input, { signal }) {
      const combined = runSignal
        ? AbortSignal.any([lifetime.signal, runSignal, signal])
        : AbortSignal.any([lifetime.signal, signal]);
      combined.throwIfAborted();
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        throw new TypeError("Invalid timer request.");
      }
      const { op, id, delay } = input as { op?: unknown; id?: unknown; delay?: unknown };
      if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
        throw new TypeError("Invalid timer ID.");
      }
      if (op === "clear") {
        timers.get(id)?.();
        return null;
      }
      if (op !== "set") {
        throw new TypeError("Invalid timer operation.");
      }
      if (typeof delay !== "number" || !Number.isFinite(delay) || delay < 0) {
        throw new TypeError("Invalid timer delay.");
      }
      return new Promise<boolean>((resolve, reject) => {
        const cleanup = () => {
          timers.delete(id);
          combined.removeEventListener("abort", onAbort);
        };
        const onAbort = () => {
          clearTimeout(handle);
          cleanup();
          reject(combined.reason);
        };
        const handle = setTimeout(() => {
          cleanup();
          resolve(true);
        }, delay);
        timers.set(id, () => {
          clearTimeout(handle);
          cleanup();
          resolve(false);
        });
        combined.addEventListener("abort", onAbort, { once: true });
      });
    },
  };

  return {
    globals: [tool],
    setup: TIMER_SETUP,
    close() {
      lifetime.abort();
      for (const cancel of [...timers.values()]) cancel();
      timers.clear();
    },
  };
}

/** Evaluates setup scripts in the VM before running `code` inside an async function body. */
export function composeSandboxCode(code: string, setup: readonly string[]): string {
  if (setup.length === 0) return code;
  return `${setup.join("\n")}\nreturn await (async () => {\n${code}\n})();`;
}
