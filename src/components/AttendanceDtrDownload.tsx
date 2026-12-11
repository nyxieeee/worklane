import { useState } from 'react';
import { Download } from 'lucide-react';
import { supabase } from '../lib/supabase';
import type { DtrRecord } from '../reports/attendanceDtrPdf';

interface Props {
  today: string;
  account: { id: string; name: string };
  board?: { id: string; name: string; members: { id: string; name: string; sharing: boolean }[] };
}

export default function AttendanceDtrDownload({ today, account, board }: Props) {
  const currentMonth = today.slice(0, 7);
  const [chosenMonth, chooseMonth] = useState<string>();
  const [memberId, chooseMember] = useState('');
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean }>();
  const month = chosenMonth ?? currentMonth;
  const eligibleMembers = board?.members.filter(member => member.sharing) ?? [];
  const member = eligibleMembers.find(candidate => candidate.id === memberId);
  const validMonth = /^\d{4}-(0[1-9]|1[0-2])$/.test(month) && month <= currentMonth;

  async function download() {
    if (saving || !validMonth || (board && !member)) return;
    setSaving(true);
    setMessage(undefined);
    try {
      let name = account.name;
      let records: DtrRecord[];
      const start = `${month}-01`;
      const nextMonth = new Date(`${start}T00:00:00Z`);
      nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);

      if (board && member) {
        const { data, error } = await supabase.rpc('attendance_member_dtr', {
          p_board_id: board.id, p_account_id: member.id, p_month: start,
        });
        if (error) throw error;
        name = data.name;
        records = data.records;
      } else {
        const { data, error } = await supabase.from('daily_attendance')
          .select('attendance_date,time_in,time_out,source')
          .eq('account_id', account.id)
          .gte('attendance_date', start)
          .lt('attendance_date', nextMonth.toISOString().slice(0, 10))
          .order('attendance_date');
        if (error) throw error;
        records = data;
      }

      if (!records.length) {
        setMessage({ text: 'No attendance records for this month.', error: false });
        return;
      }
      const { downloadAttendanceDtr } = await import('../reports/attendanceDtrPdf');
      downloadAttendanceDtr(name, month, records, board?.name);
    } catch {
      setMessage({ text: 'Could not download the DTR. Please try again.', error: true });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="attendance-dtr" aria-label={board ? 'Download a member DTR' : 'Download my DTR'}>
      <h3>{board ? 'Download a member DTR' : 'Download my DTR'}</h3>
      <div className="attendance-dtr-controls">
        {board && <label>Member
          <select className="text-input" value={member?.id ?? ''} disabled={saving || !eligibleMembers.length}
            onChange={event => { chooseMember(event.target.value); setMessage(undefined); }}>
            <option value="">Select a member</option>
            {eligibleMembers.map(candidate => <option key={candidate.id} value={candidate.id}>{candidate.name}</option>)}
          </select>
        </label>}
        <label>Month
          <input type="month" className="text-input" placeholder="YYYY-MM" value={month} max={currentMonth} disabled={saving}
            onChange={event => { chooseMonth(event.target.value); setMessage(undefined); }} />
        </label>
        <button className="btn btn-secondary" type="button" disabled={saving || !validMonth || (!!board && !member)} onClick={download}>
          <Download size={15} /> {saving ? 'Preparing PDF…' : 'Download DTR PDF'}
        </button>
      </div>
      {message && <p role={message.error ? 'alert' : 'status'}>{message.text}</p>}
    </section>
  );
}
