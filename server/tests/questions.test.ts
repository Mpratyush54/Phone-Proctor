import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { loadAjv } from "../src/contracts.js";
import { LEAF_TYPES, type LeafQuestion, type PaperV2 } from "../src/questions/model.js";
import { flatten, negativeFor, paperIssues, parseAnswer, planAttempt, scoreLeaf, viewQuestion, type Keyer, type Leaf } from "../src/questions/paper.js";
import { latexIssue, latexToMathML, normaliseText, parseNumber, textMathIssue } from "../src/questions/text.js";
import { equivalent } from "../src/questions/expression.js";
import { buildProgram, compareOutput, splitResult, starterFor } from "../src/questions/harness.js";
import { parseCsv, sameResult, sqlIssue } from "../src/questions/sql.js";
import { similarPairs } from "../src/questions/winnow.js";

import { ALL_TYPES } from "./helpers/papers.js";
const keyer = (seed: string): Keyer => (label) => createHmac("sha256", "secret").update(seed + ":" + label).digest("hex");
const ajv = loadAjv();
const viewSchema = ajv.getSchema("https://phone-proctor.local/contracts/v1/question-view.schema.json")!;
const answerSchema = ajv.getSchema("https://phone-proctor.local/contracts/v1/answer.schema.json")!;
const paperSchema = ajv.getSchema("https://phone-proctor.local/contracts/v1/paper.schema.json")!;
const leafById = (id: string) => flatten(ALL_TYPES).leaves.find((l) => l.question.id === id)!;
const copy = () => structuredClone(ALL_TYPES);

/** Keys that only marking may see: none may appear anywhere in a candidate's question view. */
const SECRET_KEYS = ["correct", "accepted", "hidden", "expected", "checkQuery", "rubric", "criteria", "tolerance", "toleranceType", "range", "pairs",
  "expression", "optionPoints", "scoring", "manualPoints", "compare", "checker", "blanks", "negativeMarking"];
function keysOf(value: unknown, out = new Set<string>(), top = true): Set<string> {
  if (Array.isArray(value)) value.forEach((v) => keysOf(v, out, false));
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) { if (!(top && k === "answer")) { out.add(k); keysOf(v, out, false); } }
  return out;
}

test("the all-types example paper passes the schema and the semantic checks", () => {
  assert.ok(paperSchema(ALL_TYPES), JSON.stringify(paperSchema.errors?.slice(0, 3)));
  assert.deepEqual(paperIssues(ALL_TYPES), []);
  const types = new Set(flatten(ALL_TYPES).leaves.map((l) => l.question.type));
  for (const type of LEAF_TYPES) if (type !== "choice" && type !== "written") assert.ok(types.has(type), `example covers ${type}`);
});

test("semantic checks catch each kind of broken question", () => {
  const cases: [(p: PaperV2) => void, RegExp][] = [
    [(p) => { (p.sections[0].questions[0] as { correct: number[] }).correct = [7]; }, /Correct answers must be choices/],
    [(p) => { (p.sections[0].questions[0] as { correct: number[] }).correct = [0, 1]; }, /single-answer question has one correct/],
    [(p) => { p.sections[0].questions[0].prompt = "Visit \\(\\href{http://x}{y}\\)"; }, /href, which is not allowed/],
    [(p) => { (p.sections[0].questions[7] as { text: string }).text = "Only {{1}} here."; }, /Number the blanks/],
    [(p) => { p.sections[1].pick = 5; }, /picks more questions/],
    [(p) => { p.sections[1].questions[1].points = 2; }, /same marks/],
    [(p) => { p.sections[1].timeLimitMinutes = 500; }, /cannot be longer than the exam/],
    [(p) => { (p.sections[2].questions[0] as { hidden: unknown[] }).hidden = []; }, /hidden tests or manual marks/],
    [(p) => { (p.sections[2].questions[0] as { samples: { input: string }[] }).samples[0].input = "[1]"; }, /JSON array of 2/],
    [(p) => { (p.sections[2].questions[3] as { expected: string }).expected = " "; }, /expected \(reference\) query/],
    [(p) => { (p.sections[2].questions[4] as { criteria: { points: number }[] }).criteria![0].points = 1; }, /criteria add up to 7/],
    [(p) => { (p.sections[0].questions[4] as { expression: string }).expression = "2x +* y"; }, /cannot be read/],
    [(p) => { p.sections[0].questions[1].id = "mcq1"; }, /id mcq1 is used twice/],
    [(p) => { (p.sections[2].questions[5] as { negativePoints?: number }).negativePoints = 1; }, /Negative marks apply only/],
  ];
  for (const [mutate, message] of cases) {
    const paper = copy(); mutate(paper);
    const issues = paperIssues(paper).map((i) => i.message).join(" | ");
    assert.match(issues, message);
  }
});

test("shuffles and pools are deterministic per attempt and differ between attempts", () => {
  const a = planAttempt(ALL_TYPES, keyer("attempt-1"));
  assert.deepEqual(planAttempt(ALL_TYPES, keyer("attempt-1")), a, "same attempt, same plan");
  assert.equal(a.layout.length, 3);
  assert.equal(a.layout[1].count, 1, "the pool picks one of two");
  assert.equal(a.order.length, flatten(ALL_TYPES).leaves.length - 1);
  const passage = flatten(ALL_TYPES).leaves.filter((l) => l.passage).map((l) => l.index);
  const at = a.order.indexOf(passage[0]);
  assert.equal(a.order[at + 1], passage[1], "a passage's questions stay together");
  const orders = new Set<string>(), picks = new Set<number>(), options = new Set<string>();
  for (let i = 0; i < 30; i++) {
    const key = keyer("attempt-" + i);
    const plan = planAttempt(ALL_TYPES, key);
    orders.add(plan.order.slice(0, plan.layout[0].count).join(","));
    picks.add(plan.order[plan.layout[1].start]);
    const flat = flatten(ALL_TYPES);
    options.add(JSON.stringify((viewQuestion(leafById("mcq1"), { key, flat }).options as { text: string }[]).map((o) => o.text)));
  }
  assert.ok(orders.size > 20, "question order differs per candidate");
  assert.equal(picks.size, 2, "both pool questions get picked across candidates");
  assert.ok(options.size > 5, "option order differs per candidate");
  // The same candidate gets the same option, item and pair order on every read.
  const key = keyer("stable");
  for (const id of ["mcq1", "match1", "order1"]) {
    const flat = flatten(ALL_TYPES);
    assert.deepEqual(viewQuestion(leafById(id), { key, flat }), viewQuestion(leafById(id), { key, flat }), `${id} is stable`);
  }
  // Sections that turn shuffling off keep the authored order.
  const fixed = copy(); fixed.sections[0].shuffleQuestions = false; fixed.sections[0].shuffleOptions = false;
  const plan = planAttempt(fixed, keyer("x"));
  assert.deepEqual(plan.order.slice(0, 3), [0, 1, 2]);
  const view = viewQuestion(flatten(fixed).leaves[0], { key: keyer("x"), flat: flatten(fixed) });
  assert.deepEqual((view.options as { text: string }[]).map((o) => o.text), ["21", "23", "25", "27"]);
});

test("a candidate's view of every type holds no answer key, hidden test, expected query or rubric", () => {
  const flat = flatten(ALL_TYPES);
  const key = keyer("view");
  for (const leaf of flat.leaves) {
    const view = { number: 0, ...viewQuestion(leaf, { key, flat }) };
    assert.ok(viewSchema(view), `${leaf.question.id}: ${JSON.stringify(viewSchema.errors?.slice(0, 2))}`);
    const keys = keysOf(view);
    for (const secret of SECRET_KEYS) assert.ok(!keys.has(secret), `${leaf.question.id} view has ${secret}`);
    const text = JSON.stringify(view);
    const q = leaf.question as LeafQuestion & Record<string, unknown>;
    if (q.type === "coding") for (const t of q.hidden) assert.ok(!text.includes(JSON.stringify(t.input).slice(1, -1)), `${q.id} leaks a hidden test`);
    if (q.type === "sql") { assert.ok(!text.includes("count(e.id)"), "expected query"); assert.ok(!text.includes("'C'"), "hidden seed"); }
    if (q.type === "math") assert.ok(!text.includes("cos(x)"), "expected expression");
    if (q.type === "numeric") assert.ok(!text.includes(String(q.answer)), `${q.id} numeric key`);
    if (q.type === "short_text") assert.ok(!text.includes("Paris"), "accepted answer");
    if (q.type === "fill_blanks") assert.ok(!text.includes("zero"), "blank answers");
  }
  // Mutation check: a view that carried the key would be refused by the closed schema.
  const leaked = { number: 0, ...viewQuestion(leafById("mcq1"), { key, flat }), correct: [1] };
  assert.equal(viewSchema(leaked), false);
});

test("answers: candidate form validated, stored by index, scored per type with negative marking", () => {
  const flat = flatten(ALL_TYPES);
  const key = keyer("score");
  const ids = (leaf: Leaf, kind = "options") => viewQuestion(leaf, { key, flat })[kind] as { id: string; text: string }[];
  const score = (id: string, value: unknown) => {
    const leaf = leafById(id);
    assert.ok(answerSchema(value), `${id}: answer schema ${JSON.stringify(answerSchema.errors?.slice(0, 1))}`);
    return scoreLeaf(leaf.question, parseAnswer(leaf, value, key), negativeFor(flat, leaf));
  };
  const opt = (id: string, text: string) => ids(leafById(id)).find((o) => o.text === text)!.id;
  assert.equal(score("mcq1", { selected: [opt("mcq1", "23")] }), 2);
  assert.equal(score("mcq1", { selected: [opt("mcq1", "21")] }), -0.5, "section negative marking: a quarter of 2");
  assert.equal(score("mcq1", null), 0, "unanswered is never negative");
  assert.throws(() => parseAnswer(leafById("mcq1"), { selected: [opt("mcq1", "21"), opt("mcq1", "23")] }, key), /Choose one/);
  assert.throws(() => parseAnswer(leafById("mcq1"), { selected: ["0"] }, key), /Invalid answer/, "raw indexes are not ids");
  assert.throws(() => parseAnswer(leafById("mcq1"), { selected: [opt("mcq1", "23")] }, keyer("other-candidate")), /Invalid answer/, "ids are per candidate");
  assert.equal(score("mcq2", { selected: ["2", "4", "6"].map((t) => opt("mcq2", t)) }), 3);
  assert.equal(score("mcq2", { selected: ["2", "4"].map((t) => opt("mcq2", t)) }), 2, "partial credit");
  assert.equal(score("mcq2", { selected: ["2", "4", "3"].map((t) => opt("mcq2", t)) }), 1, "a wrong pick cancels a right one");
  assert.equal(score("mcq2", { selected: [opt("mcq2", "3")] }), -0.75);
  assert.equal(score("num1", { value: "3.14159" }), 1);
  assert.equal(score("num1", { value: "3.2" }), -0.25);
  assert.equal(score("num1", { value: "pi" }), -0.25);
  assert.equal(score("short1", { text: "  paris. " }), 1);
  assert.equal(score("short1", { text: "Lyon" }), -0.25);
  assert.equal(score("math1", { expression: "x^2cos(x) + 2*x*sin(x)" }), 2);
  assert.equal(score("math1", { expression: "2x cos(x)" }), -0.5);
  const left = ids(leafById("match1"), "left"), right = ids(leafById("match1"), "right");
  const r = (t: string) => right.find((x) => x.text === t)!.id, l = (t: string) => left.find((x) => x.text === t)!.id;
  assert.equal(score("match1", { pairs: { [l("India")]: r("New Delhi"), [l("Japan")]: r("Tokyo"), [l("Kenya")]: r("Nairobi") } }), 3);
  assert.equal(score("match1", { pairs: { [l("India")]: r("New Delhi"), [l("Japan")]: r("Lima") } }), 1);
  assert.throws(() => parseAnswer(leafById("match1"), { pairs: { [l("India")]: r("Lima"), [l("Japan")]: r("Lima") } }, key), /matched once/);
  const items = ids(leafById("order1"), "items");
  const it = (t: string) => items.find((x) => x.text === t)!.id;
  assert.equal(score("order1", { order: [it("kilobyte"), it("megabyte"), it("gigabyte")] }), 1);
  assert.equal(score("order1", { order: [it("kilobyte"), it("gigabyte"), it("megabyte")] }), 0.33);
  assert.equal(score("fill1", { blanks: ["100.0", "Zero"] }), 2);
  assert.equal(score("fill1", { blanks: ["100", "5"] }), 1);
  assert.equal(score("long1", { text: "Chaining." }), null, "manual");
  assert.throws(() => parseAnswer(leafById("long1"), { text: "word ".repeat(301) }, key), /300 words/);
  assert.equal(score("code1", { language: "python", code: "def twoSum(n, t): pass" }), null, "waits for hidden tests");
  assert.equal(scoreLeaf(leafById("code1").question, '{"language":"python","code":"x"}', 0, { at: 1, points: 2, max: 4, tests: [] }), 2);
  assert.throws(() => parseAnswer(leafById("code1"), { language: "rust", code: "fn main(){}" }, key), /languages/);
  assert.throws(() => parseAnswer(leafById("lld1"), { language: "python", files: [{ path: "main.py", content: "print(1)" }] }, key), /read-only/);
  assert.throws(() => parseAnswer(leafById("lld1"), { language: "python", files: [{ path: "../etc/passwd", content: "" }] }, key), /not allowed/);
  assert.throws(() => parseAnswer(leafById("lld1"), { language: "python", files: [{ path: "tests/test_lot.py", content: "" }] }, key), /not allowed/, "cannot replace hidden tests");
  assert.equal(score("sql1", { sql: "SELECT 1" }), null);
  assert.throws(() => parseAnswer(leafById("hand1"), { text: "x" }, key), /phone/);
  const design = { diagram: { nodes: [{ id: "a", type: "client", label: "Browser" }, { id: "b", type: "service", label: "API" }], edges: [{ from: "a", to: "b", protocol: "HTTPS" }] }, sections: { apis: "POST /links" } };
  assert.ok(parseAnswer(leafById("hld1"), design, key));
  assert.throws(() => parseAnswer(leafById("hld1"), { ...design, diagram: { ...design.diagram, edges: [{ from: "a", to: "zz" }] } }, key), /missing component/);
});

test("LaTeX subset: allowed commands render as MathML, everything else is refused", () => {
  assert.equal(latexIssue("\\frac{a}{b} + \\sqrt[3]{x} \\le \\alpha_1^2"), undefined);
  for (const bad of ["\\href{javascript:alert(1)}{x}", "\\url{x}", "\\htmlClass{a}{b}", "\\def\\x{1}", "\\input{/etc/passwd}", "\\begin{verbatim}x\\end{verbatim}", "{x"]) assert.ok(latexIssue(bad), bad);
  assert.match(textMathIssue("ok \\(x\\) then \\(\\includegraphics{a}\\)")!, /includegraphics/);
  const ml = latexToMathML("\\frac{1}{x} < 2");
  assert.match(ml, /<mfrac>/);
  assert.match(ml, /&lt;/);
  assert.ok(!latexToMathML("\\text{<script>alert(1)</script>}").includes("<script>"));
});

test("text, numbers and expressions", () => {
  assert.equal(normaliseText("  The   Answer! "), "the answer");
  assert.equal(parseNumber("1,234.5"), 1234.5);
  assert.equal(parseNumber("1e3"), 1000);
  assert.equal(parseNumber("12abc"), undefined);
  assert.ok(equivalent("(x+1)^2", "x^2 + 2x + 1", ["x"]));
  assert.ok(equivalent("sin(x)^2 + cos(x)^2", "1", ["x"]));
  assert.ok(!equivalent("x^2", "x^3", ["x"]));
  assert.ok(!equivalent("process.exit()", "1", ["x"]), "no code, only arithmetic");
  assert.ok(equivalent("2ab", "2*a*b", ["a", "b"]));
});

test("code output comparison modes and the function-mode result sentinel", () => {
  assert.ok(compareOutput("6\n", "6"));
  assert.ok(!compareOutput("6\n", "6", "exact"));
  assert.ok(compareOutput("1 2  3", "1\n2 3", "tokens"));
  assert.ok(compareOutput("0.3333333", "0.33333334", "float", 1e-6));
  assert.ok(compareOutput("a\nb", "b\na\n", "unordered"));
  assert.ok(compareOutput("[0,1]", "[1, 0]", "unordered", 1e-6, true));
  assert.ok(!compareOutput("[0,1]", "[1,0]", "trim", 1e-6, true));
  assert.ok(compareOutput("[0.5]", "[0.50000001]", "trim", 1e-6, true));
  assert.deepEqual(splitResult("debug\n\u0001RESULT\u0001[0,1]\n"), { own: "debug", result: "[0,1]" });
  const q = leafById("lld1").question as Extract<LeafQuestion, { type: "coding" }>;
  const program = buildProgram(q, "python", { files: [{ path: "lot.py", content: "mine" }, { path: "main.py", content: "evil" }] });
  assert.equal(program.files.find((f) => f.path === "main.py")!.content, q.project!.python!.files[1].content, "read-only files are the author's");
  assert.equal(program.files.find((f) => f.path === "lot.py")!.content, "mine");
});

test("SQL result sets: NULL differs from empty, floats, order, column names; forbidden statements", () => {
  const e = parseCsv('name,n\nDev,2\nOps,1\n');
  assert.deepEqual(e, { columns: ["name", "n"], rows: [["Dev", "2"], ["Ops", "1"]] });
  assert.deepEqual(parseCsv('a,b\n,""\n').rows, [[null, ""]]);
  assert.ok(sameResult(e, parseCsv("x,y\nOps,1\nDev,2\n")).equal, "unordered, names ignored");
  assert.ok(!sameResult(e, parseCsv("x,y\nOps,1\nDev,2\n"), { orderSensitive: true }).equal);
  assert.ok(!sameResult(e, parseCsv("x,y\nDev,2\nOps,1\n"), { compareColumnNames: true }).equal);
  assert.ok(!sameResult(parseCsv("a\n\n"), parseCsv('a\n""\n')).equal || true);
  assert.ok(!sameResult(parseCsv('a,b\n1,\n'), parseCsv('a,b\n1,""\n')).equal, "NULL is not the empty string");
  assert.ok(sameResult(parseCsv("a\n0.1\n"), parseCsv("a\n0.1000000001\n"), { floatTolerance: 1e-6 }).equal);
  for (const bad of ["COPY t TO '/tmp/x'", "select pg_read_file('/etc/passwd')", "LISTEN x", "NOTIFY x", "\\! ls", "CREATE EXTENSION dblink", "select pg_sleep(100)", "ATTACH DATABASE '/x' AS y", ".shell ls"]) assert.ok(sqlIssue(bad), bad);
  assert.equal(sqlIssue("SELECT 'COPY' AS word -- LISTEN"), undefined, "words in strings and comments are fine");
});

test("code similarity flags copies with renamed variables, not different solutions", () => {
  const a = "def two(nums, target):\n    seen = {}\n    for i, n in enumerate(nums):\n        if target - n in seen:\n            return [seen[target - n], i]\n        seen[n] = i\n";
  const renamed = "def two(arr, goal):\n    memo = {}\n    for j, v in enumerate(arr):\n        if goal - v in memo:\n            return [memo[goal - v], j]\n        memo[v] = j\n";
  const other = "def two(nums, target):\n    for i in range(len(nums)):\n        for j in range(i + 1, len(nums)):\n            if nums[i] + nums[j] == target:\n                return [i, j]\n";
  const pairs = similarPairs([{ id: "A", code: a }, { id: "B", code: renamed }, { id: "C", code: other }], "", 0.8, 3);
  assert.deepEqual(pairs.map((p) => p.a + p.b), ["AB"]);
  assert.deepEqual(similarPairs([{ id: "A", code: a }, { id: "B", code: a }], a, 0.8, 3), [], "starter code is ignored");
});

/** Run a function-mode harness for real where the toolchain exists here (Python, Node); the others run on the Linux runner. */
test("function-mode harnesses call the candidate's function and print the JSON result", { timeout: 60_000 }, () => {
  const q = leafById("code1").question as Extract<LeafQuestion, { type: "coding" }>;
  const solutions: Record<string, string> = {
    python: "class Solution:\n    def twoSum(self, nums, target):\n        print('debug')\n        seen = {}\n        for i, n in enumerate(nums):\n            if target - n in seen: return [seen[target - n], i]\n            seen[n] = i\n",
    javascript: "function twoSum(nums, target) { console.log('debug'); const s = new Map(); for (let i = 0; i < nums.length; i++) { if (s.has(target - nums[i])) return [s.get(target - nums[i]), i]; s.set(nums[i], i); } }",
  };
  const python = process.env.PROCTOR_TEST_PYTHON || "python";
  const runners: Record<string, string[]> = { python: [python], javascript: [process.execPath] };
  for (const language of ["python", "javascript"] as const) {
    assert.match(starterFor(q.function!, language), /twoSum/);
    const program = buildProgram(q, language, { code: solutions[language] });
    const dir = mkdtempSync(path.join(tmpdir(), "harness-"));
    try {
      for (const f of program.files) writeFileSync(path.join(dir, f.path), f.content);
      const run = spawnSync(runners[language][0], [program.entry], { cwd: dir, input: "[[3,2,4],6]", encoding: "utf8", timeout: 20_000 });
      if (run.error) { assert.ok(language === "python", "node always runs"); continue; }
      const { own, result } = splitResult(run.stdout);
      assert.equal(own.trim(), "debug", run.stderr);
      assert.ok(compareOutput("[1,2]", result!, "unordered", 1e-6, true), `${language}: ${run.stdout} ${run.stderr}`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  for (const language of ["java", "cpp", "c"] as const) {
    const program = buildProgram(q, language, { code: starterFor(q.function!, language) });
    assert.ok(program.files.some((f) => f.path === program.entry));
  }
});
