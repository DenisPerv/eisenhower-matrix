-- db/051_harness_agent_commands.sql: agent commands for the harness, the remote service restart (HomeOS harness wave 3, W3-3db,
-- ask-first A6, 2026-12-18). A harness session on one PC asks the other PC (or its own publisher) to restart one service; the
-- PC's publisher takes the command, hands it to the control-panel watcher through a request file and reports the watcher's
-- result file back (HomeOS references/homeos/harness-autonomy/harness-page--plan-rows-v3.md, section 4).
--   * harness_commands.action also takes 'restart_service'. Such a row keeps the service in name and 'service' in expect_state
--     (the existing checks need both), has no note, payload or base_hash, and a run_ts of the minute it was asked.
--   * result_json jsonb (8 KB at most) holds the PC's result unchanged: the watcher's result file.
--   * harness_agent_rights (login, action, target): the allow-list, no API role may read or write it. Seeded by
--     harness_seed_agent_rights(): every device's own agent login (049's "homeos-agent+<device>@" pattern) may ask
--     restart_service for voice-server, voice-server-staging, telegram-server, local-llm, devices-agent and harness-web.
--     Never 'all': a restart of every service stays a person's tap.
--   * harness_agent_request(p_device, p_action, p_target, p_idem): security definer, for an agent login (profiles.kind agent)
--     with a rights row only; a person is refused (42501). The device must be beating (55000 when silent, like a button; the
--     remote-control switch of the page's buttons does not apply). At most 6 requests per device and target in an hour and
--     10 waiting per device (54000). The same p_idem again returns the same row. Expiry 2 minutes as for every command.
--     The requester reads its own row by id (the select policy lets a login read what it requested).
--   * harness_take checks a restart_service again against the allow-list (the requester must still hold its right); other
--     actions keep harness_right.
--   * harness_done(p_id, p_state, p_result, p_result_json) is a new overload: as before, plus result_json. It also takes a
--     restart_service that harness_recover marked unknown, once, within 30 minutes of its take: the publisher that restarted
--     itself reports the watcher's result from its new copy.
--   * harness_recover never returns a taken restart_service: it marks it unknown at once, so a restart is never run twice;
--     the requester re-reads the row by id and decides (late result: see harness_done).
-- PT409 for a stale push is 050's (W3-2db). Re-run 031, then 035, 049, 050 and this file, after 003. Additive and re-runnable.
-- Rollback: 051_down_harness_agent_commands.sql. Selftest: 929_selftest_agent_commands.sql.

-- ---------- table changes ----------

do $$
declare c text;
begin
  for c in select con.conname from pg_constraint con
            where con.conrelid = 'public.harness_commands'::regclass and con.contype = 'c'
              and pg_get_constraintdef(con.oid) ~ 'takeover' and pg_get_constraintdef(con.oid) ~ 'release'
  loop
    execute format('alter table public.harness_commands drop constraint %I', c);
  end loop;
end $$;
alter table public.harness_commands add constraint harness_commands_action_check
  check (action in ('stop', 'continue', 'takeover', 'release', 'limits', 'restart_service'));
alter table public.harness_commands add column if not exists result_json jsonb
  check (result_json is null or octet_length(result_json::text) <= 8192);

create table if not exists public.harness_agent_rights (
  login   uuid not null references public.profiles(id) on delete cascade,
  action  text not null check (action in ('restart_service')),
  target  text not null check (target ~ '^[a-z0-9][a-z0-9-]{0,39}$' and target <> 'all'),
  primary key (login, action, target)
);
alter table public.harness_agent_rights enable row level security;
revoke all on public.harness_agent_rights from public, anon, authenticated;

-- every device's own agent login may restart the named services; returns how many rights were added
create or replace function public.harness_seed_agent_rights() returns int
language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  insert into public.harness_agent_rights (login, action, target)
  select distinct p.id, 'restart_service', t
    from public.harness_devices d
    join public.profiles p on p.kind = 'agent'
                          and split_part(lower(coalesce(p.email, '')), '@', 1) = 'homeos-agent+' || lower(d.device)
   cross join unnest(array['voice-server', 'voice-server-staging', 'telegram-server', 'local-llm', 'devices-agent', 'harness-web']) as t
  on conflict do nothing;
  get diagnostics n = row_count;
  return n;
end $$;

-- ---------- the agent: request ----------

create or replace function public.harness_agent_request(p_device text, p_action text, p_target text, p_idem text) returns public.harness_commands
language plpgsql security definer set search_path = '' as $$
declare me uuid := auth.uid(); c public.harness_commands; d public.harness_devices;
begin
  if me is null or not exists (select 1 from public.profiles p where p.id = me and p.kind = 'agent') then
    raise exception 'agent logins only' using errcode = '42501';
  end if;
  if p_idem is null or p_idem !~ '^[A-Za-z0-9_-]{8,64}$' then raise exception 'p_idem is required' using errcode = '22023'; end if;
  select * into c from public.harness_commands where requested_by = me and idem_key = p_idem;
  if found then return c; end if;
  if p_action is distinct from 'restart_service' then raise exception 'bad action' using errcode = '22023'; end if;
  if p_target is null or p_target !~ '^[a-z0-9][a-z0-9-]{0,39}$' then raise exception 'bad target' using errcode = '22023'; end if;
  if not exists (select 1 from public.harness_agent_rights r where r.login = me and r.action = p_action and r.target = p_target) then
    raise exception '% % is not on this login''s allow-list', p_action, p_target using errcode = '42501';
  end if;
  select * into d from public.harness_devices where device = p_device;
  if not found then raise exception 'no such device' using errcode = '22023'; end if;
  if d.beat_at is null or d.beat_at < now() - interval '3 minutes' or d.state <> 'running' then
    raise exception '% is silent', d.label using errcode = '55000';
  end if;
  if (select count(*) from public.harness_commands where device = p_device and state = 'pending' and expires_at > now()) >= 10 then
    raise exception 'too many commands waiting for %', d.label using errcode = '54000';
  end if;
  if (select count(*) from public.harness_commands where device = p_device and action = p_action and name = p_target
         and created_at > now() - interval '1 hour') >= 6 then
    raise exception 'at most 6 % of % an hour on %', p_action, p_target, d.label using errcode = '54000';
  end if;
  insert into public.harness_commands (device, run_ts, name, action, expect_state, idem_key, requested_by)
  values (p_device, to_char(now(), 'YYYY-MM-DD--HH24-MI'), p_target, p_action, 'service', p_idem, me)
  on conflict (requested_by, idem_key) do nothing
  returning * into c;
  if c.id is null then select * into c from public.harness_commands where requested_by = me and idem_key = p_idem; end if;
  return c;
end $$;

-- ---------- the PC: take, done, recover ----------

-- 031's take; a restart_service is checked against the allow-list instead of harness_right
create or replace function public.harness_take(p_device text) returns setof public.harness_commands
language plpgsql security definer set search_path = '' as $$
declare c public.harness_commands; why text;
begin
  if not public.harness_is_writer(p_device) then raise exception 'not the writer of this device' using errcode = '42501'; end if;
  update public.harness_commands set state = 'expired' where device = p_device and state = 'pending' and expires_at <= now();
  for c in select * from public.harness_commands where device = p_device and state = 'pending' order by created_at for update skip locked loop
    if c.action = 'restart_service' then
      why := case when exists (select 1 from public.harness_agent_rights r join public.profiles p on p.id = r.login and p.kind = 'agent'
                                where r.login = c.requested_by and r.action = c.action and r.target = c.name)
                  then null else 'the requester no longer may restart ' || c.name end;
    else
      why := public.harness_right(c.requested_by, c.device, c.run_ts, c.name, c.action, c.scope_list_id);
    end if;
    if why is not null then
      update public.harness_commands set state = 'refused', result = 'refused when taken: ' || why where id = c.id;
      continue;
    end if;
    update public.harness_commands set state = 'taken', taken_at = now() where id = c.id and state = 'pending' returning * into c;
    if found then return next c; end if;
  end loop;
end $$;

create or replace function public.harness_done(p_id uuid, p_state text, p_result text, p_result_json jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare v_dev text;
begin
  if p_state not in ('done', 'refused', 'unknown') then raise exception 'bad state' using errcode = '22023'; end if;
  if p_result_json is not null and octet_length(p_result_json::text) > 8192 then raise exception 'result_json over 8 KB' using errcode = '54000'; end if;
  select device into v_dev from public.harness_commands where id = p_id;
  if v_dev is null or not public.harness_is_writer(v_dev) then raise exception 'not the writer of this device' using errcode = '42501'; end if;
  update public.harness_commands set state = p_state, result = left(p_result, 2000), result_json = p_result_json
   where id = p_id
     and (state = 'taken'
          or (state = 'unknown' and action = 'restart_service' and result_json is null and p_result_json is not null
              and taken_at > now() - interval '30 minutes'));
  if not found then raise exception 'not a taken command' using errcode = '22023'; end if;
end $$;

-- 031's recover; a taken restart_service is never returned to run again: it becomes unknown at once
create or replace function public.harness_recover(p_device text) returns setof public.harness_commands
language plpgsql security definer set search_path = '' as $$
begin
  if not public.harness_is_writer(p_device) then raise exception 'not the writer of this device' using errcode = '42501'; end if;
  update public.harness_commands set state = 'unknown', result = 'the PC restarted while carrying it out: read the result by id'
   where device = p_device and state = 'taken' and action = 'restart_service';
  update public.harness_commands set state = 'unknown', result = 'the PC stopped while carrying it out: look at the session'
   where device = p_device and state = 'taken'
     and (action in ('continue', 'takeover') or taken_at is null or taken_at <= now() - interval '5 minutes');
  return query select * from public.harness_commands where device = p_device and state = 'taken' and action in ('stop', 'release', 'limits') order by created_at;
end $$;

-- ---------- grants and seed ----------

revoke all on function public.harness_seed_agent_rights(), public.harness_agent_request(text, text, text, text),
  public.harness_done(uuid, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.harness_agent_request(text, text, text, text), public.harness_done(uuid, text, text, jsonb) to authenticated;

select public.harness_seed_agent_rights();
