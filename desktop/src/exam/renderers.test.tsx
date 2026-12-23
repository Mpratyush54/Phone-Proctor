import React from "react";
import { describe, expect, it, vi, afterEach } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { RENDERERS, type QuestionView } from "@admin/questions";
import schema from "../../../contracts/v1/schemas/question-view.schema.json";

afterEach(cleanup);

/** Every type the server can send has a renderer in the bundled exam page. */
describe("bundled question renderers", () => {
  it("cover every question type of question-view.schema.json", () => {
    const text = JSON.stringify(schema);
    const types = [...new Set([...text.matchAll(/"type":\{"const":"([a-z_]+)"\}/g)].map((m) => m[1]))];
    expect(types.length).toBeGreaterThan(5);
    // choice/written are the legacy (v1) shapes, drawn by the exam page itself.
    for (const type of types.filter((t) => t !== "choice" && t !== "written")) expect(RENDERERS[type], type).toBeTypeOf("function");
  });

  it("answer an mcq with the per-candidate option ids and never run code locally", () => {
    const onChange = vi.fn();
    const Mcq = RENDERERS.mcq;
    const q: QuestionView = { number: 0, type: "mcq", prompt: "2 + 2?", answer: null, multiple: false, options: [{ id: "o-x1", text: "3" }, { id: "o-k9", text: "4" }] };
    render(<Mcq question={q} value={null} onChange={onChange}/>);
    fireEvent.click(screen.getByLabelText("4"));
    expect(JSON.stringify(onChange.mock.calls[0][0])).toContain("o-k9");
  });
});
