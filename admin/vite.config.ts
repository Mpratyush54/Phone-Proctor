import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  build: { outDir: "../server/public", emptyOutDir: true },
  server: { port: 5173, proxy: { "/api": "http://127.0.0.1:8080", "/health": "http://127.0.0.1:8080",
    // Console push: the gateway socket (GATEWAY_PORT).
    "/console": { target: "ws://127.0.0.1:8081", ws: true } } },
});
