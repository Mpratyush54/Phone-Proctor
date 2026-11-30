import { describe, expect, it } from "vitest";
import conf from "../../src-tauri/tauri.conf.json";

const csp = conf.app.security.csp as Record<string, string>;

/** Phase 2 editors (CodeMirror, xterm.js, KaTeX, the canvas) must not widen the exam page's CSP. */
describe("content security policy", () => {
  it("allows IPC as the only connection", () => {
    expect(csp["connect-src"].split(/\s+/).sort()).toEqual(["http://ipc.localhost", "ipc:"]);
  });

  it("loads scripts, styles, fonts and images only from the bundle", () => {
    expect(csp["default-src"]).toBe("'self'");
    expect(csp["script-src"]).toBe("'self'");
    expect(csp["style-src"]).toBe("'self' 'unsafe-inline'");
    expect(csp["font-src"]).toBe("'self' data:");
    expect(csp["img-src"]).toBe("'self' data: blob:");
    for (const directive of ["media-src", "object-src", "frame-src", "worker-src", "base-uri", "form-action"]) expect(csp[directive], directive).toBe("'none'");
    for (const [directive, value] of Object.entries(csp)) expect(value, directive).not.toMatch(/https?:\/\/(?!ipc\.localhost)|\*|'unsafe-eval'|wss?:/);
  });

  it("the exam page's sources open no sockets and fetch nothing but the IPC shim", () => {
    const sources = import.meta.glob(["../**/*.ts", "../**/*.tsx", "!../**/*.test.*"], { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    expect(Object.keys(sources).length).toBeGreaterThan(15);
    for (const [file, text] of Object.entries(sources)) {
      expect(text, file).not.toMatch(/new WebSocket|EventSource|XMLHttpRequest|navigator\.sendBeacon|https?:\/\/(?!ipc\.localhost|exam\.local)[a-z]/);
    }
  });
});
