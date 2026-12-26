import type { DesktopDownload, HighlightedCode, SetupGuideData } from "../../shared/account-web.js";
import { highlight } from "./highlight.js";

const previewPackage = "https://pkg.pr.new/lulu0119/exterior@main";
const runner = `npx --package=${previewPackage} -- exterior`;
const latestRelease = "https://github.com/lulu0119/exterior/releases/latest";
const maxHighlightedEntries = 64;

type HighlightedGuide = {
  prompt: HighlightedCode;
  commands: HighlightedCode;
  afterLogin: HighlightedCode;
};

const highlightedByRelayUrl = new Map<string, HighlightedGuide>();

function readHighlightedGuide(relayUrl: string): HighlightedGuide {
  const existing = highlightedByRelayUrl.get(relayUrl);
  if (existing) return existing;
  if (highlightedByRelayUrl.size >= maxHighlightedEntries) {
    const oldest = highlightedByRelayUrl.keys().next().value;
    if (oldest !== undefined) highlightedByRelayUrl.delete(oldest);
  }
  const built: HighlightedGuide = {
    prompt: highlight(agentPrompt(relayUrl), "markdown"),
    commands: highlight(shellSteps(relayUrl), "shellscript"),
    afterLogin: highlight(afterLogin(relayUrl), "shellscript"),
  };
  highlightedByRelayUrl.set(relayUrl, built);
  return built;
}

export function setupGuide(relayUrl: string, userAgent = ""): SetupGuideData {
  const highlighted = readHighlightedGuide(relayUrl);
  return {
    relayUrl,
    download: desktopDownload(userAgent),
    releaseUrl: latestRelease,
    ...highlighted,
  };
}

export function desktopDownload(userAgent: string): DesktopDownload | undefined {
  const file = (name: string) => `${latestRelease}/download/${name}`;
  if (/Android|iPhone/.test(userAgent)) return undefined;
  if (/Macintosh/.test(userAgent)) return { platform: "macOS", href: file("Exterior-macos-arm64.dmg") };
  if (/Windows/.test(userAgent)) return { platform: "Windows", href: file("Exterior-windows-x64-setup.exe") };
  if (/Linux/.test(userAgent)) {
    const arm = /aarch64|arm64/i.test(userAgent);
    return { platform: "Linux", href: file(`Exterior-linux-${arm ? "arm64" : "x64"}.AppImage`) };
  }
  return undefined;
}

function agentPrompt(relayUrl: string): string {
  return `Connect this computer to Exterior so my web page can use the ACP agents installed here.

Exterior relay: ${relayUrl}

1. Sign this device in. It prints a link with the code filled in. Ask me to open that link and approve it, then wait for sign-in to finish.

   \`\`\`sh
   ${runner} login --relay ${relayUrl}
   \`\`\`

2. Configure each agent already installed on this computer. Use one id from \`registry search\` per installed agent (for example \`opencode\`).

   \`\`\`sh
   ${runner} registry search
   ${runner} agent add <type>
   ${runner} agent list
   \`\`\`

3. Keep this device online. Keep it running in the foreground so the page sees this device.

   \`\`\`sh
   ${runner} daemon --relay ${relayUrl}
   \`\`\`

Limits:

- Do not use sudo or install anything globally.
- Do not write API keys or tokens into the config. If an agent needs environment variables, ask me first.
- If node (22 or newer) or npx is missing, stop and tell me.

When the daemon is online, tell me which agents were configured and remind me to return to the page.`;
}

function shellSteps(relayUrl: string): string {
  return `# 1. Sign this device in, then approve the code it prints
${runner} login --relay ${relayUrl}

# 2. Configure an agent that is installed here
${runner} registry search
${runner} agent add opencode

# 3. Keep the device online
${runner} daemon --relay ${relayUrl}`;
}

function afterLogin(relayUrl: string): string {
  return `# Configure an agent that is installed here
${runner} registry search
${runner} agent add opencode

# Keep the device online
${runner} daemon --relay ${relayUrl}`;
}
