import { useEffect, useState, type FormEvent } from 'react';
import { supabase } from '../lib/supabase';
import type { Board } from '../types';

type Request = {
  id: string;
  board_id: string;
  account_id: string;
  attendance_date: string;
  time_in: string;
  time_out: string;
  note: string;
  status: 'draft' | 'pending' | 'returned' | 'approved';
  review_note: string | null;
  profile?: { name: string | null; email: string };
};
type Fields = { date: string; timeIn: string; timeOut: string; note: string };
const emptyFields: Fields = { date: '', timeIn: '', timeOut: '', note: '' };
const lastPastDate = '2026-12-10';
const columns = 'id,board_id,account_id,attendance_date,time_in,time_out,note,status,review_note';
const statusLabel = { draft: 'Draft', pending: 'Awaiting approval', returned: 'Returned', approved: 'Approved' };

function messageFrom(error: unknown) {
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
    return error.message;
  }
  return 'Could not update past attendance. Try again.';
}

function useRequests(key: string, accountId?: string, month?: string) {
  const [version, refresh] = useState(0);
  const [result, setResult] = useState<{ key: string; requests: Request[]; failed: boolean }>();
  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();

    async function load() {
      const requests: Request[] = [];
      const pageSize = 250;
      try {
        const nextMonth = month ? new Date(`${month}-01T00:00:00Z`) : null;
        if (nextMonth) nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
        for (let offset = 0; ; offset += pageSize) {
          const tab = supabase.from('attendance_backfill_requests');
          const query = accountId && month && nextMonth
            ? tab.select(columns).eq('account_id', accountId).gte('attendance_date', `${month}-01`)
              .lt('attendance_date', nextMonth.toISOString().slice(0, 10))
            : tab.select(columns + ',profile:profiles!attendance_backfill_requests_account_id_fkey(name,email)')
              .eq('board_id', key).eq('status', 'pending');
          const { data, error } = await query.order('attendance_date').order('id')
            .range(offset, offset + pageSize - 1).abortSignal(controller.signal);
          if (controller.signal.aborted) return;
          if (error) throw error;
          requests.push(...(data as unknown as Request[]));
          if (data.length < pageSize) break;
        }
        setResult({ key, requests, failed: false });
      } catch {
        if (!controller.signal.aborted) setResult({ key, requests: [], failed: true });
      }
    }

    void load();
    return () => controller.abort();
  }, [key, accountId, month, version]);
  return { result: result?.key === key ? result : undefined, reload: () => refresh(value => value + 1) };
}

export function PastAttendanceEntry({ boards, accountId }: { boards: Board[]; accountId: string }) {
  const [open, setOpen] = useState(false);
  const [boardId, setBoardId] = useState('');
  const board = boards.find(item => item.id === boardId) ?? boards[0];
  const [month, setMonth] = useState(lastPastDate.slice(0, 7));
  const [fields, setFields] = useState(emptyFields);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ error: boolean; text: string }>();
  const validMonth = /^\d{4}-(0[1-9]|1[0-2])$/.test(month) && month <= lastPastDate.slice(0, 7);
  const { result, reload } = useRequests(open && validMonth ? `mine/${month}` : '', accountId, month);
  const drafts = result?.requests.filter(request => request.status === 'draft' && request.board_id === board?.id) ?? [];

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!board || busy) return;
    setBusy(true);
    try {
      const { error } = await supabase.rpc('attendance_backfill_save', {
        p_board_id: board.id, p_date: fields.date, p_in: fields.timeIn, p_out: fields.timeOut, p_note: fields.note,
      });
      if (error) throw error;
      setMonth(fields.date.slice(0, 7));
      setFields(emptyFields);
      setFeedback({ error: false, text: 'Draft saved. Submit the month when you’re ready.' });
      reload();
    } catch (error) {
      setFeedback({ error: true, text: messageFrom(error) });
    } finally {
      setBusy(false);
    }
  }

  async function submitMonth() {
    if (!board || !drafts.length || busy) return;
    setBusy(true);
    try {
      const { data, error } = await supabase.rpc('attendance_backfill_submit', {
        p_board_id: board.id, p_month: `${month}-01`,
      });
      if (error) throw error;
      setFeedback({ error: false, text: data ? `Submitted ${data} entries for approval.` : 'No drafts left to submit.' });
      reload();
    } catch (error) {
      setFeedback({ error: true, text: messageFrom(error) });
    } finally {
      setBusy(false);
    }
  }

  async function discard(id: string) {
    if (busy) return;
    setBusy(true);
    try {
      const { error } = await supabase.rpc('attendance_backfill_discard', { p_id: id });
      if (error) throw error;
      reload();
    } catch (error) {
      setFeedback({ error: true, text: messageFrom(error) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="attendance-dtr" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>Enter past hours</summary>
      {open && (
        <>
          <p>Enter hours before December 11, 2026, in Manila time. Approved entries appear in your DTR.</p>
          {board ? (
            <form onSubmit={save} className="attendance-backfill-form">
              <label>Reviewing board
                <select className="text-input" value={board.id} disabled={busy} onChange={event => setBoardId(event.target.value)}>
                  {boards.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select>
              </label>
              <div className="attendance-dtr-controls">
                <label>Date<input className="text-input" type="date" max={lastPastDate} required disabled={busy}
                  value={fields.date} onChange={event => setFields({ ...fields, date: event.target.value })} /></label>
                <label>Time in<input className="text-input" type="time" required disabled={busy}
                  value={fields.timeIn} onChange={event => setFields({ ...fields, timeIn: event.target.value })} /></label>
                <label>Time out<input className="text-input" type="time" required disabled={busy}
                  value={fields.timeOut} onChange={event => setFields({ ...fields, timeOut: event.target.value })} /></label>
              </div>
              <label>Note<textarea className="text-input" required maxLength={500} disabled={busy} value={fields.note}
                placeholder="Where did you work or what did you do that day?"
                onChange={event => setFields({ ...fields, note: event.target.value })} /></label>
              <button className="btn btn-secondary" disabled={busy} type="submit">Save draft</button>
            </form>
          ) : <p>Join a board owned by someone else to submit past hours for review.</p>}
          <div className="attendance-dtr-controls">
            <label>Submission month<input className="text-input" type="month" placeholder="YYYY-MM"
              value={month} max={lastPastDate.slice(0, 7)} disabled={busy} onChange={event => setMonth(event.target.value)} /></label>
            {board && <button className="btn btn-primary" type="button" disabled={busy || !drafts.length}
              onClick={submitMonth}>Submit {drafts.length ? `${drafts.length} ` : ''}{drafts.length === 1 ? 'draft' : 'drafts'} for {board.name}</button>}
          </div>
          {feedback && <p role={feedback.error ? 'alert' : 'status'}>{feedback.text}</p>}
          {result?.failed ? <button className="btn btn-secondary" onClick={reload}>Retry loading entries</button>
            : result?.requests.map(request => (
              <div key={request.id} className="attendance-backfill-row">
                <strong>{request.attendance_date} · {request.time_in.slice(0, 5)}–{request.time_out.slice(0, 5)}</strong>
                <p>{statusLabel[request.status]} · {boards.find(item => item.id === request.board_id)?.name ?? 'Previous board'}</p>
                {request.review_note && <p>Reviewer feedback: {request.review_note}</p>}
                {(request.status === 'draft' || request.status === 'returned') && (
                  <div className="attendance-actions">
                    <button className="btn btn-secondary" type="button" disabled={busy} onClick={() => {
                      setBoardId(request.board_id);
                      setFields({ date: request.attendance_date, timeIn: request.time_in.slice(0, 5),
                        timeOut: request.time_out.slice(0, 5), note: request.note });
                      setFeedback({ error: false, text: 'Entry loaded into the form above.' });
                    }}>Edit</button>
                    <button className="btn btn-secondary" type="button" disabled={busy}
                      onClick={() => discard(request.id)}>Discard</button>
                  </div>
                )}
              </div>
            ))}
        </>
      )}
    </details>
  );
}

export function PastAttendanceReview({ boardId, onApproved }: { boardId: string; onApproved: () => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [returnId, setReturnId] = useState<string>();
  const [reason, setReason] = useState('');
  const [feedback, setFeedback] = useState<{ error: boolean; text: string }>();
  const { result, reload } = useRequests(open ? boardId : '');
  const groups = new Map<string, Request[]>();
  for (const request of result?.requests ?? []) {
    const key = `${request.account_id}/${request.attendance_date.slice(0, 7)}`;
    const group = groups.get(key) ?? [];
    group.push(request);
    groups.set(key, group);
  }

  async function review(ids: string[], approve: boolean) {
    if (busy) return;
    setBusy(true);
    try {
      const { data, error } = await supabase.rpc('attendance_backfill_review', {
        p_board_id: boardId, p_ids: ids, p_approve: approve, p_note: approve ? null : reason,
      });
      if (error) throw error;
      setFeedback({ error: false, text: approve ? `Approved ${data} entries.` : 'Entry returned to the member.' });
      if (approve) onApproved();
      setReturnId(undefined);
      setReason('');
      reload();
    } catch (error) {
      setFeedback({ error: true, text: messageFrom(error) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="attendance-dtr" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>Review past hours</summary>
      {open && (
        <>
          <div className="attendance-controls">
            <p>Check the dates, times, and notes before approving a month.</p>
            <button className="btn btn-secondary" type="button" disabled={busy} onClick={reload}>Refresh</button>
          </div>
          {feedback && <p role={feedback.error ? 'alert' : 'status'}>{feedback.text}</p>}
          {result?.failed ? <p role="alert">Could not load the review queue.</p>
            : !result ? <p role="status">Loading submissions…</p>
            : !groups.size ? <p>No submissions awaiting approval.</p>
            : Array.from(groups, ([key, requests]) => (
              <section className="attendance-backfill-row" key={key}>
                <div className="attendance-controls">
                  <h4>{requests[0].profile?.name || requests[0].profile?.email || 'Board member'} · {key.split('/')[1]}</h4>
                  <button className="btn btn-primary" type="button" disabled={busy || !!returnId}
                    onClick={() => review(requests.map(request => request.id), true)}>Approve {requests.length} entries</button>
                </div>
                <ul className="attendance-backfill-list">
                  {requests.map(request => (
                    <li key={request.id}>
                      <strong>{request.attendance_date} · {request.time_in.slice(0, 5)}–{request.time_out.slice(0, 5)}</strong>
                      <p>{request.note}</p>
                      {returnId === request.id ? (
                        <form onSubmit={event => { event.preventDefault(); void review([request.id], false); }}>
                          <label>What needs changing?<textarea className="text-input" required maxLength={500} value={reason}
                            disabled={busy} onChange={event => setReason(event.target.value)} /></label>
                          <div className="attendance-actions">
                            <button className="btn btn-secondary" type="button" disabled={busy} onClick={() => setReturnId(undefined)}>Cancel</button>
                            <button className="btn btn-primary" type="submit" disabled={busy || !reason.trim()}>Send back</button>
                          </div>
                        </form>
                      ) : <button className="btn btn-secondary" type="button" disabled={busy || !!returnId}
                        onClick={() => { setReason(''); setReturnId(request.id); }}>Send back</button>}
                    </li>
                  ))}
                </ul>
              </section>
            ))}
        </>
      )}
    </details>
  );
}
