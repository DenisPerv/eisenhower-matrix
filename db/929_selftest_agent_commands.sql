-- db/929_selftest_agent_commands.sql: selftest of db/051 (agent commands, the remote service restart) as admin SQL. Rolls
-- everything back and reports "SELFTEST <n> of <n> passed (rolled back). Failures: none" as the error text, like 900-928.
-- Cases: S the allow-list seed (device writer logins only, re-runnable, never 'all'); Q requests (a person refused, an agent without
-- a right refused, a row as described, idempotent, a target off the list, the hourly limit, a silent device, the people's
-- harness_request refuses restart_service); T take (taken once, the right checked again); D done with result_json (size,
-- writer); R recover never returns a restart and marks it unknown; L a late result is accepted once, with json, within 30
-- minutes; V who reads the row; G grants.
-- Fixtures: H1 (household person), LA and LB (two agent logins, writers of devices st-ac-a and st-ac-b; in the household one
-- shared login writes both, the selftest uses two to tell requester from writer), AX (an agent with no right, not household). Device st-ac-c (written by LA) never beats.
-- Run after 051, 003, 011, the 012 policy block, 031, 035, 036, 049, 050, 051 again and 900-928.

do $do$
declare
  h1 uuid := gen_random_uuid(); la uuid := gen_random_uuid(); lb uuid := gen_random_uuid(); ax uuid := gen_random_uuid();
  c1 uuid; c2 uuid; cl uuid; ts text := to_char(now(), 'YYYY-MM-DD--HH24-MI');
begin
  execute $f$create function public._ac_as(p uuid) returns void language plpgsql as $b$
    begin reset role;
      if p is null then perform set_config('request.jwt.claims', '', true); set local role anon; return; end if;
      perform set_config('request.jwt.claims', json_build_object('sub', p, 'role', 'authenticated',
        'amr', json_build_array(json_build_object('method', 'password', 'timestamp', floor(extract(epoch from now())) - 60)))::text, true);
      set local role authenticated; end $b$$f$;
  execute $f$create function public._ac(q text) returns text language plpgsql as $b$
    declare n int; v text;
    begin if q ~* '^\s*select' then execute q into v; return coalesce(v, 'null');
          else execute q; get diagnostics n = row_count; return 'ok:' || n; end if;
    exception when others then return 'ERR ' || sqlstate || ' ' || left(sqlerrm, 80); end $b$$f$;
  execute $f$create function public._ac_chk(p_tag text, p_got text, p_pat text) returns void language plpgsql as $b$
    begin perform set_config('ac.total', (coalesce(nullif(current_setting('ac.total', true), ''), '0')::int + 1)::text, true);
      if p_got is null or p_got not like p_pat then
        perform set_config('ac.nf', (coalesce(nullif(current_setting('ac.nf', true), ''), '0')::int + 1)::text, true);
        perform set_config('ac.f', coalesce(current_setting('ac.f', true), '') || p_tag || ' ' || coalesce(p_got, 'null') || '; ', true);
      end if; end $b$$f$;
  execute 'grant execute on function public._ac_as(uuid), public._ac(text), public._ac_chk(text, text, text) to authenticated, anon';
  perform set_config('ac.total', '0', true); perform set_config('ac.nf', '0', true); perform set_config('ac.f', '', true);

  -- ---------- fixtures ----------
  insert into ops.signup_allowlist (email_lower, kind, is_household) values
    ('st-ac-h1@example.invalid', 'human', true),
    ('homeos-agent+st-ac-a@example.invalid', 'agent', true), ('homeos-agent+st-ac-b@example.invalid', 'agent', true),
    ('st-ac-ax@example.invalid', 'agent', false);
  insert into auth.users (id, email, aud, role, raw_app_meta_data) values
    (h1, 'st-ac-h1@example.invalid', 'authenticated', 'authenticated', '{"provider":"email","providers":["email"]}'),
    (la, 'homeos-agent+st-ac-a@example.invalid', 'authenticated', 'authenticated', '{"provider":"email","providers":["email"]}'),
    (lb, 'homeos-agent+st-ac-b@example.invalid', 'authenticated', 'authenticated', '{"provider":"email","providers":["email"]}'),
    (ax, 'st-ac-ax@example.invalid', 'authenticated', 'authenticated', '{"provider":"email","providers":["email"]}');
  update public.profiles set handle = 'st-ac-' || left(id::text, 8) where id in (h1, la, lb, ax);
  insert into public.harness_devices (device, label, writer_id, owner_id, beat_at, state, controls) values
    ('st-ac-a', 'Test PC A', la, h1, now(), 'running', false), ('st-ac-b', 'Test PC B', lb, h1, now(), 'running', false),
    ('st-ac-c', 'Test PC C', la, h1, null, 'offline', false);

  -- ---------- S: the allow-list ----------
  perform public._ac_chk('S1 the seed gives the two writer logins six services each', public.harness_seed_agent_rights()::text, '12');
  perform public._ac_chk('S2 a second seed adds nothing', public.harness_seed_agent_rights()::text, '0');
  perform public._ac_chk('S3 no right for an agent outside the pattern', (select count(*)::text from public.harness_agent_rights where login = ax), '0');
  perform public._ac_chk('S4 never all', public._ac(format($q$insert into public.harness_agent_rights values (%L, 'restart_service', 'all')$q$, la)), 'ERR 23514%');

  -- ---------- Q: requests ----------
  perform public._ac_as(h1);
  perform public._ac_chk('Q1 a person cannot use the agent RPC', public._ac($q$select (public.harness_agent_request('st-ac-b', 'restart_service', 'voice-server-staging', 'st-ac-h1-0001')).id$q$), 'ERR 42501%');
  perform public._ac_chk('Q2 a person''s button cannot restart', public._ac(format(
    $q$select (public.harness_request('st-ac-b', %L, 'restart_service', 'voice-server', null, null, null, 'service', null, 'st-ac-h1-0002')).id$q$, ts)), 'ERR 22023%');
  perform public._ac_as(ax);
  perform public._ac_chk('Q3 an agent without a right', public._ac($q$select (public.harness_agent_request('st-ac-b', 'restart_service', 'voice-server-staging', 'st-ac-ax-0001')).id$q$), 'ERR 42501%');
  perform public._ac_as(la);
  c1 := (public.harness_agent_request('st-ac-b', 'restart_service', 'voice-server-staging', 'st-ac-la-0001')).id;
  perform public._ac_chk('Q4 the row', (select state || '|' || name || '|' || expect_state || '|' || (requested_by = la) || '|' || (expires_at <= now() + interval '2 minutes')
                                          from public.harness_commands where id = c1), 'pending|voice-server-staging|service|true|true');
  perform public._ac_chk('Q5 the same idem gives the same row', ((public.harness_agent_request('st-ac-b', 'restart_service', 'voice-server-staging', 'st-ac-la-0001')).id = c1)::text, 'true');
  perform public._ac_chk('Q6 a target off the list', public._ac($q$select (public.harness_agent_request('st-ac-b', 'restart_service', 'pc-speaker', 'st-ac-la-0002')).id$q$), 'ERR 42501%');
  perform public._ac_chk('Q7 all is refused', public._ac($q$select (public.harness_agent_request('st-ac-b', 'restart_service', 'all', 'st-ac-la-0003')).id$q$), 'ERR 42501%');
  perform public._ac_chk('Q8 another action', public._ac($q$select (public.harness_agent_request('st-ac-b', 'stop', 'voice-server', 'st-ac-la-0004')).id$q$), 'ERR 22023%');
  perform public._ac_chk('Q9 a silent device', public._ac($q$select (public.harness_agent_request('st-ac-c', 'restart_service', 'voice-server', 'st-ac-la-0005')).id$q$), 'ERR 55000%');
  for i in 2..6 loop
    perform public.harness_agent_request('st-ac-b', 'restart_service', 'voice-server-staging', 'st-ac-la-1' || lpad(i::text, 3, '0'));
  end loop;
  perform public._ac_chk('Q10 the 7th in an hour', public._ac($q$select (public.harness_agent_request('st-ac-b', 'restart_service', 'voice-server-staging', 'st-ac-la-1007')).id$q$), 'ERR 54000%');
  perform public._ac_chk('Q11 another target is counted apart', public._ac($q$select (public.harness_agent_request('st-ac-b', 'restart_service', 'local-llm', 'st-ac-la-2001')).name$q$), 'local-llm');
  cl := (select id from public.harness_commands where requested_by = la and idem_key = 'st-ac-la-2001');

  -- ---------- T: take ----------
  reset role; perform set_config('request.jwt.claims', '', true);
  delete from public.harness_agent_rights where login = la and target = 'local-llm';
  perform public._ac_as(la);
  perform public._ac_chk('T1 another device''s writer cannot take', public._ac($q$select count(*) from public.harness_take('st-ac-b')$q$), 'ERR 42501%');
  perform public._ac_as(lb);
  perform public._ac_chk('T2 the writer takes the six restarts', public._ac($q$select count(*) from public.harness_take('st-ac-b')$q$), '6');
  perform public._ac_chk('T3 a request whose right was removed is refused when taken', (select state from public.harness_commands where id = cl), 'refused');
  perform public._ac_chk('T4 taken once', public._ac($q$select count(*) from public.harness_take('st-ac-b')$q$), '0');

  -- ---------- D: done ----------
  perform public._ac_chk('D1 done with result_json', public._ac(format($q$select public.harness_done(%L, 'done', 'restarted', '{"ok": true, "new": {"pid": 42}}'::jsonb)$q$, c1)), '');
  perform public._ac_chk('D2 the result is stored unchanged', (select state || '|' || (result_json -> 'new' ->> 'pid') from public.harness_commands where id = c1), 'done|42');
  c2 := (select id from public.harness_commands where requested_by = la and idem_key = 'st-ac-la-1002');
  perform public._ac_chk('D3 over 8 KB', public._ac(format($q$select public.harness_done(%L, 'done', 'x', jsonb_build_object('t', repeat('y', 9000)))$q$, c2)), 'ERR 54000%');
  perform public._ac_as(la);
  perform public._ac_chk('D4 not the writer', public._ac(format($q$select public.harness_done(%L, 'done', 'x', '{}'::jsonb)$q$, c2)), 'ERR 42501%');

  -- ---------- R: recover; L: late result ----------
  perform public._ac_as(lb);
  perform public._ac_chk('R1 recover returns no restart', public._ac($q$select count(*) from public.harness_recover('st-ac-b')$q$), '0');
  perform public._ac_chk('R2 the five taken restarts are unknown', (select count(*)::text from public.harness_commands where device = 'st-ac-b' and requested_by = la and state = 'unknown'), '5');
  perform public._ac_chk('L1 a late result with json is taken', public._ac(format($q$select public.harness_done(%L, 'done', 'from the new copy', '{"ok": true}'::jsonb)$q$, c2)), '');
  perform public._ac_chk('L2 only once', public._ac(format($q$select public.harness_done(%L, 'done', 'again', '{"ok": true}'::jsonb)$q$, c2)), 'ERR 22023%');
  c2 := (select id from public.harness_commands where requested_by = la and idem_key = 'st-ac-la-1003');
  perform public._ac_chk('L3 not without json', public._ac(format($q$select public.harness_done(%L, 'done', 'x', null)$q$, c2)), 'ERR 22023%');
  perform public._ac_chk('L4 not through the 3-argument done', public._ac(format($q$select public.harness_done(%L, 'done', 'x')$q$, c2)), 'ERR 22023%');
  reset role; perform set_config('request.jwt.claims', '', true);
  update public.harness_commands set taken_at = now() - interval '31 minutes' where id = c2;
  perform public._ac_as(lb);
  perform public._ac_chk('L5 not after 30 minutes', public._ac(format($q$select public.harness_done(%L, 'done', 'x', '{"ok": true}'::jsonb)$q$, c2)), 'ERR 22023%');

  -- ---------- V: who reads; G: grants ----------
  perform public._ac_as(la);
  perform public._ac_chk('V1 the requester reads its row and result', public._ac(format($q$select state || '|' || (result_json ->> 'ok') from public.harness_commands where id = %L$q$, c1)), 'done|true');
  perform public._ac_as(ax);
  perform public._ac_chk('V2 another agent reads nothing of it', public._ac(format($q$select count(*) from public.harness_commands where id = %L$q$, c1)), '0');
  perform public._ac_chk('G1 the allow-list is not readable', public._ac($q$select count(*) from public.harness_agent_rights$q$), 'ERR 42501%');
  reset role; perform set_config('request.jwt.claims', '', true);
  perform public._ac_chk('G2 grants', (has_function_privilege('authenticated', 'public.harness_seed_agent_rights()', 'execute')::text || '/'
                                      || has_function_privilege('anon', 'public.harness_agent_request(text, text, text, text)', 'execute')::text || '/'
                                      || has_function_privilege('authenticated', 'public.harness_agent_request(text, text, text, text)', 'execute')::text || '/'
                                      || has_function_privilege('authenticated', 'public.harness_done(uuid, text, text, jsonb)', 'execute')::text), 'false/false/true/true');

  raise exception 'SELFTEST % of % passed (rolled back). Failures: %',
    current_setting('ac.total')::int - current_setting('ac.nf')::int,
    current_setting('ac.total'), coalesce(nullif(current_setting('ac.f'), ''), 'none');
end $do$;
