import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { dedupe: ["react", "react-dom"] },
  clearScreen: false,
  server: { host: "127.0.0.1", port: 47103, strictPort: true },
  build: { outDir: "dist", emptyOutDir: true },
  test: { environment: "jsdom" },
});
