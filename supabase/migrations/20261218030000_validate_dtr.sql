begin;

-- The queue holds live punches until a reviewer posts them to daily_attendance.
alter table public.attendance_backfill_requests
  add column source text not null default 'manual' check (source in ('clock','manual')),
  add column report_blocks jsonb not null default '[]',
  add column revision uuid not null default gen_random_uuid(),
  alter column time_out drop not null,
  drop constraint attendance_backfill_requests_status_check,
  add check (status in ('active','draft','pending','returned','approved')),
  add check ((time_out is null) = (status = 'active')),
  add check (status <> 'active' or source = 'clock');

-- Each review is tied to the times and work the reviewer actually saw.
create function public.attendance_snapshot()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if new.status = 'pending' then
    new.revision := gen_random_uuid();
    select coalesce(jsonb_agg(jsonb_build_object('start',to_char(start_time,'HH24:MI'),
      'end',to_char(end_time,'HH24:MI'),'activity',activity) order by start_time),'[]'::jsonb)
    into new.report_blocks from public.ojt_accomplishments
    where board_id=new.board_id and account_id=new.account_id and work_date=new.attendance_date;
  end if;
  return new;
end;
$$;
create trigger attendance_snapshot before insert or update on public.attendance_backfill_requests
  for each row execute function public.attendance_snapshot();
update public.attendance_backfill_requests set status='pending' where status='pending';

create function public.attendance_sync_report()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare
  actor uuid := coalesce(new.account_id,old.account_id);
  board text := coalesce(new.board_id,old.board_id);
  r record;
begin
  for r in select id,status from public.attendance_backfill_requests
    where account_id=actor and board_id=board and attendance_date in (old.work_date,new.work_date)
      and status in ('pending','approved') order by id for update
  loop
    if r.status='approved' then raise exception 'The report for an approved day is locked.'; end if;
    update public.attendance_backfill_requests set status='pending' where id=r.id;
  end loop;
  return null;
end;
$$;
create trigger attendance_sync_report after insert or update or delete on public.ojt_accomplishments
  for each row execute function public.attendance_sync_report();
revoke all on function public.attendance_snapshot(),public.attendance_sync_report() from public, anon, authenticated;

create or replace function public.attendance_today()
returns jsonb language sql stable security invoker set search_path = ''
as $$
  with local_day as (select (statement_timestamp() at time zone 'Asia/Manila')::date as today)
  select jsonb_build_object('server_now',statement_timestamp(),'today',today,
    'missed_time_out', exists (select 1 from public.daily_attendance where account_id=auth.uid()
      and attendance_date<today and time_out is null) or exists (
      select 1 from public.attendance_backfill_requests where account_id=auth.uid()
        and attendance_date<today and status='active'),
    'entry',coalesce(
      (select to_jsonb(d) from public.daily_attendance d where account_id=auth.uid() and attendance_date=today),
      (select jsonb_build_object('board_id',board_id,'status',status,'review_note',review_note,
        'has_report',jsonb_array_length(report_blocks)>0,
        'time_in',(today+time_in) at time zone 'Asia/Manila',
        'time_out',(today+time_out) at time zone 'Asia/Manila')
       from public.attendance_backfill_requests where account_id=auth.uid() and attendance_date=today)
    )
  ) from local_day;
$$;

create or replace function public.attendance_punch(p_board_id text, p_action text, p_date date)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  stamp timestamp := clock_timestamp() at time zone 'Asia/Manila';
  legacy timestamptz;
begin
  if not public.attendance_board_access(p_board_id) then raise exception 'Board access required.'; end if;
  if p_date is distinct from stamp::date then raise exception 'The date changed. Reopen attendance.'; end if;
  perform pg_advisory_xact_lock(hashtextextended(actor::text,0));
  perform public.attendance_register_board_account(p_board_id);
  if p_action='in' then
    if not exists (select 1 from public.daily_attendance where account_id=actor and attendance_date=p_date) then
      insert into public.attendance_backfill_requests(board_id,account_id,attendance_date,time_in,status,source)
        values(p_board_id,actor,p_date,stamp::time,'active','clock')
        on conflict(account_id,attendance_date) do nothing;
    end if;
  elsif p_action='out' then
    -- Move an in-progress pre-migration punch into review without changing its start.
    delete from public.daily_attendance where account_id=actor and attendance_date=p_date
      and time_out is null returning time_in into legacy;
    if found then
      insert into public.attendance_backfill_requests(board_id,account_id,attendance_date,time_in,status,source)
        values(p_board_id,actor,p_date,(legacy at time zone 'Asia/Manila')::time,'active','clock');
    end if;
    update public.attendance_backfill_requests set time_out=stamp::time,status='pending'
      where account_id=actor and attendance_date=p_date and status='active';
    if not found and public.attendance_today()->>'entry' is null then
      raise exception 'Time in before recording time out.';
    end if;
  else raise exception 'Unknown attendance action.';
  end if;
  return public.attendance_today();
end;
$$;

create function public.attendance_resubmit(p_id uuid)
returns void language plpgsql security definer set search_path = ''
as $$
begin
  update public.attendance_backfill_requests set status='pending',review_note=null,reviewed_at=null,reviewed_by=null
    where id=p_id and status='returned' and account_id=auth.uid() and public.attendance_board_access(board_id);
  if not found then raise exception 'This request is no longer available.'; end if;
end;
$$;
revoke all on function public.attendance_resubmit(uuid) from public,anon;
grant execute on function public.attendance_resubmit(uuid) to authenticated;

create or replace function public.attendance_backfill_save(
  p_board_id text, p_date date, p_in time, p_out time, p_note text
)
returns void language plpgsql security definer set search_path = ''
as $$
begin
  if not public.attendance_board_access(p_board_id)
    or not exists (select 1 from public.attendance_board_owners o
      where o.board_id = p_board_id and o.account_id <> auth.uid()) then
    raise exception 'Choose a board with another account as its owner.';
  end if;
  if p_date is null or p_date >= (statement_timestamp() at time zone 'Asia/Manila')::date then
    raise exception 'Choose a date before today in Manila.';
  end if;
  if p_in is null or p_out is null or p_in >= p_out or p_out >= time '24:00' then
    raise exception 'Time out must be later than time in on the same day.';
  end if;
  if length(trim(p_note)) > 500 then
    raise exception 'Note exceeds 500 characters.';
  end if;
  if exists (select 1 from public.daily_attendance where account_id = auth.uid() and attendance_date = p_date) then
    raise exception 'An attendance record already exists for this date.';
  end if;

  insert into public.attendance_backfill_requests (board_id, account_id, attendance_date, time_in, time_out, note)
  values (p_board_id, auth.uid(), p_date, p_in, p_out, nullif(trim(p_note), ''))
  on conflict (account_id, attendance_date) do update
    set source='manual', board_id = excluded.board_id, time_in = excluded.time_in, time_out = excluded.time_out,
      note = coalesce(excluded.note, attendance_backfill_requests.note), status = 'draft', review_note = null, reviewed_by = null, reviewed_at = null
  where (attendance_backfill_requests.source='manual' and attendance_backfill_requests.status in ('draft','returned'))
    or attendance_backfill_requests.status='active';
  if not found then
    raise exception 'A submitted or approved entry already exists for this date.';
  end if;
end;
$$;

create or replace function public.attendance_backfill_discard(p_id uuid)
returns void language sql security definer set search_path = ''
as $$
  delete from public.attendance_backfill_requests where id=p_id and account_id=auth.uid()
    and source='manual' and status in ('draft','returned');
$$;

drop function public.attendance_backfill_review(text,uuid[],boolean,text);
create or replace function public.attendance_backfill_review(
  p_board_id text, p_ids uuid[], p_approve boolean, p_revisions uuid[], p_note text default null
)
returns integer language plpgsql security definer set search_path = ''
as $$
declare
  request public.attendance_backfill_requests%rowtype;
  reviewed integer := 0;
begin
  if not public.attendance_can_review(p_board_id) then
    raise exception 'Only board owners and admins can review these entries.';
  end if;
  if p_approve is null or (not p_approve and (nullif(trim(p_note), '') is null or length(trim(p_note)) > 500)) then
    raise exception 'Enter a reason of 1 to 500 characters when returning an entry.';
  end if;

  for request in
    select r.* from public.attendance_backfill_requests r
    where r.board_id = p_board_id and r.id = any(p_ids) and r.status = 'pending'
      and r.account_id <> auth.uid()
    order by r.id for update
  loop
    if request.revision is distinct from p_revisions[array_position(p_ids,request.id)] then
      raise exception 'This report changed. Refresh and review the latest version.';
    end if;
    if p_approve then
      if jsonb_array_length(request.report_blocks)=0 then
        raise exception 'An accomplishment report is required for %.',request.attendance_date;
      end if;
      if not exists (select 1 from public.attendance_board_owners where board_id=p_board_id and account_id=request.account_id) and not exists (
        select 1 from public.board_members m join auth.users u on lower(trim(m.email)) = lower(trim(u.email))
        where m.board_id = p_board_id and u.id = request.account_id
      ) then
        raise exception 'The member no longer belongs to this board.';
      end if;
      insert into public.daily_attendance (account_id, attendance_date, time_in, time_out, source, manual_board_id)
      values (request.account_id, request.attendance_date,
        (request.attendance_date + request.time_in) at time zone 'Asia/Manila',
        (request.attendance_date + request.time_out) at time zone 'Asia/Manila', request.source, p_board_id)
      on conflict (account_id, attendance_date) do nothing;
      if not found then
        raise exception 'Attendance already exists for %. Send that entry back to review the rest.', request.attendance_date;
      end if;
      insert into public.attendance_board_accounts (board_id, account_id)
      values (p_board_id, request.account_id) on conflict do nothing;
    end if;
    update public.attendance_backfill_requests
    set status = case when p_approve then 'approved' else 'returned' end,
      reviewed_by = auth.uid(), reviewed_at = clock_timestamp(),
      review_note = case when p_approve then null else trim(p_note) end
    where id = request.id;
    reviewed := reviewed + 1;
  end loop;

  if reviewed <> coalesce(cardinality(p_ids), 0) then
    raise exception 'The review queue changed. Reload it and try again.';
  end if;
  return reviewed;
end;
$$;

revoke all on function public.attendance_backfill_review(text,uuid[],boolean,uuid[],text) from public,anon;
grant execute on function public.attendance_backfill_review(text,uuid[],boolean,uuid[],text) to authenticated;

-- Only the live team view includes unposted punches. Official exports read daily_attendance.
create or replace function public.attendance_board_report(p_board_id text, p_date date, p_month date)
returns jsonb language plpgsql stable security definer set search_path = ''
as $$
declare
  today date := (statement_timestamp() at time zone 'Asia/Manila')::date;
  month_start date := date_trunc('month', p_month)::date;
  month_end date := (month_start + interval '1 month')::date;
  board_owner text;
begin
  select lower(trim(b.created_by)) into board_owner
  from public.boards b
  where b.id = p_board_id and (
    public.attendance_backfill_owner(b.id) or exists (
      select 1 from public.board_members m
      join auth.users u on u.id = auth.uid() and lower(trim(u.email)) = lower(trim(m.email))
      where m.board_id = b.id and m.role = 'admin'
    )
  );
  if not found then
    raise exception 'Only board owners and admins can view team attendance.';
  end if;

  return (
    with roster as (
      select p.id, coalesce(nullif(p.name, ''), p.email) as name,
        case when lower(trim(u.email)) = board_owner then (b.created_at at time zone 'Asia/Manila')::date
             else (m.added_at at time zone 'Asia/Manila')::date end as joined_on,
        (p.id = auth.uid() or sharing.account_id is not null) as sharing
      from public.boards b
      join auth.users u on lower(trim(u.email)) in (
        select board_owner
        union
        select lower(trim(bm.email)) from public.board_members bm where bm.board_id = b.id
      )
      join public.profiles p on p.id = u.id
      left join public.attendance_board_accounts sharing
        on sharing.board_id = p_board_id and sharing.account_id = p.id
      left join lateral (
        select min(bm.added_at) as added_at from public.board_members bm
        where bm.board_id = b.id and lower(trim(bm.email)) = lower(trim(u.email))
      ) m on true
      where b.id = p_board_id
    ), shared_punches as (
      select a.account_id,a.attendance_date,a.time_in,a.time_out,a.source,'approved'::text as status
      from public.daily_attendance a
      join roster r on r.id = a.account_id
        and (r.joined_on <= a.attendance_date or a.manual_board_id = p_board_id)
      where r.sharing and (
        a.attendance_date in (p_date, today)
        or (a.attendance_date >= month_start and a.attendance_date < month_end)
      )
      union all
      select q.account_id,q.attendance_date,(q.attendance_date+q.time_in) at time zone 'Asia/Manila',
        (q.attendance_date+q.time_out) at time zone 'Asia/Manila',q.source,q.status
      from public.attendance_backfill_requests q
      join roster r on r.id=q.account_id
      where q.board_id=p_board_id and q.source='clock' and q.status in ('active','pending','returned')
        and q.attendance_date in (p_date,today)
    ), daily_rows as (
      select r.id, r.name, r.sharing, a.time_in, a.time_out, a.source, a.status
      from roster r
      left join shared_punches a on a.account_id = r.id and a.attendance_date = p_date
      where (r.joined_on <= p_date or a.time_in is not null) and p_date <= today
    ), today_rows as (
      select r.id, r.name, a.time_in, exists (
        select 1 from public.attendance_presence s
        where s.board_id = p_board_id and s.account_id = r.id
          and s.expires_at > statement_timestamp()
      ) as online
      from roster r
      join shared_punches a on a.account_id = r.id and a.attendance_date = today
    ), month_punches as (
      select a.account_id, a.attendance_date from shared_punches a
      where a.status='approved' and a.attendance_date >= month_start and a.attendance_date < month_end
    )
    select jsonb_build_object(
      'today', today,
      'roster', coalesce((select jsonb_agg(to_jsonb(r) order by r.name, r.id) from roster r), '[]'::jsonb),
      'daily', coalesce((select jsonb_agg(to_jsonb(d) order by d.name, d.id) from daily_rows d), '[]'::jsonb),
      'presence', coalesce((select jsonb_agg(to_jsonb(t) order by t.online desc, t.name, t.id) from today_rows t), '[]'::jsonb),
      'month', coalesce((select jsonb_agg(to_jsonb(m)) from month_punches m), '[]'::jsonb)
    )
  );
end;
$$;

commit;
