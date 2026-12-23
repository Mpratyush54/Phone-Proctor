# Question types and paper rules (paper schemaVersion 2)

The contract is in `contracts/v1/schemas/`:

| File | What it describes | Who uses it |
| --- | --- | --- |
| `paper.schema.json` | A question paper as staff save it (`PUT /api/v1/exams/{id}/assessment`): v2 (sections) or v1 (legacy flat choice/written). | Console editor, server validation |
| `question.schema.json` | One question as authored, **with** keys, hidden tests, expected SQL, rubrics. | Console editor, server |
| `question-view.schema.json` | One question as a candidate receives it. Closed shapes: no key can appear. | Exam page, desktop (Tauri) renderer |
| `answer.schema.json` | The `value` the exam page sends with `PATCH /api/v1/candidate/answer`. | Exam page, desktop renderer, server |
| `terminal.schema.json` | Coding/SQL terminal WebSocket messages. | Exam page, desktop renderer (xterm.js) |
| `runner.schema.json` | The internal API between the control plane and the code runner. | Server, `runner/` |

The shared, dependency-free TypeScript in `server/src/questions/` implements the rules once: the
server uses it for validation, delivery and scoring; the console imports it for the editor's checks
and the live preview (so the preview is exactly what candidates get); the desktop renderer can port
it or call the same JSON contract. Example: `contracts/v1/examples/paper__all-types.json` holds
every type and rule.

## Paper v2

```json
{ "schemaVersion": 2, "durationMinutes": 120, "instructions": "…", "restrictClipboard": true,
  "sections": [ { "id": "A", "title": "Aptitude", "instructions": "…", "timeLimitMinutes": 30, "noGoingBack": true,
                  "shuffleQuestions": true, "shuffleOptions": true, "negativeMarking": 0.25, "pick": 10,
                  "questions": [ …questions… ] } ] }
```

- **Sections** run in order. A section's questions are released when it starts (`POST /candidate/section`).
- **Own time limit**: runs from when the candidate starts the section and moves with credited time
  (pauses, confirmed outages) exactly like the exam deadline. Past it (+5 s save grace) the worker
  closes the section and moves the candidate on; with nothing left, the attempt is submitted.
- **No going back**: leaving the section submits it; it takes no more answers and cannot be reopened.
  Other sections can be revisited while open.
- **Negative marking**: `negativeMarking` is a fraction of each auto-scored question's marks; a
  question's own `negativePoints` overrides it. Only answered, wrong (zero-credit) auto-scored
  answers lose marks; unanswered is 0. Totals can go below the auto part's sum (not floored).
- **Shuffles and pools** come from an HMAC of the server secret and the attempt id: the same for an
  attempt every time, different between candidates. `pick` gives each candidate N of the section's
  questions (a passage counts as one); pooled questions must carry equal marks.
- The overall `durationMinutes` still bounds the whole attempt.

## Types

All text fields accept inline math `\( … \)` and display math `\[ … \]` in an allow-listed LaTeX
subset (fractions, roots, scripts, Greek, operators, matrices/cases; never `\href`, `\url`, `\html…`,
`\def`, `\input`…). The console renders it as MathML from its own escaping converter; KaTeX with
`trust: false` renders the same subset. Rich `content` blocks: paragraph, heading, list, math,
code, table, image (embedded `data:` PNG/JPEG/GIF/WebP ≤ 400 KB; the paper route accepts 8 MB).

| Type | Answer (`answer.schema.json`) | Marking |
| --- | --- | --- |
| `mcq` (single / multiple) | `{selected: [optionId]}` | Automatic. Multiple: all-or-nothing, partial (right − wrong, ≥ 0) or points per option |
| `numeric` | `{value: "3.14"}` | Automatic: exact, absolute/percent tolerance, or a range; optional unit shown |
| `short_text` | `{text}` | Automatic exact / normalised (NFKC, case, spacing, surrounding punctuation) or manual |
| `long_text` | `{text}` | Manual; optional word limit (enforced on save) |
| `passage` | — | Container: rich passage + sub-questions of any other type, delivered together |
| `coding` | `{language, code}` or `{language, files}` | Hidden tests (marks per test) after submit + optional manual review marks (`manualPoints`, rubric) |
| `sql` | `{sql}` | Hidden data variants after submit (marks per variant) |
| `math` | `{expression}` / `{value}` / `{selected}` / `{text}` | Expression: equal at 24 deterministic sample points; numeric; mcq; or manual |
| `match` | `{pairs: {leftId: rightId}}` | Automatic, partial per pair (optional); right column may have distractors |
| `ordering` | `{order: [itemId]}` | Automatic, all-or-nothing or partial per item in place |
| `fill_blanks` | `{blanks: [string]}` | Automatic per blank (exact, normalised or numeric with tolerance) |
| `handwritten` | set by the paired phone | Manual; markers see the photos |
| `system_design` | `{diagram: {nodes, edges}, sections, estimates}` | Manual with rubric criteria; markers see the diagram |

Option, item and pair ids are opaque per candidate (HMAC), so an id copied from another candidate
is refused. Legacy `choice`/`written` exist only in v1 papers.

### Coding (DSA and low-level design)

- `mode: "stdio"`: the program reads stdin, prints stdout.
- `mode: "function"` (LeetCode style): a signature (`int, long, float, bool, string`, their arrays and
  2-D arrays); the server wraps the candidate's code in a per-language harness (Python, JavaScript,
  Java, C++, C — C supports scalars, strings and 1-D numeric arrays with `nameSize` lengths) that reads
  the JSON arguments from stdin and prints the JSON result after a sentinel, so the candidate's own
  prints never affect the verdict. "Generate starter" writes the signature for each language.
- `mode: "project"` (low-level design): starter files per language with an entry file; files may be
  read-only; files under `tests/` (or `test_*`, `*_test.*`, `*Test.java`, `*.test.js`) are hidden
  test files, never sent to candidates and never replaceable by them.
- Comparison: exact, trim (default), tokens, float (tolerance), unordered (lines, or array items in
  function mode), or a Python checker (`input.txt`, `expected.txt`, `actual.txt`; exit 0 accepts).
- Limits per question and per language (time, memory); samples are visible and runnable; hidden tests
  run only after submission, from Results ("Run hidden tests", `POST /exams/{id}/results/grade`).

### SQL

`dialect` PostgreSQL (or SQLite), `task` `select` (the query's result set is compared) or `dml` (the
state that `checkQuery` reads after the candidate's statements is compared). The candidate sees the
schema and sample data; `expected`, `checkQuery` and hidden variants never leave the server. Results
compare as a multiset unless `orderSensitive`; column names only with `compareColumnNames`; numbers by
value within `floatTolerance`; NULL never equals the empty string. Statements touching files, the
server or other sessions (COPY, LISTEN/NOTIFY, `pg_read_file`, extensions, client `\`/`.` commands, …)
are refused by the server and the runner, and the sandbox database's restricted role denies them too.

## Candidate API (v2 papers)

- `GET /candidate/assessment` adds `schemaVersion: 2`, `section`, `sections` (title, counts, status,
  rules, and the current one's instructions and deadline) and `sectionClosing`. `question` follows
  `question-view.schema.json`. A read never releases a question.
- `POST /candidate/open {number}` opens the next question of the current section only.
- `POST /candidate/section {index, version}` moves between sections (forward one at a time).
- `PATCH /candidate/answer {number, version, value}`: `value` per `answer.schema.json`; refused for a
  closed section.
- `POST /candidate/run {number, answer, stdin?}`: visible samples (or custom input) only; limited per
  attempt (1 at a time, 10/min, 300/exam), never per address; logged for staff.
- `POST /candidate/terminal {number}` → one-time ticket for the terminal WebSocket.
- Phone: `GET|POST /sessions/{id}/answer-sheets` lists handwritten questions open now / uploads a photo.

## Staff

- Results show every answer by type: code with hidden-test results, similarity flags and the run log
  (`GET /exams/{id}/results/{enrollmentId}/runs`); SQL; the design diagram; answer-sheet photos
  (`GET …/sheets/{assetId}`, audited). Manual marks may be given per rubric criterion.
- `POST /exams/{id}/results/similarity` compares code answers of the same question and language
  (winnowing, starter code ignored) and raises low-severity `CODE_SIMILARITY` review items. It never
  changes a mark or fails anyone.
- CSV export has one column per question of the paper; questions outside a candidate's pool are blank.

See `docs/code-runner.md` for the runner's isolation, limits and deployment.
