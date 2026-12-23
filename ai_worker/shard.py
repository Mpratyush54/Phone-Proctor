"""Exam sharding (#127): N AI worker processes per exam, each watching the sessions whose id hashes
to its shard.

Rendezvous (highest random weight) hashing, the same function as server/src/shard.ts: every shard
scores a session with SHA-256("<session id>:<shard>") (first 8 bytes, big-endian) and the highest
score wins, the lowest shard on a tie. Adding a worker moves only the sessions the new shard wins
(about 1/n of them), so a resized exam keeps most baselines and open episodes where they are.
"""

from __future__ import annotations

import hashlib
import re

#: Most shards per exam (server: MAX_WORKER_SHARDS).
MAX_SHARDS = 64
_SPEC = re.compile(r"^\s*(\d{1,3})\s*/\s*(\d{1,3})\s*$")


def shard_of(session_id: str, count: int) -> int:
    if count <= 1:
        return 0
    best, winner = -1, 0
    for index in range(count):
        score = int.from_bytes(hashlib.sha256(f"{session_id}:{index}".encode()).digest()[:8], "big")
        if score > best:
            best, winner = score, index
    return winner


def parse_shard(spec: str) -> tuple[int, int]:
    """'i/n' -> (i, n) with 0 <= i < n <= MAX_SHARDS; ValueError otherwise. Empty: the only shard."""
    if not spec.strip():
        return 0, 1
    match = _SPEC.match(spec)
    if not match:
        raise ValueError("AI_WORKER_SHARD must look like 0/4")
    index, count = int(match.group(1)), int(match.group(2))
    if not 1 <= count <= MAX_SHARDS or index >= count:
        raise ValueError(f"AI_WORKER_SHARD needs 0 <= shard < shards <= {MAX_SHARDS}")
    return index, count
