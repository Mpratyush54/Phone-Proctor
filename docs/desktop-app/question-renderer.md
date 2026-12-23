# Desktop app: question renderer contract

The Tauri app's bundled renderer draws questions from data only. The server never sends markup,
answer keys, hidden tests or marking data.

- **Input**: `question` of `GET /api/v1/candidate/assessment` (and of `POST /candidate/open`,
  `/candidate/section`, `PATCH /candidate/answer` responses). Shape: `contracts/v1/schemas/question-view.schema.json`.
  Papers without `schemaVersion: 2` in the response use the legacy shapes (`choice`, `written`, string answers).
- **Output**: the `value` of `PATCH /api/v1/candidate/answer`, shaped per `contracts/v1/schemas/answer.schema.json`
  (`null` clears). Keep option/item ids exactly as received: they are per candidate.
- **One plug-in per `type`**: `mcq`, `numeric`, `short_text`, `long_text`, `math` (by `mode`), `match`,
  `ordering`, `fill_blanks`, `handwritten` (show `images` of `maxImages`; the phone uploads), `coding`
  (by `mode`: `stdio`, `function`, `project`), `sql`, `system_design`. A `passage` arrives inside each of its
  questions (`question.passage`). The web reference is `admin/src/questions/<type>.tsx`.
- **Text**: plain text, never HTML. Math between `\( … \)` / `\[ … \]` is the allow-listed LaTeX subset
  (`server/src/questions/text.ts`, `LATEX_COMMANDS`): render with KaTeX `trust: false, strict: "error"`, or
  MathML. Rich `content` blocks: paragraph, heading, list, math, code, table, image (`data:` URI only).
- **Sections**: `sections[]` (status, counts, rules), `section` (current), `sectionClosing`. Move with
  `POST /candidate/section {index, version}`; confirm first when the current section has `noGoingBack`.
  Show the section's `deadline` next to the exam deadline.
- **Run**: `POST /api/v1/candidate/run {number, answer, stdin?}` returns sample results (see `docs/question-types.md`);
  429 means wait (limits are per attempt).
- **Terminal**: `POST /api/v1/candidate/terminal {number}` returns `{url}`; open a WebSocket to it and speak
  `contracts/v1/schemas/terminal.schema.json` (first `start` with the current language and code/files).
  `stdout`/`stderr` `data` is raw terminal output: feed it to xterm.js; send keystrokes as `stdin`
  (SQL consoles: whole lines).
- Never execute candidate code locally, and never cache questions beyond the current one.
