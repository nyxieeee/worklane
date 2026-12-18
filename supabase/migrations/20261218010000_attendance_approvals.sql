begin;

create function public.attendance_can_review(p_board_id text)
returns boolean language sql stable security definer set search_path = ''
as $$
  select public.attendance_backfill_owner(p_board_id) or exists (
    select 1 from public.board_members m
    join auth.users u on u.id = auth.uid() and lower(trim(u.email)) = lower(trim(m.email))
    where m.board_id = p_board_id and m.role = 'admin'
  );
$$;
revoke all on function public.attendance_can_review(text) from public, anon;
grant execute on function public.attendance_can_review(text) to authenticated;

-- Keep the original owner and personal history policy. Only share pending rows with admins.
create policy "Review pending attendance on managed boards"
  on public.attendance_backfill_requests for select to authenticated
  using (status = 'pending' and public.attendance_can_review(board_id));

-- Validate and submit exactly these dates, leaving unrelated drafts untouched.
create function public.attendance_backfill_send(p_board_id text, p_rows jsonb)
returns integer language plpgsql security definer set search_path = ''
as $$
declare
  imported integer;
  submitted integer;
begin
  imported := public.attendance_backfill_import(p_board_id, p_rows);
  update public.attendance_backfill_requests
    set status = 'pending'
    where account_id = auth.uid() and board_id = p_board_id and status = 'draft'
      and attendance_date in (select (value->>'date')::date from jsonb_array_elements(p_rows));
  get diagnostics submitted = row_count;
  if submitted <> imported then
    raise exception 'Could not submit all dates. Refresh and try again.';
  end if;
  return submitted;
end;
$$;
revoke all on function public.attendance_backfill_send(text, jsonb) from public, anon;
grant execute on function public.attendance_backfill_send(text, jsonb) to authenticated;

create or replace function public.attendance_backfill_review(
  p_board_id text, p_ids uuid[], p_approve boolean, p_note text default null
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

commit;
