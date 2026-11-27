import { AsyncLocalStorage } from "node:async_hooks";
import type { Client } from "pg";

export interface MutationContext {
  client: Client;
  pending: Array<() => Promise<void>>;
  rollback: Array<() => Promise<void>>;
}

/** All writes for one acknowledged operation share one database transaction. */
export const mutationContext = new AsyncLocalStorage<MutationContext>();

export async function drainMutationWrites(): Promise<void> {
  const context = mutationContext.getStore();
  if (!context) return;
  while (context.pending.length) await context.pending.shift()!();
}
