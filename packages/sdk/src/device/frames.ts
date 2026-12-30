import { frameBytes } from "../index.js";

export function webSocketTextToAgentLine(text: string): string | undefined {
  const frame = text.endsWith("\n") ? text.slice(0, -1) : text;
  return frame.includes("\n") ? undefined : `${frame}\n`;
}

export function consumeAgentChunk(
  pending: string,
  chunk: string,
): { pending: string; frames: string[]; overflow: boolean } {
  const parts = (pending + chunk).split("\n");
  const remainder = parts.pop() ?? "";
  const frames = parts
    .map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line))
    .filter((line) => line.length > 0);
  const trimmedRemainder = remainder.endsWith("\r") ? remainder.slice(0, -1) : remainder;
  const overflow =
    Buffer.byteLength(trimmedRemainder) > frameBytes ||
    frames.some((frame) => Buffer.byteLength(frame) > frameBytes);
  return { pending: overflow ? "" : remainder, frames, overflow };
}
