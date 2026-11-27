export interface RosterRow { student_external_id: string; display_name: string; }
/** RFC 4180 fields, including quoted commas/newlines and escaped double quotes. */
export function parseRosterCsv(input: string): RosterRow[] {
  const rows: string[][] = []; let row: string[] = []; let field = ""; let quoted = false; let afterQuote = false;
  const text = input.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  for (let i = 0; i <= text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === undefined) throw new Error("A quoted CSV field is not closed.");
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else { quoted = false; afterQuote = true; } }
      else field += c;
    } else if (c === "," || c === "\n" || c === undefined) {
      row.push(field.trim()); field = ""; afterQuote = false;
      if (c !== ",") { if (row.some(Boolean)) rows.push(row); row = []; }
    } else if (c === '"' && field === "" && !afterQuote) quoted = true;
    else if (afterQuote && !/\s/.test(c)) throw new Error("Unexpected text after a quoted CSV field.");
    else if (!afterQuote) field += c;
  }
  const header = rows.shift();
  if (!header || header.length !== 2 || header[0] !== "student_external_id" || header[1] !== "display_name") throw new Error("Use the header student_external_id,display_name.");
  if (!rows.length) throw new Error("Add at least one candidate below the header.");
  if (rows.length > 1000) throw new Error("Import no more than 1,000 candidates at a time.");
  const ids = new Set<string>();
  return rows.map((values, index) => {
    if (values.length !== 2 || !values[0] || !values[1]) throw new Error(`Row ${index + 2} needs a candidate ID and display name.`);
    if (ids.has(values[0])) throw new Error(`Candidate ID "${values[0]}" appears more than once.`);
    ids.add(values[0]); return { student_external_id: values[0], display_name: values[1] };
  });
}
