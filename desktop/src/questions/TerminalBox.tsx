import React from "react";
import { XtermPanel, type XtermPanelProps } from "./XtermPanel";

/**
 * The collapsed "Terminal" / "SQL console" section of a question, as on the web page. The terminal
 * is created the first time the section opens (xterm.js measures a visible element) and then kept,
 * so collapsing it does not end a running session.
 */
export function TerminalBox({ summary, ...panel }: XtermPanelProps & { summary: string }) {
  const [opened, setOpened] = React.useState(false);
  return <details className="q-terminal-box" onToggle={(event) => { if ((event.currentTarget as HTMLDetailsElement).open) setOpened(true); }}>
    <summary>{summary}</summary>
    {opened && <XtermPanel {...panel}/>}
  </details>;
}
