import assert from "node:assert/strict";
import test from "node:test";
import { BULK_LIMIT, chunk, describeOutcome, runInBatches } from "./bulk";

const ids = (n: number) => Array.from({ length: n }, (_, index) => `session-${index}`);

test("chunks never exceed the server limit", () => {
  const batches = chunk(ids(450));
  assert.deepEqual(batches.map((batch) => batch.length), [200, 200, 50]);
  assert.equal(chunk([]).length, 0);
  assert.throws(() => chunk(ids(3), 0));
});

test("batches report progress and isolate a failed batch", async () => {
  const progress: number[] = [];
  const sizes: number[] = [];
  const outcome = await runInBatches(ids(450), async (batch, index) => {
    sizes.push(batch.length);
    if (index === 1) throw new Error("Cannot reach Phone-Proctor.");
    return { results: batch.map((id, i) => ({ session_id: id, ok: i !== 0, error: i === 0 ? "CONFLICT" : undefined })) };
  }, (done) => progress.push(done));
  assert.deepEqual(sizes, [BULK_LIMIT, BULK_LIMIT, 50]);
  assert.deepEqual(progress, [200, 400, 450]);
  assert.equal(outcome.accepted, 199 + 49);
  assert.equal(outcome.rejected.length, 2 + 200);
  assert.equal(outcome.rejected.find((row) => row.session_id === "session-250")?.error, "Cannot reach Phone-Proctor.");
  const text = describeOutcome("Warning", outcome, new Map([["session-0", "Ada"]]));
  assert.match(text.summary, /248 of 450/);
  assert.match(text.failures, /^202 not accepted\. Ada: conflict/);
  assert.match(text.failures, /and 192 more/);
});

test("missing rows are reported, not counted as accepted", async () => {
  const outcome = await runInBatches(ids(3), async () => [{ session_id: "session-0", ok: true }]);
  assert.equal(outcome.accepted, 1);
  assert.deepEqual(outcome.rejected.map((row) => row.error), ["NO_RESULT", "NO_RESULT"]);
});
