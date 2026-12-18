-- db/051_down_harness_agent_commands.sql: rollback of 051_harness_agent_commands.sql. Deletes every restart_service command
-- (they last minutes; the action check cannot come back while one exists), puts 031's harness_take and harness_recover back,
-- drops the 4-argument harness_done, harness_agent_request, harness_seed_agent_rights, the allow-list table and result_json,
-- and restores the 031 action check. Idempotent. After it: 003, 011, the 012 policy block, 031, 035, 049, 050 and the
-- selftests (929 then fails by design).

delete from public.harness_commands where action = 'restart_service';

create or replace function public.harness_take(p_device text) returns setof public.harness_commands
language plpgsql security definer set search_path = '' as $$
declare c public.harness_commands; why text;
begin
  if not public.harness_is_writer(p_device) then raise exception 'not the writer of this device' using errcode = '42501'; end if;
  update public.harness_commands set state = 'expired' where device = p_device and state = 'pending' and expires_at <= now();
  for c in select * from public.harness_commands where device = p_device and state = 'pending' order by created_at for update skip locked loop
    why := public.harness_right(c.requested_by, c.device, c.run_ts, c.name, c.action, c.scope_list_id);
    if why is not null then
      update public.harness_commands set state = 'refused', result = 'refused when taken: ' || why where id = c.id;
      continue;
    end if;
    update public.harness_commands set state = 'taken', taken_at = now() where id = c.id and state = 'pending' returning * into c;
    if found then return next c; end if;
  end loop;
end $$;

create or replace function public.harness_recover(p_device text) returns setof public.harness_commands
language plpgsql security definer set search_path = '' as $$
begin
  if not public.harness_is_writer(p_device) then raise exception 'not the writer of this device' using errcode = '42501'; end if;
  update public.harness_commands set state = 'unknown', result = 'the PC stopped while carrying it out: look at the session'
   where device = p_device and state = 'taken'
     and (action in ('continue', 'takeover') or taken_at is null or taken_at <= now() - interval '5 minutes');
  return query select * from public.harness_commands where device = p_device and state = 'taken' and action in ('stop', 'release', 'limits') order by created_at;
end $$;

drop function if exists public.harness_done(uuid, text, text, jsonb);
drop function if exists public.harness_agent_request(text, text, text, text);
drop function if exists public.harness_seed_agent_rights();
drop table if exists public.harness_agent_rights;
alter table public.harness_commands drop column if exists result_json;
alter table public.harness_commands drop constraint if exists harness_commands_action_check;
alter table public.harness_commands add constraint harness_commands_action_check
  check (action in ('stop', 'continue', 'takeover', 'release', 'limits'));
