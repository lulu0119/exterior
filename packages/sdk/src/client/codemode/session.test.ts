import type { CodemodeResult } from "@earendil-works/pi-codemode/portable";
import { describe, expect, it, vi } from "vitest";

import { createCodeModeSession } from "./session.js";

const ok = (set: Record<string, unknown> = {}, del: string[] = []): CodemodeResult => ({
  calls: [],
  ok: true,
  output: [],
  storeWrites: { delete: del, set },
  value: undefined,
});

describe("createCodeModeSession", () => {
  it("commits store writes across successful runs and clears them on reset", async () => {
    const runner = vi.fn<Parameters<typeof createCodeModeSession>[0]["run"]>();
    const session = createCodeModeSession({ run: runner });

    runner.mockResolvedValueOnce(ok({ a: 1, b: 2 }));
    await session.run({ code: "store('a', 1)", signal: new AbortController().signal, timeoutMs: 1000 });
    expect(session.store()).toEqual({ a: 1, b: 2 });

    runner.mockResolvedValueOnce(ok({ c: 3 }, ["a"]));
    await session.run({ code: "store('c', 3)", signal: new AbortController().signal, timeoutMs: 1000 });
    expect(runner.mock.calls[1][0].store).toEqual({ a: 1, b: 2 });
    expect(session.store()).toEqual({ b: 2, c: 3 });

    session.reset();
    expect(session.store()).toEqual({});
  });

  it("rejects overlapping calls and converts aborted successes into canceled results", async () => {
    let finish!: (result: CodemodeResult) => void;
    const session = createCodeModeSession({
      run: () => new Promise<CodemodeResult>((resolve) => { finish = resolve; }),
    });

    const first = session.run({ code: "await slow()", signal: new AbortController().signal, timeoutMs: 1000 });
    await expect(
      session.run({ code: "return 1", signal: new AbortController().signal, timeoutMs: 1000 }),
    ).rejects.toThrow("Another execution is running.");

    session.cancel();
    finish(ok({ leaked: true }));

    expect(await first).toMatchObject({
      error: { kind: "aborted", message: "Script canceled." },
      ok: false,
    });
    expect(session.store()).toEqual({});
  });
});
