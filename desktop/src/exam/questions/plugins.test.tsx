import React from "react";
import { describe, expect, it, vi, afterEach } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { canonical, pluginFor, registeredTypes, seededShuffle, type Question } from "./registry";
import "./plugins";
import { NUMERIC } from "./plugins";

afterEach(cleanup);

function mount(question: Question, value = "") {
  const onChange = vi.fn();
  const plugin = pluginFor(question.type)!;
  render(<plugin.Render question={question} value={value} disabled={false} onChange={onChange} seed="session-1"/>);
  return onChange;
}

describe("question plug-ins", () => {
  it("registers every first-release type, choice and written on the server today", () => {
    expect(registeredTypes()).toEqual(["choice", "coding", "fill_blanks", "handwritten", "match", "math", "multi_choice", "numeric", "ordering", "passage", "short_text", "system_design", "written"]);
    expect(pluginFor("choice")!.server && pluginFor("written")!.server).toBe(true);
    expect(registeredTypes().filter((t) => pluginFor(t)!.server)).toEqual(["choice", "written"]);
  });

  it("single choice answers with the option id", () => {
    const onChange = mount({ number: 0, type: "choice", prompt: "2+2?", answer: "", options: [{ id: "a", text: "3" }, { id: "b", text: "4" }] });
    fireEvent.click(screen.getByLabelText("4"));
    expect(onChange).toHaveBeenCalledWith("b");
  });

  it("multiple choice answers with sorted ids and clears to empty", () => {
    const onChange = mount({ number: 1, type: "multi_choice", prompt: "Primes?", answer: "", options: [{ id: "x", text: "2" }, { id: "a", text: "3" }, { id: "n", text: "4" }] }, canonical(["x"]));
    fireEvent.click(screen.getByLabelText("3"));
    expect(onChange).toHaveBeenLastCalledWith(JSON.stringify(["a", "x"]));
    fireEvent.click(screen.getByLabelText("2"));
    expect(onChange).toHaveBeenLastCalledWith("");
  });

  it("shuffles options the same way for the same candidate only", () => {
    const items = Array.from({ length: 8 }, (_, i) => i);
    expect(seededShuffle(items, "s1:3")).toEqual(seededShuffle(items, "s1:3"));
    expect(seededShuffle(items, "s1:3")).not.toEqual(seededShuffle(items, "s2:3"));
    expect([...seededShuffle(items, "s1:3")].sort()).toEqual(items);
  });

  it("numeric input refuses letters", () => {
    expect(NUMERIC.test("-12.5e3")).toBe(true);
    expect(NUMERIC.test("12a")).toBe(false);
    const onChange = mount({ number: 0, type: "numeric", prompt: "g?", answer: "", data: { unit: "m/s²" } });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "9.81" } });
    expect(onChange).toHaveBeenCalledWith("9.81");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "nine" } });
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("fill in the blanks keeps a map of answers", () => {
    const onChange = mount({ number: 0, type: "fill_blanks", prompt: "Fill", answer: "", data: { text: "Water boils at {{1}} °C and freezes at {{2}} °C." } }, canonical({ "2": "0" }));
    fireEvent.change(screen.getByLabelText("Blank 1"), { target: { value: "100" } });
    expect(onChange).toHaveBeenCalledWith(JSON.stringify({ "1": "100", "2": "0" }));
  });

  it("match and ordering produce structured answers", () => {
    const onMatch = mount({ number: 0, type: "match", prompt: "Match", answer: "", data: { left: [{ id: "l1", text: "Paris" }], right: [{ id: "r1", text: "France" }, { id: "r2", text: "Japan" }] } });
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "r1" } });
    expect(onMatch).toHaveBeenCalledWith(JSON.stringify({ l1: "r1" }));
    cleanup();
    const onOrder = mount({ number: 0, type: "ordering", prompt: "Order", answer: "", data: { items: [{ id: "a", text: "A" }, { id: "b", text: "B" }] } }, canonical(["a", "b"]));
    fireEvent.click(screen.getByLabelText("Move B up"));
    expect(onOrder).toHaveBeenCalledWith(JSON.stringify(["b", "a"]));
  });

  it("passage renders the linked question with its own plug-in", () => {
    const onChange = mount({ number: 0, type: "passage", prompt: "Read", answer: "", options: [{ id: "t", text: "True" }], data: { passage: "The sky is blue.", inner_type: "choice" } });
    expect(screen.getByText("The sky is blue.")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("True"));
    expect(onChange).toHaveBeenCalledWith("t");
  });

  it("coding never runs code locally and keeps language and files", () => {
    const onChange = mount({ number: 0, type: "coding", prompt: "FizzBuzz", answer: "", data: { languages: ["python", "cpp"], starter: "def f(): pass" } });
    expect((screen.getByText("Run against sample tests") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Language"), { target: { value: "cpp" } });
    expect(JSON.parse(onChange.mock.calls[0][0])).toEqual({ files: { main: "def f(): pass" }, language: "cpp" });
  });

  it("system design keeps the written sections in a structured answer", () => {
    const onChange = mount({ number: 0, type: "system_design", prompt: "Design a URL shortener", answer: "" });
    fireEvent.change(screen.getByLabelText("APIs"), { target: { value: "POST /links" } });
    expect(JSON.parse(onChange.mock.calls[0][0])).toEqual({ edges: [], nodes: [], sections: { apis: "POST /links" } });
  });

  it("handwritten shows only the phone's status", () => {
    mount({ number: 0, type: "handwritten", prompt: "Draw", answer: "" }, canonical({ status: "uploaded" }));
    expect(screen.getByRole("status").textContent).toContain("uploaded");
    expect(pluginFor("handwritten")!.answered(canonical({ status: "uploaded" }))).toBe(true);
  });
});
