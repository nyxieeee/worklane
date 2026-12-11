begin;

create function public.attendance_member_dtr(p_board_id text, p_account_id uuid, p_month date)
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
      'attendance_date', a.attendance_date, 'time_in', a.time_in, 'time_out', a.time_out
    ) order by a.attendance_date)
    from public.daily_attendance a
    where a.account_id = p_account_id and a.attendance_date >= greatest(member_start, month_start)
      and a.attendance_date < month_end
      and a.attendance_date <= (statement_timestamp() at time zone 'Asia/Manila')::date
  ), '[]'::jsonb));
end;
$$;

revoke all on function public.attendance_member_dtr(text, uuid, date) from public, anon, authenticated;
grant execute on function public.attendance_member_dtr(text, uuid, date) to authenticated;

commit;
