import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { describe, expect, it } from "vitest";

import { composeSandboxCode, createSandboxTimers } from "./timers.js";

describe("createSandboxTimers", () => {
  it("runs setTimeout callbacks with arguments in QuickJS", async () => {
    const timers = createSandboxTimers();
    const sandbox = new CodemodeSandbox({ globals: timers.globals, tools: [] });
    try {
      const code = composeSandboxCode(`
        const value = await new Promise((resolve) => {
          setTimeout((a, b) => resolve(a + b), 15, 20, 22);
        });
        return value;
      `, [timers.setup]);
      const result = await sandbox.execute(code);
      expect(result).toMatchObject({ ok: true, value: 42 });
    } finally {
      timers.close();
      await sandbox.close();
    }
  });

  it("cancels host timers immediately on clearTimeout without stalling", async () => {
    const timers = createSandboxTimers();
    const sandbox = new CodemodeSandbox({ globals: timers.globals, tools: [] });
    try {
      const started = Date.now();
      const code = composeSandboxCode(`
        let fired = false;
        const slow = setTimeout(() => { fired = true; }, 60_000);
        clearTimeout(slow);
        await new Promise((resolve) => setTimeout(resolve, 10));
        return fired;
      `, [timers.setup]);
      const result = await sandbox.execute(code, { timeoutMs: 2_000 });
      expect(result).toMatchObject({ ok: true, value: false });
      expect(Date.now() - started).toBeLessThan(1_500);
    } finally {
      timers.close();
      await sandbox.close();
    }
  });

  it("aborts a pending host timer when the run signal cancels", async () => {
    const controller = new AbortController();
    const timers = createSandboxTimers(controller.signal);
    const [binding] = timers.globals;
    const pending = binding.execute({ delay: 60_000, id: 1, op: "set" }, { signal: controller.signal });
    const rejected = expect(pending).rejects.toThrow();
    controller.abort();
    await rejected;
    timers.close();
  });

  it("evaluates setup scripts before user code while keeping top-level return", async () => {
    const sandbox = new CodemodeSandbox({ tools: [] });
    try {
      const code = composeSandboxCode(`return helper(21);`, [`const helper = (n) => n * 2;`]);
      const result = await sandbox.execute(code);
      expect(result).toMatchObject({ ok: true, value: 42 });
    } finally {
      await sandbox.close();
    }
  });
});
