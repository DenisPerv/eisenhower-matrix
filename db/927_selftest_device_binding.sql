-- db/927_selftest_device_binding.sql: selftest of db/049 (a harness device row bound to one PC by its machine id) as admin
-- SQL. Rolls everything back and reports "SELFTEST <n> of <n> passed (rolled back). Failures: none" as the error text, like
-- 900-926.
-- Cases: B binding (the first write with a machine id binds; the same id writes; another id, no id or a malformed id is
-- refused with PT423 / 22023; an unbound row with no id works and stays unbound; a login that is not the writer is still 42501);
-- R refusals recorded by the writer; P the owner's reset (an agent, another person and anon are refused; after it the next
-- write binds again); G grants.
-- Fixtures: H1 (household person, owner of the test devices), H2 (another person), AG (an agent login, writer of the devices),
-- AX (another agent login). Devices st-mb-a (bound in B), st-mb-b (never sent an id). Machine ids M1, M2 (64 hex).
-- Run after 049, 003, 011, the 012 policy block, 031, 035, 036, 038, 049 again and 900-926.

do $do$
declare
  h1 uuid := gen_random_uuid(); h2 uuid := gen_random_uuid(); ag uuid := gen_random_uuid(); ax uuid := gen_random_uuid();
  m1 text := repeat('a1', 32); m2 text := repeat('b2', 32);
begin
  execute $f$create function public._mb_as(p uuid, m text) returns void language plpgsql as $b$
    begin reset role;
      perform set_config('request.headers', case when m is null then '{}' else json_build_object('x-harness-machine', m)::text end, true);
      if p is null then perform set_config('request.jwt.claims', '', true); set local role anon; return; end if;
      perform set_config('request.jwt.claims', json_build_object('sub', p, 'role', 'authenticated')::text, true);
      set local role authenticated; end $b$$f$;
  execute $f$create function public._mb(q text) returns text language plpgsql as $b$
    declare n int; v text;
    begin if q ~* '^\s*select' then execute q into v; return coalesce(v, 'null');
          else execute q; get diagnostics n = row_count; return 'ok:' || n; end if;
    exception when others then return 'ERR ' || sqlstate || ' ' || left(sqlerrm, 80); end $b$$f$;
  execute $f$create function public._mb_chk(p_tag text, p_got text, p_pat text) returns void language plpgsql as $b$
    begin perform set_config('mb.total', (coalesce(nullif(current_setting('mb.total', true), ''), '0')::int + 1)::text, true);
      if p_got is null or p_got not like p_pat then
        perform set_config('mb.nf', (coalesce(nullif(current_setting('mb.nf', true), ''), '0')::int + 1)::text, true);
        perform set_config('mb.f', coalesce(current_setting('mb.f', true), '') || p_tag || ' ' || coalesce(p_got, 'null') || '; ', true);
      end if; end $b$$f$;
  execute 'grant execute on function public._mb_as(uuid, text), public._mb(text), public._mb_chk(text, text, text) to authenticated, anon';
  perform set_config('mb.total', '0', true); perform set_config('mb.nf', '0', true); perform set_config('mb.f', '', true);

  -- ---------- fixtures ----------
  insert into ops.signup_allowlist (email_lower, kind, is_household) values
    ('st-mb-h1@example.invalid', 'human', true), ('st-mb-h2@example.invalid', 'human', true),
    ('st-mb-ag@example.invalid', 'agent', true), ('st-mb-ax@example.invalid', 'agent', true);
  insert into auth.users (id, email, aud, role, raw_app_meta_data) values
    (h1, 'st-mb-h1@example.invalid', 'authenticated', 'authenticated', '{"provider":"email","providers":["email"]}'),
    (h2, 'st-mb-h2@example.invalid', 'authenticated', 'authenticated', '{"provider":"email","providers":["email"]}'),
    (ag, 'st-mb-ag@example.invalid', 'authenticated', 'authenticated', '{"provider":"email","providers":["email"]}'),
    (ax, 'st-mb-ax@example.invalid', 'authenticated', 'authenticated', '{"provider":"email","providers":["email"]}');
  update public.profiles set handle = 'st-mb-' || left(id::text, 8) where id in (h1, h2, ag, ax);
  insert into public.harness_devices (device, label, writer_id, owner_id) values
    ('st-mb-a', 'Test PC A', ag, h1), ('st-mb-b', 'Test PC B', ag, h1);

  -- ---------- B: binding ----------
  perform public._mb_as(ag, null);
  perform public._mb_chk('B1 an unbound row and no id: the beat works', public._mb($q$select public.harness_beat('st-mb-b', 'running', true)$q$), 'null');
  reset role;
  perform public._mb_chk('B2 and the row stays unbound', (select coalesce(machine_id, 'none') from public.harness_devices where device = 'st-mb-b'), 'none');
  perform public._mb_as(ag, m1);
  perform public._mb_chk('B3 the first write with an id works', public._mb($q$select public.harness_beat('st-mb-a', 'running', true)$q$), 'null');
  reset role;
  perform public._mb_chk('B4 and binds the row to it', (select (machine_id = m1 and machine_bound_at is not null)::text from public.harness_devices where device = 'st-mb-a'), 'true');
  perform public._mb_as(ag, upper(m1));
  perform public._mb_chk('B5 the same id (any case) writes again', public._mb($q$select public.harness_beat('st-mb-a', 'running', true)$q$), 'null');
  perform public._mb_as(ag, m2);
  perform public._mb_chk('B6 another id is refused with PT423', public._mb($q$select public.harness_beat('st-mb-a', 'running', true)$q$), 'ERR PT423%');
  perform public._mb_chk('B7 also for a push', public._mb($q$select public.harness_push('st-mb-a', to_char(now(), 'YYYY-MM-DD--HH24-MI'), 0, true, '{}'::jsonb, '{}'::jsonb)$q$), 'ERR PT423%');
  perform public._mb_chk('B8 also for take', public._mb($q$select count(*) from public.harness_take('st-mb-a')$q$), 'ERR PT423%');
  perform public._mb_as(ag, null);
  perform public._mb_chk('B9 no id on a bound row is refused', public._mb($q$select public.harness_beat('st-mb-a', 'running', true)$q$), 'ERR PT423%');
  perform public._mb_as(ag, 'not-a-machine-id');
  perform public._mb_chk('B10 a malformed id is 22023', public._mb($q$select public.harness_beat('st-mb-a', 'running', true)$q$), 'ERR 22023%');
  perform public._mb_as(ax, m1);
  perform public._mb_chk('B11 another login with the right id is still not the writer', public._mb($q$select public.harness_beat('st-mb-a', 'running', true)$q$), 'ERR 42501%');
  reset role;
  perform public._mb_chk('B12 a refused write changed nothing', (select (machine_id = m1)::text from public.harness_devices where device = 'st-mb-a'), 'true');

  -- ---------- R: the writer records a refusal ----------
  perform public._mb_as(ag, m2);
  perform public._mb_chk('R1 recorded', public._mb($q$select public.harness_machine_refused('st-mb-a')$q$), '1');
  perform public._mb_chk('R2 counted', public._mb($q$select public.harness_machine_refused('st-mb-a')$q$), '2');
  perform public._mb_as(ag, m1);
  perform public._mb_chk('R3 the bound machine records nothing', public._mb($q$select public.harness_machine_refused('st-mb-a')$q$), '0');
  perform public._mb_as(ax, m2);
  perform public._mb_chk('R4 only the writer records', public._mb($q$select public.harness_machine_refused('st-mb-a')$q$), 'ERR 42501%');
  reset role;
  perform public._mb_chk('R5 the row holds the refused id', (select (machine_refused = m2 and machine_refused_n = 2 and machine_refused_at is not null)::text from public.harness_devices where device = 'st-mb-a'), 'true');

  -- ---------- P: the owner's reset ----------
  perform public._mb_as(ag, m1);
  perform public._mb_chk('P1 an agent cannot reset', public._mb($q$select public.harness_reset_machine('st-mb-a')$q$), 'ERR 42501%');
  perform public._mb_as(h2, null);
  perform public._mb_chk('P2 another person cannot reset', public._mb($q$select public.harness_reset_machine('st-mb-a')$q$), 'ERR 42501%');
  perform public._mb_as(null, null);
  perform public._mb_chk('P3 anon cannot reset', public._mb($q$select public.harness_reset_machine('st-mb-a')$q$), 'ERR 42501%');
  perform public._mb_as(h1, null);
  perform public._mb_chk('P4 the owner resets', public._mb($q$select public.harness_reset_machine('st-mb-a')$q$), 'true');
  perform public._mb_chk('P5 a second reset finds nothing', public._mb($q$select public.harness_reset_machine('st-mb-a')$q$), 'false');
  reset role;
  perform public._mb_chk('P6 the row is clear', (select (machine_id is null and machine_refused is null and machine_refused_n = 0)::text from public.harness_devices where device = 'st-mb-a'), 'true');
  perform public._mb_as(ag, m2);
  perform public._mb_chk('P7 the next write binds again', public._mb($q$select public.harness_beat('st-mb-a', 'running', true)$q$), 'null');
  reset role;
  perform public._mb_chk('P8 to the new id', (select (machine_id = m2)::text from public.harness_devices where device = 'st-mb-a'), 'true');

  -- ---------- G: grants ----------
  perform set_config('request.jwt.claims', '', true); perform set_config('request.headers', '', true);
  perform public._mb_chk('G1 grants', (has_function_privilege('authenticated', 'public.harness_caller_machine()', 'execute')::text || '/'
                                      || has_function_privilege('authenticated', 'public.harness_is_writer(text)', 'execute')::text || '/'
                                      || has_function_privilege('anon', 'public.harness_reset_machine(text)', 'execute')::text || '/'
                                      || has_function_privilege('authenticated', 'public.harness_reset_machine(text)', 'execute')::text || '/'
                                      || has_function_privilege('authenticated', 'public.harness_machine_refused(text)', 'execute')::text || '/'
                                      || has_column_privilege('authenticated', 'public.harness_devices', 'machine_id', 'select')::text), 'false/false/false/true/true/false');

  raise exception 'SELFTEST % of % passed (rolled back). Failures: %',
    current_setting('mb.total')::int - current_setting('mb.nf')::int,
    current_setting('mb.total'), coalesce(nullif(current_setting('mb.f'), ''), 'none');
end $do$;
