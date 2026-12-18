-- db/925_selftest_child_guard.sql: selftest of db/047 (agent-made child tasks) as admin SQL. Rolls everything back and
-- reports "SELFTEST <n> of <n> passed (rolled back). Failures: none" as the error text, like 900-924.
-- Cases: C1 an agent child by link_items; C2 an agent's REST insert with no created_by is filled and counted; C3 an agent
-- grandchild refused; C4 an agent link under a task that has a person's parent refused; C5 an agent link of a task that
-- already has children refused; C6 the 6th agent child refused, 54000; C7 the same child again is no new child; C8 a removed
-- agent link frees its slot; C9 a person's 6th child under the same parent allowed; C10 a person's 3-level tree allowed;
-- C11 a person's child under an agent-made child allowed; C12 an agent's depends_on links unchanged; C13 guard rights
-- (definer, search_path, not executable by anon or authenticated).
-- Fixtures: H1 (household human), AG (household agent) as in 906. List S (H1's, AG editor). Items are written as admin.
-- Run after 047, 003, 011, the 012 policy block and 900-924.

do $do$
declare
  h1 uuid := gen_random_uuid(); ag uuid := gen_random_uuid();
  ls uuid; p uuid; a1 uuid; a2 uuid; a3 uuid; a4 uuid; a5 uuid; a6 uuid; g1 uuid; hp uuid;
  t1 uuid; t2 uuid; t3 uuid; kp uuid; k1 uuid; z1 uuid;
begin
  execute $f$create function public._cg_as(p uuid) returns void language plpgsql as $b$
    begin reset role;
      if p is null then perform set_config('request.jwt.claims', '', true);
      else perform set_config('request.jwt.claims', json_build_object('sub', p, 'role', 'authenticated')::text, true);
           set local role authenticated; end if; end $b$$f$;
  execute $f$create function public._cg(q text) returns text language plpgsql as $b$
    declare n int; v text;
    begin if q ~* '^\s*select' then execute q into v; return coalesce(v, 'null');
          else execute q; get diagnostics n = row_count; return 'ok:' || n; end if;
    exception when others then return 'ERR ' || sqlstate || ' ' || left(sqlerrm, 80); end $b$$f$;
  execute $f$create function public._cg_chk(p_tag text, p_got text, p_pat text) returns void language plpgsql as $b$
    begin perform set_config('cg.total', (coalesce(nullif(current_setting('cg.total', true), ''), '0')::int + 1)::text, true);
      if p_got is null or p_got not like p_pat then
        perform set_config('cg.nf', (coalesce(nullif(current_setting('cg.nf', true), ''), '0')::int + 1)::text, true);
        perform set_config('cg.f', coalesce(current_setting('cg.f', true), '') || p_tag || ' ' || coalesce(p_got, 'null') || '; ', true);
      end if; end $b$$f$;
  execute $f$create function public._cg_link(f uuid, t uuid, k text) returns text language sql as $b$
    select public._cg(format('select public.link_items(%L, %L, %L)', f, t, k)) $b$$f$;
  execute $f$create function public._cg_unlink(f uuid, t uuid, k text) returns text language sql as $b$
    select public._cg(format('select public.unlink_items(%L, %L, %L)', f, t, k)) $b$$f$;
  execute 'grant execute on function public._cg_as(uuid), public._cg(text), public._cg_chk(text, text, text), public._cg_link(uuid, uuid, text), public._cg_unlink(uuid, uuid, text) to authenticated';
  perform set_config('cg.total', '0', true); perform set_config('cg.nf', '0', true); perform set_config('cg.f', '', true);

  -- ---------- fixtures (admin) ----------
  insert into ops.signup_allowlist (email_lower, kind, is_household) values
    ('st-cg-h1@example.invalid', 'human', true), ('st-cg-ag@example.invalid', 'agent', true);
  insert into auth.users (id, email, aud, role, raw_app_meta_data) values
    (h1, 'st-cg-h1@example.invalid', 'authenticated', 'authenticated', '{"provider":"email","providers":["email"]}'),
    (ag, 'st-cg-ag@example.invalid', 'authenticated', 'authenticated', '{"provider":"email","providers":["email"]}');
  insert into auth.identities (id, user_id, provider_id, provider, identity_data) values
    (gen_random_uuid(), h1, h1::text, 'email', json_build_object('sub', h1, 'email', 'st-cg-h1@example.invalid')),
    (gen_random_uuid(), ag, ag::text, 'email', json_build_object('sub', ag, 'email', 'st-cg-ag@example.invalid'));
  perform public._cg_chk('C0', (select string_agg(kind, ',' order by kind) from public.profiles where id in (h1, ag)), 'agent,human');

  perform public._cg_as(h1);
  ls := public.create_list('CG shared');
  perform public._cg_as(null);
  insert into public.list_members (list_id, profile_id, role) values (ls, ag, 'editor');
  insert into public.items (list_id, category, title, created_by) values (ls, 'task', 'cg-p', h1) returning id into p;
  insert into public.items (list_id, category, title, created_by) values (ls, 'task', 'cg-a1', h1) returning id into a1;
  insert into public.items (list_id, category, title, created_by) values (ls, 'task', 'cg-a2', h1) returning id into a2;
  insert into public.items (list_id, category, title, created_by) values (ls, 'task', 'cg-a3', h1) returning id into a3;
  insert into public.items (list_id, category, title, created_by) values (ls, 'task', 'cg-a4', h1) returning id into a4;
  insert into public.items (list_id, category, title, created_by) values (ls, 'task', 'cg-a5', h1) returning id into a5;
  insert into public.items (list_id, category, title, created_by) values (ls, 'task', 'cg-a6', h1) returning id into a6;
  insert into public.items (list_id, category, title, created_by) values (ls, 'task', 'cg-g1', h1) returning id into g1;
  insert into public.items (list_id, category, title, created_by) values (ls, 'task', 'cg-hp', h1) returning id into hp;
  insert into public.items (list_id, category, title, created_by) values (ls, 'task', 'cg-t1', h1) returning id into t1;
  insert into public.items (list_id, category, title, created_by) values (ls, 'task', 'cg-t2', h1) returning id into t2;
  insert into public.items (list_id, category, title, created_by) values (ls, 'task', 'cg-t3', h1) returning id into t3;
  insert into public.items (list_id, category, title, created_by) values (ls, 'task', 'cg-kp', h1) returning id into kp;
  insert into public.items (list_id, category, title, created_by) values (ls, 'task', 'cg-k1', h1) returning id into k1;
  insert into public.items (list_id, category, title, created_by) values (ls, 'task', 'cg-z1', h1) returning id into z1;

  -- ---------- C10 a person's 3-level tree (t3 under t2 under t1), and k1 under kp ----------
  perform public._cg_as(h1);
  perform public._cg_chk('C10', public._cg_link(t2, t1, 'parent') || '/' || public._cg_link(t3, t2, 'parent') || '/'
                              || public._cg_link(k1, kp, 'parent'), 'ok/ok/ok');

  -- ---------- C1 an agent child ----------
  perform public._cg_as(ag);
  perform public._cg_chk('C1a', public._cg_link(a1, p, 'parent'), 'ok');
  perform public._cg_chk('C1b', public._cg(format('select created_by::text from public.item_links where from_item = %L and kind = ''parent''', a1)), ag::text);

  -- ---------- C2 a REST insert with no created_by ----------
  perform public._cg_chk('C2a', public._cg(format('insert into public.item_links (from_item, to_item, kind) values (%L, %L, ''parent'')', a2, p)), 'ok:1');
  perform public._cg_chk('C2b', public._cg(format('select created_by::text from public.item_links where from_item = %L and kind = ''parent''', a2)), ag::text);

  -- ---------- C3 an agent grandchild, C4 under a person's child, C5 a task that has children ----------
  perform public._cg_chk('C3', public._cg_link(g1, a1, 'parent'), 'ERR 22023 an agent-made child cannot have children%');
  perform public._cg_chk('C4', public._cg_link(z1, t2, 'parent'), 'ERR 22023 an agent-made child cannot have children%');
  perform public._cg_chk('C5', public._cg_link(kp, p, 'parent'), 'ERR 22023 an agent-made child cannot have children%');

  -- ---------- C6 the cap: a3-a5 make 5, a6 is the 6th ----------
  perform public._cg_chk('C6a', public._cg_link(a3, p, 'parent') || '/' || public._cg_link(a4, p, 'parent') || '/'
                              || public._cg_link(a5, p, 'parent'), 'ok/ok/ok');
  perform public._cg_chk('C6b', public._cg_link(a6, p, 'parent'), 'ERR 54000 this task already has 5 agent-made children%');
  perform public._cg_chk('C6c', public._cg(format('select count(*)::text from public.item_links where to_item = %L and kind = ''parent'' and removed_at is null', p)), '5');

  -- ---------- C7 the same child again ----------
  perform public._cg_chk('C7', public._cg_link(a1, p, 'parent'), 'ok');

  -- ---------- C8 a removed agent link frees its slot ----------
  perform public._cg_chk('C8', public._cg_unlink(a5, p, 'parent') || '/' || public._cg_link(a6, p, 'parent'), 'ok/ok');

  -- ---------- C12 an agent's depends_on links ----------
  perform public._cg_chk('C12', public._cg_link(a3, a4, 'depends_on') || '/' || public._cg_link(t3, a1, 'depends_on'), 'ok/ok');

  -- ---------- C9 a person's 6th child, C11 a person's child under an agent-made child ----------
  perform public._cg_as(h1);
  perform public._cg_chk('C9', public._cg_link(hp, p, 'parent'), 'ok');
  perform public._cg_chk('C11', public._cg_link(g1, a1, 'parent'), 'ok');
  perform public._cg_chk('C9b', public._cg(format('select count(*)::text from public.item_links where to_item = %L and kind = ''parent'' and removed_at is null', p)), '6');

  -- ---------- C13 rights ----------
  perform public._cg_as(null);
  perform public._cg_chk('C13a', (select p2.prosecdef::text || ':' || (coalesce(p2.proconfig, '{}') @> array['search_path=""'])::text
                                    from pg_proc p2 join pg_namespace n on n.oid = p2.pronamespace
                                   where n.nspname = 'public' and p2.proname = 'item_links_guard'), 'true:true');
  perform public._cg_chk('C13b', has_function_privilege('anon', 'public.item_links_guard()', 'execute')::text || '/'
                              || has_function_privilege('authenticated', 'public.item_links_guard()', 'execute')::text, 'false/false');

  raise exception 'SELFTEST % of % passed (rolled back). Failures: %',
    current_setting('cg.total')::int - current_setting('cg.nf')::int,
    current_setting('cg.total'), coalesce(nullif(current_setting('cg.f'), ''), 'none');
end $do$;
