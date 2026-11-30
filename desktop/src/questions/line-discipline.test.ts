import { describe, expect, it } from "vitest";
import { LineDiscipline, MAX_LINE } from "./line-discipline";

/**
 * The sandbox terminal is not a TTY: programs read stdin lines (terminal.schema.json, SQL consoles
 * take whole lines). xterm.js hands us raw keystrokes, so the page edits the line locally.
 */
describe("terminal line discipline", () => {
  it("echoes typing and sends the line with a newline on Enter", () => {
    const line = new LineDiscipline();
    expect(line.input("ab")).toEqual({ echo: "ab", send: [] });
    expect(line.input("c\r")).toEqual({ echo: "c\r\n", send: [{ type: "stdin", data: "abc\n" }] });
    expect(line.input("\r")).toEqual({ echo: "\r\n", send: [{ type: "stdin", data: "\n" }] });
  });

  it("backspace erases one character on screen and in the line, never past the prompt", () => {
    const line = new LineDiscipline();
    line.input("xy");
    expect(line.input("\x7f")).toEqual({ echo: "\b \b", send: [] });
    expect(line.input("\b\x7f")).toEqual({ echo: "\b \b", send: [] });
    expect(line.input("z\r").send).toEqual([{ type: "stdin", data: "z\n" }]);
  });

  it("Ctrl+D sends end of input on an empty line and flushes a partial line otherwise; Ctrl+C stops the program", () => {
    const line = new LineDiscipline();
    expect(line.input("\x04").send).toEqual([{ type: "eof" }]);
    line.input("partial");
    expect(line.input("\x04").send).toEqual([{ type: "stdin", data: "partial" }]);
    expect(line.input("\x03")).toEqual({ echo: "^C\r\n", send: [{ type: "kill" }] });
  });

  it("drops cursor and function-key escape sequences instead of sending them to the program", () => {
    const line = new LineDiscipline();
    expect(line.input("\x1b[A\x1b[D\x1bOPa\x1b[3~")).toEqual({ echo: "a", send: [] });
  });

  it("several lines in one chunk become several stdin messages, and a line never exceeds the server's chunk limit", () => {
    const line = new LineDiscipline();
    expect(line.input("1 2\r3 4\r").send).toEqual([{ type: "stdin", data: "1 2\n" }, { type: "stdin", data: "3 4\n" }]);
    const long = line.input("x".repeat(MAX_LINE + 50));
    expect(long.echo.length).toBe(MAX_LINE - 1);
    expect(line.input("\r").send[0]).toEqual({ type: "stdin", data: "x".repeat(MAX_LINE - 1) + "\n" });
  });

  it("ignores other control characters (tab becomes spaces)", () => {
    const line = new LineDiscipline();
    expect(line.input("\x07\t").echo).toBe("    ");
  });
});
