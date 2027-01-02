# Exterior Sidepanel (Chrome Extension)

A general-purpose Chrome Side Panel extension that connects any browser session to local ACP agents through [Exterior](../../README.md).

It gives your local coding agent (which already has access to your repositories and tools) a permission-gated browser MCP server (`serveMcp`) running inside the active tab's origin.

## Capabilities

- **Configurable Exterior Relay**: Point the extension at any Exterior relay URL, register the extension in one click via `/apps/register`, or paste an OAuth Client ID / Metadata Document URL.
- **Independent Dual Permission Controls**:
  - **Local Agent** (`Read-Only` | `Approval` | `Full Access`): Controls how Exterior answers ACP `session/request_permission` requests from the connected agent.
  - **Browser & API** (`Read-Only` | `Approval` | `Full Access`): Controls browser automation tools and same-origin authenticated API requests, with per-site defaults, read-approval overrides, editable JSON payloads during approval, and revocable session-level grants.
- **Browser Control Modes & Website Access**:
  - **Website Access**: Choose between `Current tab only` (`activeTab`), `Allowed sites only` (per-origin Chrome `optional_host_permissions` with dynamic content scripts), or `All websites`.
  - **Standard Mode** (default): Powered by `@page-agent/page-controller` for quiet DOM inspection and interactions without Chrome's debugging banner or DevTools conflicts.
  - **Enhanced Mode**: Powered by `puppeteer-core` (`ExtensionTransport` over `chrome.debugger`) for native accessibility snapshots and trusted input on complex editors and custom controls, attaching on demand and auto-detaching when idle or released.
- **Browser MCP Toolset** (served over Exterior's HTTP MCP endpoint):
  - Observation: `browser_snapshot` (hierarchical interactive tree with frame-scoped refs `@f0e0`, `@f1e1` across top frame and same-origin iframes), `browser_screenshot`, `browser_list_tabs`, `browser_console_messages`, `browser_network_requests`, `browser_scroll`, `browser_wait`.
  - Authenticated Same-Origin API: `browser_http_request` (REST & GraphQL with read/write classification, auto-detected or fixed API prefix, strict same-origin & `redirect: "error"`, credentials never exposed to the agent).
  - DOM Interaction: `browser_click`, `browser_type` (draft-only by default), `browser_select_option`, `browser_press_key`, `browser_navigate`, `browser_evaluate`.
- **Zero-Config Auth & API Auto-Detection**: Works out of the box on any site by observing same-origin `fetch`/`XHR` traffic in memory to match `localStorage`/`sessionStorage` tokens (including nested JSON paths), cookie + CSRF header pairs, or plain same-origin cookies, without storing or exposing secret values.
- **Projects & Threads**: Organize local repositories as projects, group ACP threads by project, start new threads in any project from the side panel, and bind a default project per site.
- **Site Profiles & File Sharing**: Save per-site permission defaults, default project bindings, and optional auth/API overrides, or share and merge `.json` site configs across teammates.
- **Tab Lock, Attachments & Audit Log**: Lock a conversation to a specific tab, attach images, logs, code, or PDF files to prompts, and inspect every API request or page action in the Audit tab.

## Build & Load in Chrome

```bash
pnpm --filter @exterior/chrome-extension build
```

1. Open `chrome://extensions` in Chrome, Edge, or Arc.
2. Enable **Developer mode**.
3. Click **Load unpacked** and select `apps/chrome-extension/dist`.
4. Click the Exterior toolbar icon to open the Side Panel.
5. Follow the Connect flow to register with your Relay URL, sign in, and pick a local agent.

## Development & Tests

```bash
pnpm --filter @exterior/chrome-extension test
pnpm --filter @exterior/chrome-extension build
```
