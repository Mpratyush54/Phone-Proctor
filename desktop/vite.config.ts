import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

// Two pages, both bundled into the app (no remote content):
//   index.html - sign-in, consent, pair your phone, waiting and error screens (main window)
//   exam.html  - the exam renderer (exam window); talks to Rust only, never to the network
// `@admin` reuses the console's pure modules (copy, autosave, labels, ...) and CSS so the exam
// looks and reads exactly like admin/src/pages/Candidate.tsx.
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@admin": fileURLToPath(new URL("../admin/src", import.meta.url)),
    },
    // The console's modules import these by name: resolve them from this package.
    dedupe: ["react", "react-dom", "react-router-dom", "qrcode-generator"],
  },
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  build: {
    outDir: "dist",
    target: "es2021",
    sourcemap: false,
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL("index.html", import.meta.url)),
        exam: fileURLToPath(new URL("exam.html", import.meta.url)),
      },
    },
  },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
  },
});
