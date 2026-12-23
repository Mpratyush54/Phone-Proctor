import { createHash } from "node:crypto";

/** Most AI worker shards per exam (`/worker/state?shards=`). */
export const MAX_WORKER_SHARDS = 64;

/**
 * The AI worker shard that watches a session when an exam runs `count` workers (#127).
 * Rendezvous (highest random weight) hashing: every shard scores the session with
 * SHA-256("<session id>:<shard>") and the highest score wins (lowest shard on a tie). Adding a
 * shard moves only the sessions the new shard wins (about 1/n), and removing one moves only its
 * own. ai_worker/shard.py implements the same function; both are pinned by shared test vectors.
 */
export function shardOf(sessionId: string, count: number): number {
  if (!Number.isSafeInteger(count) || count <= 1) return 0;
  let best = -1n, winner = 0;
  for (let index = 0; index < count; index++) {
    const score = createHash("sha256").update(`${sessionId}:${index}`, "utf8").digest().readBigUInt64BE(0);
    if (score > best) { best = score; winner = index; }
  }
  return winner;
}
