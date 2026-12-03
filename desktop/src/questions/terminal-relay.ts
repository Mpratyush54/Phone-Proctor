/**
 * The sandbox terminal through the Rust core. The page never opens a socket (CSP connect-src ipc:):
 * `terminal_open` asks Rust to get the one-time ticket and open the server's terminal WebSocket
 * (contracts/v1/schemas/terminal.schema.json); the server's messages come back on a channel that
 * belongs to that call only; the page's messages go through `terminal_send`, validated in Rust.
 */
import { channel, invoke } from "../shared/ipc";
import type { ClientMessage } from "./line-discipline";

export type ServerMessage =
  | { type: "ready"; session: string; limits: Record<string, unknown> }
  | { type: "compile"; ok: boolean; output: string }
  | { type: "stdout" | "stderr"; data: string }
  | { type: "exit"; code: number | null; timeMs: number; memoryKb: number }
  | { type: "killed"; reason: string }
  | { type: "error"; message: string }
  /** Rust: the relay closed (the server ended the session or the connection dropped). */
  | { type: "closed" };

export type TerminalMessage = ClientMessage | { type: "resize"; cols: number; rows: number };

export type TerminalHandle = { send(message: TerminalMessage): Promise<void>; close(): Promise<void> };

export async function openTerminal(number: number, start: Record<string, unknown>, onMessage: (message: ServerMessage) => void): Promise<TerminalHandle> {
  const events = await channel<ServerMessage>(onMessage);
  const { id } = await invoke<{ id: string }>("terminal_open", { number, start, events });
  return {
    send: (message) => invoke("terminal_send", { id, message }),
    close: () => invoke("terminal_close", { id }),
  };
}
