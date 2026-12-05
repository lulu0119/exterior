import {
  RemoteCodemodeSandbox,
  type CodemodeExecuteOptions,
  type CodemodeSandboxBaseOptions,
  type CodemodeTool,
} from "@earendil-works/pi-codemode/portable";
import { defineInvoke, defineInvokeHandler } from "@moeru/eventa";
import { createContext } from "@moeru/eventa/adapters/webworkers";

import { exchangeEvent, executeEvent } from "./protocol.js";
import { composeSandboxCode, createSandboxTimers } from "./timers.js";

export type BrowserExecution = CodemodeExecuteOptions & {
  globals?: CodemodeTool[];
  /** Scripts evaluated in the VM before `code` runs. */
  setup?: readonly string[];
  /** Provide `setTimeout` and `clearTimeout` in the QuickJS VM. Defaults to the sandbox option (true). */
  timers?: boolean;
};

export interface BrowserCodeModeOptions extends CodemodeSandboxBaseOptions {
  /** Construct a fresh module worker from the Code Mode worker entry. */
  createWorker(): Worker;
  /** Scripts evaluated in the VM before every run. */
  setup?: readonly string[];
  /** Provide `setTimeout` and `clearTimeout` in the QuickJS VM. Defaults to true. */
  timers?: boolean;
}

/** Pi runs each script in a disposable browser worker and calls tools on this thread. */
export function createBrowserCodeModeSandbox({
  createWorker,
  setup: defaultSetup = [],
  timers: defaultTimers = true,
  ...options
}: BrowserCodeModeOptions) {
  const lifetime = new AbortController();

  async function run({ code, globals = [], setup = [], timers = defaultTimers, ...execution }: BrowserExecution & { code: string }) {
    const signal = execution.signal
      ? AbortSignal.any([lifetime.signal, execution.signal])
      : lifetime.signal;
    const timerRuntime = timers ? createSandboxTimers(signal) : undefined;
    const combinedSetup = [...(timerRuntime ? [timerRuntime.setup] : []), ...defaultSetup, ...setup];
    let disposeWorker: (() => void) | undefined;
    const sandbox = new RemoteCodemodeSandbox({
      ...options,
      globals: [...(options.globals ?? []), ...(timerRuntime ? timerRuntime.globals : []), ...globals],
      remote: () => ({
        async execute(request, exchange) {
          signal.throwIfAborted();
          const worker = createWorker();
          const { context } = createContext(worker);
          const workerLifetime = new AbortController();
          defineInvokeHandler(context, exchangeEvent, exchange);
          disposeWorker = () => {
            worker.terminate();
            workerLifetime.abort();
          };
          await defineInvoke(context, executeEvent)(request, { signal: workerLifetime.signal });
        },
      }),
    });
    try {
      return await sandbox.execute(composeSandboxCode(code, combinedSetup), { ...execution, signal });
    } finally {
      // Pi settles the host at the deadline. Termination also preempts a worker
      // computing synchronously without making a tool call.
      timerRuntime?.close();
      disposeWorker?.();
      await sandbox.close();
    }
  }

  return {
    run,
    execute(code: string, execution: BrowserExecution = {}) {
      return run({ ...execution, code });
    },
    close() {
      lifetime.abort();
    },
  };
}
