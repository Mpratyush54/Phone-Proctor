import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ADDABLE, blankPaper, blankQuestion, issuesByPath, newId, paperIds, previewQuestion, upgradePaper, type PaperV2 } from "./paper/templates";
import { latexToMathML } from "../../server/src/questions/text";

const ALL: PaperV2 = JSON.parse(readFileSync(new URL("../../contracts/v1/examples/paper__all-types.json", import.meta.url), "utf8"));
const SECRET_KEYS = ["correct", "accepted", "hidden", "expected", "checkQuery", "rubric", "criteria", "tolerance", "pairs", "expression", "optionPoints", "blanks", "manualPoints"];
function keys(value: unknown, out = new Set<string>(), top = true): Set<string> {
  if (Array.isArray(value)) value.forEach((v) => keys(v, out, false));
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) { if (!(top && k === "answer")) { out.add(k); keys(v, out, false); } }
  return out;
}

test("every question type has a blank template the editor can add, and the editor lists them all", () => {
  for (const type of ADDABLE) {
    const q = blankQuestion(type, "q1");
    assert.equal(q.type, type);
  }
  assert.deepEqual(ADDABLE.sort(), ["coding", "fill_blanks", "handwritten", "long_text", "match", "math", "mcq", "numeric", "ordering", "passage", "short_text", "sql", "system_design"]);
  const paper = blankPaper();
  assert.ok(issuesByPath(paper).all.some((i) => /at least one question/.test(i.message)), "an empty section cannot be saved");
});

test("blank questions name what is missing before the paper can be saved", () => {
  const paper = blankPaper();
  paper.sections[0].questions = [blankQuestion("mcq", "a"), blankQuestion("sql", "b"), blankQuestion("coding", "c")];
  const issues = issuesByPath(paper);
  assert.ok(issues.at("sections.0.questions.0").some((m) => /question text/.test(m)));
  assert.ok(issues.at("sections.0.questions.0").some((m) => /Fill in every choice/.test(m)));
  assert.ok(issues.at("sections.0.questions.1").some((m) => /schema/.test(m)));
  assert.ok(issues.at("sections.0.questions.1").some((m) => /expected/.test(m)));
  assert.ok(issues.at("sections.0.questions.2").length > 0);
});

test("a v1 paper upgrades to one v2 section: choice to single-answer multiple choice, written to long answer", () => {
  const v2 = upgradePaper({ durationMinutes: 30, instructions: "Go", restrictClipboard: false,
    questions: [{ type: "choice", prompt: "Pick", options: ["a", "b"], correct: 1 }, { type: "written", prompt: "Explain", rubric: "Key idea" } as never] });
  assert.equal(v2.schemaVersion, 2);
  assert.equal(v2.sections.length, 1);
  assert.deepEqual(v2.sections[0].questions.map((q) => q.type), ["mcq", "long_text"]);
  assert.deepEqual((v2.sections[0].questions[0] as { correct: number[] }).correct, [1]);
  assert.deepEqual(issuesByPath(v2).all, []);
  assert.equal(paperIds(v2).size, 3);
  assert.notEqual(newId("q"), newId("q"));
});

test("the live preview shows each question as a candidate gets it: no keys, hidden tests or rubric", () => {
  ALL.sections.forEach((section, si) => section.questions.forEach((_, qi) => {
    const view = previewQuestion(ALL, si, qi);
    assert.ok(view, `preview ${si}.${qi}`);
    const found = keys(view);
    for (const k of SECRET_KEYS) assert.ok(!found.has(k), `preview of ${si}.${qi} shows ${k}`);
  }));
  const sql = JSON.stringify(previewQuestion(ALL, 2, 3));
  assert.ok(!sql.includes("count(e.id)"), "the expected query is not in the preview");
});

test("math renders as escaped MathML only", () => {
  assert.match(latexToMathML("\\frac{a}{b}"), /^<math><mrow><mfrac>/);
  assert.ok(!latexToMathML("\\text{<img src=x onerror=alert(1)>}").includes("<img"));
  assert.match(latexToMathML("\\href{javascript:alert(1)}{x}"), /<mtext>/, "a refused command is shown as text");
});
