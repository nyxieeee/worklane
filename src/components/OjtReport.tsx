import { useEffect, useState } from 'react';
import { supabase } from '../lib/supabase';
import type { DtrRecord } from '../reports/attendanceDtrPdf';
import { attendanceTotals, exportAttendance, loggedTime } from '../reports/attendanceExport';

type Block = { id: string; date: string; start: string; end: string; activity: string };
type Person = { id: string; name: string; sharing: boolean; records: DtrRecord[]; activities: Block[] };
const clock = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Manila', timeStyle: 'medium' });
const stamp = (value: string | null) => value ? clock.format(new Date(value)) : 'Missing';
const duration = (row: DtrRecord) => row.time_out ? loggedTime(attendanceTotals([row]).seconds) : '—';
const blank = (date: string): Block => ({ id: '', date, start: '', end: '', activity: '' });

export default function OjtReport({ board, today, team, name }: {
  board: { id: string; name: string }; today: string; team: boolean; name: string;
}) {
  const [people, setPeople] = useState<Person[]>();
  const [selected, select] = useState('');
  const [month, setMonth] = useState('');
  const [draft, edit] = useState(blank(today));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [version, refresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    void supabase.rpc('ojt_report', { p_board_id: board.id, p_team: team })
      .abortSignal(controller.signal).then(({ data, error }) => {
        if (controller.signal.aborted) return;
        if (error) {
          setPeople(undefined);
          setError('Unable to load the OJT report. Check board access and the reporting migration.');
        } else setPeople(data);
      });
    return () => controller.abort();
  }, [board.id, team, version]);

  async function save(remove?: Block) {
    if (busy || (remove && !window.confirm('Delete this accomplishment?'))) return;
    setBusy(true);
    setError('');
    try {
      const { error } = remove
        ? await supabase.rpc('ojt_delete', { p_board_id: board.id, p_id: remove.id })
        : await supabase.rpc('ojt_save', { p_board_id: board.id, p_id: draft.id || null, p_date: draft.date,
          p_start: draft.start, p_end: draft.end, p_activity: draft.activity.trim() });
      if (error) { setError(error.message); return; }
      if (!remove || remove.id === draft.id) edit(blank(draft.date));
      if (!remove && month && !draft.date.startsWith(month)) setMonth(draft.date.slice(0, 7));
      refresh(v => v + 1);
    } finally { setBusy(false); }
  }

  const filtered = (people ?? []).filter(p => !selected || p.id === selected).map(p => {
    const records = p.records.filter(row => row.attendance_date.startsWith(month));
    return { ...p, name: team ? p.name : name, records, totals: attendanceTotals(records),
      activities: p.activities.filter(row => row.date.startsWith(month)) };
  });
  const person = selected ? filtered[0] : undefined;
  const blocks = filtered.flatMap(p => p.activities.map(row => ({ ...row, name: p.name })));
  const label = [board.name, person?.name ?? (team ? 'Team' : name), month || 'All dates'].join(' - ');
  function exportRecords() {
    exportAttendance(label + ' attendance', [
      ['Member', 'Date', 'Time in (Manila)', 'Time out (Manila)', 'Logged time', 'Source'],
      ...filtered.flatMap(p => p.records.map(r => [p.name, r.attendance_date, stamp(r.time_in), stamp(r.time_out), duration(r), r.source ?? 'clock'])),
    ]);
  }
  return <>
    <div className="attendance-controls">
      <h3>{team ? 'OJT attendance' : 'My accomplishments'}</h3>
      {team && <label>Individual attendance
        <select className="text-input" value={selected} onChange={e => select(e.target.value)}>
          <option value="">All members</option>
          {people?.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </label>}
      <label>Month · blank for all dates
        <input className="text-input" type="month" max={today.slice(0, 7)} value={month} onChange={e => setMonth(e.target.value)} />
      </label>
      {month && <button className="btn btn-secondary" onClick={() => setMonth('')}>All dates</button>}
      <button className="btn btn-secondary" onClick={() => refresh(v => v + 1)}>Refresh</button>
    </div>
    {error && <p role="alert">{error}</p>}
    {!people && !error && <p role="status">Loading report…</p>}
    {people && team && <>
      <p>Days and hours reflect official DTR records shared with this board. Shifts awaiting approval are excluded. Open shifts add no hours.</p>
      <div className="attendance-actions">
        <button className="btn btn-secondary" onClick={() => exportAttendance(label + ' totals', [
          ['Member', 'Days timed in', 'Open shifts', 'Logged OJT hours', 'Logged seconds'],
          ...filtered.map(p => [p.name, p.totals.days, p.totals.incomplete, loggedTime(p.totals.seconds), p.totals.seconds]),
        ])}>Export totals CSV</button>
        <button className="btn btn-secondary" onClick={exportRecords}>Export attendance CSV</button>
      </div>
      <div className="attendance-table-wrap"><table className="attendance-table">
        <thead><tr><th>Member</th><th>Days timed in</th><th>Open shifts</th><th>Logged OJT hours</th></tr></thead>
        <tbody>{filtered.map(p => <tr key={p.id}>
          <td><button className="ojt-link" onClick={() => select(p.id)}>{p.name}</button>{!p.sharing && ' · Not sharing yet'}</td>
          <td>{p.totals.days}</td><td>{p.totals.incomplete}</td><td>{loggedTime(p.totals.seconds)}</td>
        </tr>)}</tbody>
      </table></div>
      {person && <section>
        <div className="attendance-controls"><h3>{person.name} · Individual attendance</h3>
          <button className="btn btn-secondary" onClick={() => select('')}>All members</button></div>
        {person.records.length ? <div className="attendance-table-wrap"><table className="attendance-table">
          <thead><tr><th>Date</th><th>Time in</th><th>Time out</th><th>Logged time</th><th>Source</th></tr></thead>
          <tbody>{person.records.map(r => <tr key={r.attendance_date}><td>{r.attendance_date}</td>
            <td>{stamp(r.time_in)}</td><td>{stamp(r.time_out)}</td><td>{duration(r)}</td>
            <td>{r.source === 'manual' ? 'Approved DTR' : 'Clock'}</td></tr>)}</tbody>
        </table></div> : <p>No attendance for these dates.</p>}
      </section>}
    </>}
    {people && !team && <form className="attendance-dtr" onSubmit={e => { e.preventDefault(); void save(); }}>
      <h3>{draft.id ? 'Edit time block' : 'Add a time block'}</h3>
      <p>Describe one activity per row in Manila time. Your reviewer checks these rows before a shift earns DTR credit. Approved days are locked.</p>
      <fieldset disabled={busy} className="attendance-dtr-controls">
        <label>Date<input className="text-input" required type="date" max={today} value={draft.date} onChange={e => edit({ ...draft, date: e.target.value })} /></label>
        <label>From<input className="text-input" required type="time" value={draft.start} onChange={e => edit({ ...draft, start: e.target.value })} /></label>
        <label>To<input className="text-input" required type="time" value={draft.end} onChange={e => edit({ ...draft, end: e.target.value })} /></label>
        <label className="ojt-description">Accomplishment<textarea required maxLength={2000} className="text-input" placeholder="e.g. Tested the login form and documented three issues" value={draft.activity} onChange={e => edit({ ...draft, activity: e.target.value })} /></label>
        <button className="btn btn-primary" disabled={!draft.activity.trim()}>{draft.id ? 'Save changes' : 'Add row'}</button>
        {draft.id && <button type="button" className="btn btn-secondary" onClick={() => edit(blank(today))}>Cancel</button>}
      </fieldset>
    </form>}
    {people && <section>
      <div className="attendance-controls"><h3>Accomplishment report</h3>
        <button className="btn btn-secondary" disabled={!blocks.length} onClick={() => exportAttendance(label + ' accomplishments', [
          ['Member', 'Date', 'From (Manila)', 'To (Manila)', 'Accomplishment'],
          ...blocks.map(b => [b.name, b.date, b.start, b.end, b.activity]),
        ])}>Export accomplishments CSV</button></div>
      {!blocks.length ? <p>No accomplishments for these dates.</p> : <div className="attendance-table-wrap"><table className="attendance-table">
        <thead><tr>{team && <th>Member</th>}<th>Date</th><th>From</th><th>To</th><th>Accomplishment</th>{!team && <th>Actions</th>}</tr></thead>
        <tbody>{blocks.map(b => <tr key={b.id}>{team && <td>{b.name}</td>}<td>{b.date}</td><td>{b.start}</td><td>{b.end}</td>
          <td className="ojt-text">{b.activity}</td>{!team && <td>
            <button className="ojt-link" disabled={busy} onClick={() => edit(b)}>Edit</button>{' · '}
            <button className="ojt-link" disabled={busy} onClick={() => void save(b)}>Delete</button>
          </td>}</tr>)}</tbody>
      </table></div>}
    </section>}
  </>;
}
