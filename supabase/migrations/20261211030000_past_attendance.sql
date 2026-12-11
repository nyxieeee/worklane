begin;

alter table public.daily_attendance
  add column source text not null default 'clock' check (source in ('clock', 'manual')),
  add column manual_board_id text references public.boards(id) on delete set null;

create table public.attendance_backfill_requests (
  id uuid primary key default gen_random_uuid(),
  board_id text not null references public.boards(id) on delete cascade,
  account_id uuid not null references public.profiles(id) on delete cascade,
  attendance_date date not null check (attendance_date < date '2026-12-11'),
  time_in time not null,
  time_out time not null,
  note text not null check (length(trim(note)) between 1 and 500),
  status text not null default 'draft' check (status in ('draft', 'pending', 'returned', 'approved')),
  review_note text,
  reviewed_by uuid references public.profiles(id) on delete set null,
  reviewed_at timestamptz,
  unique (account_id, attendance_date),
  check (time_in < time_out and time_out < time '24:00')
);

alter table public.attendance_backfill_requests enable row level security;
revoke all on public.attendance_backfill_requests from public, anon, authenticated;
grant select on public.attendance_backfill_requests to authenticated;
create index attendance_backfill_board_month
  on public.attendance_backfill_requests (board_id, attendance_date, status);

create function public.attendance_backfill_owner(p_board_id text)
returns boolean language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.attendance_board_owners o
    join public.boards b on b.id = o.board_id
    join auth.users u on u.id = o.account_id and lower(trim(u.email)) = lower(trim(b.created_by))
    where o.board_id = p_board_id and o.account_id = auth.uid()
  );
$$;

create policy "Read own past requests or board review queue"
  on public.attendance_backfill_requests for select to authenticated using (
    account_id = (select auth.uid()) or (status <> 'draft' and public.attendance_backfill_owner(board_id))
  );

create function public.attendance_backfill_save(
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
  if p_date is null or p_date >= date '2026-12-11' then
    raise exception 'Manual entry is available for dates before December 11, 2026.';
  end if;
  if p_in is null or p_out is null or p_in >= p_out or p_out >= time '24:00' then
    raise exception 'Time out must be later than time in on the same day.';
  end if;
  if nullif(trim(p_note), '') is null or length(trim(p_note)) > 500 then
    raise exception 'Enter a note of 1 to 500 characters.';
  end if;
  if exists (select 1 from public.daily_attendance where account_id = auth.uid() and attendance_date = p_date) then
    raise exception 'An attendance record already exists for this date.';
  end if;

  insert into public.attendance_backfill_requests (board_id, account_id, attendance_date, time_in, time_out, note)
  values (p_board_id, auth.uid(), p_date, p_in, p_out, trim(p_note))
  on conflict (account_id, attendance_date) do update
    set board_id = excluded.board_id, time_in = excluded.time_in, time_out = excluded.time_out,
      note = excluded.note, status = 'draft', review_note = null, reviewed_by = null, reviewed_at = null
  where attendance_backfill_requests.status in ('draft', 'returned');
  if not found then
    raise exception 'A submitted or approved entry already exists for this date.';
  end if;
end;
$$;

create function public.attendance_backfill_discard(p_id uuid)
returns void language sql security definer set search_path = ''
as $$
  delete from public.attendance_backfill_requests
  where id = p_id and account_id = auth.uid() and status in ('draft', 'returned');
$$;

create function public.attendance_backfill_submit(p_board_id text, p_month date)
returns integer language plpgsql security definer set search_path = ''
as $$
declare
  month_start date := date_trunc('month', p_month)::date;
  month_end date := (month_start + interval '1 month')::date;
  submitted integer;
begin
  if not public.attendance_board_access(p_board_id)
    or not exists (select 1 from public.attendance_board_owners o
      where o.board_id = p_board_id and o.account_id <> auth.uid()) then
    raise exception 'Choose a board with another account as its owner.';
  end if;
  update public.attendance_backfill_requests
  set status = 'pending'
  where board_id = p_board_id and account_id = auth.uid() and status = 'draft'
    and attendance_date >= month_start and attendance_date < month_end;
  get diagnostics submitted = row_count;
  return submitted;
end;
$$;

create function public.attendance_backfill_review(
  p_board_id text, p_ids uuid[], p_approve boolean, p_note text default null
)
returns integer language plpgsql security definer set search_path = ''
as $$
declare
  request public.attendance_backfill_requests%rowtype;
  reviewed integer := 0;
begin
  if not public.attendance_backfill_owner(p_board_id) then
    raise exception 'Only the board owner can review these entries.';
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
    if p_approve then
      if not exists (
        select 1 from public.board_members m join auth.users u on lower(trim(m.email)) = lower(trim(u.email))
        where m.board_id = p_board_id and u.id = request.account_id
      ) then
        raise exception 'The member no longer belongs to this board.';
      end if;
      insert into public.daily_attendance (account_id, attendance_date, time_in, time_out, source, manual_board_id)
      values (request.account_id, request.attendance_date,
        (request.attendance_date + request.time_in) at time zone 'Asia/Manila',
        (request.attendance_date + request.time_out) at time zone 'Asia/Manila', 'manual', p_board_id)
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

revoke all on function public.attendance_backfill_owner(text),
  public.attendance_backfill_save(text, date, time, time, text),
  public.attendance_backfill_discard(uuid), public.attendance_backfill_submit(text, date),
  public.attendance_backfill_review(text, uuid[], boolean, text) from public, anon, authenticated;
grant execute on function public.attendance_backfill_owner(text),
  public.attendance_backfill_save(text, date, time, time, text), public.attendance_backfill_discard(uuid),
  public.attendance_backfill_submit(text, date), public.attendance_backfill_review(text, uuid[], boolean, text)
  to authenticated;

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
  join public.attendance_board_owners o on o.board_id = b.id
  join auth.users u on u.id = o.account_id and lower(trim(u.email)) = lower(trim(b.created_by))
  where b.id = p_board_id and o.account_id = auth.uid();
  if not found then
    raise exception 'Only the board owner can download a member DTR.';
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
  join public.attendance_board_owners o on o.board_id = b.id
  join auth.users u on u.id = o.account_id and lower(trim(b.created_by)) = lower(trim(u.email))
  where b.id = p_board_id and o.account_id = auth.uid();
  if not found then
    raise exception 'Only the board owner can view team attendance.';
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
      select a.* from public.daily_attendance a
      join roster r on r.id = a.account_id
        and (r.joined_on <= a.attendance_date or a.manual_board_id = p_board_id)
      where r.sharing and (
        a.attendance_date in (p_date, today)
        or (a.attendance_date >= month_start and a.attendance_date < month_end)
      )
    ), daily_rows as (
      select r.id, r.name, r.sharing, a.time_in, a.time_out, a.source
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
      where a.attendance_date >= month_start and a.attendance_date < month_end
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
