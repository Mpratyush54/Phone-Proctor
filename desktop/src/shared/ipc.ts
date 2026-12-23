/**
 * The only way the bundled pages reach anything outside themselves: Tauri IPC to the Rust core.
 * There is no fetch, WebSocket or remote URL anywhere in this frontend (CSP: connect-src ipc:).
 * Tests replace the transport with `setTransport`.
 */
export type Transport = {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  listen<T>(event: string, handler: (payload: T) => void): Promise<() => void>;
  /** A one-way message channel from Rust into this page, passed as a command argument (the terminal relay). */
  channel?<T>(handler: (message: T) => void): unknown;
};

let transport: Transport | undefined;

export function setTransport(next: Transport) { transport = next; }

async function tauri(): Promise<Transport> {
  if (transport) return transport;
  const core = await import("@tauri-apps/api/core");
  const events = await import("@tauri-apps/api/event");
  transport = {
    invoke: (command, args) => core.invoke(command, args),
    listen: async (event, handler) => events.listen(event, (e) => handler(e.payload as never)),
    channel: (handler) => { const channel = new core.Channel<never>(); channel.onmessage = handler; return channel; },
  };
  return transport;
}

/** A Rust-to-page channel for one command (needs no event permission: it belongs to that call only). */
export async function channel<T>(handler: (message: T) => void): Promise<unknown> {
  const t = await tauri();
  if (!t.channel) throw new Error("channels are not available");
  return t.channel<T>(handler);
}

export async function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  return (await tauri()).invoke<T>(command, args);
}

export async function listen<T>(event: string, handler: (payload: T) => void): Promise<() => void> {
  return (await tauri()).listen<T>(event, handler);
}

/** Errors from Rust commands arrive as `{status, code, message}`. */
export type IpcError = { status: number; code?: string; message: string; retry_after_s?: number };

export function asIpcError(err: unknown): IpcError {
  if (err && typeof err === "object" && "status" in err) return err as IpcError;
  return { status: 0, code: "NETWORK", message: typeof err === "string" ? err : "" };
}
