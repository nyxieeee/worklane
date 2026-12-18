import OjtReport from './OjtReport';
import { exportAttendance } from '../reports/attendanceExport';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Calendar, ClipboardCheck, ChevronLeft, ChevronRight, Clock, LogIn, LogOut, Users, X } from 'lucide-react';
import { isSupabaseConfigured, supabase } from '../lib/supabase';
import { useToastStore } from '../store/useToastStore';
import AttendanceDtrDownload from './AttendanceDtrDownload';
import { PastAttendanceEntry, PastAttendanceReview } from './PastAttendance';
import type { Board } from '../types';

type Punch = 'in' | 'out';

interface Entry {
  board_id?: string;
  status?: 'active' | 'pending' | 'returned';
  has_report?: boolean;
  review_note?: string;
  source?: 'clock' | 'manual';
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
  daily: { id: string; name: string; sharing: boolean; time_in: string | null; time_out: string | null; source?: 'clock' | 'manual'; status?: string }[];
  presence: { id: string; name: string; time_in: string; online: boolean }[];
  month: { account_id: string; attendance_date: string }[];
}

interface Props {
  boards: Board[];
  activeBoardId?: string;
  userId: string;
  name: string;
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

function formatDuration(start: string | null, end: string | null) {
  if (!start || !end) return '—';
  const seconds = Math.max(0, Math.floor((Date.parse(end) - Date.parse(start)) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${seconds % 60 ? ` ${seconds % 60}s` : ''}`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function AttendanceTimes({ entry, now }: { entry: Entry | null; now?: string }) {
  return (
    <dl className="attendance-times">
      <div><dt>Time in</dt><dd>{formatTime(entry?.time_in ?? null)}</dd></div>
      <div><dt>Time out</dt><dd>{formatTime(entry?.time_out ?? null)}</dd></div>
      <div><dt>{entry?.time_out || !entry ? 'Recorded time' : 'Elapsed time'}</dt>
        <dd>{formatDuration(entry?.time_in ?? null, entry?.time_out ?? now ?? null)}</dd></div>
    </dl>
  );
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

function AttendanceDialog({ title, onClose, toolbar, view, children }: {
  title: string;
  onClose?: () => void;
  toolbar?: ReactNode;
  view?: string;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    if (body.current) body.current.scrollTop = 0;
  }, [view]);

  return (
    <dialog ref={dialog} className={`attendance-modal ${onClose ? '' : 'attendance-reminder'}`} aria-label={title}
      onCancel={event => { event.preventDefault(); onClose?.(); }}>
      <header className="attendance-header">
        <span className="attendance-emblem"><Clock size={21} aria-hidden="true" /></span>
        <h2>{title}</h2>
        {onClose && <button className="attendance-icon" onClick={onClose} aria-label="Close attendance"><X size={18} /></button>}
      </header>
      {toolbar}
      <div ref={body} className="attendance-body">{children}</div>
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
  const punchesByDate = new Map<string, Set<string>>();
  for (const punch of punches) {
    if (!activeFilter || activeFilter === punch.account_id) {
      const accounts = punchesByDate.get(punch.attendance_date) ?? new Set<string>();
      accounts.add(punch.account_id);
      punchesByDate.set(punch.attendance_date, accounts);
    }
  }

  return (
    <section className="attendance-calendar-panel" aria-label="Attendance calendar">
      <div className="attendance-calendar-head">
        <div className="attendance-month">
          <button className="attendance-icon" onClick={() => changeMonth(-1)} aria-label="Previous month"><ChevronLeft size={17} /></button>
          <h3>{monthFormat.format(first)}</h3>
          <button className="attendance-icon" onClick={() => changeMonth(1)} disabled={month >= today.slice(0, 7) + '-01'}
            aria-label="Next month"><ChevronRight size={17} /></button>
        </div>
        <select aria-label="Filter calendar by account" className="text-input" value={activeFilter} onChange={event => setFilter(event.target.value)}>
          <option value="">All accounts</option>
          {roster.map(member => <option key={member.id} value={member.id}>{member.name}</option>)}
        </select>
      </div>
      <div className="attendance-calendar">
        {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(day => <span key={day}>{day}</span>)}
        {Array.from({ length: first.getUTCDay() }, (_, index) => <span key={`blank-${index}`} />)}
        {Array.from({ length: dayCount }, (_, index) => {
          const day = index + 1;
          const value = month.slice(0, 8) + String(day).padStart(2, '0');
          const accounts = punchesByDate.get(value);
          const total = roster.filter(member => member.sharing && (!activeFilter || member.id === activeFilter)
            && (member.joined_on <= value || accounts?.has(member.id))).length;
          const count = accounts?.size ?? 0;
          const showCount = !loading && value <= today && total > 0;
          const level = !showCount ? '' : count === 0 ? 'none' : count === total ? 'full' : 'partial';
          return (
            <button key={value} className={`attendance-day ${level}${value === today ? ' attendance-today' : ''}`} onClick={() => onDate(value)}
              disabled={value > today} aria-pressed={date === value}
              aria-label={`${dateFormat.format(objectDate(value))}${showCount ? `, ${count} of ${total} timed in` : ''}`}>
              <span>{day}</span>
              {showCount && <small><i aria-hidden="true" />{count}/{total}</small>}
            </button>
          );
        })}
      </div>
      <p className="attendance-legend"><span className="full">Full</span><span className="partial">Partial</span><span className="none">No time-ins</span></p>
    </section>
  );
}

function TeamAttendance({ board, account, today, update, panel, onShowTeam }: {
  board: Pick<Board, 'id' | 'name'>; account: { id: string; name: string }; today: string; update: number;
  panel: 'team' | 'calendar'; onShowTeam: () => void;
}) {
  const boardId = board.id;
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

  const days = new Map<string, number>();
  for (const row of punches?.month ?? []) days.set(row.account_id, (days.get(row.account_id) ?? 0) + 1);
  if (panel === 'calendar') return calendar && (
    <>
    <div className="attendance-controls"><h3>Monthly attendance</h3>
      <button className="btn btn-secondary" disabled={!punches} onClick={() => {
        const names = new Map(calendar.roster.map(p => [p.id, p.name]));
        exportAttendance(board.name + ' ' + month.slice(0, 7), [['Member', 'Date timed in'],
          ...(punches?.month ?? []).map(r => [names.get(r.account_id) ?? '', r.attendance_date])]);
      }}>Export calendar CSV</button></div>
    <AttendanceCalendar month={month} date={date} today={today} roster={calendar.roster}
      punches={punches?.month ?? []} loading={!punches} onMonth={setSelectedMonth}
      onDate={value => { selectDate(value); onShowTeam(); }} />
    </>
  );

  return (
    <>
      <div className="attendance-controls">
        <h3>{date === today ? 'Team attendance today' : 'Team attendance'}</h3>
        <button className="btn btn-secondary" disabled={!report} onClick={() => exportAttendance(board.name + ' ' + date, [
          ['Member','Date','Time in (Manila)','Time out (Manila)','Recorded time','Approved days this month','Status'],
          ...(report?.daily ?? []).map(m => [m.name,date,formatTime(m.time_in),formatTime(m.time_out),formatDuration(m.time_in,m.time_out),
            days.get(m.id) ?? 0, m.status === 'pending' ? 'Pending review' : m.status === 'returned' ? 'Returned' : !m.sharing ? 'Not sharing' : m.time_out ? 'Completed' : m.time_in ? 'Open' : 'No time in']),
        ])}>Export day CSV</button>
        <label>Date <input type="date" className="text-input" value={date} max={today}
          onChange={event => { if (event.target.value && event.target.value <= today) selectDate(event.target.value); }} /></label>
      </div>
      {!report ? <p role="status">Loading selected date…</p> : (
        <>
          <div className="attendance-summary">
            <div><strong>{daily.filter(member => !member.time_out).length}</strong><span>{date === today ? 'Timed in' : 'Missing time out'}</span></div>
            <div><strong>{daily.filter(member => member.time_out).length}</strong><span>Timed out</span></div>
            <div><strong>{absent.length}</strong><span>{date === today ? 'Yet to time in' : 'Absent'}</span></div>
          </div>
          {daily.length ? (
            <div className="attendance-table-wrap">
              <table className="attendance-table">
                <thead><tr><th>Member</th><th>Time in</th><th>Time out</th><th>Recorded time</th><th>Approved days this month</th><th>Status</th></tr></thead>
                <tbody>{daily.map(member => (
                  <tr key={member.id}><td>{member.name}</td><td>{formatTime(member.time_in)}</td>
                    <td>{formatTime(member.time_out)}</td><td>{formatDuration(member.time_in, member.time_out)}</td>
                    <td>{days.get(member.id) ?? 0}</td><td><span className={`attendance-badge ${member.time_out ? 'is-complete' : date < today ? 'is-missing' : 'is-active'}`}>
                      {member.status === 'pending' ? 'Pending review' : member.status === 'returned' ? 'Returned' : member.source === 'manual' ? 'Manual, approved' : member.time_out ? 'Timed out' : date < today ? 'Missing time out' : 'Timed in'}
                    </span></td></tr>
                ))}</tbody>
              </table>
            </div>
          ) : <p>No time-ins on this date.</p>}
          {absent.length > 0 && (
            <details>
              <summary>{date === today ? 'Yet to time in' : 'Absent'} ({absent.length})</summary>
              <ul className="attendance-account-list">{absent.map(member => <li key={member.id}>{member.name}</li>)}</ul>
            </details>
          )}
          {unconfirmed.length > 0 && (
            <details>
              <summary>Awaiting first board visit ({unconfirmed.length})</summary>
              <ul className="attendance-account-list">{unconfirmed.map(member => <li key={member.id}>{member.name}</li>)}</ul>
            </details>
          )}
        </>
      )}
      {calendar && <AttendanceDtrDownload today={today} account={account}
        board={{ id: board.id, name: board.name, members: calendar.roster }} />}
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
  const [result, setResult] = useState<{
    key: string; entries: (Entry & { attendance_date: string })[]; error: boolean;
  }>();
  const key = `${today}/${date}`;
  const current = result?.key === key ? result : undefined;

  useEffect(() => {
    if (date === today) return;
    const controller = new AbortController();
    const history = supabase.from('daily_attendance').select('attendance_date,time_in,time_out,source');
    const request = date ? history.eq('attendance_date', date)
      : history.lt('attendance_date', today).order('attendance_date', { ascending: false }).limit(7);
    void request.abortSignal(controller.signal).then(({ data, error }) => {
      if (!controller.signal.aborted) setResult({ key, entries: data ?? [], error: !!error });
    });
    return () => controller.abort();
  }, [date, key, today]);

  return (
    <section>
      <div className="attendance-controls">
        <h3>{date ? 'Attendance history' : 'Recent records'}</h3>
        <button className="btn btn-secondary" disabled={date === today || !current?.entries.length} onClick={() =>
          exportAttendance('My attendance ' + (date || today), [['Date','Time in (Manila)','Time out (Manila)','Recorded time'],
            ...(current?.entries ?? []).map(r => [r.attendance_date,formatTime(r.time_in),formatTime(r.time_out),formatDuration(r.time_in,r.time_out)])])}>Export CSV</button>
        <label>Find a date <input type="date" className="text-input" value={date} max={today}
          onChange={event => setDate(event.target.value)} /></label>
        {date && <button className="btn btn-secondary" onClick={() => setDate('')}>Show recent</button>}
      </div>
      {date === today ? <p>Today’s record is shown above.</p>
        : !current ? <p role="status">Loading records…</p>
        : current.error ? <p role="alert">Could not load your attendance history.</p>
        : !current.entries.length ? <p>{date ? 'No attendance record for this date.' : 'No past attendance records yet.'}</p>
        : (
          <div className="attendance-table-wrap">
            <table className="attendance-table">
              <thead><tr><th>Date</th><th>Time in</th><th>Time out</th><th>Recorded time</th></tr></thead>
              <tbody>{current.entries.map(entry => (
                <tr key={entry.attendance_date}>
                  <td>{dateFormat.format(objectDate(entry.attendance_date))}{entry.source === 'manual' && <small> · Manual, approved</small>}</td>
                  <td>{formatTime(entry.time_in)}</td>
                  <td>{formatTime(entry.time_out)}</td>
                  <td>{formatDuration(entry.time_in, entry.time_out)}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
    </section>
  );
}

export default function AttendanceModal({ boards, activeBoardId, userId, name, email, open, onClose }: Props) {
  const configured = isSupabaseConfigured();
  const showToast = useToastStore(state => state.showToast);
  const [selection, setSelection] = useState<string>();
  const [panel, setPanel] = useState<'mine' | 'team' | 'calendar' | 'approval' | 'ojt' | 'work'>('mine');
  const [confirmOut, setConfirmOut] = useState<{ date: string; boardId: string }>();
  const [remindAt, setRemindAt] = useState(0);
  const [today, setToday] = useState<Today | null>(null);
  const [update, invalidate] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const [punchError, setPunchError] = useState('');
  const [saving, setSaving] = useState(false);
  const channel = useRef<BroadcastChannel | undefined>(undefined);
  const personalBoard = boards.find(item => item.id === activeBoardId) ?? boards[0];
  const identity = email.trim().toLowerCase();
  const owns = (item: Board) => !!identity && item.createdBy?.trim().toLowerCase() === identity;
  const [managed, setManaged] = useState<Pick<Board, 'id' | 'name'>[]>();
  const [workId, chooseWork] = useState<string>();
  useEffect(() => {
    if (!configured || !open) { setManaged(undefined); return; }
    const controller = new AbortController();
    void supabase.rpc('attendance_managed_boards').abortSignal(controller.signal).then(({ data, error }) => {
      if (!controller.signal.aborted && !error) setManaged(data);
    });
    return () => controller.abort();
  }, [configured, open, userId]);
  const teamBoards = managed ?? boards.filter(item => owns(item) || (identity && item.members?.some(
    member => member.role === 'admin' && member.email?.trim().toLowerCase() === identity
  )));
  const teamBoard = teamBoards.find(item => item.id === (selection ?? activeBoardId)) ?? teamBoards[0];
  const shownPanel = (teamBoard || panel === 'work') ? panel : 'mine';
  const clockBoard = boards.find(item => item.id === today?.entry?.board_id) ?? personalBoard;
  const workBoard = boards.find(item => item.id === workId) ?? clockBoard;
  const selectedBoard = shownPanel === 'work' ? workBoard : teamBoard;
  const confirming = confirmOut?.date === today?.today && confirmOut?.boardId === personalBoard?.id
    && !!today?.entry && !today.entry.time_out;
  const scheduled = activeBoardId ? promptFor(today) : null;
  const deferred = scheduled === 'out' && today && Date.parse(today.server_now) < remindAt;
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
      setConfirmOut(undefined);
      showToast(action === 'in' ? 'Time in captured. Approval is required for DTR credit.' : 'Shift sent for report review.', 'success');
      channel.current?.postMessage('refresh');
    } catch {
      setPunchError('Could not confirm your attendance. Please try again.');
    } finally {
      invalidate(value => value + 1);
      setSaving(false);
    }
  }

  if (scheduled && !deferred && activeBoardId && today) {
    const label = scheduled === 'in' ? 'Time in' : 'Time out';
    return <AttendanceDialog key={`prompt-${today.today}-${scheduled}`} title={label}>
      <div className="attendance-reminder-time">
        <strong>{formatTime(today.server_now)}</strong>
        <span>{dateFormat.format(new Date(today.server_now))} · Manila time</span>
      </div>
      {scheduled === 'out' && (
        <p>You’ve been timed in for {formatDuration(today.entry?.time_in ?? null, today.server_now)}. Timing out sends your shift for review.</p>
      )}
      {punchError && <p role="alert">{punchError}</p>}
      <div className="attendance-actions">
        {scheduled === 'out' && <button className="btn btn-secondary" disabled={saving}
          onClick={() => setRemindAt(Date.parse(today.server_now) + 15 * 60_000)}>Remind me in 15 min</button>}
        <button className="btn btn-primary" disabled={saving} onClick={() => punch(scheduled, activeBoardId)}>
          {saving ? 'Saving…' : scheduled === 'out' ? 'Confirm time out' : label}
        </button>
      </div>
    </AttendanceDialog>;
  }

  if (!open) return null;
  const toolbar = configured && (
    <div className="attendance-toolbar">
      <nav className="attendance-views" aria-label="Attendance views">
        <button aria-pressed={shownPanel === 'mine'} onClick={() => setPanel('mine')}><Clock size={15} aria-hidden="true" />My records</button>
        {workBoard && <button aria-pressed={shownPanel === 'work'} onClick={() => setPanel('work')}>Accomplishments</button>}
        {teamBoard && <>
          <button aria-pressed={shownPanel === 'team'} onClick={() => setPanel('team')}><Users size={15} aria-hidden="true" />Team attendance</button>
          <button aria-pressed={shownPanel === 'calendar'} onClick={() => setPanel('calendar')}><Calendar size={15} aria-hidden="true" />Calendar</button>
          <button aria-pressed={shownPanel === 'approval'} onClick={() => setPanel('approval')}><ClipboardCheck size={15} aria-hidden="true" />For approval</button>
          <button aria-pressed={shownPanel === 'ojt'} onClick={() => setPanel('ojt')}>OJT reports</button>
        </>}
      </nav>
      {shownPanel !== 'mine' && selectedBoard && (
        <select aria-label="Board or roadmap" className="text-input attendance-board-select" value={selectedBoard.id} onChange={event => {
          if (shownPanel === 'work') chooseWork(event.target.value);
          else setSelection(event.target.value);
          setConfirmOut(undefined);
        }}>
          {(shownPanel === 'work' ? boards : teamBoards).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      )}
    </div>
  );

  return (
    <AttendanceDialog title="Attendance" view={shownPanel} toolbar={toolbar}
      onClose={() => { chooseWork(undefined); setSelection(undefined); setPanel('mine'); setConfirmOut(undefined); onClose(); }}>
      {!configured ? <p>Attendance requires a connected Supabase workspace.</p> : (
        <>
          {shownPanel === 'mine' ? (
            <>
              <section className="attendance-overview" aria-label="My attendance today">
                <div className="attendance-controls">
                  <h3>Today</h3>
                  {today && <p className="attendance-meta">{dateFormat.format(objectDate(today.today))} · Manila time</p>}
                </div>
                {loadFailed ? <p role="alert">Could not load your attendance.</p> : today ? (
                  <>
                    <p className={`attendance-badge ${today.entry?.time_out ? 'is-complete' : today.entry ? 'is-active' : ''}`}>{today.entry?.status === 'pending' ? 'Awaiting report approval' : today.entry?.status === 'returned' ? 'Report returned' : today.entry?.time_out ? 'Approved' : today.entry ? 'Timed in' : personalBoard ? 'Ready to time in' : 'Join a board to time in'}</p>
                    <AttendanceTimes entry={today.entry} now={today.server_now} />
                    {clockBoard && (!today.entry?.time_out || today.entry.status) && (
                      <div className="attendance-controls">
                        <p>Reviewing board · <strong>{clockBoard.name}</strong>. Your DTR updates after an owner or admin approves the report.</p>
                        <button className="btn btn-secondary" onClick={() => { chooseWork(clockBoard.id); setPanel('work'); }}>
                          {today.entry?.has_report ? 'View accomplishments' : 'Add accomplishments'}
                        </button>
                      </div>
                    )}
                    {today.entry?.status === 'returned' && <p>Reviewer feedback: {today.entry.review_note}. Update your report and resubmit in DTR requests below.</p>}
                    {personalBoard && !today.entry?.time_out && !confirming && (
                      <button className="btn btn-primary" disabled={saving} onClick={() => {
                        if (!today.entry) void punch('in', personalBoard.id);
                        else setConfirmOut({ date: today.today, boardId: personalBoard.id });
                      }}>
                        {today.entry ? <LogOut size={15} aria-hidden="true" /> : <LogIn size={15} aria-hidden="true" />}
                        {saving ? 'Saving…' : today.entry ? 'Time out' : 'Time in'}
                      </button>
                    )}
                    {personalBoard && confirming && (
                      <div className="attendance-confirm" role="group" aria-label="Confirm time out">
                        <h4>Time out now?</h4>
                        <p>You’ve been timed in for {formatDuration(today.entry?.time_in ?? null, today.server_now)}. Timing out sends your shift for review. You can time in again tomorrow.</p>
                        <div className="attendance-actions">
                          <button className="btn btn-secondary" autoFocus disabled={saving} onClick={() => setConfirmOut(undefined)}>Stay timed in</button>
                          <button className="btn btn-primary" disabled={saving} onClick={() => punch('out', personalBoard.id)}>
                            {saving ? 'Saving…' : 'Confirm time out'}
                          </button>
                        </div>
                      </div>
                    )}
                  </>
                ) : <p role="status">Loading attendance…</p>}
                {punchError && <p role="alert">{punchError}</p>}
                {today?.missed_time_out && <p className="attendance-meta">A past attendance record is missing a time-out.</p>}
              </section>
              {today && <>
                <AttendanceDtrDownload today={today.today} account={{ id: userId, name: name || email }} />
                <PastAttendanceEntry email={email} clockStatus={today.entry?.status} today={today.today} activeBoardId={clockBoard?.id} accountId={userId} boards={boards} />
                <PersonalAttendanceHistory today={today.today} />
              </>}
            </>
          ) : shownPanel === 'work' || shownPanel === 'ojt' ? (
            selectedBoard && today ? <OjtReport key={shownPanel + selectedBoard.id} board={selectedBoard} today={today.today}
              team={shownPanel === 'ojt'} name={name || email} /> : <p>{loadFailed ? 'Could not load attendance.' : 'Loading…'}</p>
          ) : shownPanel === 'approval' ? teamBoard && (
            <PastAttendanceReview key={teamBoard.id} boardId={teamBoard.id} reviewerId={userId} />
          ) : teamBoard && (
            <>
              {today && <TeamAttendance key={teamBoard.id} board={teamBoard} account={{ id: userId, name: name || email }} today={today.today} update={update}
                panel={shownPanel} onShowTeam={() => setPanel('team')} />}
            </>
          )}
        </>
      )}
    </AttendanceDialog>
  );
}
