/**
 * The only way the bundled pages reach anything outside themselves: Tauri IPC to the Rust core.
 * There is no fetch, WebSocket or remote URL anywhere in this frontend (CSP: connect-src ipc:).
 * Tests replace the transport with `setTransport`.
 */
export type Transport = {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  listen<T>(event: string, handler: (payload: T) => void): Promise<() => void>;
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
  };
  return transport;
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
