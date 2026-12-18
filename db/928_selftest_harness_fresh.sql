-- db/928_selftest_harness_fresh.sql: selftest of db/050 (database time in the beat, the last push stored, PT409) as admin SQL.
-- Rolls everything back and reports "SELFTEST <n> of <n> passed (rolled back). Failures: none" as the error text, like 900-927.
-- Cases: F1-F3 the new beat answers the database time and the device's push columns; F4-F9 a successful push sets last_push_at,
-- a reported failure is stored and stamped, the same failure again keeps its stamp, a failure after a new push is stamped again,
-- null keeps, '' clears, 500 characters at most; F10 the 3-argument beat still answers viewed_at; F11 another device's writer is
-- refused; F12 a stale push is PT409; F13 no harness function raises 40001; R1-R3 readers: household and guest read the new
-- columns, anon nothing, harness_now for a signed-in login only.
-- Fixtures: H1 (household person), AG and AG2 (agents, writers of two test devices), G (a whitelisted guest of H1's list).
-- Run after 050, 003, 011, the 012 policy block, 031, 035, 049, 050 again and 900-927.

do $do$
declare
  h1 uuid := gen_random_uuid(); ag uuid := gen_random_uuid(); ag2 uuid := gen_random_uuid(); g uuid := gen_random_uuid();
  l1 uuid; ts text := to_char(now(), 'YYYY-MM-DD--HH24-MI'); head jsonb := '{"sessions": {"master": "master"}}'; t1 text;
begin
  execute $f$create function public._fr_as(p uuid) returns void language plpgsql as $b$
    begin reset role;
      if p is null then perform set_config('request.jwt.claims', '', true); set local role anon; return; end if;
      perform set_config('request.jwt.claims', json_build_object('sub', p, 'role', 'authenticated')::text, true);
      set local role authenticated; end $b$$f$;
  execute $f$create function public._fr(q text) returns text language plpgsql as $b$
    declare n int; v text;
    begin if q ~* '^\s*select' then execute q into v; return coalesce(v, 'null');
          else execute q; get diagnostics n = row_count; return 'ok:' || n; end if;
    exception when others then return 'ERR ' || sqlstate || ' ' || left(sqlerrm, 80); end $b$$f$;
  execute $f$create function public._fr_chk(p_tag text, p_got text, p_pat text) returns void language plpgsql as $b$
    begin perform set_config('fr.total', (coalesce(nullif(current_setting('fr.total', true), ''), '0')::int + 1)::text, true);
      if p_got is null or p_got not like p_pat then
        perform set_config('fr.nf', (coalesce(nullif(current_setting('fr.nf', true), ''), '0')::int + 1)::text, true);
        perform set_config('fr.f', coalesce(current_setting('fr.f', true), '') || p_tag || ' ' || coalesce(p_got, 'null') || '; ', true);
      end if; end $b$$f$;
  execute 'grant execute on function public._fr_as(uuid), public._fr(text), public._fr_chk(text, text, text) to authenticated, anon';
  perform set_config('fr.total', '0', true); perform set_config('fr.nf', '0', true); perform set_config('fr.f', '', true);

  -- ---------- fixtures ----------
  insert into ops.signup_allowlist (email_lower, kind, is_household) values
    ('st-fr-h1@example.invalid', 'human', true), ('st-fr-ag@example.invalid', 'agent', false), ('st-fr-ag2@example.invalid', 'agent', false);
  insert into auth.users (id, email, aud, role, raw_app_meta_data) values
    (h1, 'st-fr-h1@example.invalid', 'authenticated', 'authenticated', '{"provider":"email","providers":["email"]}'),
    (ag, 'st-fr-ag@example.invalid', 'authenticated', 'authenticated', '{"provider":"email","providers":["email"]}'),
    (ag2, 'st-fr-ag2@example.invalid', 'authenticated', 'authenticated', '{"provider":"email","providers":["email"]}');
  insert into auth.users (id, email, aud, role, raw_app_meta_data, raw_user_meta_data) values
    (g, 'st-fr-g@example.invalid', 'authenticated', 'authenticated', '{"provider":"google","providers":["google"]}', '{"full_name":"Guest G"}');
  insert into auth.identities (id, user_id, provider_id, provider, identity_data) values
    (gen_random_uuid(), g, 'st-fr-sub-g', 'google', json_build_object('sub', 'st-fr-sub-g', 'email', 'st-fr-g@example.invalid', 'email_verified', true));
  update public.profiles set handle = 'st-fr-' || left(id::text, 8) where id in (h1, ag, ag2, g);
  perform public._fr_as(h1);
  l1 := public.create_list('st-fr one', 'st-fr-one', false);
  reset role; perform set_config('request.jwt.claims', '', true);
  insert into public.list_members (list_id, profile_id, role, added_by) values (l1, g, 'viewer', h1) on conflict do nothing;
  insert into public.harness_devices (device, label, writer_id, owner_id) values
    ('st-fr-dev1', 'Test PC 1', ag, h1), ('st-fr-dev2', 'Test PC 2', ag2, h1);

  -- ---------- F: the writer ----------
  perform public._fr_as(ag);
  perform public._fr_chk('F1 the new beat answers the database time', public._fr(format(
    $q$select abs(extract(epoch from (public.harness_beat(%L, 'running', true, null) ->> 'now')::timestamptz - now())) < 5$q$, 'st-fr-dev1')), 'true');
  perform public._fr_chk('F2 no push yet', public._fr(format($q$select coalesce(public.harness_beat(%L, 'running', true, null) ->> 'last_push_at', 'none')$q$, 'st-fr-dev1')), 'none');
  perform public._fr_chk('F3 a push', public._fr(format('select public.harness_push(%L, %L, 0, true, %L::jsonb, %L::jsonb)', 'st-fr-dev1', ts, head,
    jsonb_build_object('household', jsonb_build_object('list_id', null, 'hash', 'h0', 'body', '{}'::jsonb)))), '1');
  perform public._fr_chk('F4 the push is stored', public._fr(format($q$select (public.harness_beat(%L, 'running', true, null) ->> 'last_push_at')::timestamptz = now()$q$, 'st-fr-dev1')), 'true');
  perform public._fr_chk('F5 a failure is stored and stamped', public._fr(format(
    $q$select (b ->> 'last_push_error') || '|' || ((b ->> 'last_push_error_at') is not null) from public.harness_beat(%L, 'running', true, 'HTTP 503 timeout') b$q$, 'st-fr-dev1')), 'HTTP 503 timeout|true');
  reset role; perform set_config('request.jwt.claims', '', true);
  update public.harness_devices set last_push_error_at = now() - interval '1 minute', last_push_at = now() - interval '2 minutes' where device = 'st-fr-dev1';
  perform public._fr_as(ag);
  perform public._fr_chk('F6 the same failure keeps its stamp', public._fr(format(
    $q$select (b ->> 'last_push_error_at')::timestamptz < now() from public.harness_beat(%L, 'running', true, 'HTTP 503 timeout') b$q$, 'st-fr-dev1')), 'true');
  reset role; perform set_config('request.jwt.claims', '', true);
  update public.harness_devices set last_push_at = now() - interval '10 seconds' where device = 'st-fr-dev1';
  perform public._fr_as(ag);
  perform public._fr_chk('F7 the same failure after a newer push is stamped again', public._fr(format(
    $q$select (b ->> 'last_push_error_at')::timestamptz = now() from public.harness_beat(%L, 'running', true, 'HTTP 503 timeout') b$q$, 'st-fr-dev1')), 'true');
  perform public._fr_chk('F8 null keeps, empty clears', public._fr(format(
    $q$select (public.harness_beat(%L, 'running', true, null) ->> 'last_push_error') || '|' || coalesce(public.harness_beat(%L, 'running', true, '') ->> 'last_push_error', 'cleared')$q$, 'st-fr-dev1', 'st-fr-dev1')), 'HTTP 503 timeout|cleared');
  perform public._fr_chk('F9 500 characters at most', public._fr(format(
    $q$select length(public.harness_beat(%L, 'running', true, %L) ->> 'last_push_error')$q$, 'st-fr-dev1', repeat('e', 900))), '500');
  perform public._fr_chk('F10 the 3-argument beat still answers', public._fr(format($q$select coalesce(public.harness_beat(%L, 'running', true)::text, 'null')$q$, 'st-fr-dev1')), 'null');
  perform public._fr_chk('F11 another device''s writer', public._fr(format($q$select public.harness_beat(%L, 'running', true, null)$q$, 'st-fr-dev2')), 'ERR 42501%');
  perform public._fr_chk('F12 a stale push is PT409', public._fr(format('select public.harness_push(%L, %L, 0, true, %L::jsonb, %L::jsonb)', 'st-fr-dev1', ts, head, '{}')), 'ERR PT409%');
  reset role; perform set_config('request.jwt.claims', '', true);
  perform public._fr_chk('F13 no harness function raises 40001', (select coalesce(string_agg(p.proname, ','), 'none') from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                                                                   where n.nspname = 'public' and p.proname like 'harness\_%' and p.prosrc ~ '''40001'''), 'none');

  -- ---------- R: readers ----------
  perform public._fr_as(h1);
  perform public._fr_chk('R1 household reads the push columns', public._fr(
    $q$select (last_push_at is not null)::text || '|' || coalesce(last_push_error, 'e') from public.harness_devices where device = 'st-fr-dev1'$q$), 'true|e%');
  perform public._fr_chk('R2 harness_now for a signed-in reader', public._fr($q$select (public.harness_now() = now())::text$q$), 'true');
  perform public._fr_as(g);
  perform public._fr_chk('R3 a guest reads the push columns', public._fr(
    $q$select count(*) from public.harness_devices where device = 'st-fr-dev1' and last_push_at is not null$q$), '1');
  perform public._fr_as(null);
  perform public._fr_chk('R4 anon reads nothing', public._fr($q$select last_push_at from public.harness_devices limit 1$q$), 'ERR 42501%');
  perform public._fr_chk('R5 anon has no harness_now', public._fr($q$select public.harness_now()$q$), 'ERR 42501%');

  raise exception 'SELFTEST % of % passed (rolled back). Failures: %',
    current_setting('fr.total')::int - current_setting('fr.nf')::int,
    current_setting('fr.total'), coalesce(nullif(current_setting('fr.f'), ''), 'none');
end $do$;
