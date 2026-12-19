-- db/050_harness_fresh.sql: fresh data for the harness page, database part (HomeOS harness wave 3, W3-2db, ask-first A5,
-- 2026-12-18). The page compared the PC's beat with the browser's clock and could not tell an old picture from a current one:
--   * harness_devices gets last_push_at (set by every successful harness_push, database time), last_push_error and
--     last_push_error_at (reported by the PC in its beat: a failed push rolls back, so only the PC knows it). Readers see them
--     like the other device columns. "Last push failed" holds when last_push_error_at is later than last_push_at.
--   * harness_beat(p_device, p_state, p_controls, p_push_error) is a new overload that returns jsonb
--     { now, viewed_at, last_push_at, last_push_error, last_push_error_at } with now = the database time, so the PC and the
--     page can work from one clock. p_push_error: null = nothing new; '' = no failure since the last push (clears it); a text =
--     the PC's last push failure (first 500 characters), stamped with the database time when it is a new failure (another text,
--     or the first one after a successful push). The 3-argument harness_beat (031) stays for older publishers.
--   * harness_now() returns the database time for any signed-in reader (the page's clock offset).
--   * harness_push raises PT409 for a stale seq, never 40001 (.claude/rules/tasksdb.md; 035 already did, and 031 still holds
--     the 40001 body, so this file is the newest definer). The body is 035's with only the last_push_at line added (a part's
--     list is checked with has_list_role of the caller, as in 035: one shared agent login since A4 v2, 2026-12-19).
-- Re-run 031, then 035, 049 and this file, after 003 (003 revokes the column grants and 031 the function bodies). Additive and
-- re-runnable. Rollback: 050_down_harness_fresh.sql. Selftest: 928_selftest_harness_fresh.sql.

alter table public.harness_devices add column if not exists last_push_at timestamptz;
alter table public.harness_devices add column if not exists last_push_error text check (last_push_error is null or length(last_push_error) <= 500);
alter table public.harness_devices add column if not exists last_push_error_at timestamptz;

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
    if v_list is not null and not public.has_list_role(v_list, array['owner', 'editor', 'contributor', 'viewer']) then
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
  update public.harness_devices set last_push_at = now() where device = p_device;   -- 050: the last successful push, database time
  return v_new;
end $function$;

create or replace function public.harness_beat(p_device text, p_state text, p_controls boolean, p_push_error text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare d public.harness_devices; v_err text := left(btrim(p_push_error), 500);
begin
  if not public.harness_is_writer(p_device) then raise exception 'not the writer of this device' using errcode = '42501'; end if;
  if p_state not in ('running', 'offline') then raise exception 'bad state' using errcode = '22023'; end if;
  select * into d from public.harness_devices where device = p_device for update;
  update public.harness_devices
     set beat_at = now(), state = p_state, controls = coalesce(p_controls, false),
         last_push_error = case when p_push_error is null then last_push_error when v_err = '' then null else v_err end,
         last_push_error_at = case when p_push_error is null then last_push_error_at
                                   when v_err = '' then null
                                   when v_err is distinct from d.last_push_error or d.last_push_error_at is null
                                        or d.last_push_error_at < coalesce(d.last_push_at, '-infinity'::timestamptz) then now()
                                   else last_push_error_at end
   where device = p_device
   returning * into d;
  return jsonb_build_object('now', now(), 'viewed_at', d.viewed_at, 'last_push_at', d.last_push_at,
                            'last_push_error', d.last_push_error, 'last_push_error_at', d.last_push_error_at);
end $$;

create or replace function public.harness_now() returns timestamptz
language sql stable set search_path = '' as $$ select now() $$;

grant select (last_push_at, last_push_error, last_push_error_at) on public.harness_devices to authenticated;
revoke all on function public.harness_beat(text, text, boolean, text), public.harness_now() from public, anon, authenticated;
grant execute on function public.harness_beat(text, text, boolean, text), public.harness_now() to authenticated;
