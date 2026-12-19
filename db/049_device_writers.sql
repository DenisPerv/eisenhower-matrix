-- db/049_device_writers.sql: each harness device gets its own agent login as writer (HomeOS harness wave 3, W3-1db, decision Q6,
-- ask-first A4, 2026-12-18). Until now both PCs signed in as homeos-agent, so a device name was only the PC's own claim and the
-- login of one PC could push, beat, take or mark done for the other. Now:
--   * harness_assign_device_writers() sets harness_devices.writer_id to the device's own login: the agent profile whose address
--     is the shared homeos-agent login's own address with plus addressing, "<shared local part>+<device, lower case>@<shared
--     domain>" (same mailbox; made by HomeOS `tools/device-logins.js` with `tasksdb.js add-login --agent`, a person step,
--     ask-first A3, on the PC that uses it; coordinator decision 2026-12-19). It is derived from the homeos-agent profile at run
--     time, so no email is committed. A device with no such login,
--     or with more than one, keeps its writer: the file is safe to apply before the logins exist and is re-runnable.
--   * harness_is_writer (031) is unchanged and now tells the PCs apart.
--   * harness_push checks a part's list through harness_list_ok: the caller or the shared homeos-agent login has a role on that
--     list. Before, the caller was homeos-agent, so the rule is the same for it; a device login, which is a member of no list,
--     may publish a part only for a list homeos-agent may see. The body is the live 035 function with only that line changed
--     (PT409 for a stale seq stays).
-- Admin SQL only. Re-run 035 and this file (and 050 after it) after re-running 031. Rollback: 049_down_device_writers.sql
-- (run 050's down file first when 050 is applied). Selftest: 927_selftest_device_writers.sql.

-- a part of this list may be published by the caller: the caller or the shared homeos-agent login has a role on it
create or replace function public.harness_list_ok(p_list uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.list_members m
                  where m.list_id = p_list and m.role in ('owner', 'editor', 'contributor', 'viewer')
                    and (m.profile_id = auth.uid()
                         or m.profile_id = (select p.id from public.profiles p where p.handle = 'homeos-agent' and p.kind = 'agent')))
$$;

-- each device's writer = its own agent login, when exactly one exists; returns how many rows changed
create or replace function public.harness_assign_device_writers() returns int
language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  with shared as (
    select split_part(lower(p.email), '@', 1) as lp, split_part(lower(p.email), '@', 2) as dom
      from public.profiles p
     where p.handle = 'homeos-agent' and p.kind = 'agent' and coalesce(p.email, '') like '%_@_%'),
  own as (
    select d.device, min(p.id::text)::uuid as login, count(*) as n
      from public.harness_devices d
      cross join shared s
      join public.profiles p on p.kind = 'agent'
                            and split_part(lower(coalesce(p.email, '')), '@', 1) = s.lp || '+' || lower(d.device)
                            and split_part(lower(coalesce(p.email, '')), '@', 2) = s.dom
     group by d.device)
  update public.harness_devices d set writer_id = own.login
    from own
   where own.device = d.device and own.n = 1 and d.writer_id is distinct from own.login;
  get diagnostics n = row_count;
  return n;
end $$;

CREATE OR REPLACE FUNCTION public.harness_push(p_device text, p_run_ts text, p_base_seq bigint, p_live boolean, p_head jsonb, p_put jsonb, p_del text[] DEFAULT '{}'::text[])
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare v_seq bigint; v_new bigint; k text; v jsonb; v_list uuid; v_bytes int; v_total int; d public.harness_devices;
begin
  if not public.harness_is_writer(p_device) then raise exception 'not the writer of this device' using errcode = '42501'; end if;
  if not public.harness_in_window(p_run_ts) then raise exception 'run outside the 30 days' using errcode = '22023'; end if;
  if jsonb_typeof(p_put) is distinct from 'object' or jsonb_typeof(p_head) is distinct from 'object' then
    raise exception 'put and head are objects' using errcode = '22023';
  end if;
  v_total := octet_length(p_put::text) + octet_length(p_head::text);
  if v_total > 2 * 1024 * 1024 then raise exception 'push over 2 MB' using errcode = '54000'; end if;
  select * into d from public.harness_devices where device = p_device for update;
  if d.bytes_day is distinct from current_date then d.bytes_up := 0; end if;
  if d.bytes_up + v_total > 200 * 1024 * 1024 then raise exception 'over 200 MB today: pushing stops until tomorrow' using errcode = '54000'; end if;
  update public.harness_devices set bytes_day = current_date, bytes_up = d.bytes_up + v_total, beat_at = now(), state = 'running' where device = p_device;

  insert into public.harness_heads (device, run_ts) values (p_device, p_run_ts) on conflict do nothing;
  select seq into v_seq from public.harness_heads where device = p_device and run_ts = p_run_ts for update;
  if v_seq <> p_base_seq then raise exception 'stale seq: % here, % sent', v_seq, p_base_seq using errcode = 'PT409'; end if;
  v_new := v_seq + 1;

  for k, v in select * from jsonb_each(p_put) loop
    v_list := nullif(v ->> 'list_id', '')::uuid;
    if k !~ '^(household|list:[0-9a-f-]{36}|feed:[a-z0-9_-]{1,60}:\d{1,3})$' then raise exception 'bad part %', k using errcode = '22023'; end if;
    if k = 'household' and v_list is not null then raise exception 'the household part has no list' using errcode = '22023'; end if;
    if k like 'list:%' and v_list is distinct from substr(k, 6)::uuid then raise exception 'part % names another list', k using errcode = '22023'; end if;
    if v_list is not null and not public.harness_list_ok(v_list) then
      raise exception 'no role on the list of part %', k using errcode = '42501';
    end if;
    v_bytes := octet_length((v -> 'body')::text);
    if v -> 'body' is null then raise exception 'part % has no body', k using errcode = '22023'; end if;
    if v_bytes > (case when k like 'feed:%' then 64 else 512 end) * 1024 then raise exception 'part % too large', k using errcode = '54000'; end if;
    insert into public.harness_parts (device, run_ts, part, list_id, seq, hash, body, bytes)
    values (p_device, p_run_ts, k, v_list, v_new, left(coalesce(v ->> 'hash', ''), 64), v -> 'body', v_bytes)
    on conflict (device, run_ts, part) do update set list_id = excluded.list_id, seq = excluded.seq, hash = excluded.hash, body = excluded.body, bytes = excluded.bytes;
  end loop;
  delete from public.harness_parts where device = p_device and run_ts = p_run_ts and part = any (coalesce(p_del, '{}'));
  update public.harness_heads set seq = v_new, live = coalesce(p_live, false), head = p_head - 'sessions',
         sessions = case when jsonb_typeof(p_head -> 'sessions') = 'object' then p_head -> 'sessions' else '{}'::jsonb end, updated_at = now()
   where device = p_device and run_ts = p_run_ts;
  return v_new;
end $function$;

revoke all on function public.harness_list_ok(uuid), public.harness_assign_device_writers() from public, anon, authenticated;

select public.harness_assign_device_writers();
