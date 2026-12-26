import type { AgentSlot, DevicePlatform } from "@exterioragentprotocol/sdk";
import type { ConnectionInfo } from "@exterioragentprotocol/sdk/relay";

export type LiveSessionInfo = ConnectionInfo;

export type DeviceView = {
  id: string;
  hostname: string;
  platform?: DevicePlatform;
  online: boolean;
  agents: readonly AgentSlot[];
  lastSeenAt: number;
};

export type AccountView = { name: string; image?: string };

export type DashboardData = {
  userName: string;
  userImage?: string;
  devices: DeviceView[];
  sessions: LiveSessionInfo[];
  grants: GrantedApp[];
  agentIcons: Record<string, string>;
};

export type HighlightedCode = { code: string; html: string };

export type DesktopDownload = { platform: string; href: string };

export type SetupGuideData = {
  relayUrl: string;
  download?: DesktopDownload;
  releaseUrl: string;
  prompt: HighlightedCode;
  commands: HighlightedCode;
  afterLogin: HighlightedCode;
};

export type GrantedApp = {
  clientId: string;
  clientName: string;
  logoUri?: string;
  origin?: string;
  scopes: string[];
  grantedAt: string;
};

export type AppRegistrationResponse = {
  config: {
    relayUrl: string;
    clientId: string;
    redirectUri: string;
  };
  clientSecret?: string;
};

export type PermissionView = { scope: string; title: string; detail: string };

export type AccountPage =
  | { kind: "sign-in"; query: string; configured: boolean }
  | {
    kind: "consent";
    query: string;
    clientId: string;
    clientName: string;
    origin: string;
    redirectUri: string;
    clientUri?: string;
    logoUri?: string;
    local: boolean;
    account: AccountView;
    permissions: PermissionView[];
  }
  | { kind: "device-code"; account: AccountView; userCode?: string; problem?: string }
  | { kind: "device"; userCode: string; account: AccountView }
  | { kind: "device-approved"; guide: SetupGuideData }
  | { kind: "app-registration"; clientName: string; redirectUri: string; approval: string; account: AccountView }
  | { kind: "message"; tone: "success" | "neutral" | "error"; title: string; message: string; details?: string; action?: { label: string; href: string } };
