/**
 * After-the-fact loss check against the staff results view (works when candidates could not read
 * their answers back before submitting, e.g. left DEGRADED by an outage).
 *
 *   npx tsx verify.ts --fixture fixture.json --ledger out/agents.ledger.jsonl [--ledger more.jsonl] [--api URL]
 *
 * For every submitted candidate, the last acknowledged value of each written answer in the ledger
 * must be one of that candidate's stored written answers (GET /exams/:id/results/:enrollmentId).
 * Choice answers are stored as option indexes and shown as option text, so only written answers
 * (a quarter of the paper) are checked here; agents.ts audits every answer before submitting.
 */
import { readFileSync } from "node:fs";
import { args, request } from "./lib.js";

const a = args(process.argv.slice(2).filter((x, i, all) => !(all[i - 1] === "--ledger")));
const ledgers = process.argv.flatMap((x, i, all) => all[i - 1] === "--ledger" ? [x] : []);
const fixture = JSON.parse(readFileSync(a.fixture || "fixture.json", "utf8"));
const api = a.api || fixture.api;
const last = new Map<number, Map<number, string>>();
for (const file of ledgers) {
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    if (!last.has(row.i)) last.set(row.i, new Map());
    last.get(row.i)!.set(row.n, row.v);
  }
}
let candidates = 0, checked = 0, lost = 0, unsubmitted = 0;
const examples: unknown[] = [];
for (const [index, answers] of last) {
  const written = [...answers.values()].filter((v) => v.startsWith("Synthetic answer"));
  if (!written.length) continue;
  const enrollment = fixture.candidates[index].enrollment_id;
  const r = await request(api, "GET", `/api/v1/exams/${fixture.exam_id}/results/${enrollment}`, { headers: { cookie: fixture.staff.cookie } });
  if (r.status === 409) { unsubmitted++; continue; }
  if (r.status !== 200) throw new Error(`results ${r.status} ${JSON.stringify(r.body)}`);
  candidates++;
  const stored = new Set((r.body.answers as { type: string; answer: string }[]).filter((x) => x.type === "written").map((x) => x.answer));
  for (const value of written) {
    checked++;
    if (!stored.has(value)) { lost++; if (examples.length < 5) examples.push({ index, value: value.slice(0, 40) }); }
  }
}
console.log(JSON.stringify({ candidates, written_answers_checked: checked, lost, unsubmitted, examples }));
