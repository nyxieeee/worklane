begin;

create function public.attendance_managed_boards()
returns table(id text, name text) language sql stable security definer set search_path = ''
as $$
  select b.id, b.name from public.boards b
  where public.attendance_can_review(b.id) order by b.name, b.id;
$$;

-- Accomplishments describe work, independently of the official attendance clock.
create table public.ojt_accomplishments (
  id uuid primary key default gen_random_uuid(),
  board_id text not null references public.boards(id) on delete cascade,
  account_id uuid not null references public.profiles(id) on delete cascade,
  work_date date not null,
  start_time time not null,
  end_time time not null,
  activity text not null check (length(trim(activity)) between 1 and 2000),
  check (start_time < end_time and end_time < time '24:00')
);
create index ojt_by_board on public.ojt_accomplishments(board_id, account_id, work_date, start_time);
alter table public.ojt_accomplishments enable row level security;
revoke all on public.ojt_accomplishments from public, anon, authenticated;

create function public.ojt_save(p_board_id text, p_id uuid, p_date date, p_start time, p_end time, p_activity text)
returns void language plpgsql security definer set search_path = ''
as $$
begin
  if not public.attendance_board_access(p_board_id) then raise exception 'Board access required.'; end if;
  if p_date is null or p_date > (statement_timestamp() at time zone 'Asia/Manila')::date
    or p_start is null or p_end is null or p_start >= p_end or p_end >= time '24:00'
    or coalesce(length(trim(p_activity)),0) not between 1 and 2000 then
    raise exception 'Check the date, start and end times, and accomplishment.';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(auth.uid()::text, 0));
  if exists (select 1 from public.ojt_accomplishments a
    where a.account_id = auth.uid() and a.board_id = p_board_id and a.work_date = p_date
      and a.id is distinct from p_id and a.start_time < p_end and a.end_time > p_start) then
    raise exception 'This overlaps another accomplishment on this board.';
  end if;
  if p_id is null then
    insert into public.ojt_accomplishments(board_id, account_id, work_date, start_time, end_time, activity)
      values (p_board_id, auth.uid(), p_date, p_start, p_end, trim(p_activity));
  else
    update public.ojt_accomplishments set work_date=p_date, start_time=p_start, end_time=p_end, activity=trim(p_activity)
    where id=p_id and account_id=auth.uid() and board_id=p_board_id;
    if not found then raise exception 'Entry unavailable.'; end if;
  end if;
end;
$$;

create function public.ojt_delete(p_board_id text, p_id uuid)
returns void language plpgsql security definer set search_path = ''
as $$
begin
  delete from public.ojt_accomplishments where id=p_id and board_id=p_board_id and account_id=auth.uid();
  if not found then raise exception 'Entry unavailable.'; end if;
end;
$$;

create function public.ojt_report(p_board_id text, p_team boolean)
returns jsonb language plpgsql stable security definer set search_path = ''
as $$
declare
  today date := (statement_timestamp() at time zone 'Asia/Manila')::date;
  roster jsonb;
begin
  if p_team then
    -- Reuse the report's authorization, membership dates and board-sharing rules.
    roster := public.attendance_board_report(p_board_id, today, today)->'roster';
  elsif public.attendance_board_access(p_board_id) then
    roster := jsonb_build_array(jsonb_build_object('id',auth.uid(),'name','Me','sharing',false));
  else
    raise exception 'Board access required.';
  end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', r.id, 'name', r.name, 'sharing', r.sharing,
      'records', coalesce((
        select jsonb_agg(jsonb_build_object('attendance_date',d.attendance_date,'time_in',d.time_in,
          'time_out',d.time_out,'source',d.source) order by d.attendance_date desc)
        from public.daily_attendance d where r.sharing and d.account_id=r.id
          and d.attendance_date <= today and (d.attendance_date >= r.joined_on or d.manual_board_id=p_board_id)
      ),'[]'::jsonb),
      'activities', coalesce((
        select jsonb_agg(jsonb_build_object('id',a.id,'date',a.work_date,'start',to_char(a.start_time,'HH24:MI'),
          'end',to_char(a.end_time,'HH24:MI'),'activity',a.activity) order by a.work_date desc, a.start_time)
        from public.ojt_accomplishments a where a.board_id=p_board_id and a.account_id=r.id
      ),'[]'::jsonb)
    ) order by r.name,r.id),'[]'::jsonb)
    from jsonb_to_recordset(roster) r(id uuid,name text,sharing boolean,joined_on date)
  );
end;
$$;

revoke all on function public.attendance_managed_boards(), public.ojt_report(text,boolean),
  public.ojt_save(text,uuid,date,time,time,text), public.ojt_delete(text,uuid) from public, anon;
grant execute on function public.attendance_managed_boards(), public.ojt_report(text,boolean),
  public.ojt_save(text,uuid,date,time,time,text), public.ojt_delete(text,uuid) to authenticated;

create or replace function public.attendance_member_dtr(p_board_id text, p_account_id uuid, p_month date)
returns jsonb language plpgsql stable security definer set search_path = ''
as $$
declare
  owner_email text;
  board_start date;
  member_start date;
  member_name text;
  month_start date := date_trunc('month', p_month)::date;
  month_end date := (month_start + interval '1 month')::date;
begin
  select lower(trim(b.created_by)), (b.created_at at time zone 'Asia/Manila')::date
    into owner_email, board_start
  from public.boards b
  where b.id = p_board_id and public.attendance_can_review(b.id);
  if not found then
    raise exception 'Board owner or admin access required.';
  end if;

  select coalesce(nullif(trim(p.name), ''), p.email),
    case when lower(trim(u.email)) = owner_email then board_start else (
      select (min(m.added_at) at time zone 'Asia/Manila')::date
      from public.board_members m
      where m.board_id = p_board_id and lower(trim(m.email)) = lower(trim(u.email))
    ) end
    into member_name, member_start
  from public.profiles p
  join auth.users u on u.id = p.id
  where p.id = p_account_id and (
    p.id = auth.uid() or exists (
      select 1 from public.attendance_board_accounts a
      where a.board_id = p_board_id and a.account_id = p.id
    )
  );
  if member_start is null then
    raise exception 'This account does not share attendance with the board.';
  end if;

  return jsonb_build_object('name', member_name, 'records', coalesce((
    select jsonb_agg(jsonb_build_object(
      'attendance_date', a.attendance_date, 'time_in', a.time_in, 'time_out', a.time_out, 'source', a.source
    ) order by a.attendance_date)
    from public.daily_attendance a
    where a.account_id = p_account_id and a.attendance_date >= month_start
      and (a.attendance_date >= member_start or a.manual_board_id = p_board_id)
      and a.attendance_date < month_end
      and a.attendance_date <= (statement_timestamp() at time zone 'Asia/Manila')::date
  ), '[]'::jsonb));
end;
$$;

commit;
