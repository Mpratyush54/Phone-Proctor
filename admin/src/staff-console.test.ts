import assert from "node:assert/strict";
import test from "node:test";
import { assignable, groupAssignments } from "./staff";
import { safeLogoutUrl } from "./logout";
import { appealable, examReviewersPath, findingsPath, loadAllFindings, pageRange, reviewerChoices } from "./findings";
import { shortDigest } from "./labels";

test("staff assignments group by person with roles in a fixed order", () => {
  const grouped = groupAssignments([
    { user_id: "u2", role: "reviewer", name: "Zoe" },
    { user_id: "u1", role: "reviewer", name: "Amir" },
    { user_id: "u1", role: "invigilator", name: "Amir" },
    { user_id: "u1", role: "invigilator", name: "Amir" },
    { user_id: "u3abcdefgh", role: "lead_invigilator" },
  ]);
  assert.deepEqual(grouped.map((p) => p.name), ["Amir", "Staff member u3abcdef", "Zoe"]);
  assert.deepEqual(grouped[0].roles, ["invigilator", "reviewer"]);
});

test("the picker hides people already assigned in the chosen role", () => {
  const people = [{ user_id: "a", name: "A", email: "a@x" }, { user_id: "b", name: "B", email: "b@x" }];
  const rows = [{ user_id: "a", role: "invigilator" }];
  assert.deepEqual(assignable(people, rows, "invigilator").map((p) => p.user_id), ["b"]);
  assert.deepEqual(assignable(people, rows, "reviewer").map((p) => p.user_id), ["a", "b"]);
});

test("logout only follows https URLs on the identity provider", () => {
  const idp = "https://idp.example.edu";
  assert.equal(safeLogoutUrl("https://idp.example.edu/logout?id_token_hint=x", idp), "https://idp.example.edu/logout?id_token_hint=x");
  assert.equal(safeLogoutUrl("https://evil.example.com/logout", idp), null);
  assert.equal(safeLogoutUrl("http://idp.example.edu/logout", idp), null);
  assert.equal(safeLogoutUrl("https://user:pw@idp.example.edu/logout", idp), null);
  assert.equal(safeLogoutUrl("javascript:alert(1)", idp), null);
  assert.equal(safeLogoutUrl("/relative", idp), null);
  assert.equal(safeLogoutUrl(42, idp), null);
  assert.equal(safeLogoutUrl("https://any.example.com/logout"), "https://any.example.com/logout", "unknown provider: https only");
  assert.equal(safeLogoutUrl("http://any.example.com/logout"), null);
  assert.equal(safeLogoutUrl("http://127.0.0.1:5556/logout", "http://127.0.0.1:5556"), "http://127.0.0.1:5556/logout", "local development provider");
  assert.equal(safeLogoutUrl("http://idp.example.edu/logout", "http://idp.example.edu"), null, "plain http only on loopback");
});

test("reviewer pickers offer exam reviewers other than the caller, the author and deciders", () => {
  assert.equal(examReviewersPath("e 1"), "/api/v1/staff?role=reviewer&exam_id=e%201");
  const staff = [{ user_id: "me" }, { user_id: "author" }, { user_id: "decider" }, { user_id: "other" }];
  assert.deepEqual(reviewerChoices(staff, ["me", "author", "decider"]).map((s) => s.user_id), ["other"]);
  assert.deepEqual(reviewerChoices(staff, [undefined]).length, 4);
});

test("findings paths carry exam, status and cursor", () => {
  assert.equal(findingsPath({}), "/api/v1/findings");
  assert.equal(findingsPath({ examId: "e1", statuses: ["confirmed", "cleared"], cursor: "WzEsImEiXQ" }), "/api/v1/findings?exam_id=e1&status=confirmed%2Ccleared&cursor=WzEsImEiXQ");
  assert.equal(findingsPath({ cursor: null }), "/api/v1/findings");
  assert.equal(pageRange(50, 50, 120), "51–100 of 120");
  assert.equal(pageRange(0, 0, 0), "No findings");
});

test("load all follows the keyset cursor and stops on a repeated or missing cursor", async () => {
  const pages: Record<string, { items: { id: string }[]; next_cursor: string | null }> = {
    "/api/v1/findings?status=provisional": { items: [{ id: "a" }, { id: "b" }], next_cursor: "c1" },
    "/api/v1/findings?status=provisional&cursor=c1": { items: [{ id: "b" }, { id: "c" }], next_cursor: "c2" },
    "/api/v1/findings?status=provisional&cursor=c2": { items: [{ id: "d" }], next_cursor: null },
  };
  const asked: string[] = [];
  const rows = await loadAllFindings({ statuses: ["provisional"] }, 200, async (path) => { asked.push(path); return pages[path]; });
  assert.deepEqual(rows.map((row) => row.id), ["a", "b", "c", "d"]);
  assert.equal(asked.length, 3);
  let calls = 0;
  await loadAllFindings({}, 200, async () => { calls++; return { items: [], next_cursor: "same" }; });
  assert.equal(calls, 2, "a cursor that repeats ends the loop");
});

test("only confirmed or cleared findings without an appeal can be appealed", () => {
  const rows = [
    { id: "1", status: "provisional" }, { id: "2", status: "confirmed" }, { id: "3", status: "cleared" },
    { id: "4", status: "cleared", appealed: true }, { id: "5", status: "upheld" },
  ];
  assert.deepEqual(appealable(rows).map((r) => r.id), ["2", "3"]);
});

test("receipt digests are shortened to three groups of four", () => {
  assert.equal(shortDigest("AbCdEfGhIjKlMnOp-_xyz"), "AbCd EfGh IjKl");
  assert.equal(shortDigest("abc"), "abc");
  assert.equal(shortDigest(""), "");
});
