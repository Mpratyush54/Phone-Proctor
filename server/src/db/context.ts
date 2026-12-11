import { AsyncLocalStorage } from "node:async_hooks";
import type { Client } from "pg";

export interface MutationContext {
  client: Client;
  pending: Array<() => Promise<void>>;
  rollback: Array<() => Promise<void>>;
  /**
   * True once the write job that owns this context has settled (committed its part, failed or was
   * cut off, #131). Code still running in its async context afterwards (a handler that outlived its
   * deadline, a callback it scheduled) must not change state any more: its SQL would land in a later
   * job's transaction and its memory changes would escape that job's undo record.
   */
  settled?: () => boolean;
}

/** All writes for one acknowledged operation share one database transaction. */
export const mutationContext = new AsyncLocalStorage<MutationContext>();

export const settledError = () => Object.assign(
  new Error("state change refused: the write job this code belongs to has already settled (finished, failed or timed out)"),
  { code: "JOB_SETTLED" });

/** Throws when called from the async context of a write job that has already settled. */
export function assertJobLive(context = mutationContext.getStore()): void {
  if (context?.settled?.()) throw settledError();
}

export async function drainMutationWrites(): Promise<void> {
  const context = mutationContext.getStore();
  if (!context) return;
  while (context.pending.length) await context.pending.shift()!();
}
