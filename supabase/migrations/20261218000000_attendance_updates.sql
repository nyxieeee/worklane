begin;

-- The legacy roster permits client writes. Check actual grants after upsert
-- so syncing an unchanged admin row still works for ordinary members.
create function public.guard_attendance_admin()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and old.role = 'admin' and old.board_id = new.board_id
    and lower(trim(old.email)) = lower(trim(new.email)) then
    return new;
  end if;
  if not public.attendance_backfill_owner(new.board_id) then
    raise exception 'Only the board owner can grant board admin access.';
  end if;
  return new;
end;
$$;
revoke all on function public.guard_attendance_admin() from public, anon, authenticated;
create trigger guard_attendance_admin after insert or update on public.board_members
  for each row when (new.role = 'admin') execute function public.guard_attendance_admin();

alter table public.attendance_backfill_requests
  drop constraint attendance_backfill_requests_attendance_date_check,
  alter column note drop not null;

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
    set board_id = excluded.board_id, time_in = excluded.time_in, time_out = excluded.time_out,
      note = coalesce(excluded.note, attendance_backfill_requests.note), status = 'draft', review_note = null, reviewed_by = null, reviewed_at = null
  where attendance_backfill_requests.status in ('draft', 'returned');
  if not found then
    raise exception 'A submitted or approved entry already exists for this date.';
  end if;
end;
$$;

-- One transaction for the entire upload. Use the same validation as manual entry.
create function public.attendance_backfill_import(p_board_id text, p_rows jsonb)
returns integer language plpgsql security invoker set search_path = ''
as $$
declare
  item jsonb;
  day_date date;
  seen date[] := '{}';
begin
  if jsonb_typeof(p_rows) is distinct from 'array' or jsonb_array_length(p_rows) not between 1 and 366 then
    raise exception 'Upload 1 to 366 days at a time.';
  end if;
  for item in select value from jsonb_array_elements(p_rows) loop
    day_date := (item->>'date')::date;
    if day_date = any(seen) then
      raise exception 'Duplicate date %.', day_date;
    end if;
    begin
      perform public.attendance_backfill_save(p_board_id, day_date,
        (item->>'timeIn')::time, (item->>'timeOut')::time, null);
    exception when raise_exception then
      raise exception '% — %', day_date, sqlerrm;
    end;
    seen := array_append(seen, day_date);
  end loop;
  return cardinality(seen);
end;
$$;
revoke all on function public.attendance_backfill_import(text, jsonb) from public, anon;
grant execute on function public.attendance_backfill_import(text, jsonb) to authenticated;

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
