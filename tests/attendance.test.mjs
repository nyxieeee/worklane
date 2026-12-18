import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

function load(name) {
  const source = readFileSync(new URL(`../src/imports/${name}.ts`, import.meta.url), 'utf8');
  const exports = {};
  new Function('exports', ts.transpile(source, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }))(exports);
  return exports;
}
const { parseAttendance } = load('attendance');
const { parseCSV } = load('boq');
const parse = rows => parseAttendance(parseCSV('\uFEFFDate,Time in,Time out\r\n' + rows), '2026-12-18');

test('imports a single day or a sorted batch through yesterday without notes', () => {
  assert.deepEqual(parse('2026-12-17,9:00,17:30'), [{ date: '2026-12-17', timeIn: '09:00', timeOut: '17:30' }]);
  assert.deepEqual(parse('2026-12-17,9:00,17:30\n2024-02-29,"08:00",16:00').map(row => row.date),
    ['2024-02-29', '2026-12-17']);
});

test('rejects invalid, duplicate, current and future days and invalid times', () => {
  for (const date of ['2026-02-29', '2026-12-18', '2026-12-19', '12/17/2026'])
    assert.throws(() => parse(date + ',09:00,17:00'), /past date/);
  assert.throws(() => parse('2026-12-17,09:00,17:00\n2026-12-17,08:00,17:00'), /repeats/);
  for (const times of ['09:00,08:00', '9:00,09:00', '09:60,17:00', '09:00,24:00', '09:00,'])
    assert.throws(() => parse('2026-12-17,' + times));
});

const { attendanceTotals, loggedTime, attendanceCsv } = load('../reports/attendanceExport');
test('counts open shifts as days without awarding hours, including totals over 24 hours', () => {
  const shifts = [1, 2, 3, 4].map(day => ({
    time_in: `2026-12-0${day}T08:30:00+08:00`, time_out: `2026-12-0${day}T17:00:00+08:00`,
  }));
  const totals = attendanceTotals([...shifts, { time_in: '2026-12-05T08:30:00+08:00', time_out: null }]);
  assert.deepEqual(totals, { days: 5, seconds: 122400, incomplete: 1 });
  assert.equal(loggedTime(totals.seconds), '34h 0m 0s');
});
test('exports quoted multiline accomplishments and escapes spreadsheet formulas', () => {
  assert.equal(attendanceCsv([['A, B', 'Tested "forms"\nand login', '=1+1']]),
    `"A, B","Tested ""forms""\nand login","'=1+1"`);
});
