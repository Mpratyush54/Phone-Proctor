/** The server accepts at most this many sessions per bulk command request. */
export const BULK_LIMIT = 200;

export type BulkRow = { session_id: string; ok: boolean; error?: string };
export type BulkOutcome = { accepted: number; rejected: BulkRow[]; total: number };

export function chunk<T>(items: readonly T[], size = BULK_LIMIT): T[][] {
  if (!Number.isInteger(size) || size < 1) throw new Error("chunk size must be a positive integer");
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size));
  return out;
}

/**
 * Send ids in batches of at most BULK_LIMIT. A failed batch marks only its own
 * sessions as rejected; later batches still run. Progress reports sessions processed.
 */
export async function runInBatches(ids: readonly string[], send: (batch: string[], index: number) => Promise<{ results?: BulkRow[] } | BulkRow[]>,
  onProgress?: (done: number, total: number) => void, size = BULK_LIMIT): Promise<BulkOutcome> {
  let accepted = 0; let done = 0;
  const rejected: BulkRow[] = [];
  const batches = chunk(ids, size);
  for (const [index, batch] of batches.entries()) {
    try {
      const result = await send(batch, index);
      const rows = Array.isArray(result) ? result : result.results || [];
      const seen = new Set<string>();
      for (const row of rows) {
        seen.add(row.session_id);
        if (row.ok) accepted++; else rejected.push(row);
      }
      for (const id of batch) if (!seen.has(id)) rejected.push({ session_id: id, ok: false, error: "NO_RESULT" });
    } catch (error) {
      const message = error instanceof Error ? error.message : "The request could not be completed.";
      for (const id of batch) rejected.push({ session_id: id, ok: false, error: message });
    }
    done += batch.length;
    onProgress?.(done, ids.length);
  }
  return { accepted, rejected, total: ids.length };
}

/** Server refusal codes worded for staff. */
const reasons: Record<string, string> = { PRECHECK_INCOMPLETE: "checks before the exam not finished", NOT_ON_HOTSPOT: "laptop not on the phone's hotspot",
  NETWORK_LOCK_UNAVAILABLE: "laptop cannot block other internet access", PHONE_NOT_PAIRED: "phone not paired" };

/** Plain-language summary of a bulk outcome for staff. */
export function describeOutcome(action: string, outcome: BulkOutcome, names: Map<string, string> = new Map()) {
  const head = `${action} accepted for ${outcome.accepted} of ${outcome.total} candidate${outcome.total === 1 ? "" : "s"}.`;
  if (!outcome.rejected.length) return { summary: head, failures: "" };
  const shown = outcome.rejected.slice(0, 10).map((row) => `${names.get(row.session_id) || "Session " + row.session_id.slice(0, 8)}: ${reasons[String(row.error)] || String(row.error || "rejected").replaceAll("_", " ").toLowerCase()}`);
  const more = outcome.rejected.length > 10 ? `; and ${outcome.rejected.length - 10} more` : "";
  return { summary: head, failures: `${outcome.rejected.length} not accepted. ${shown.join("; ")}${more}.` };
}
