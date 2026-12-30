import { createWebSocketStream } from "@agentclientprotocol/sdk/experimental/ws-client";
import { useAccount } from "@exterioragentprotocol/sdk/client/react";
import { LogOutIcon, PlusIcon } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { createAcpClient, useAcpState } from "@/acp/use-acp-runtime";
import { ConnectForm, ManageAgentsLink, type ConnectedAgent } from "@/components/app/connect-form";
import type { ManagedConnection } from "@/components/app/connection-pane";
import { StatusDot } from "@/components/app/connection-status";
import { RowMenu } from "@/components/app/row-menu";
import { WelcomePage } from "@/components/app/welcome-page";
import { WorkspaceTree } from "@/components/app/workspace-tree";
import { exampleClientId, exteriorRelayUrl } from "@/lib/config";
import { Button } from "@exterior/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@exterior/ui/dialog";
import { DropdownMenuItem } from "@exterior/ui/dropdown-menu";
import { ExteriorMark } from "@exterior/ui/exterior-mark";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupAction,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarRail,
  useSidebar,
} from "@exterior/ui/sidebar";
import { TooltipProvider } from "@exterior/ui/tooltip";

const ConnectionPane = lazy(() =>
  import("@/components/app/connection-pane").then((module) => ({ default: module.ConnectionPane })),
);

export function App() {
  const session = useAccount({
    relayUrl: exteriorRelayUrl(),
    clientId: exampleClientId,
    redirectUri: new URL(import.meta.env.BASE_URL, window.location.origin).href,
  });
  const [connections, setConnections] = useState<ManagedConnection[]>([]);
  const [activeId, setActiveId] = useState<string | undefined>();
  const [adding, setAdding] = useState(false);

  const openConnectionRef = useRef(session.openConnection);
  const connectionsRef = useRef(connections);

  useEffect(() => {
    openConnectionRef.current = session.openConnection;
  }, [session.openConnection]);

  useEffect(() => {
    connectionsRef.current = connections;
  }, [connections]);

  useEffect(() => {
    return () => {
      for (const connection of connectionsRef.current) {
        connection.acp.disconnect();
      }
    };
  }, []);

  const addConnection = useCallback((agent: ConnectedAgent) => {
    let initialUrl: string | undefined = agent.url;
    const acp = createAcpClient({
      defaultCwd: agent.workingDirectory,
      openStream: async (signal) => {
        const url =
          initialUrl ??
          (
            await openConnectionRef.current(
              { deviceId: agent.deviceId, agentName: agent.agentName },
              AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
            )
          ).url;
        initialUrl = undefined;
        return createWebSocketStream(url);
      },
    });
    const connection: ManagedConnection = {
      ...agent,
      id: crypto.randomUUID(),
      acp,
    };
    void acp.connect().catch(() => undefined);
    setConnections((current) => [...current, connection]);
    setActiveId(connection.id);
    setAdding(false);
  }, []);

  const disconnect = useCallback((id: string) => {
    const current = connectionsRef.current;
    const target = current.find((connection) => connection.id === id);
    target?.acp.disconnect();
    const remaining = current.filter((connection) => connection.id !== id);
    setConnections(remaining);
    setActiveId((currentActive) => (currentActive === id ? remaining[0]?.id : currentActive));
  }, []);

  const handleSignOut = useCallback(() => {
    for (const connection of connectionsRef.current) {
      connection.acp.disconnect();
    }
    session.signOut();
    setConnections([]);
    setActiveId(undefined);
    setAdding(false);
  }, [session.signOut]);

  const connectSession = { ...session, signOut: handleSignOut };
  const activeConnection = connections.find((connection) => connection.id === activeId);

  if (connections.length === 0) {
    return (
      <TooltipProvider>
        <WelcomePage session={connectSession} onConnected={addConnection} />
      </TooltipProvider>
    );
  }

  return (
    <TooltipProvider>
      <SidebarProvider>
        <Sidebar>
          <SidebarHeader className="p-4">
            <div className="flex items-center gap-3">
              <ExteriorMark className="size-8" />
              <div>
                <p className="text-sm font-semibold">Exterior</p>
                <p className="text-xs text-muted-foreground">Playground</p>
              </div>
            </div>
          </SidebarHeader>
          <SidebarContent>
            <SidebarGroup>
              <SidebarGroupLabel>Connections</SidebarGroupLabel>
              <AddConnectionAction onAdd={() => setAdding(true)} />
              <SidebarGroupContent>
                <SidebarMenu>
                  {connections.map((connection) => (
                    <ConnectionSidebarItem
                      key={connection.id}
                      connection={connection}
                      active={connection.id === activeId}
                      onSelect={() => setActiveId(connection.id)}
                      onDisconnect={() => disconnect(connection.id)}
                    />
                  ))}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
            {activeConnection && (
              <WorkspaceTree key={activeConnection.id} connection={activeConnection} />
            )}
          </SidebarContent>
          <SidebarFooter className="gap-1 border-t">
            {session.account.phase === "signed-in" ? (
              <>
                <ManageAgentsLink className="w-full" />
                <Button
                  variant="ghost"
                  className="w-full justify-start gap-2 border-0 px-2 font-normal text-muted-foreground"
                  onClick={handleSignOut}
                >
                  <LogOutIcon className="size-4" aria-hidden />
                  <span>Sign out</span>
                </Button>
              </>
            ) : (
              <Button
                variant="default"
                size="sm"
                className="w-full justify-start px-2"
                disabled={session.busy || session.account.phase === "checking"}
                onClick={session.signIn}
              >
                {session.account.phase === "checking" ? "Checking…" : "Sign in"}
              </Button>
            )}
          </SidebarFooter>
          <SidebarRail />
        </Sidebar>
        <SidebarInset className="min-h-0">
          <Suspense
            fallback={
              <p role="status" className="m-auto p-6 text-sm text-muted-foreground">
                Opening your agent…
              </p>
            }
          >
            {connections.map((connection) => (
              <ConnectionPane
                key={connection.id}
                connection={connection}
                active={connection.id === activeId}
              />
            ))}
          </Suspense>
        </SidebarInset>
      </SidebarProvider>
      <Dialog open={adding} onOpenChange={setAdding}>
        <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto p-6 sm:max-w-md">
          <DialogHeader className="sr-only">
            <DialogTitle>Add a connection</DialogTitle>
            <DialogDescription>Choose another agent on an online device.</DialogDescription>
          </DialogHeader>
          {adding && <ConnectForm session={connectSession} onConnected={addConnection} />}
        </DialogContent>
      </Dialog>
    </TooltipProvider>
  );
}

function ConnectionSidebarItem({
  connection,
  active,
  onSelect,
  onDisconnect,
}: {
  connection: ManagedConnection;
  active: boolean;
  onSelect: () => void;
  onDisconnect: () => void;
}) {
  const status = useAcpState(connection.acp, (state) => state.status);
  return (
    <SidebarMenuItem>
      <SidebarMenuButton isActive={active} onClick={onSelect}>
        <span className="flex size-4 shrink-0 items-center justify-center">
          <StatusDot status={status} />
        </span>
        <span>{connection.label}</span>
      </SidebarMenuButton>
      <RowMenu label={`Actions for ${connection.label}`}>
        <DropdownMenuItem className="text-destructive" onClick={onDisconnect}>
          Disconnect
        </DropdownMenuItem>
      </RowMenu>
    </SidebarMenuItem>
  );
}

function AddConnectionAction({ onAdd }: { onAdd: () => void }) {
  const { setOpenMobile } = useSidebar();
  return (
    <SidebarGroupAction
      title="Add a connection"
      onClick={() => {
        setOpenMobile(false);
        onAdd();
      }}
    >
      <PlusIcon />
      <span className="sr-only">Add a connection</span>
    </SidebarGroupAction>
  );
}
