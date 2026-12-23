export type Snapshot = {
  exam_id: string;
  stream_seq: number;
  readiness: string;
  sessions: Array<Record<string, unknown> & { session_id: string }>;
};

export type Delta = { exam_id: string; stream_seq: number; op: string; session_id?: string; patch?: Record<string, unknown>; payload?: unknown };

export function applyDelta(snap: Snapshot, delta: Delta): Snapshot | "resnapshot" {
  if (delta.exam_id !== snap.exam_id) return "resnapshot";
  if (delta.stream_seq <= snap.stream_seq) return snap; // duplicate ignored
  if (delta.stream_seq !== snap.stream_seq + 1) return "resnapshot";
  const sessions = snap.sessions.map((s) => ({ ...s }));
  if (delta.op === "remove" && delta.session_id) {
    return { ...snap, stream_seq: delta.stream_seq, sessions: sessions.filter((s) => s.session_id !== delta.session_id) };
  }
  if (delta.session_id && delta.patch) {
    const idx = sessions.findIndex((s) => s.session_id === delta.session_id);
    if (idx >= 0) sessions[idx] = { ...sessions[idx], ...delta.patch };
    else return "resnapshot"; // An inserted row needs a complete, authorized snapshot.
  }
  return { ...snap, stream_seq: delta.stream_seq, sessions };
}

/** A console push batch (server push.ts): rows from_seq..to_seq merged into one entry per session. */
export type DeltaBatch = { exam_id?: string; from_seq: number; to_seq: number;
  items: Array<{ session_id: string; op: "upsert" | "remove"; patch?: Record<string, unknown> }> };

/**
 * Apply a push batch. Merged patches carry the latest value of every field they touch, so a batch
 * that overlaps the snapshot (from_seq <= stream_seq) is safe to apply; only a gap needs a snapshot.
 */
export function applyBatch(snap: Snapshot, batch: DeltaBatch): Snapshot | "resnapshot" {
  if (batch.exam_id !== undefined && batch.exam_id !== snap.exam_id) return "resnapshot";
  if (batch.to_seq <= snap.stream_seq) return snap;
  if (batch.from_seq > snap.stream_seq + 1) return "resnapshot";
  let sessions = snap.sessions;
  const index = new Map(sessions.map((s, i) => [s.session_id, i]));
  const removed = new Set<string>();
  let copied = false;
  for (const item of batch.items) {
    if (item.op === "remove") { removed.add(item.session_id); continue; }
    const at = index.get(item.session_id);
    // An inserted row needs a complete, authorized snapshot.
    if (at === undefined || removed.has(item.session_id)) return "resnapshot";
    if (!copied) { sessions = sessions.slice(); copied = true; }
    sessions[at] = { ...sessions[at], ...(item.patch || {}) };
  }
  if (removed.size) sessions = sessions.filter((s) => !removed.has(s.session_id));
  return { ...snap, stream_seq: batch.to_seq, sessions };
}
