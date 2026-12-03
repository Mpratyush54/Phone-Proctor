import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { credentialsCsv, credentialSlipsHtml, signInLabel, type CredentialBatch } from "./credentials.ts";
import { candidateMessage, HANDOFF_FAILED, readHandoff } from "./candidate-errors.ts";

const batch: CredentialBatch = {
  exam: { id: "e1", title: "Physics <Final>", code: "PHY-1" },
  items: [
    { enrollment_id: "a", user_id: "S1001", display_name: "Ada Lovelace", password: "K7QM-3XHP" },
    { enrollment_id: "b", user_id: "=HYPERLINK(\"x\")", display_name: "Hopper, \"Grace\"", password: "AB12-CD34" },
  ],
};

test("the credential CSV lists User ID, name, password, exam and server, quoted and safe to open in a spreadsheet", () => {
  const csv = credentialsCsv(batch, "https://exam.example.edu");
  const lines = csv.trim().split("\r\n");
  assert.equal(lines[0], "User ID,Name,Password,Exam,Server address");
  assert.equal(lines[1], "S1001,Ada Lovelace,K7QM-3XHP,Physics <Final>,https://exam.example.edu");
  // Commas and quotes are quoted; a leading formula character is neutralised.
  assert.equal(lines[2], "\"'=HYPERLINK(\"\"x\"\")\",\"Hopper, \"\"Grace\"\"\",AB12-CD34,Physics <Final>,https://exam.example.edu");
  assert.equal(lines.length, 3);
});

test("printable slips show each candidate's User ID, password, exam title and server address, escaped", () => {
  const html = credentialSlipsHtml(batch, "https://exam.example.edu");
  assert.match(html, /<title>Sign-in slips · Physics &lt;Final&gt;<\/title>/);
  assert.equal(html.match(/class="slip"/g)?.length, 2);
  for (const text of ["S1001", "K7QM-3XHP", "AB12-CD34", "Ada Lovelace", "Hopper, &quot;Grace&quot;", "https://exam.example.edu", "Physics &lt;Final&gt;"]) {
    assert.ok(html.includes(text), text);
  }
  assert.ok(!html.includes("<Final>"), "titles are escaped");
  assert.ok(!html.includes("<script"), "no scripts in the printable page");
  assert.match(html, /Open the Phone-Proctor app/);
  assert.match(html, /@media print/);
});

test("the roster wording says whether a candidate can sign in", () => {
  assert.equal(signInLabel(undefined), "—");
  assert.equal(signInLabel({ issued: false, issued_at: null, locked_until: null }), "Not issued");
  assert.equal(signInLabel({ issued: true, issued_at: "2026-11-29T10:00:00.000Z", locked_until: null }), "Issued");
  assert.match(signInLabel({ issued: true, issued_at: "2026-11-29T10:00:00.000Z", locked_until: new Date(Date.now() + 60_000).toISOString() }), /^Locked until /);
});

test("the exam page reads the app's sign-in handoff from its address and never asks a signed-in candidate for a code", () => {
  const raw = "a".repeat(64);
  assert.equal(readHandoff("#handoff=" + raw), raw);
  for (const bad of ["", "#handoff=", "#handoff=" + "A".repeat(64), "#handoff=" + raw + "&x=1", "#code=" + raw]) assert.equal(readHandoff(bad), undefined, bad);
  const expired = candidateMessage({ status: 401, code: "AUTH_DENIED" }, "exam", true);
  assert.equal(expired, HANDOFF_FAILED);
  assert.doesNotMatch(expired, /candidate code/);
  assert.doesNotMatch(candidateMessage({ status: 403, code: "CSRF_DENIED" }, "exam", true), /candidate code/);
  assert.match(candidateMessage({ status: 401, code: "AUTH_DENIED" }, "join"), /candidate code didn't work/, "the code path is unchanged");
});

test("the exam page joins with the handoff, removes it from the address and tells the app when sign-in must be renewed", () => {
  const source = readFileSync(new URL("./pages/Candidate.tsx", import.meta.url), "utf8");
  assert.match(source, /readHandoff\(window\.location\.hash\)/);
  assert.match(source, /history\.replaceState/);
  assert.match(source, /request<View>\("join", "POST", \{ handoff/);
  assert.match(source, /SIGN_IN_AGAIN_SIGNAL/);
  assert.match(source, /Have a candidate code\?/, "the code form stays available as another way in");
});

test("the console puts User ID and password first and the older ways under Other ways to connect", () => {
  const setup = readFileSync(new URL("./pages/ExamSetup.tsx", import.meta.url), "utf8");
  assert.match(setup, /Generate sign-in details/);
  assert.match(setup, /Reset password/);
  assert.match(setup, /Other ways to connect/);
  assert.ok(setup.indexOf("Generate sign-in details") < setup.indexOf("Other ways to connect"));
  assert.ok(setup.indexOf("Other ways to connect") < setup.indexOf("Issue laptop token"), "laptop tokens are under the advanced section");
  assert.match(setup, /Download CSV/);
  assert.match(setup, /Print slips/);
  assert.match(setup, /shown only now/i);
  const paper = readFileSync(new URL("./pages/AssessmentSetup.tsx", import.meta.url), "utf8");
  assert.match(paper, /Other ways to connect/);
});
