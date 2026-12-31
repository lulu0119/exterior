import { build as esbuild } from "esbuild";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { build as viteBuild } from "vite";

const root = fileURLToPath(new URL("..", import.meta.url));
const distDir = join(root, "dist");

await viteBuild({ root });

await Promise.all([
  esbuild({
    entryPoints: [join(root, "src/content/content-bridge.ts")],
    outfile: join(distDir, "content-bridge.js"),
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "chrome120",
    sourcemap: false,
    minify: true,
  }),
  esbuild({
    entryPoints: [join(root, "src/content/page-observer.ts")],
    outfile: join(distDir, "page-observer.js"),
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "chrome120",
    sourcemap: false,
    minify: true,
  }),
]);
