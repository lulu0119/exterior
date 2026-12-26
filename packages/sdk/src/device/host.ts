import type { ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import WebSocket from "ws";
import { dpopProof, type DeviceKey } from "../dpop.js";
import { heartbeat } from "../heartbeat.js";
import {
  agentSocketPath,
  attachCloseCodes,
  defaultHeartbeatMs,
  maxFailureLength,
  maxUnsentBytes,
  relayWebSocketUrl,
  type AgentSlot,
  type DeviceMessage,
  type KnownDevicePlatform,
  type RelayMessage,
} from "../index.js";
import { consumeAgentChunk, webSocketTextToAgentLine } from "./frames.js";
import { dialRelay } from "./socket.js";

export type StartedAgent = { child: ChildProcess; stop(): void };

export type LaunchAgent = (agentName: string, workingDirectory: string) => StartedAgent | string;

export type DeviceHost = {
  attach(send: (message: DeviceMessage) => void): void;
  detach(): void;
  setAgents(agents: readonly AgentSlot[]): void;
  setWorkingDirectory(directory: string): void;
  receive(message: RelayMessage): void;
  stop(): void;
};

export function createDeviceHost(input: {
  relayUrl: string;
  deviceKey: DeviceKey;
  hostname: string;
  platform: KnownDevicePlatform;
  workingDirectory: string;
  agents: readonly AgentSlot[];
  launch: LaunchAgent;
  heartbeatMs?: number;
}): DeviceHost {
  let agents = input.agents.map((agent) => ({ name: agent.name, agentType: agent.agentType }));
  let workingDirectory = input.workingDirectory;
  const running = new Map<string, () => void>();
  let send: ((message: DeviceMessage) => void) | undefined;

  const sendHello = (): void => {
    send?.({
      type: "hello",
      hostname: input.hostname,
      platform: input.platform,
      workingDirectory,
      agents: agents.map((agent) => ({ name: agent.name, agentType: agent.agentType })),
    });
  };
  const fail = (connectionId: string, message: string): void => {
    send?.({ type: "open_failed", connectionId, message: clip(message) });
  };

  return {
    attach(next) {
      send = next;
      sendHello();
    },
    detach() {
      send = undefined;
    },
    setAgents(next) {
      agents = next.map((agent) => ({ name: agent.name, agentType: agent.agentType }));
      sendHello();
    },
    setWorkingDirectory(directory) {
      workingDirectory = directory;
      sendHello();
    },
    receive({ connectionId, agentName }) {
      if (running.has(connectionId)) return;
      if (!agents.some((agent) => agent.name === agentName)) {
        fail(connectionId, "That agent is not configured.");
        return;
      }
      const started = input.launch(agentName, workingDirectory);
      if (typeof started === "string") {
        fail(connectionId, started);
        return;
      }
      let exited = started.child.exitCode !== null || started.child.signalCode !== null;
      let carrying = false;
      let stop = (): void => started.stop();
      running.set(connectionId, () => stop());
      started.child.once("close", () => {
        exited = true;
        if (!carrying && running.delete(connectionId)) fail(connectionId, "The agent exited before connecting.");
      });
      started.child.once("error", (error) => {
        if (started.child.pid !== undefined) return;
        exited = true;
        if (running.delete(connectionId)) fail(connectionId, error.message);
      });
      started.child.once("spawn", () => {
        if (exited || !running.has(connectionId)) return;
        const url = relayWebSocketUrl(input.relayUrl, agentSocketPath(connectionId));
        void dpopProof(input.deviceKey, "GET", url)
          .then((proof) => {
            if (exited || started.child.exitCode !== null || started.child.signalCode !== null || !running.has(connectionId)) {
              if (running.delete(connectionId)) fail(connectionId, "The agent exited before connecting.");
              return;
            }
            carrying = true;
            const socket = dialRelay(url, { dpop: proof });
            stop = carryAgent(started, socket, input.heartbeatMs ?? defaultHeartbeatMs);
            socket.once("close", () => running.delete(connectionId));
          })
          .catch((error: unknown) => {
            if (running.delete(connectionId)) {
              fail(connectionId, error instanceof Error ? error.message : "Failed to prove device key.");
            }
            started.stop();
          });
      });
    },
    stop() {
      const live = [...running.values()];
      running.clear();
      for (const stop of live) stop();
    },
  };
}

export function carryAgent(agent: StartedAgent, socket: WebSocket, heartbeatMs: number): () => void {
  const { child } = agent;
  child.stdin?.on("error", () => undefined);
  let exited = child.exitCode !== null || child.signalCode !== null;
  let goingAway = false;
  const closeSocket = (): void => {
    if (goingAway) socket.close(1001, "device_stopping");
    else socket.close(1000, "agent_exited");
  };
  child.once("close", () => {
    exited = true;
    if (socket.readyState === WebSocket.OPEN) closeSocket();
  });
  let stopping = false;
  const stopAgent = (): void => {
    if (exited || stopping) return;
    stopping = true;
    agent.stop();
  };

  const decoder = new StringDecoder("utf8");
  let pending = "";
  const sendFrame = (frame: string): void => {
    if (socket.readyState !== WebSocket.OPEN) return;
    socket.send(frame, () => {
      if (socket.bufferedAmount <= maxUnsentBytes) child.stdout?.resume();
    });
    if (socket.bufferedAmount > maxUnsentBytes) child.stdout?.pause();
  };
  const takeStdout = (text: string): void => {
    const consumed = consumeAgentChunk(pending, text);
    pending = consumed.pending;
    if (consumed.overflow) {
      socket.close(attachCloseCodes.frame_too_large, "frame_too_large");
      stopAgent();
      return;
    }
    for (const frame of consumed.frames) sendFrame(frame);
  };

  socket.once("open", () => {
    if (exited || goingAway) {
      closeSocket();
      return;
    }
    heartbeat(socket, heartbeatMs);
    child.stdout?.on("data", (chunk: Buffer) => takeStdout(decoder.write(chunk)));
    child.stdout?.on("end", () => takeStdout(decoder.end()));
  });
  socket.on("message", (data, isBinary) => {
    if (isBinary) {
      socket.close(1003, "binary");
      stopAgent();
      return;
    }
    const stdin = child.stdin;
    if (!stdin?.writable) return;
    const line = webSocketTextToAgentLine(data.toString());
    if (line === undefined) return;
    if (!stdin.write(line)) {
      socket.pause();
      stdin.once("drain", () => socket.resume());
    }
  });
  socket.on("error", () => undefined);
  socket.once("close", stopAgent);
  return () => {
    goingAway = true;
    if (socket.readyState === WebSocket.OPEN) closeSocket();
    stopAgent();
  };
}

export function devicePlatform(nodePlatform: string): KnownDevicePlatform | undefined {
  switch (nodePlatform) {
    case "darwin":
      return "macos";
    case "win32":
      return "windows";
    case "linux":
      return "linux";
    default:
      return undefined;
  }
}

function clip(message: string): string {
  const text = message.trim().slice(0, maxFailureLength);
  return text.length > 0 ? text : "The agent did not start.";
}
