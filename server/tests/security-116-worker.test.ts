import assert from "node:assert/strict";
import test from "node:test";
import { mintWorkerCredential } from "../src/triage.js";
import { fixture, serve, type Staff } from "./helpers/security-116.js";

/** #116 finding 4: a worker credential refreshed forever, with no chain cap and no revocation. */

const claimsOf = (credential: string) => JSON.parse(Buffer.from(credential.split(".")[1], "base64url").toString("utf8"));
const worker = (credential: string) => ({ authorization: `Bearer ${credential}` });

test("#116-4 worker credential refresh carries the root issue time and stops at the absolute cap", async () => {
  const f = fixture({ camera: true });
  const { store, exam } = f;
  const hour = 3600_000;
  const { call, close } = await serve(store);
  const refresh = (credential: string) => call(worker(credential), "POST", `/api/v1/exams/${exam.id}/worker/credential`, {});
  try {
    const fresh = mintWorkerCredential(store, exam);
    assert.equal(fresh.claims.root, fresh.claims.iat);
    const refreshed = await refresh(fresh.credential);
    assert.equal(refreshed.status, 201);
    assert.equal(claimsOf(refreshed.json.credential).root, fresh.claims.root, "refresh keeps the chain's root issue time");
    assert.equal(claimsOf(refreshed.json.credential).chain, fresh.claims.id);

    // Near the cap: the refreshed credential ends at the cap, not 30 minutes later.
    const late = mintWorkerCredential(store, exam, Date.now(), { rootMs: Date.now() - 12 * hour + 60_000 });
    const capped = await refresh(late.credential);
    assert.equal(capped.status, 201);
    assert.ok(capped.json.expires_in_s <= 60, `capped lifetime ${capped.json.expires_in_s}`);
    assert.ok(Date.parse(capped.json.expires_at) <= Date.now() + 61_000);

    // Beyond the cap: refused, so the worker must start a new chain with the bootstrap secret.
    const old = mintWorkerCredential(store, exam, Date.now(), { rootMs: Date.now() - 12 * hour - 1000, maxChainS: 24 * 3600 });
    assert.equal((await refresh(old.credential)).status, 401);
  } finally { await close(); }

  // The cap is configurable.
  const short = await serve(store, { WORKER_CREDENTIAL_CHAIN_MAX_S: "3600" });
  try {
    const old = mintWorkerCredential(store, exam, Date.now(), { rootMs: Date.now() - hour - 1000 });
    assert.equal((await short.call(worker(old.credential), "POST", `/api/v1/exams/${exam.id}/worker/credential`, {})).status, 401);
    const ok = mintWorkerCredential(store, exam, Date.now(), { rootMs: Date.now() - hour + 120_000 });
    assert.equal((await short.call(worker(ok.credential), "POST", `/api/v1/exams/${exam.id}/worker/credential`, {})).status, 201);
  } finally { await short.close(); }
});

test("#116-4 live worker credentials are recorded server side; staff can revoke a chain, checked on every use and audited", async () => {
  const f = fixture({ camera: true });
  const { store, exam } = f;
  const invigilator = f.staff("inv", ["invigilator"], ["invigilator"]);
  const { call, close } = await serve(store);
  const state = (credential: string) => call(worker(credential), "GET", `/api/v1/exams/${exam.id}/worker/state`);
  try {
    const first = mintWorkerCredential(store, exam);
    const second = await call(worker(first.credential), "POST", `/api/v1/exams/${exam.id}/worker/credential`, {});
    assert.equal(second.status, 201);
    assert.equal((await state(second.json.credential)).status, 200);

    // A credential the server has no live record of (forgotten, or minted elsewhere with the same key) is refused.
    const unknown = mintWorkerCredential(store, exam);
    store.workerCredentials.delete(unknown.claims.id);
    assert.equal((await state(unknown.credential)).status, 401);

    const revoke = (who: Staff, body: unknown) => call(who, "POST", `/api/v1/exams/${exam.id}/worker-credentials/revoke`, body);
    assert.equal((await revoke(invigilator, { credential_id: first.claims.id })).status, 403);
    assert.equal((await revoke(f.admin, { credential_id: first.claims.id })).status, 403, "step-up required");
    store.markStepUp(f.admin.raw);
    const listed = await call(f.admin, "GET", `/api/v1/exams/${exam.id}/worker-credentials`);
    assert.equal(listed.status, 200);
    assert.ok(listed.json.items.some((row: { credential_id: string }) => row.credential_id === second.json.credential_id));
    assert.ok(!JSON.stringify(listed.json).includes(second.json.credential), "the list never shows a credential itself");
    const revoked = await revoke(f.admin, { credential_id: first.claims.id });
    assert.equal(revoked.status, 200);
    // Revoking any credential of a chain revokes the whole chain, including later refreshes.
    assert.deepEqual(new Set(revoked.json.revoked), new Set([first.claims.id, second.json.credential_id]));
    assert.equal((await state(second.json.credential)).status, 401);
    assert.equal((await state(first.credential)).status, 401);
    assert.equal((await call(worker(second.json.credential), "POST", `/api/v1/exams/${exam.id}/worker/credential`, {})).status, 401);
    assert.ok(store.audit.some((row) => row.action === "worker.credential_revoked" && row.actorId === f.admin.id
      && (row.payload as { credentialIds: string[] }).credentialIds.includes(second.json.credential_id)));

    // Without a credential id every live credential of the exam is revoked.
    const other = mintWorkerCredential(store, exam);
    assert.equal((await state(other.credential)).status, 200);
    assert.equal((await revoke(f.admin, {})).status, 200);
    assert.equal((await state(other.credential)).status, 401);
  } finally { await close(); }
});
