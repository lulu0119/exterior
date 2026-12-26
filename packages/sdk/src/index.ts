import { z } from "zod";

export const protectedResourcePath = "/.well-known/oauth-protected-resource";
export const devicesPath = "/eap/v1/devices";
export const connectionsPath = "/eap/v1/connections";
export const deviceSocketPath = "/eap/v1/device";

export function agentSocketPath(connectionId: string): string {
  return `${deviceSocketPath}/connections/${connectionId}`;
}

export const mcpEndpointsPath = "/eap/v1/mcp-endpoints";

export const clientScope = "eap:client";
export const deviceScope = "eap:device";

export const frameBytes = 4_194_304;
export const mcpFrameBytes = 16_777_216;
export const defaultHeartbeatMs = 30_000;
export const maxUnsentBytes = 1_048_576;
export const refreshWindowMs = 60_000;
export const maxFailureLength = 500;
export const maxAgentsPerDevice = 32;

export const attachCloseCodes = {
  ticket_rejected: 4100,
  agent_exited: 4101,
  device_gone: 4102,
  revoked: 4103,
  frame_too_large: 1009,
} as const;
export type AttachCloseReason = keyof typeof attachCloseCodes;

export const deviceCloseCodes = {
  replaced: 4200,
  revoked: 4201,
} as const;
export type DeviceCloseReason = keyof typeof deviceCloseCodes;

export const mcpSocketCloseCodes = {
  ticket_rejected: 4300,
  revoked: 4301,
} as const;
export type McpSocketCloseReason = keyof typeof mcpSocketCloseCodes;

export const errorCodes = [
  "invalid_request",
  "unauthorized",
  "insufficient_scope",
  "target_not_found",
  "agent_start_failed",
  "device_timeout",
  "server_error",
] as const;
export type ErrorCode = (typeof errorCodes)[number];

export function closeReason<Codes extends Record<string, number>>(codes: Codes, code: number): keyof Codes | undefined {
  return (Object.keys(codes) as (keyof Codes)[]).find((name) => codes[name] === code);
}

const agentTypePattern = /^[a-z][a-z0-9-]{0,63}$/;
const connectionIdPattern = /^[A-Za-z0-9_-]{22,128}$/;
const namePattern = /^[^\r\n\t]{1,128}$/;

export const devicePlatforms = ["macos", "windows", "linux"] as const;
export type KnownDevicePlatform = (typeof devicePlatforms)[number];
export type DevicePlatform = KnownDevicePlatform | (string & {});

const AgentTypeSchema = z.string().regex(agentTypePattern);
const KnownDevicePlatformSchema = z.enum(devicePlatforms);
const AgentNameSchema = z.string().regex(namePattern);
const HostnameSchema = z.string().min(1).max(256);
const WorkingDirectorySchema = z.string().min(1).max(4096);
const ConnectionIdSchema = z.string().regex(connectionIdPattern);
const FailureMessageSchema = z.string().min(1).max(maxFailureLength);

export const AgentSlotSchema = z.object({
  name: AgentNameSchema,
  agentType: AgentTypeSchema,
});

export const HelloMessageSchema = z.object({
  type: z.literal("hello"),
  hostname: HostnameSchema,
  workingDirectory: WorkingDirectorySchema,
  agents: z.array(AgentSlotSchema).max(maxAgentsPerDevice),
  platform: KnownDevicePlatformSchema,
});

export const OpenFailedMessageSchema = z.object({
  type: z.literal("open_failed"),
  connectionId: ConnectionIdSchema,
  message: FailureMessageSchema,
});

export const DeviceToRelaySchema = z.discriminatedUnion("type", [
  HelloMessageSchema,
  OpenFailedMessageSchema,
]);

export const OpenMessageSchema = z.object({
  type: z.literal("open"),
  connectionId: ConnectionIdSchema,
  agentName: AgentNameSchema,
});

export const RelayToDeviceSchema = z.discriminatedUnion("type", [
  OpenMessageSchema,
]);

export const McpFrameSchema = z.union([
  z.strictObject({
    session: z.string().min(1),
    message: z.looseObject({}),
    relatedRequestId: z.union([z.string(), z.number()]).optional(),
  }),
  z.strictObject({
    session: z.string().min(1),
    closed: z.literal(true),
  }),
]);

export const DeviceSchema = z.object({
  id: z.string().min(1),
  hostname: HostnameSchema,
  workingDirectory: WorkingDirectorySchema,
  agents: z.array(AgentSlotSchema),
  platform: z.string().min(1),
});

export const DeviceListResponseSchema = z.object({
  devices: z.array(DeviceSchema),
});

export const OpenConnectionRequestSchema = z.object({
  deviceId: z.string().min(1),
  agentName: AgentNameSchema,
});

export const OpenConnectionResponseSchema = z.object({
  url: z.url(),
});

export const OpenMcpEndpointResponseSchema = z.object({
  url: z.url(),
  mcpUrl: z.url(),
  token: z.string().min(1),
});

export const ErrorCodeSchema = z.enum(errorCodes);

export const ErrorBodySchema = z.object({
  code: ErrorCodeSchema,
  message: z.string().min(1),
});

export const ProtectedResourceMetadataSchema = z.object({
  resource: z.url(),
  authorization_servers: z.array(z.url()).min(1),
  scopes_supported: z.array(z.string().min(1)).optional(),
  dpop_signing_alg_values_supported: z.array(z.string().min(1)).optional(),
  bearer_methods_supported: z.array(z.string().min(1)).optional(),
  resource_name: z.string().min(1).optional(),
});

export type AgentSlot = z.infer<typeof AgentSlotSchema>;
export type HelloMessage = z.infer<typeof HelloMessageSchema>;
export type OpenFailedMessage = z.infer<typeof OpenFailedMessageSchema>;
export type DeviceMessage = z.infer<typeof DeviceToRelaySchema>;
export type OpenMessage = z.infer<typeof OpenMessageSchema>;
export type RelayMessage = z.infer<typeof RelayToDeviceSchema>;
export type McpFrame =
  | { session: string; message: object; relatedRequestId?: string | number }
  | { session: string; closed: true };
export type Device = Omit<z.infer<typeof DeviceSchema>, "platform" | "agents"> & {
  platform: DevicePlatform;
  agents: readonly AgentSlot[];
};
export type DeviceListResponse = { devices: Device[] };
export type OpenConnectionRequest = z.infer<typeof OpenConnectionRequestSchema>;
export type OpenConnectionResponse = z.infer<typeof OpenConnectionResponseSchema>;
export type OpenMcpEndpointResponse = z.infer<typeof OpenMcpEndpointResponseSchema>;
export type ErrorBody = z.infer<typeof ErrorBodySchema>;
export type ProtectedResourceMetadata = z.infer<typeof ProtectedResourceMetadataSchema>;

export type Parsed<Message> = { ok: true; message: Message } | { ok: false; reason: "unknown" | "invalid" };

const deviceMessageTypes: readonly string[] = ["hello", "open_failed"];
const relayMessageTypes: readonly string[] = ["open"];

export function isAgentType(value: string): boolean {
  return agentTypePattern.test(value);
}

export function isDevice(value: unknown): value is Device {
  return DeviceSchema.safeParse(value).success;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function relayWebSocketUrl(relayUrl: string, path: string): string {
  const url = new URL(path, relayUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

export function parseDeviceMessage(value: unknown): Parsed<DeviceMessage> {
  const parsed = parseMessage(DeviceToRelaySchema, deviceMessageTypes, value);
  if (!parsed.ok) return parsed;
  if (parsed.message.type === "hello" && hasDuplicateAgentNames(parsed.message.agents)) {
    return { ok: false, reason: "invalid" };
  }
  return parsed;
}

export function parseRelayMessage(value: unknown): Parsed<RelayMessage> {
  return parseMessage(RelayToDeviceSchema, relayMessageTypes, value);
}

function parseMessage<Schema extends z.ZodType>(
  schema: Schema,
  types: readonly string[],
  value: unknown,
): Parsed<z.infer<Schema>> {
  if (!isRecord(value) || typeof value.type !== "string") return { ok: false, reason: "invalid" };
  if (!types.includes(value.type)) return { ok: false, reason: "unknown" };
  const parsed = schema.safeParse(value);
  return parsed.success ? { ok: true, message: parsed.data } : { ok: false, reason: "invalid" };
}

function hasDuplicateAgentNames(agents: readonly AgentSlot[]): boolean {
  const seen = new Set<string>();
  for (const agent of agents) {
    if (seen.has(agent.name)) return true;
    seen.add(agent.name);
  }
  return false;
}

export function parseMcpFrame(value: unknown): McpFrame | undefined {
  const parsed = McpFrameSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export function eapV1JsonSchema(): Record<string, unknown> {
  const registry = z.registry<{ id: string }>();
  const entries: readonly [string, z.ZodType][] = [
    ["AgentSlot", AgentSlotSchema],
    ["HelloMessage", HelloMessageSchema],
    ["OpenFailedMessage", OpenFailedMessageSchema],
    ["DeviceToRelay", DeviceToRelaySchema],
    ["OpenMessage", OpenMessageSchema],
    ["RelayToDevice", RelayToDeviceSchema],
    ["McpFrame", McpFrameSchema],
    ["Device", DeviceSchema],
    ["DeviceListResponse", DeviceListResponseSchema],
    ["OpenConnectionRequest", OpenConnectionRequestSchema],
    ["OpenConnectionResponse", OpenConnectionResponseSchema],
    ["OpenMcpEndpointResponse", OpenMcpEndpointResponseSchema],
    ["ErrorCode", ErrorCodeSchema],
    ["ErrorBody", ErrorBodySchema],
    ["ProtectedResourceMetadata", ProtectedResourceMetadataSchema],
  ];
  for (const [id, schema] of entries) {
    registry.add(schema, { id });
  }
  const bundle = z.toJSONSchema(registry, {
    io: "input",
    target: "draft-2020-12",
    uri: (id) => `#/$defs/${id}`,
  });
  const defs: Record<string, unknown> = {};
  for (const [id, definition] of Object.entries(bundle.schemas)) {
    const { $schema: _schema, $id: _id, ...rest } = definition;
    defs[id] = rest;
  }
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "https://exterior.sh/schema/eap-v1.schema.json",
    title: "Exterior Agent Protocol v1",
    $defs: defs,
  };
}
