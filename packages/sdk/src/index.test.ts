import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "vitest";
import type { z } from "zod";
import {
  AgentSlotSchema,
  agentSocketPath,
  attachCloseCodes,
  closeReason,
  deviceCloseCodes,
  DeviceListResponseSchema,
  DeviceSchema,
  deviceSocketPath,
  DeviceToRelaySchema,
  eapV1JsonSchema,
  ErrorBodySchema,
  ErrorCodeSchema,
  HelloMessageSchema,
  isDevice,
  McpFrameSchema,
  OpenConnectionRequestSchema,
  OpenConnectionResponseSchema,
  OpenFailedMessageSchema,
  OpenMcpEndpointResponseSchema,
  OpenMessageSchema,
  parseDeviceMessage,
  parseRelayMessage,
  ProtectedResourceMetadataSchema,
  RelayToDeviceSchema,
  relayWebSocketUrl,
} from "./index.js";

const connectionId = "tN3rXk0qZ1m9Wc2yPb7aHg";

const conformanceSchemas: Record<string, z.ZodType> = {
  AgentSlot: AgentSlotSchema,
  HelloMessage: HelloMessageSchema,
  OpenFailedMessage: OpenFailedMessageSchema,
  DeviceToRelay: DeviceToRelaySchema,
  OpenMessage: OpenMessageSchema,
  RelayToDevice: RelayToDeviceSchema,
  McpFrame: McpFrameSchema,
  Device: DeviceSchema,
  DeviceListResponse: DeviceListResponseSchema,
  OpenConnectionRequest: OpenConnectionRequestSchema,
  OpenConnectionResponse: OpenConnectionResponseSchema,
  OpenMcpEndpointResponse: OpenMcpEndpointResponseSchema,
  ErrorCode: ErrorCodeSchema,
  ErrorBody: ErrorBodySchema,
  ProtectedResourceMetadata: ProtectedResourceMetadataSchema,
};

test("a hello names the device's hostname, its working directory, its platform, and its agents", () => {
  const hello = {
    type: "hello" as const,
    hostname: "studio",
    workingDirectory: "C:\\Users\\person\\.local\\share\\exterior\\workspace",
    platform: "macos" as const,
    agents: [{ name: "work", agentType: "opencode" }],
  };
  assert.deepEqual(parseDeviceMessage(hello), { ok: true, message: hello });
  assert.deepEqual(parseDeviceMessage({ ...hello, extra: "ignored" }), { ok: true, message: hello });
  for (const broken of [
    { ...hello, hostname: "" },
    { ...hello, agents: [{ name: "work", agentType: "OpenCode" }] },
    { ...hello, agents: [{ name: "work", agentType: "opencode" }, { name: "work", agentType: "claude" }] },
    { ...hello, workingDirectory: "" },
    { ...hello, platform: "darwin" },
  ]) {
    assert.deepEqual(parseDeviceMessage(broken), { ok: false, reason: "invalid" });
  }
});

test("open and open_failed name an unguessable connection id, and an unknown message type is not an error", () => {
  assert.deepEqual(parseRelayMessage({ type: "open", connectionId, agentName: "work" }), {
    ok: true,
    message: { type: "open", connectionId, agentName: "work" },
  });
  assert.deepEqual(parseRelayMessage({ type: "open", connectionId: "short", agentName: "work" }), { ok: false, reason: "invalid" });
  assert.deepEqual(parseDeviceMessage({ type: "open_failed", connectionId, message: "No such agent." }).ok, true);
  assert.deepEqual(parseDeviceMessage({ type: "stats", connectionId }), { ok: false, reason: "unknown" });
  assert.deepEqual(parseRelayMessage({ type: "frame", connectionId, payload: "{}" }), { ok: false, reason: "unknown" });
  assert.deepEqual(parseDeviceMessage("hello"), { ok: false, reason: "invalid" });
});

test("DeviceSchema tolerates unknown non-empty platform values per EAP 6.1", () => {
  const unknownPlatformDevice = {
    id: "dev-bsd-1",
    hostname: "bsd-host",
    platform: "freebsd",
    workingDirectory: "/usr/home/ada",
    agents: [{ name: "work", agentType: "opencode" }],
  };
  assert.equal(isDevice(unknownPlatformDevice), true);
  assert.equal(DeviceSchema.safeParse(unknownPlatformDevice).success, true);
  assert.equal(DeviceSchema.safeParse({ ...unknownPlatformDevice, platform: "" }).success, false);
});

test("close codes name their condition", () => {
  assert.equal(closeReason(attachCloseCodes, 4100), "ticket_rejected");
  assert.equal(closeReason(deviceCloseCodes, 4201), "revoked");
  assert.equal(closeReason(attachCloseCodes, 1000), undefined);
});

test("sockets use the relay origin, and each connection has its own agent socket address", () => {
  assert.equal(relayWebSocketUrl("http://127.0.0.1:8787", deviceSocketPath), "ws://127.0.0.1:8787/eap/v1/device");
  assert.equal(
    relayWebSocketUrl("https://exterior.example", agentSocketPath(connectionId)),
    `wss://exterior.example/eap/v1/device/connections/${connectionId}`,
  );
});

test("committed schema/eap-v1.schema.json matches live Zod v4 schema output", () => {
  const schemaPath = resolve(import.meta.dirname, "../schema/eap-v1.schema.json");
  const committed = JSON.parse(readFileSync(schemaPath, "utf8")) as Record<string, unknown>;
  assert.deepEqual(committed, eapV1JsonSchema());
});

test("every conformance fixture validates or rejects as declared", () => {
  const fixturesPath = resolve(import.meta.dirname, "../conformance/fixtures.json");
  const fixtures = JSON.parse(readFileSync(fixturesPath, "utf8")) as {
    version: string;
    cases: Array<{ name: string; schema: string; valid: boolean; value: unknown }>;
  };
  assert.equal(fixtures.version, "1");
  assert.ok(fixtures.cases.length > 0);
  for (const fixture of fixtures.cases) {
    const schema = conformanceSchemas[fixture.schema];
    assert.ok(schema, `Unknown schema "${fixture.schema}" in fixture "${fixture.name}"`);
    const result = schema.safeParse(fixture.value);
    assert.equal(result.success, fixture.valid, `Fixture "${fixture.name}" expected valid=${fixture.valid}`);
  }
});
