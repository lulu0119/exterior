import assert from "node:assert/strict";
import { test } from "vitest";
import { frameBytes } from "../index.js";
import { consumeAgentChunk, webSocketTextToAgentLine } from "./frames.js";

test("a web socket text frame becomes one agent line", () => {
  assert.equal(webSocketTextToAgentLine('{"jsonrpc":"2.0","id":1}'), '{"jsonrpc":"2.0","id":1}\n');
  assert.equal(webSocketTextToAgentLine('{"id":1}\n'), '{"id":1}\n');
  assert.equal(webSocketTextToAgentLine('{"id":1}\n{"id":2}'), undefined);
});

test("agent stdout becomes one frame per line, including a split chunk", () => {
  const first = consumeAgentChunk("", '{"id":1}\n{"id":');
  assert.deepEqual(first.frames, ['{"id":1}']);
  const second = consumeAgentChunk(first.pending, '2}\r\n');
  assert.deepEqual(second, { pending: "", frames: ['{"id":2}'], overflow: false });
});

test("an unfinished line past the UTF-8 byte cap is dropped even when UTF-16 length is below cap", () => {
  const consumed = consumeAgentChunk("", `{"id":1}\n${"x".repeat(frameBytes + 1)}`);
  assert.equal(consumed.overflow, true);
  assert.deepEqual(consumed.frames, ['{"id":1}']);
  assert.equal(consumed.pending, "");

  const multiByte = consumeAgentChunk("", "é".repeat(frameBytes / 2 + 1));
  assert.equal(multiByte.overflow, true);
  assert.equal(multiByte.pending, "");
});

test("a line at the cap can end with a split CRLF", () => {
  const frame = "x".repeat(frameBytes);
  const partial = consumeAgentChunk("", `${frame}\r`);
  assert.equal(partial.overflow, false);
  const complete = consumeAgentChunk(partial.pending, "\n");
  assert.equal(complete.frames.length, 1);
  assert.ok(complete.frames[0] === frame);
});
