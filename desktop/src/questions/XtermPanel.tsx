/**
 * The sandbox terminal (coding questions) and the interactive SQL console, drawn with xterm.js.
 * Programs run on the exam server's isolated runner, never on this laptop; this panel shows their
 * output and sends what the candidate types a line at a time (line-discipline.ts) through the Rust
 * relay (terminal-relay.ts).
 */
import React from "react";
import "./editors.css";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { LineDiscipline } from "./line-discipline";
import { openTerminal, type ServerMessage, type TerminalHandle } from "./terminal-relay";

/** What the panel needs from a terminal (xterm.js; tests pass a fake). */
export type TerminalLike = {
  open(parent: HTMLElement): void; write(data: string): void; focus(): void; dispose(): void;
  onData(handler: (data: string) => void): { dispose(): void };
  resize?(cols: number, rows: number): void;
};
export type TerminalFactory = () => TerminalLike;

const ROWS = 14;
export const createXterm: TerminalFactory = () => new Terminal({
  convertEol: true, cursorBlink: true, rows: ROWS, cols: 80, scrollback: 2000, fontSize: 14,
  fontFamily: "ui-monospace, SFMono-Regular, Consolas, monospace", disableStdin: false, allowProposedApi: false,
  theme: { background: "#111418", foreground: "#e6e9ee", cursor: "#e6e9ee", red: "#ff8a80", brightBlack: "#b0b8c4" },
});

/** The terminal implementation (tests replace `terminals.create`; jsdom has no canvas or matchMedia). */
export const terminals: { create: TerminalFactory } = { create: createXterm };

const DIM = "\x1b[90m", RED = "\x1b[31m", RESET = "\x1b[0m";

/** How one server message is written to the terminal. */
export function render(message: ServerMessage): string {
  switch (message.type) {
    case "ready": return "";
    case "stdout": return message.data;
    case "stderr": return RED + message.data + RESET;
    case "compile": return message.ok ? `${DIM}Compiled.${RESET}\n` : RED + message.output + RESET + "\n";
    case "exit": return `\n${DIM}Program exited with code ${message.code} after ${message.timeMs} ms.${RESET}\n`;
    case "killed": return `\n${DIM}Stopped: ${String(message.reason).replace(/_/g, " ")}.${RESET}\n`;
    case "error": return RED + message.message + RESET + "\n";
    case "closed": return "";
  }
}

export type XtermPanelProps = {
  number: number; start: () => Record<string, unknown>; disabled?: boolean;
  /** "sql": the interactive SQL console (one statement per line; the database client prints its own prompt). */
  mode?: "program" | "sql";
  factory?: TerminalFactory;
};

export function XtermPanel({ number, start, disabled, mode = "program", factory = terminals.create }: XtermPanelProps) {
  const host = React.useRef<HTMLDivElement>(null);
  const terminal = React.useRef<TerminalLike>();
  const relay = React.useRef<TerminalHandle>();
  const [state, setState] = React.useState<"idle" | "starting" | "running">("idle");

  React.useEffect(() => {
    const term = factory();
    term.open(host.current!);
    terminal.current = term;
    term.write(`${DIM}${mode === "sql" ? "SQL console: a throwaway copy of the question's database." : "Terminal: your program runs on the exam server."}${RESET}\n`);
    const discipline = new LineDiscipline();
    const typing = term.onData((data) => {
      const current = relay.current;
      if (!current) return;
      const { echo, send } = discipline.input(data);
      if (echo) term.write(echo);
      for (const message of send) void current.send(message).catch(() => undefined);
    });
    return () => { typing.dispose(); term.dispose(); void relay.current?.close().catch(() => undefined); relay.current = undefined; };
  }, [factory, mode]);

  async function launch() {
    const term = terminal.current!;
    setState("starting");
    term.write(`${DIM}Starting…${RESET}\n`);
    try {
      relay.current = await openTerminal(number, start(), (message) => {
        const text = render(message);
        if (text) term.write(text);
        if (message.type === "ready") {
          setState("running");
          const cols = Math.max(40, Math.min(160, Math.floor((host.current?.clientWidth || 680) / 8.5)));
          void relay.current?.send({ type: "resize", cols, rows: ROWS }).catch(() => undefined);
          term.focus();
        }
        if (message.type === "closed") { setState("idle"); relay.current = undefined; }
      });
    } catch (error) {
      term.write(RED + ((error as { message?: string }).message || "The terminal could not start.") + RESET + "\n");
      setState("idle");
    }
  }

  return <div className="q-terminal">
    <div className="q-tools">
      {state === "idle" ? <button type="button" className="button-small" disabled={disabled} onClick={() => void launch()}>{mode === "sql" ? "Open SQL console" : "Open terminal"}</button>
        : <><button type="button" className="button-small" disabled={state !== "running"} onClick={() => void relay.current?.send({ type: "eof" })}>Send end of input</button>
          <button type="button" className="button-small" disabled={state !== "running"} onClick={() => void relay.current?.send({ type: "kill" })}>Stop</button></>}
      <span className="field-help">Runs on the exam server, never on this laptop. Sessions are logged for your examiners.</span>
    </div>
    <div ref={host} className="q-xterm" role="group" aria-label={mode === "sql" ? "SQL console" : "Terminal"} onClick={() => terminal.current?.focus()}/>
  </div>;
}
