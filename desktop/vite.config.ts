import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ADMIN_QUESTIONS = fileURLToPath(new URL("../admin/src/questions/", import.meta.url));
const DESKTOP_QUESTIONS = fileURLToPath(new URL("src/questions/", import.meta.url));
/**
 * Question renderers the exam window replaces with its own editors (CodeMirror, xterm.js, KaTeX, the
 * design canvas). Every import of these admin modules, including the console's own exam page and its
 * renderer table, resolves to desktop/src/questions/<name>.tsx. The original stays reachable as
 * `@admin/questions/<name>.reference` for the parts the desktop version reuses.
 */
export const QUESTION_OVERRIDES = ["content", "coding", "sql", "math", "system_design"];

const same = (a: string, b: string) => path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase();

function desktopQuestions(): Plugin {
  return {
    name: "desktop-question-overrides",
    enforce: "pre",
    async resolveId(source, importer, options) {
      // The `@admin` alias may already have made the source an absolute path.
      const reference = /(?:^@admin\/questions\/|[\\/]admin[\\/]src[\\/]questions[\\/])([a-z_]+)\.reference$/.exec(source);
      // The query keeps the original from being redirected again when Vite resolves the id a second time.
      if (reference) return path.join(ADMIN_QUESTIONS, `${reference[1]}.tsx`) + "?reference";
      if (source.includes("?reference")) return null;
      if (!importer || source.startsWith("\0") || !(source.startsWith(".") || source.startsWith("@admin/") || path.isAbsolute(source))) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (!resolved) return null;
      const file = resolved.id.split("?")[0];
      for (const name of QUESTION_OVERRIDES) {
        if (same(file, path.join(ADMIN_QUESTIONS, `${name}.tsx`))) return path.join(DESKTOP_QUESTIONS, `${name}.tsx`);
      }
      return null;
    },
  };
}

// Two pages, both bundled into the app (no remote content):
//   index.html - sign-in, consent, pair your phone, waiting and error screens (main window)
//   exam.html  - the exam renderer (exam window); talks to Rust only, never to the network
// `@admin` reuses the console's pure modules (copy, autosave, labels, ...) and CSS so the exam
// looks and reads exactly like admin/src/pages/Candidate.tsx.
export default defineConfig({
  plugins: [desktopQuestions(), react()],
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
