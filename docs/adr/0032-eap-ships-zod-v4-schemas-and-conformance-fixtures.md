# 0032 EAP ships Zod v4 schemas and conformance fixtures

Status: accepted. Amends [0024](0024-the-protocol-ships-as-one-sdk.md).

## Decision

`@exterioragentprotocol/sdk` standardizes on Zod v4 as its single schema library, exports all EAP v1 WebSocket, HTTP DTO, and error schemas, and ships generated Draft 2020-12 JSON Schema (`schema/eap-v1.schema.json`) alongside language-neutral conformance vectors (`conformance/fixtures.json`).

## Context

Maintaining Valibot in `@exterioragentprotocol/sdk` beside Zod v4 in `better-auth`, `@agentclientprotocol/sdk`, `@modelcontextprotocol/sdk`, and `@assistant-ui/react` split validation stacks while leaving HTTP DTOs hand-parsed. Sharing a single machine-readable protocol contract lets any non-TypeScript daemon or client verify wire parity against the SDK.

## Consequences

- `@exterioragentprotocol/sdk` exports all wire/HTTP schemas, constants, and `eap-v1.schema.json`, and keeps browser MCP bridging isolated under `@exterioragentprotocol/sdk/client/mcp`.
- Conformance fixtures in `conformance/fixtures.json` verify valid and invalid wire/HTTP payloads consistently across implementations.
