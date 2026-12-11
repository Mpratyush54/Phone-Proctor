import React from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { language as languageFacet } from "@codemirror/language";
import { RENDERERS, QuestionRenderer, type QuestionView } from "@admin/questions";
import { setTransport } from "../shared/ipc";
import { XtermPanel, terminals, type TerminalLike } from "./XtermPanel";
import { CodingQuestion } from "./coding";
import { SqlQuestion } from "./sql";
import { SystemDesignQuestion } from "./system_design";
import { MathQuestion, expressionToLatex } from "./math";
import { MathText, typeset } from "./content";

afterEach(cleanup);

// jsdom has no PointerEvent: a MouseEvent with a pointer id is enough for the canvas.
class TestPointerEvent extends MouseEvent {
  pointerId: number;
  constructor(type: string, init: PointerEventInit = {}) { super(type, init); this.pointerId = init.pointerId ?? 0; }
}
beforeAll(() => { (window as unknown as { PointerEvent: unknown }).PointerEvent = TestPointerEvent; });

/** A scripted Rust side: records commands and lets a test push channel messages. */
function fakeRust() {
  const calls: { command: string; args?: Record<string, unknown> }[] = [];
  let push: ((message: unknown) => void) | undefined;
  setTransport({
    invoke: async <T,>(command: string, args?: Record<string, unknown>) => {
      calls.push({ command, args });
      if (command === "terminal_open") return { id: "t-1" } as T;
      return undefined as T;
    },
    listen: async () => () => undefined,
    channel: (handler) => { push = handler as (m: unknown) => void; return { channel: true }; },
  });
  return { calls, push: (message: unknown) => act(() => push?.(message)) };
}

/** A terminal that records what is written and lets a test type. */
function fakeTerminal() {
  const term = { written: "", type: (_d: string) => undefined as void, focused: false };
  const factory = (): TerminalLike => ({
    open: () => undefined, write: (d) => { term.written += d; }, focus: () => { term.focused = true; }, dispose: () => undefined,
    onData: (handler) => { term.type = (d) => act(() => handler(d)); return { dispose: () => undefined }; },
  });
  return { term, factory };
}

const editorOf = (label: string) => EditorView.findFromDOM(screen.getByLabelText(label).closest(".cm-editor") as HTMLElement)!;
const typeInto = (view: EditorView, text: string) => act(() => { view.dispatch({ changes: { from: view.state.doc.length, insert: text } }); });

describe("the exam window uses the desktop editors", () => {
  it("for coding, sql, math, system_design and question content", () => {
    expect(RENDERERS.coding).toBe(CodingQuestion);
    expect(RENDERERS.sql).toBe(SqlQuestion);
    expect(RENDERERS.system_design).toBe(SystemDesignQuestion);
    expect(RENDERERS.math).toBe(MathQuestion);
  });
});

describe("coding question (CodeMirror)", () => {
  const dsa: QuestionView = { number: 3, type: "coding", prompt: "Sum two numbers", answer: null, mode: "stdio", languages: ["python", "cpp"],
    starter: { python: "a, b = map(int, input().split())\n", cpp: "int main(){}\n" }, limits: { timeMs: 2000, memoryMb: 256 }, terminal: true,
    samples: [{ id: "1", input: "1 2", output: "3" }] };

  it("edits the code with the language's syntax and saves {language, code}", () => {
    const onChange = vi.fn();
    render(<CodingQuestion question={dsa} value={null} onChange={onChange}/>);
    const view = editorOf("Your code");
    expect(view.state.facet(languageFacet)?.name).toBe("python");
    typeInto(view, "print(a + b)\n");
    expect(onChange).toHaveBeenLastCalledWith({ language: "python", code: "a, b = map(int, input().split())\nprint(a + b)\n" });
  });

  it("switching language loads that language's starter and editor", () => {
    const onChange = vi.fn();
    const { rerender } = render(<CodingQuestion question={dsa} value={null} onChange={onChange}/>);
    fireEvent.change(screen.getByLabelText("Language"), { target: { value: "cpp" } });
    expect(onChange).toHaveBeenLastCalledWith({ language: "cpp", code: "int main(){}\n" });
    rerender(<CodingQuestion question={dsa} value={{ language: "cpp", code: "int main(){}\n" }} onChange={onChange}/>);
    expect(editorOf("Your code").state.facet(languageFacet)?.name).toBe("cpp");
  });

  it("a saved answer coming back from the server does not count as an edit", () => {
    const onChange = vi.fn();
    const { rerender } = render(<CodingQuestion question={dsa} value={{ language: "python", code: "x = 1" }} onChange={onChange}/>);
    rerender(<CodingQuestion question={dsa} value={{ language: "python", code: "x = 2" }} onChange={onChange}/>);
    expect(editorOf("Your code").state.doc.toString()).toBe("x = 2");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("is read-only when the question is locked", () => {
    render(<CodingQuestion question={dsa} value={null} disabled onChange={vi.fn()}/>);
    expect(editorOf("Your code").state.readOnly).toBe(true);
  });

  it("multi-file LLD projects: file tabs, read-only files stay read-only, edits update that file only", () => {
    const lld: QuestionView = { ...dsa, mode: "project", languages: ["java"], starter: undefined, project: { java: { entry: "Main.java", files: [
      { path: "Main.java", content: "class Main {}" }, { path: "Shape.java", content: "interface Shape {}", readOnly: true }, { path: "Circle.java", content: "class Circle {}" }] } } };
    const onChange = vi.fn();
    render(<CodingQuestion question={lld} value={null} onChange={onChange}/>);
    expect(editorOf("Contents of Main.java").state.facet(languageFacet)?.name).toBe("java");
    fireEvent.click(screen.getByRole("button", { name: "Shape.java (read-only)" }));
    expect(editorOf("Contents of Shape.java").state.readOnly).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Circle.java" }));
    typeInto(editorOf("Contents of Circle.java"), " // r");
    expect(onChange).toHaveBeenLastCalledWith({ language: "java", files: [
      { path: "Main.java", content: "class Main {}" }, { path: "Shape.java", content: "interface Shape {}" }, { path: "Circle.java", content: "class Circle {} // r" }] });
  });

  it("Run sends the current code to the server action, never runs it locally", async () => {
    const run = vi.fn(async () => ({ kind: "program" as const, compile: { ok: true, output: "" }, results: [{ id: "1", status: "ok", passed: true, input: "1 2", expected: "3", stdout: "3" }] }));
    render(<CodingQuestion question={dsa} value={{ language: "python", code: "print(3)" }} onChange={vi.fn()} actions={{ run, terminal: async () => ({ url: "" }) }}/>);
    fireEvent.click(screen.getByRole("button", { name: "Run sample tests" }));
    await screen.findByText(/Sample 1: passed/);
    expect(run).toHaveBeenCalledWith({ language: "python", code: "print(3)" }, undefined);
  });
});

describe("sandbox terminal (xterm.js through the Rust relay)", () => {
  let rust: ReturnType<typeof fakeRust>;
  beforeEach(() => { rust = fakeRust(); });

  it("opens through terminal_open with the current code, shows output and sends typed lines", async () => {
    const { term, factory } = fakeTerminal();
    render(<XtermPanel number={4} start={() => ({ language: "python", code: "print(input())" })} factory={factory}/>);
    fireEvent.click(screen.getByRole("button", { name: "Open terminal" }));
    await waitFor(() => expect(rust.calls.find((c) => c.command === "terminal_open")).toBeTruthy());
    const open = rust.calls.find((c) => c.command === "terminal_open")!;
    expect(open.args).toMatchObject({ number: 4, start: { language: "python", code: "print(input())" } });
    rust.push({ type: "ready", session: "s", limits: {} });
    await screen.findByRole("button", { name: "Stop" });
    expect(rust.calls.some((c) => c.command === "terminal_send" && (c.args?.message as { type: string }).type === "resize")).toBe(true);
    term.type("hello\r");
    await waitFor(() => expect(rust.calls).toContainEqual({ command: "terminal_send", args: { id: "t-1", message: { type: "stdin", data: "hello\n" } } }));
    expect(term.written).toContain("hello\r\n");
    rust.push({ type: "stdout", data: "hello\n" });
    rust.push({ type: "exit", code: 0, timeMs: 12, memoryKb: 900 });
    expect(term.written).toContain("Program exited with code 0 after 12 ms.");
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(rust.calls).toContainEqual({ command: "terminal_send", args: { id: "t-1", message: { type: "kill" } } }));
    rust.push({ type: "closed" });
    await screen.findByRole("button", { name: "Open terminal" });
  });

  it("typing before the terminal is open sends nothing", () => {
    const { term, factory } = fakeTerminal();
    render(<XtermPanel number={1} start={() => ({})} factory={factory}/>);
    term.type("rm -rf /\r");
    expect(rust.calls.filter((c) => c.command === "terminal_send")).toEqual([]);
  });

  it("a refused start is shown in the terminal and the button comes back", async () => {
    setTransport({ invoke: async () => { throw { status: 409, code: "CONFLICT", message: "This question has no terminal." }; }, listen: async () => () => undefined, channel: () => ({}) });
    const { term, factory } = fakeTerminal();
    render(<XtermPanel number={1} start={() => ({})} factory={factory}/>);
    fireEvent.click(screen.getByRole("button", { name: "Open terminal" }));
    await screen.findByRole("button", { name: "Open terminal" });
    await waitFor(() => expect(term.written).toContain("This question has no terminal."));
  });
});

describe("sql question", () => {
  const q: QuestionView = { number: 5, type: "sql", prompt: "Top customers", answer: null, dialect: "sqlite", task: "select", schema: "CREATE TABLE t(a INT);", seed: "INSERT INTO t VALUES (1);", terminal: true };

  it("edits SQL in the dialect's editor and runs it on the server's sample data", async () => {
    const onChange = vi.fn();
    const run = vi.fn(async () => ({ kind: "sql" as const, status: "ok", result: { columns: ["a"], rows: [["1"]] }, expected: { columns: ["a"], rows: [["1"]] }, matches: true, timeMs: 3 }));
    const { rerender } = render(<SqlQuestion question={q} value={null} onChange={onChange} actions={{ run, terminal: async () => ({ url: "" }) }}/>);
    const view = editorOf("Your SQL");
    expect(view.state.facet(languageFacet)?.name).toBe("sql");
    typeInto(view, "\nSELECT a FROM t");
    expect(onChange).toHaveBeenLastCalledWith({ sql: "\nSELECT a FROM t" });
    expect(editorOf("Your SQL").state.doc.toString()).toBe("\nSELECT a FROM t");
    rerender(<SqlQuestion question={q} value={{ sql: "\nSELECT a FROM t" }} onChange={onChange} actions={{ run, terminal: async () => ({ url: "" }) }}/>);
    fireEvent.click(screen.getByRole("button", { name: "Run on sample data" }));
    await screen.findByText("Matches the expected result on the sample data");
    expect(run).toHaveBeenCalledWith({ sql: "\nSELECT a FROM t" });
  });

  it("a leading blank line is kept in the editor even though a blank answer is saved as none", () => {
    const onChange = vi.fn();
    const { rerender } = render(<SqlQuestion question={q} value={null} onChange={onChange}/>);
    typeInto(editorOf("Your SQL"), "\n");
    expect(onChange).toHaveBeenLastCalledWith(null);
    rerender(<SqlQuestion question={q} value={null} onChange={onChange}/>);
    expect(editorOf("Your SQL").state.doc.toString()).toBe("\n");
  });

  it("offers the interactive SQL console, which opens a terminal with no code", async () => {
    const rust = fakeRust();
    terminals.create = fakeTerminal().factory;
    render(<SqlQuestion question={q} value={null} onChange={vi.fn()} actions={{ run: vi.fn(), terminal: async () => ({ url: "" }) }}/>);
    const box = screen.getByText("SQL console").closest("details")!;
    act(() => { box.open = true; box.dispatchEvent(new Event("toggle")); });
    fireEvent.click(await screen.findByRole("button", { name: "Open SQL console" }));
    await waitFor(() => expect(rust.calls.find((c) => c.command === "terminal_open")?.args).toMatchObject({ number: 5, start: {} }));
  });
});

describe("math (KaTeX)", () => {
  it("typesets allow-listed LaTeX with KaTeX", () => {
    render(<MathText text={"Solve \\(x^2 = \\frac{1}{4}\\)"}/>);
    expect(document.querySelector(".katex")).toBeTruthy();
    expect(document.querySelector(".katex-mathml math")).toBeTruthy();
  });

  it("never typesets LaTeX outside the allow-list: \\href and friends stay plain text", () => {
    const html = typeset("\\href{https://evil.example}{x}", false);
    expect(html).not.toContain("<a");
    expect(html).not.toContain("katex");
    expect(html).toContain("\\href{https://evil.example}{x}");
    const { container } = render(<MathText text={"\\(\\href{https://evil.example}{click}\\)"}/>);
    expect(container.querySelector("a")).toBeNull();
  });

  it("escapes text around math", () => {
    const { container } = render(<MathText text={"<img src=x onerror=alert(1)> \\(a+b\\)"}/>);
    expect(container.querySelector("img")).toBeNull();
  });

  it("expression mode previews what the candidate typed", () => {
    expect(expressionToLatex("2x^2 + sin(x)")).toBe("2x^2 + \\sin (x)");
    expect(expressionToLatex("sqrt(x+1)*pi")).toBe("\\sqrt{x+1} \\cdot \\pi ");
    expect(expressionToLatex("e^(n+1)")).toBe("e^{n+1}");
    const onChange = vi.fn();
    const q: QuestionView = { number: 1, type: "math", mode: "expression", prompt: "Differentiate \\(x^3\\)", answer: null, variables: ["x"] };
    render(<QuestionRenderer question={q} value={{ expression: "3x^2" }} onChange={onChange}/>);
    expect(screen.getByLabelText("How your expression reads").querySelector(".katex")).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Your expression/), { target: { value: "3*x^2" } });
    expect(onChange).toHaveBeenLastCalledWith({ expression: "3*x^2" });
  });
});

describe("system design canvas", () => {
  const q: QuestionView = { number: 6, type: "system_design", prompt: "Design a URL shortener", answer: null,
    componentTypes: ["client", "service", "db", "cache", "queue", "lb", "cdn", "storage", "external"], sections: ["requirements"], requirements: ["100M URLs"] };
  const two = { diagram: { nodes: [{ id: "n1", type: "client", label: "Browser", x: 20, y: 20 }, { id: "n2", type: "service", label: "API", x: 300, y: 20 }], edges: [] }, sections: {} };

  it("adds components at a free place on the canvas", () => {
    const onChange = vi.fn();
    render(<SystemDesignQuestion question={q} value={two} onChange={onChange}/>);
    fireEvent.change(screen.getByLabelText("Component type"), { target: { value: "db" } });
    fireEvent.change(screen.getByLabelText("Component name"), { target: { value: "Postgres" } });
    fireEvent.click(screen.getByRole("button", { name: "Add component" }));
    const nodes = onChange.mock.calls[0][0].diagram.nodes;
    expect(nodes[2]).toMatchObject({ id: "n3", type: "db", label: "Postgres" });
    expect(nodes[2].x === 20 && nodes[2].y === 20).toBe(false);
  });

  it("dragging a component moves it, once, on release, within the schema's bounds", () => {
    const onChange = vi.fn();
    render(<SystemDesignQuestion question={q} value={two} onChange={onChange}/>);
    const api = screen.getByRole("button", { name: /^API \(service\)/ });
    fireEvent.pointerDown(api, { pointerId: 1, clientX: 400, clientY: 40 });
    const canvas = screen.getByRole("group", { name: /Design canvas/ });
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 450, clientY: 140 });
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 460, clientY: 160 });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.pointerUp(canvas, { pointerId: 1, clientX: 460, clientY: 160 });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0].diagram.nodes[1]).toMatchObject({ id: "n2", x: 360, y: 140 });
    fireEvent.pointerDown(api, { pointerId: 2, clientX: 0, clientY: 0 });
    fireEvent.pointerMove(canvas, { pointerId: 2, clientX: -9000, clientY: -9000 });
    fireEvent.pointerUp(canvas, { pointerId: 2 });
    expect(onChange.mock.calls[1][0].diagram.nodes[1]).toMatchObject({ x: 0, y: 0 });
  });

  it("arrow keys move the selected component and Delete removes it with its arrows", () => {
    const onChange = vi.fn();
    const withEdge = { ...two, diagram: { ...two.diagram, edges: [{ from: "n1", to: "n2" }] } };
    render(<SystemDesignQuestion question={q} value={withEdge} onChange={onChange}/>);
    const api = screen.getByRole("button", { name: /^API \(service\)/ });
    fireEvent.keyDown(api, { key: "ArrowDown", shiftKey: true });
    expect(onChange.mock.calls[0][0].diagram.nodes[1]).toMatchObject({ x: 300, y: 70 });
    fireEvent.keyDown(api, { key: "Delete" });
    expect(onChange.mock.calls[1][0].diagram).toEqual({ nodes: [two.diagram.nodes[0]], edges: [] });
  });

  it("Connect draws an arrow from the first chosen component to the second", () => {
    const onChange = vi.fn();
    render(<SystemDesignQuestion question={q} value={two} onChange={onChange}/>);
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    fireEvent.click(screen.getByRole("button", { name: /^Browser \(client\)/ }));
    expect(screen.getByText(/Now choose where the arrow from Browser goes/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^API \(service\)/ }));
    expect(onChange.mock.calls[0][0].diagram.edges).toEqual([{ from: "n1", to: "n2" }]);
  });

  it("nothing moves while the question is locked", () => {
    const onChange = vi.fn();
    render(<SystemDesignQuestion question={q} value={two} disabled onChange={onChange}/>);
    const api = screen.getByRole("button", { name: /^API \(service\)/ });
    fireEvent.keyDown(api, { key: "ArrowDown" });
    fireEvent.pointerDown(api, { pointerId: 1, clientX: 0, clientY: 0 });
    fireEvent.pointerUp(screen.getByRole("group", { name: /Design canvas/ }), { pointerId: 1 });
    expect(onChange).not.toHaveBeenCalled();
  });
});
