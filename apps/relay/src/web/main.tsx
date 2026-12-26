import "@vitejs/plugin-react/preamble";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { DashboardData, SetupGuideData } from "../shared/account-web.js";
import { Dashboard } from "./pages/dashboard";
import { readProps } from "./props";

const root = document.querySelector("#root");
if (!root) throw new Error("Missing #root");
const blank = { code: "", html: "" };
const props = readProps<{ data: DashboardData; guide: SetupGuideData } | undefined>(undefined);
createRoot(root).render(
  <StrictMode>
    <Dashboard
      initialData={props?.data ?? { userName: "", devices: [], sessions: [], grants: [], agentIcons: {} }}
      guide={props?.guide ?? { relayUrl: window.location.origin, releaseUrl: "https://github.com/lulu0119/exterior/releases/latest", prompt: blank, commands: blank, afterLogin: blank }}
    />
  </StrictMode>,
);
