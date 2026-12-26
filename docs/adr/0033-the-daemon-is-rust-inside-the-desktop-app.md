# 0033 The daemon is Rust inside the desktop app

Status: accepted. Supersedes [0017](0017-the-daemon-ships-as-one-executable.md) and [0018](0018-the-desktop-app-is-a-tauri-tray.md).

## Decision

The Exterior daemon and CLI are implemented in Rust as a Cargo workspace (`crates/exterior-core` and `crates/exterior-cli`) and embedded directly in-process inside the Tauri desktop app (`apps/desktop/src-tauri`). `packages/gateway`, `packages/contract`, and Node SEA sidecar bundling are removed.

## Context

Bundling a Node SEA executable beside Tauri shipped a 104–150 MB sidecar, spawned one ~66 MB V8 process per relay plus cold subprocesses for desktop UI reads/writes, required three weakened macOS hardened-runtime JIT entitlements, and coupled Tauri to untyped JSON-over-stdio and stderr scraping.

## Consequences

- Desktop runs one in-process Tokio `Supervisor` across all signed-in relays with typed Tauri commands and events, zero sidecar binaries, and zero macOS JIT entitlements.
- `exterior` ships as a small native CLI binary from `crates/exterior-cli` sharing the exact same `exterior-core` implementation for OAuth 2.1 Device Flow, ES256 DPoP, multi-account `(relay, account)` keyring/file storage, OS file locking, partial-tolerant atomic config persistence, cached login-shell `PATH`, Windows Job Object / POSIX process-group teardown, and ACP `initialize` checks (`exterior agent check`).
- Protocol parity between Rust (`exterior-core`) and TypeScript (`@exterioragentprotocol/sdk`) is enforced by testing both against the shared machine-readable EAP v1 schema and fixtures ([ADR 0032](0032-eap-ships-zod-v4-schemas-and-conformance-fixtures.md)).
