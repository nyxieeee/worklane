import type { DtrRecord } from './attendanceDtrPdf';

export function attendanceTotals(records: DtrRecord[]) {
  let seconds = 0, incomplete = 0;
  for (const row of records) {
    if (!row.time_out) incomplete++;
    else seconds += Math.max(0, Math.floor((Date.parse(row.time_out) - Date.parse(row.time_in)) / 1000));
  }
  return { days: records.length, incomplete, seconds };
}

export function loggedTime(seconds: number) {
  return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m ${seconds % 60}s`;
}

export function attendanceCsv(rows: (string | number)[][]) {
  return rows.map(row => row.map(value => {
    const text = String(value);
    const safe = /^\s*[=+@-]/.test(text) ? "'" + text : text;
    return '"' + safe.replace(/"/g, '""') + '"';
  }).join(',')).join('\r\n');
}

export function exportAttendance(name: string, rows: (string | number)[][]) {
  const file = new Blob(['\uFEFF', attendanceCsv(rows)], { type: 'text/csv;charset=utf-8' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(file);
  link.download = name.replace(/[^\p{L}\p{N} ._-]/gu, '_') + '.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
