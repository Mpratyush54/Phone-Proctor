import React from "react";

/**
 * Terminal panel (contracts/v1/schemas/terminal.schema.json): the program runs in the server's
 * sandbox; this panel only shows its output and sends what the candidate types. The desktop
 * renderer can drive xterm.js with the same messages.
 */
export function TerminalPanel({ open, start, disabled }: { open: () => Promise<{ url: string }>; start: () => Record<string, unknown>; disabled?: boolean }) {
  const [lines, setLines] = React.useState<{ kind: string; text: string }[]>([]);
  const [input, setInput] = React.useState("");
  const [state, setState] = React.useState<"idle" | "starting" | "running">("idle");
  const socket = React.useRef<WebSocket>();
  const append = (kind: string, text: string) => setLines((l) => [...l.slice(-400), { kind, text }]);
  React.useEffect(() => () => socket.current?.close(), []);
  async function launch() {
    setLines([]); setState("starting");
    try {
      const { url } = await open();
      const ws = new WebSocket(new URL(url, window.location.href).toString().replace(/^http/, "ws"));
      socket.current = ws;
      ws.onopen = () => ws.send(JSON.stringify({ type: "start", ...start() }));
      ws.onmessage = (event) => {
        const m = JSON.parse(String(event.data));
        if (m.type === "ready") setState("running");
        else if (m.type === "stdout" || m.type === "stderr") append(m.type, m.data);
        else if (m.type === "compile") append(m.ok ? "info" : "stderr", m.ok ? "Compiled.\n" : m.output + "\n");
        else if (m.type === "exit") append("info", `\nProgram exited with code ${m.code} after ${m.timeMs} ms.\n`);
        else if (m.type === "killed") append("info", `\nStopped: ${String(m.reason).replace(/_/g, " ")}.\n`);
        else if (m.type === "error") append("stderr", m.message + "\n");
      };
      ws.onclose = () => { setState("idle"); socket.current = undefined; };
    } catch (error) { append("stderr", (error as Error).message + "\n"); setState("idle"); }
  }
  function send(event: React.FormEvent) {
    event.preventDefault();
    socket.current?.send(JSON.stringify({ type: "stdin", data: input + "\n" }));
    append("stdin", input + "\n");
    setInput("");
  }
  return <div className="q-terminal">
    <div className="q-tools">
      {state === "idle" ? <button type="button" className="button-small" disabled={disabled} onClick={() => void launch()}>Open terminal</button>
        : <><button type="button" className="button-small" onClick={() => socket.current?.send(JSON.stringify({ type: "eof" }))}>Send end of input</button>
          <button type="button" className="button-small" onClick={() => socket.current?.send(JSON.stringify({ type: "kill" }))}>Stop</button></>}
      <span className="field-help">Runs on the exam server, never on this laptop. Sessions are logged for your examiners.</span>
    </div>
    <pre className="q-terminal-output" aria-live="polite">{lines.map((l, i) => <span key={i} className={`q-term-${l.kind}`}>{l.text}</span>)}{state === "starting" ? "Starting…" : ""}</pre>
    {state === "running" && <form onSubmit={send} className="q-inline"><input className="mono" aria-label="Terminal input" value={input} onChange={(e) => setInput(e.target.value)} autoComplete="off" spellCheck={false}/>
      <button className="button-small">Send</button></form>}
  </div>;
}
