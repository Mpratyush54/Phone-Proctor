import React from "react";
import { MathText, RichContent } from "./content";
import { McqQuestion } from "./mcq";
import { MatchQuestion } from "./match";
import { OrderingQuestion } from "./ordering";
import { NumericQuestion } from "./numeric";
import { TextQuestion } from "./short_text";
import { LongTextQuestion } from "./long_text";
import { MathQuestion } from "./math";
import { BlanksQuestion } from "./fill_blanks";
import { HandwrittenQuestion } from "./handwritten";
import { CodingQuestion } from "./coding";
import { SqlQuestion } from "./sql";
import { SystemDesignQuestion } from "./system_design";
import type { RendererProps } from "./types";
import "./questions.css";

/** One renderer per question type (the desktop renderer mirrors this table). */
export const RENDERERS: Record<string, (props: RendererProps) => React.ReactElement | null> = {
  mcq: McqQuestion, numeric: NumericQuestion, short_text: TextQuestion, long_text: LongTextQuestion, math: MathQuestion,
  match: MatchQuestion, ordering: OrderingQuestion, fill_blanks: BlanksQuestion, handwritten: HandwrittenQuestion,
  coding: CodingQuestion, sql: SqlQuestion, system_design: SystemDesignQuestion,
};

/** A question of a schemaVersion 2 paper: passage (if any), prompt, content, then the type's answer area. */
export function QuestionRenderer(props: RendererProps) {
  const { question } = props;
  const Renderer = RENDERERS[question.type];
  return <div className="q-question">
    {question.passage && <section className="q-passage" aria-label="Passage">{question.passage.title && <h3>{question.passage.title}</h3>}<RichContent blocks={question.passage.content}/></section>}
    <h2><MathText copy text={question.prompt}/></h2>
    <RichContent blocks={question.content}/>
    {question.points !== undefined && <p className="field-help">{question.points} {question.points === 1 ? "mark" : "marks"}</p>}
    {Renderer ? <Renderer {...props}/> : <p className="notice">This question type is not supported here.</p>}
  </div>;
}

export type { QuestionView, RendererProps, QuestionActions } from "./types";
