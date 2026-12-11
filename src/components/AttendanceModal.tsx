import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import { isSupabaseConfigured, supabase } from '../lib/supabase';
import { useToastStore } from '../store/useToastStore';
import type { Board } from '../types';

type Punch = 'in' | 'out';

interface Entry {
  time_in: string;
  time_out: string | null;
}

interface Today {
  today: string;
  server_now: string;
  entry: Entry | null;
  missed_time_out: boolean;
}

interface Report {
  today: string;
  roster: { id: string; name: string; joined_on: string; sharing: boolean }[];
  daily: { id: string; name: string; sharing: boolean; time_in: string | null; time_out: string | null }[];
  presence: { id: string; name: string; time_in: string; online: boolean }[];
  month: { account_id: string; attendance_date: string }[];
}

interface Props {
  boards: Board[];
  activeBoardId?: string;
  userId: string;
  email: string;
  open: boolean;
  onClose: () => void;
}

const timeZone = 'Asia/Manila';
const clockFormat = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' });
const timeFormat = new Intl.DateTimeFormat(undefined, { timeZone, hour: 'numeric', minute: '2-digit' });
const dateFormat = new Intl.DateTimeFormat(undefined, { timeZone, dateStyle: 'long' });
const monthFormat = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', month: 'long', year: 'numeric' });

function formatTime(value: string | null) {
  return value ? timeFormat.format(new Date(value)) : '—';
}

function objectDate(value: string) {
  return new Date(`${value}T00:00:00Z`);
}

function promptFor(today: Today | null): Punch | null {
  if (!today) return null;
  const hour = Number(clockFormat.format(new Date(today.server_now)));
  if (!today.entry && hour >= 9) return 'in';
  if (today.entry && !today.entry.time_out && hour >= 18) return 'out';
  return null;
}

function AttendanceDialog({ title, onClose, children }: {
  title: string;
  onClose?: () => void;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  return (
    <dialog ref={dialog} className="modal attendance-modal" aria-label={title}
      onCancel={event => { event.preventDefault(); onClose?.(); }}>
      <div className="modal-header">
        <h2 className="modal-title">{title}</h2>
        {onClose && <button className="icon-btn" onClick={onClose} aria-label="Close attendance"><X size={16} /></button>}
      </div>
      <div className="modal-body">{children}</div>
    </dialog>
  );
}

function AttendanceCalendar({ month, date, today, roster, punches, loading, onDate, onMonth }: {
  month: string;
  date: string;
  today: string;
  roster: Report['roster'];
  punches: Report['month'];
  loading: boolean;
  onDate: (date: string) => void;
  onMonth: (month: string) => void;
}) {
  const [filter, setFilter] = useState('');
  const activeFilter = roster.some(member => member.id === filter) ? filter : '';
  const first = objectDate(month);
  const year = first.getUTCFullYear();
  const monthIndex = first.getUTCMonth();
  const dayCount = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
  const changeMonth = (offset: number) => onMonth(new Date(Date.UTC(year, monthIndex + offset, 1)).toISOString().slice(0, 10));
  const counts = new Map<string, number>();
  for (const punch of punches) {
    if (!activeFilter || activeFilter === punch.account_id) {
      counts.set(punch.attendance_date, (counts.get(punch.attendance_date) ?? 0) + 1);
    }
  }

  return (
    <section aria-label="Attendance calendar">
      <div className="attendance-controls">
        <button className="icon-btn" onClick={() => changeMonth(-1)} aria-label="Previous month"><ChevronLeft size={17} /></button>
        <h3>{monthFormat.format(first)}</h3>
        <button className="icon-btn" onClick={() => changeMonth(1)} disabled={month >= today.slice(0, 7) + '-01'}
          aria-label="Next month"><ChevronRight size={17} /></button>
      </div>
      <label className="field-label" htmlFor="attendance-account">Calendar account</label>
      <select id="attendance-account" className="text-input" value={activeFilter} onChange={event => setFilter(event.target.value)}>
        <option value="">All accounts</option>
        {roster.map(member => <option key={member.id} value={member.id}>{member.name}</option>)}
      </select>
      <div className="attendance-calendar">
        {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(day => <span key={day}>{day}</span>)}
        {Array.from({ length: first.getUTCDay() }, (_, index) => <span key={`blank-${index}`} />)}
        {Array.from({ length: dayCount }, (_, index) => {
          const day = index + 1;
          const value = month.slice(0, 8) + String(day).padStart(2, '0');
          const total = roster.filter(member => member.sharing && member.joined_on <= value && (!activeFilter || member.id === activeFilter)).length;
          const count = counts.get(value) ?? 0;
          const showCount = !loading && value <= today && total > 0;
          const level = !showCount ? '' : count === 0 ? 'none' : count === total ? 'full' : 'partial';
          return (
            <button key={value} className={`attendance-day ${level}`} onClick={() => onDate(value)}
              disabled={value > today} aria-pressed={date === value}
              aria-label={`${dateFormat.format(objectDate(value))}${showCount ? `, ${count} of ${total} timed in` : ''}`}>
              <span>{day}</span>
              {showCount && <small>{count}/{total}</small>}
            </button>
          );
        })}
      </div>
      <p className="attendance-legend"><span className="full">Full</span><span className="partial">Partial</span><span className="none">No time-ins</span></p>
    </section>
  );
}

function OwnerAttendance({ boardId, today, update }: { boardId: string; today: string; update: number }) {
  const [selection, setSelection] = useState<string>();
  const [selectedMonth, setSelectedMonth] = useState<string>();
  const date = selection ?? today;
  const month = selectedMonth ?? date.slice(0, 7) + '-01';
  const key = `${boardId}/${date}/${month}`;
  const [data, setData] = useState<{ key: string; report: Report }>();
  const [failed, setFailed] = useState<string>();
  const [retry, setRetry] = useState(0);
  const report = data?.key === key ? data.report : undefined;

  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    const load = async () => {
      try {
        const { data: result, error } = await supabase.rpc('attendance_board_report', {
          p_board_id: boardId, p_date: date, p_month: month,
        }).abortSignal(controller.signal);
        if (controller.signal.aborted) return;
        if (error) throw error;
        setData({ key, report: result });
        setFailed(undefined);
      } catch {
        if (!controller.signal.aborted) {
          setData(undefined);
          setFailed(key);
        }
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(load, 5000);
      }
    };
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [boardId, date, key, month, retry, update]);

  if (failed === key) return <div className="attendance-controls"><p role="alert">Could not load team attendance.</p>
    <button className="btn btn-secondary" onClick={() => setRetry(value => value + 1)}>Retry</button></div>;
  if (!report && !data) return <p role="status">Loading team attendance…</p>;
  const daily = report?.daily.filter(member => member.time_in) ?? [];
  const absent = report?.daily.filter(member => member.sharing && !member.time_in) ?? [];
  const unconfirmed = report?.daily.filter(member => !member.sharing) ?? [];
  // Keep the calendar focused and usable while a different date or month loads.
  const calendar = report ?? data?.report;
  const punches = report ?? (data?.key.endsWith(`/${month}`) ? data.report : undefined);

  function selectDate(value: string) {
    setSelection(value);
    setSelectedMonth(value.slice(0, 7) + '-01');
  }

  return (
    <>
      <div className="attendance-controls">
        <h3>Daily attendance</h3>
        <label>Date <input type="date" className="text-input" value={date} max={today}
          onChange={event => { if (event.target.value && event.target.value <= today) selectDate(event.target.value); }} /></label>
      </div>
      {!report ? <p role="status">Loading selected date…</p> : (
        <>
          {daily.length ? (
            <div className="attendance-table-wrap">
              <table className="attendance-table">
                <thead><tr><th>Account</th><th>Time in</th><th>Time out</th><th>Status</th></tr></thead>
                <tbody>{daily.map(member => (
                  <tr key={member.id}><td>{member.name}</td><td>{formatTime(member.time_in)}</td>
                    <td>{formatTime(member.time_out)}</td><td>{member.time_out ? 'Timed Out' : date < today ? 'Missing Time Out' : 'Timed In'}</td></tr>
                ))}</tbody>
              </table>
            </div>
          ) : <p>No time-ins on this date.</p>}
          <section>
            <h4>Absent ({absent.length})</h4>
            {absent.length > 0 ? <ul className="attendance-account-list">{absent.map(member => <li key={member.id}>{member.name}</li>)}</ul>
              : <p>No absences recorded.</p>}
          </section>
          {unconfirmed.length > 0 && (
            <section>
              <h4>Awaiting first board visit ({unconfirmed.length})</h4>
              <ul className="attendance-account-list">{unconfirmed.map(member => <li key={member.id}>{member.name}</li>)}</ul>
            </section>
          )}
        </>
      )}
      {calendar && <AttendanceCalendar month={month} date={date} today={today} roster={calendar.roster}
        punches={punches?.month ?? []} loading={!punches} onMonth={setSelectedMonth} onDate={selectDate} />}
      <section>
        <h3>Today's timed-in accounts</h3>
        {calendar?.presence.length ? (
          <ul className="attendance-account-list">
            {calendar.presence.map(member => <li key={member.id}>
              <span>{member.name} · {formatTime(member.time_in)}</span>
              <span className={`attendance-presence ${member.online ? 'online' : ''}`}>{member.online ? 'Online' : 'Offline'}</span>
            </li>)}
          </ul>
        ) : <p>No time-ins today.</p>}
      </section>
    </>
  );
}


function PersonalAttendanceHistory({ today }: { today: string }) {
  const [date, setDate] = useState('');
  const [result, setResult] = useState<{ date: string; entry: Entry | null; error: boolean }>();

  useEffect(() => {
    if (!date || date === today) return;
    const controller = new AbortController();
    void supabase.from('daily_attendance').select('time_in,time_out').eq('attendance_date', date)
      .abortSignal(controller.signal).maybeSingle().then(({ data, error }) => {
        if (!controller.signal.aborted) setResult({ date, entry: data, error: !!error });
      });
    return () => controller.abort();
  }, [date, today]);

  return (
    <section>
      <h3>My attendance history</h3>
      <label className="field-label" htmlFor="attendance-history-date">Past date</label>
      <input id="attendance-history-date" type="date" className="text-input" value={date} max={today}
        onChange={event => { setResult(undefined); setDate(event.target.value); }} />
      {date && (
        <p role={result?.error ? 'alert' : 'status'}>
          {date === today ? 'Today’s record is shown above.' : result?.date !== date ? 'Loading…'
            : result.error ? 'Could not load this record.' : result.entry
            ? `Time in ${formatTime(result.entry.time_in)} · Time out ${formatTime(result.entry.time_out)}`
            : 'No attendance record for this date.'}
        </p>
      )}
    </section>
  );
}

export default function AttendanceModal({ boards, activeBoardId, userId, email, open, onClose }: Props) {
  const configured = isSupabaseConfigured();
  const showToast = useToastStore(state => state.showToast);
  const [selection, setSelection] = useState<string>();
  const [today, setToday] = useState<Today | null>(null);
  const [update, invalidate] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const [punchError, setPunchError] = useState('');
  const [saving, setSaving] = useState(false);
  const channel = useRef<BroadcastChannel | undefined>(undefined);
  const board = boards.find(item => item.id === (selection ?? activeBoardId)) ?? boards[0];
  const isOwner = board?.createdBy?.trim().toLowerCase() === email.trim().toLowerCase();
  const scheduled = activeBoardId ? promptFor(today) : null;
  const watching = configured && !!(activeBoardId || open);

  useEffect(() => {
    if (!configured || !('BroadcastChannel' in window)) return;
    const connection = new BroadcastChannel(`worklane-attendance-${userId}`);
    channel.current = connection;
    connection.onmessage = () => invalidate(value => value + 1);
    return () => { connection.close(); channel.current = undefined; };
  }, [configured, userId]);

  useEffect(() => {
    if (!watching) return;
    const controller = new AbortController();
    let timer: number | undefined;
    let loading = false;
    const load = async () => {
      if (loading) return;
      window.clearTimeout(timer);
      loading = true;
      try {
        const { data, error } = await supabase.rpc('attendance_today').abortSignal(controller.signal);
        if (controller.signal.aborted) return;
        if (error) throw error;
        setToday(data);
        setLoadFailed(false);
      } catch {
        if (!controller.signal.aborted) setLoadFailed(true);
      } finally {
        loading = false;
        if (!controller.signal.aborted) {
          // Refresh at the cutoff even when it falls between regular polls.
          timer = window.setTimeout(load, Math.min(5000, 60_000 - Date.now() % 60_000));
        }
      }
    };
    void load();
    window.addEventListener('focus', load);
    const syncVisible = () => { if (document.visibilityState === 'visible') void load(); };
    document.addEventListener('visibilitychange', syncVisible);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      window.removeEventListener('focus', load);
      document.removeEventListener('visibilitychange', syncVisible);
    };
  }, [update, watching]);

  useEffect(() => {
    if (!configured || !activeBoardId) return;
    const tabId = crypto.randomUUID();
    const heartbeat = (online: boolean) => supabase.rpc('attendance_heartbeat', {
      p_board_id: activeBoardId, p_tab_id: tabId, p_online: online,
    }).then(() => {});
    const sync = () => { void heartbeat(true); };
    const disconnect = () => { void heartbeat(false); };
    sync();
    const timer = window.setInterval(sync, 20_000);
    window.addEventListener('focus', sync);
    window.addEventListener('pagehide', disconnect);
    window.addEventListener('pageshow', sync);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', sync);
      window.removeEventListener('pagehide', disconnect);
      window.removeEventListener('pageshow', sync);
      disconnect();
    };
  }, [activeBoardId, configured]);

  async function punch(action: Punch, boardId: string) {
    if (!today || saving) return;
    setSaving(true);
    setPunchError('');
    try {
      const { data, error } = await supabase.rpc('attendance_punch', {
        p_action: action, p_board_id: boardId, p_date: today.today,
      });
      if (error) throw error;
      setToday(data);
      showToast(action === 'in' ? 'Time in recorded.' : 'Time out recorded.', 'success');
      channel.current?.postMessage('refresh');
    } catch {
      setPunchError('Could not confirm your attendance. Please try again.');
    } finally {
      invalidate(value => value + 1);
      setSaving(false);
    }
  }

  if (scheduled && activeBoardId && today) {
    const label = scheduled === 'in' ? 'Time in' : 'Time out';
    return <AttendanceDialog key={`prompt-${today.today}-${scheduled}`} title={label}>
      <p>{dateFormat.format(new Date(today.server_now))} · {formatTime(today.server_now)} Manila time</p>
      {punchError && <p role="alert">{punchError}</p>}
      <button className="btn btn-primary" disabled={saving} onClick={() => punch(scheduled, activeBoardId)}>
        {saving ? 'Saving…' : punchError ? `Retry ${label.toLowerCase()}` : label}
      </button>
    </AttendanceDialog>;
  }

  if (!open) return null;
  return (
    <AttendanceDialog title="Attendance" onClose={() => { setSelection(undefined); onClose(); }}>
      {!configured ? <p>Attendance requires a connected Supabase workspace.</p> : !board ? (
        <p>Create or join a board to use attendance.</p>
      ) : (
        <>
          <label className="field-label" htmlFor="attendance-board">Board or roadmap</label>
          <select id="attendance-board" className="text-input" value={board.id} disabled={saving}
            onChange={event => setSelection(event.target.value)}>
            {boards.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
          <section>
            <h3>My attendance today</h3>
            <div className="attendance-controls">
              {loadFailed ? <p role="alert">Could not load your attendance.</p> : today ? (
                <p>Time in {formatTime(today.entry?.time_in ?? null)} · Time out {formatTime(today.entry?.time_out ?? null)} · Manila time</p>
              ) : <p role="status">Loading attendance…</p>}
              {today && !today.entry?.time_out && !loadFailed && (
                <button className="btn btn-primary" disabled={saving} onClick={() => punch(today.entry ? 'out' : 'in', board.id)}>
                  {saving ? 'Saving…' : today.entry ? 'Time out' : 'Time in'}
                </button>
              )}
            </div>
            {today?.missed_time_out && <p>There is a past attendance record with a missing time-out.</p>}
            {punchError && <p role="alert">{punchError}</p>}
          </section>
          {today && (isOwner
            ? <OwnerAttendance key={board.id} boardId={board.id} today={today.today} update={update} />
            : <PersonalAttendanceHistory today={today.today} />)}
        </>
      )}
    </AttendanceDialog>
  );
}
