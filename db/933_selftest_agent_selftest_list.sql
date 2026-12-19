-- db/933_selftest_agent_selftest_list.sql: selftest of db/055 (homeos-agent opens and closes _selftest, nothing else) as admin SQL.
-- Rolls everything back and reports "SELFTEST <n> of <n> passed (rolled back). Failures: none" as the error text, like 900-931.
-- It acts as the real homeos-agent login (its profile, found by handle) on the real _selftest of maksym, inside the rolled-back
-- transaction, because the function names that login and that list. Cases: R who is refused; O open; C close; K what stays as it was.
-- Fixtures: H1 (household person), AG2 (a household agent that is not homeos-agent). Run after 055, 003, 011, the 012 policy block and 900-932.

do $do$
declare
  h1 uuid := gen_random_uuid(); ag2 uuid := gen_random_uuid();
  agent uuid; mk uuid; st uuid; other uuid; it uuid; owner_role text; n_other int; n_open int;
begin
  execute $f$create function public._sl_as(p uuid) returns void language plpgsql as $b$
    begin reset role;
      if p is null then perform set_config('request.jwt.claims', '', true); return; end if;
      perform set_config('request.jwt.claims', json_build_object('sub', p, 'role', 'authenticated',
        'amr', json_build_array(json_build_object('method', 'password', 'timestamp', floor(extract(epoch from now())) - 60)))::text, true);
      set local role authenticated; end $b$$f$;
  execute $f$create function public._sl(q text) returns text language plpgsql as $b$
    declare n int; v text;
    begin if q ~* '^\s*select' then execute q into v; return coalesce(v, 'null');
          else execute q; get diagnostics n = row_count; return 'ok:' || n; end if;
    exception when others then return 'ERR ' || sqlstate || ' ' || left(sqlerrm, 80); end $b$$f$;
  execute $f$create function public._sl_chk(p_tag text, p_got text, p_pat text) returns void language plpgsql as $b$
    begin perform set_config('sl.total', (coalesce(nullif(current_setting('sl.total', true), ''), '0')::int + 1)::text, true);
      if p_got is null or p_got not like p_pat then
        perform set_config('sl.nf', (coalesce(nullif(current_setting('sl.nf', true), ''), '0')::int + 1)::text, true);
        perform set_config('sl.f', coalesce(current_setting('sl.f', true), '') || p_tag || ' ' || coalesce(p_got, 'null') || '; ', true);
      end if; end $b$$f$;
  execute 'grant execute on function public._sl_as(uuid), public._sl(text), public._sl_chk(text, text, text) to authenticated';
  perform set_config('sl.total', '0', true); perform set_config('sl.nf', '0', true); perform set_config('sl.f', '', true);

  -- ---------- fixtures (admin) ----------
  select id into agent from public.profiles where handle = 'homeos-agent' and kind = 'agent' and is_household;
  select id into mk from public.profiles where handle = 'maksym' and kind = 'human' and is_household;
  if agent is null or mk is null then raise exception 'SELFTEST 0 of 1 passed (rolled back). Failures: no homeos-agent or maksym profile'; end if;
  insert into ops.signup_allowlist (email_lower, kind, is_household) values
    ('st-sl-h1@example.invalid', 'human', true), ('st-sl-ag2@example.invalid', 'agent', true);
  insert into auth.users (id, email, aud, role, raw_app_meta_data) values
    (h1, 'st-sl-h1@example.invalid', 'authenticated', 'authenticated', '{"provider":"email","providers":["email"]}'),
    (ag2, 'st-sl-ag2@example.invalid', 'authenticated', 'authenticated', '{"provider":"email","providers":["email"]}');
  insert into auth.identities (id, user_id, provider_id, provider, identity_data)
    select gen_random_uuid(), u, u::text, 'email', json_build_object('sub', u, 'email', e)
      from (values (h1, 'st-sl-h1@example.invalid'), (ag2, 'st-sl-ag2@example.invalid')) x(u, e);
  update public.profiles set handle = 'st-sl-h1' where id = h1;
  update public.profiles set handle = 'st-sl-ag2' where id = ag2;
  perform public._sl_as(h1);
  other := public.create_list('SL other list');
  perform public._sl_as(null);
  insert into public.list_members (list_id, profile_id, role) values (other, agent, 'editor') on conflict do nothing;
  insert into public.items (list_id, category, title, created_by) values (other, 'task', 'sl-other', h1);
  select count(*) into n_other from public.items where list_id = other and deleted_at is null and status <> 'cancelled';

  -- ---------- R: who is refused ----------
  perform public._sl_as(h1);
  perform public._sl_chk('R1 a household person', public._sl($q$select public.agent_selftest_list('open')::text$q$), 'ERR 42501%');
  perform public._sl_as(ag2);
  perform public._sl_chk('R2 another household agent', public._sl($q$select public.agent_selftest_list('open')::text$q$), 'ERR 42501%');
  perform public._sl_as(agent);
  perform public._sl_chk('R3 a bad action', public._sl($q$select public.agent_selftest_list('delete')::text$q$), 'ERR 22023%');
  perform public._sl_as(null);
  perform public._sl_chk('R4 anon may not execute it', has_function_privilege('anon', 'public.agent_selftest_list(text)', 'execute')::text, 'false');

  -- ---------- O: open ----------
  perform public._sl_as(agent);
  perform public._sl_chk('O1 homeos-agent opens _selftest', public._sl($q$select public.agent_selftest_list('open') ->> 'action'$q$), 'open');
  perform public._sl_as(null);
  select id into st from public.lists where owner_id = mk and slug = '_selftest' and archived_at is null;
  perform public._sl_chk('O2 the list is maksym''s and live', (st is not null)::text, 'true');
  perform public._sl_chk('O3 the owner row is still owner', (select role from public.list_members where list_id = st and profile_id = mk), 'owner');
  perform public._sl_chk('O4 homeos-agent is an editor', (select role from public.list_members where list_id = st and profile_id = agent), 'editor');
  perform public._sl_chk('O5 a household person is an editor', (select role from public.list_members where list_id = st and profile_id = h1), 'editor');
  perform public._sl_as(agent);
  perform public._sl_chk('O6 open again: same list', public._sl($q$select public.agent_selftest_list('open') ->> 'id'$q$), st::text);
  perform public._sl_chk('O7 the agent can add a test task', public._sl(format($q$insert into public.items (list_id, category, title, created_via) values (%L, 'task', 'sl-test', 'script:selftest-933')$q$, st)), 'ok:1');

  -- ---------- C: close ----------
  perform public._sl_as(null);
  select count(*) into n_open from public.items where list_id = st and deleted_at is null and status not in ('done', 'cancelled');   -- the test task plus any leftovers
  perform public._sl_as(agent);
  perform public._sl_chk('C1 close cancels every open item', public._sl($q$select public.agent_selftest_list('close') ->> 'cancelled'$q$), n_open::text);
  perform public._sl_chk('C1b none left open', public._sl(format($q$select count(*)::text from public.items where list_id = %L and deleted_at is null and status not in ('done', 'cancelled')$q$, st)), '0');
  perform public._sl_as(null);
  perform public._sl_chk('C2 the list is archived', (select (archived_at is not null)::text from public.lists where id = st), 'true');
  perform public._sl_chk('C3 its item is cancelled, not deleted', (select status || '|' || (deleted_at is null)::text from public.items where list_id = st and title = 'sl-test'), 'cancelled|true');
  perform public._sl_as(agent);
  perform public._sl_chk('C4 close again changes nothing', public._sl($q$select public.agent_selftest_list('close') ->> 'cancelled'$q$), '0');
  perform public._sl_chk('C5 open after close un-archives it', public._sl($q$select (public.agent_selftest_list('open') ->> 'archived_at') is null$q$), 'true');

  -- ---------- K: what stays as it was ----------
  perform public._sl_as(null);
  perform public._sl_chk('K1 the other list is untouched', (select count(*)::text from public.items where list_id = other and deleted_at is null and status <> 'cancelled'), n_other::text);
  perform public._sl_chk('K2 the other list is not archived', (select (archived_at is null)::text from public.lists where id = other), 'true');
  perform public._sl_as(agent);
  perform public._sl_chk('K3 the agent still cannot delete items', public._sl(format($q$update public.items set deleted_at = now() where list_id = %L$q$, st)), 'ERR 42501%');
  perform public._sl_as(null);
  perform public._sl_chk('K4 one _selftest list, not two', (select count(*)::text from public.lists where owner_id = mk and slug = '_selftest'), '1');

  raise exception 'SELFTEST % of % passed (rolled back). Failures: %',
    current_setting('sl.total')::int - current_setting('sl.nf')::int,
    current_setting('sl.total'), coalesce(nullif(current_setting('sl.f'), ''), 'none');
end $do$;
