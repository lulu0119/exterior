import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { deviceIdOf, generateDeviceKey } from "../dpop.js";
import type { DeviceMessage } from "../index.js";
import { createDeviceHost, devicePlatform, type LaunchAgent, type StartedAgent } from "./host.js";
import { connectDevice, type DeviceSocketEvent } from "./socket.js";

const connectionId = "connection-1-aaaaaaaaaaa";
const workingDirectory = join("home", "person", "workspace");
const work = { name: "work", agentType: "opencode" };
const deviceKey = await generateDeviceKey();

const echoAgent = `process.stdin.setEncoding("utf8");
let pending = "";
process.stdin.on("data", (chunk) => {
  pending += chunk;
  const lines = pending.split("\\n");
  pending = lines.pop();
  for (const line of lines) {
    if (line === "exit") process.exit(0);
    process.stdout.write(line + "\\n");
  }
});`;

test("attaching says hello with the offered agents, the device directory, and the platform, and changes say it again", () => {
  const sent: DeviceMessage[] = [];
  const host = createDeviceHost({
    deviceKey,
    relayUrl: "http://127.0.0.1:1",
    hostname: "studio",
    platform: "windows",
    workingDirectory,
    agents: [work],
    launch: () => assert.fail("launched"),
  });
  host.setAgents([work]);
  host.attach((message) => sent.push(message));
  host.setWorkingDirectory("elsewhere");
  host.detach();
  host.setAgents([]);
  assert.deepEqual(sent, [
    { type: "hello", hostname: "studio", workingDirectory, platform: "windows", agents: [work] },
    { type: "hello", hostname: "studio", workingDirectory: "elsewhere", platform: "windows", agents: [work] },
  ]);
});

test("an agent the device does not offer, or cannot start, fails with the reason", async () => {
  const sent: DeviceMessage[] = [];
  const launched: string[] = [];
  const launch: LaunchAgent = (agentName) => {
    launched.push(agentName);
    if (agentName === "work") return "That agent is not installed.";
    return { child: spawn(join(workingDirectory, "missing-agent")), stop: () => undefined };
  };
  const host = createDeviceHost({
    deviceKey,
    relayUrl: "http://127.0.0.1:1",
    hostname: "studio",
    platform: "linux",
    workingDirectory,
    agents: [work, { name: "gone", agentType: "opencode" }],
    launch,
  });
  host.attach((message) => sent.push(message));
  sent.length = 0;
  host.receive({ type: "open", connectionId, agentName: "missing" });
  host.receive({ type: "open", connectionId: "connection-2-aaaaaaaaaaa", agentName: "work" });
  host.receive({ type: "open", connectionId: "connection-3-aaaaaaaaaaa", agentName: "gone" });
  await waitFor(() => sent.length === 3);
  assert.deepEqual(sent.slice(0, 2), [
    { type: "open_failed", connectionId, message: "That agent is not configured." },
    { type: "open_failed", connectionId: "connection-2-aaaaaaaaaaa", message: "That agent is not installed." },
  ]);
  assert.equal(sent[2]?.type, "open_failed");
  assert.deepEqual(launched, ["work", "gone"]);
});

test("an agent that exits immediately after spawn sends open_failed and never leaks an agent socket", async () => {
  const relay = await fakeRelay();
  const sent: DeviceMessage[] = [];
  try {
    const host = createDeviceHost({
      deviceKey,
      relayUrl: relay.url,
      hostname: "studio",
      platform: "linux",
      workingDirectory,
      agents: [work],
      launch: () => {
        const child = spawn(process.execPath, ["-e", "process.exit(1)"], { stdio: ["pipe", "pipe", "pipe"] });
        return { child, stop: () => child.kill() };
      },
    });
    host.attach((message) => sent.push(message));
    sent.length = 0;
    host.receive({ type: "open", connectionId, agentName: "work" });
    await waitFor(() => sent.length === 1 || relay.dialCount() > 0);
    if (relay.dialCount() > 0) {
      const [socket] = await relay.dialed();
      const [code] = (await once(socket, "close")) as [number];
      assert.equal(code, 1000);
    } else {
      assert.equal(sent[0]?.type, "open_failed");
    }
  } finally {
    relay.close();
  }
});

test("an open starts the agent and dials its own agent socket, which carries one frame per line", async () => {
  const relay = await fakeRelay();
  try {
    const host = createDeviceHost({
      deviceKey,
      relayUrl: relay.url,
      hostname: "studio",
      platform: "linux",
      workingDirectory,
      agents: [work],
      launch: () => echo(),
    });
    host.attach(() => undefined);
    host.receive({ type: "open", connectionId, agentName: "work" });
    const [socket, path, proof] = await relay.dialed();
    assert.equal(path, `/eap/v1/device/connections/${connectionId}`);
    const [header, claims] = proof
      .split(".")
      .slice(0, 2)
      .map((part) => JSON.parse(Buffer.from(part, "base64url").toString()) as Record<string, unknown>);
    assert.equal(claims?.htu, `${relay.url}/eap/v1/device/connections/${connectionId}`);
    const { crv, kty, x, y } = header?.jwk as JsonWebKey;
    assert.equal(
      Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify({ crv, kty, x, y })))).toString("base64url"),
      await deviceIdOf(deviceKey),
    );
    socket.send('{"id":1}');
    const [answer] = (await once(socket, "message")) as [Buffer];
    assert.equal(answer.toString(), '{"id":1}');
    socket.send("exit");
    const [code] = (await once(socket, "close")) as [number];
    assert.equal(code, 1000);
  } finally {
    relay.close();
  }
});

test("the device closes with a size error when agent output exceeds 4 MiB", async () => {
  const relay = await fakeRelay();
  try {
    const host = createDeviceHost({
      deviceKey,
      relayUrl: relay.url,
      hostname: "studio",
      platform: "linux",
      workingDirectory,
      agents: [work],
      launch: () => echo(),
    });
    host.attach(() => undefined);
    host.receive({ type: "open", connectionId, agentName: "work" });
    const [socket] = await relay.dialed();
    const closed = once(socket, "close");
    socket.send("x".repeat(4_194_303) + "é");
    const [code, reason] = await closed;
    assert.equal(code, 1009);
    assert.equal(reason.toString(), "frame_too_large");
  } finally {
    relay.close();
  }
});

test("the relay closing an agent socket stops its agent, and stopping the device closes the socket as going away", async () => {
  const relay = await fakeRelay();
  try {
    const stopped: string[] = [];
    const host = createDeviceHost({
      deviceKey,
      relayUrl: relay.url,
      hostname: "studio",
      platform: "linux",
      workingDirectory,
      agents: [work],
      launch: () => echo(() => stopped.push("stopped")),
    });
    host.attach(() => undefined);
    host.receive({ type: "open", connectionId, agentName: "work" });
    const [first] = await relay.dialed();
    first.close(1000);
    await waitFor(() => stopped.length === 1);

    host.receive({ type: "open", connectionId: "connection-2-aaaaaaaaaaa", agentName: "work" });
    const [second] = await relay.dialed();
    host.stop();
    const [code] = (await once(second, "close")) as [number];
    assert.equal(code, 1001);
    await waitFor(() => stopped.length === 2);
  } finally {
    relay.close();
  }
});

test("connectDevice closes with 1003 on binary frames and 1008 on invalid relay messages while emitting typed events", async () => {
  const relay = await fakeRelay();
  try {
    const host = createDeviceHost({
      deviceKey,
      relayUrl: relay.url,
      hostname: "studio",
      platform: "linux",
      workingDirectory,
      agents: [work],
      launch: () => echo(),
    });

    const binaryEvents: DeviceSocketEvent[] = [];
    const binaryDone = connectDevice({
      relayUrl: relay.url,
      accessToken: "token-1",
      deviceKey,
      host,
      onEvent: (event) => binaryEvents.push(event),
    });
    const [serverSocket1] = await relay.dialed();
    const closed1 = once(serverSocket1, "close");
    serverSocket1.send(Buffer.from([1, 2, 3]), { binary: true });
    const [code1] = (await closed1) as [number];
    assert.equal(code1, 1003);
    assert.equal(await binaryDone, "disconnected");
    assert.ok(binaryEvents.some((event) => event.type === "protocol_error" && event.code === 1003));

    const invalidEvents: DeviceSocketEvent[] = [];
    const invalidDone = connectDevice({
      relayUrl: relay.url,
      accessToken: "token-1",
      deviceKey,
      host,
      onEvent: (event) => invalidEvents.push(event),
    });
    const [serverSocket2] = await relay.dialed();
    const closed2 = once(serverSocket2, "close");
    serverSocket2.send(JSON.stringify({ type: "open", connectionId: "bad", agentName: "work" }));
    const [code2] = (await closed2) as [number];
    assert.equal(code2, 1008);
    assert.equal(await invalidDone, "disconnected");
    assert.ok(invalidEvents.some((event) => event.type === "protocol_error" && event.code === 1008));
  } finally {
    relay.close();
  }
});

test("a device reports the platforms EAP names", () => {
  assert.equal(devicePlatform("darwin"), "macos");
  assert.equal(devicePlatform("win32"), "windows");
  assert.equal(devicePlatform("linux"), "linux");
  assert.equal(devicePlatform("freebsd"), undefined);
});

function echo(onStopped = (): void => undefined): StartedAgent {
  const child = spawn(process.execPath, ["-e", echoAgent], { stdio: ["pipe", "pipe", "pipe"] });
  return {
    child,
    stop() {
      if (child.exitCode !== null) {
        onStopped();
        return;
      }
      child.once("exit", onStopped);
      child.kill();
    },
  };
}

async function fakeRelay(): Promise<{
  url: string;
  dialCount: () => number;
  dialed: () => Promise<[WebSocket, string, string]>;
  close: () => void;
}> {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  let dials = 0;
  const waiting: ((dial: [WebSocket, string, string]) => void)[] = [];
  const arrived: [WebSocket, string, string][] = [];
  server.on("connection", (socket, request) => {
    dials += 1;
    const dial: [WebSocket, string, string] = [socket, request.url ?? "", String(request.headers.dpop ?? "")];
    const next = waiting.shift();
    if (next) next(dial);
    else arrived.push(dial);
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    dialCount: () => dials,
    dialed: () => {
      const ready = arrived.shift();
      return ready ? Promise.resolve(ready) : new Promise((resolve) => waiting.push(resolve));
    },
    close: () => {
      for (const client of server.clients) client.terminate();
      server.close();
    },
  };
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let tries = 0; tries < 200 && !condition(); tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(condition());
}
