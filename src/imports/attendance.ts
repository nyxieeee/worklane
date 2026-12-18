export type Hours = { date: string; timeIn: string; timeOut: string };

export function parseAttendance(rows: string[][], today: string): Hours[] {
  const [header, ...data] = rows;
  if (header?.map(value => value.toLowerCase().replace(/[ _]/g, '')).join(',') !== 'date,timein,timeout')
    throw new Error('Use the CSV template with Date, Time in and Time out columns.');
  if (!data.length || data.length > 366) throw new Error('Upload 1 to 366 days at a time.');
  const seen = new Set<string>();
  const time = /^([01]?\d|2[0-3]):[0-5]\d$/;
  return data.map((row, index) => {
    const [date, start, end] = row;
    const line = `Row ${index + 2}`;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date))
      || new Date(date).toISOString().slice(0, 10) !== date || date >= today)
      throw new Error(`${line} needs a past date in YYYY-MM-DD format.`);
    if (seen.has(date)) throw new Error(`${line} repeats ${date}.`);
    seen.add(date);
    if (row.length !== 3 || !time.test(start) || !time.test(end))
      throw new Error(`${line} needs two 24-hour times such as 09:00 and 17:00.`);
    const timeIn = start.padStart(5, '0'), timeOut = end.padStart(5, '0');
    if (timeIn >= timeOut) throw new Error(`${line} must end after time in on the same day.`);
    return { date, timeIn, timeOut };
  }).sort((a, b) => a.date.localeCompare(b.date));
}
