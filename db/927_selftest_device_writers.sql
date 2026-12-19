-- db/927_selftest_device_writers.sql: selftest of db/049 (each device's own agent login is its writer) as admin SQL. Rolls
-- everything back and reports "SELFTEST <n> of <n> passed (rolled back). Failures: none" as the error text, like 900-926.
-- Cases: A assignment (a device with one login gets it; with none, or only look-alikes, keeps its writer; a second run changes nothing);
-- X the login of device A cannot push, beat, take, recover, sweep or mark done for device B, and the shared homeos-agent no
-- longer writes for a device that has its own login; Y the login of device A does all of that for A; L a list part is
-- published when homeos-agent has a role on the list, refused when neither it nor the caller has one; G grants of the helpers.
-- Fixtures: H1 (household person, owner of the test devices), LA and LB (agent logins <shared local part>+st-dw-a@<shared
-- domain> and +st-dw-b@, built at run time from the live homeos-agent profile AG0's own address, never committed), LD1 and LD2
-- (look like st-dw-d's but have another domain or another local part). Devices st-dw-a, st-dw-b, st-dw-c (no login) and
-- st-dw-d (no matching login), all written by AG0 at first. Lists L1 (H1's, AG0 editor) and L3 (H1's, no agent).
-- Run after 049, 003, 011, the 012 policy block, 031, 035, 049 again and 900-926.

do $do$
declare
  h1 uuid := gen_random_uuid(); la uuid := gen_random_uuid(); lb uuid := gen_random_uuid();
  ld1 uuid := gen_random_uuid(); ld2 uuid := gen_random_uuid(); ag0 uuid;
  lp text; dom text; ea text; eb text; ed1 text; ed2 text;
  l1 uuid; l3 uuid; ts text := to_char(now(), 'YYYY-MM-DD--HH24-MI'); head jsonb; cb uuid; ca uuid;
begin
  select id into ag0 from public.profiles where handle = 'homeos-agent' and kind = 'agent';
  if ag0 is null then raise exception 'SELFTEST 0 of 1 passed (rolled back). Failures: no homeos-agent profile'; end if;
  select split_part(lower(email), '@', 1), split_part(lower(email), '@', 2) into lp, dom from public.profiles where id = ag0;
  if coalesce(lp, '') = '' or coalesce(dom, '') = '' then raise exception 'SELFTEST 0 of 1 passed (rolled back). Failures: homeos-agent has no email'; end if;
  ea := lp || '+st-dw-a@' || dom; eb := lp || '+st-dw-b@' || dom;
  ed1 := lp || '+st-dw-d@other.invalid'; ed2 := 'st-dw-other+st-dw-d@' || dom;

  execute $f$create function public._dw_as(p uuid) returns void language plpgsql as $b$
    begin reset role;
      if p is null then perform set_config('request.jwt.claims', '', true); set local role anon; return; end if;
      perform set_config('request.jwt.claims', json_build_object('sub', p, 'role', 'authenticated')::text, true);
      set local role authenticated; end $b$$f$;
  execute $f$create function public._dw(q text) returns text language plpgsql as $b$
    declare n int; v text;
    begin if q ~* '^\s*select' then execute q into v; return coalesce(v, 'null');
          else execute q; get diagnostics n = row_count; return 'ok:' || n; end if;
    exception when others then return 'ERR ' || sqlstate || ' ' || left(sqlerrm, 80); end $b$$f$;
  execute $f$create function public._dw_chk(p_tag text, p_got text, p_pat text) returns void language plpgsql as $b$
    begin perform set_config('dw.total', (coalesce(nullif(current_setting('dw.total', true), ''), '0')::int + 1)::text, true);
      if p_got is null or p_got not like p_pat then
        perform set_config('dw.nf', (coalesce(nullif(current_setting('dw.nf', true), ''), '0')::int + 1)::text, true);
        perform set_config('dw.f', coalesce(current_setting('dw.f', true), '') || p_tag || ' ' || coalesce(p_got, 'null') || '; ', true);
      end if; end $b$$f$;
  execute 'grant execute on function public._dw_as(uuid), public._dw(text), public._dw_chk(text, text, text) to authenticated, anon';
  perform set_config('dw.total', '0', true); perform set_config('dw.nf', '0', true); perform set_config('dw.f', '', true);

  -- ---------- fixtures ----------
  insert into ops.signup_allowlist (email_lower, kind, is_household) values
    ('st-dw-h1@example.invalid', 'human', true),
    (ea, 'agent', true), (eb, 'agent', true), (ed1, 'agent', true), (ed2, 'agent', true);
  insert into auth.users (id, email, aud, role, raw_app_meta_data) values
    (h1, 'st-dw-h1@example.invalid', 'authenticated', 'authenticated', '{"provider":"email","providers":["email"]}'),
    (la, ea, 'authenticated', 'authenticated', '{"provider":"email","providers":["email"]}'),
    (lb, eb, 'authenticated', 'authenticated', '{"provider":"email","providers":["email"]}'),
    (ld1, ed1, 'authenticated', 'authenticated', '{"provider":"email","providers":["email"]}'),
    (ld2, ed2, 'authenticated', 'authenticated', '{"provider":"email","providers":["email"]}');
  update public.profiles set handle = 'st-dw-' || left(id::text, 8) where id in (h1, la, lb, ld1, ld2);

  perform public._dw_as(h1);
  l1 := public.create_list('st-dw one', 'st-dw-one', true);
  l3 := public.create_list('st-dw three', 'st-dw-three', false);
  reset role; perform set_config('request.jwt.claims', '', true);
  insert into public.list_members (list_id, profile_id, role, added_by) values (l1, ag0, 'editor', h1) on conflict do nothing;
  delete from public.list_members where list_id = l3 and profile_id <> h1;
  insert into public.harness_devices (device, label, writer_id, owner_id) values
    ('st-dw-a', 'Test PC A', ag0, h1), ('st-dw-b', 'Test PC B', ag0, h1), ('st-dw-c', 'Test PC C', ag0, h1), ('st-dw-d', 'Test PC D', ag0, h1);
  head := jsonb_build_object('sessions', jsonb_build_object('master', 'master', 'do-l1-1', l1::text));

  -- ---------- A: assignment ----------
  perform public._dw_chk('A1 the assignment changes rows', (public.harness_assign_device_writers() >= 2)::text, 'true');
  perform public._dw_chk('A2 device A is written by its own login', (select (writer_id = la)::text from public.harness_devices where device = 'st-dw-a'), 'true');
  perform public._dw_chk('A3 device B is written by its own login', (select (writer_id = lb)::text from public.harness_devices where device = 'st-dw-b'), 'true');
  perform public._dw_chk('A4 a device with no login keeps its writer', (select (writer_id = ag0)::text from public.harness_devices where device = 'st-dw-c'), 'true');
  perform public._dw_chk('A5 a login with another domain or local part is not the device''s', (select (writer_id = ag0)::text from public.harness_devices where device = 'st-dw-d'), 'true');
  perform public._dw_chk('A6 a second run changes nothing', public.harness_assign_device_writers()::text, '0');

  -- a taken command on each device (admin insert)
  insert into public.harness_commands (device, run_ts, name, action, expect_state, idem_key, requested_by, state, taken_at)
  values ('st-dw-b', ts, 'master', 'stop', 'running', 'st-dw-cmd-b-1', h1, 'taken', now()) returning id into cb;
  insert into public.harness_commands (device, run_ts, name, action, expect_state, idem_key, requested_by, state, taken_at)
  values ('st-dw-a', ts, 'master', 'stop', 'running', 'st-dw-cmd-a-1', h1, 'taken', now()) returning id into ca;

  -- ---------- X: A's login cannot act for B ----------
  perform public._dw_as(la);
  perform public._dw_chk('X1 push for B', public._dw(format('select public.harness_push(%L, %L, 0, true, %L::jsonb, %L::jsonb)', 'st-dw-b', ts, head, '{}')), 'ERR 42501%');
  perform public._dw_chk('X2 beat for B', public._dw(format('select public.harness_beat(%L, %L, true)', 'st-dw-b', 'running')), 'ERR 42501%');
  perform public._dw_chk('X3 take for B', public._dw(format('select count(*) from public.harness_take(%L)', 'st-dw-b')), 'ERR 42501%');
  perform public._dw_chk('X4 recover for B', public._dw(format('select count(*) from public.harness_recover(%L)', 'st-dw-b')), 'ERR 42501%');
  perform public._dw_chk('X5 sweep for B', public._dw(format('select public.harness_sweep(%L)', 'st-dw-b')), 'ERR 42501%');
  perform public._dw_chk('X6 done for B''s command', public._dw(format('select public.harness_done(%L, %L, %L)', cb, 'done', 'x')), 'ERR 42501%');
  perform public._dw_as(ag0);
  perform public._dw_chk('X7 the shared homeos-agent no longer pushes for A', public._dw(format('select public.harness_push(%L, %L, 0, true, %L::jsonb, %L::jsonb)', 'st-dw-a', ts, head, '{}')), 'ERR 42501%');
  perform public._dw_chk('X8 the shared homeos-agent still writes for C', public._dw(format('select public.harness_beat(%L, %L, true)', 'st-dw-c', 'running')), 'null');

  -- ---------- Y: A's login acts for A; L: list parts ----------
  perform public._dw_as(la);
  perform public._dw_chk('Y1 push for A', public._dw(format('select public.harness_push(%L, %L, 0, true, %L::jsonb, %L::jsonb)', 'st-dw-a', ts, head,
    jsonb_build_object('household', jsonb_build_object('list_id', null, 'hash', 'h0', 'body', '{}'::jsonb)))), '1');
  perform public._dw_chk('Y2 beat for A', public._dw(format('select public.harness_beat(%L, %L, true)', 'st-dw-a', 'running')), 'null');
  perform public._dw_chk('Y3 take for A', public._dw(format('select count(*) from public.harness_take(%L)', 'st-dw-a')), '0');
  perform public._dw_chk('Y4 done for A''s command', public._dw(format('select public.harness_done(%L, %L, %L)', ca, 'done', 'ok')), '');
  perform public._dw_chk('Y5 sweep for A', public._dw(format('select public.harness_sweep(%L) ->> %L', 'st-dw-a', 'expired')), '0');
  perform public._dw_chk('L1 a part of a list homeos-agent may see', public._dw(format('select public.harness_push(%L, %L, 1, true, %L::jsonb, %L::jsonb)', 'st-dw-a', ts, head,
    jsonb_build_object('list:' || l1, jsonb_build_object('list_id', l1, 'hash', 'h1', 'body', '{}'::jsonb)))), '2');
  perform public._dw_chk('L2 a part of a list neither may see', public._dw(format('select public.harness_push(%L, %L, 2, true, %L::jsonb, %L::jsonb)', 'st-dw-a', ts, head,
    jsonb_build_object('list:' || l3, jsonb_build_object('list_id', l3, 'hash', 'h3', 'body', '{}'::jsonb)))), 'ERR 42501%');
  perform public._dw_chk('L3 a stale seq is still PT409', public._dw(format('select public.harness_push(%L, %L, 0, true, %L::jsonb, %L::jsonb)', 'st-dw-a', ts, head, '{}')), 'ERR PT409%');
  perform public._dw_as(lb);
  perform public._dw_chk('Y6 B''s login marks B''s command done', public._dw(format('select public.harness_done(%L, %L, %L)', cb, 'done', 'ok')), '');

  -- ---------- G: grants ----------
  perform public._dw_as(null); reset role;
  perform public._dw_chk('G1 helpers not executable by API roles',
    (has_function_privilege('authenticated', 'public.harness_assign_device_writers()', 'execute')
     or has_function_privilege('anon', 'public.harness_assign_device_writers()', 'execute')
     or has_function_privilege('authenticated', 'public.harness_list_ok(uuid)', 'execute'))::text, 'false');
  perform public._dw_chk('G2 harness_push still executable by authenticated',
    has_function_privilege('authenticated', 'public.harness_push(text, text, bigint, boolean, jsonb, jsonb, text[])', 'execute')::text, 'true');

  raise exception 'SELFTEST % of % passed (rolled back). Failures: %',
    current_setting('dw.total')::int - current_setting('dw.nf')::int,
    current_setting('dw.total'), coalesce(nullif(current_setting('dw.f'), ''), 'none');
end $do$;
