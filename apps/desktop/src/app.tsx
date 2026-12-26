import { Button } from "@exterior/ui/button";
import { ExteriorMark } from "@exterior/ui/exterior-mark";
import { cn } from "cn";
import { BotIcon, RadioTowerIcon, SettingsIcon, XIcon } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { AgentsSection } from "./agents-section";
import { api } from "./api";
import { DesktopProvider, useDesktopState } from "./desktop-store";
import { RelaysSection } from "./relays-section";
import { SettingsSection } from "./settings-section";

const sections = [
  { id: "relays", label: "Relays", icon: RadioTowerIcon },
  { id: "agents", label: "Agents", icon: BotIcon },
  { id: "settings", label: "Settings", icon: SettingsIcon },
] as const;

type SectionId = (typeof sections)[number]["id"];

const overlayTitleBar = "__TAURI_INTERNALS__" in window && /\bMac/.test(navigator.userAgent);

export function App() {
  return (
    <DesktopProvider>
      <AppShell />
    </DesktopProvider>
  );
}

function AppShell() {
  const [section, setSection] = useState<SectionId>("relays");
  const { deviceName, appError, dismissAppError } = useDesktopState();

  useEffect(() => {
    if (!overlayTitleBar) return;
    const onDown = (event: MouseEvent) => {
      if (event.button !== 0 || event.detail !== 1) return;
      const target = event.target instanceof Element ? event.target : null;
      const region = target?.closest("[data-tauri-drag-region]");
      if (!region || region.getAttribute("data-tauri-drag-region") === "false") return;
      event.preventDefault();
      event.stopPropagation();
      void api.dragWindow();
    };
    document.addEventListener("mousedown", onDown, true);
    return () => document.removeEventListener("mousedown", onDown, true);
  }, []);

  const current = sections.find((item) => item.id === section) ?? sections[0];

  return (
    <div className="flex h-dvh overflow-hidden bg-background">
      <aside className="flex w-[220px] shrink-0 flex-col border-r border-border bg-muted">
        {overlayTitleBar ? <div data-tauri-drag-region className="h-12 shrink-0" /> : null}
        <div data-tauri-drag-region className="flex items-center gap-2 p-3">
          <ExteriorMark className="size-8" />
          <div className="min-w-0">
            <p className="truncate text-sm leading-5 font-semibold">Exterior</p>
            {deviceName ? <p className="truncate text-xs leading-4 text-muted-foreground">{deviceName}</p> : null}
          </div>
        </div>
        <nav aria-label="Sections" className="flex flex-col gap-1 px-3">
          {sections.map((item) => {
            const Icon = item.icon;
            const selected = item.id === section;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={selected ? "page" : undefined}
                onClick={() => setSection(item.id)}
                className={cn(
                  "flex h-8 items-center gap-2 rounded-md px-3 text-left text-sm",
                  selected ? "bg-primary font-medium text-primary-foreground" : "text-foreground",
                )}
              >
                <Icon className="size-4 shrink-0" />
                {item.label}
              </button>
            );
          })}
        </nav>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <header data-tauri-drag-region className="flex h-12 shrink-0 items-center border-b border-border px-8">
          <h1 id="section-title" className="text-sm font-semibold">{current.label}</h1>
        </header>
        {appError ? (
          <div role="alert" className="flex items-center justify-between gap-3 border-b border-danger-200 bg-danger-50 px-4 py-2 text-sm text-danger-700 dark:border-danger-900 dark:bg-danger-950 dark:text-danger-300">
            <span className="selectable min-w-0 flex-1">{appError}</span>
            <Button size="icon" variant="ghost" aria-label="Dismiss error" onClick={dismissAppError}>
              <XIcon className="size-4" />
            </Button>
          </div>
        ) : null}
        <SectionPane open={section === "relays"}><RelaysSection /></SectionPane>
        <SectionPane open={section === "agents"}><AgentsSection /></SectionPane>
        <SectionPane open={section === "settings"}><SettingsSection /></SectionPane>
      </div>
    </div>
  );
}

function SectionPane({ open, children }: { open: boolean; children: ReactNode }) {
  return <div className={cn("min-h-0 flex-1 overflow-y-auto p-4", !open && "hidden")}>{children}</div>;
}
