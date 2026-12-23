import assert from "node:assert/strict";
import test from "node:test";
import { addOption, blankChoice, blankWritten, duplicateQuestion, MAX_OPTIONS, MAX_QUESTIONS, MIN_OPTIONS, moveQuestion, paperReady,
  questionIssues, removeOption, removeQuestion, type ChoiceQuestion, type Question } from "./paper-editor";

const choice = (options: string[], correct = 0, prompt = "Pick one"): ChoiceQuestion => ({ type: "choice", prompt, options, correct });

test("choices can be added up to eight and removed down to two", () => {
  let q = choice(["a", "b"]);
  for (let i = 0; i < 10; i++) q = addOption(q);
  assert.equal(q.options.length, MAX_OPTIONS);
  for (let i = 0; i < 10; i++) q = removeOption(q, 0);
  assert.equal(q.options.length, MIN_OPTIONS);
  assert.equal(removeOption(q, 5), q, "out-of-range removal is ignored");
});

test("removing a choice keeps the correct answer on the same choice", () => {
  const q = choice(["a", "b", "c", "d"], 2);
  assert.equal(removeOption(q, 0).correct, 1, "earlier choice removed: index shifts down");
  assert.deepEqual(removeOption(q, 0).options, ["b", "c", "d"]);
  assert.equal(removeOption(q, 3).correct, 2, "later choice removed: unchanged");
  assert.equal(removeOption(q, 2).correct, 0, "the correct choice itself removed: falls back to the first");
});

test("questions move up and down within bounds", () => {
  const list = ["q1", "q2", "q3"];
  assert.deepEqual(moveQuestion(list, 1, -1), ["q2", "q1", "q3"]);
  assert.deepEqual(moveQuestion(list, 1, 1), ["q1", "q3", "q2"]);
  assert.equal(moveQuestion(list, 0, -1), list);
  assert.equal(moveQuestion(list, 2, 1), list);
  assert.deepEqual(list, ["q1", "q2", "q3"], "never mutates the input");
});

test("duplicating inserts an independent copy after the original", () => {
  const list: Question[] = [choice(["a", "b"]), blankWritten()];
  const next = duplicateQuestion(list, 0);
  assert.equal(next.length, 3);
  assert.deepEqual(next[1], list[0]);
  (next[1] as ChoiceQuestion).options[0] = "changed";
  assert.equal((list[0] as ChoiceQuestion).options[0], "a", "options are copied, not shared");
  const full = Array.from({ length: MAX_QUESTIONS }, blankWritten);
  assert.equal(duplicateQuestion(full, 0), full, "no duplicate past the 60-question limit");
  assert.deepEqual(removeQuestion(["a", "b", "c"], 1), ["a", "c"]);
});

test("issues describe what stops a question saving", () => {
  assert.deepEqual(questionIssues(choice(["a", "b"])), []);
  assert.deepEqual(questionIssues(blankWritten()), ["Add the question text."]);
  assert.deepEqual(questionIssues(blankChoice()), ["Add the question text.", "Choices 1, 2, 3 and 4 are empty."]);
  assert.deepEqual(questionIssues(choice(["a", ""])), ["Choice 2 is empty."]);
  assert.deepEqual(questionIssues(choice(["a", " a ", "b", "b"])), ["Choices 2 and 4 repeat an earlier choice."]);
  assert.deepEqual(questionIssues(choice(["a", "b"], 3)), ["Choose the correct answer."]);
  assert.match(questionIssues(choice(["a"])).join(" "), /between 2 and 8 choices/);
  assert.match(questionIssues(choice(["a", "b"], 0, "x".repeat(3001))).join(" "), /under 3,000 characters/);
});

test("a paper is ready only with 1–60 questions that all pass", () => {
  assert.equal(paperReady([]), false);
  assert.equal(paperReady([choice(["a", "b"]), { type: "written", prompt: "Explain" }]), true);
  assert.equal(paperReady([choice(["a", "b"]), blankWritten()]), false);
  const six = choice(["1", "2", "3", "4", "5", "6"], 5);
  assert.equal(paperReady([six]), true, "six choices are allowed");
});
