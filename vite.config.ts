import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";

const serverPort = Number(process.env.PORT ?? 8787);

export default defineConfig({
  root: "client",
  publicDir: "public",
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@shared": fileURLToPath(new URL("./shared", import.meta.url)) } },
  build: { outDir: "../dist/client", emptyOutDir: true },
  server: {
    port: 5173,
    host: true,
    proxy: {
      "/ws": { target: `ws://localhost:${serverPort}`, ws: true },
      "/api": { target: `http://localhost:${serverPort}` },
    },
  },
  test: {
    root: ".",
    // `npm test` runs the mocked suite; `npm run test:live` runs only the paid real-provider smoke test.
    include: process.env.LIVE_TESTS ? ["tests/live/**/*.live.ts"] : ["tests/**/*.test.ts"],
    environment: "node",
  },
} as any);
