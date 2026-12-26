# Open work

Current roadmap. Decisions: [adr/](./adr/). How agents maintain docs: [../AGENTS.md](../AGENTS.md).

## Not implemented

Code still missing.

- Installing `exterior` beyond the release files ([ADR 0033](adr/0033-the-daemon-is-rust-inside-the-desktop-app.md)): `install.sh`, a Homebrew tap formula, a Scoop bucket, and winget pointing at GitHub Releases for the native Rust executable.
- Signing: an Apple Developer ID to sign and notarize the macOS app, and a Windows code-signing certificate. Until then, the desktop app is for testers.
- The device approval page shows the code and the account. Show the requesting device's name and address too, so a forwarded code is easier to spot.
- Grants per device: the consent page grants every device of the account. Let the person choose devices, and close the attach sockets a narrowed grant no longer covers ([spec §4.4](protocol/exterior-agent-protocol.md#44-grants)).
- npm release of `@exterioragentprotocol/sdk`: when the product is ready. Until then, install from the preview published by `.github/workflows/preview.yml`.
- Finish the Exterior rename outside code: update the Coolify application name and the GitHub OAuth app name. The GitHub repo is already [lulu0119/exterior](https://github.com/lulu0119/exterior).

## Awaiting verification

Code exists and has not been verified yet. Delete the bullet once it passes.

- [App setup](app-setup.md) against the hosted relay: a coding assistant registers a new local third-party app after GitHub sign-in, and the app signs in and initializes a real agent. Local tests use a seeded account; the hosted relay must first deploy [ADR 0029](adr/0029-an-assistant-sets-up-a-web-app.md).
- MCP endpoints with a real agent: a page serves a tool with `serveMcp` through the hosted relay, OpenCode calls it from a prompt, cancels a call, and sees a call fail when the page closes.
- The first release: a tag drafts it with every native Rust `exterior` CLI and Tauri desktop file the setup guide links to, and the downloads install on macOS, Linux, and Windows.
- The desktop app on Linux: the tray, start at login, and the window as the app when GNOME shows no tray.
- The systemd user unit in the README, on a Linux server.
- EAP v1 against the hosted relay with the Rust daemon: sign in via device flow, open an agent through the agent socket, verify reconnects, device removal, and `logout` revocation.
- Heartbeats through the hosted relay behind Coolify: a device that loses its network goes offline on the dashboard within a minute, and a daemon whose socket died without closing connects again and is listed once.
- Example on GitHub Pages: sign in against the relay from `VITE_EXTERIOR_URL`, start a live conversation with a real ACP agent, and verify tool calls, approvals, and multi-directory session switching.
- A Windows device through the relay: open OpenCode and an `npx` agent from Example without choosing a directory, verify Windows Job Object teardown on stop, and check `exterior agent check`.
- The folder dialog on a real window: choose a directory in the desktop app's Settings and see it in `exterior config get working-directory`, and check a cancelled dialog changes nothing.
