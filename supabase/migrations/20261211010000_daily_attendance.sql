begin;

-- Keep the original punches intact for audit and rollback.
revoke all on public.attendance_entries from anon, authenticated;
drop function public.attendance_time_in(text);
drop function public.attendance_time_out(uuid);

create table public.daily_attendance (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.profiles(id) on delete cascade,
  attendance_date date not null,
  time_in timestamptz not null,
  time_out timestamptz,
  unique (account_id, attendance_date),
  check (attendance_date = (time_in at time zone 'Asia/Manila')::date),
  check (time_out is null or (
    time_out >= time_in and attendance_date = (time_out at time zone 'Asia/Manila')::date
  ))
);

insert into public.daily_attendance (account_id, attendance_date, time_in, time_out)
select e.user_id, (e.time_in at time zone 'Asia/Manila')::date, min(e.time_in),
  max(e.time_out) filter (where (e.time_out at time zone 'Asia/Manila')::date =
                                (e.time_in at time zone 'Asia/Manila')::date)
from public.attendance_entries e
join public.profiles p on p.id = e.user_id
group by 1, 2;

alter table public.daily_attendance enable row level security;
revoke all on public.daily_attendance from public, anon, authenticated;
grant select on public.daily_attendance to authenticated;
create policy "Read your daily attendance" on public.daily_attendance
  for select to authenticated using (account_id = (select auth.uid()));

-- Pin board ownership for attendance so edits to legacy board metadata do not grant access.
create table public.attendance_board_owners (
  board_id text primary key references public.boards(id) on delete cascade,
  account_id uuid not null references public.profiles(id) on delete cascade
);
alter table public.attendance_board_owners enable row level security;
revoke all on public.attendance_board_owners from public, anon, authenticated;

insert into public.attendance_board_owners (board_id, account_id)
select b.id, p.id
from public.boards b
join auth.users u on lower(trim(u.email)) = lower(trim(b.created_by))
join public.profiles p on p.id = u.id;

create function public.attendance_register_board_owner()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  insert into public.attendance_board_owners (board_id, account_id)
  select new.id, p.id from auth.users u join public.profiles p on p.id = u.id
  where u.id = auth.uid() and lower(trim(u.email)) = lower(trim(new.created_by));
  return new;
end;
$$;

create trigger attendance_register_board_owner
  after insert on public.boards
  for each row execute function public.attendance_register_board_owner();

-- A roster edit alone must not expose another account's global punches.
-- Authenticated members register by opening a board or punching from it.
create table public.attendance_board_accounts (
  board_id text not null references public.attendance_board_owners(board_id) on delete cascade,
  account_id uuid not null references public.profiles(id) on delete cascade,
  primary key (board_id, account_id)
);
alter table public.attendance_board_accounts enable row level security;
revoke all on public.attendance_board_accounts from public, anon, authenticated;

insert into public.attendance_board_accounts (board_id, account_id)
select distinct e.board_id, p.id
from public.attendance_entries e
join public.attendance_board_owners o on o.board_id = e.board_id and o.account_id = e.recorded_for_owner
join public.profiles p on p.id = e.user_id;

create function public.attendance_register_board_account(p_board_id text)
returns void language sql security definer set search_path = ''
as $$
  insert into public.attendance_board_accounts (board_id, account_id)
  select o.board_id, p.id from public.attendance_board_owners o
  join public.profiles p on p.id = auth.uid()
  where o.board_id = p_board_id
  on conflict do nothing;
$$;

-- Each open board tab has its own lease. Closing one tab leaves the others online.
create table public.attendance_presence (
  board_id text not null references public.boards(id) on delete cascade,
  account_id uuid not null references public.profiles(id) on delete cascade,
  tab_id uuid not null,
  expires_at timestamptz not null,
  primary key (board_id, account_id, tab_id)
);
create index attendance_presence_expiry on public.attendance_presence (expires_at);
alter table public.attendance_presence enable row level security;
revoke all on public.attendance_presence from public, anon, authenticated;

create function public.attendance_board_access(p_board_id text)
returns boolean language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from auth.users u
    join public.boards b on b.id = p_board_id
    where u.id = auth.uid() and (
      lower(trim(b.created_by)) = lower(trim(u.email))
      or exists (
        select 1 from public.board_members m
        where m.board_id = b.id and lower(trim(m.email)) = lower(trim(u.email))
      )
    )
  );
$$;

create function public.attendance_today()
returns jsonb language sql stable security invoker set search_path = ''
as $$
  select jsonb_build_object(
    'server_now', statement_timestamp(),
    'today', (statement_timestamp() at time zone 'Asia/Manila')::date,
    'missed_time_out', exists (
      select 1 from public.daily_attendance a
      where a.account_id = auth.uid() and a.time_out is null
        and a.attendance_date < (statement_timestamp() at time zone 'Asia/Manila')::date
    ),
    'entry', (
      select to_jsonb(a) from public.daily_attendance a
      where a.account_id = auth.uid()
        and a.attendance_date = (statement_timestamp() at time zone 'Asia/Manila')::date
    )
  );
$$;

create function public.attendance_punch(p_board_id text, p_action text, p_date date)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  actor_id uuid := auth.uid();
  punched_at timestamptz := clock_timestamp();
  today date := (punched_at at time zone 'Asia/Manila')::date;
begin
  if not public.attendance_board_access(p_board_id) then
    raise exception 'Board attendance is unavailable to this account.';
  end if;
  if p_date is distinct from today then
    raise exception 'The attendance date changed. Reopen the prompt for today.';
  end if;

  perform public.attendance_register_board_account(p_board_id);
  if p_action = 'in' then
    insert into public.daily_attendance (account_id, attendance_date, time_in)
    values (actor_id, today, punched_at)
    on conflict (account_id, attendance_date) do nothing;
  elsif p_action = 'out' then
    update public.daily_attendance set time_out = greatest(punched_at, time_in)
      where account_id = actor_id and attendance_date = today and time_out is null;
    if not found and not exists (
      select 1 from public.daily_attendance where account_id = actor_id and attendance_date = today
    ) then
      raise exception 'Time in before recording time out.';
    end if;
  else
    raise exception 'Unknown attendance action.';
  end if;
  return public.attendance_today();
end;
$$;

create function public.attendance_heartbeat(p_board_id text, p_tab_id uuid, p_online boolean)
returns void language plpgsql security definer set search_path = ''
as $$
begin
  if not p_online then
    delete from public.attendance_presence
    where board_id = p_board_id and account_id = auth.uid() and tab_id = p_tab_id;
    return;
  end if;

  if not public.attendance_board_access(p_board_id) then
    raise exception 'Board attendance is unavailable to this account.';
  end if;

  perform public.attendance_register_board_account(p_board_id);
  delete from public.attendance_presence where expires_at <= statement_timestamp();
  insert into public.attendance_presence (board_id, account_id, tab_id, expires_at)
  values (p_board_id, auth.uid(), p_tab_id, statement_timestamp() + interval '70 seconds')
  on conflict (board_id, account_id, tab_id)
  do update set expires_at = excluded.expires_at;
end;
$$;

create function public.attendance_board_report(p_board_id text, p_date date, p_month date)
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
      join roster r on r.id = a.account_id and r.joined_on <= a.attendance_date
      where r.sharing and (
        a.attendance_date in (p_date, today)
        or (a.attendance_date >= month_start and a.attendance_date < month_end)
      )
    ), daily_rows as (
      select r.id, r.name, r.sharing, a.time_in, a.time_out
      from roster r
      left join shared_punches a on a.account_id = r.id and a.attendance_date = p_date
      where r.joined_on <= p_date and p_date <= today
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

revoke all on function public.attendance_board_access(text), public.attendance_register_board_owner(),
  public.attendance_register_board_account(text),
  public.attendance_today(), public.attendance_punch(text, text, date),
  public.attendance_heartbeat(text, uuid, boolean), public.attendance_board_report(text, date, date)
  from public, anon, authenticated;
grant execute on function public.attendance_today(), public.attendance_punch(text, text, date),
  public.attendance_heartbeat(text, uuid, boolean), public.attendance_board_report(text, date, date)
  to authenticated;

commit;
