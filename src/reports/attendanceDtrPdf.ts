import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';

export interface DtrRecord {
  attendance_date: string;
  source?: 'clock' | 'manual';
  time_in: string;
  time_out: string | null;
}

const timeZone = 'Asia/Manila';
const timeFormat = new Intl.DateTimeFormat('en-PH', {
  timeZone, hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: true,
});
const monthFormat = new Intl.DateTimeFormat('en-PH', { timeZone, month: 'long', year: 'numeric' });

function elapsedSeconds(record: DtrRecord) {
  if (!record.time_out) return 0;
  return Math.max(0, Math.floor((Date.parse(record.time_out) - Date.parse(record.time_in)) / 1000));
}

function duration(seconds: number) {
  return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m ${seconds % 60}s`;
}

export function downloadAttendanceDtr(name: string, month: string, records: DtrRecord[], boardName?: string) {
  const pdf = new jsPDF();
  const monthLabel = monthFormat.format(new Date(`${month}-01T00:00:00+08:00`));
  const totalSeconds = records.reduce((total, record) => total + elapsedSeconds(record), 0);
  const title = 'Daily Time Record';
  pdf.setFontSize(11);
  const heading: string[] = [name, ...(boardName ? [boardName] : []), `${monthLabel} | Asia/Manila`]
    .flatMap(line => pdf.splitTextToSize(line, 182));
  const tableTop = 28 + heading.length * 5;

  autoTable(pdf, {
    startY: tableTop,
    margin: { top: tableTop, bottom: 20 },
    head: [['Date', 'Time in', 'Time out', 'Recorded duration', 'Entry type']],
    body: records.map(record => [
      record.attendance_date,
      timeFormat.format(new Date(record.time_in)),
      record.time_out ? timeFormat.format(new Date(record.time_out)) : 'Pending time out',
      record.time_out ? duration(elapsedSeconds(record)) : 'Pending',
      record.source === 'manual' ? 'Manual - approved' : 'Clocked',
    ]),
    foot: [[{ content: 'Total from completed records', colSpan: 3 }, duration(totalSeconds), '']],
    showFoot: 'lastPage',
    theme: 'striped',
    styles: { fontSize: 10, cellPadding: 3 },
    headStyles: { fillColor: [31, 49, 73] },
    footStyles: { fillColor: [231, 236, 242], textColor: [31, 49, 73] },
    didDrawPage: ({ pageNumber }) => {
      pdf.setFontSize(19);
      pdf.setFont('helvetica', 'bold');
      pdf.text(title, 14, 17);
      pdf.setFontSize(11);
      pdf.setFont('helvetica', 'normal');
      pdf.text(heading, 14, 24, { maxWidth: 182 });
      pdf.setFontSize(9);
      pdf.text(`Worklane | Page ${pageNumber}`, 14, 287);
    },
  });

  const fileName = name.normalize('NFKD').replace(/[^a-z0-9-]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  pdf.save(`DTR-${fileName || 'attendance'}-${month}.pdf`);
}
