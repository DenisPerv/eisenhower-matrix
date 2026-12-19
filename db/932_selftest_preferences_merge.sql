-- db/932_selftest_preferences_merge.sql: selftest of db/054 (preferences are written by key) as admin SQL. Rolls everything back and
-- reports "SELFTEST <n> of <n> passed (rolled back). Failures: none" as the error text, like 900-931.
-- Cases: M merge semantics (a new row, a second key, a removal, a key this test never names stays, the version moves on);
-- O own row only (another person's merge makes their own row and leaves mine); R refusals (harness, a bad app, a patch that is not an
-- object, not signed in, anon may not run it). Fixtures: H1 and H2 (household people). Run after 054, 003, 011, the 012 policy block.

do $do$
declare
  h1 uuid := gen_random_uuid(); h2 uuid := gen_random_uuid();
begin
  execute $f$create function public._pm_as(p uuid) returns void language plpgsql as $b$
    begin reset role;
      if p is null then perform set_config('request.jwt.claims', '', true); return; end if;
      perform set_config('request.jwt.claims', json_build_object('sub', p, 'role', 'authenticated',
        'amr', json_build_array(json_build_object('method', 'password', 'timestamp', floor(extract(epoch from now())) - 60)))::text, true);
      set local role authenticated; end $b$$f$;
  execute $f$create function public._pm(q text) returns text language plpgsql as $b$
    declare n int; v text;
    begin if q ~* '^\s*select' then execute q into v; return coalesce(v, 'null');
          else execute q; get diagnostics n = row_count; return 'ok:' || n; end if;
    exception when others then return 'ERR ' || sqlstate || ' ' || left(sqlerrm, 80); end $b$$f$;
  execute $f$create function public._pm_chk(p_tag text, p_got text, p_pat text) returns void language plpgsql as $b$
    begin perform set_config('pm.total', (coalesce(nullif(current_setting('pm.total', true), ''), '0')::int + 1)::text, true);
      if p_got is null or p_got not like p_pat then
        perform set_config('pm.nf', (coalesce(nullif(current_setting('pm.nf', true), ''), '0')::int + 1)::text, true);
        perform set_config('pm.f', coalesce(current_setting('pm.f', true), '') || p_tag || ' ' || coalesce(p_got, 'null') || '; ', true);
      end if; end $b$$f$;
  execute 'grant execute on function public._pm_as(uuid), public._pm(text), public._pm_chk(text, text, text) to authenticated';
  perform set_config('pm.total', '0', true); perform set_config('pm.nf', '0', true); perform set_config('pm.f', '', true);

  -- ---------- fixtures (admin) ----------
  insert into ops.signup_allowlist (email_lower, kind, is_household) values
    ('st-pm-h1@example.invalid', 'human', true), ('st-pm-h2@example.invalid', 'human', true);
  insert into auth.users (id, email, aud, role, raw_app_meta_data) values
    (h1, 'st-pm-h1@example.invalid', 'authenticated', 'authenticated', '{"provider":"email","providers":["email"]}'),
    (h2, 'st-pm-h2@example.invalid', 'authenticated', 'authenticated', '{"provider":"email","providers":["email"]}');
  insert into auth.identities (id, user_id, provider_id, provider, identity_data)
    select gen_random_uuid(), u, u::text, 'email', json_build_object('sub', u, 'email', e)
      from (values (h1, 'st-pm-h1@example.invalid'), (h2, 'st-pm-h2@example.invalid')) x(u, e);
  update public.profiles set handle = 'st-pm-h1' where id = h1;
  update public.profiles set handle = 'st-pm-h2' where id = h2;

  -- ---------- M: merge semantics ----------
  perform public._pm_as(h1);
  perform public._pm_chk('M1 no row yet: one is made from the patch', public._pm($q$select public.merge_preferences('tasksdashboard', '{"theme": "dark", "future": {"a": 1}}')::text$q$), '%"theme": "dark"%');
  perform public._pm_chk('M2 a second key keeps the first', public._pm($q$select public.merge_preferences('tasksdashboard', '{"view": "review"}')::text$q$), '%"view": "review"%');
  perform public._pm_chk('M2b ... theme still there', public._pm($q$select prefs ->> 'theme' from public.preferences where app = 'tasksdashboard' and profile_id = auth.uid()$q$), 'dark');
  perform public._pm_chk('M3 a key named in p_remove goes', public._pm($q$select (public.merge_preferences('tasksdashboard', '{}', array['view']) ? 'view')::text$q$), 'false');
  perform public._pm_chk('M4 a key nobody named stays (a newer client''s)', public._pm($q$select prefs -> 'future' ->> 'a' from public.preferences where app = 'tasksdashboard' and profile_id = auth.uid()$q$), '1');
  perform public._pm_chk('M5 the version moved on with each write', public._pm($q$select (version >= 3)::text from public.preferences where app = 'tasksdashboard' and profile_id = auth.uid()$q$), 'true');
  perform public._pm_chk('M6 harness-ui and devices are written the same way', public._pm($q$select (public.merge_preferences('harness-ui', '{"eis-zoom": "2"}') ->> 'eis-zoom') || (public.merge_preferences('devices', '{"tab": "stats"}') ->> 'tab')$q$), '2stats');

  -- ---------- O: own row only ----------
  perform public._pm_as(h2);
  perform public._pm_chk('O1 another person''s merge makes their own row', public._pm($q$select public.merge_preferences('tasksdashboard', '{"theme": "light"}') ->> 'theme'$q$), 'light');
  perform public._pm_chk('O2 ... and does not see mine', public._pm(format($q$select count(*)::text from public.preferences where profile_id = %L$q$, h1)), '0');
  perform public._pm_as(null);
  perform public._pm_chk('O3 my row is unchanged by it', public._pm(format($q$select prefs ->> 'theme' from public.preferences where app = 'tasksdashboard' and profile_id = %L$q$, h1)), 'dark');

  -- ---------- R: refusals ----------
  perform public._pm_as(h1);
  perform public._pm_chk('R1 the harness limits row is refused (harness_prefs_write)', public._pm($q$select public.merge_preferences('harness', '{"defaults": {}}')::text$q$), 'ERR 22023%');
  perform public._pm_chk('R2 an unknown app is refused', public._pm($q$select public.merge_preferences('other', '{}')::text$q$), 'ERR 22023%');
  perform public._pm_chk('R3 a patch that is not an object is refused', public._pm($q$select public.merge_preferences('tasksdashboard', '[1]')::text$q$), 'ERR 22023%');
  perform public._pm_as(null);
  perform public._pm_chk('R4 not signed in is refused', public._pm($q$select public.merge_preferences('tasksdashboard', '{}')::text$q$), 'ERR 42501%');
  perform public._pm_chk('R5 anon may not run it', has_function_privilege('anon', 'public.merge_preferences(text, jsonb, text[])', 'execute')::text, 'false');
  perform public._pm_chk('R6 a signed-in login may', has_function_privilege('authenticated', 'public.merge_preferences(text, jsonb, text[])', 'execute')::text, 'true');

  raise exception 'SELFTEST % of % passed (rolled back). Failures: %',
    current_setting('pm.total')::int - current_setting('pm.nf')::int,
    current_setting('pm.total'), coalesce(nullif(current_setting('pm.f'), ''), 'none');
end $do$;
