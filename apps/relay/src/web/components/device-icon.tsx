import type { DevicePlatform } from "@exterioragentprotocol/sdk";
import { LaptopIcon } from "lucide-react";

const platformNames: Record<string, string> = {
  macos: "macOS",
  windows: "Windows",
  linux: "Linux",
};

export function platformName(platform: DevicePlatform): string {
  return platformNames[platform] ?? platform;
}

export function DeviceIcon({ platform, className }: { platform: DevicePlatform; className?: string }) {
  const sizeClass = className ?? "size-[1em]";
  if (platform === "macos") {
    return (
      <svg viewBox="0 0 24 24" fill="currentColor" className={sizeClass} aria-hidden>
        <path d="M18.71 19.5c-.83 1.24-1.71 2.45-3.05 2.47-1.34.03-1.77-.79-3.29-.79-1.53 0-2 .77-3.27.82-1.31.05-2.3-1.32-3.14-2.53C4.25 17 2.94 12.45 4.7 9.39c.87-1.52 2.43-2.48 4.12-2.51 1.28-.02 2.5.87 3.29.87.78 0 2.26-1.07 3.81-.91.65.03 2.47.26 3.64 1.98-.09.06-2.17 1.28-2.15 3.81.03 3.02 2.65 4.03 2.68 4.04-.03.07-.42 1.44-1.38 2.83M15.96 6.32c.67-.81 1.12-1.94 1-3.07-.97.04-2.14.65-2.83 1.46-.61.71-1.15 1.86-1 2.96 1.08.08 2.17-.55 2.83-1.35" />
      </svg>
    );
  }
  if (platform === "windows") {
    return (
      <svg viewBox="0 0 24 24" fill="currentColor" className={sizeClass} aria-hidden>
        <path d="M3 5.55 10.35 4.5v7.1H3V5.55Zm8.4-1.2L21 3v8.6h-9.6V4.35ZM3 12.4h7.35v7.1L3 18.45V12.4Zm8.4 0H21V21l-9.6-1.35V12.4Z" />
      </svg>
    );
  }
  if (platform === "linux") {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={sizeClass} aria-hidden>
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <path d="m7 9 3 3-3 3" />
        <path d="M13 15h4" />
      </svg>
    );
  }
  return <LaptopIcon className={sizeClass} aria-hidden />;
}
