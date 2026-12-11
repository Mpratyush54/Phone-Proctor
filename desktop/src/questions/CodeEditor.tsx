/**
 * Code editor for the exam window (CodeMirror 6, bundled; no network, no workers). Used by coding
 * (DSA and multi-file low-level-design projects) and SQL questions. Paste stays blocked by the
 * page guard (shared/guard.ts) exactly as in the plain text areas it replaces.
 */
import React from "react";
import "./editors.css";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, defaultHighlightStyle, indentOnInput, indentUnit, syntaxHighlighting } from "@codemirror/language";
import { python } from "@codemirror/lang-python";
import { cpp } from "@codemirror/lang-cpp";
import { java } from "@codemirror/lang-java";
import { javascript } from "@codemirror/lang-javascript";
import { sql, PostgreSQL, SQLite } from "@codemirror/lang-sql";

/** The language support for an exam language (coding languages and SQL dialects). */
export function languageSupport(language: string): Extension {
  switch (language) {
    case "python": return python();
    case "c": case "cpp": return cpp();
    case "java": return java();
    case "javascript": return javascript();
    case "postgres": return sql({ dialect: PostgreSQL });
    case "sqlite": case "sql": return sql({ dialect: SQLite });
    default: return [];
  }
}

const theme = EditorView.theme({
  "&": { fontSize: "0.9rem", border: "1px solid var(--border, #dde1e6)", borderRadius: "6px", background: "var(--surface, #fff)" },
  "&.cm-focused": { outline: "2px solid var(--focus, #2563eb)", outlineOffset: "1px" },
  ".cm-scroller": { fontFamily: "ui-monospace, SFMono-Regular, Consolas, monospace", lineHeight: "1.5" },
  ".cm-content": { minHeight: "var(--q-editor-height, 260px)" },
  ".cm-gutters": { background: "var(--surface-sunken, #f4f5f7)", border: "none" },
});

export type CodeEditorProps = {
  value: string; onChange: (next: string) => void; language: string;
  ariaLabel: string; readOnly?: boolean; minHeight?: number;
};

export function CodeEditor({ value, onChange, language, ariaLabel, readOnly = false, minHeight }: CodeEditorProps) {
  const host = React.useRef<HTMLDivElement>(null);
  const view = React.useRef<EditorView>();
  const latest = React.useRef(onChange);
  latest.current = onChange;
  /** Set while the document is replaced from `value`: that is not an edit by the candidate. */
  const syncing = React.useRef(false);

  // One editor per language and mode; the document follows `value` below.
  React.useEffect(() => {
    const editor = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: value,
        extensions: [
          lineNumbers(), highlightActiveLineGutter(), highlightActiveLine(), drawSelection(), history(), bracketMatching(), indentOnInput(),
          indentUnit.of("    "), EditorState.tabSize.of(4),
          syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
          keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
          languageSupport(language), theme,
          EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly),
          EditorView.contentAttributes.of({ "aria-label": ariaLabel, spellcheck: "false", autocorrect: "off", autocapitalize: "off" }),
          EditorView.updateListener.of((update) => { if (update.docChanged && !syncing.current) latest.current(update.state.doc.toString()); }),
        ],
      }),
    });
    view.current = editor;
    return () => { editor.destroy(); view.current = undefined; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- value is synced by the next effect
  }, [language, readOnly, ariaLabel]);

  React.useEffect(() => {
    const editor = view.current;
    if (editor && editor.state.doc.toString() !== value) {
      syncing.current = true;
      try { editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: value } }); } finally { syncing.current = false; }
    }
  }, [value]);

  return <div ref={host} className="q-code-editor" data-language={language} style={minHeight ? { ["--q-editor-height" as string]: `${minHeight}px` } : undefined}/>;
}
