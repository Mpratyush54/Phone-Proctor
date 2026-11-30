/**
 * Local line editing for the sandbox terminal. The runner's programs read stdin as lines and SQL
 * consoles accept whole lines only (contracts/v1/schemas/terminal.schema.json), so keystrokes from
 * xterm.js are edited here and sent a line at a time: Enter sends the line, Backspace edits it,
 * Ctrl+D is end of input, Ctrl+C stops the program. Escape sequences (arrows, function keys) are
 * dropped rather than sent to the program.
 */
export type ClientMessage = { type: "stdin"; data: string } | { type: "eof" } | { type: "kill" };

/** The server takes stdin chunks of at most 4,000 characters (the newline included). */
export const MAX_LINE = 4000;
const ESCAPE = /^\x1b(?:\[[0-9;?]*[ -/]*[@-~]|O.|.)?/;

export class LineDiscipline {
  private line = "";

  input(data: string): { echo: string; send: ClientMessage[] } {
    let echo = "";
    const send: ClientMessage[] = [];
    for (let i = 0; i < data.length; i++) {
      const ch = data[i];
      if (ch === "\x1b") {
        const match = ESCAPE.exec(data.slice(i));
        i += (match?.[0].length ?? 1) - 1;
        continue;
      }
      if (ch === "\r" || ch === "\n") {
        if (ch === "\n" && data[i - 1] === "\r") continue;
        send.push({ type: "stdin", data: this.line + "\n" });
        this.line = "";
        echo += "\r\n";
      } else if (ch === "\x7f" || ch === "\b") {
        if (this.line) { this.line = this.line.slice(0, -1); echo += "\b \b"; }
      } else if (ch === "\x04") {
        if (this.line) { send.push({ type: "stdin", data: this.line }); this.line = ""; } else send.push({ type: "eof" });
      } else if (ch === "\x03") {
        this.line = "";
        echo += "^C\r\n";
        send.push({ type: "kill" });
      } else if (ch === "\t") {
        echo += this.add("    ");
      } else if (ch >= " ") {
        echo += this.add(ch);
      }
    }
    return { echo, send };
  }

  /** Append within the chunk limit; returns what was actually added. */
  private add(text: string): string {
    const room = MAX_LINE - 1 - this.line.length;
    const kept = text.slice(0, Math.max(0, room));
    this.line += kept;
    return kept;
  }
}
