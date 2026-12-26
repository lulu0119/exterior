import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test, vi } from "vitest";
import type { WebSocket } from "ws";
import { heartbeat } from "./heartbeat.js";

function fakeWs(readyState = 1) {
  const emitter = new EventEmitter();
  let pings = 0;
  let terminated = false;
  const ws = Object.assign(emitter, {
    readyState,
    ping() {
      pings += 1;
    },
    terminate() {
      terminated = true;
    },
  });
  return {
    socket: ws as unknown as WebSocket,
    setReadyState(state: number) {
      ws.readyState = state;
    },
    pings: () => pings,
    terminated: () => terminated,
  };
}

test("heartbeat skips ping when not open, stops when closed, and terminates unanswered open sockets", () => {
  vi.useFakeTimers();
  try {
    const fake = fakeWs(0);
    const stop = heartbeat(fake.socket, 100);
    vi.advanceTimersByTime(150);
    assert.equal(fake.pings(), 0);
    fake.setReadyState(1);
    vi.advanceTimersByTime(100);
    assert.equal(fake.pings(), 1);
    fake.setReadyState(3);
    vi.advanceTimersByTime(500);
    assert.equal(fake.pings(), 1);
    assert.equal(fake.terminated(), false);
    stop();

    const silent = fakeWs(1);
    let silentCalls = 0;
    heartbeat(silent.socket, 100, () => {
      silentCalls += 1;
    });
    vi.advanceTimersByTime(100);
    assert.equal(silent.pings(), 1);
    assert.equal(silent.terminated(), false);
    vi.advanceTimersByTime(100);
    assert.equal(silentCalls, 1);
    assert.equal(silent.terminated(), true);
  } finally {
    vi.useRealTimers();
  }
});
