/**
 * SQL questions: result sets (CSV with a header, as `psql --csv` and `sqlite3 -csv -header` print
 * them) and their comparison. Rules: NULL (an unquoted empty field) differs from the empty string
 * (""), numbers compare numerically within `floatTolerance`, rows compare as a multiset unless the
 * question is order-sensitive, and column names count only when `compareColumnNames` is set. Pure.
 */

export type Cell = string | null;
export type ResultSet = { columns: string[]; rows: Cell[][] };

/** Parse CSV with a header row. Unquoted empty fields are NULL; quoted empty fields are "". */
export function parseCsv(text: string): ResultSet {
  const records: Cell[][] = [];
  let row: Cell[] = [];
  let i = 0;
  const s = text.replace(/\r\n/g, "\n");
  if (!s.trim()) return { columns: [], rows: [] };
  while (i <= s.length) {
    if (s[i] === '"') {
      let value = ""; i++;
      for (;;) {
        if (i >= s.length) break;
        if (s[i] === '"') { if (s[i + 1] === '"') { value += '"'; i += 2; continue; } i++; break; }
        value += s[i++];
      }
      row.push(value);
    } else {
      let j = i;
      while (j < s.length && s[j] !== "," && s[j] !== "\n") j++;
      const raw = s.slice(i, j);
      row.push(raw === "" ? null : raw);
      i = j;
    }
    if (i >= s.length || s[i] === "\n") {
      records.push(row); row = [];
      i++;
      if (i >= s.length) break;
    } else i++; // comma
  }
  const [header = [], ...rows] = records.filter((r) => !(r.length === 1 && r[0] === null));
  return { columns: header.map((h) => h ?? ""), rows };
}

const numeric = (c: Cell) => c !== null && /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(c.trim()) ? Number(c) : undefined;
function cellEqual(a: Cell, b: Cell, tolerance: number) {
  if (a === null || b === null) return a === b;
  const x = numeric(a), y = numeric(b);
  if (x !== undefined && y !== undefined) return Math.abs(x - y) <= tolerance * Math.max(1, Math.abs(y)) || x === y;
  if (a === "t" || a === "f" || b === "t" || b === "f") return normBool(a) === normBool(b);
  return a === b;
}
const normBool = (c: string) => c === "t" || c === "true" || c === "1" ? "true" : c === "f" || c === "false" || c === "0" ? "false" : c;
const rowKey = (row: Cell[], tolerance: number) => JSON.stringify(row.map((c) => {
  const n = numeric(c);
  if (n === undefined) return c;
  const step = tolerance > 0 ? Math.max(tolerance, 1e-12) : 0;
  return step ? Math.round(n / step) * step : n;
}));

export type SqlCompare = { orderSensitive?: boolean; compareColumnNames?: boolean; floatTolerance?: number };
/** Whether the candidate's result set matches the expected one. */
export function sameResult(expected: ResultSet, actual: ResultSet, rules: SqlCompare = {}): { equal: boolean; reason?: string } {
  const tol = rules.floatTolerance ?? 1e-9;
  if (expected.columns.length !== actual.columns.length) return { equal: false, reason: `expected ${expected.columns.length} columns, got ${actual.columns.length}` };
  if (rules.compareColumnNames && expected.columns.some((c, i) => c.toLowerCase() !== actual.columns[i]?.toLowerCase())) return { equal: false, reason: "column names differ" };
  if (expected.rows.length !== actual.rows.length) return { equal: false, reason: `expected ${expected.rows.length} rows, got ${actual.rows.length}` };
  if (rules.orderSensitive) {
    const bad = expected.rows.findIndex((row, r) => row.some((c, k) => !cellEqual(actual.rows[r][k] ?? null, c, tol)));
    return bad < 0 ? { equal: true } : { equal: false, reason: `row ${bad + 1} differs` };
  }
  const sortRows = (rows: Cell[][]) => rows.map((r) => rowKey(r, tol)).sort();
  const a = sortRows(actual.rows), e = sortRows(expected.rows);
  if (a.every((k, i) => k === e[i])) return { equal: true };
  // Keys round floats; fall back to a pairwise check with tolerance.
  const left = [...actual.rows];
  for (const row of expected.rows) {
    const at = left.findIndex((cand) => cand.length === row.length && cand.every((c, k) => cellEqual(c, row[k], tol)));
    if (at < 0) return { equal: false, reason: "rows differ" };
    left.splice(at, 1);
  }
  return { equal: true };
}

/** Statements refused before anything runs (defence in depth; the sandbox database denies them too). */
export const SQL_FORBIDDEN = /\b(COPY|LISTEN|NOTIFY|UNLISTEN|LOAD|ATTACH|DETACH|VACUUM\s+INTO|pg_read_file|pg_read_binary_file|pg_ls_dir|pg_stat_file|lo_import|lo_export|dblink\w*|pg_sleep\w*|set_config|ALTER\s+SYSTEM|CREATE\s+(EXTENSION|FUNCTION|PROCEDURE|LANGUAGE|SERVER|SUBSCRIPTION|PUBLICATION|ROLE|USER|DATABASE)|readfile|writefile|load_extension|\.shell|\.system|\.import|\.output|\.once|\.load)\b/i;
/** Why a candidate's SQL is refused, or undefined. Comments and string literals are ignored. */
export function sqlIssue(sql: string): string | undefined {
  const code = sql.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ").replace(/'(?:''|[^'])*'/g, "''");
  if (/^\s*\\/m.test(code) || /^\s*\./m.test(code)) return "Client commands (\\ or . commands) are not allowed.";
  const m = SQL_FORBIDDEN.exec(code);
  return m ? `${m[0].trim().split(/\s+/)[0].toUpperCase()} is not allowed in this exam.` : undefined;
}
