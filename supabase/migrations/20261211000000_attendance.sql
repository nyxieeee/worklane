begin;

create table public.attendance_entries (
  id uuid primary key default gen_random_uuid(),
  board_id text not null references public.boards(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  recorded_for_owner uuid not null references auth.users(id) on delete cascade,
  member_name text not null,
  time_in timestamptz not null default clock_timestamp(),
  time_out timestamptz,
  check (time_out is null or time_out >= time_in)
);

create unique index attendance_one_open_shift
  on public.attendance_entries (board_id, user_id) where time_out is null;
create index attendance_board_time_in
  on public.attendance_entries (board_id, time_in desc);

alter table public.attendance_entries enable row level security;
revoke all on public.attendance_entries from public, anon, authenticated;
grant select on public.attendance_entries to authenticated;
create policy "Read own attendance or attendance recorded for the owner"
  on public.attendance_entries for select to authenticated
  using ((select auth.uid()) in (user_id, recorded_for_owner));

create function public.attendance_time_in(p_board_id text)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  actor_id uuid := auth.uid();
  actor_email text;
  actor_name text;
  owner_id uuid;
begin
  select lower(trim(u.email)),
         coalesce(nullif(trim(u.raw_user_meta_data->>'full_name'), ''),
                  nullif(trim(u.raw_user_meta_data->>'name'), ''), u.email)
    into actor_email, actor_name
    from auth.users u where u.id = actor_id;

  select u.id into owner_id
    from public.boards b
    join auth.users u on lower(trim(u.email)) = lower(trim(b.created_by))
    where b.id = p_board_id;

  if actor_email is null or owner_id is null or (
    actor_id <> owner_id and not exists (
      select 1 from public.board_members m
      where m.board_id = p_board_id and lower(trim(m.email)) = actor_email
        and m.role in ('member', 'admin')
    )
  ) then
    raise exception 'Only the board owner and active team members can time in.';
  end if;

  insert into public.attendance_entries (board_id, user_id, recorded_for_owner, member_name)
    values (p_board_id, actor_id, owner_id, actor_name)
    on conflict (board_id, user_id) where time_out is null do nothing;
end;
$$;

create function public.attendance_time_out(p_entry_id uuid)
returns void
language sql security definer set search_path = ''
as $$
  update public.attendance_entries
  set time_out = greatest(clock_timestamp(), time_in)
  where id = p_entry_id and user_id = auth.uid() and time_out is null;
$$;

revoke all on function public.attendance_time_in(text), public.attendance_time_out(uuid)
  from public, anon, authenticated;
grant execute on function public.attendance_time_in(text), public.attendance_time_out(uuid)
  to authenticated;

commit;
