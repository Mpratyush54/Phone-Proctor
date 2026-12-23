/** Pure helpers for the question paper editor. Limits match the server's paper schema. */

export type ChoiceQuestion = { type: "choice"; prompt: string; options: string[]; correct: number };
export type WrittenQuestion = { type: "written"; prompt: string };
export type Question = ChoiceQuestion | WrittenQuestion;

export const MIN_OPTIONS = 2;
export const MAX_OPTIONS = 8;
export const MAX_QUESTIONS = 60;
export const MAX_PROMPT = 3000;
export const MAX_OPTION = 600;

export const blankChoice = (): ChoiceQuestion => ({ type: "choice", prompt: "", options: ["", "", "", ""], correct: 0 });
export const blankWritten = (): WrittenQuestion => ({ type: "written", prompt: "" });

export function addOption(question: ChoiceQuestion): ChoiceQuestion {
  if (question.options.length >= MAX_OPTIONS) return question;
  return { ...question, options: [...question.options, ""] };
}

/** Removes a choice and keeps the correct answer pointing at the same choice (or the first one if it was removed). */
export function removeOption(question: ChoiceQuestion, index: number): ChoiceQuestion {
  if (question.options.length <= MIN_OPTIONS || index < 0 || index >= question.options.length) return question;
  const options = question.options.filter((_, i) => i !== index);
  const correct = question.correct === index ? 0 : question.correct > index ? question.correct - 1 : question.correct;
  return { ...question, options, correct };
}

/** Moves a question one place up (-1) or down (+1). Returns the same array when the move is not possible. */
export function moveQuestion<T>(questions: T[], index: number, direction: -1 | 1): T[] {
  const target = index + direction;
  if (index < 0 || index >= questions.length || target < 0 || target >= questions.length) return questions;
  const next = [...questions];
  [next[index], next[target]] = [next[target], next[index]];
  return next;
}

/** Inserts a deep copy directly after the original. */
export function duplicateQuestion(questions: Question[], index: number): Question[] {
  if (index < 0 || index >= questions.length || questions.length >= MAX_QUESTIONS) return questions;
  const source = questions[index];
  const copy: Question = source.type === "choice" ? { ...source, options: [...source.options] } : { ...source };
  return [...questions.slice(0, index + 1), copy, ...questions.slice(index + 1)];
}

export function removeQuestion<T>(questions: T[], index: number): T[] {
  return questions.filter((_, i) => i !== index);
}

/** Plain-language problems that would stop the paper saving. Empty when the question is ready. */
export function questionIssues(question: Question): string[] {
  const issues: string[] = [];
  if (!question.prompt.trim()) issues.push("Add the question text.");
  else if (question.prompt.length > MAX_PROMPT) issues.push(`Keep the question text under ${MAX_PROMPT.toLocaleString("en-US")} characters.`);
  if (question.type !== "choice") return issues;
  if (question.options.length < MIN_OPTIONS || question.options.length > MAX_OPTIONS) issues.push(`Give between ${MIN_OPTIONS} and ${MAX_OPTIONS} choices.`);
  const empty = question.options.flatMap((option, i) => option.trim() ? [] : [i + 1]);
  if (empty.length === 1) issues.push(`Choice ${empty[0]} is empty.`);
  else if (empty.length > 1) issues.push(`Choices ${listNumbers(empty)} are empty.`);
  if (question.options.some((option) => option.length > MAX_OPTION)) issues.push(`Keep each choice under ${MAX_OPTION} characters.`);
  const seen = new Map<string, number>();
  const duplicates: number[] = [];
  question.options.forEach((option, i) => {
    const key = option.trim();
    if (!key) return;
    if (seen.has(key)) duplicates.push(i + 1); else seen.set(key, i);
  });
  if (duplicates.length) issues.push(`${duplicates.length === 1 ? `Choice ${duplicates[0]} repeats` : `Choices ${listNumbers(duplicates)} repeat`} an earlier choice.`);
  if (question.correct < 0 || question.correct >= question.options.length) issues.push("Choose the correct answer.");
  return issues;
}

export function paperReady(questions: Question[]): boolean {
  return questions.length > 0 && questions.length <= MAX_QUESTIONS && questions.every((q) => questionIssues(q).length === 0);
}

function listNumbers(numbers: number[]): string {
  return numbers.length <= 1 ? numbers.join("") : `${numbers.slice(0, -1).join(", ")} and ${numbers[numbers.length - 1]}`;
}
