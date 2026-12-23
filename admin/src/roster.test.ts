import assert from "node:assert/strict";
import test from "node:test";
import { parseRosterCsv } from "./roster.ts";
test("roster accepts quoted commas, escaped quotes, BOM, and Windows newlines", () => {
  assert.deepEqual(parseRosterCsv('\uFEFFstudent_external_id,display_name\r\ns1,"Smith, Ada"\r\ns2,"Jo ""JJ"" Doe"\r\n'), [
    { student_external_id: "s1", display_name: "Smith, Ada" }, { student_external_id: "s2", display_name: 'Jo "JJ" Doe' },
  ]);
});
test("roster rejects malformed input before an import request can mutate the roster", () => {
  for (const input of ["name,id\na,b", "student_external_id,display_name\n", "student_external_id,display_name\ns1,", 'student_external_id,display_name\ns1,"Unclosed', "student_external_id,display_name\ns1,Ada\ns1,Grace", "student_external_id,display_name\ns1,Ada,unexpected"]) assert.throws(() => parseRosterCsv(input));
});
test("roster supports quoted newlines and enforces import size", () => {
  assert.equal(parseRosterCsv('student_external_id,display_name\ns1,"Ada\nLovelace"')[0].display_name, "Ada\nLovelace");
  assert.throws(() => parseRosterCsv("student_external_id,display_name\n" + Array.from({ length: 1001 }, (_, i) => "s" + i + ",Name").join("\n")));
});
